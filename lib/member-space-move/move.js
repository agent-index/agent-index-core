#!/usr/bin/env node
/*
 * move.js -- the private-space move (agent-index-core lib/member-space-move, script version 1.0.0;
 * core 4.3.0 technical design part B section 2; solution design section 2.2).
 *
 * Moves a member's private agent-index space from the org's Shared Drive (or SharePoint document
 * library) to the member's own My Drive (or OneDrive): inventory, copy, prepare the re-pointing,
 * plan the re-grants (applied by the agent through internal/permission-changes.md), catch up,
 * verify, and switch. Every file call goes through the member's own aifs executor, so the script
 * has exactly the member's access. It never calls aifs_share (permission-changes is the only caller).
 *
 * Usage:   node move.js <args.json>
 * Modes:   inventory | copy | prepare | regrant-plan | catch-up | switch | status
 * Output:  exactly one JSON object on stdout ({result, mode, state, next, reason, counts, summary,
 *          member_lines, errors, estimate_minutes, script_version}).
 * Exit:    0 for every handled outcome (ok, partial, stopped); 1 only on script_error (an uncaught
 *          exception, which still prints one JSON object). Read the JSON, never the exit code alone.
 *
 * Recorded departures from the authoring guide's script conventions (as projects' append.mjs):
 * result/reason rather than status/data, handled outcomes exit 0, and no --dry-run (inventory and
 * status are the read-only modes).
 *
 * Tests: node --test lib/member-space-move/move.test.js (fake executor: test/fake-exec.js, selected
 * by exec_override only when AIFS_SMOVE_TEST=1).
 */
'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const { spawnSync } = require('child_process');

const VERSION = '1.0.0';
const MODES = ['inventory', 'copy', 'prepare', 'regrant-plan', 'catch-up', 'switch', 'status'];
const PHASES = ['pre_switch', 'post_switch', 'other_install'];
const STATES = ['copying', 'copied', 'prepared', 'regranted', 'verified', 'switching', 'switched'];
const SWITCH_STEPS = ['catch_up', 'rescan', 'pointers', 'handshake', 'local', 'report', 'done'];
const MIN_ADAPTER = { gdrive: [2, 13, 0], onedrive: [2, 9, 0] };
// Provisional per-call rates in seconds (part B 2.14); the build measures them on the test orgs.
const RATES = { copy: 3, rewrite: 4, pointer: 5, perm: 2 };
const CHECKPOINT_EVERY = 25;
const SPAWN_MAX_MS = 60000;
const BATCH = 20;
const POINTER_ATTEMPTS = 4;
const HANDSHAKE_ATTEMPTS = 3;
const TEXT_EXT = new Set(['.md', '.markdown', '.json', '.jsonl', '.txt', '.yaml', '.yml', '.csv', '.tsv', '.html', '.htm', '.xml']);
const TEXT_MAX = 5 * 1024 * 1024;
const INDEX_EXCLUDE = new Set(['members', 'updates', 'dist', 'bootstrap', 'marketplace-cache']);
const MOVE_DIR = '.space-move';
const LIGHT_REUSE_MS = 24 * 3600 * 1000;
// not_checked (round 9): a /shared/ path the member couldn't list or read, accepted with accept_unscanned.
const NOT_REWRITTEN = ['refused', 'conflict', 'no_revision', 'unrecognised', 'record_mismatch', 'not_checked'];
const RANK = { none: 0, reader: 1, commenter: 2, writer: 3, owner: 4 };
const ACCESS = { reader: 'view access', commenter: 'comment access', writer: 'edit access' };

const REFUSED = new Set(['EXEC_ERROR', 'ACCESS_DENIED', 'NOT_AUTHENTICATED', 'FILE_NOT_FOUND', 'PATH_NOT_FOUND',
  'INVALID_ARGS', 'CONFIG_ERROR', 'INIT_ERROR', 'UNKNOWN_TOOL', 'PROTECTED_ORG_PATH', 'NOT_PROVISIONED']);
const NOT_FOUND = new Set(['FILE_NOT_FOUND', 'PATH_NOT_FOUND']);
// NOT_AUTHENTICATED reasons that are a connection or local-storage problem, not a sign-in one
// (runtime-reference "Remote access failures (detail)"): never reported as not_signed_in.
const NOT_SIGN_IN = new Set(['network_error', 'tls_or_proxy_error', 'credential_write_failed', 'credential_lock_busy']);
// Stops after which the run must not write its progress record (run()'s checkpoint on stop).
const NO_CHECKPOINT = new Set(['concurrent_run', 'record_mismatch', 'already_moved']);

class Stop extends Error { constructor(out) { super('stop: ' + (out && out.reason)); this.out = out; } }
class Budget extends Error { constructor() { super('time budget'); } }

// Written from code points so the source stays plain ASCII.
const BOM = String.fromCharCode(0xfeff);
const BOM_RE = new RegExp('^' + BOM);
const REPLACEMENT = String.fromCharCode(0xfffd); // U+FFFD: a text-mode read of bytes that weren't UTF-8
const EM_DASH = String.fromCharCode(0x2014); // member-bootstrap Step 5 item 1's .keep text

const lc = (s) => (typeof s === 'string' ? s.trim().toLowerCase() : s);
const rank = (r) => (r in RANK ? RANK[r] : 0);
const nowIso = () => new Date().toISOString();
// A permission-reading pass id (round 14): compared only for equality, so it must never repeat (two
// passes started in the same millisecond, or on computers whose clocks differ).
const newPass = () => `${nowIso()}#${crypto.randomBytes(4).toString('hex')}`;
const isObj = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);
const decoder = () => new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });

// ---------------------------------------------------------------- small helpers

function nativePath(p) {
  if (process.platform === 'win32' && typeof p === 'string') {
    const m = /^\/([a-zA-Z])\/(.*)$/.exec(p);
    if (m) return `${m[1].toUpperCase()}:/${m[2]}`;
  }
  return p;
}

function dirOf(rel) { const i = rel.lastIndexOf('/'); return i < 0 ? '' : rel.slice(0, i); }
function baseOf(rel) { return rel.slice(rel.lastIndexOf('/') + 1); }
function joinRel(a, b) { return a ? (b ? `${a}/${b}` : a) : b; }
function extOf(name) { const b = baseOf(name); const i = b.lastIndexOf('.'); return i > 0 ? b.slice(i).toLowerCase() : ''; }
function depth(rel) { return rel ? rel.split('/').length : 0; }

function strictText(buf) {
  try { return decoder().decode(buf); } catch { return null; }
}

function cmpVersion(a, b) {
  for (let i = 0; i < 3; i++) { if ((a[i] || 0) !== (b[i] || 0)) return (a[i] || 0) - (b[i] || 0); }
  return 0;
}
function parseVersion(s) { return String(s || '').split('.').map((n) => parseInt(n, 10) || 0); }

function sha16(s) { return crypto.createHash('sha256').update(s, 'utf8').digest('hex').slice(0, 16); }
function sha16b(buf) { return crypto.createHash('sha256').update(buf).digest('hex').slice(0, 16); }
function recipientHash(recipient, newFolderId) { return sha16(lc(recipient) + newFolderId); }

function readJsonFile(p) {
  try { return JSON.parse(fs.readFileSync(p, 'utf8').replace(BOM_RE, '')); } catch { return null; }
}
function writeJsonFile(p, obj) {
  fs.mkdirSync(path.dirname(p), { recursive: true });
  const tmp = p + '.tmp-' + process.pid;
  fs.writeFileSync(tmp, JSON.stringify(obj, null, 2) + '\n', 'utf8');
  fs.renameSync(tmp, p);
}

function spaceNames(orgUuid, orgId) {
  const n = [];
  if (orgUuid) n.push(`Agent-Index-Private-${orgUuid}`);
  if (orgId) n.push(`Agent-Index-Private (${orgId})`);
  return n;
}

function isText(name, size) {
  return TEXT_EXT.has(extOf(name)) && (typeof size !== 'number' || size <= TEXT_MAX);
}
function isNative(mime) {
  return typeof mime === 'string' && mime.startsWith('application/vnd.google-apps.') && mime !== 'application/vnd.google-apps.folder';
}

function escRe(s) { return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'); }
// An exact id token: not preceded or followed by an id character.
function tokenRegex(ids) {
  const list = [...ids].filter(Boolean).sort((a, b) => b.length - a.length).map(escRe);
  if (!list.length) return null;
  return new RegExp(`(?<![A-Za-z0-9_-])(?:${list.join('|')})(?![A-Za-z0-9_-])`, 'g');
}
function hasToken(text, re) { if (!re) return false; re.lastIndex = 0; const r = re.test(text); re.lastIndex = 0; return r; }
function countSub(s, sub) { let n = 0; let i = 0; while (sub && (i = s.indexOf(sub, i)) !== -1) { n++; i += sub.length; } return n; }

// ---------------------------------------------------------------- estimate (part B 2.14)

function roundUp5(m) { return Math.max(5, Math.ceil(m / 5) * 5); }
function estimate({ items = 0, text_rewrites = 0, pointers = 0, perm_reads = 0, verify_reads = 0 } = {}) {
  const minutes = (items * RATES.copy + text_rewrites * RATES.rewrite + pointers * RATES.pointer
    + perm_reads * RATES.perm + verify_reads * RATES.perm) / 60;
  if (minutes < 5) return { minutes, range: [Math.ceil(minutes), Math.ceil(2 * minutes)], text: 'a few minutes' };
  const lo = roundUp5(minutes); const hi = roundUp5(2 * minutes);
  return { minutes, range: [lo, hi], text: `${lo} to ${hi} minutes` };
}

// ---------------------------------------------------------------- pointers and in-item ids (part B 2.7)

const LOC_KEYS = ['folder_id', 'item_id'];

// Every occurrence of an old id anywhere in a parsed JSON tree (keys and string values, as
// substrings), and the occurrences that are a recognised location's folder_id / item_id value.
function scanTree(v, oldIds, acc) {
  if (Array.isArray(v)) { v.forEach((x) => scanTree(x, oldIds, acc)); return; }
  if (isObj(v)) {
    const dv = v.item_drive_id;
    const locOk = dv === undefined || dv === null || typeof dv === 'string';
    let isLoc = false; let hasDrive = 'item_drive_id' in v;
    for (const [k, x] of Object.entries(v)) {
      for (const id of oldIds) acc.total += countSub(k, id);
      if (typeof x === 'string') {
        let n = 0; for (const id of oldIds) n += countSub(x, id);
        acc.total += n;
        if (n && LOC_KEYS.includes(k) && oldIds.has(x) && locOk) { acc.recognised += n; acc.ids.add(x); isLoc = true; }
      } else scanTree(x, oldIds, acc);
    }
    if (isLoc) acc.locations.push(hasDrive ? 'replace' : 'add');
  } else if (typeof v === 'string') {
    for (const id of oldIds) acc.total += countSub(v, id);
  }
}

// Classify a candidate pointer file's raw text (part B 2.7 "Recognised pointer shapes").
function classifyPointer(text, oldIds) {
  const ids = oldIds instanceof Set ? oldIds : new Set(oldIds);
  const raw = String(text).replace(BOM_RE, '');
  const named = [...ids].filter((id) => raw.includes(id));
  if (!named.length) return { names_old_space: false };
  let tree;
  try { tree = JSON.parse(raw); } catch { return { names_old_space: true, shape: 'unrecognised', ids: named, why: 'not_json' }; }
  const acc = { total: 0, recognised: 0, ids: new Set(), locations: [] };
  scanTree(tree, ids, acc);
  if (acc.total === 0 || acc.total !== acc.recognised) {
    return { names_old_space: true, shape: 'unrecognised', ids: named, why: 'id_outside_location' };
  }
  const drive_action = acc.locations.includes('replace') ? 'replace' : 'add';
  return { names_old_space: true, shape: 'recognised', ids: [...acc.ids], drive_action, locations: acc.locations.length };
}

function detectJsonFormat(text) {
  const bom = text.startsWith(BOM);
  const body = bom ? text.slice(1) : text;
  const crlf = body.includes('\r\n');
  const trailing = /\r?\n$/.test(body);
  let indent = 0;
  if (body.trim().includes('\n')) {
    const m = /\n([ \t]+)\S/.exec(body);
    indent = m ? (m[1].includes('\t') ? '\t' : m[1].length) : 2;
  }
  return { bom, crlf, trailing, indent };
}
function serialiseJson(v, fmt) {
  let s = fmt.indent ? JSON.stringify(v, null, fmt.indent) : JSON.stringify(v);
  if (fmt.trailing) s += '\n';
  if (fmt.crlf) s = s.replace(/\n/g, '\r\n');
  return (fmt.bom ? BOM : '') + s;
}

// Rewrite a parsed JSON value. Locations (folder_id / item_id equal to an old id, item_drive_id
// absent, null or a string) get the new id and item_drive_id by the drive-id rule (replaced, or
// added right after the location key). With tokens:true, any other string (and key) containing an
// old id token has the token replaced (private copies only; a pointer is never token-rewritten).
function rewriteJsonValue(v, o, stats) {
  if (Array.isArray(v)) return v.map((x) => rewriteJsonValue(x, o, stats));
  if (isObj(v)) {
    const dv = v.item_drive_id;
    const locOk = dv === undefined || dv === null || typeof dv === 'string';
    const locKey = locOk ? LOC_KEYS.find((k) => typeof v[k] === 'string' && o.map[v[k]] !== undefined) : undefined;
    const out = {};
    for (const [k, x] of Object.entries(v)) {
      const nk = o.tokens && o.re ? k.replace(o.re, (m) => o.map[m] ?? m) : k;
      if (locKey && LOC_KEYS.includes(k) && typeof x === 'string' && o.map[x] !== undefined) {
        out[nk] = o.map[x]; stats.ids++;
        if (k === locKey && !('item_drive_id' in v)) { out.item_drive_id = o.driveValue; stats.drive_fields++; }
        continue;
      }
      if (k === 'item_drive_id' && locKey) { out[nk] = o.driveValue; stats.drive_fields++; continue; }
      if (typeof x === 'string') {
        if (o.tokens && o.re) {
          const y = x.replace(o.re, (m) => o.map[m] ?? m);
          if (y !== x) stats.ids++;
          out[nk] = y;
        } else out[nk] = x;
        if (o.orgDriveId && x === o.orgDriveId && !(k === 'item_drive_id' && locKey)) stats.org_drive_elsewhere++;
      } else out[nk] = rewriteJsonValue(x, o, stats);
    }
    return out;
  }
  if (typeof v === 'string' && o.tokens && o.re) {
    const y = v.replace(o.re, (m) => o.map[m] ?? m);
    if (y !== v) stats.ids++;
    return y;
  }
  return v;
}

function newStats() { return { ids: 0, drive_fields: 0, org_drive_elsewhere: 0, unparsed_lines: 0 }; }

// YAML front matter: line-based. A `folder_id:` / `item_id:` line whose value is an old id is
// replaced; the `item_drive_id:` line in the same mapping (same indent, same block) gets the
// drive-id rule; a mapping with a replaced folder_id and no item_drive_id gets one added after it.
function rewriteYamlLines(lines, o, stats) {
  const keyRe = /^(\s*)(["']?)(folder_id|item_id|item_drive_id)\2\s*:\s*(["']?)([^"'\s#,]*)\4\s*(,?)\s*$/;
  const out = lines.slice();
  const inserts = [];
  for (let i = 0; i < lines.length; i++) {
    const m = keyRe.exec(lines[i]);
    if (!m || m[3] === 'item_drive_id' || o.map[m[5]] === undefined) continue;
    const indent = m[1].length;
    const sib = [];
    for (let j = i - 1; j >= 0; j--) { const l = lines[j]; if (!l.trim()) continue; const ind = l.length - l.trimStart().length; if (ind < indent) break; if (ind === indent) sib.push(j); }
    for (let j = i + 1; j < lines.length; j++) { const l = lines[j]; if (!l.trim()) continue; const ind = l.length - l.trimStart().length; if (ind < indent) break; if (ind === indent) sib.push(j); }
    const dIdx = sib.find((j) => { const mm = keyRe.exec(lines[j]); return mm && mm[3] === 'item_drive_id'; });
    const fmt = (q) => (o.driveValue === null ? 'null' : (q ? `${q}${o.driveValue}${q}` : o.driveValue));
    if (dIdx !== undefined) {
      const mm = keyRe.exec(lines[dIdx]);
      out[dIdx] = `${mm[1]}${mm[2]}item_drive_id${mm[2]}: ${fmt(mm[4] || m[4])}${mm[6]}`;
      stats.drive_fields++;
    } else if (m[3] === 'folder_id' && !inserts.some((x) => x.after === i)) {
      inserts.push({ after: i, line: `${m[1]}${m[2]}item_drive_id${m[2]}: ${fmt(m[4])}${m[6]}` });
      stats.drive_fields++;
    }
  }
  for (const ins of inserts.sort((a, b) => b.after - a.after)) out.splice(ins.after + 1, 0, ins.line);
  return out;
}

// Rewrite one private text file (part B 2.7). Returns {text, changed, stats}.
function rewriteText(name, text, o) {
  const stats = newStats();
  const ext = extOf(name);
  const opts = { ...o, tokens: true };
  if (ext === '.json') {
    let v; try { v = JSON.parse(text.replace(BOM_RE, '')); } catch { v = undefined; }
    if (v !== undefined) {
      const nv = rewriteJsonValue(v, opts, stats);
      const out = serialiseJson(nv, detectJsonFormat(text));
      return { text: stats.ids || stats.drive_fields ? out : text, changed: !!(stats.ids || stats.drive_fields), stats };
    }
  }
  if (ext === '.jsonl') {
    const nl = text.includes('\r\n') ? '\r\n' : '\n';
    const parts = text.split(/\r?\n/);
    const outParts = parts.map((line) => {
      if (!line.trim()) return line;
      let v; try { v = JSON.parse(line); } catch { stats.unparsed_lines++; return line; }
      const before = stats.ids + stats.drive_fields;
      const nv = rewriteJsonValue(v, opts, stats);
      return stats.ids + stats.drive_fields > before ? JSON.stringify(nv) : line;
    });
    const out = outParts.join(nl);
    return { text: out, changed: out !== text, stats };
  }
  // Markdown and other text.
  const nl = text.includes('\r\n') ? '\r\n' : '\n';
  let lines = text.split(/\r?\n/);
  // front matter
  let fmEnd = -1;
  if (/^---\s*$/.test((lines[0] || '').replace(BOM_RE, ''))) {
    for (let i = 1; i < lines.length; i++) if (/^---\s*$/.test(lines[i])) { fmEnd = i; break; }
  }
  if (fmEnd > 0) {
    const block = rewriteYamlLines(lines.slice(1, fmEnd), o, stats);
    lines = [lines[0], ...block, ...lines.slice(fmEnd)];
  }
  // fenced json blocks
  for (let i = 0; i < lines.length; i++) {
    if (!/^\s*```json\s*$/i.test(lines[i])) continue;
    let j = i + 1; while (j < lines.length && !/^\s*```\s*$/.test(lines[j])) j++;
    if (j >= lines.length) break;
    const inner = lines.slice(i + 1, j).join('\n');
    let v; try { v = JSON.parse(inner); } catch { v = undefined; }
    if (v !== undefined) {
      const before = stats.ids + stats.drive_fields;
      const nv = rewriteJsonValue(v, opts, stats);
      if (stats.ids + stats.drive_fields > before) {
        const fmt = detectJsonFormat(inner); fmt.trailing = false; fmt.crlf = false;
        const repl = serialiseJson(nv, fmt).split('\n');
        lines.splice(i + 1, j - i - 1, ...repl);
        j = i + 1 + repl.length;
      }
    } else {
      const blk = rewriteYamlLines(lines.slice(i + 1, j), o, stats);
      lines.splice(i + 1, j - i - 1, ...blk);
      j = i + 1 + blk.length;
    }
    i = j;
  }
  let out = lines.join(nl);
  if (o.re) out = out.replace(o.re, (m) => { stats.ids++; return o.map[m] ?? m; });
  if (o.orgDriveId) stats.org_drive_elsewhere += countSub(out, o.orgDriveId);
  return { text: out, changed: out !== text, stats };
}

// Pointer rewrite at the switch: ids on the map and the drive-id rule only, per recognised location.
function rewritePointerText(text, map, driveValue) {
  const fmt = detectJsonFormat(text);
  const v = JSON.parse(text.replace(BOM_RE, ''));
  const stats = newStats();
  const nv = rewriteJsonValue(v, { map, driveValue, tokens: false }, stats);
  return { text: serialiseJson(nv, fmt), stats };
}

// ---------------------------------------------------------------- keep-both rule (part B 2.9)

// newStat: the stat of the new-space copy ({ok, data}) or null when it is absent.
function keepBothDecision(copyRecord, newStat) {
  if (!newStat || !newStat.ok) return 'over';
  const rev = newStat.data && newStat.data.revision;
  if (copyRecord && rev !== null && rev !== undefined && rev === copyRecord.new_revision_written) return 'over';
  return 'conflict_copy';
}

function conflictName(name, date, n) {
  const b = baseOf(name); const i = b.lastIndexOf('.');
  const stem = i > 0 ? b.slice(0, i) : b; const ext = i > 0 ? b.slice(i) : '';
  return `${stem} (conflict copy from old space ${date})${n > 1 ? ' ' + n : ''}${ext}`;
}

// ---------------------------------------------------------------- re-grant planning (part B 2.8)

function isLinkLike(e) {
  const s = String(e.subject || '');
  return e.subject_type === 'link' || e.subject_type === 'anyone' || e.subject_type === 'domain'
    || s.startsWith('link:') || s === '*' || s.startsWith('domain:') || s === 'anyone' || s === 'domain';
}
function listPerms(l) { if (!l) return []; if (Array.isArray(l)) return l; return Array.isArray(l.permissions) ? l.permissions : []; }

function mapRole(role) { return role === 'owner' ? 'writer' : role; }
// Full control: Drive's owner role, or OneDrive's owner / SharePoint full control, which the adapter
// reports as role 'writer' with the Graph role in backend_role (onedrive _graphRolesToAifs).
function fullCtl(e) { return e.role === 'owner' || /(^|,)owner(,|$)|full control|sp\.full/i.test(String(e.backend_role || '')); }
// A subject the permission-changes procedure can address (an email or group address). OneDrive falls
// back to a loginName or display name, gdrive to the entry type, when there is no address.
function addressable(subject) { return typeof subject === 'string' && subject.includes('@'); }

// Pure: build the permission-changes rows, the unknown items and the "not carried over" list.
function planRegrant(input) {
  const { items, rootId, perms, idMap, me = {}, backend, orgDriveId, declinedRows = [], unknownNamed = [], inheritance } = input;
  // OneDrive: access inherited from the library root, or from the folder the space sits in (the
  // root parent), is grouped as the library's own (shared_drive).
  const rootListing = (perms.items || {})[rootId] || null;
  const libraryIds = new Set([input.driveRootId, perms.root_parent && perms.root_parent.item_id,
    rootListing && rootListing.parent && rootListing.parent.id].filter(Boolean));
  const self = new Set([lc(me.email), lc(me.sharing_identity)].filter(Boolean));
  const all = [{ old_id: rootId, path: '', type: 'folder' }, ...items.filter((i) => i.old_id !== rootId)]
    .sort((a, b) => (a.path === b.path ? 0 : (a.path === '' ? -1 : (b.path === '' ? 1 : (a.path < b.path ? -1 : 1)))));
  const byPath = new Map(all.map((i) => [i.path, i]));
  const oldIds = new Set(all.map((i) => i.old_id));
  const listingOf = (it) => (perms.items || {})[it.old_id] || null;
  const parentListing = (it) => (it.path === '' ? perms.root_parent || null : listingOf(byPath.get(dirOf(it.path)) || all[0]));
  const ancestors = (p) => { const a = []; let d = p; while (d !== '') { d = dirOf(d); a.push(d); } return a; };
  const unknown = []; const direct = []; const unknownRows = []; const nc = new Map();
  const addNc = (source, subject, role, item) => {
    if (!nc.has(source)) nc.set(source, { source, subjects: [], items: [] });
    const g = nc.get(source);
    if (subject && !g.subjects.some((s) => lc(s.subject) === lc(subject))) g.subjects.push({ subject, role });
    if (item !== undefined && !g.items.includes(item)) g.items.push(item);
  };
  const directOn = new Map(); // path -> Map(subject -> rank)
  const classified = [];
  for (const it of all) {
    const l = listingOf(it);
    if (l && l.gone && it.path !== '') continue; // gone from the old space: no sharing to carry
    if (!l || l.visible === false || l.error) { unknown.push({ old_id: it.old_id, item_path: it.path, new_id: idMap[it.old_id] || null }); continue; }
    for (const e of listPerms(l)) {
      const subj = lc(e.subject);
      if (!subj || self.has(subj)) continue;
      if (isLinkLike(e)) { addNc(String(e.subject).startsWith('link:') || e.subject_type === 'link' ? 'links' : 'anyone', null, e.role, it.path); continue; }
      if (!['reader', 'commenter', 'writer', 'owner'].includes(e.role)) continue;
      if (e.role === 'owner' && backend !== 'onedrive') continue; // the item's owner entry (Drive ownership)
      const how = inheritance(e, parentListing(it));
      classified.push({ it, e, how });
      if (how === 'direct') {
        if (!directOn.has(it.path)) directOn.set(it.path, new Map());
        const m = directOn.get(it.path); m.set(subj, Math.max(m.get(subj) || 0, rank(mapRole(e.role))));
      }
    }
  }
  const sourceOf = (e, it) => {
    if (e.subject_type === 'site_group') return 'site_groups';
    if (e.inherited_via === 'shared_drive' || (orgDriveId && e.inherited_from_id === orgDriveId)) return 'shared_drive';
    if (orgDriveId && e.inherited_from_drive_id === orgDriveId && libraryIds.has(e.inherited_from_id)) return 'shared_drive';
    if (e.inherited_from_id || e.inherited_via === 'folder') return 'parent_folder';
    if (it.path === '') return 'parent_folder';
    const root = listPerms(listingOf(all[0])).find((x) => lc(x.subject) === lc(e.subject));
    if (root && root !== e) return sourceOf(root, all[0]);
    return 'unknown_source';
  };
  for (const { it, e, how } of classified) {
    const subj = lc(e.subject);
    if (how === 'unknown') {
      if (e.subject_type === 'site_group') addNc('site_groups', e.subject, e.role);
      else if (!addressable(e.subject)) addNc('unknown_source', e.subject, e.role);
      else unknownRows.push({ it, e });
      continue;
    }
    if (how === 'inherited') {
      if (e.inherited_from_id && oldIds.has(e.inherited_from_id)) continue; // from inside the space
      if (it.path !== '' && ancestors(it.path).some((p) => (directOn.get(p) || new Map()).get(subj) >= rank(mapRole(e.role)))) continue;
      if (it.path !== '' && ancestors(it.path).some((p) => unknownRows.some((u) => u.it.path === p && lc(u.e.subject) === subj))) continue;
      addNc(sourceOf(e, it), e.subject, e.role);
      continue;
    }
    // No address to share with: the procedure can't take the row, so it is reported, not planned.
    if (!addressable(e.subject)) { addNc('unknown_source', e.subject, e.role); continue; }
    direct.push({ it, e, subj, role: mapRole(e.role), owner: fullCtl(e) });
  }
  // one row per (item, subject), highest role
  const dmap = new Map();
  for (const d of direct) { const k = d.it.path + '\u0000' + d.subj; const p = dmap.get(k); if (!p || rank(d.role) > rank(p.role)) dmap.set(k, d); }
  const directs = [...dmap.values()].sort((a, b) => all.indexOf(a.it) - all.indexOf(b.it));
  const coveringAncestor = (d, excluded) => {
    let top = null;
    for (const p of ancestors(d.it.path)) {
      const o = dmap.get(p + '\u0000' + d.subj);
      if (o && rank(o.role) >= rank(d.role) && !(excluded && excluded.has(o))) top = o;
    }
    return top;
  };
  const baseRows = directs.filter((d) => !coveringAncestor(d, null));
  const changeOf = (d, extra = {}) => ({
    op: 'share', resource: `id:${idMap[d.it.old_id]}`, resource_label: d.it.path || '(your private space)', is_folder: d.it.type === 'folder',
    recipient: d.e.subject, role: d.role,
    reason: d.owner ? 'had full control; set up as can edit' : `has ${ACCESS[d.role]} today`,
    source: 'current_state', opt_in_if_outside_org: true, ...extra,
  });
  const withCovers = (d, excluded) => {
    const covered = directs.filter((c) => c !== d && coveringAncestor(c, excluded) === d);
    const ch = changeOf(d);
    if (covered.length) {
      const names = covered.slice(0, 3).map((c) => c.it.path).join(', ') + (covered.length > 3 ? ', ...' : '');
      ch.reason += `; also covers ${covered.length} item${covered.length === 1 ? '' : 's'} inside it that ${d.e.subject} had access to: ${names}`;
      ch.covers = covered.map((c) => c.it.path);
    }
    return ch;
  };
  const unknownChanges = unknownRows.map(({ it, e }) => ({
    op: 'share', resource: `id:${idMap[it.old_id]}`, resource_label: it.path || '(your private space)', is_folder: it.type === 'folder',
    recipient: e.subject, role: mapRole(e.role), opt_in: true,
    reason: `I can't tell whether ${e.subject} was given this directly or through the ${backend === 'onedrive' ? 'SharePoint site' : 'Shared Drive'}; say yes to keep their access`,
    source: 'current_state', opt_in_if_outside_org: true,
  }));
  const named = unknownNamed.map((u) => {
    const it = byPath.get(u.item_path || '') || null;
    return it ? { op: 'share', resource: `id:${idMap[it.old_id]}`, resource_label: it.path || '(your private space)', is_folder: it.type === 'folder',
      recipient: u.recipient, role: mapRole(u.role || 'reader'), reason: 'you asked for this person to keep access', source: 'member_request', opt_in_if_outside_org: true } : null;
  }).filter(Boolean);
  let changes; let second = false;
  const base = [...baseRows.map((d) => withCovers(d, null)), ...unknownChanges, ...named];
  if (declinedRows && declinedRows.length) {
    const declined = new Set(declinedRows.map((n) => baseRows[n - 1]).filter(Boolean));
    const nowUncovered = directs.filter((d) => !declined.has(d) && !baseRows.includes(d) && !coveringAncestor(d, declined));
    changes = nowUncovered.map((d) => withCovers(d, declined));
    second = true;
  } else changes = base;
  const NC_TEXT = {
    shared_drive: (g) => `${names(g)} can see your space today only because they're on the ${backend === 'onedrive' ? "org's SharePoint document library" : 'Shared Drive'} (everyone on it can); after the move they won't see it.`,
    site_groups: (g) => `people in the site's Members / Visitors / Owners groups (${names(g)}) can see your space today through the site; after the move they won't.`,
    parent_folder: (g) => `people with access to the folder above your space (${names(g)}) can see it today through that folder; after the move they won't.`,
    unknown_source: (g) => `${names(g)} can see your space today through access that comes from outside it; after the move they won't.`,
    links: (g) => `sharing links to ${g.items.map((p) => p || 'your space').join(', ')} (anyone with the link) aren't set up again; share it again if you still need the link.`,
    anyone: (g) => `"anyone" or domain-wide access to ${g.items.map((p) => p || 'your space').join(', ')} isn't set up again; share it again if you still need it.`,
  };
  function names(g) { return g.subjects.map((s) => s.subject).join(', ') || 'some people'; }
  const not_carried = [...nc.values()];
  const not_carried_text = not_carried.length
    ? ['Not carried over (this access comes from where your space sits today, not from you, so it isn\'t set up on the new space):',
      ...not_carried.map((g) => '- ' + NC_TEXT[g.source](g))]
    : [];
  return { changes, second_table: second, unknown, not_carried, not_carried_text, nothing_to_regrant: changes.length === 0 };
}

// ---------------------------------------------------------------- executor

function classifyErr(r) {
  if (r.code === 'REVISION_CONFLICT') return 'conflict';
  if (REFUSED.has(r.code)) return 'refused';
  return 'maybe';
}

class Exec {
  constructor(a, deadline, runner) {
    this.deadline = deadline;
    this.runner = runner || null;
    this.env = { ...process.env, AIFS_CONFIG_PATH: path.join(a.project_dir, 'agent-index.json') };
    if (!this.runner) {
      if (process.env.AIFS_SMOVE_TEST === '1' && a.exec_override) {
        this.cmd = [process.execPath, [a.exec_override]];
      } else {
        const cands = ['mcp-servers/filesystem/aifs-exec.bundle.js', 'mcp-servers/dist/aifs-exec.bundle.js', 'mcp-servers/filesystem/exec.mjs']
          .map((r) => path.join(a.project_dir, r));
        const bundle = cands.find((c) => fs.existsSync(c));
        if (!bundle) throw new Stop({ result: 'stopped', reason: 'rules_unavailable', detail: 'no aifs executor bundle found under ' + a.project_dir });
        this.cmd = [process.execPath, ['--no-deprecation', '--no-warnings', bundle]];
      }
    }
    this.tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'smv-'));
    this.calls = 0;
  }

  timeLeft() { return this.deadline - Date.now(); }

  call(tool, a) {
    const left = this.timeLeft();
    if (left <= 0) throw new Budget();
    this.calls++;
    let r;
    if (this.runner) r = this.runner(tool, a);
    else {
      r = spawnSync(this.cmd[0], [...this.cmd[1], tool, JSON.stringify(a)], {
        env: this.env, maxBuffer: 64 * 1024 * 1024, timeout: Math.min(SPAWN_MAX_MS, left),
      });
    }
    if (r.error) {
      const code = (r.error.code === 'ETIMEDOUT') ? 'EXEC_TIMEOUT' : 'EXEC_FAILED';
      if (code === 'EXEC_TIMEOUT' && this.timeLeft() <= 0) throw new Budget();
      return { ok: false, code, message: String(r.error.message || r.error), details: {} };
    }
    const stdout = Buffer.isBuffer(r.stdout) ? r.stdout : Buffer.from(r.stdout || '');
    if (r.status === 0) return { ok: true, out: stdout };
    let err = null;
    try { err = JSON.parse(stdout.toString('utf8')); } catch { /* not JSON */ }
    if (!err || typeof err.error !== 'string') {
      const stderr = r.stderr ? r.stderr.toString('utf8') : '';
      return { ok: false, code: 'EXEC_FAILED', message: (stdout.toString('utf8') + stderr).slice(0, 400), details: {} };
    }
    if (err.error === 'NOT_AUTHENTICATED' || err.needs_auth === true) {
      const why = err.reason || err.refresh_reason || null;
      if (err.needs_auth === false || (err.needs_auth !== true && NOT_SIGN_IN.has(why))) {
        throw new Stop({ result: 'stopped', reason: 'remote_error', detail: why || err.message || '',
          errors: [{ path: (a && (a.path || a.source)) || '', code: err.error, message: err.message || '' }] });
      }
      throw new Stop({ result: 'stopped', reason: 'not_signed_in', detail: err.message || '' });
    }
    return { ok: false, code: err.error, message: err.message || '', details: err };
  }

  json(tool, a) {
    const r = this.call(tool, a);
    if (!r.ok) return r;
    try { return { ok: true, data: JSON.parse(r.out.toString('utf8')) }; } catch (e) { return { ok: false, code: 'EXEC_FAILED', message: 'unparseable output: ' + e.message, details: {} }; }
  }

  stat(p) { return this.json('aifs_stat', { path: p }); }
  list(p, recursive) { return this.json('aifs_list', recursive ? { path: p, recursive: true } : { path: p }); }
  statBatch(paths) { return this.json('aifs_stat_batch', { paths }); }
  perms(p) { return this.json('aifs_get_permissions', { path: p, include_inherited: true }); }
  copy(s, d) { return this.json('aifs_copy', { source: s, destination: d }); }

  read(p) {
    let r = this.call('aifs_read', { path: p, encoding: 'base64' });
    if (!r.ok && r.code === 'AIFS_READ_UNRELIABLE') r = this.call('aifs_read', { path: p, encoding: 'base64' });
    if (!r.ok) return r;
    const s = r.out;
    if (s.subarray(0, 7).toString('latin1') === 'base64:') return { ok: true, bytes: Buffer.from(s.subarray(7).toString('latin1'), 'base64'), textMode: false };
    return { ok: true, bytes: s, textMode: true };
  }

  // bytes: Buffer. Text (strict UTF-8) goes without encoding, so a Drive text file keeps its type.
  write(p, bytes, opts = {}) {
    const f = path.join(this.tmp, 'w-' + crypto.randomBytes(6).toString('hex'));
    fs.writeFileSync(f, bytes);
    const a = { path: p, content_file: f };
    if (strictText(bytes) === null) a.encoding = 'base64';
    if (opts.ifRevision !== undefined && opts.ifRevision !== null) a.if_revision = opts.ifRevision;
    const r = this.json('aifs_write', a);
    try { fs.unlinkSync(f); } catch { /* ignore */ }
    return r;
  }

  cleanup() { try { fs.rmSync(this.tmp, { recursive: true, force: true }); } catch { /* ignore */ } }
}

// ---------------------------------------------------------------- context

// No new unit of work starts with less than this left: 20 s at the default 150 s budget, 10 s at
// the 40 s budget (part B 2.4), a quarter of any smaller budget.
function reserveMs(budgetS) {
  const budget = (Number(budgetS) > 0 ? Number(budgetS) : 150) * 1000;
  return Math.min(20000, budget / 4);
}

class Ctx {
  constructor(a, x) {
    this.a = a; this.x = x;
    this.mode = a.mode;
    this.org = a.org || {};
    this.hash = a.member_hash;
    this.localDir = path.join(a.project_dir, 'members', a.member_hash, 'state', 'space-move');
    this.lines = []; this.errors = []; this.summary = {}; this.warning = null;
    this.units = 0; this.rec = null; this.recRev = null; this.resumed = false;
    this.checkpointFn = null;
    this.reserveMs = reserveMs(a.budget_s);
    const ad = readJsonFile(path.join(a.project_dir, 'mcp-servers', 'filesystem', 'adapter.json')) || {};
    const cfg = readJsonFile(path.join(a.project_dir, 'agent-index.json')) || {};
    this.adapter = { backend: ad.backend_id || (cfg.remote_filesystem && cfg.remote_filesystem.backend) || null, version: ad.version || null };
    this.backend = this.adapter.backend;
  }

  line(s) { if (!this.lines.includes(s)) this.lines.push(s); }
  err(p, code, message) { this.errors.push({ path: p, code, message: message || '' }); }

  beginUnit() { if (this.x.timeLeft() < this.reserveMs) throw new Budget(); }
  endUnit() { if (++this.units % CHECKPOINT_EVERY === 0 && this.checkpointFn) this.checkpointFn(); }

  oldAddr(rel, oldId) {
    const id = oldId || (this.rec ? this.rec.old.folder_id : this.a.old_folder_id);
    const anchor = this.backend === 'onedrive' ? `id:${this.org.drive_id}:${id}` : `id:${id}`;
    return rel ? `${anchor}/${rel}` : anchor;
  }
  newAddr(rel) { const id = this.rec.new.folder_id; return rel ? `id:${id}/${rel}` : `id:${id}`; }
  driveValue() { return this.rec.new.drive_id === undefined ? null : this.rec.new.drive_id; }
  handshakePath() { return `/shared/members/artifacts/${this.hash}/member-folder.json`; }
  reportPath() { return `/shared/members/artifacts/${this.hash}/space-move-report.json`; }
  local(name) { return path.join(this.localDir, name); }
}

function adapterCheck(ctx) {
  const min = MIN_ADAPTER[ctx.backend];
  if (!min || !ctx.adapter.version || cmpVersion(parseVersion(ctx.adapter.version), min) < 0) {
    throw new Stop({ result: 'stopped', reason: 'adapter_too_old', detail: `adapter ${ctx.backend || '?'} ${ctx.adapter.version || '?'}` });
  }
}

// Run fn as one unit of work; maybe-checkpoint afterwards.
function unit(ctx, fn) { ctx.beginUnit(); const r = fn(); ctx.endUnit(); return r; }

function stopFromErr(r, p) {
  return new Stop({ result: 'stopped', reason: 'remote_error', errors: [{ path: p, code: r.code, message: r.message }] });
}

// ---------------------------------------------------------------- org drive and org checks (part B 2.3)

function onOrgDrive(ctx, folderId) {
  if (ctx.backend === 'onedrive') {
    const st = ctx.x.stat(`id:${ctx.org.drive_id}:${folderId}`);
    return { on: st.ok, stat: st.ok ? st.data : null, cant_tell: false };
  }
  const st = ctx.x.stat(`id:${folderId}`);
  if (!st.ok) return { on: false, stat: null, cant_tell: false };
  if (!('drive_id' in st.data)) return { on: false, stat: st.data, cant_tell: true };
  return { on: !!ctx.org.drive_id && st.data.drive_id === ctx.org.drive_id, stat: st.data, cant_tell: false };
}

// Does `org.json` in a folder name another org? true / false.
function namesOtherOrg(ctx, addr) {
  const r = ctx.x.read(addr);
  if (!r.ok) return false;
  let o; try { o = JSON.parse(r.bytes.toString('utf8').replace(BOM_RE, '')); } catch { return false; }
  if (!isObj(o)) return false;
  if (o.org_uuid && ctx.org.org_uuid) return o.org_uuid !== ctx.org.org_uuid;
  if (o.org_id && ctx.org.org_id) return o.org_id !== ctx.org.org_id;
  return false;
}

// ---------------------------------------------------------------- listing and stats

// The whole tree under rootAddr. Each listing call is one unit. prog (optional, kept by the caller in
// what it checkpoints: inventory.json, or the record's catch_up_run): {queue, entries} of the
// per-folder fallback listing in progress, so a budget stop resumes it where it stopped instead of
// listing again from the top. prog.queue is null when no fallback listing is in progress.
function listTree(ctx, rootAddr, prog) {
  const p0 = prog || {};
  let entries;
  if (!Array.isArray(p0.queue)) {
    // Folder-by-folder mode is set just before the one recursive listing (03h F173): a call cut off
    // during that listing (Budget at the deadline) continues folder by folder next time instead of
    // trying the whole listing again. A Budget before the listing starts leaves the mode alone.
    const r = unit(ctx, () => { p0.queue = ['']; p0.entries = []; return ctx.x.list(rootAddr, true); });
    if (r.ok) { p0.queue = null; p0.entries = null; entries = (r.data.entries || []).map((e) => ({ path: e.name.replace(/^\/+/, ''), type: e.type === 'directory' || e.type === 'folder' ? 'folder' : 'file', size: e.size, modified: e.modified })); }
    else if (r.code !== 'EXEC_TIMEOUT') { p0.queue = null; p0.entries = null; throw stopFromErr(r, rootAddr); }
  }
  if (!entries) {
    while (p0.queue.length) {
      const d = p0.queue[0];
      unit(ctx, () => {
        const rr = ctx.x.list(d ? `${rootAddr}/${d}` : rootAddr, false);
        if (!rr.ok) throw stopFromErr(rr, d);
        for (const e of rr.data.entries || []) {
          const p = joinRel(d, e.name);
          const t = e.type === 'directory' || e.type === 'folder' ? 'folder' : 'file';
          p0.entries.push({ path: p, type: t, size: e.size, modified: e.modified });
          if (t === 'folder') p0.queue.push(p);
        }
        p0.queue.shift(); // only once its entries are kept: a stop before this lists it again
      });
    }
    entries = p0.entries;
    p0.queue = null; p0.entries = null;
  }
  return entries.filter((e) => e.path !== MOVE_DIR && !e.path.startsWith(MOVE_DIR + '/'));
}

// aifs_stat_batch with the halve-on-timeout retry (part B 2.4). Returns Map(addr -> result entry).
function statBatchRobust(ctx, addrs) {
  const out = new Map();
  const take = (res) => { for (const e of (res.data && res.data.results) || []) out.set(e.path, e); };
  const one = (list) => { const r = ctx.x.statBatch(list); return r; };
  const r = one(addrs);
  if (r.ok) { take(r); return out; }
  if (r.code !== 'EXEC_TIMEOUT') { for (const p of addrs) out.set(p, { path: p, success: false, error: { code: r.code, message: r.message } }); return out; }
  const half = Math.ceil(addrs.length / 2);
  for (const part of [addrs.slice(0, half), addrs.slice(half)]) {
    if (!part.length) continue;
    const r2 = part.length < addrs.length ? one(part) : { ok: false, code: 'EXEC_TIMEOUT' };
    if (r2.ok) { take(r2); continue; }
    for (const p of part) {
      const r3 = one([p]);
      if (r3.ok) take(r3); else out.set(p, { path: p, success: false, error: { code: r3.code, message: r3.message } });
    }
  }
  return out;
}

// ---------------------------------------------------------------- progress record (part B 1.2)

function recAddr(folderId) { return `id:${folderId}/${MOVE_DIR}/progress.json`; }

function loadRecordAt(ctx, addr) {
  const st = ctx.x.stat(addr);
  if (!st.ok) return null;
  const r = ctx.x.read(addr);
  if (!r.ok) return null;
  let rec; try { rec = JSON.parse(r.bytes.toString('utf8')); } catch { return null; }
  if (!isObj(rec) || rec.schema !== 'space-move-progress/1' || rec.member_hash !== ctx.hash) return null;
  return { rec, rev: st.data.revision };
}

function readHandshake(ctx) {
  const p = ctx.handshakePath();
  const st = ctx.x.stat(p);
  if (!st.ok) return NOT_FOUND.has(st.code) ? { found: false } : { found: false, error: st };
  const r = ctx.x.read(p);
  if (!r.ok) return NOT_FOUND.has(r.code) ? { found: false } : { found: false, error: r };
  let h; try { h = JSON.parse(r.bytes.toString('utf8').replace(BOM_RE, '')); } catch { return { found: true, unparsable: true, rev: st.data.revision }; }
  return { found: true, data: isObj(h) ? h : {}, rev: st.data.revision };
}

// Lookup order (part B 1.2): local target.json, the space name(s) in the member's own drive, the
// handshake's space.
function findRecord(ctx) {
  const t = readJsonFile(ctx.local('target.json'));
  if (t && t.new_folder_id) { const f = loadRecordAt(ctx, recAddr(t.new_folder_id)); if (f) return { ...f, via: 'target' }; }
  for (const name of spaceNames(ctx.org.org_uuid, ctx.org.org_id)) {
    const f = loadRecordAt(ctx, `id:root/${name}/${MOVE_DIR}/progress.json`);
    if (f) return { ...f, via: 'name' };
  }
  const h = readHandshake(ctx);
  if (h.found && h.data && h.data.member_folder_id) {
    const f = loadRecordAt(ctx, recAddr(h.data.member_folder_id));
    if (f) return { ...f, via: 'handshake' };
  }
  return null;
}

// Status and the post-switch phases (spec 2.13 build corrections, round 4): when the handshake's
// move names another space than the record found first (a concurrent start left a second target
// folder with its own, abandoned record), the handshake's record is the move. Its record must
// carry the handshake's cut-off; ctx.handshakeFolder then lets validateTarget accept it although
// local target.json (or the space name) names the abandoned one. found.abandoned_new_folder_id
// names the abandoned record's space.
function findRecordAfterMove(ctx) {
  const found = findRecord(ctx);
  if (!found) return found;
  if (found.via === 'handshake') {
    // Found only through the handshake (another computer without target.json, and the space
    // renamed or the name lookup failing): the handshake's folder is the target when its record
    // carries the handshake's cut-off, the same trust as the case below and Migration 1.
    const h0 = readHandshake(ctx);
    const co0 = h0.found && h0.data && isObj(h0.data.move) ? h0.data.move.cut_off : undefined;
    if (co0 && h0.data.member_folder_id === found.rec.new.folder_id
      && (found.rec.cut_off === co0 || (Array.isArray(found.rec.cut_off_history) && found.rec.cut_off_history.includes(co0)))) {
      ctx.handshakeFolder = found.rec.new.folder_id;
    }
    return found;
  }
  const h = readHandshake(ctx);
  const mf = h.found && h.data && isObj(h.data.move) ? h.data.member_folder_id : null;
  if (!mf || mf === found.rec.new.folder_id) return found;
  const f = loadRecordAt(ctx, recAddr(mf));
  const co = h.data.move.cut_off;
  if (!f || !(f.rec.cut_off === co || (Array.isArray(f.rec.cut_off_history) && f.rec.cut_off_history.includes(co)))) {
    return { ...found, handshake_folder_id: mf }; // the agent sees new_folder_id differ: no offer to finish
  }
  ctx.handshakeFolder = mf;
  return { ...f, via: 'handshake', abandoned_new_folder_id: found.rec.new.folder_id };
}

function attachRecord(ctx, found) {
  ctx.rec = found.rec; ctx.recRev = found.rev; ctx.resumed = true;
  for (const k of ['id_map', 'copies', 'folders', 'in_item_rewrites', 'id_remap']) if (!isObj(ctx.rec[k])) ctx.rec[k] = {};
  // The catch-up cursor (catchUp) is saved as one compact JSON string, and the pointer re-scan's
  // cursor (rescanPointers) as an object; each is used only by a re-invocation with continue:true
  // (after a budget `partial`), and any run without it drops them. A stop may leave them in the
  // record (it is checkpointed); the next run without continue drops them there.
  let cur = ctx.rec.catch_up_run;
  if (typeof cur === 'string') { try { cur = JSON.parse(cur); } catch { cur = null; } }
  if (ctx.a.continue === true && isObj(cur)) ctx.rec.catch_up_run = cur; else delete ctx.rec.catch_up_run;
  if (!(ctx.a.continue === true && isObj(ctx.rec.rescan_run))) delete ctx.rec.rescan_run;
  for (const k of ['pointer_changes', 'catch_ups', 'carried', 'notes', 'cut_off_history', 'other_saves_replaced']) if (!Array.isArray(ctx.rec[k])) ctx.rec[k] = [];
  if (!isObj(ctx.rec.regrant)) ctx.rec.regrant = { rows: [], declined: [], unknown_items: [] };
  for (const k of ['rows', 'declined', 'unknown_items', 'applied_files']) if (!Array.isArray(ctx.rec.regrant[k])) ctx.rec.regrant[k] = [];
}

function saveRecord(ctx) {
  const rec = ctx.rec;
  rec.updated = nowIso();
  // Written compactly (no indent), and the catch-up cursor goes in as one string: the record is
  // rewritten at every checkpoint, so it is kept small.
  const out = isObj(rec.catch_up_run) ? { ...rec, catch_up_run: JSON.stringify(rec.catch_up_run) } : rec;
  const body = Buffer.from(JSON.stringify(out) + '\n', 'utf8');
  const addr = recAddr(rec.new.folder_id);
  for (let attempt = 0; attempt < 2; attempt++) {
    const w = ctx.x.write(addr, body, { ifRevision: ctx.recRev });
    if (w.ok) {
      if (w.data.superseded_by) throw new Stop({ result: 'stopped', reason: 'concurrent_run' });
      ctx.recRev = w.data.revision; return;
    }
    const cls = classifyErr(w);
    if (cls === 'conflict') throw new Stop({ result: 'stopped', reason: 'concurrent_run' });
    if (cls === 'refused') throw stopFromErr(w, addr);
    const st = ctx.x.stat(addr); const rb = st.ok ? ctx.x.read(addr) : null;
    if (rb && rb.ok && rb.bytes.equals(body)) { ctx.recRev = st.data.revision; return; }
  }
  throw new Stop({ result: 'stopped', reason: 'remote_error', errors: [{ path: addr, code: 'WRITE_UNCONFIRMED', message: 'the progress record could not be saved' }] });
}

function newRecord(ctx, inv, target) {
  return {
    schema: 'space-move-progress/1', script_version: VERSION,
    member_hash: ctx.hash, org_uuid: ctx.org.org_uuid || null, org_id: ctx.org.org_id || null, backend: ctx.backend,
    state: 'copying', started: nowIso(), updated: nowIso(),
    old: { folder_id: inv.old_folder_id, drive_id: inv.root.drive_id || ctx.org.drive_id || null, web_url: inv.root.web_url || null },
    new: { folder_id: target.id, drive_id: target.drive_id === undefined ? null : target.drive_id, web_url: target.web_url || null },
    inventory: {
      listed_at: inv.listed_at,
      items: inv.items.map((i) => ({ old_id: i.old_id, path: i.path, type: i.type, size: i.size, modified: i.modified, revision: i.revision, mime: i.mime, text: !!i.text, has_old_ids: !!i.has_old_ids, ...(i.native ? { native: true } : {}), ...(i.skip ? { skip: true } : {}) })),
      pointers: inv.pointers.filter((p) => p.shape === 'recognised'),
      unrecognised_pointers: inv.pointers.filter((p) => p.shape !== 'recognised').map((p) => p.path),
      by_top_folder: inv.by_top_folder,
    },
    id_map: {}, copies: {}, folders: {}, in_item_rewrites: {}, pointer_changes: [],
    regrant: { planned_at: null, rows: [], run_result: null, declined: [], unknown_items: [], applied_files: [] },
    verify: null, cut_off: null, cut_off_history: [], switched: null, switch_step: null, shared_writes_started: false,
    run_nonce: crypto.randomBytes(8).toString('hex'), post_switch_catch_up: null,
    catch_ups: [], carried: [], other_saves_replaced: [], copy_failed: [], notes: [],
  };
}

function stateAtLeast(s, t) { return STATES.indexOf(s) >= STATES.indexOf(t); }

// ---------------------------------------------------------------- inventory (part B 2.5)

function topFolderCounts(items) {
  const res = { projects: 0, ideas: 0, library: 0, clients: 0, other: [] };
  for (const i of items) {
    if (i.type !== 'folder' || i.skip) continue;
    const segs = i.path.split('/');
    if (segs.length === 1) { if (!(segs[0] in res)) res.other.push(segs[0]); }
    else if (segs.length === 2 && segs[0] in res && segs[0] !== 'other') res[segs[0]]++;
  }
  return res;
}

function rootSig(ctx, oldId) {
  const r = ctx.x.list(ctx.oldAddr('', oldId), false);
  if (!r.ok) return null;
  const e = (r.data.entries || []).filter((x) => x.name !== MOVE_DIR).map((x) => [x.name, x.type, x.size, x.modified]).sort();
  return sha16(JSON.stringify(e));
}

function localScan(ctx, re) {
  const base = path.join(ctx.a.project_dir, 'members', ctx.hash);
  const hits = [];
  const walk = (d, rel) => {
    let ents; try { ents = fs.readdirSync(d, { withFileTypes: true }); } catch { return; }
    for (const e of ents) {
      const r = rel ? `${rel}/${e.name}` : e.name;
      if (e.isDirectory()) { if (['installed', 'archive'].includes(r) || r === 'state/space-move') continue; walk(path.join(d, e.name), r); }
      else if (/\.(md|json)$/i.test(e.name)) {
        try { const st = fs.statSync(path.join(d, e.name)); if (st.size > TEXT_MAX) continue; const t = fs.readFileSync(path.join(d, e.name), 'utf8'); if (hasToken(t, re)) hits.push(`members/${ctx.hash}/${r}`); } catch { /* ignore */ }
      }
    }
  };
  walk(base, '');
  return hits;
}

// The inventory's local hits that still name the old space now (03h F174a): each file is read again,
// and member-index.json is skipped (the switch has just rewritten its member_folder_id).
function stillNamesOld(ctx, hits) {
  const re = tokenRegex([ctx.rec.old.folder_id, ...Object.keys(ctx.rec.id_map || {})]);
  const base = path.join(ctx.a.project_dir);
  return hits.filter((rel) => {
    if (rel === `members/${ctx.hash}/member-index.json`) return false;
    try { return hasToken(fs.readFileSync(path.join(base, ...rel.split('/')), 'utf8'), re); } catch { return false; }
  });
}

// Candidate pointer files in the org's shared index folders (part B 2.5 steps 5-6). Every listing
// is its own unit, and prog (kept by the caller in what it checkpoints: inventory.json's cand_prog,
// or the record's rescan_run.list) holds the progress, so a budget stop resumes the listings where
// they stopped: {tops: top-level folder names, sub_done, idx: index folders found, dir_done, files}.
// Each unit changes prog only after its listing answered.
function indexCandidates(ctx, prog) {
  const p = prog || {};
  // A listing that fails (other than "not found": the folder is gone) is never skipped silently: it
  // goes into p.failed ({path, code, message}, kept with prog) and ctx.errors, and the caller decides.
  const failed = (d, r) => {
    if (!Array.isArray(p.failed)) p.failed = [];
    p.failed.push({ path: d, code: r.code, message: r.message || '' });
    ctx.err(d, r.code, r.message);
  };
  const isFailed = (d) => Array.isArray(p.failed) && p.failed.some((f) => f.path === d);
  if (!Array.isArray(p.tops)) {
    unit(ctx, () => {
      const top = ctx.x.list('/shared', false);
      // /shared itself can't be listed (round 9): recorded like any failed listing, never thrown, so
      // the caller decides (and accept_unscanned is a way out); nothing below it is listed.
      if (!top.ok) { failed('/shared', top); p.idx = []; p.sub_done = 0; p.files = []; p.dir_done = 0; p.tops = []; return; }
      const tops = (top.data.entries || []).filter((e) => (e.type === 'directory' || e.type === 'folder') && !INDEX_EXCLUDE.has(e.name)).map((e) => e.name);
      p.idx = tops.filter((n) => n.includes('index')).map((n) => `/shared/${n}`);
      p.sub_done = 0; p.files = null; p.dir_done = 0;
      p.tops = tops;
    });
  }
  while (p.sub_done < p.tops.length) {
    unit(ctx, () => {
      const name = p.tops[p.sub_done];
      const sub = ctx.x.list(`/shared/${name}`, false);
      if (sub.ok) {
        for (const s of sub.data.entries || []) {
          if ((s.type === 'directory' || s.type === 'folder') && s.name.includes('index')) p.idx.push(`/shared/${name}/${s.name}`);
        }
      } else if (!NOT_FOUND.has(sub.code)) failed(`/shared/${name}`, sub);
      p.sub_done++;
    });
  }
  if (!Array.isArray(p.files)) { p.idx = [...new Set(p.idx)]; p.files = []; p.dir_done = 0; }
  const own = new RegExp(`^${ctx.hash}-`);
  while (p.dir_done < p.idx.length) {
    // An index folder whose own listing already failed above is not listed again: it is reported
    // once (p.failed and errors), not twice.
    if (isFailed(p.idx[p.dir_done])) { p.dir_done++; continue; }
    unit(ctx, () => {
      const d = p.idx[p.dir_done];
      const r = ctx.x.list(d, true);
      if (r.ok) {
        for (const e of r.data.entries || []) {
          if (e.type !== 'file' || !/\.json$/i.test(e.name) || e.name.split('/').length > 2) continue;
          const b = baseOf(e.name);
          if (/^[0-9a-f]{16}-/.test(b) && !own.test(b)) continue;
          p.files.push({ path: `${d}/${e.name}`, modified: e.modified });
        }
      } else if (!NOT_FOUND.has(r.code)) failed(d, r);
      p.dir_done++;
    });
  }
  return p.files;
}

// null: not a pointer into the old space (or gone: not found). {error}: the read failed another way;
// the caller counts it (never skipped silently).
function readPointer(ctx, p, oldIds) {
  const r = ctx.x.read(p);
  if (!r.ok) {
    if (NOT_FOUND.has(r.code)) return null;
    ctx.err(p, r.code, r.message);
    return { error: { path: p, code: r.code, message: r.message || '' } };
  }
  const text = r.bytes.toString('utf8');
  const c = classifyPointer(text, oldIds);
  if (!c.names_old_space) return null;
  const st = ctx.x.stat(p);
  return { path: p, revision: st.ok ? st.data.revision : null, shape: c.shape, ids: c.ids, drive_action: c.drive_action || null };
}

function modeInventory(ctx) {
  adapterCheck(ctx);
  const a = ctx.a;
  if (!a.old_folder_id) throw new Error('args: old_folder_id is required for inventory');
  const invPath = ctx.local('inventory.json');
  const full = a.full === true;
  let prev = readJsonFile(invPath);
  if (prev && prev.old_folder_id !== a.old_folder_id) prev = null;
  if (!full && prev && prev.complete && Date.now() - Date.parse(prev.listed_at_local || 0) < LIGHT_REUSE_MS) {
    const sig = rootSig(ctx, a.old_folder_id);
    if (sig && sig === prev.root_sig) {
      ctx.summary = { ...prev.summary, reused: true };
      return { result: 'ok', state: null, next: null, inv: prev };
    }
  }
  // An unfinished inventory (a budget `partial`) is continued when it is the same pass and under an
  // hour old, whether or not the agent passes continue:true; otherwise it is retaken.
  let inv; let resumedInv = false;
  if (prev && !prev.complete && !!prev.full === full && Date.now() - Date.parse(prev.started_local || 0) < 3600 * 1000) { inv = prev; resumedInv = true; }
  else {
    inv = { schema: 'space-move-inventory/1', script_version: VERSION, member_hash: ctx.hash, old_folder_id: a.old_folder_id, backend: ctx.backend,
      full, complete: false, stage: 'pre', started_local: nowIso(), items: [], pointers: full && prev && prev.complete ? prev.pointers : null, light: full && prev && prev.complete ? prev.items : null,
      local_hits: full && prev && prev.complete ? prev.local_hits : null, candidates: null, cand_done: 0, perms_done: false };
  }
  ctx.checkpointFn = () => writeJsonFile(invPath, inv);
  ctx.inv = inv;
  if (inv.stage === 'pre') {
    const od = onOrgDrive(ctx, a.old_folder_id);
    if (!od.on) throw new Stop({ result: 'stopped', reason: 'not_on_org_drive', detail: od.cant_tell ? 'cant_tell' : '' });
    if (namesOtherOrg(ctx, ctx.oldAddr('org.json'))) throw new Stop({ result: 'stopped', reason: 'other_org' });
    let rs = od.stat;
    if (ctx.backend === 'gdrive' || !rs || !rs.web_url) { const s2 = ctx.x.stat(ctx.oldAddr('')); if (s2.ok) rs = s2.data; }
    inv.root = { id: (rs && rs.id) || a.old_folder_id, drive_id: (rs && rs.drive_id) || ctx.org.drive_id || null, web_url: (rs && rs.web_url) || null };
    inv.stage = 'list';
  }
  if (inv.stage === 'list') {
    // inv.list_prog: the per-folder fallback listing's progress, checkpointed with the inventory.
    if (!isObj(inv.list_prog)) inv.list_prog = {};
    const ents = listTree(ctx, ctx.oldAddr(''), inv.list_prog);
    inv.list_prog = null;
    inv.items = ents.map((e) => ({ path: e.path, type: e.type, size: e.size ?? null, modified: e.modified ?? null, skip: (e.path === '.keep' || e.path === 'org.json') || undefined }));
    inv.listed_at = nowIso(); inv.listed_at_local = inv.listed_at;
    inv.root_sig = rootSig(ctx, a.old_folder_id);
    inv.stage = 'stat';
  }
  if (inv.stage === 'stat') {
    for (;;) {
      const todo = inv.items.filter((i) => !i.old_id && !i.stat_failed && !i.gone).slice(0, BATCH);
      if (!todo.length) break;
      unit(ctx, () => {
        const m = statBatchRobust(ctx, todo.map((i) => ctx.oldAddr(i.path)));
        for (const i of todo) {
          const e = m.get(ctx.oldAddr(i.path));
          if (e && e.exists && e.id) {
            i.old_id = e.id; i.revision = e.revision ?? null; if (typeof e.size === 'number') i.size = e.size;
            i.mime = e.mimeType || null; if (isNative(i.mime)) i.native = true;
          } else if (e && e.exists === false) {
            i.gone = true; // deleted since the listing: nothing to move
          } else {
            const s = ctx.x.stat(ctx.oldAddr(i.path));
            if (s.ok) { i.old_id = s.data.id; i.revision = s.data.revision ?? null; i.size = s.data.size ?? i.size; }
            else if (NOT_FOUND.has(s.code)) i.gone = true;
            else { i.stat_failed = true; ctx.err(i.path, s.code, s.message); }
          }
        }
      });
    }
    // An item that can't be read is never silently left out of the move.
    if (inv.items.some((i) => i.stat_failed)) {
      inv.items.forEach((i) => { delete i.stat_failed; });
      throw new Stop({ result: 'stopped', reason: 'remote_error' });
    }
    inv.items = inv.items.filter((i) => i.old_id);
    inv.stage = 'scan';
  }
  const oldIds = new Set([inv.root.id, ...inv.items.map((i) => i.old_id)]);
  const re = tokenRegex(oldIds);
  if (inv.stage === 'scan') {
    const lightById = new Map((inv.light || []).map((i) => [i.old_id, i]));
    for (const i of inv.items) {
      if (i.type !== 'file' || i.scanned || i.native || i.skip) continue;
      if (!isText(i.path, i.size)) { i.scanned = true; continue; }
      const prevI = lightById.get(i.old_id);
      if (prevI && prevI.revision === i.revision && prevI.scanned && prevI.revision) { i.text = prevI.text; i.has_old_ids = prevI.has_old_ids; i.has_org_drive_id = prevI.has_org_drive_id; i.scanned = true; continue; }
      unit(ctx, () => {
        const r = ctx.x.read(ctx.oldAddr(i.path));
        if (!r.ok) { i.scanned = true; ctx.err(i.path, r.code, r.message); return; }
        const t = r.textMode ? (r.bytes.toString('utf8').includes(REPLACEMENT) ? null : r.bytes.toString('utf8')) : strictText(r.bytes);
        i.text = t !== null; i.scanned = true;
        if (t !== null) { i.has_old_ids = hasToken(t, re); i.has_org_drive_id = !!ctx.org.drive_id && t.includes(ctx.org.drive_id); }
      });
    }
    if (!inv.local_hits) inv.local_hits = localScan(ctx, re);
    inv.stage = inv.pointers ? (full ? 'perms' : 'summary') : 'index';
  }
  if (inv.stage === 'index') {
    if (!inv.candidates) {
      // inv.cand_prog: the index-folder listings in progress, checkpointed with the inventory.
      if (!isObj(inv.cand_prog)) inv.cand_prog = {};
      inv.candidates = indexCandidates(ctx, inv.cand_prog).map((c) => c.path);
      // Failed listings and pointer reads are counted (summary.pointer_scan_failed); the switch's
      // re-scan reads everything again and stops before any shared write if one still fails.
      inv.cand_failed = (inv.cand_prog.failed || []).length;
      inv.cand_prog = null;
    }
    if (!inv.pointers) inv.pointers = [];
    while (inv.cand_done < inv.candidates.length) {
      const p = inv.candidates[inv.cand_done];
      unit(ctx, () => {
        const ptr = readPointer(ctx, p, oldIds);
        if (ptr && ptr.error) inv.cand_failed = (inv.cand_failed || 0) + 1;
        else if (ptr) inv.pointers.push(ptr);
        inv.cand_done++;
      });
    }
    inv.stage = full ? 'perms' : 'summary';
  }
  if (inv.stage === 'perms') {
    const pPath = ctx.local('permissions.json');
    let pj = readJsonFile(pPath);
    if (!pj || pj.old_folder_id !== a.old_folder_id || !resumedInv) pj = { old_folder_id: a.old_folder_id, root_parent: null, items: {} };
    const save = () => writeJsonFile(pPath, pj);
    const prevCp = ctx.checkpointFn; ctx.checkpointFn = () => { save(); prevCp(); };
    const readOne = (addr) => {
      const r = ctx.x.perms(addr);
      if (!r.ok) return { error: { code: r.code, message: r.message } };
      if (!('visible' in r.data)) throw new Stop({ result: 'stopped', reason: 'adapter_too_old', detail: 'permission listing without visible' });
      return r.data;
    };
    // Each listing is read at most once per inventory pass (round 14): a listing is stamped with
    // read_at, the pass (inv.perm_pass, kept with this inventory), and a resumed call reads only the
    // listings not stamped with it, so listings that keep failing can't use up every call's budget.
    // A failed listing ({error}) is never kept as the item's sharing: it counts as unknown here, and
    // regrant-plan reads every listing again in its own pass.
    if (!inv.perm_pass) inv.perm_pass = newPass();
    const pass = inv.perm_pass;
    const needs = (l) => !l || l.read_at !== pass;
    const stamp = (l) => (l && typeof l === 'object' ? { ...l, read_at: pass } : l);
    if (needs(pj.items[inv.root.id])) unit(ctx, () => { pj.items[inv.root.id] = stamp(readOne(ctx.oldAddr(''))); });
    if (needs(pj.root_parent)) {
      unit(ctx, () => {
        const rl = pj.items[inv.root.id];
        if (!rl || rl.error) return; // the parent is known only from the root's own listing
        const pid = rl && rl.parent && rl.parent.id;
        if (!pid) { pj.root_parent = stamp({ visible: false, permissions: [], reason: 'no_parent' }); return; }
        const addr = ctx.backend === 'onedrive' ? `id:${rl.parent.drive_id || ctx.org.drive_id}:${pid}` : `id:${pid}`;
        pj.root_parent = stamp(readOne(addr));
      });
    }
    for (const i of inv.items) {
      if (!needs(pj.items[i.old_id])) continue;
      unit(ctx, () => { pj.items[i.old_id] = stamp(readOne(ctx.oldAddr(i.path))); });
    }
    save();
    ctx.checkpointFn = prevCp;
    inv.unknown_sharing = Object.values(pj.items).filter((l) => !l || l.visible === false || l.error).length;
    inv.perms_done = true;
    inv.stage = 'summary';
  }
  // summary
  inv.by_top_folder = topFolderCounts(inv.items);
  const files = inv.items.filter((i) => i.type === 'file' && !i.skip);
  const folders = inv.items.filter((i) => i.type === 'folder');
  const recognised = (inv.pointers || []).filter((p) => p.shape === 'recognised');
  const unrec = (inv.pointers || []).filter((p) => p.shape !== 'recognised');
  const rewrites = files.filter((i) => i.has_old_ids).length;
  const itemsN = files.length + folders.length;
  // Permission reads (round 13): the full inventory reads every item's sharing (plus the root and the
  // folder above it), and so does every regrant-plan pass. The estimate counts the full inventory and
  // one plan pass; each further plan (a re-plan) reads them all again. A light inventory's estimate
  // (before the full inventory) says so in estimate_assumes.
  const permPass = itemsN + 2;
  const est = estimate({ items: itemsN, text_rewrites: rewrites, pointers: recognised.length, perm_reads: 2 * permPass, verify_reads: 1 + 2 * folders.length });
  const perPlan = Math.ceil((permPass * RATES.perm) / 60);
  inv.summary = {
    full, folders: folders.length, files: files.length, bytes: files.reduce((s, i) => s + (i.size || 0), 0),
    by_top_folder: inv.by_top_folder, links: recognised.length + rewrites, pointers: recognised.length, in_item_rewrites: rewrites,
    unrecognised_pointers: unrec.length, unrecognised_pointer_paths: unrec.map((p) => p.path), pointer_scan_failed: inv.cand_failed || 0,
    unknown_sharing: full ? inv.unknown_sharing || 0 : null, local_hits: (inv.local_hits || []).length,
    estimate_minutes: est.range, estimate_text: est.text, web_url: inv.root.web_url,
    estimate_assumes: full ? null : `one sharing plan: the full inventory and each sharing plan read who has access to all ${itemsN} items (about ${perPlan} minute${perPlan === 1 ? '' : 's'} each), so each extra plan adds that`,
  };
  inv.complete = true; inv.stage = 'done'; inv.light = null; inv.candidates = null; inv.cand_prog = null;
  writeJsonFile(invPath, inv);
  ctx.summary = inv.summary;
  return { result: 'ok', state: null, next: full ? 'copy' : null };
}

// ---------------------------------------------------------------- copy (part B 2.6)

function chooseTarget(ctx, inv) {
  const names = spaceNames(ctx.org.org_uuid, ctx.org.org_id);
  const name = names[0];
  const st = ctx.x.stat(`id:root/${name}`);
  if (!st.ok && !NOT_FOUND.has(st.code)) throw stopFromErr(st, `id:root/${name}`);
  const orgJson = () => Buffer.from(JSON.stringify({ org_uuid: ctx.org.org_uuid || null, org_id: ctx.org.org_id || null, org_name: ctx.org.org_name || null, tagged: nowIso() }, null, 2) + '\n', 'utf8');
  if (!st.ok) {
    const keep = Buffer.from(`Agent-index private member space for ${ctx.org.org_name || ctx.org.org_id || 'your org'} ${EM_DASH} created ${nowIso().slice(0, 10)}`, 'utf8');
    const w = ctx.x.write(`id:root/${name}/.keep`, keep);
    if (!w.ok) {
      if (w.code === 'DUPLICATE_FILE') throw new Stop({ result: 'stopped', reason: 'concurrent_run' });
      if (classifyErr(w) === 'refused') throw stopFromErr(w, `id:root/${name}/.keep`);
    }
    const s2 = ctx.x.stat(`id:root/${name}`);
    if (!s2.ok) throw stopFromErr(s2, `id:root/${name}`);
    const t = { id: s2.data.id, drive_id: s2.data.drive_id ?? null, web_url: s2.data.web_url || null };
    ctx.x.write(`id:${t.id}/org.json`, orgJson());
    const s3 = ctx.x.stat(`id:root/${name}`);
    if (!s3.ok || s3.data.id !== t.id) throw new Stop({ result: 'stopped', reason: 'concurrent_run' });
    return t;
  }
  const t = { id: st.data.id, drive_id: st.data.drive_id ?? null, web_url: st.data.web_url || null };
  if (ctx.backend === 'gdrive' && ctx.org.drive_id && st.data.drive_id === ctx.org.drive_id) throw new Stop({ result: 'stopped', reason: 'target_in_use' });
  if (namesOtherOrg(ctx, `id:${t.id}/org.json`)) throw new Stop({ result: 'stopped', reason: 'target_in_use' });
  const l = ctx.x.list(`id:${t.id}`, true);
  if (!l.ok) throw stopFromErr(l, `id:${t.id}`);
  const names2 = (l.data.entries || []).map((e) => e.name);
  const other = names2.filter((n) => !['.keep', 'org.json', MOVE_DIR].includes(n) && !n.startsWith(MOVE_DIR + '/'));
  if (other.length) throw new Stop({ result: 'stopped', reason: 'target_in_use' });
  if (names2.includes(`${MOVE_DIR}/progress.json`)) throw new Stop({ result: 'stopped', reason: 'target_in_use' });
  if (!names2.includes('org.json')) ctx.x.write(`id:${t.id}/org.json`, orgJson());
  return t;
}

function switchGuard(ctx) {
  if (ctx.rec && (ctx.rec.state === 'switching' || ctx.rec.state === 'switched')) {
    throw new Stop({ result: 'stopped', reason: 'switch_in_progress', state: ctx.rec.state });
  }
}

// Copy one old-space file to the new space. preStat (mode `copy` only, on a resumed run): the
// destination may already hold this copy, so adopt it when its size matches. Catch-ups always pass
// preStat false: before the new space is live only the move writes there, but a collaborator (after
// the re-grant) or the member may have put a file at that path, so a catch-up never adopts or
// overwrites a same-named file it didn't record (catchUp checks the path itself first). An adopted copy has no known source revision
// (the source may have changed since it was copied), so it returns src: null, the caller records
// old_revision, old_size and old_modified as null and the next pre-switch catch-up carries the file
// again. A native Google file can't be read or written as bytes, so a found one is always adopted;
// it records the source's stat only when the source's last change is no later than the copy's
// (the copy was made after it, so it holds that version), otherwise src: null as above.
// A found destination whose size differs is overwritten in place, guarded by its revision, with
// the source's current bytes, never aifs_copy'd beside it (Google Drive would make a second
// same-named file; OneDrive refuses the name). The source stat is taken before those bytes are
// read, so a change in between is carried again later, never hidden. A `.keep` is written, never
// aifs_copy'd, since the folder step already made one. A destination stat that fails other than
// "not found" stops this file: copying on would risk a second same-named file.
function copyFile(ctx, it, srcRel, dstRel, preStat) {
  const x = ctx.x; const src = ctx.oldAddr(srcRel); const dst = ctx.newAddr(dstRel);
  let present = null;
  if (preStat) {
    const d = x.stat(dst);
    if (d.ok && it.native) {
      const s0 = x.stat(src);
      const current = s0.ok && s0.data.modified != null && d.data.modified != null && Date.parse(s0.data.modified) <= Date.parse(d.data.modified);
      return { ok: true, dst: d.data, src: current ? s0.data : null, adopted: true, how: 'copy' };
    }
    if (d.ok && (it.size == null || d.data.size === it.size)) return { ok: true, dst: d.data, src: null, adopted: true, how: 'copy' };
    if (!d.ok && !NOT_FOUND.has(d.code)) return { ok: false, code: d.code, message: d.message };
    if (d.ok) present = d.data;
  }
  const s = x.stat(src);
  if (!s.ok) return { ok: false, code: s.code, message: s.message, gone: NOT_FOUND.has(s.code) };
  const viaWrite = present !== null || baseOf(dstRel) === '.keep';
  const c = viaWrite ? { ok: false } : x.copy(src, dst);
  let landed = c.ok;
  if (!c.ok && !viaWrite) {
    // A copy that timed out or hit a backend error may still land (03h F177a): look again before
    // falling back to read and write. Any other error goes straight to the fallback.
    const d = (c.code === 'EXEC_TIMEOUT' || c.code === 'BACKEND_ERROR') ? statSettled(ctx, dst) : x.stat(dst);
    landed = d.ok;
    if (!d.ok && !NOT_FOUND.has(d.code)) return { ok: false, code: d.code, message: d.message };
  }
  if (!landed) {
    const r = x.read(src);
    if (!r.ok) return { ok: false, code: r.code, message: r.message };
    if (r.textMode && r.bytes.toString('utf8').includes(REPLACEMENT)) return { ok: false, code: 'NOT_EXACT', message: 'the adapter returned text-mode content' };
    const w = x.write(dst, r.bytes, present ? { ifRevision: present.revision } : {});
    if (!w.ok) {
      // In place: a failed guarded write (someone saved the copy in between) is not retried here.
      if (present) return { ok: false, code: w.code, message: w.message };
      const d = x.stat(dst); if (!d.ok) return { ok: false, code: w.code, message: w.message };
    }
  }
  // A copy the backend reported done can take a few seconds to show at its path (OneDrive between
  // drives, finding 177): a not-found is looked at again before it counts (03h F177a).
  const d = c.ok ? statSettled(ctx, dst) : x.stat(dst);
  if (!d.ok) return { ok: false, code: d.code, message: d.message };
  return { ok: true, dst: d.data, src: s.data, how: 'copy' };
}

// Stat an item that should exist; on not-found wait 2, 3 and 5 s and look again (03h F177a). Each
// wait checks the budget first: with less than the reserve left it throws Budget, and the unit
// runs again on the next call (copyFile adopts a copy that landed meanwhile).
const SETTLE_WAITS_MS = [2000, 3000, 5000];
function statSettled(ctx, addr) {
  let d = ctx.x.stat(addr);
  for (const w of SETTLE_WAITS_MS) {
    if (d.ok || !NOT_FOUND.has(d.code)) return d;
    if (ctx.x.timeLeft() - w < ctx.reserveMs) throw new Budget();
    ctx.sleep(w);
    d = ctx.x.stat(addr);
  }
  return d;
}

// Synchronous sleep (the executor calls are synchronous too); tests inject opts.sleep.
function sleepMs(ms) { Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms); }

// The progress record's entry for a copy made (or adopted) by copyFile. An adopted copy has
// src: null (unknown source version), except a native Google file known to be current.
function copyEntry(rel, r, native) {
  const s = r.src;
  return { path: rel, new_id: r.dst.id, old_revision: s ? s.revision ?? null : null, old_modified: s ? s.modified ?? null : null,
    old_size: s ? s.size ?? null : null, new_revision_written: r.dst.revision ?? null, web_url: r.dst.web_url || null,
    expected_size: native ? null : (s ? s.size ?? null : r.dst.size ?? null), how: 'copy', at: nowIso() };
}

function ensureFolder(ctx, rel) {
  const w = ctx.x.write(ctx.newAddr(`${rel}/.keep`), Buffer.alloc(0));
  const d = ctx.x.stat(ctx.newAddr(rel));
  if (!d.ok) throw stopFromErr(w.ok ? d : w, rel);
  ctx.lastFolderWebUrl = d.data.web_url || null; // kept with the folder entry (03h F179)
  return d.data.id;
}

// copy_failed (mode `copy`, or a pre-switch or switch catch-up; after the per-item "couldn't copy" /
// "couldn't carry" lines): an old item that can never be read would otherwise stop every run with
// no way out.
const COPY_FAILED_LINE = "I haven't switched you over: the items above couldn't be carried to your new space. If one of them can't be opened at all (for example a Google Site or a shortcut), move it out of your old space or ask your admin, then say @ai:update.";

function modeCopy(ctx) {
  adapterCheck(ctx);
  const found = findRecord(ctx);
  if (found) attachRecord(ctx, found);
  switchGuard(ctx);
  if (ctx.rec && ctx.rec.state !== 'copying') return { result: 'ok', state: ctx.rec.state, next: nextFor(ctx.rec.state) };
  // A resumed copy claims the record: a second run on the same revision stops here, before any write.
  if (ctx.rec) saveRecord(ctx);
  if (!ctx.rec) {
    const inv = readJsonFile(ctx.local('inventory.json'));
    if (!inv || !inv.complete || !inv.full) throw new Stop({ result: 'stopped', reason: 'inventory_missing', detail: 'run inventory with full:true first' });
    const target = chooseTarget(ctx, inv);
    ctx.rec = newRecord(ctx, inv, target);
    const addr = recAddr(target.id);
    const body = Buffer.from(JSON.stringify(ctx.rec) + '\n', 'utf8');
    const w = ctx.x.write(addr, body);
    if (!w.ok) {
      if (w.code === 'DUPLICATE_FILE' || classifyErr(w) === 'conflict') throw new Stop({ result: 'stopped', reason: 'concurrent_run' });
      if (classifyErr(w) === 'refused') throw stopFromErr(w, addr);
    }
    const back = loadRecordAt(ctx, addr);
    if (!back || back.rec.run_nonce !== ctx.rec.run_nonce) throw new Stop({ result: 'stopped', reason: 'concurrent_run' });
    ctx.recRev = back.rev;
    attachRecord(ctx, back); ctx.resumed = false;
    writeJsonFile(ctx.local('target.json'), { new_folder_id: target.id, org_uuid: ctx.org.org_uuid || null });
  }
  const rec = ctx.rec;
  ctx.checkpointFn = () => saveRecord(ctx);
  rec.id_map[rec.old.folder_id] = rec.new.folder_id;
  const items = rec.inventory.items;
  for (const f of items.filter((i) => i.type === 'folder').sort((a, b) => depth(a.path) - depth(b.path))) {
    if (rec.folders[f.old_id]) continue;
    unit(ctx, () => { const nid = ensureFolder(ctx, f.path); rec.folders[f.old_id] = { path: f.path, new_id: nid, web_url: ctx.lastFolderWebUrl || null }; rec.id_map[f.old_id] = nid; });
  }
  rec.copy_failed = [];
  for (const f of items.filter((i) => i.type === 'file' && !i.skip)) {
    if (rec.copies[f.old_id]) continue;
    unit(ctx, () => {
      const r = copyFile(ctx, f, f.path, f.path, ctx.resumed);
      if (!r.ok) {
        if (r.gone) { ctx.line(`${f.path} was deleted from your old space during the move, so it wasn't copied.`); rec.notes.push({ deleted: f.old_id, path: f.path, at: nowIso() }); f.skip = true; return; }
        rec.copy_failed.push({ old_id: f.old_id, path: f.path, code: r.code });
        ctx.err(f.path, r.code, r.message); return;
      }
      rec.id_map[f.old_id] = r.dst.id;
      rec.copies[f.old_id] = copyEntry(f.path, r, f.native);
    });
  }
  if (rec.copy_failed.length) {
    for (const c of rec.copy_failed) ctx.line(`I couldn't copy ${c.path} to your new space, so I haven't switched you over. Nothing was lost; it's still in your old space.`);
    ctx.line(COPY_FAILED_LINE);
    saveRecord(ctx);
    throw new Stop({ result: 'stopped', reason: 'copy_failed' });
  }
  rec.state = 'copied';
  saveRecord(ctx);
  return { result: 'ok', state: 'copied', next: 'prepare' };
}

function nextFor(state) {
  return { copying: 'copy', copied: 'prepare', prepared: 'regrant-plan', regranted: 'catch-up', verified: 'switch', switching: 'switch', switched: null }[state] || null;
}

// ---------------------------------------------------------------- prepare (part B 2.7)

function transformOpts(ctx) {
  const rec = ctx.rec;
  // id_remap: a new copy verify created again (its earlier new id -> its current one), so a copy
  // that already names the earlier new id is pointed at the current one.
  const map = { ...(isObj(rec.id_remap) ? rec.id_remap : {}), ...rec.id_map };
  return { map, re: tokenRegex(Object.keys(map)), driveValue: ctx.driveValue(), orgDriveId: ctx.org.drive_id || null };
}

// Stat, read and rewrite a new copy's in-item ids, then write it back guarded by the stat's revision.
// A conflict (someone saved the copy in between) re-reads and re-transforms their version, at most 2
// attempts. A copy that needs no change (already rewritten by a write that landed unconfirmed) takes
// the stat's revision as new_revision_written. Returns {done, wrote, stats, old_ids}.
// A copy someone else saved since the move last wrote it (its revision isn't new_revision_written)
// is edited: its links are still rewritten, on their version (the write is a transform of the bytes
// read at the stat's revision and guarded by it, so it never replaces their edit), but the move
// never adopts it as its own write: new_revision_written stays as it was, so a later guarded "over"
// conflicts and the old space's version goes beside it, and its size is no longer the move's to
// check (expected_size null).
function rewriteCopy(ctx, oldId) {
  const rec = ctx.rec; const c = rec.copies[oldId]; const addr = ctx.newAddr(c.path);
  for (let attempt = 0; attempt < 2; attempt++) {
    const s = ctx.x.stat(addr);
    // gone: the copy was deleted or renamed in the new space; the caller decides (verify's size
    // check creates it again before the switch; after it, the rewrite is dropped and noted).
    if (!s.ok) { if (NOT_FOUND.has(s.code)) return { done: false, gone: true }; ctx.err(c.path, s.code, s.message); return { done: false }; }
    const r = ctx.x.read(addr);
    if (!r.ok) { if (NOT_FOUND.has(r.code)) return { done: false, gone: true }; ctx.err(c.path, r.code, r.message); return { done: false }; }
    const t = strictText(r.bytes);
    if (t === null || (r.textMode && t.includes(REPLACEMENT))) return { done: true, wrote: false, old_ids: [] };
    // c.pending_write: a hash of the bytes of the move's last rewrite whose result wasn't confirmed
    // (kept with the record, which the caller saves before its stop). A copy holding exactly those
    // bytes is the move's own write that landed unconfirmed, not an edit. Lost in a crash, it errs
    // on the safe side (taken as an edit).
    const ours = !!c.pending_write && c.pending_write === sha16b(r.bytes);
    const edited = c.new_revision_written != null && s.data.revision !== c.new_revision_written && !ours;
    const markEdited = () => {
      c.expected_size = null;
      if (!rec.notes.some((n) => n.edited_in_new_space === oldId)) rec.notes.push({ edited_in_new_space: oldId, path: c.path, at: nowIso() });
    };
    const o = transformOpts(ctx);
    const out = rewriteText(c.path, t, o);
    const oldIds = o.re ? [...new Set(t.match(o.re) || [])].filter((id) => o.map[id] !== undefined && o.map[id] !== id) : [];
    if (out.stats.org_drive_elsewhere && !rec.notes.some((n) => n.org_drive_id_left === c.path)) rec.notes.push({ org_drive_id_left: c.path });
    if (!out.changed) {
      if (edited) markEdited();
      else if (s.data.revision != null) { c.new_revision_written = s.data.revision; if (ours) c.expected_size = r.bytes.length; }
      delete c.pending_write;
      return { done: true, wrote: false, stats: out.stats, old_ids: [] };
    }
    // Never an unguarded write: with no revision to guard by, nothing is written (the next run
    // tries again).
    if (s.data.revision == null) { ctx.err(c.path, 'NO_REVISION', 'the copy has no revision to guard the link rewrite by'); return { done: false }; }
    const bytes = Buffer.from(out.text, 'utf8');
    if (!edited) c.pending_write = sha16b(bytes);
    const w = ctx.x.write(addr, bytes, { ifRevision: s.data.revision });
    if (w.ok) {
      delete c.pending_write;
      if (edited) markEdited();
      else { c.new_revision_written = w.data.revision; c.expected_size = bytes.length; c.how = 'rewrite'; }
      return { done: true, wrote: true, stats: out.stats, old_ids: oldIds };
    }
    // Someone else saved the copy at the same moment and their version couldn't be put back: told
    // to the member (as for pointers and the handshake), never replaced silently.
    const d = w.details || {};
    if (w.code === 'REVISION_CONFLICT' && (d.restored === false || d.restored === 'uncertain')) recordOtherSave(ctx, c.path, d);
    if (classifyErr(w) === 'conflict') continue;
    ctx.err(c.path, w.code, w.message); return { done: false };
  }
  ctx.err(c.path, 'REVISION_CONFLICT', 'the copy kept changing while its links were updated');
  return { done: false };
}

function modePrepare(ctx) {
  adapterCheck(ctx);
  const found = findRecord(ctx);
  if (!found) throw new Stop({ result: 'stopped', reason: 'no_record' });
  attachRecord(ctx, found);
  switchGuard(ctx);
  const rec = ctx.rec;
  if (rec.state === 'copying') return { result: 'stopped', reason: 'not_ready', state: rec.state, next: 'copy' };
  if (rec.state !== 'copied') return { result: 'ok', state: rec.state, next: nextFor(rec.state) };
  saveRecord(ctx); // claim the record: a second run on the same revision stops here, before any write
  ctx.checkpointFn = () => saveRecord(ctx);
  // A copy gone from the new space never stops prepare: verify's size check creates it again (with
  // its links rewritten) before the switch (goneRewrite).
  const gone = new Set();
  for (const it of rec.inventory.items) {
    if (it.type !== 'file' || !it.has_old_ids || !rec.copies[it.old_id]) continue;
    const key = rec.copies[it.old_id].path;
    if (rec.in_item_rewrites[key] && rec.in_item_rewrites[key].done) continue;
    unit(ctx, () => {
      const r = rewriteCopy(ctx, it.old_id);
      const prevIds = (rec.in_item_rewrites[key] && rec.in_item_rewrites[key].old_ids) || [];
      rec.in_item_rewrites[key] = { old_ids: [...new Set([...prevIds, ...(r.old_ids || [])])], drive_fields: r.stats ? r.stats.drive_fields : 0, done: !!r.done };
      if (r.gone) gone.add(key);
    });
  }
  if (Object.entries(rec.in_item_rewrites).some(([k, v]) => !v.done && !gone.has(k))) {
    saveRecord(ctx);
    throw new Stop({ result: 'stopped', reason: 'remote_error' });
  }
  const known = new Set(rec.pointer_changes.map((p) => p.path));
  for (const p of rec.inventory.pointers) {
    if (known.has(p.path)) continue;
    const ids = {}; let ok = true;
    for (const id of p.ids) { if (rec.id_map[id]) ids[id] = rec.id_map[id]; else ok = false; }
    rec.pointer_changes.push({ path: p.path, ids, drive_action: p.drive_action, state: ok ? 'pending' : 'unrecognised', attempts: 0, error: ok ? null : 'id not in the id map' });
  }
  for (const p of rec.inventory.unrecognised_pointers || []) {
    if (!known.has(p) && !rec.pointer_changes.some((x) => x.path === p)) rec.pointer_changes.push({ path: p, ids: {}, drive_action: 'none', state: 'unrecognised', attempts: 0, error: null });
  }
  rec.state = 'prepared';
  saveRecord(ctx);
  return { result: 'ok', state: 'prepared', next: 'regrant-plan' };
}

// ---------------------------------------------------------------- regrant-plan (part B 2.8)

function loadPermissionChanges() {
  try { return require('../permission-changes/permission-changes.js'); } catch (e) {
    throw new Stop({ result: 'stopped', reason: 'rules_unavailable', detail: 'lib/permission-changes/permission-changes.js could not be loaded: ' + e.message });
  }
}

function allItems(ctx) {
  const rec = ctx.rec; const seen = new Set(); const out = [];
  for (const i of rec.inventory.items) { if (i.skip) continue; seen.add(i.old_id); out.push({ old_id: i.old_id, path: (rec.copies[i.old_id] || rec.folders[i.old_id] || i).path, type: i.type }); }
  for (const [id, f] of Object.entries(rec.folders)) if (!seen.has(id)) { seen.add(id); out.push({ old_id: id, path: f.path, type: 'folder' }); }
  for (const [id, c] of Object.entries(rec.copies)) if (!seen.has(id)) { seen.add(id); out.push({ old_id: id, path: c.path, type: 'file' }); }
  return out;
}

function ensurePermissions(ctx) {
  const rec = ctx.rec; const pPath = ctx.local('permissions.json');
  let pj = readJsonFile(pPath);
  if (!pj || pj.old_folder_id !== rec.old.folder_id) pj = { old_folder_id: rec.old.folder_id, root_parent: null, items: {} };
  const prev = ctx.checkpointFn; ctx.checkpointFn = () => { writeJsonFile(pPath, pj); if (prev) prev(); };
  const readOne = (addr) => {
    const r = ctx.x.perms(addr);
    if (!r.ok) return { error: { code: r.code, message: r.message } };
    if (!('visible' in r.data)) throw new Stop({ result: 'stopped', reason: 'adapter_too_old', detail: 'permission listing without visible' });
    return r.data;
  };
  const root = rec.old.folder_id;
  // Every plan pass reads every listing fresh (round 13): permissions.json is kept per computer and
  // a listing cached by the inventory, an earlier pass or another run on this computer may be out of
  // date (a grant added or removed in the old space since). Each listing stored here is stamped with
  // read_at: the pass (rec.regrant.perm_pass, set by regrant-plan and cleared once the plan is
  // recorded), so a pass stopped by the time budget resumes and reads only what it hasn't read in
  // this pass. Round 14: a listing is read at most once per pass, whatever it gave (a listing, {gone}
  // or {error}), and only a listing stamped with exactly this pass counts as read: the stamps are
  // compared for equality, never ordered, since passes may be started on computers whose clocks
  // differ. A failed read ({error}) is never planned from (it would read as "nobody has access"): it
  // stops the pass below, and the next pass (a later run) reads it again; an item kept as gone is
  // checked again in the next pass too (round 9), since it may only have been renamed or moved
  // inside the space.
  const pass = rec.regrant.perm_pass || newPass();
  const needs = (l) => !l || l.read_at !== pass;
  const stamp = (l) => (l && typeof l === 'object' ? { ...l, read_at: pass } : l);
  if (needs(pj.items[root])) unit(ctx, () => { pj.items[root] = stamp(readOne(ctx.oldAddr(''))); });
  if (needs(pj.root_parent)) unit(ctx, () => {
    const rl = pj.items[root];
    // The parent is known only from the root's own listing; when that failed in this pass, an
    // earlier pass's parent listing is dropped rather than planned from.
    if (!rl || rl.error) { pj.root_parent = null; return; }
    const pid = rl.parent && rl.parent.id;
    pj.root_parent = stamp(pid ? readOne(ctx.backend === 'onedrive' ? `id:${rl.parent.drive_id || ctx.org.drive_id}:${pid}` : `id:${pid}`) : { visible: false, permissions: [], reason: 'no_parent' });
  });
  const items = allItems(ctx);
  for (const it of items) {
    if (!needs(pj.items[it.old_id])) continue;
    unit(ctx, () => {
      let l = readOne(ctx.oldAddr(it.path));
      // Not found by its recorded path: read it by id (round 9), since a rename or a move inside the
      // old space (on another computer, before this plan) changes the path but not the item. Only
      // when the id is not found either is the item gone from the old space (deleted or moved out
      // since the inventory): no sharing to carry, no error, nothing planned for it.
      if (l.error && NOT_FOUND.has(l.error.code)) l = readOne(ctx.oldAddr('', it.old_id));
      pj.items[it.old_id] = stamp(l.error && NOT_FOUND.has(l.error.code) ? { gone: true } : l);
    });
  }
  writeJsonFile(pPath, pj);
  ctx.checkpointFn = prev;
  // The member chose to carry on without the listings that keep failing (accept_unreadable): those
  // items are planned as unknown sharing (planRegrant treats {error} as unknown), never as "nobody
  // has access", and the unknown-items question follows.
  if (ctx.a.accept_unreadable === true) return pj;
  // Any listing still failed: stop. The next run reads those again.
  const pathOf = new Map([[root, ''], ...items.map((i) => [i.old_id, i.path])]);
  const errors = [];
  const rl = pj.items[root];
  if (rl && rl.error) errors.push({ path: '', code: rl.error.code, message: rl.error.message || '' });
  if (pj.root_parent && pj.root_parent.error) errors.push({ path: '(the folder your space is in)', code: pj.root_parent.error.code, message: pj.root_parent.error.message || '' });
  for (const [id, l] of Object.entries(pj.items)) {
    if (id === root || !l || !l.error || !pathOf.has(id)) continue;
    errors.push({ path: pathOf.get(id), code: l.error.code, message: l.error.message || '' });
  }
  // detail sharing_unreadable (round 9): the agent's "try later / carry on" question is for this stop
  // only; any other remote_error goes by the text's Stop reasons.
  if (errors.length) throw new Stop({ result: 'stopped', reason: 'remote_error', detail: 'sharing_unreadable', errors });
  return pj;
}

function modeRegrantPlan(ctx) {
  adapterCheck(ctx);
  const found = findRecord(ctx);
  if (!found) throw new Stop({ result: 'stopped', reason: 'no_record' });
  attachRecord(ctx, found);
  switchGuard(ctx);
  const rec = ctx.rec;
  if (!stateAtLeast(rec.state, 'prepared')) return { result: 'stopped', reason: 'not_ready', state: rec.state, next: nextFor(rec.state) };
  ctx.checkpointFn = () => saveRecord(ctx);
  const pc = loadPermissionChanges();
  // A plan pass (round 13): every listing is read fresh once per pass. Round 14: a pass the time
  // budget interrupts resumes only on a continue:true re-invocation in the same run (as the catch-up
  // cursor does) and reads only the listings not stamped with it; any other call (the run after try
  // later, carry on, unknown_named, declined_rows) starts a new pass and reads everyone's access again.
  if (!rec.regrant.perm_pass || ctx.a.continue !== true) { rec.regrant.perm_pass = newPass(); saveRecord(ctx); }
  const pj = ensurePermissions(ctx);
  const plan = planRegrant({
    items: allItems(ctx), rootId: rec.old.folder_id, perms: pj, idMap: rec.id_map, me: ctx.a.member_identity || {},
    backend: ctx.backend, orgDriveId: ctx.org.drive_id, declinedRows: ctx.a.declined_rows || [], unknownNamed: ctx.a.unknown_named || [],
    inheritance: pc.inheritance, driveRootId: ctx.org.drive_root_id || null,
  });
  rec.regrant.planned_at = nowIso();
  // The pre-switch catch-up won't verify until every row of this (the latest) plan has a recorded
  // result (applied, failed or declined): the permission-changes procedure runs between this mode
  // and that one. Rows are kept without names: resource, recipient hash and role.
  rec.regrant.planned_changes = plan.changes.length;
  rec.regrant.planned = plan.changes.map((c) => ({ resource: c.resource, h: recipientHash(c.recipient, rec.new.folder_id), role: c.role }));
  // The last full plan (no declined_rows; a declined_rows second table never replaces it), with the
  // run of the latest row recorded before it and the items whose sharing it couldn't read. The rows
  // gate drops a stuck row whose grant this plan no longer has (round 12).
  if (!(ctx.a.declined_rows || []).length) {
    const g = rec.regrant;
    g.full_planned = rec.regrant.planned.map((p) => ({ ...p }));
    g.full_planned_at = rec.regrant.planned_at;
    g.full_planned_run = Math.max(0, ...g.rows.map((r) => r.run || 0), ...g.declined.map((r) => r.run || 0));
    g.full_planned_unknown = plan.unknown.map((u) => u.new_id).filter(Boolean);
  }
  // A re-plan needs a new verify.
  if (rec.state === 'verified') rec.state = 'regranted';
  for (const u of plan.unknown) if (!rec.regrant.unknown_items.includes(u.old_id)) rec.regrant.unknown_items.push(u.old_id);
  // This plan covers the new items a catch-up found shared (it re-reads permissions.json).
  delete rec.regrant.replan_items;
  // The pass is over: the next regrant-plan reads every listing again.
  delete rec.regrant.perm_pass;
  saveRecord(ctx);
  ctx.summary = { regrant: plan };
  return { result: 'ok', state: rec.state, next: 'catch-up' };
}

// ---------------------------------------------------------------- regrant results and the gate (part B 2.9)

// Append the rows of a regrant result file (once per file content). Returns the number of rows appended.
function applyRegrantResults(ctx) {
  const f = ctx.a.regrant_result_file;
  if (!f) return 0;
  const raw = fs.readFileSync(nativePath(f), 'utf8').replace(BOM_RE, '');
  const digest = sha16(raw);
  const rec = ctx.rec;
  if (rec.regrant.applied_files.includes(digest)) return 0;
  const before = rec.regrant.rows.length + rec.regrant.declined.length;
  let arr = JSON.parse(raw);
  if (!Array.isArray(arr)) arr = [arr];
  const maxRun = Math.max(0, ...rec.regrant.rows.map((r) => r.run || 0), ...rec.regrant.declined.map((r) => r.run || 0));
  arr.forEach((res, i) => {
    const run = maxRun + 1 + i;
    for (const row of (res && res.rows) || []) {
      if (row.op && row.op !== 'share') continue;
      const n = row.row ?? row.n;
      if (row.state === 'declined') rec.regrant.declined.push({ run, n, resource: row.resource, role: row.role, recipient_hash: recipientHash(row.recipient, rec.new.folder_id), state: 'declined' });
      else rec.regrant.rows.push({ run, n, resource: row.resource, recipient: row.recipient, role: row.role, state: row.state });
    }
    if (res && res.run_result) rec.regrant.run_result = res.run_result;
  });
  rec.regrant.applied_files.push(digest);
  if (!stateAtLeast(rec.state, 'regranted')) rec.state = 'regranted';
  const added = rec.regrant.rows.length + rec.regrant.declined.length - before;
  // New rows must pass the gate (rows, then the sharing check) before the switch goes on. The flag
  // is saved with the rows, so a budget stop or crash before the gate passes never skips it.
  if (added) rec.regrant.gate_pending = true;
  return added;
}

// The latest recorded row per grant (resource, recipient, role); declined rows matched by recipient_hash.
function latestRows(rec) {
  const m = new Map();
  const all = [...rec.regrant.rows.map((r) => ({ ...r, h: recipientHash(r.recipient, rec.new.folder_id) })), ...rec.regrant.declined.map((r) => ({ ...r, h: r.recipient_hash }))];
  all.sort((a, b) => (a.run - b.run) || (a.n - b.n));
  for (const r of all) m.set(`${r.resource}|${r.h}|${r.role}`, r);
  return [...m.values()];
}

// The re-shared items and their new links (03h F179): one entry per resource with an applied or
// no-op row, {path, web_url}; people are not named (the member confirmed the table).
function sharedItems(rec, latest, ctx) {
  const byId = new Map([[rec.new.folder_id, { path: '', web_url: rec.new.web_url || null }]]);
  for (const f of Object.values(rec.folders)) byId.set(f.new_id, { path: f.path, web_url: f.web_url || null });
  for (const c of Object.values(rec.copies)) byId.set(c.new_id, { path: c.path, web_url: c.web_url || null });
  const out = []; const seen = new Set();
  for (const r of latest) {
    if (r.state !== 'applied' && r.state !== 'skipped_noop') continue;
    const id = String(r.resource || '').replace(/^id:/, '');
    if (seen.has(id)) continue; seen.add(id);
    const it = byId.get(id);
    let url = it ? it.web_url : null;
    // A copy written outside copyEntry (a catch-up's adoption) has no web_url kept: one stat, best
    // effort (never a reason to stop the finished switch).
    if (!url && ctx) { try { const st = ctx.x.stat(`id:${id}`); if (st.ok) url = st.data.web_url || null; } catch { /* leave it out */ } }
    out.push({ path: it ? it.path || '(your new space)' : '(an item in your new space)', web_url: url });
  }
  return out;
}

// Once the move is completely finished the record keeps no names (03h F176, D1): the sharing rows
// become counts. Anyone with read access to the whole new space can read the record.
function trimRegrant(rec) {
  const g = rec.regrant; if (!g || g.trimmed) return;
  const latest = latestRows(rec);
  g.trimmed = { applied: latest.filter((r) => r.state === 'applied' || r.state === 'skipped_noop').length,
    declined: latest.filter((r) => r.state === 'declined').length,
    people: new Set(latest.filter((r) => r.state === 'applied' || r.state === 'skipped_noop').map((r) => r.h)).size, at: nowIso() };
  g.rows = []; g.declined = [];
  if (Array.isArray(g.planned)) g.planned = [];
  if (Array.isArray(g.full_planned)) g.full_planned = [];
}

// The rows of the latest regrant plan with no recorded result (matched on resource, recipient
// hash and role); null when regrant-plan hasn't run (or ran before rows were kept).
function regrantWithoutResult(rec) {
  const g = rec.regrant;
  if (!g.planned_at || !Array.isArray(g.planned)) return null;
  const have = new Set(latestRows(rec).map((r) => `${r.resource}|${r.h}|${r.role}`));
  return g.planned.filter((p) => !have.has(`${p.resource}|${p.h}|${p.role}`)).length;
}

function grantCovered(ctx, newIdChain, recipient, role, ownId) {
  const rec = ctx.rec; const h = recipientHash(recipient, rec.new.folder_id);
  // After the rows are trimmed (03h F176) the new copy's own sharing answers: covered when the
  // person already has at least that role there (directly or inherited).
  if (rec.regrant && rec.regrant.trimmed) {
    const at = ownId || newIdChain[0];
    if (!at) return false;
    ctx.permCache = ctx.permCache || new Map();
    if (!ctx.permCache.has(at)) { const pr = ctx.x.perms(`id:${at}`); ctx.permCache.set(at, pr.ok ? pr.data : null); }
    const listing = ctx.permCache.get(at);
    return !!listing && listPerms(listing).some((e) => lc(e.subject) === lc(recipient) && rank(mapRole(e.role)) >= rank(role));
  }
  for (const r of latestRows(rec)) {
    const rid = String(r.resource || '').replace(/^id:/, '');
    if (!newIdChain.includes(rid) || r.h !== h) continue;
    // A declined row covers only the item's own id: declining a folder row never hides a direct
    // grant on an item inside it (planRegrant brings those back as a second table; review 11).
    if (r.state === 'declined') { if (ownId && rid === ownId) return true; continue; }
    if (rank(r.role) >= rank(role)) return true;
  }
  return false;
}

// ---------------------------------------------------------------- catch-up (part B 2.9)

function newIdChain(ctx, rel) {
  const rec = ctx.rec; const chain = [];
  const byPath = new Map(Object.values(rec.folders).map((f) => [f.path, f.new_id]));
  for (const c of Object.values(rec.copies)) byPath.set(c.path, c.new_id);
  let p = rel;
  while (p) { if (byPath.has(p)) chain.push(byPath.get(p)); p = dirOf(p); }
  chain.push(rec.new.folder_id);
  return chain;
}

function changedVs(c, carried, st, modified) {
  const same = (rev, size, mod) => (st.revision == null ? (mod != null && mod === modified) : (rev === st.revision && (size == null || st.size == null || size === st.size)));
  if (c && same(c.old_revision, c.old_size, c.old_modified)) return false;
  for (const k of carried) if (same(k.old_revision, k.old_size, k.old_modified)) return false;
  return true;
}

function today() { return nowIso().slice(0, 10); }

function freeName(ctx, dir, mk) {
  for (let n = 1; n < 50; n++) {
    const name = mk(n);
    const s = ctx.x.stat(ctx.newAddr(joinRel(dir, name)));
    // Free only when really not there: a stat that failed any other way returns null (the caller
    // carries nothing), since writing on could make a second same-named file.
    if (!s.ok) return NOT_FOUND.has(s.code) ? name : null;
  }
  return mk(Date.now());
}

// aifs_copy a native Google file beside the same-named file in the new space (it can't be read or
// written as bytes). Returns the carry result or null (nothing carried; the caller says so).
function nativeBeside(ctx, rel) {
  const dir = dirOf(rel);
  const name = freeName(ctx, dir, (n) => `${baseOf(rel)} (updated in old space ${today()})${n > 1 ? ' ' + n : ''}`);
  if (name === null) return null;
  const cp = ctx.x.copy(ctx.oldAddr(rel), ctx.newAddr(joinRel(dir, name)));
  const s = ctx.x.stat(ctx.newAddr(joinRel(dir, name)));
  if (!cp.ok && !s.ok) return null;
  return { new_id: s.ok ? s.data.id : null, new_revision_written: s.ok ? s.data.revision : null, name: joinRel(dir, name) };
}

function readOld(ctx, rel) {
  const r = ctx.x.read(ctx.oldAddr(rel));
  if (!r.ok) return { ok: false, code: r.code, message: r.message };
  if (r.textMode && r.bytes.toString('utf8').includes(REPLACEMENT)) return { ok: true, exact: false, bytes: r.bytes };
  return { ok: true, exact: true, bytes: r.bytes };
}

// The old space's bytes with the id map applied (as prepare's rewrite). Returns {bytes, old_ids}:
// old_ids are the ids it replaced (keys of the map), recorded by noteRewrite.
function transformBytes(ctx, rel, bytes) {
  const none = { bytes, old_ids: [] };
  if (!isText(rel, bytes.length)) return none;
  const t = strictText(bytes);
  if (t === null) return none;
  const o = transformOpts(ctx);
  if (!hasToken(t, o.re)) return none;
  const out = rewriteText(rel, t, o);
  if (!out.changed) return none;
  const oldIds = [...new Set(t.match(o.re) || [])].filter((id) => o.map[id] !== undefined && o.map[id] !== id);
  return { bytes: Buffer.from(out.text, 'utf8'), old_ids: oldIds };
}

// A catch-up wrote the copy at rel with these ids replaced: they go into in_item_rewrites[rel], so a
// copy verify later creates again (id_remap) has its links in this copy rewritten too.
function noteRewrite(ctx, rel, oldIds) {
  const rec = ctx.rec;
  if (!oldIds || !oldIds.length) return;
  const prev = rec.in_item_rewrites[rel] || {};
  rec.in_item_rewrites[rel] = { old_ids: [...new Set([...(prev.old_ids || []), ...oldIds])], drive_fields: prev.drive_fields || 0, done: true };
}

// The in_item_rewrites entries not done (a catch-up's link rewrite that failed, or a copy whose links
// named a copy verify created again): the copy's links are rewritten now. Called at the end of every
// catch-up and by verify. skip: keys that failed in this very call (the next run retries them).
// A retry that settles clears the copy's pending_write. Returns the keys retried and still not done.
function retryRewrites(ctx, skip) {
  const rec = ctx.rec; const left = [];
  for (const [key, v] of Object.entries(rec.in_item_rewrites)) {
    if (v.done || (skip && skip.has(key))) continue;
    const oid = Object.keys(rec.copies).find((k) => rec.copies[k].path === key);
    if (!oid) continue;
    unit(ctx, () => {
      const r = rewriteCopy(ctx, oid);
      v.old_ids = [...new Set([...(v.old_ids || []), ...(r.old_ids || [])])];
      v.done = !!r.done;
      if (r.done) { delete rec.copies[oid].pending_write; return; }
      if (r.gone) { goneRewrite(ctx, key, v); return; }
      left.push(key);
    });
  }
  return left;
}

// A copy whose link rewrite isn't done is gone from the new space (deleted or renamed). After the
// switch the rewrite is dropped and noted (there is nothing left to rewrite; never counted as not
// carried, so it can't keep the catch-up pending for ever). Before it, it is left not done and not
// counted: verify's size check creates the copy again, and its own retryRewrites rewrites it.
function goneRewrite(ctx, key, v) {
  const rec = ctx.rec;
  if (rec.state !== 'switched') return;
  v.done = true; v.gone = true;
  if (!rec.notes.some((n) => n.rewrite_dropped === key)) rec.notes.push({ rewrite_dropped: key, path: key, at: nowIso() });
}

// isNew: the item is new in the old space (a same-named file was already in the new space).
function writeConflictCopy(ctx, rel, bytes, phase, it, st, cr, isNew) {
  const dir = dirOf(rel);
  const name = freeName(ctx, dir, (n) => conflictName(baseOf(rel), today(), n));
  if (name === null) return null;
  const w = ctx.x.write(ctx.newAddr(joinRel(dir, name)), bytes);
  const s = ctx.x.stat(ctx.newAddr(joinRel(dir, name)));
  if (!w.ok && !s.ok) return null;
  cr.conflicts++;
  if (isNew) ctx.line(`${rel} is new in your old space, and your new space already has a file with that name, so I saved the old space's version beside it as "${joinRel(dir, name)}". Compare them and keep what you want.`);
  else ctx.line(`${rel} had been changed in both places since the move, so I kept both: your new space's version is unchanged, and the old space's version is saved beside it as "${joinRel(dir, name)}". Compare them and keep what you want.`);
  return { how: 'conflict_copy', new_id: s.ok ? s.data.id : null, new_revision_written: w.ok ? w.data.revision : (s.ok ? s.data.revision : null), name: joinRel(dir, name) };
}

function carry(ctx, it, st, how, res, phase) {
  const rec = ctx.rec;
  const entry = { old_id: it.old_id, path: it.path, old_revision: st.revision ?? null, old_modified: it.modified ?? null, old_size: st.size ?? null,
    how, new_id: res.new_id || null, new_revision_written: res.new_revision_written || null, phase, at: nowIso() };
  if (res.name) entry.copy_path = res.name;
  rec.carried.push(entry);
  // .keep files are not counted for the member (03h F169j); kept in the cursor's counts across calls
  const cur = rec.catch_up_run && rec.catch_up_run.cr;
  if (cur && baseOf(it.path) === '.keep') cur.keeps = (cur.keeps || 0) + 1;
  return entry;
}

// Read the sharing of a new old-space item and decide what to do with its direct grants.
// Before the switch (pre), a grant to set up again stops the run with regrant_needed: need() adds it
// to the cursor's cr.regrantNeeded (recipient hash, never the address: the cursor is saved in the
// record) and the item's old id to rec.regrant.replan_items (durable, ids only; cleared by
// regrant-plan), so a stop that drops the cursor never loses it. In a switch whose shared writes
// started (the switch can't go back) the member is told straight away instead, as after the switch.
function checkNewItemSharing(ctx, it, phase, cr) {
  const rec = ctx.rec;
  const pre = phase === 'pre_switch' || (phase === 'switch' && !rec.shared_writes_started);
  const need = (entry) => {
    cr.regrantNeeded.push(entry);
    if (!Array.isArray(rec.regrant.replan_items)) rec.regrant.replan_items = [];
    if (!rec.regrant.replan_items.includes(it.old_id)) rec.regrant.replan_items.push(it.old_id);
  };
  const pPath = ctx.local('permissions.json');
  const pj = readJsonFile(pPath) || { old_folder_id: rec.old.folder_id, root_parent: null, items: {} };
  const r = ctx.x.perms(ctx.oldAddr(it.path));
  const couldnt = `I couldn't check who had access to ${it.path}; share it in your new space if anyone still needs it.`;
  // Before the switch a failed read is a re-plan (regrant_needed): regrant-plan reads the item's
  // sharing again (it has no listing in permissions.json) and its own stop-or-carry-on applies, so
  // the switch never goes ahead without the item's grants. After the switch the member is told.
  if (!r.ok) {
    if (pre) {
      ctx.err(it.path, r.code, r.message);
      const kept = pj.items[it.old_id];
      if (kept && !kept.error) { delete pj.items[it.old_id]; writeJsonFile(pPath, pj); }
      need({ path: it.path, old_id: it.old_id, unknown: true });
      return;
    }
    ctx.line(couldnt); return;
  }
  if (!('visible' in r.data)) {
    if (pre) throw new Stop({ result: 'stopped', reason: 'adapter_too_old', detail: 'permission listing without visible' });
    ctx.line(couldnt); return;
  }
  pj.items[it.old_id] = r.data; writeJsonFile(pPath, pj);
  if (r.data.visible === false) {
    if (pre) { if (!rec.regrant.unknown_items.includes(it.old_id)) need({ path: it.path, old_id: it.old_id, unknown: true }); }
    else ctx.line(couldnt);
    return;
  }
  const pc = ctx.pc || loadPermissionChanges();
  const parentId = dirOf(it.path) === '' ? rec.old.folder_id : (allItems(ctx).find((x) => x.path === dirOf(it.path)) || {}).old_id;
  let parentListing = parentId ? pj.items[parentId] : null;
  if (parentListing && parentListing.error) parentListing = null; // a failed read is never a listing
  if (parentId && !parentListing) {
    // Not in this computer's permissions.json (regrant-plan ran on another computer): read the
    // parent now. Without it an entry with inherited: null (OneDrive's direct grants) can't be told.
    const pr = ctx.x.perms(ctx.oldAddr(parentId === rec.old.folder_id ? '' : dirOf(it.path)));
    if (pr.ok && 'visible' in pr.data) { parentListing = pr.data; pj.items[parentId] = pr.data; writeJsonFile(pPath, pj); }
  }
  const me = ctx.a.member_identity || {};
  const self = new Set([lc(me.email), lc(me.sharing_identity)].filter(Boolean));
  const chain = newIdChain(ctx, it.path);
  for (const e of listPerms(r.data)) {
    if (!e.subject || self.has(lc(e.subject)) || isLinkLike(e)) continue;
    if (!['reader', 'commenter', 'writer', 'owner'].includes(e.role)) continue;
    if (e.role === 'owner' && ctx.backend !== 'onedrive') continue;
    const how = pc.inheritance(e, parentListing);
    if (how === 'inherited') continue;
    if (how === 'unknown' && (e.subject_type === 'site_group' || !addressable(e.subject))) continue;
    if (!addressable(e.subject)) {
      // No address the procedure could share with: never a regrant row; the member is told.
      ctx.line(`${it.path} was shared with ${e.subject} in your old space; I can't set that up again for you, so share it in your new space if they still need it.`);
      continue;
    }
    if (grantCovered(ctx, chain, e.subject, mapRole(e.role), rec.id_map[it.old_id] || null)) continue;
    if (how === 'unknown') {
      // Direct or not can't be told (the parent's sharing couldn't be read): before the switch an
      // opt-in row (regrant-plan plans one; a declined row on the item's own id matches by
      // recipient_hash, so it isn't asked again); after it, the member is told.
      if (pre) need({ path: it.path, old_id: it.old_id, new_id: rec.id_map[it.old_id] || null, recipient_hash: recipientHash(e.subject, rec.new.folder_id), role: mapRole(e.role), unknown: true });
      else ctx.line(`I can't tell whether ${e.subject} was given ${it.path} directly; share it again in your new space if they still need it.`);
      continue;
    }
    if (pre) need({ path: it.path, old_id: it.old_id, new_id: rec.id_map[it.old_id] || null, recipient_hash: recipientHash(e.subject, rec.new.folder_id), role: mapRole(e.role) });
    else ctx.line(`${it.path} was shared with ${e.subject} in your old space; share it again in your new space if they still need it.`);
  }
}

// The new copy's revision when it already holds exactly `bytes` (another run carried this change):
// {id, revision}; otherwise null.
function sameAsNew(ctx, rel, bytes) {
  const s = ctx.x.stat(ctx.newAddr(rel));
  if (!s.ok) return null;
  const r = ctx.x.read(ctx.newAddr(rel));
  if (!r.ok || (r.textMode && r.bytes.toString('utf8').includes(REPLACEMENT))) return null;
  return r.bytes.equals(bytes) ? { id: s.data.id, revision: s.data.revision ?? null } : null;
}

function otherOrgCheck(ctx) {
  if (namesOtherOrg(ctx, ctx.oldAddr('org.json'))) throw new Stop({ result: 'stopped', reason: 'other_org' });
}

// The catch-up cursor, rec.catch_up_run (saved with every checkpoint, so a budget `partial` resumes
// instead of listing and stating everything again): {phase, listing_started, list (the per-folder
// fallback listing in progress), entries ([path, 'd'|'f', size, modified], once the listing is
// complete), stats (one per entry: null = not yet stated, 0 = gone, [id, revision, size, native]),
// cr (the counts so far; cr.regrantNeeded names nobody: path, ids, recipient_hash and role), done
// (the catch-up finished; a pre-switch verify may still be running),
// verify_checked, verify_problems, sharing_checked (verify's progress)}. It is reused only by a
// re-invocation with continue:true in the same phase; the caller deletes it when the mode is done.
function newCursor(phase) {
  return { phase, listing_started: null, list: null, entries: null, stats: null, done: false,
    cr: { carried: 0, conflicts: 0, regrantNeeded: [], notCarried: 0, statFailed: 0 },
    verify_checked: [], verify_problems: [], sharing_checked: [] };
}
function endCursor(ctx) { delete ctx.rec.catch_up_run; }
function compactStat(st) {
  if (st && st.exists === false) return 0;
  if (!st || st.success === false || !st.id) return null; // not kept: stated again on resume
  return [st.id, st.revision ?? null, st.size ?? null, (st.native === true || isNative(st.mimeType)) ? 1 : 0];
}
function expandStat(c) {
  if (c === 0) return { exists: false };
  return { success: true, exists: true, id: c[0], revision: c[1], size: c[2], native: c[3] === 1 };
}

// orgChecked: the caller ran otherOrgCheck already (before claiming the record).
function catchUp(ctx, phase, orgChecked) {
  const rec = ctx.rec; const pre = phase === 'pre_switch' || phase === 'switch';
  let cur = rec.catch_up_run;
  if (!(ctx.a.continue === true && isObj(cur) && cur.phase === phase && isObj(cur.cr))) { cur = newCursor(phase); rec.catch_up_run = cur; }
  const cr = cur.cr;
  if (!Array.isArray(cr.regrantNeeded)) cr.regrantNeeded = [];
  if (cur.done) return cr; // finished in an earlier call of this run (its verify or pointers weren't)
  cr.notCarried = 0; cr.statFailed = 0; // recounted: what wasn't carried is tried again
  const notCarriedLine = (p) => ctx.line(`I couldn't carry ${p} over to your new space; it's still in your old space.`);
  // A copy's link rewrite that failed is recorded not done and counted as not carried: the end of
  // this (or a later) catch-up retries it, so it is never lost.
  const rewriteFailed = new Set();
  const rewriteAfterCopy = (p, id) => {
    const r = rewriteCopy(ctx, id);
    if (r.done) { noteRewrite(ctx, p, r.old_ids); return; }
    const prev = rec.in_item_rewrites[p];
    rec.in_item_rewrites[p] = { old_ids: (prev || {}).old_ids || [], drive_fields: 0, done: false };
    // The copy is gone again already: dropped and noted after the switch, left to verify's
    // re-create before it; never counted as not carried (goneRewrite).
    if (r.gone) { goneRewrite(ctx, p, rec.in_item_rewrites[p]); rewriteFailed.add(p); return; }
    rewriteFailed.add(p); cr.notCarried++; notCarriedLine(p);
  };
  if (!orgChecked) otherOrgCheck(ctx);
  if (!Array.isArray(cur.entries)) {
    if (!cur.listing_started) cur.listing_started = nowIso();
    if (!isObj(cur.list)) cur.list = {};
    const ents = listTree(ctx, ctx.oldAddr(''), cur.list).filter((e) => !(e.path === '.keep' || e.path === 'org.json'));
    cur.entries = ents.map((e) => [e.path, e.type === 'folder' ? 'd' : 'f', e.size ?? null, e.modified ?? null]);
    cur.stats = cur.entries.map(() => null);
    cur.list = null;
  }
  const listingStarted = cur.listing_started;
  const entries = cur.entries.map((e) => ({ path: e[0], type: e[1] === 'd' ? 'folder' : 'file', size: e[2], modified: e[3] }));
  const stats = new Map();
  const todo = [];
  entries.forEach((e, i) => { if (cur.stats[i] === null || cur.stats[i] === undefined) todo.push(i); else stats.set(e.path, expandStat(cur.stats[i])); });
  for (let k = 0; k < todo.length; k += BATCH) {
    const part = todo.slice(k, k + BATCH);
    unit(ctx, () => {
      const m = statBatchRobust(ctx, part.map((i) => ctx.oldAddr(entries[i].path)));
      for (const i of part) {
        const st = m.get(ctx.oldAddr(entries[i].path));
        const c = compactStat(st);
        cur.stats[i] = c;
        stats.set(entries[i].path, c === null ? st : expandStat(c));
      }
    });
  }
  const seen = new Set();
  // Only `exists: false` means gone. An entry that failed or is missing is never read as deleted:
  // the item recorded at that path counts as seen, and it is reported as not carried.
  const usable = (st) => !!st && st.success !== false && st.exists !== false && !!st.id;
  const idAtPath = (p) => {
    for (const [id, f] of Object.entries(rec.folders)) if (f.path === p) return id;
    for (const [id, c] of Object.entries(rec.copies)) if (c.path === p) return id;
    return null;
  };
  const statFailed = (e, st) => {
    const id = idAtPath(e.path); if (id) seen.add(id);
    cr.notCarried++; cr.statFailed++;
    const er = (st && st.error) || {};
    ctx.err(e.path, er.code || 'STAT_FAILED', er.message || 'the item could not be checked in your old space');
    notCarriedLine(e.path);
  };
  const folders = entries.filter((e) => e.type === 'folder').sort((a, b) => depth(a.path) - depth(b.path));
  for (const e of folders) {
    const st = stats.get(e.path);
    if (st && st.exists === false) continue;
    if (!usable(st)) { statFailed(e, st); continue; }
    const id = st.id; seen.add(id);
    const known = rec.folders[id];
    if (known && known.path === e.path) continue;
    unit(ctx, () => {
      const nid = ensureFolder(ctx, e.path);
      if (known) ctx.line(`${known.path} was moved to ${e.path} in your old space during the move; your new space has both.`);
      rec.folders[id] = { path: e.path, new_id: nid, web_url: ctx.lastFolderWebUrl || null }; rec.id_map[id] = nid;
      // A renamed or moved folder (known) gets the sharing check too (round 9): its new-space folder
      // is a new one, so a grant applied on the earlier one isn't on it.
      checkNewItemSharing(ctx, { old_id: id, path: e.path, type: 'folder' }, phase, cr);
    });
  }
  for (const e of entries.filter((x) => x.type === 'file')) {
    const st = stats.get(e.path);
    if (st && st.exists === false) continue;
    if (!usable(st)) { statFailed(e, st); continue; }
    const id = st.id; seen.add(id);
    const c = rec.copies[id];
    const carriedFor = rec.carried.filter((k) => k.old_id === id);
    const it = { old_id: id, path: e.path, modified: e.modified, size: st.size, native: st.native === true || isNative(st.mimeType) };
    if (c && c.path === e.path && !changedVs(c, carriedFor, st, e.modified)) continue;
    // A new or renamed file already carried at this revision (a conflict copy beside a same-named
    // file in the new space) is not carried again.
    if ((!c || c.path !== e.path) && !changedVs(null, carriedFor.filter((k) => k.path === e.path), st, e.modified)) continue;
    unit(ctx, () => {
      if (!c || c.path !== e.path) {
        // new, or renamed / moved inside the old space. In every phase a same-named file in the new
        // space that the move never recorded (the member's, or a collaborator's after the re-grant)
        // is never adopted or overwritten, unless it already holds exactly these bytes (an earlier
        // run's copy, raw or already rewritten). A stat that fails other than "not found" carries
        // nothing: writing on would make a second same-named file on Google Drive.
        const prevPath = c ? c.path : null;
        // asPhase: a copy kept beside a same-named file isn't in rec.copies, so a regrant row
        // planned for it before the switch would have no item: its sharing is told to the member.
        // A renamed or moved file gets the check too (round 9): its new copy is a new item, so a
        // grant applied on the earlier copy isn't on it (before the switch: regrant_needed, and the
        // re-plan sets it up on id_map's new copy; after it: the member is told).
        const sharingOrMoved = (asPhase) => {
          if (prevPath) ctx.line(`${prevPath} was moved to ${e.path} in your old space during the move; your new space has both.`);
          checkNewItemSharing(ctx, it, asPhase || phase, cr);
        };
        const ns = ctx.x.stat(ctx.newAddr(e.path));
        if (!ns.ok && !NOT_FOUND.has(ns.code)) { cr.notCarried++; ctx.err(e.path, ns.code, ns.message); notCarriedLine(e.path); return; }
        if (ns.ok) {
          if (baseOf(e.path) === '.keep') {
            // The folder step made it: written unguarded, never a conflict copy.
            const src = readOld(ctx, e.path);
            if (!src.ok) { cr.notCarried++; ctx.err(e.path, src.code, src.message); notCarriedLine(e.path); return; }
            const w = ctx.x.write(ctx.newAddr(e.path), src.bytes);
            const s = ctx.x.stat(ctx.newAddr(e.path));
            if (!s.ok) { cr.notCarried++; ctx.err(e.path, (w.ok ? s : w).code, (w.ok ? s : w).message); notCarriedLine(e.path); return; }
            rec.id_map[id] = s.data.id;
            rec.copies[id] = { path: e.path, new_id: s.data.id, old_revision: st.revision ?? null, old_modified: e.modified ?? null, old_size: st.size ?? null,
              new_revision_written: s.data.revision ?? null, expected_size: s.data.size ?? null, how: 'copy', at: nowIso() };
            carry(ctx, it, st, 'over', { new_id: s.data.id, new_revision_written: s.data.revision ?? null }, phase); cr.carried++;
            return;
          }
          if (it.native) {
            const nb = nativeBeside(ctx, e.path);
            if (!nb) { cr.notCarried++; notCarriedLine(e.path); return; }
            carry(ctx, it, st, 'native_beside', nb, phase); cr.carried++; cr.conflicts++;
            if (prevPath) ctx.line(`${e.path} was changed in your old space; the new version is saved beside your copy as "${nb.name}".`);
            else ctx.line(`${e.path} is new in your old space, and your new space already has a file with that name, so I saved the old space's version beside it as "${nb.name}". Compare them and keep what you want.`);
            sharingOrMoved('post_switch');
            return;
          }
          const src = readOld(ctx, e.path);
          if (!src.ok || !src.exact) { cr.notCarried++; if (!src.ok) ctx.err(e.path, src.code, src.message); notCarriedLine(e.path); return; }
          const tb = transformBytes(ctx, e.path, src.bytes); const bytes = tb.bytes;
          const sameT = sameAsNew(ctx, e.path, bytes);
          const sameRaw = sameT ? null : (bytes !== src.bytes ? sameAsNew(ctx, e.path, src.bytes) : null);
          const same = sameT || sameRaw;
          if (same) {
            rec.id_map[id] = same.id;
            rec.copies[id] = { path: e.path, new_id: same.id, old_revision: st.revision ?? null, old_modified: e.modified ?? null, old_size: st.size ?? null,
              new_revision_written: same.revision, expected_size: (sameRaw ? src.bytes : bytes).length, how: 'copy', at: nowIso() };
            // An earlier run's raw copy: its links are rewritten now, as after a copy.
            if (sameRaw) rewriteAfterCopy(e.path, id);
            else noteRewrite(ctx, e.path, tb.old_ids);
            carry(ctx, it, st, 'over', { new_id: same.id, new_revision_written: rec.copies[id].new_revision_written }, phase); cr.carried++;
            sharingOrMoved();
            return;
          }
          const cc = writeConflictCopy(ctx, e.path, bytes, phase, it, st, cr, !prevPath);
          if (!cc) { cr.notCarried++; notCarriedLine(e.path); return; }
          carry(ctx, it, st, 'conflict_copy', cc, phase); cr.carried++;
          sharingOrMoved('post_switch');
          return;
        }
        const r = copyFile(ctx, it, e.path, e.path, false);
        if (!r.ok) { ctx.err(e.path, r.code, r.message); cr.notCarried++; notCarriedLine(e.path); return; }
        rec.id_map[id] = r.dst.id;
        rec.copies[id] = copyEntry(e.path, r, it.native);
        if (isText(e.path, r.dst.size) && !it.native) rewriteAfterCopy(e.path, id);
        const res = { new_id: r.dst.id, new_revision_written: rec.copies[id].new_revision_written };
        carry(ctx, { ...it, ...(r.src ? {} : { modified: null }) }, r.src || {}, 'new', res, phase); cr.carried++;
        sharingOrMoved();
        return;
      }
      if (it.native) {
        const nb = nativeBeside(ctx, e.path);
        if (!nb) { cr.notCarried++; notCarriedLine(e.path); return; }
        carry(ctx, it, st, 'native_beside', nb, phase);
        cr.carried++;
        ctx.line(`${e.path} was changed in your old space; the new version is saved beside your copy as "${nb.name}".`);
        return;
      }
      const src = readOld(ctx, e.path);
      if (!src.ok) { cr.notCarried++; ctx.err(e.path, src.code, src.message); notCarriedLine(e.path); return; }
      if (!src.exact) {
        if (pre) {
          ctx.line(`I couldn't read ${e.path} exactly on this adapter version; update the adapter, then say @ai:update.`);
          throw new Stop({ result: 'stopped', reason: 'verify_failed' });
        }
        const dir = dirOf(e.path);
        const name = freeName(ctx, dir, (n) => conflictName(baseOf(e.path), today(), n));
        if (name === null) { cr.notCarried++; notCarriedLine(e.path); return; }
        const cp = ctx.x.copy(ctx.oldAddr(e.path), ctx.newAddr(joinRel(dir, name)));
        const s = ctx.x.stat(ctx.newAddr(joinRel(dir, name)));
        if (!cp.ok && !s.ok) { cr.notCarried++; ctx.line(`I couldn't carry ${e.path} over to your new space; it's still in your old space.`); return; }
        carry(ctx, it, st, 'conflict_copy', { new_id: s.ok ? s.data.id : null, new_revision_written: s.ok ? s.data.revision : null, name: joinRel(dir, name) }, phase);
        cr.carried++; cr.conflicts++;
        ctx.line(`${e.path} was changed in your old space; it's saved beside your copy as "${joinRel(dir, name)}". Compare them and keep what you want.`);
        return;
      }
      const tb = transformBytes(ctx, e.path, src.bytes); const bytes = tb.bytes;
      const tryOver = (guard) => ctx.x.write(ctx.newAddr(e.path), bytes, { ifRevision: guard });
      let decision = 'over';
      let nst = null;
      if (!pre) {
        // Unguarded only when the new copy is really gone: a stat that failed any other way
        // (BACKEND_ERROR, EXEC_TIMEOUT) carries nothing, so an edit there is never written over.
        nst = ctx.x.stat(ctx.newAddr(e.path));
        if (!nst.ok && !NOT_FOUND.has(nst.code)) { cr.notCarried++; ctx.err(e.path, nst.code, nst.message); notCarriedLine(e.path); return; }
        decision = keepBothDecision(c, nst.ok ? nst : null);
      } else if (c.pending_write) {
        // The move's own link rewrite landed unconfirmed (pending_write): a copy holding exactly
        // those bytes is the move's write, not an edit, so its revision is the guard for the "over"
        // (instead of a conflict copy beside the move's own write).
        const ps = ctx.x.stat(ctx.newAddr(e.path));
        const pr = ps.ok && ps.data.revision != null ? ctx.x.read(ctx.newAddr(e.path)) : null;
        if (pr && pr.ok && sha16b(pr.bytes) === c.pending_write) { c.new_revision_written = ps.data.revision; c.expected_size = pr.bytes.length; delete c.pending_write; }
      }
      // An over-write onto an existing copy is always guarded: with no recorded revision to guard
      // by, the old version goes beside it instead (never an unguarded write over a possible edit).
      if (decision === 'over' && (pre || nst.ok) && c.new_revision_written == null) decision = 'conflict_copy';
      if (decision === 'over') {
        const guard = (pre || nst.ok) ? c.new_revision_written : undefined;
        const w = tryOver(guard);
        if (w.ok) {
          c.new_revision_written = w.data.revision; c.expected_size = bytes.length; delete c.pending_write;
          if (pre) { c.old_revision = st.revision ?? null; c.old_size = st.size ?? null; c.old_modified = e.modified ?? null; }
          noteRewrite(ctx, e.path, tb.old_ids);
          carry(ctx, it, st, 'over', { new_id: c.new_id, new_revision_written: w.data.revision }, phase); cr.carried++;
          return;
        }
        // A same-moment save by someone else that couldn't be put back is told, never replaced silently.
        const wd = w.details || {};
        if (w.code === 'REVISION_CONFLICT' && (wd.restored === false || wd.restored === 'uncertain')) recordOtherSave(ctx, e.path, wd);
        if (classifyErr(w) !== 'conflict') { cr.notCarried++; ctx.err(e.path, w.code, w.message); notCarriedLine(e.path); return; }
        decision = 'conflict_copy';
      }
      // Another run (or install) already wrote these very bytes: adopt them, no conflict copy.
      const same = sameAsNew(ctx, e.path, bytes);
      if (same) {
        c.new_revision_written = same.revision; c.expected_size = bytes.length; delete c.pending_write;
        if (pre) { c.old_revision = st.revision ?? null; c.old_size = st.size ?? null; c.old_modified = e.modified ?? null; }
        noteRewrite(ctx, e.path, tb.old_ids);
        carry(ctx, it, st, 'over', { new_id: c.new_id, new_revision_written: same.revision }, phase); cr.carried++;
        return;
      }
      const cc = writeConflictCopy(ctx, e.path, bytes, phase, it, st, cr);
      if (!cc) { cr.notCarried++; notCarriedLine(e.path); return; }
      // The new copy now holds someone else's edit: its size is no longer the move's to check.
      // new_revision_written is kept, so a later change is never written over that edit.
      c.expected_size = null;
      carry(ctx, it, st, 'conflict_copy', cc, phase); cr.carried++;
    });
  }
  // Link rewrites left not done by an earlier run (or call) are retried in every phase.
  for (const key of retryRewrites(ctx, rewriteFailed)) { cr.notCarried++; notCarriedLine(key); }
  // deleted in the old space: never deleted in the new space; listed once. Not decided at all when
  // any stat failed: an item that couldn't be checked is never reported as deleted.
  if (!cr.statFailed) {
    for (const [id, c] of Object.entries(rec.copies)) {
      if (seen.has(id) || rec.notes.some((n) => n.deleted === id)) continue;
      rec.notes.push({ deleted: id, path: c.path, at: nowIso() });
      ctx.line(`${c.path} was deleted from your old space; your new space still has it.`);
    }
  }
  rec.catch_ups.push({ phase, listing_started: listingStarted, at: nowIso(), carried: cr.carried, conflicts: cr.conflicts,
    ...(cr.notCarried ? { not_carried: cr.notCarried } : {}), ...(cr.statFailed ? { stat_failed: cr.statFailed } : {}) });
  cur.done = true; cur.entries = null; cur.stats = null; // only the counts are needed from here on
  // Before the switch an unchecked item stops the run: the move never switches past it.
  if (pre && cr.statFailed) { endCursor(ctx); saveRecord(ctx); throw new Stop({ result: 'stopped', reason: 'remote_error' }); }
  return cr;
}

// ---------------------------------------------------------------- verify (part B 2.9)

// The rows gate: the latest recorded row of every confirmed grant is applied, skipped_noop or
// declined. Returns the bad rows, with the member line and rec.verify set when there are any.
// Only a row on an item's current new id is gated (round 10; round 9 skipped only id_remap keys).
// A row whose resource is no longer any item's current new id (a copy verify created again, or the
// earlier copy of an item renamed or moved in the old space) is skipped: its grant has been planned
// again on the current copy (remapRegrant / the regrant_needed re-plan), so that plan's results decide it.
function rowsGate(ctx) {
  const rec = ctx.rec;
  const pathOfNew = new Map([[rec.new.folder_id, '']]);
  for (const f of Object.values(rec.folders)) pathOfNew.set(f.new_id, f.path);
  for (const c of Object.values(rec.copies)) pathOfNew.set(c.new_id, c.path);
  const rid = (r) => String(r.resource || '').replace(/^id:/, '');
  const latest = latestRows(rec);
  const idOfPath = new Map([...pathOfNew].map(([id, p]) => [p, id]));
  // The ids of the item and of every folder above it, up to the space itself.
  const chainOf = (r) => { const chain = []; let p = pathOfNew.get(rid(r)); for (;;) { chain.push(idOfPath.get(p)); if (p === '') break; p = dirOf(p); } return chain; };
  // Round 12 (1): a row whose grant an applied (or already-in-place) row on the same item or a folder
  // above it already gives, at the same or a higher role, is in effect: it isn't gated (a re-plan
  // never lists it again, and a skipped_noop can't be declined).
  const inPlace = latest.filter((r) => r.state === 'applied' || r.state === 'skipped_noop');
  const coveredByApplied = (r) => { const chain = chainOf(r); return inPlace.some((o) => o.h === r.h && rank(o.role) >= rank(r.role) && chain.includes(rid(o))); };
  // Round 12 (2): a row recorded before the last full plan (no declined_rows), whose grant that plan
  // no longer has on the item or a folder above it at the same or a higher role, is dropped: the
  // grant is gone from the old space (or its role went down), so nobody needs it. Never when that
  // plan couldn't read the item's sharing, or when the latest plan (a second table) still lists it.
  const g = rec.regrant;
  const full = Array.isArray(g.full_planned) && g.full_planned_at ? g.full_planned : null;
  const unknownIds = new Set(g.full_planned_unknown || []);
  const planned = new Set((Array.isArray(g.planned) ? g.planned : []).map((p) => `${p.resource}|${p.h}|${p.role}`));
  const goneFromPlan = (r) => {
    if (!full || !((r.run || 0) <= (g.full_planned_run || 0)) || unknownIds.has(rid(r))) return false;
    if (planned.has(`${r.resource}|${r.h}|${r.role}`)) return false;
    const chain = chainOf(r);
    return !full.some((p) => p.h === r.h && rank(p.role) >= rank(r.role) && chain.includes(rid(p)));
  };
  const open = latest.filter((r) => r.state !== 'declined' && r.state !== 'applied' && r.state !== 'skipped_noop'
    && pathOfNew.has(rid(r)) && !coveredByApplied(r));
  const dropped = open.filter(goneFromPlan);
  const bad = open.filter((r) => !dropped.includes(r));
  // The member line names the item by its path (the space itself for the root), the id only if none.
  const where = (r) => { const p = pathOfNew.get(rid(r)); return p === undefined ? r.resource : (p === '' ? 'your new space' : p); };
  // A dropped row is noted once (kept without names: resource, recipient hash, role, run and n).
  if (!Array.isArray(g.dropped_rows)) g.dropped_rows = [];
  for (const r of dropped) {
    if (g.dropped_rows.some((d) => d.resource === r.resource && d.h === r.h && d.role === r.role && d.run === r.run && d.n === r.n)) continue;
    g.dropped_rows.push({ resource: r.resource, h: r.h, role: r.role, run: r.run, n: r.n, at: nowIso() });
    ctx.line(`${r.recipient} no longer has that access to ${where(r)} in your old space, so I've left out the sharing change for them that didn't apply.`);
  }
  if (bad.length) {
    ctx.line(`${bad.length} of the sharing changes you confirmed didn't apply (${bad.map((r) => `${r.recipient} on ${where(r)}`).join('; ')}). Your collaborators would lose access if I switched now. Say @ai:update to try again, or tell me to drop those lines.`);
    rec.verify = { ...(rec.verify || {}), at: nowIso(), counts_ok: null, sizes_ok: null, sharing_ok: false, problems: bad.map((r) => ({ kind: 'row_not_applied', resource: r.resource, state: r.state })) };
  }
  return bad;
}

// The sharing check on the new space: entries nobody confirmed (extra), confirmed grants not there
// (missing) and listings that couldn't be read. rec.verify.problems never holds who (only
// member_lines name people): {kind, path}. Returns the reason to stop with, or null.
// cur (the pre-switch catch-up cursor, optional): items whose sharing already checked out in an
// earlier call of this run (sharing_checked) are not read again; an item with a problem is never
// kept there, so it is read again and reported by the call that finishes.
function sharingCheck(ctx, cur) {
  const rec = ctx.rec; const latest = latestRows(rec);
  const okIds = cur && Array.isArray(cur.sharing_checked) ? cur.sharing_checked : null;
  const okSet = new Set(okIds || []);
  const me = ctx.a.member_identity || {};
  const self = new Set([lc(me.email), lc(me.sharing_identity)].filter(Boolean));
  const applied = latest.filter((r) => r.state === 'applied' || r.state === 'skipped_noop');
  const pathOfNew = new Map([[rec.new.folder_id, '']]);
  for (const f of Object.values(rec.folders)) pathOfNew.set(f.new_id, f.path);
  for (const c of Object.values(rec.copies)) pathOfNew.set(c.new_id, c.path);
  const targets = new Set([rec.new.folder_id, ...Object.values(rec.folders).map((f) => f.new_id)]);
  for (const r of applied) { const id = String(r.resource).replace(/^id:/, ''); if (pathOfNew.has(id)) targets.add(id); }
  const firstFile = new Map();
  for (const c of Object.values(rec.copies)) { const d = dirOf(c.path); if (!firstFile.has(d)) firstFile.set(d, c.new_id); }
  for (const id of firstFile.values()) targets.add(id);
  const extra = []; const missing = []; const unreadable = [];
  for (const id of targets) {
    if (okSet.has(id)) continue;
    unit(ctx, () => {
      const p = pathOfNew.get(id) ?? '';
      const n0 = extra.length + missing.length;
      const r = ctx.x.perms(`id:${id}`);
      if (!r.ok || r.data.visible === false) { unreadable.push({ kind: 'sharing_unreadable', path: p }); return; }
      // (after the checks below) a clean item is kept as checked for this run
      const markOk = () => { if (okIds && extra.length + missing.length === n0) okIds.push(id); };
      const ancestors = [p]; let d = p; while (d !== '') { d = dirOf(d); ancestors.push(d); }
      const expected = applied.filter((row) => { const rid = String(row.resource).replace(/^id:/, ''); return ancestors.includes(pathOfNew.get(rid)) && pathOfNew.has(rid); });
      const entries = listPerms(r.data);
      for (const e of entries) {
        const s = lc(e.subject);
        if (!s || self.has(s)) continue;
        if (!expected.some((row) => lc(row.recipient) === s)) extra.push({ who: e.subject, path: p || '(your new space)' });
      }
      for (const row of expected.filter((x) => String(x.resource).replace(/^id:/, '') === id)) {
        if (!entries.some((e) => lc(e.subject) === lc(row.recipient) && rank(mapRole(e.role)) >= rank(row.role))) missing.push({ who: row.recipient, path: p || '(your new space)' });
      }
      markOk();
    });
  }
  if (extra.length) {
    rec.verify = { ...(rec.verify || {}), at: nowIso(), counts_ok: true, sizes_ok: true, sharing_ok: false, problems: extra.map((x) => ({ kind: 'sharing_extra', path: x.path })) };
    for (const x of extra) ctx.line(`Someone has access to your new space that you didn't confirm: ${x.who} on ${x.path}. I haven't switched you. Check the sharing in your ${ctx.backend === 'onedrive' ? 'OneDrive' : 'My Drive'}, then say @ai:update.`);
    return 'sharing_extra';
  }
  if (missing.length || unreadable.length) {
    rec.verify = { ...(rec.verify || {}), at: nowIso(), counts_ok: true, sizes_ok: true, sharing_ok: false, problems: [...missing.map((x) => ({ kind: 'sharing_missing', path: x.path })), ...unreadable] };
    for (const x of missing) ctx.line(`${x.who} doesn't have the access you confirmed on ${x.path} yet, so I haven't switched you. Say @ai:update to try again.`);
    for (const x of unreadable) ctx.line(`I couldn't read the sharing on ${x.path || '(your new space)'} in your new space, so I haven't switched you. Say @ai:update to try again.`);
    return 'regrant_incomplete';
  }
  return null;
}

// A copy verify created again has a new id. Decided from the latest recorded row of each grant on
// the earlier id (not from the latest plan, which a declined_rows re-plan replaces): a latest row
// that is declined moves to the new id (that one entry, by run and n) and stays declined; any other
// latest row is a confirmed grant lost with the deleted copy, so the plan gets a row for it on the
// new id, which needs a result again (`regrant_results_missing` until the sharing is set up once
// more). A declined entry a later row superseded stays where it is. The latest plan's own rows on the
// earlier id move too. Returns true when a confirmed grant was lost.
function remapRegrant(rec, prevId, newId) {
  const from = `id:${prevId}`; const to = `id:${newId}`;
  const g = rec.regrant;
  if (!Array.isArray(g.planned)) g.planned = [];
  for (const p of g.planned) if (p.resource === from) p.resource = to;
  for (const p of g.full_planned || []) if (p.resource === from) p.resource = to;
  if (Array.isArray(g.full_planned_unknown)) g.full_planned_unknown = g.full_planned_unknown.map((x) => (x === prevId ? newId : x));
  let lost = false;
  for (const r of latestRows(rec).filter((x) => x.resource === from)) {
    if (r.state === 'declined') {
      const d = (g.declined || []).find((x) => x.resource === from && x.run === r.run && x.n === r.n);
      if (d) d.resource = to;
      continue;
    }
    lost = true;
    if (!g.planned.some((p) => p.resource === to && p.h === r.h && p.role === r.role)) g.planned.push({ resource: to, h: r.h, role: r.role });
  }
  if (lost) g.planned_changes = g.planned.length;
  return lost;
}

function verify(ctx) {
  const rec = ctx.rec; const problems = [];
  // Progress kept across a budget `partial` (the catch-up cursor): copies already checked or
  // re-copied, and the problems found on them (kind, path, spent: their one re-copy was used before).
  const cur = isObj(rec.catch_up_run) ? rec.catch_up_run : newCursor('pre_switch');
  for (const k of ['verify_checked', 'verify_problems', 'sharing_checked']) if (!Array.isArray(cur[k])) cur[k] = [];
  const checked = new Set(cur.verify_checked);
  const done = (id) => { if (!checked.has(id)) { checked.add(id); cur.verify_checked.push(id); } };
  const found = (id, p) => { cur.verify_problems.push(p); done(id); };
  // Every stop below saves the record first: the appended regrant rows, carried items and the
  // one-time re-copy marks must survive (state stays where it is, never `verified`).
  const stop = (reason) => { endCursor(ctx); saveRecord(ctx); return new Stop({ result: 'stopped', reason }); };
  // counts and sizes (the rows gate runs after them, round 9: a copy deleted before the procedure
  // ran is created again first, so a failed row on it is superseded and never blocks for ever)
  const items = rec.inventory.items.filter((i) => !i.skip);
  const deleted = new Set(rec.notes.filter((n) => n.deleted).map((n) => n.deleted));
  for (const i of items) {
    if (deleted.has(i.old_id)) continue;
    if (!rec.id_map[i.old_id] || (i.type === 'file' && !rec.copies[i.old_id])) problems.push({ kind: 'missing', path: i.path });
  }
  const files = Object.entries(rec.copies).filter(([id, c]) => typeof c.expected_size === 'number' && !checked.has(id));
  rec.verify = rec.verify && Array.isArray(rec.verify.recopied) ? rec.verify : { recopied: [] };
  for (let i = 0; i < files.length; i += BATCH) {
    const part = files.slice(i, i + BATCH);
    unit(ctx, () => {
      const m = statBatchRobust(ctx, part.map(([, c]) => ctx.newAddr(c.path)));
      for (const [id, c] of part) {
        const e = m.get(ctx.newAddr(c.path));
        if (e && e.exists && e.size === c.expected_size) { done(id); continue; }
        // Saved by someone else since the move last wrote it (a collaborator's edit in the new
        // copy): its size is no longer the move's to check, and it is never re-copied over.
        const s1 = ctx.x.stat(ctx.newAddr(c.path));
        // The batch entry failed or was left out but the copy is fine: nothing to re-copy.
        if (s1.ok && s1.data.size === c.expected_size) { done(id); continue; }
        // Couldn't be checked at all (a transient failure): never uses up the one re-copy, so the
        // member is told to try again, never to go to their admin.
        if (!s1.ok && !NOT_FOUND.has(s1.code)) { found(id, { kind: 'size', path: c.path }); continue; }
        // With no recorded revision of the move's own write, an existing copy of another size is
        // taken as edited too: it is never re-copied over unguarded.
        if (s1.ok && (c.new_revision_written == null || (s1.data.revision != null && s1.data.revision !== c.new_revision_written))) {
          c.expected_size = null;
          if (!rec.notes.some((n) => n.edited_in_new_space === id)) rec.notes.push({ edited_in_new_space: id, path: c.path, at: nowIso() });
          done(id); continue;
        }
        if (rec.verify.recopied.includes(id)) { found(id, { kind: 'size', path: c.path, spent: true }); continue; }
        rec.verify.recopied.push(id);
        if (!s1.ok) {
          // Created again only into its intact parent folder: a write would otherwise create the
          // parent again too, with an id the record doesn't have.
          const pRel = dirOf(c.path);
          const pId = pRel === '' ? rec.new.folder_id : (Object.values(rec.folders).find((f) => f.path === pRel) || {}).new_id;
          const ps = pId ? ctx.x.stat(ctx.newAddr(pRel)) : null;
          if (!ps || !ps.ok || ps.data.id !== pId) { found(id, { kind: 'missing', path: c.path }); continue; }
        }
        const src = readOld(ctx, c.path);
        if (src.ok && src.exact) {
          const tb = transformBytes(ctx, c.path, src.bytes); const bytes = tb.bytes;
          // A copy that is gone (deleted before the switch) is created again: a guarded write to
          // a missing file is a REVISION_CONFLICT on the real adapters, never a create.
          const w = ctx.x.write(ctx.newAddr(c.path), bytes, s1.ok ? { ifRevision: c.new_revision_written } : {});
          if (w.ok) { c.new_revision_written = w.data.revision; c.expected_size = bytes.length; noteRewrite(ctx, c.path, tb.old_ids); }
          const s2 = ctx.x.stat(ctx.newAddr(c.path));
          let lost = false;
          if (!s1.ok && s2.ok) {
            // created again: a new id (pointers, sharing and later catch-ups use the record's)
            const prevId = c.new_id; const newId = s2.data.id;
            c.new_id = newId; rec.id_map[id] = newId;
            if (!w.ok) c.new_revision_written = s2.data.revision ?? null;
            if (prevId && prevId !== newId) {
              // Copies that name the earlier new id are pointed at the new one (below), and the
              // sharing confirmed on it has to be set up again.
              for (const [k, v] of Object.entries(rec.id_remap)) if (v === prevId) rec.id_remap[k] = newId;
              rec.id_remap[prevId] = newId;
              for (const v of Object.values(rec.in_item_rewrites)) if ((v.old_ids || []).includes(id)) v.done = false;
              lost = remapRegrant(rec, prevId, newId);
            }
          }
          if (lost) cur.verify_problems.push({ kind: 'sharing_missing', path: c.path });
          if (s2.ok && s2.data.size === c.expected_size) { done(id); continue; }
        }
        found(id, { kind: 'size', path: c.path });
      }
    });
  }
  // Copies whose links named a copy created again above are rewritten to its new id.
  for (const key of retryRewrites(ctx)) problems.push({ kind: 'size', path: key });
  if (rowsGate(ctx).length) throw stop('regrant_incomplete');
  problems.push(...cur.verify_problems);
  if (problems.length) {
    const onlySharing = problems.every((p) => p.kind === 'sharing_missing');
    rec.verify = { ...rec.verify, at: nowIso(), counts_ok: !problems.some((p) => p.kind === 'missing'), sizes_ok: !problems.some((p) => p.kind === 'size'),
      sharing_ok: problems.some((p) => p.kind === 'sharing_missing') ? false : null, problems: problems.map((p) => ({ kind: p.kind, path: p.path })) };
    // An item whose one re-copy was already used (an earlier run) and that still fails won't be
    // fixed by trying again: the member is told to go to their admin instead.
    for (const p of problems) {
      if (p.kind === 'sharing_missing') ctx.line(`${p.path} was deleted from your new space, so I copied it again; the sharing you confirmed on it has to be set up again before I switch you.`);
      else if (p.spent) ctx.line(`${p.path} didn't copy correctly to your new space, so I haven't switched you over. Tell your admin; your old space is unchanged.`);
      else ctx.line(`${p.path} didn't copy correctly to your new space, so I haven't switched you over. Say @ai:update to try again.`);
    }
    // Only confirmed sharing to set up again: the sharing table, not a copy problem.
    throw stop(onlySharing ? 'regrant_incomplete' : 'verify_failed');
  }
  const why = sharingCheck(ctx, cur);
  if (why) throw stop(why);
  // Verified: the one-time re-copy marks are cleared, so a later problem gets its own re-copy; the
  // gate has passed on every recorded row.
  rec.verify = { ...rec.verify, at: nowIso(), counts_ok: true, sizes_ok: true, sharing_ok: true, problems: [], recopied: [] };
  rec.regrant.gate_pending = false;
  endCursor(ctx);
}

// ---------------------------------------------------------------- pointers at the switch (part B 2.10 step 3)

// The record's new space is the member's: local target.json names it, or (on another computer) the
// space name in the member's own drive resolves to it. Checked before every shared write.
function validateTarget(ctx) {
  const rec = ctx.rec;
  // The handshake's own move record (findRecordAfterMove checked its cut-off) when an abandoned
  // record's space is the one target.json or the space name gives.
  if (ctx.handshakeFolder && ctx.handshakeFolder === rec.new.folder_id) return true;
  const t = readJsonFile(ctx.local('target.json'));
  if (t && t.new_folder_id) return t.new_folder_id === rec.new.folder_id;
  for (const name of spaceNames(rec.org_uuid, rec.org_id)) { const s = ctx.x.stat(`id:root/${name}`); if (s.ok && s.data.id === rec.new.folder_id) return true; }
  return false;
}

// record_mismatch (spec 2.13): MISMATCH_LINE before the handshake is written (switch steps up to
// and including `handshake`), MISMATCH_LINE_AFTER once it is (switch step `report`, post_switch
// and other_install catch-ups).
const MISMATCH_LINE = "Something in your move's record doesn't match your new space, so I've stopped the move before switching you over. You're still using your old space and nothing has been deleted; some of your org's links may already open the new space. Tell your admin.";
// A failed index listing or pointer read (part B 2.5 steps 5-6, 2.9 step 6, 2.10 step 3).
const SCAN_FAILED_STOP_LINE = "I couldn't check all of your org's shared lists for links to your old space, so I haven't switched you over. You're still using your old space. Say @ai:update to try again.";
const SCAN_FAILED_LINE = "I couldn't check all of your org's shared lists for links to your old space; I'll look again at your next @ai:update.";
const MISMATCH_LINE_AFTER ="Something in your move's record doesn't match your new space, so I've stopped before changing anything more in your org's shared lists. Your move is done and you're using your new space. Tell your admin.";

// Stop with record_mismatch unless the record's new space checks out (before the handshake and
// the move report, whether or not any pointer is pending). after: the handshake is written.
function requireTarget(ctx, after) {
  if (validateTarget(ctx)) return;
  ctx.line(after ? MISMATCH_LINE_AFTER : MISMATCH_LINE);
  throw new Stop({ result: 'stopped', reason: 'record_mismatch' });
}

// The (old id -> new id) pairs that resolved from their recorded path in this run: kept in the local
// state folder (this computer's, never the editable record), reused only by a re-invocation with
// continue:true for the same new space, so a large pending pointer set validated across several
// `partial` calls never starts again from the top.
function validatedCache(ctx) {
  if (ctx.validated) return ctx.validated;
  const v = ctx.a.continue === true ? readJsonFile(ctx.local('validated.json')) : null;
  ctx.validated = v && v.new_folder_id === ctx.rec.new.folder_id && isObj(v.pairs) ? v : { new_folder_id: ctx.rec.new.folder_id, pairs: {} };
  return ctx.validated;
}

function validateRecord(ctx, entries) {
  const rec = ctx.rec;
  if (!validateTarget(ctx)) return false;
  const cache = validatedCache(ctx);
  const checked = new Map();
  for (const pc of entries) {
    for (const oldId of Object.keys(pc.ids || {})) {
      const nid = rec.id_map[oldId];
      if (!nid) return false;
      if (checked.has(oldId)) { if (!checked.get(oldId)) return false; continue; }
      let good;
      if (oldId === rec.old.folder_id) good = nid === rec.new.folder_id;
      else if (cache.pairs[oldId] === nid) good = true;
      else {
        const rel = (rec.copies[oldId] || rec.folders[oldId] || {}).path;
        if (!rel) good = false;
        else {
          // one unit per stat: a large pending set checkpoints and resumes like any other work
          good = unit(ctx, () => { const s = ctx.x.stat(ctx.newAddr(rel)); return s.ok && s.data.id === nid; });
          if (good) { cache.pairs[oldId] = nid; writeJsonFile(ctx.local('validated.json'), cache); }
        }
      }
      checked.set(oldId, good);
      if (!good) return false;
    }
  }
  return true;
}

function recordOtherSave(ctx, p, d) {
  const rec = ctx.rec;
  const revs = Array.isArray(d.overwritten_revisions) && d.overwritten_revisions.length ? d.overwritten_revisions.map((r) => r.id || r) : [d.other_revision || null];
  for (const rv of revs) {
    if (!rec.other_saves_replaced.some((o) => o.path === p && o.other_revision === rv)) rec.other_saves_replaced.push({ path: p, other_revision: rv, pinned: true });
    ctx.line(`While I updated ${p}, someone else saved it at the same moment; their version couldn't be put back automatically. It's kept in the file's version history (${rv}).`);
  }
}

// Rewrite one pointer (part B 2.10 step 3). Mutates pc.state. after: the handshake is written
// (picks the record_mismatch line).
function rewritePointer(ctx, pc, after) {
  const rec = ctx.rec;
  const map = {};
  for (const id of Object.keys(rec.id_map)) map[id] = rec.id_map[id];
  const newIds = () => Object.keys(pc.ids || {}).map((o) => rec.id_map[o]).filter(Boolean);
  const hasNew = (text) => newIds().length > 0 && newIds().every((n) => text.includes(n));
  if (ctx.backend === 'onedrive' && !ctx.driveValue()) { pc.state = 'refused'; pc.error = 'no drive id for the new space'; return; }
  const oldSet = new Set(Object.keys(map));
  for (let attempt = 0; attempt < POINTER_ATTEMPTS; attempt++) {
    pc.attempts = (pc.attempts || 0) + 1;
    let st = ctx.x.stat(pc.path);
    if (st.ok && typeof st.data.revision !== 'string') st = ctx.x.stat(pc.path);
    if (!st.ok) { if (classifyErr(st) === 'refused') { pc.state = 'refused'; pc.error = st.code; return; } continue; }
    if (typeof st.data.revision !== 'string' || !st.data.revision) { pc.state = 'no_revision'; return; }
    const r = ctx.x.read(pc.path);
    if (!r.ok) { if (classifyErr(r) === 'refused') { pc.state = 'refused'; pc.error = r.code; return; } continue; }
    const text = r.bytes.toString('utf8');
    const c = classifyPointer(text, oldSet);
    if (!c.names_old_space) {
      // Already carries the new ids (a resumed switch), or no longer names the old space at all.
      pc.state = 'done'; if (!hasNew(text)) pc.error = 'no longer names the old space'; return;
    }
    if (c.shape !== 'recognised') { pc.state = 'unrecognised'; return; }
    // Ids the pointer names now that the record didn't list for it (edited since it was found) are
    // validated like the others before anything is written.
    const added = {};
    for (const id of c.ids) if (!pc.ids[id] && map[id]) added[id] = map[id];
    if (Object.keys(added).length) {
      if (!validateRecord(ctx, [{ ids: added }])) {
        ctx.line(after ? MISMATCH_LINE_AFTER : MISMATCH_LINE);
        throw new Stop({ result: 'stopped', reason: 'record_mismatch' });
      }
      Object.assign(pc.ids, added);
    }
    let out;
    try { out = rewritePointerText(text, map, ctx.driveValue()); } catch { pc.state = 'unrecognised'; return; }
    const w = ctx.x.write(pc.path, Buffer.from(out.text, 'utf8'), { ifRevision: st.data.revision });
    if (w.ok) {
      const rb = ctx.x.read(pc.path);
      if (rb.ok) { try { JSON.parse(rb.bytes.toString('utf8')); } catch { continue; } }
      if (!rb.ok || hasNew(rb.bytes.toString('utf8')) || w.data.superseded_by) { pc.state = 'done'; pc.error = null; return; }
      continue;
    }
    const d = w.details || {};
    if (w.code === 'REVISION_CONFLICT') {
      if (d.restored === false && d.our_write_current === true) { recordOtherSave(ctx, pc.path, d); pc.state = 'done'; return; }
      if (d.restored === 'uncertain' || (d.restored === false && d.our_write_current === null) || (d.stage === 'verify' && d.our_write_current === null)) {
        if (d.restored !== undefined) recordOtherSave(ctx, pc.path, d);
        const rb = ctx.x.read(pc.path);
        if (d.restored !== 'uncertain' && rb.ok && !classifyPointer(rb.bytes.toString('utf8'), oldSet).names_old_space && hasNew(rb.bytes.toString('utf8'))) { pc.state = 'done'; return; }
      }
      continue;
    }
    if (classifyErr(w) === 'refused') { pc.state = 'refused'; pc.error = w.code; return; }
    const rb = ctx.x.read(pc.path);
    if (rb.ok && hasNew(rb.bytes.toString('utf8')) && !classifyPointer(rb.bytes.toString('utf8'), oldSet).names_old_space) { pc.state = 'done'; return; }
  }
  pc.state = 'conflict';
}

// The pointer re-scan's cursor, rec.rescan_run = {phase, list (indexCandidates' listings in
// progress), cands (the candidate paths, once listed), done (how many are read)}: checkpointed with
// the record, reused only by a re-invocation with continue:true in the same phase (attachRecord
// drops it otherwise) and deleted when the re-scan finishes. Every listing and every candidate read
// is its own unit, so an org with many index files finishes however many calls it takes.
function rescanPointers(ctx, phase) {
  const rec = ctx.rec;
  const ids = new Set(Object.keys(rec.id_map));
  // A not_checked entry (accept_unscanned, round 9) is no pointer: its path is read like any other,
  // and the entry is dropped once a scan answers for it (below).
  const known = new Set(rec.pointer_changes.filter((p) => p.state !== 'not_checked').map((p) => p.path));
  let rr = rec.rescan_run;
  if (!isObj(rr) || rr.phase !== phase || !(Array.isArray(rr.cands) || isObj(rr.list))) { rr = { phase, list: {}, cands: null, done: 0, failed: [] }; rec.rescan_run = rr; }
  if (!Array.isArray(rr.failed)) rr.failed = [];
  if (!Array.isArray(rr.cands)) {
    if (!isObj(rr.list)) rr.list = {};
    rr.cands = indexCandidates(ctx, rr.list).map((c) => c.path);
    rr.failed.push(...(rr.list.failed || []));
    rr.list = null; rr.done = 0;
  }
  while (rr.done < rr.cands.length) {
    const path0 = rr.cands[rr.done];
    unit(ctx, () => {
      const p = readPointer(ctx, path0, ids);
      if (p && p.error) rr.failed.push(p.error);
      else if (p) {
        const prev = rec.pointer_changes.find((x) => x.path === path0 && x.state !== 'not_checked');
        if (prev && prev.state === 'done') { prev.state = 'pending'; prev.attempts = 0; }
        if (!known.has(path0)) {
          const mp = {}; for (const id of p.ids) mp[id] = rec.id_map[id];
          rec.pointer_changes.push({ path: path0, ids: mp, drive_action: p.drive_action || 'none', state: p.shape === 'recognised' ? 'pending' : 'unrecognised', attempts: 0, error: null });
          known.add(path0);
        }
      }
      rr.done++;
    });
  }
  delete rec.rescan_run;
  // A not_checked path that answered in this scan (or that is now a pointer entry) is checked: dropped.
  const failedPaths = new Set(rr.failed.map((f) => f.path));
  rec.pointer_changes = rec.pointer_changes.filter((x) => x.state !== 'not_checked' || (failedPaths.has(x.path) && !known.has(x.path)));
  // The listings and pointer reads that failed in this re-scan ({path, code, message}, /shared/
  // paths only, one per path): the caller stops the switch before any shared write, or keeps the
  // post-switch catch-up pending, so the next update scans again; with accept_unscanned the caller
  // records them as not_checked instead (acceptUnscanned).
  const seen = new Set();
  return rr.failed.filter((f) => !seen.has(f.path) && seen.add(f.path));
}

// The member chose to go on without the /shared/ paths that still can't be listed or read
// (accept_unscanned, round 9): each goes into pointer_changes as not_checked (the move report lists
// it for the admin), unless the path already has an entry. Returns the paths.
function acceptUnscanned(ctx, failed) {
  const rec = ctx.rec;
  for (const f of failed) {
    if (rec.pointer_changes.some((x) => x.path === f.path)) continue;
    rec.pointer_changes.push({ path: f.path, ids: {}, drive_action: 'none', state: 'not_checked' });
  }
  return failed.map((f) => f.path);
}

// after: the handshake is written (picks the record_mismatch line).
function rewritePending(ctx, after) {
  const rec = ctx.rec;
  const pending = rec.pointer_changes.filter((p) => p.state === 'pending');
  if (!pending.length) return;
  if (!validateRecord(ctx, pending)) {
    ctx.line(after ? MISMATCH_LINE_AFTER : MISMATCH_LINE);
    throw new Stop({ result: 'stopped', reason: 'record_mismatch' });
  }
  if (!rec.shared_writes_started) { rec.shared_writes_started = true; saveRecord(ctx); }
  for (const pc of pending) unit(ctx, () => rewritePointer(ctx, pc, after));
}

// ---------------------------------------------------------------- handshake, local, report (part B 2.10 steps 4-6)

function handshakeIsOurs(ctx, h) {
  const rec = ctx.rec;
  if (!h || !h.found || !h.data || h.data.member_folder_id !== rec.new.folder_id || !isObj(h.data.move)) return false;
  const co = h.data.move.cut_off;
  return co === rec.cut_off || rec.cut_off_history.includes(co);
}

// 'ours' | 'old' | 'none' | 'other' | 'unreadable'
function handshakeState(ctx) {
  const rec = ctx.rec;
  const h = readHandshake(ctx);
  if (h.error) return { s: 'unreadable', h };
  if (!h.found) return { s: 'none', h };
  if (h.unparsable) return { s: 'unreadable', h };
  if (handshakeIsOurs(ctx, h)) return { s: 'ours', h };
  const mf = h.data.member_folder_id;
  if (isObj(h.data.move) && mf !== rec.new.folder_id && mf !== rec.old.folder_id) return { s: 'other', h };
  if (mf === rec.old.folder_id || mf === rec.new.folder_id || !mf) return { s: 'old', h };
  return { s: 'other', h };
}

function writeHandshake(ctx) {
  const rec = ctx.rec; const p = ctx.handshakePath();
  // One time for "switched" in the handshake and the record (03h F174c): set once here; a handshake
  // that is already ours (a resumed switch) gives its own time back to the record.
  const adopt = (hs) => { const m = hs.h && hs.h.data && hs.h.data.move; if (m && m.switched) rec.switched = m.switched; return true; };
  for (let attempt = 0; attempt < HANDSHAKE_ATTEMPTS; attempt++) {
    const hs = handshakeState(ctx);
    if (hs.s === 'ours') return adopt(hs);
    if (hs.s === 'other') throw new Stop({ result: 'stopped', reason: 'already_moved' });
    if (hs.s === 'unreadable') continue;
    const base = hs.h.found && hs.h.data ? { ...hs.h.data } : {};
    if (!rec.switched) rec.switched = nowIso();
    const now = rec.switched;
    const next = { ...base, member_hash: base.member_hash || ctx.hash, member_folder_id: rec.new.folder_id, previous_folder_id: rec.old.folder_id, recorded: now, move: { cut_off: rec.cut_off, switched: now } };
    const body = Buffer.from(JSON.stringify(next, null, 2) + '\n', 'utf8');
    const w = hs.h.found ? ctx.x.write(p, body, { ifRevision: hs.h.rev }) : ctx.x.write(p, body);
    if (w.ok) { const back = handshakeState(ctx); if (back.s === 'ours') return true; continue; }
    const d = w.details || {};
    if (w.code === 'REVISION_CONFLICT' && (d.restored === false || d.restored === 'uncertain')) recordOtherSave(ctx, p, d);
    if (w.code === 'REVISION_CONFLICT' && d.restored === false && d.our_write_current === true) { if (handshakeState(ctx).s === 'ours') return true; }
    if (classifyErr(w) === 'refused' && w.code !== 'DUPLICATE_FILE') {
      if (NOT_FOUND.has(w.code)) continue;
      break;
    }
  }
  return handshakeState(ctx).s === 'ours';
}

function writeLocalMemberIndex(ctx) {
  const p = path.join(ctx.a.project_dir, 'members', ctx.hash, 'member-index.json');
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      const cur = JSON.parse(fs.readFileSync(p, 'utf8').replace(BOM_RE, ''));
      if (!isObj(cur)) return false;
      cur.member_folder_id = ctx.rec.new.folder_id;
      fs.writeFileSync(p, JSON.stringify(cur, null, 2) + '\n', 'utf8');
      const back = JSON.parse(fs.readFileSync(p, 'utf8'));
      if (back.member_folder_id === ctx.rec.new.folder_id) return true;
    } catch { /* retry once */ }
  }
  return false;
}

function writeStatus(ctx, fields) {
  const p = ctx.local('status.json');
  const cur = readJsonFile(p) || {};
  writeJsonFile(p, { ...cur, ...fields, checked: nowIso() });
}

function reportCarried(k) {
  return { old_id: k.old_id, old_revision: k.old_revision ?? null, old_modified: k.old_modified ?? null, how: k.how, new_id: k.new_id ?? null, phase: k.phase, at: k.at };
}

// The move report: ids, revisions, times, /shared/ paths and enums only (part B 1.3).
function writeReport(ctx) {
  const rec = ctx.rec; const p = ctx.reportPath();
  for (let attempt = 0; attempt < 2; attempt++) {
    const st = ctx.x.stat(p);
    let cur = null; let rev;
    if (st.ok) { const r = ctx.x.read(p); if (r.ok) { try { cur = JSON.parse(r.bytes.toString('utf8')); } catch { cur = null; } } rev = st.data.revision; }
    const curOk = isObj(cur) && cur.schema === 'space-move-report/1';
    // The record's value when it has one (a later catch-up resets done to pending), else the report's.
    const pending = rec.post_switch_catch_up ? (rec.post_switch_catch_up === 'done' ? 'done' : 'pending')
      : ((curOk && cur.post_switch_catch_up === 'done') ? 'done' : 'pending');
    const key = (k) => `${k.old_id}|${k.old_revision || k.old_modified}`;
    const carried = new Map();
    // From the record only (03h F178b): an entry someone else added to the report is dropped here.
    for (const k of rec.carried.filter((x) => ['switch', 'post_switch', 'other_install'].includes(x.phase))) carried.set(key(k), reportCarried(k));
    // Only /shared/ paths reach the report (every org member can read it): a same-moment save on a
    // copy in the private space stays in the record and the member's lines, never here. Entries are
    // rebuilt field by field, so nothing else an earlier report held is carried over.
    const shared = (x) => isObj(x) && typeof x.path === 'string' && (x.path.startsWith('/shared/') || x.path === '/shared');
    const ptrs = new Map();
    // not_checked entries come from the record only: a later scan that answered for the path drops it.
    if (curOk) for (const x of cur.pointers_not_rewritten || []) if (shared(x) && x.reason !== 'not_checked') ptrs.set(x.path, { path: x.path, reason: typeof x.reason === 'string' ? x.reason : null });
    for (const pc of rec.pointer_changes) {
      if (!shared(pc)) continue;
      if (NOT_REWRITTEN.includes(pc.state)) ptrs.set(pc.path, { path: pc.path, reason: pc.state });
      else if (pc.state === 'done') ptrs.delete(pc.path);
    }
    const others = new Map();
    const other = (o) => ({ path: o.path, other_revision: o.other_revision ?? null, pinned: !!o.pinned });
    if (curOk) for (const o of cur.other_saves_replaced || []) if (shared(o)) others.set(`${o.path}|${o.other_revision}`, other(o));
    for (const o of rec.other_saves_replaced) if (shared(o)) others.set(`${o.path}|${o.other_revision}`, other(o));
    // Why the catch-up is pending (round 9; enums, for publish-updates 6d item 6.2): no post-switch
    // or other-install catch-up has run yet, the last one couldn't carry some items, or a /shared/
    // path couldn't be checked for links.
    const pendingWhy = [];
    if (pending === 'pending') {
      if (!rec.catch_ups.some((k) => k.phase === 'post_switch' || k.phase === 'other_install')) pendingWhy.push('no_catch_up_yet');
      if (rec.post_switch_not_carried) pendingWhy.push('not_carried');
      if (rec.pointer_scan_incomplete) pendingWhy.push('pointer_scan_failed');
    }
    const report = {
      schema: 'space-move-report/1', member_hash: ctx.hash, backend: rec.backend,
      old_folder_id: rec.old.folder_id, new_folder_id: rec.new.folder_id, cut_off: rec.cut_off, switched: rec.switched || (curOk ? cur.switched : null) || null,
      post_switch_catch_up: pending, pending_why: pendingWhy,
      pointers_not_rewritten: [...ptrs.values()], other_saves_replaced: [...others.values()], carried: [...carried.values()], updated: nowIso(),
    };
    const body = Buffer.from(JSON.stringify(report, null, 2) + '\n', 'utf8');
    const w = st.ok ? ctx.x.write(p, body, { ifRevision: rev }) : ctx.x.write(p, body);
    if (w.ok) return true;
    const d = w.details || {};
    if (w.code === 'REVISION_CONFLICT' && d.restored === false && d.our_write_current === true) return true;
  }
  ctx.warning = 'report_not_updated';
  ctx.line("I couldn't update your move report; your admin will see your old space as not ready to archive until your next @ai:update.");
  return false;
}

// ---------------------------------------------------------------- catch-up and switch modes

function modeCatchUp(ctx) {
  const phase = ctx.a.phase;
  if (!PHASES.includes(phase)) throw new Error(`args: phase must be one of ${PHASES.join('|')}`);
  if (phase === 'pre_switch') adapterCheck(ctx);
  ctx.pc = loadPermissionChanges(); // rules_unavailable stops here, before any write
  const found = phase === 'pre_switch' ? findRecord(ctx) : findRecordAfterMove(ctx);
  if (!found) throw new Stop({ result: 'stopped', reason: 'no_record' });
  attachRecord(ctx, found);
  const rec = ctx.rec;
  if (phase === 'pre_switch') {
    switchGuard(ctx);
    if (!stateAtLeast(rec.state, 'prepared')) return { result: 'stopped', reason: 'not_ready', state: rec.state, next: nextFor(rec.state) };
    otherOrgCheck(ctx);
    saveRecord(ctx); // claim the record: a second run on the same revision stops here, before any write
    ctx.checkpointFn = () => saveRecord(ctx);
    if (applyRegrantResults(ctx)) saveRecord(ctx);
    // Nothing may verify until regrant-plan has run and every row of its latest plan has a recorded
    // result (applied, failed or declined; a declined row counts as a result). Otherwise the
    // procedure hasn't run, its result file wasn't passed, or a later plan was never applied.
    const without = regrantWithoutResult(rec);
    if (without !== 0) {
      ctx.summary = { planned_changes: rec.regrant.planned_at ? (rec.regrant.planned_changes ?? null) : null, without_result: without };
      return { result: 'stopped', reason: 'not_ready', state: rec.state, next: 'regrant-plan', detail: 'regrant_results_missing' };
    }
    const cr = catchUp(ctx, phase, true);
    // regrant_needed first: an item carried in this run is in rec.copies, so a later run wouldn't
    // see its sharing again (the next catch-up retries the items not carried). replan_items keeps
    // it when a stop dropped the cursor before this point.
    if (cr.regrantNeeded.length || (rec.regrant.replan_items || []).length) {
      ctx.summary = { regrant_needed: cr.regrantNeeded };
      endCursor(ctx);
      saveRecord(ctx);
      throw new Stop({ result: 'stopped', reason: 'regrant_needed' });
    }
    // An item not carried over is never verified past: the move doesn't switch without it.
    if (cr.notCarried) { ctx.line(COPY_FAILED_LINE); endCursor(ctx); saveRecord(ctx); throw new Stop({ result: 'stopped', reason: 'copy_failed' }); }
    verify(ctx);
    rec.state = 'verified';
    saveRecord(ctx);
    ctx.summary = { carried: cr.carried, conflict_copies: cr.conflicts, verify: rec.verify };
    return { result: 'ok', state: 'verified', next: 'switch' };
  }
  if (rec.state === 'switching') throw new Stop({ result: 'stopped', reason: 'switch_in_progress', state: 'switching' });
  if (rec.state !== 'switched') return { result: 'stopped', reason: 'not_ready', state: rec.state, next: nextFor(rec.state) };
  otherOrgCheck(ctx);
  saveRecord(ctx); // claim the record
  ctx.checkpointFn = () => saveRecord(ctx);
  const cr = catchUp(ctx, phase, true);
  saveRecord(ctx);
  let scanFailed = rescanPointers(ctx, phase);
  // accept_unscanned (round 9): the member chose to go on without what still can't be checked; those
  // paths are not_checked in the move report and don't keep the catch-up pending.
  if (scanFailed.length && ctx.a.accept_unscanned === true) { acceptUnscanned(ctx, scanFailed); scanFailed = []; }
  if (scanFailed.length) {
    rec.pointer_scan_incomplete = true;
    ctx.line(SCAN_FAILED_LINE);
  } else delete rec.pointer_scan_incomplete;
  requireTarget(ctx, true); // before any pointer write and the move report
  const pend = rec.pointer_changes.filter((p) => p.state === 'pending');
  if (pend.length) {
    if (!validateRecord(ctx, pend)) {
      ctx.line(MISMATCH_LINE_AFTER);
      throw new Stop({ result: 'stopped', reason: 'record_mismatch' });
    }
    for (const pc of pend) unit(ctx, () => rewritePointer(ctx, pc, true));
  }
  // Reset from done too: a later catch-up (another install) that couldn't carry something is pending.
  // A failed index listing or pointer read keeps it pending too: the next update scans again.
  rec.post_switch_catch_up = cr.notCarried === 0 && !rec.pointer_scan_incomplete ? 'done' : 'pending';
  // What keeps it pending, for the move report's pending_why (enums only).
  rec.post_switch_not_carried = cr.notCarried;
  if (rec.post_switch_catch_up === 'done') trimRegrant(rec);
  endCursor(ctx);
  saveRecord(ctx);
  writeReport(ctx);
  writeStatus(ctx, { move_seen: true, post_switch_catch_up: rec.post_switch_catch_up });
  ctx.summary = { carried: Math.max(0, cr.carried - (cr.keeps || 0)), conflict_copies: cr.conflicts, not_carried: cr.notCarried, pointer_scan_failed: scanFailed.map((x) => x.path) };
  return { result: 'ok', state: rec.state, next: null, reason: ctx.warning };
}

function modeSwitch(ctx) {
  adapterCheck(ctx);
  ctx.pc = loadPermissionChanges(); // rules_unavailable stops here, before any write
  const found = findRecord(ctx);
  if (!found) throw new Stop({ result: 'stopped', reason: 'no_record' });
  attachRecord(ctx, found);
  const rec = ctx.rec;
  if (rec.state === 'switched') return { result: 'ok', state: 'switched', next: null };
  if (rec.state !== 'verified' && rec.state !== 'switching') return { result: 'stopped', reason: 'not_ready', state: rec.state, next: nextFor(rec.state) };
  const stepIdx = (s) => SWITCH_STEPS.indexOf(s);
  let resume = false;
  if (rec.state === 'switching') {
    if (ctx.a.continue === true && rec.switch_step) resume = true;
    else if (rec.switch_step && stepIdx(rec.switch_step) >= stepIdx('handshake')) resume = true;
  }
  // step 0: is the handshake already ours (an earlier run of this move wrote it)?
  if (rec.cut_off) {
    const hs = handshakeState(ctx);
    if (hs.s === 'ours') { if (stepIdx(rec.switch_step || 'catch_up') < stepIdx('local')) rec.switch_step = 'local'; resume = true; }
    else if (hs.s === 'other') throw new Stop({ result: 'stopped', reason: 'already_moved' });
  } else {
    const hs = handshakeState(ctx);
    if (hs.s === 'other') throw new Stop({ result: 'stopped', reason: 'already_moved' });
  }
  // The old space's org.json is checked before the claim, so an other_org stop leaves the record
  // as it was (never `switching`). After shared writes started the catch-up checks it itself.
  const orgChecked = !rec.shared_writes_started;
  if (orgChecked) otherOrgCheck(ctx);
  saveRecord(ctx); // claim the record: a second run on the same revision stops here, before any write
  ctx.checkpointFn = () => saveRecord(ctx);
  if (!resume) {
    // step 1: cut-off from backend time. The earlier cut-off goes to the history and is cleared
    // before the first save, so a stop before the new one is recorded never leaves it stale.
    if (rec.cut_off) rec.cut_off_history.push(rec.cut_off);
    rec.cut_off = null; rec.switched = null; // a restart before the handshake takes a new time (F174c)
    rec.state = 'switching'; rec.switch_step = 'catch_up';
    saveRecord(ctx);
  }
  if (rec.switch_step === 'catch_up' && !rec.cut_off) {
    // (also on a resume that stopped between the two saves of step 1)
    const st = ctx.x.stat(recAddr(rec.new.folder_id));
    if (!st.ok) throw stopFromErr(st, recAddr(rec.new.folder_id));
    rec.cut_off = st.data.modified;
    saveRecord(ctx);
  }
  if (rec.switch_step === 'catch_up') {
    // Results applied here (the text passes the file on every switch call; a file already applied
    // adds nothing) re-run the gate: rows, then the sharing check. gate_pending is saved with the
    // rows, so the gate also runs on a later call after a budget stop or crash, until it passes.
    if (applyRegrantResults(ctx)) saveRecord(ctx);
    if (rec.regrant.gate_pending) {
      const n0 = ctx.lines.length;
      const why = rowsGate(ctx).length ? 'regrant_incomplete' : sharingCheck(ctx);
      if (why && !rec.shared_writes_started) {
        rec.state = 'regranted'; rec.switch_step = null;
        saveRecord(ctx);
        throw new Stop({ result: 'stopped', reason: why });
      }
      if (why) {
        // Shared writes already started: the switch can't go back, so it finishes; the gate's
        // "I haven't switched you" lines are replaced by one that says what happened.
        ctx.lines.splice(n0);
        ctx.line("Some sharing changes you confirmed aren't in place on your new space; your switch was already under way, so I finished it. Share those items again if people still need them.");
      }
      rec.regrant.gate_pending = false;
      saveRecord(ctx);
    }
    const cr = catchUp(ctx, 'switch', orgChecked);
    // Once shared writes started, checkNewItemSharing tells the member instead (nothing is pushed).
    if ((cr.regrantNeeded.length || (rec.regrant.replan_items || []).length) && !rec.shared_writes_started) {
      ctx.summary = { regrant_needed: cr.regrantNeeded };
      rec.state = 'regranted'; rec.switch_step = null;
      endCursor(ctx);
      saveRecord(ctx);
      throw new Stop({ result: 'stopped', reason: 'regrant_needed' });
    }
    // An item not carried over stops the switch before any shared write (the record stays
    // `switching` at catch_up: "stopped just before switching you over"). Once shared writes
    // started the switch can't go back: it finishes, and the post-switch catch-up tries again.
    if (cr.notCarried && !rec.shared_writes_started) { ctx.line(COPY_FAILED_LINE); endCursor(ctx); saveRecord(ctx); throw new Stop({ result: 'stopped', reason: 'copy_failed' }); }
    endCursor(ctx);
    rec.switch_step = 'rescan'; saveRecord(ctx);
  }
  if (rec.switch_step === 'rescan') {
    let scanFailed = rescanPointers(ctx, 'switch');
    // The member chose to go on without what still can't be checked (accept_unscanned, round 9):
    // those paths are not_checked in the move report, and nothing is left pending for them.
    if (scanFailed.length && ctx.a.accept_unscanned === true) { acceptUnscanned(ctx, scanFailed); scanFailed = []; }
    if (scanFailed.length && !rec.shared_writes_started) {
      // A pointer that couldn't be checked is never skipped: stop before any shared write (the
      // record stays `switching` at rescan; the next run reads everything again). detail
      // pointer_scan_failed: the agent asks "try later / go on" (go on: accept_unscanned).
      ctx.line(SCAN_FAILED_STOP_LINE);
      saveRecord(ctx);
      ctx.summary = { pointer_scan_failed: scanFailed.map((x) => x.path) };
      const have = new Set(ctx.errors.map((x) => x.path));
      throw new Stop({ result: 'stopped', reason: 'remote_error', detail: 'pointer_scan_failed', errors: scanFailed.filter((x) => !have.has(x.path)) });
    }
    // Shared writes already started (the switch can't go back): it finishes, and the post-switch
    // catch-up stays pending so the next update scans again.
    if (scanFailed.length) { rec.pointer_scan_incomplete = true; ctx.line(SCAN_FAILED_LINE); ctx.scanFailed = scanFailed.map((x) => x.path); }
    else delete rec.pointer_scan_incomplete;
    rec.switch_step = 'pointers'; saveRecord(ctx);
  }
  if (rec.switch_step === 'pointers') { rewritePending(ctx, false); rec.switch_step = 'handshake'; saveRecord(ctx); }
  if (rec.switch_step === 'handshake') {
    requireTarget(ctx, false); // the handshake isn't written yet
    if (!rec.shared_writes_started) { rec.shared_writes_started = true; saveRecord(ctx); }
    if (!writeHandshake(ctx)) { saveRecord(ctx); throw new Stop({ result: 'stopped', reason: 'handshake_not_written' }); }
    rec.switch_step = 'local'; saveRecord(ctx);
  }
  if (rec.switch_step === 'local') {
    if (!writeLocalMemberIndex(ctx)) { saveRecord(ctx); throw new Stop({ result: 'stopped', reason: 'local_write_failed' }); }
    rec.switch_step = 'report'; saveRecord(ctx);
  }
  if (rec.switch_step === 'report') {
    if (!rec.switched) rec.switched = nowIso();
    requireTarget(ctx, true); // the handshake is written
    writeReport(ctx);
    rec.switch_step = 'done';
  }
  rec.state = 'switched'; if (!rec.switched) rec.switched = nowIso();
  if (rec.post_switch_catch_up !== 'done' || rec.pointer_scan_incomplete) rec.post_switch_catch_up = 'pending';
  saveRecord(ctx);
  writeStatus(ctx, { move_seen: true, post_switch_catch_up: rec.post_switch_catch_up });
  const inv = readJsonFile(ctx.local('inventory.json'));
  for (const f of stillNamesOld(ctx, (inv && inv.local_hits) || [])) ctx.line(`${f} on this computer still names your old space; open it and replace the old folder id with your new space's (${rec.new.folder_id}) if you still use it.`);
  const latest = latestRows(rec);
  const nr = {}; for (const s of NOT_REWRITTEN) nr[s] = rec.pointer_changes.filter((p) => p.state === s).length;
  ctx.summary = {
    files_copied: Object.keys(rec.copies).length, links_updated: rec.pointer_changes.filter((p) => p.state === 'done').length + Object.values(rec.in_item_rewrites).filter((v) => v.done).length,
    pointers_updated: rec.pointer_changes.filter((p) => p.state === 'done').length,
    people: rec.regrant.trimmed ? rec.regrant.trimmed.people : new Set(latest.filter((r) => r.state === 'applied' || r.state === 'skipped_noop').map((r) => r.h)).size,
    shared_items: sharedItems(rec, latest, ctx), // new links for re-shared items, no names (03h F179)
    web_url: rec.new.web_url, links_not_rewritten: nr, cut_off: rec.cut_off,
    pointer_scan_failed: ctx.scanFailed || [],
  };
  return { result: 'ok', state: 'switched', next: null, reason: ctx.warning };
}

function modeStatus(ctx) {
  const found = findRecordAfterMove(ctx);
  if (!found) { ctx.summary = { state: null }; return { result: 'ok', state: null, next: null }; }
  attachRecord(ctx, found);
  const rec = ctx.rec;
  // shared_writes_started (round 9): some links may already open the new space, whatever switch_step says.
  ctx.summary = { state: rec.state, post_switch_catch_up: rec.post_switch_catch_up, cut_off: rec.cut_off, new_folder_id: rec.new.folder_id, switch_step: rec.switch_step, found_via: found.via,
    shared_writes_started: !!rec.shared_writes_started,
    ...(found.abandoned_new_folder_id !== undefined ? { abandoned_new_folder_id: found.abandoned_new_folder_id } : {}),
    ...(found.handshake_folder_id ? { handshake_folder_id: found.handshake_folder_id } : {}) };
  return { result: 'ok', state: rec.state, next: nextFor(rec.state) };
}

// ---------------------------------------------------------------- result

function countsOf(ctx) {
  const rec = ctx.rec;
  if (!rec) {
    const s = ctx.summary || {};
    // A partial inventory shows what it has listed so far (03h F169d).
    if (s.folders === undefined && ctx.inv) {
      const seen = (ctx.inv.list_prog && ctx.inv.list_prog.entries) || ctx.inv.items || [];
      const fs0 = seen.filter((e) => e.type === 'file' && !(e.path === '.keep' || e.path === 'org.json'));
      return { folders: seen.filter((e) => e.type === 'folder').length, files: fs0.length, bytes: fs0.reduce((t, e) => t + (e.size || 0), 0), copied: 0, rewritten: 0, pointers: 0, pointers_done: 0,
        pointers_not_rewritten: 0, unrecognised: 0, carried: 0, conflict_copies: 0, grants: 0 };
    }
    return { folders: s.folders || 0, files: s.files || 0, bytes: s.bytes || 0, copied: 0, rewritten: 0, pointers: s.pointers || 0, pointers_done: 0,
      pointers_not_rewritten: 0, unrecognised: s.unrecognised_pointers || 0, carried: 0, conflict_copies: 0, grants: 0 };
  }
  const items = rec.inventory.items.filter((i) => !i.skip);
  return {
    folders: items.filter((i) => i.type === 'folder').length, files: items.filter((i) => i.type === 'file').length,
    bytes: items.reduce((s, i) => s + (i.type === 'file' ? i.size || 0 : 0), 0),
    folders_done: Object.keys(rec.folders || {}).length, // folders made so far (03h F169f)
    copied: Object.keys(rec.copies).length, rewritten: Object.values(rec.in_item_rewrites).filter((v) => v.done).length,
    pointers: rec.pointer_changes.filter((p) => p.state !== 'unrecognised' && p.state !== 'not_checked').length,
    pointers_done: rec.pointer_changes.filter((p) => p.state === 'done').length,
    pointers_not_rewritten: rec.pointer_changes.filter((p) => NOT_REWRITTEN.includes(p.state) && p.state !== 'unrecognised').length,
    unrecognised: rec.pointer_changes.filter((p) => p.state === 'unrecognised').length,
    carried: rec.carried.length, conflict_copies: rec.carried.filter((k) => k.how === 'conflict_copy').length,
    grants: rec.regrant.trimmed ? rec.regrant.trimmed.applied : latestRows(rec).filter((r) => r.state === 'applied' || r.state === 'skipped_noop').length,
  };
}

function build(ctx, o) {
  const s = ctx.summary || {};
  return {
    result: o.result, mode: ctx.mode, state: o.state !== undefined ? o.state : (ctx.rec ? ctx.rec.state : null), next: o.next ?? null,
    reason: o.reason ?? null, counts: countsOf(ctx), summary: s, member_lines: ctx.lines,
    errors: [...ctx.errors, ...(o.errors || [])], estimate_minutes: s.estimate_minutes || null,
    ...(o.detail ? { detail: o.detail } : {}), script_version: VERSION,
  };
}

function loadArgs(argsPath) {
  const raw = fs.readFileSync(nativePath(argsPath), 'utf8').replace(BOM_RE, '');
  return normaliseArgs(JSON.parse(raw));
}

function normaliseArgs(a) {
  if (!isObj(a)) throw new Error('args must be a JSON object');
  a = { ...a };
  for (const k of ['project_dir', 'exec_override', 'regrant_result_file']) if (a[k]) a[k] = nativePath(a[k]);
  for (const k of ['project_dir', 'member_hash', 'mode']) if (!a[k]) throw new Error('args file is missing ' + k);
  if (!MODES.includes(a.mode)) throw new Error(`args: mode must be one of ${MODES.join('|')}`);
  if (!isObj(a.org)) throw new Error('args file is missing org');
  return a;
}

// Run one invocation. opts.runner (tests only): an in-process stand-in for spawnSync of the executor.
function run(argsIn, opts = {}) {
  let ctx = null; let x = null;
  try {
    const a = normaliseArgs(argsIn);
    const budgetMs = (Number(a.budget_s) > 0 ? Number(a.budget_s) : 150) * 1000;
    x = new Exec(a, Date.now() + budgetMs, opts.runner);
    ctx = new Ctx(a, x);
    ctx.sleep = opts.sleep || sleepMs;
    // A catch-up keeps the member lines of its partial calls in a local file and returns them all
    // with the call that finishes (03h F174b). The file stays on this computer: lines can name people.
    const held = a.mode === 'catch-up' ? ctx.local('pending-lines.json') : null;
    if (held && a.continue !== true) { try { fs.unlinkSync(held); } catch { /* none */ } }
    const release = () => {
      if (!held) return;
      const before = readJsonFile(held);
      if (Array.isArray(before)) ctx.lines = [...before, ...ctx.lines.filter((l) => !before.includes(l))];
      try { fs.unlinkSync(held); } catch { /* none */ }
    };
    let o;
    try {
      o = ({ inventory: modeInventory, copy: modeCopy, prepare: modePrepare, 'regrant-plan': modeRegrantPlan,
        'catch-up': modeCatchUp, switch: modeSwitch, status: modeStatus })[a.mode](ctx);
    } catch (e) {
      if (e instanceof Budget) {
        // The checkpoint write is what the reserve is for; let it run past the deadline if a slow
        // call used the reserve up (each spawn still has its own timeout).
        x.deadline = Date.now() + Math.max(ctx.reserveMs, 10000);
        try { if (ctx.checkpointFn) ctx.checkpointFn(); } catch (e2) { if (e2 instanceof Stop) { release(); return { code: 0, out: build(ctx, e2.out) }; } throw e2; }
        if (held && ctx.lines.length) {
          const before = readJsonFile(held);
          const all = Array.isArray(before) ? [...before, ...ctx.lines.filter((l) => !before.includes(l))] : [...ctx.lines];
          try { writeJsonFile(held, all); ctx.lines = []; } catch { /* keep them in this result instead */ }
        }
        return { code: 0, out: build(ctx, { result: 'partial', reason: 'budget', next: a.mode }) };
      }
      if (e instanceof Stop) release();
      if (e instanceof Stop && ctx.inv && ctx.mode === 'inventory') { try { writeJsonFile(ctx.local('inventory.json'), ctx.inv); } catch { /* ignore */ } }
      // Checkpoint on a stop too (best effort), so the units done before it are kept; never after
      // a lost or mismatched record, or another move's handshake.
      if (e instanceof Stop && ctx.checkpointFn && !NO_CHECKPOINT.has(e.out && e.out.reason)) {
        if (x.timeLeft() < 10000) x.deadline = Date.now() + 10000;
        try { ctx.checkpointFn(); } catch { /* best effort: the stop is what is reported */ }
      }
      throw e;
    }
    release();
    return { code: 0, out: build(ctx, o) };
  } catch (e) {
    if (e instanceof Stop) {
      const out = ctx ? build(ctx, e.out) : { result: e.out.result || 'stopped', mode: argsIn && argsIn.mode, state: null, next: null, reason: e.out.reason,
        counts: {}, summary: {}, member_lines: [], errors: [], estimate_minutes: null, ...(e.out.detail ? { detail: e.out.detail } : {}), script_version: VERSION };
      return { code: 0, out };
    }
    return { code: 1, out: { result: 'script_error', mode: argsIn && argsIn.mode, state: null, next: null, reason: 'script_error',
      counts: {}, summary: {}, member_lines: ctx ? ctx.lines : [], errors: ctx ? ctx.errors : [], estimate_minutes: null,
      detail: String(e && e.stack || e).slice(0, 600), script_version: VERSION } };
  } finally {
    if (x) x.cleanup();
  }
}

function main(argv) {
  let res;
  try {
    if (!argv[0]) throw new Error('usage: node move.js <args.json>');
    res = run(loadArgs(argv[0]));
  } catch (e) {
    res = { code: 1, out: { result: 'script_error', mode: null, state: null, next: null, reason: 'script_error', counts: {}, summary: {}, member_lines: [], errors: [],
      estimate_minutes: null, detail: String(e && e.stack || e).slice(0, 600), script_version: VERSION } };
  }
  process.stdout.write(JSON.stringify(res.out) + '\n');
  return res.code;
}

module.exports = {
  VERSION, RATES, run, estimate, reserveMs, classifyPointer, rewriteText, rewritePointerText, rewriteJsonValue, keepBothDecision, conflictName,
  planRegrant, tokenRegex, recipientHash, spaceNames, topFolderCounts, detectJsonFormat,
  _internal: { statSettled, listTree, stillNamesOld, Budget }, // unit tests only (03h)
};

if (require.main === module) process.exitCode = main(process.argv.slice(2));

// AIFS:FILE-END

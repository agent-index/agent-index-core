'use strict';
// Fake aifs executor for lib/member-space-move/move.test.js (core 4.3.0 part B 2.15).
//
// Two drives (the org drive and the member's own drive) of items with ids, paths, bytes, revisions
// (bumped per write), modified times from a controllable backend clock, permission listings and a
// backend mode (gdrive | onedrive: drive-id behaviour, bare-id resolution in the caller's own drive
// first on OneDrive, cTag-style revisions on OneDrive). It answers like the real executor: a JSON
// object on stdout (exit 0), raw content for aifs_read (the `base64:` form with encoding base64),
// and {error, message, ...details} with exit 1 on failure. Unknown arguments are refused with
// INVALID_ARGS, as the 2.13.0 / 2.9.0 executors do (part E 5).
//
// Injectable (state.rules): an error on the Nth matching call (conflict, refused, maybe-landed that
// did or didn't land, EXEC_TIMEOUT, NOT_AUTHENTICATED), a write by "another member" before or after a
// call, a slow call (sleep_ms), text-mode reads, null revisions on stat, truncated writes, and
// stat_batch rules keyed on the batch size, with per-entry failures (entry_error, {success: false})
// and entries left out (entry_missing), and aifs_list rules for recursive or per-folder listings
// only (recursive: true | false). Also: state.perm_shape 'old' (listing without
// `visible`), state.no_drive_id (stat without drive_id, an adapter older than 2.11.4).
// aifs_copy makes a new file on gdrive even beside a same-named one (as Drive does) and is refused
// onto an existing name on onedrive (as Graph does).
//
// In-process use: new Fake({...}).runner(tool, args) -> {status, stdout, stderr}, as spawnSync.
// CLI use (move.js exec_override, AIFS_SMOVE_TEST=1): node fake-exec.js <tool> '<json>' with the
// state file named by AIFS_SMOVE_FAKE_STATE; the state is loaded, changed and saved back.
const fs = require('fs');

const TOOL_ARGS = {
  aifs_read: ['path', 'encoding'],
  aifs_write: ['path', 'content', 'content_file', 'content_stdin', 'encoding', 'if_revision'],
  aifs_list: ['path', 'recursive'],
  aifs_exists: ['path'],
  aifs_stat: ['path'],
  aifs_copy: ['source', 'destination'],
  aifs_get_permissions: ['path', 'include_inherited'],
  aifs_search: ['scope', 'name_contains', 'type', 'max_results'],
  aifs_stat_batch: ['paths'],
};
const FOLDER = 'application/vnd.google-apps.folder';
const NATIVE_DOC = 'application/vnd.google-apps.document';

function sleepSync(ms) { if (ms > 0) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms); }

class AErr extends Error { constructor(code, message, details = {}) { super(message); this.code = code; this.details = details; } }

class Fake {
  constructor(o = {}) {
    if (o.state) { this.state = o.state; return; }
    const backend = o.backend || 'gdrive';
    this.state = {
      backend, me: o.me || 'jeff@acme.com', clock: Date.parse(o.clock || '2026-12-20T15:00:00.000Z'),
      seq: 0, rev_seq: 0, org_drive_id: o.orgDriveId || '0AP3orgdrive00', member_drive_id: backend === 'onedrive' ? (o.memberDriveId || 'b!memberdrive01') : null,
      items: {}, roots: {}, rules: [], calls: [], perm_shape: 'v2', no_drive_id: false, text_mode_reads: false,
    };
    // The library root's item id differs from the drive id on OneDrive, as in Graph.
    this.state.roots.org = this._mk({ name: '', parent: null, drive: 'org', type: 'folder', id: backend === 'onedrive' ? 'LIBROOT0000000' : this.state.org_drive_id });
    this.state.roots.member = this._mk({ name: '', parent: null, drive: 'member', type: 'folder', id: 'MYROOT00000000' });
  }

  static load(file) { return new Fake({ state: JSON.parse(fs.readFileSync(file, 'utf8')) }); }
  save(file) { fs.writeFileSync(file, JSON.stringify(this.state)); }

  get backend() { return this.state.backend; }
  get orgDriveId() { return this.state.org_drive_id; }
  get memberDriveId() { return this.state.member_drive_id; }

  // ---- building

  newId() { this.state.seq++; return '1Q' + String(this.state.seq).padStart(12, '0'); }
  tick() { this.state.clock += 1000; return new Date(this.state.clock).toISOString(); }
  nextRev(it) {
    if (it.type === 'folder' || it.native) return null;
    if (this.state.backend === 'onedrive') { it.cn = (it.cn || 0) + 1; return `"c:{${it.id}},${it.cn}"`; }
    this.state.rev_seq++; return 'r' + String(this.state.rev_seq).padStart(5, '0');
  }
  _mk(o) {
    const id = o.id || this.newId();
    const it = { id, name: o.name, parent: o.parent, drive: o.drive, type: o.type, created: ++this.state.seq, modified: this.tick(),
      b64: o.type === 'file' && !o.native ? Buffer.from(o.content || '').toString('base64') : null, mime: o.mime || (o.type === 'folder' ? FOLDER : 'text/plain'),
      native: !!o.native, revision: null };
    it.revision = this.nextRev(it);
    if (o.perms) it.perms = o.perms;
    if (o.hidden) it.hidden = true;
    this.state.items[id] = it;
    return id;
  }
  addFolder(parentId, name, o = {}) { const p = this.state.items[parentId]; return this._mk({ ...o, name, parent: parentId, drive: p.drive, type: 'folder' }); }
  addFile(parentId, name, content, o = {}) { const p = this.state.items[parentId]; return this._mk({ ...o, name, parent: parentId, drive: p.drive, type: 'file', content }); }
  mkdirp(baseId, rel) {
    let cur = baseId;
    for (const seg of rel.split('/').filter(Boolean)) { const c = this.child(cur, seg); cur = c ? c.id : this.addFolder(cur, seg); }
    return cur;
  }
  child(parentId, name) {
    return Object.values(this.state.items).filter((i) => i.parent === parentId && i.name === name).sort((a, b) => a.created - b.created)[0] || null;
  }
  children(parentId) { return Object.values(this.state.items).filter((i) => i.parent === parentId).sort((a, b) => a.created - b.created); }
  item(id) { return this.state.items[id]; }
  pathOf(id) { const segs = []; let it = this.state.items[id]; while (it && it.parent) { segs.unshift(it.name); it = this.state.items[it.parent]; } return segs.join('/'); }
  text(addr) { const it = this.resolve(addr); return it && it.b64 !== null ? Buffer.from(it.b64, 'base64').toString('utf8') : null; }
  json(addr) { const t = this.text(addr); return t === null ? null : JSON.parse(t); }
  grant(id, subject, role) { const it = this.state.items[id]; (it.grants = it.grants || []).push({ subject, role }); }
  rule(r) { this.state.rules.push({ nth: 1, times: 1, seen: 0, fired: 0, ...r }); return r; }
  callsOf(tool, match) { return this.state.calls.filter((c) => c.tool === tool && (!match || JSON.stringify(c.args).includes(match))); }
  writes() { return this.state.calls.filter((c) => c.tool === 'aifs_write' || c.tool === 'aifs_copy'); }

  // Another member's write (no guard): create or update.
  otherWrite(addr, content) { this._write(addr, Buffer.isBuffer(content) ? content : Buffer.from(content, 'utf8'), {}); }
  // Rename or move an item (its id stays), as Drive does.
  rename(id, name, parentId) { const it = this.state.items[id]; it.name = name; if (parentId) it.parent = parentId; it.modified = this.tick(); }
  remove(id) { for (const c of this.children(id)) this.remove(c.id); delete this.state.items[id]; }
  // Replace an item's bytes; bump: give it a new revision and modified time.
  setBytes(id, buf, bump = true) { const it = this.state.items[id]; it.b64 = buf.toString('base64'); if (bump) { it.modified = this.tick(); it.revision = this.nextRev(it); } }
  touchNative(id) { this.state.items[id].modified = this.tick(); }

  // ---- resolution

  resolve(addr) {
    const st = this.state;
    if (typeof addr !== 'string') return null;
    let base; let rel;
    if (addr.startsWith('id:')) {
      const rest = addr.slice(3); const i = rest.indexOf('/');
      const anchor = i < 0 ? rest : rest.slice(0, i); rel = i < 0 ? '' : rest.slice(i + 1);
      if (anchor === 'root') base = st.items[st.roots.member];
      else if (st.backend === 'onedrive' && anchor.includes(':')) {
        const k = anchor.indexOf(':'); const drv = anchor.slice(0, k); const id = anchor.slice(k + 1);
        const want = drv === st.org_drive_id ? 'org' : (drv === st.member_drive_id ? 'member' : null);
        base = st.items[id] && st.items[id].drive === want ? st.items[id] : null;
      } else if (st.backend === 'onedrive') {
        const it = st.items[anchor];
        base = it && it.drive === 'member' ? it : (it && it.drive === 'org' ? it : null); // own drive first, then the library retry
      } else base = st.items[anchor] || null;
    } else { base = st.items[st.roots.org]; rel = addr.replace(/^\/+/, ''); }
    if (!base) return null;
    let cur = base;
    for (const seg of rel.split('/').filter(Boolean)) { cur = this.child(cur.id, seg); if (!cur) return null; }
    return cur;
  }

  driveIdOf(it) { return it.drive === 'org' ? this.state.org_drive_id : (this.state.backend === 'onedrive' ? this.state.member_drive_id : null); }

  // ---- operations

  _stat(addr) {
    const it = this.resolve(addr);
    if (!it) throw new AErr('FILE_NOT_FOUND', `File not found: ${addr}`, { path: addr });
    const bytes = it.b64 ? Buffer.from(it.b64, 'base64') : Buffer.alloc(0);
    const r = { id: it.id, size: it.type === 'file' && !it.native ? bytes.length : 0, modified: it.modified, created: new Date(this.state.clock).toISOString(),
      revision: it.revision, web_url: `https://fake.example/${it.id}`, drive_id: this.driveIdOf(it) };
    if (this.state.no_drive_id) delete r.drive_id;
    if (this.state.backend === 'onedrive') r.is_dir = it.type === 'folder';
    return r;
  }

  _list(addr, recursive) {
    const it = this.resolve(addr);
    if (!it || it.type !== 'folder') throw new AErr('PATH_NOT_FOUND', `Path not found: ${addr}`, { path: addr });
    const out = [];
    const walk = (id, prefix) => {
      for (const c of this.children(id)) {
        const name = prefix ? `${prefix}/${c.name}` : c.name;
        if (c.type === 'folder') { out.push({ name, type: 'directory' }); if (recursive) walk(c.id, name); }
        else out.push({ name, type: 'file', size: c.native ? 0 : Buffer.from(c.b64 || '', 'base64').length, modified: c.modified });
      }
    };
    walk(it.id, '');
    return { entries: out };
  }

  _ensureParent(addr) {
    const i = addr.lastIndexOf('/');
    if (i < 0) throw new AErr('INVALID_ARGS', 'bad path', { path: addr });
    const dir = addr.slice(0, i); const name = addr.slice(i + 1);
    // walk the anchor, creating missing folders (the adapters' write creates parents)
    let base; let rel;
    if (dir.startsWith('id:')) {
      const rest = dir.slice(3); const k = rest.indexOf('/');
      const anchorAddr = 'id:' + (k < 0 ? rest : rest.slice(0, k)); rel = k < 0 ? '' : rest.slice(k + 1);
      base = this.resolve(anchorAddr);
    } else { base = this.state.items[this.state.roots.org]; rel = dir.replace(/^\/+/, ''); }
    if (!base) throw new AErr('PATH_NOT_FOUND', `Path not found: ${dir}`, { path: dir });
    return { parentId: this.mkdirp(base.id, rel), name };
  }

  _write(addr, bytes, a, truncate) {
    const it = this.resolve(addr);
    if (typeof truncate === 'number') bytes = bytes.subarray(0, truncate);
    if (it) {
      if (a.if_revision !== undefined && it.revision !== a.if_revision) {
        throw new AErr('REVISION_CONFLICT', `Revision mismatch at path: ${addr}. Re-read, re-apply changes, and retry.`, { path: addr, expected_revision: a.if_revision, actual_revision: it.revision, stage: 'before_write' });
      }
      it.b64 = bytes.toString('base64'); it.modified = this.tick(); it.revision = this.nextRev(it);
      return { success: true, path: addr, revision: it.revision };
    }
    if (a.if_revision !== undefined) throw new AErr('REVISION_CONFLICT', `Revision mismatch at path: ${addr}. The file no longer exists.`, { path: addr, expected_revision: a.if_revision, actual_revision: null, stage: 'before_write', reason: 'file_missing' });
    const { parentId, name } = this._ensureParent(addr);
    const id = this._mk({ name, parent: parentId, drive: this.state.items[parentId].drive, type: 'file' });
    const n = this.state.items[id]; n.b64 = bytes.toString('base64'); n.revision = this.nextRev(n);
    return { success: true, path: addr, revision: n.revision };
  }

  _copy(src, dst) {
    const s = this.resolve(src);
    if (!s || s.type !== 'file') throw new AErr('FILE_NOT_FOUND', `File not found: ${src}`, { path: src });
    const i = dst.lastIndexOf('/');
    const parent = this.resolve(dst.slice(0, i));
    if (!parent) throw new AErr('PATH_NOT_FOUND', `Path not found: ${dst.slice(0, i)}`, { path: dst });
    // OneDrive (Graph) refuses a copy onto an existing name; Google Drive always makes a new file.
    if (this.state.backend === 'onedrive' && this.child(parent.id, dst.slice(i + 1))) {
      throw new AErr('BACKEND_ERROR', 'copy failed: nameAlreadyExists', { path: dst });
    }
    const id =this._mk({ name: dst.slice(i + 1), parent: parent.id, drive: parent.drive, type: 'file', native: s.native, mime: s.mime });
    const n = this.state.items[id]; n.b64 = s.b64; n.revision = this.nextRev(n);
    return { success: true };
  }

  // Default listings, shaped as the real adapters give them:
  // - gdrive Shared Drive: inherited from the drive (inherited_via 'shared_drive').
  // - OneDrive library: inherited from the library root (inherited_via 'folder', never
  //   'shared_drive'); roles are reader/writer only, with Graph's role in backend_role.
  // - gdrive My Drive: no permission details, so every entry is inherited: null.
  // - OneDrive own drive: the owner is role 'writer' with backend_role 'owner' (full control); a
  //   grant on the item itself is inherited: null, one from a folder above is inherited via 'folder'.
  _entries(it) {
    const st = this.state; const od = st.backend === 'onedrive';
    const bRole = (r) => (r === 'reader' ? 'read' : 'write');
    if (it.perms) return JSON.parse(JSON.stringify(it.perms));
    if (it.drive === 'org') {
      if (od) return [{ subject: st.me, subject_type: 'user', role: 'writer', backend_role: 'write', inherited: true, inherited_from: 'id:' + st.roots.org, inherited_from_id: st.roots.org, inherited_from_drive_id: st.org_drive_id, inherited_via: 'folder' }];
      return [{ subject: st.me, subject_type: 'user', role: 'writer', inherited: true, inherited_from: '/', inherited_from_id: st.org_drive_id, inherited_via: 'shared_drive' }];
    }
    const out = [od ? { subject: st.me, subject_type: 'user', role: 'writer', backend_role: 'owner', inherited: null, inherited_from: null }
      : { subject: st.me, subject_type: 'user', role: 'owner', inherited: null, inherited_from: null }];
    for (const g of it.grants || []) out.push({ subject: g.subject, subject_type: 'user', role: g.role, ...(od ? { backend_role: bRole(g.role) } : {}), inherited: null, inherited_from: null });
    let p = st.items[it.parent];
    while (p && p.parent) {
      for (const g of p.grants || []) {
        out.push(od
          ? { subject: g.subject, subject_type: 'user', role: g.role, backend_role: bRole(g.role), inherited: true, inherited_from: 'id:' + p.id, inherited_from_id: p.id, inherited_from_drive_id: st.member_drive_id, inherited_via: 'folder' }
          : { subject: g.subject, subject_type: 'user', role: g.role, inherited: null, inherited_from: null }); // My Drive: no details
      }
      p = st.items[p.parent];
    }
    return out;
  }

  _perms(addr) {
    const it = this.resolve(addr);
    if (!it) throw new AErr('FILE_NOT_FOUND', `File not found: ${addr}`, { path: addr });
    if (this.state.perm_shape === 'old') return { permissions: it.hidden ? [] : this._entries(it) };
    const parent = it.parent ? { id: it.parent, drive_id: this.driveIdOf(this.state.items[it.parent]) } : null;
    if (it.hidden) return { listing_version: 2, visible: false, reason: 'not_editor', message: `I can't see who has access to ${addr}`, path: addr, item_id: it.id, drive_id: this.driveIdOf(it), parent, caller_can_edit: false, permissions: [], partial_permissions: [] };
    return { listing_version: 2, visible: true, path: addr, item_id: it.id, drive_id: this.driveIdOf(it), parent, caller_can_edit: true, permissions: this._entries(it) };
  }

  _read(addr, enc, textMode) {
    const it = this.resolve(addr);
    if (!it || it.type !== 'file') throw new AErr('FILE_NOT_FOUND', `File not found: ${addr}`, { path: addr });
    if (it.native) throw new AErr('BACKEND_ERROR', `read: ${addr} is a Google Docs file and can't be read as bytes`, { path: addr });
    const bytes = Buffer.from(it.b64, 'base64');
    if (enc === 'base64' && !textMode && !this.state.text_mode_reads) return 'base64:' + it.b64;
    return bytes.toString('utf8');
  }

  // ---- dispatch

  invoke(tool, args) {
    const st = this.state;
    st.calls.push({ tool, args: JSON.parse(JSON.stringify(args)) });
    try {
      if (!TOOL_ARGS[tool]) throw new AErr('UNKNOWN_TOOL', `Unknown tool: ${tool}`, { tool });
      const unknown = Object.keys(args || {}).filter((k) => !TOOL_ARGS[tool].includes(k));
      if (unknown.length) throw new AErr('INVALID_ARGS', `${tool} doesn't take ${unknown.join(', ')}`, { tool, unknown, accepted: TOOL_ARGS[tool] });
      const target = args.path || args.destination || args.source || (Array.isArray(args.paths) ? args.paths.join('|') : '');
      let rule = null;
      for (const r of st.rules) {
        if (r.tool && r.tool !== tool) continue;
        if (r.match && !String(target).includes(r.match)) continue;
        if (r.exact && String(target) !== r.exact) continue;
        if (r.min_paths && !(Array.isArray(args.paths) && args.paths.length >= r.min_paths)) continue;
        if (r.recursive !== undefined && !!args.recursive !== r.recursive) continue; // aifs_list: recursive or per-folder
        r.seen++;
        if (!rule && r.seen >= r.nth && (r.times === 0 || r.fired < r.times)) { rule = r; r.fired++; }
      }
      if (rule && rule.sleep_ms) sleepSync(rule.sleep_ms);
      if (rule && rule.before && rule.before.write) this.otherWrite(rule.before.write.path, rule.before.write.content);
      if (rule && rule.error && !rule.land) throw new AErr(rule.error.error, rule.error.message || rule.error.error, rule.error);
      const res = this.op(tool, args, rule);
      if (rule && rule.after && rule.after.write) this.otherWrite(rule.after.write.path, rule.after.write.content);
      if (rule && rule.after && rule.after.mk_older) {
        // another computer's same-named folder, created earlier (resolution is oldest first)
        const id = this.addFolder(rule.after.mk_older.parent, rule.after.mk_older.name);
        this.state.items[id].created = 0;
      }
      if (rule && rule.error) throw new AErr(rule.error.error, rule.error.message || rule.error.error, rule.error);
      return { status: 0, stdout: typeof res === 'string' ? res : JSON.stringify(res, null, 2) + '\n' };
    } catch (e) {
      if (!(e instanceof AErr)) throw e;
      const { error: _e, message: _m, ...rest } = e.details || {};
      return { status: 1, stdout: JSON.stringify({ error: e.code, message: e.message, ...rest }, null, 2) + '\n' };
    }
  }

  op(tool, a, rule) {
    switch (tool) {
      case 'aifs_stat': { const r = this._stat(a.path); if (rule && rule.revision_null) r.revision = null; return r; }
      case 'aifs_stat_batch': {
        const results = a.paths.map((p) => {
          // rule.entry_error: this entry couldn't be checked ({success: false, error}), as the
          // executor reports one path of a batch; rule.entry_match narrows it to matching paths.
          if (rule && rule.entry_error && (!rule.entry_match || p.includes(rule.entry_match))) {
            return { path: p, success: false, error: { code: rule.entry_error.error || 'BACKEND_ERROR', message: rule.entry_error.message || 'stat failed' } };
          }
          if (rule && rule.entry_missing && p.includes(rule.entry_missing)) return null;
          const it = this.resolve(p);
          if (!it) return { path: p, exists: false };
          const s = this._stat(p);
          return { path: p, exists: true, id: it.id, name: it.name, size: s.size, mimeType: this.state.backend === 'onedrive' ? (it.type === 'folder' ? 'folder' : null) : it.mime, revision: it.revision };
        });
        return { total: results.length, results: results.filter(Boolean) };
      }
      case 'aifs_list': return this._list(a.path, !!a.recursive);
      case 'aifs_read': return this._read(a.path, a.encoding, rule && rule.text_mode);
      case 'aifs_write': {
        let bytes = a.content !== undefined ? Buffer.from(a.content, a.encoding === 'base64' ? 'base64' : 'utf8') : fs.readFileSync(a.content_file);
        if (a.encoding !== 'base64') bytes = Buffer.from(bytes.toString('utf8'), 'utf8');
        return this._write(a.path, bytes, a, rule && rule.truncate);
      }
      case 'aifs_copy': return this._copy(a.source, a.destination);
      case 'aifs_get_permissions': return this._perms(a.path);
      default: throw new AErr('UNKNOWN_TOOL', `Unknown tool: ${tool}`, {});
    }
  }

  get runner() {
    return (tool, args) => {
      const r = this.invoke(tool, args);
      return { status: r.status, stdout: Buffer.from(r.stdout, r.stdout.startsWith('base64:') ? 'latin1' : 'utf8'), stderr: Buffer.alloc(0) };
    };
  }
}

module.exports = { Fake, NATIVE_DOC };

if (require.main === module) {
  const file = process.env.AIFS_SMOVE_FAKE_STATE;
  const fx = Fake.load(file);
  let args = {};
  try { args = JSON.parse(process.argv[3] || '{}'); } catch { /* invalid */ }
  const r = fx.invoke(process.argv[2], args);
  fx.save(file);
  process.stdout.write(r.stdout);
  process.exitCode = r.status;
}

// AIFS:FILE-END

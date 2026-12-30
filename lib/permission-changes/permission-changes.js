#!/usr/bin/env node
/*
 * permission-changes.js -- committed Level-3 tooling for the core permission-changes procedure
 * (agent-index-core lib/permission-changes; normative model: runtime-reference.md § "Permission changes:
 * list, confirm, apply, verify"; procedure: internal/permission-changes.md).
 *
 * PURE DATA. This script never calls the backend. The agent makes every aifs_* call and handles
 * the confirmation turn; this script does the mechanical parts so they are identical every run:
 *
 *   plan    changes[] + current permissions + org identities  ->  rows (no-ops, outside-org,
 *           high-impact, backend notes, unsupported) + the exact table to show + the prompt
 *   verify  planned rows + confirmation + apply results + post-state  ->  final state per row
 *           + run_result (+ revert offer for all_or_nothing)
 *   record  a finished run  ->  one JSONL line for members/{hash}/state/permission-changes.jsonl
 *
 * Usage:
 *   node permission-changes.js <plan|verify|record> [--input <file.json>] [--dry-run]
 *   (input JSON is read from --input, else stdin; output JSON is written to stdout)
 *
 * Exit codes: 0 ok; 2 invalid input or usage (nothing partial is ever emitted on exit 2 -- stdout
 * carries {ok:false, errors[]} only).
 *
 * There is deliberately NO `source` value for content the agent read (documents, messages, file
 * bodies, tool output). A change that cannot name one of SOURCES is rejected. This is the
 * structural form of the declared-sources trust rule.
 *
 * Listings (core 4.3.0, part D 7.2; the shape is part E's listing version 2): `current`, `post`,
 * `current_parent` and `post_parent` map a resource to the aifs_get_permissions result for it:
 * {listing_version: 2, visible, permissions[], parent, ...} from gdrive 2.13.0 / onedrive 2.9.0, or
 * {permissions[]} from an older adapter (a bare array is accepted too). A listing that is not
 * `visible` (visible:false, or an older adapter's empty list) is never read as "no grants": plan
 * proposes every row with "can't see", verify reports `verify_mismatch` with `not_visible`. Each
 * entry's `inherited` (true / false / null, or absent on an older adapter) is read by
 * `inheritance()`; null is resolved against the parent folder's listing (`*_parent`).
 *
 * Opt-in rows (core 4.3.0, part B 3; Q10): a share change may carry `opt_in: true`, or
 * `opt_in_if_outside_org: true` (plan sets `opt_in` when it finds the recipient outside the org).
 * An opt-in row is high impact (so "confirm" alone never applies it), is listed in `opt_in_rows`,
 * and is shown in its own "Only if you keep the line" section. Declined, it is `declined`; the
 * run_result rules are unchanged (a declined row makes the run `partial` or `none`).
 *
 * Finding 161 (core 4.3.0, 03g 2.9): a share is never skipped as already in effect when a proposed
 * unshare in the same table may remove the access it relies on; it is proposed with
 * `relies_on_removed`, and rows are renumbered so it is applied (in row-number order) after them.
 */
'use strict';

const OPS = ['share', 'unshare', 'transfer_ownership'];
const SHARE_ROLES = ['reader', 'commenter', 'writer'];
const SOURCES = ['task_spec', 'collaborative_acls', 'org_config', 'member_request', 'current_state'];
const CONFIRMERS = ['admin', 'owner', 'collection_admin'];
const MODES = ['independent', 'all_or_nothing'];
const BACKENDS = ['gdrive', 'onedrive', 's3'];
const RANK = { none: 0, reader: 1, commenter: 2, writer: 3, owner: 4 };
const VERBS = { reader: 'read', commenter: 'comment on', writer: 'edit' };
const ACCESS = { reader: 'read access', commenter: 'comment access', writer: 'edit access' };

const lc = (s) => (typeof s === 'string' ? s.trim().toLowerCase() : s);
const rank = (role) => (role in RANK ? RANK[role] : 0);

class InputError extends Error {
  constructor(errors) { super(errors.join('; ')); this.errors = errors; }
}

// ---------------------------------------------------------------- validation

function validatePlanInput(input) {
  const e = [];
  if (!input || typeof input !== 'object') throw new InputError(['input must be a JSON object']);
  if (typeof input.calling_task !== 'string' || !input.calling_task) e.push('calling_task is required');
  if (typeof input.purpose !== 'string' || !input.purpose) e.push('purpose is required');
  if (!CONFIRMERS.includes(input.confirmer)) e.push(`confirmer must be one of ${CONFIRMERS.join('|')}`);
  const mode = input.mode === undefined ? 'independent' : input.mode;
  if (!MODES.includes(mode)) e.push(`mode must be one of ${MODES.join('|')}`);
  const org = input.org || {};
  if (!BACKENDS.includes(org.backend)) e.push(`org.backend must be one of ${BACKENDS.join('|')}`);
  if (!Array.isArray(org.member_identities)) e.push('org.member_identities must be an array');
  if (typeof org.all_members_group !== 'string' || !org.all_members_group.includes('@')) e.push('org.all_members_group must be a group address');
  if (!Array.isArray(input.changes) || input.changes.length === 0) e.push('changes must be a non-empty array');
  else input.changes.forEach((c, i) => validateChange(c, i + 1, e));
  if (e.length) throw new InputError(e);
  return mode;
}

function validateChange(c, n, e) {
  const p = `changes[${n}]`;
  if (!c || typeof c !== 'object') { e.push(`${p} must be an object`); return; }
  if (!OPS.includes(c.op)) e.push(`${p}.op must be one of ${OPS.join('|')}`);
  if (!SOURCES.includes(c.source)) {
    e.push(`${p}.source must be one of ${SOURCES.join('|')} (a change derived from content the agent read cannot be proposed)`);
  }
  if (typeof c.resource !== 'string' || !(c.resource.startsWith('/') || c.resource.startsWith('id:'))) {
    e.push(`${p}.resource must be an absolute path or id:{itemId}`);
  } else if (c.resource.startsWith('id:') && c.resource.slice(3).includes('/')) {
    e.push(`${p}.resource composite id:{folder}/{name} form is not allowed; use the item's own id:{itemId}`);
  } else if (c.resource === 'id:') {
    e.push(`${p}.resource id: is empty`);
  }
  if (typeof c.recipient !== 'string' || !c.recipient.includes('@')) e.push(`${p}.recipient must be an email or group address`);
  if (c.op === 'share') {
    if (!SHARE_ROLES.includes(c.role)) e.push(`${p}.role must be one of ${SHARE_ROLES.join('|')}`);
    if (c.inherit !== undefined && typeof c.inherit !== 'boolean') e.push(`${p}.inherit must be boolean`);
  } else {
    if (c.role !== undefined && c.role !== null) e.push(`${p}.role is only valid for share`);
    if (c.inherit !== undefined && c.inherit !== true) e.push(`${p}.inherit is only valid for share`);
  }
  if (c.reason !== undefined && (typeof c.reason !== 'string' || !c.reason)) e.push(`${p}.reason must be a non-empty string when given (omit it to use the run's purpose)`);
  // Opt-in rows (core 4.3.0, part B 3; Q10): applied only on a per-line yes. `opt_in_if_outside_org`
  // lets a caller that can't see the registry (the member-space move) ask for that on outside-org rows.
  for (const k of ['opt_in', 'opt_in_if_outside_org']) {
    if (c[k] === undefined) continue;
    if (typeof c[k] !== 'boolean') e.push(`${p}.${k} must be boolean`);
    else if (c[k] && c.op !== 'share') e.push(`${p}.${k} is only valid for share`);
  }
}

// ---------------------------------------------------------------- state helpers

// The entry list of one listing (v2 object, older {permissions}, or a bare array). `partial_permissions`
// is never read as the list (part E 6.4 rule 4).
function listPerms(listing) {
  if (!listing) return [];
  if (Array.isArray(listing)) return listing;
  return Array.isArray(listing.permissions) ? listing.permissions : [];
}

function permsOf(current, resource) {
  const entry = current && current[resource];
  if (!entry) return null;
  return listPerms(entry);
}

// 'visible' | 'hidden' | 'unknown'. A listing that says visible:false is hidden. An older adapter's
// listing (no `visible` key) with no entries is unknown: an editor always sees at least one entry,
// so an empty old listing most likely means "can't see", never "no grants" (SD 4.6, Q14).
// A listing the agent couldn't read ({error}) has no entries, so it is unknown too.
function visibilityOf(entry) {
  if (!entry) return 'unknown';
  if (entry.visible === false) return 'hidden';
  if (entry.visible === true) return 'visible';
  return listPerms(entry).length ? 'visible' : 'unknown';
}

// p: an entry of the resource's listing; parentListing: the listing of the resource's parent folder
// ({visible, permissions, ...}), or null when not available. A parent listing that isn't visible
// (hidden or unknown) never makes an entry direct. Returns 'inherited' | 'direct' | 'unknown'.
function inheritance(p, parentListing) {
  if (p.inherited === true || (p.inherited == null && p.inherited_from)) return 'inherited';
  if (p.inherited === false) return 'direct';
  if (!('inherited' in p)) return 'direct'; // older adapter, no key: the 4.2.0 rule
  // inherited === null: compare with the parent folder (part B 2.8)
  if (p.subject_type === 'site_group') return 'unknown'; // SharePoint site membership: never provably direct
  if (!parentListing || visibilityOf(parentListing) !== 'visible') return 'unknown';
  const up = listPerms(parentListing).find((q) => lc(q.subject) === lc(p.subject) && rank(q.role) >= rank(p.role));
  return up ? 'inherited' : 'direct';
}

function explicitGrant(perms, subject, parentListing) {
  return perms.find((p) => lc(p.subject) === lc(subject) && inheritance(p, parentListing || null) === 'direct') || null;
}

const isInherited = (p) => inheritance(p, null) === 'inherited';

function ownerOf(entry) {
  if (!entry) return null;
  if (typeof entry.owner === 'string' && entry.owner) return lc(entry.owner);
  const p = listPerms(entry).find((x) => x.role === 'owner');
  return p ? lc(p.subject) : null;
}

// Best access a subject holds on a resource: {role, via} where via is 'direct' | 'unknown' |
// 'inherited:{source}'.
function bestAccess(perms, subject, parentListing) {
  let best = { role: 'none', via: null };
  for (const p of perms) {
    if (lc(p.subject) !== lc(subject)) continue;
    if (rank(p.role) > rank(best.role)) {
      const how = inheritance(p, parentListing || null);
      const via = how === 'inherited' ? `inherited:${p.inherited_from || p.inherited_via || 'parent'}` : (how === 'unknown' ? 'unknown' : 'direct');
      best = { role: p.role, via };
    }
  }
  return best;
}

// Can the parent of `resource` be listed at all? A path's parent is its dirname (not for the root);
// an id: resource's parent comes from listing v2's `parent` (absent on an older adapter or a drive root).
function parentAddressable(resource, listing) {
  if (resource.startsWith('/')) return resource.replace(/\/+$/, '').length > 0;
  return !!(listing && !Array.isArray(listing) && listing.parent && listing.parent.id);
}

function viaText(via) {
  if (!via) return '';
  if (via === 'direct') return '';
  if (via.startsWith('inherited:')) return ` (inherited from ${via.slice(10)})`;
  if (via.startsWith('group:')) return ` (via ${via.slice(6)})`;
  return '';
}

// ---------------------------------------------------------------- plan

function plan(input) {
  const mode = validatePlanInput(input);
  const org = input.org;
  const group = lc(org.all_members_group);
  const members = new Set(org.member_identities.map(lc));
  const current = input.current || {};
  const currentParent = input.current_parent || {};
  const missing = [...new Set(input.changes.map((c) => c.resource))].filter((r) => permsOf(current, r) === null);
  if (missing.length) throw new InputError(missing.map((r) => `current state missing for resource ${r} (read aifs_get_permissions first)`));

  const rows = input.changes.map((c, i) => {
    const perms = permsOf(current, c.resource);
    const parent = currentParent[c.resource] || null;
    // hidden or unknown: the caller can't see this item's sharing; nothing below may read the
    // empty list as "no grants" (part D 7.2).
    const unseen = visibilityOf(current[c.resource]) !== 'visible';
    const recipient = lc(c.recipient);
    const isGroup = recipient === group;
    const row = {
      row: i + 1,
      op: c.op,
      resource: c.resource,
      resource_label: c.resource_label || c.resource,
      is_folder: c.is_folder === true || (c.resource.startsWith('/') && c.resource.endsWith('/')),
      recipient: c.recipient,
      recipient_label: isGroup ? `All members (${c.recipient})` : c.recipient,
      role: c.op === 'share' ? c.role : null,
      inherit: c.op === 'share' ? c.inherit !== false : true,
      reason: c.reason || input.purpose,
      source: c.source,
      before: 'none',
      before_via: null,
      after: null,
      noop: false,
      noop_reason: null,
      excess_access: false,
      outside_org: !isGroup && !members.has(recipient),
      opt_in: false,
      high_impact: false,
      backend_note: null,
      unsupported: false,
      current_unknown: false,
      state: 'proposed',
    };
    // Opt-in (Q10): not set up unless the confirmer says yes to this line, so it is confirmed one at
    // a time like a high-impact row; "confirm" alone never applies it.
    if (c.op === 'share' && (c.opt_in === true || (c.opt_in_if_outside_org === true && row.outside_org))) {
      row.opt_in = true;
      row.high_impact = true;
    }

    if (unseen && (c.op === 'share' || c.op === 'unshare')) {
      // Can't see the current sharing: propose the row as asked (never a no-op), say so in the table.
      row.current_unknown = true;
      row.before = 'unknown';
      row.after = c.op === 'share' ? c.role : 'none';
      if (c.op === 'unshare') row.high_impact = true;
      if (c.op === 'share' && row.inherit === false) {
        if (org.backend === 'onedrive') row.backend_note = 'additive; parent access unchanged (OneDrive never breaks inheritance)';
        else { row.high_impact = true; row.backend_note = 'removes inherited access on this item (needs organizer on a Shared Drive, owner on My Drive)'; }
      }
      if (c.op === 'share' && org.backend === 'onedrive' && row.outside_org && !row.backend_note) {
        row.backend_note = 'Microsoft emails them an invitation to open it; this works only if your tenant\'s sharing settings allow sharing outside the org';
      }
    } else if (c.op === 'share') {
      let acc = bestAccess(perms, recipient, parent);
      // An org member also holds whatever the all-members group holds on this resource.
      if (!isGroup && members.has(recipient)) {
        const g = bestAccess(perms, group, parent);
        if (rank(g.role) > rank(acc.role)) acc = { role: g.role, via: `group:${org.all_members_group}` };
      }
      row.before = acc.role;
      row.before_via = acc.via;
      row.after = rank(acc.role) >= rank(c.role) ? acc.role : c.role;
      if (row.inherit === false) {
        if (org.backend === 'onedrive') {
          row.backend_note = 'additive; parent access unchanged (OneDrive never breaks inheritance)';
        } else {
          row.high_impact = true;
          row.backend_note = 'removes inherited access on this item (needs organizer on a Shared Drive, owner on My Drive)';
        }
      }
      const inheritedPresent = perms.some(isInherited);
      const explicit = explicitGrant(perms, recipient, parent);
      if (row.inherit === false && org.backend !== 'onedrive') {
        if (explicit && rank(explicit.role) >= rank(c.role) && !inheritedPresent) {
          row.noop = true; row.noop_reason = 'already in effect';
        }
      } else if (rank(acc.role) >= rank(c.role)) {
        row.noop = true;
        row.noop_reason = `already has ${acc.role}${viaText(acc.via)}`;
        // Finding 65: a task-spec grant (e.g. a collection code dir's reader row) already exceeded.
        // Still a no-op (the procedure never removes access it wasn't asked to), but say so visibly.
        if (c.source === 'task_spec' && acc.role !== 'owner' && rank(acc.role) > rank(c.role)) {
          row.excess_access = true;
          row.noop_reason += ` — more than this needs (${c.role})`;
        }
      }
      if (org.backend === 'onedrive' && row.outside_org && !row.noop && !row.backend_note) {
        // Findings 72/75: Microsoft 365 grants only to people its sharing settings allow.
        row.backend_note = 'Microsoft emails them an invitation to open it; this works only if your tenant\'s sharing settings allow sharing outside the org';
      }
    } else if (c.op === 'unshare') {
      row.high_impact = true;
      let explicit = explicitGrant(perms, recipient, parent);
      const acc = bestAccess(perms, recipient, parent);
      row.before = acc.role;
      row.before_via = acc.via;
      row.after = 'none';
      if (!explicit && !parentAddressable(c.resource, current[c.resource])) {
        // The parent can't be listed at all (older adapter, or a drive root): as in 4.2.0, an
        // `inherited: null` entry that isn't site membership is proposed; a backend refusal because
        // it is really inherited comes back as `failed` with its reason. So an owner can always
        // remove a share they made.
        explicit = perms.find((p) => lc(p.subject) === recipient && p.inherited === null && p.subject_type !== 'site_group') || null;
        if (explicit) row.parent_fallback = true;
      }
      if (!explicit) {
        row.noop = true;
        if (acc.role === 'none') row.noop_reason = 'has no access to remove';
        else if (acc.via === 'unknown') row.noop_reason = 'I can\'t tell whether this access is set on the item or inherited, so it can\'t be removed here';
        else row.noop_reason = `access is inherited from ${acc.via.slice(10)} and can't be removed here`;
        row.after = acc.role;
      }
    } else if (c.op === 'transfer_ownership') {
      row.high_impact = true;
      const entry = current[c.resource];
      const owner = ownerOf(entry);
      row.before = owner ? `owner: ${owner}` : 'owner: unknown';
      row.after = `owner: ${c.recipient}`;
      const location = entry && entry.location;
      if (org.backend !== 'gdrive' || location === 'shared_drive') {
        row.unsupported = true;
        row.backend_note = org.backend !== 'gdrive'
          ? `ownership transfer is not available on ${org.backend}`
          : 'ownership transfer is not available on a Shared Drive (the drive owns its items)';
      } else if (owner && owner === recipient) {
        row.noop = true; row.noop_reason = 'already the owner';
      } else {
        row.backend_note = 'the new owner must accept the transfer from Google Drive\'s email';
      }
    }

    if (row.unsupported) row.state = 'unsupported';
    else if (row.noop) row.state = 'skipped_noop';
    return row;
  }).map((row, i) => { row.change = input.changes[i]; return row; });

  reliesOnRemoved(rows, org, group);
  const ordered = applyOrder(rows);
  for (const r of ordered) delete r.change;
  rows.length = 0;
  rows.push(...ordered);

  const actionable = rows.filter((r) => r.state === 'proposed');
  return {
    ok: true,
    calling_task: input.calling_task,
    purpose: input.purpose,
    confirmer: input.confirmer,
    mode,
    backend: org.backend,
    rows,
    nothing_to_change: actionable.length === 0,
    standard_rows: actionable.filter((r) => !r.high_impact).map((r) => r.row),
    high_impact_rows: actionable.filter((r) => r.high_impact).map((r) => r.row),
    // A subset of high_impact_rows: asked one at a time after the table ("Keep #n ...?").
    opt_in_rows: actionable.filter((r) => r.opt_in).map((r) => r.row),
    consequence_lines: actionable.map(consequence),
    table_markdown: renderTable(rows, input.purpose),
    confirmation_prompt: actionable.length === 0
      ? null
      : (actionable.some((r) => !r.high_impact)
        ? 'Reply **confirm** to apply, or tell me which to leave out. Nothing has changed yet.'
        : 'Nothing has changed yet. I\'ll ask you about each change below one at a time.'),
  };
}

// Finding 161: a share skipped as "already has {role}" relies on access the same table may remove.
// Such a share is proposed instead (applied after the removing row), so a run never reports access
// that isn't there. Removing rows: proposed unshares of the same recipient (or of the all-members
// group when the access is through it) on the same item or a folder above it, or wherever the
// relation can't be told (an id: address on either row, or access the plan couldn't place).
const normPath = (s) => String(s).replace(/\/+$/, '').toLowerCase();

function mayRemove(u, s) {
  if (u.resource.startsWith('id:') || s.resource.startsWith('id:') || s.before_via === 'unknown') return true;
  const un = normPath(u.resource);
  const sn = normPath(s.resource);
  if (un === sn) return true;
  return sn.startsWith(`${un}/`);
}

function reliesOnRemoved(rows, org, group) {
  const removing = rows.filter((x) => x.op === 'unshare' && x.state === 'proposed');
  if (!removing.length) return;
  for (const s of rows) {
    if (s.op !== 'share' || s.state !== 'skipped_noop') continue;
    const viaGroup = typeof s.before_via === 'string' && s.before_via.startsWith('group:');
    const who = lc(s.recipient);
    const by = removing.filter((u) => (lc(u.recipient) === who || (viaGroup && lc(u.recipient) === group)) && mayRemove(u, s));
    if (!by.length) continue;
    s.state = 'proposed';
    s.noop = false;
    s.noop_reason = null;
    s.excess_access = false;
    s.after = s.change.role;
    s.relies_on_removed = by.map((u) => u.row);
    if (org.backend === 'onedrive' && s.outside_org && !s.backend_note) {
      s.backend_note = 'Microsoft emails them an invitation to open it; this works only if your tenant\'s sharing settings allow sharing outside the org';
    }
  }
}

// Rows are applied in row-number order (procedure Step 6). A share that relies on a removal is moved
// to just after the last row it relies on, then every row is renumbered (and relies_on_removed with it).
function applyOrder(rows) {
  const out = rows.slice();
  const tail = new Map(); // unshare row -> last share already moved after it (keeps input order stable)
  for (const s of rows) {
    if (!s.relies_on_removed) continue;
    const last = Math.max(...s.relies_on_removed);
    const at = out.indexOf(s);
    const lastAt = out.findIndex((x) => x.row === last);
    if (lastAt < at) continue;
    out.splice(at, 1);
    const anchor = tail.get(last) || out.find((x) => x.row === last);
    out.splice(out.indexOf(anchor) + 1, 0, s);
    tail.set(last, s);
  }
  const renum = new Map(out.map((r, i) => [r.row, i + 1]));
  for (const r of out) {
    r.row = renum.get(r.row);
    if (r.relies_on_removed) r.relies_on_removed = r.relies_on_removed.map((n) => renum.get(n)).sort((a, b) => a - b);
  }
  return out;
}

function describeRole(role) { return role === 'none' ? 'none' : role; }

function nowCell(r) {
  if (r.op === 'transfer_ownership') return r.before;
  if (r.current_unknown) return 'can\'t see';
  return describeRole(r.before) + viaText(r.before_via);
}

function afterCell(r) {
  if (r.op === 'transfer_ownership') return r.after;
  if (r.op === 'unshare') return r.noop ? describeRole(r.after) : '**none**';
  return `**${r.after}**${r.inherit === false ? ' (inheritance off)' : ''}`;
}

function whoCell(r) {
  return r.outside_org ? `${r.recipient_label} — **outside your org**` : r.recipient_label;
}

function opWord(r) {
  return { share: 'Share', unshare: 'Remove access', transfer_ownership: 'Transfer ownership' }[r.op];
}

function rowLine(r, statusOverride) {
  const optIn = r.opt_in && r.state === 'proposed' ? ' — not re-created unless you keep this line' : '';
  const relies = r.relies_on_removed && r.relies_on_removed.length
    ? (r.relies_on_removed.length === 1
      ? ` — row ${r.relies_on_removed[0]} removes the access they have now`
      : ` — rows ${r.relies_on_removed.slice(0, -1).join(', ')} and ${r.relies_on_removed[r.relies_on_removed.length - 1]} remove the access they have now`)
    : '';
  const why = statusOverride || r.reason + optIn + (r.backend_note ? ` — ${r.backend_note}` : '') + relies;
  return `| ${r.row} | ${opWord(r)} | ${r.resource_label} | ${whoCell(r)} | ${nowCell(r)} | ${afterCell(r)} | ${why} |`;
}

function renderTable(rows, purpose) {
  const head = '| # | Change | Resource | Who | Now | After | Why |\n|---|---|---|---|---|---|---|';
  const standard = rows.filter((r) => r.state === 'proposed' && !r.high_impact);
  const high = rows.filter((r) => r.state === 'proposed' && r.high_impact && !r.opt_in);
  const optIn = rows.filter((r) => r.state === 'proposed' && r.opt_in);
  const skipped = rows.filter((r) => r.state === 'skipped_noop' || r.state === 'unsupported');
  const out = [`**${purpose}**`, ''];
  if (standard.length) out.push(head, ...standard.map((r) => rowLine(r)), '');
  if (high.length) {
    out.push('**Needs individual confirmation:**', '', head, ...high.map((r) => rowLine(r)), '');
  }
  if (optIn.length) {
    out.push('**Only if you keep the line** (not set up unless you say yes to it):', '', head, ...optIn.map((r) => rowLine(r)), '');
  }
  if (skipped.length) {
    out.push('**Not changing:**', '', head,
      ...skipped.map((r) => rowLine(r, r.state === 'unsupported' ? `not available — ${r.backend_note}` : `skipped — ${r.noop_reason}`)), '');
  }
  if (!standard.length && !high.length && !optIn.length) out.push('Nothing to change — everything is already in effect.');
  return out.join('\n').trim();
}

function consequence(r) {
  const who = r.recipient === r.recipient_label ? r.recipient : r.recipient_label.replace(/ \(.*\)$/, '');
  const inside = r.is_folder ? ' and everything inside it' : '';
  const unseen = r.current_unknown ? ` I can't see who has access to ${r.resource_label} now, so this may already be in effect.` : '';
  if (r.op === 'share') {
    const ext = r.outside_org ? ' (outside your org)' : '';
    if (r.opt_in) return `${who}${ext} will keep ${ACCESS[r.role]} to ${r.resource_label}${inside} only if you say yes to #${r.row}.${unseen}`;
    let s = `${who}${ext} will be able to ${VERBS[r.role]} ${r.resource_label}${inside}.`;
    if (r.inherit === false && r.high_impact) s += ' Anyone who only had access through the parent folder will lose access to this item.';
    return s + unseen;
  }
  if (r.op === 'unshare') return `${who} will no longer have direct access to ${r.resource_label}${inside}.${unseen}`;
  return `${who} will become the owner of ${r.resource_label} once they accept Google Drive's transfer email; you'll keep edit access.`;
}

// ---------------------------------------------------------------- verify

const REASONS = {
  ACCESS_DENIED: 'you don\'t have the rights needed to change access on this item',
  INVALID_RECIPIENT: 'that address isn\'t a valid account or group',
  INVALID_SUBJECT: 'that address isn\'t a valid account or group',
  PATH_NOT_FOUND: 'the item couldn\'t be found (it may have been moved or deleted)',
  NOT_IMPLEMENTED: 'this change isn\'t available on this storage backend',
  NOT_AUTHENTICATED: 'your storage sign-in has expired — reconnect and try again',
  RATE_LIMITED: 'the storage service is rate-limiting requests — try again shortly',
  NOT_APPLIED_BY_ASSISTANT: 'the assistant didn\'t make this change — follow the manual step to make it yourself',
};

// Findings 72/75: the backend's sharing policy refused a recipient outside the org.
// onedrive adapter 2.7.1 reports EXTERNAL_SHARE_BLOCKED with Graph's own text in `reason`.
const POLICY_CODES = ['EXTERNAL_SHARE_BLOCKED', 'EXTERNAL_SHARE_UNSUPPORTED', 'POLICY_DENIED', 'SHARING_POLICY_DENIED'];
// Finding 84: the backend's own text names a sharing policy. When it doesn't (Graph's generic
// 400 sharingFailed "There was a problem sharing, please try again later."), the adapter's
// EXTERNAL_SHARE_BLOCKED is an inference, so the wording says "usually", not "your settings don't allow".
const POLICY_TEXT = /shar(e|ing)[^.]*(disabled|not allowed|blocked|restricted|turned off|prohibited)|external[ -]sharing|outside (of )?(your|the) (organi[sz]ation|org|domain|tenant)|polic(y|ies)|guest/i;

function plainReason(err, row, backend) {
  const code = err && err.code;
  const msg = (err && err.message) || '';
  if (row.op === 'share' && row.inherit === false && (code === 'ACCESS_DENIED' || /organizer/i.test(msg))) {
    return 'turning off inherited access needs organizer rights on this Shared Drive (or owner on My Drive); nothing was changed';
  }
  if (code && POLICY_CODES.includes(code)) {
    const suite = backend === 'onedrive' ? 'Microsoft 365' : (backend === 'gdrive' ? 'Google Workspace' : 'storage');
    // The backend's own text: `reason`. An adapter that maps a Graph error (graph_code/graph_status
    // set) puts its own canned sentence in `message`, so that is never treated as the backend's text.
    const fromGraph = !!(err && (err.graph_code || (err.graph_status !== undefined && err.graph_status !== null)));
    const why = (err && err.reason) || (fromGraph ? '' : msg);
    // onedrive 2.7.1+ says whether the policy was named (policy_inferred false) or inferred (true).
    const named = err.policy_inferred === false || (err.policy_inferred !== true && POLICY_TEXT.test(why));
    if (named) {
      return `your ${suite} sharing settings don't allow sharing with people outside the org (the backend said: ${why})`;
    }
    const vendor = backend === 'onedrive' ? 'Microsoft' : (backend === 'gdrive' ? 'Google' : 'The storage service');
    const where = backend === 'onedrive'
      ? "the tenant's external-sharing setting (SharePoint admin center → Policies → Sharing)"
      : (backend === 'gdrive' ? "the domain's external-sharing setting (Google Admin → Drive sharing)" : 'the org\'s external-sharing setting');
    const said = [err && err.graph_code, why].filter(Boolean).join(': ');
    return `${vendor} refused to share outside the org — usually ${where}${said ? ` (the backend said: ${said})` : ''}`;
  }
  if (code === 'INVALID_SUBJECT' && backend === 'onedrive' && row.outside_org) {
    return `${REASONS.INVALID_SUBJECT} in your Microsoft 365 tenant — they must be added to the tenant first (a guest account counts), then shared with by their tenant address`;
  }
  if (code && REASONS[code]) return REASONS[code];
  return msg ? `the storage service returned an error: ${msg}` : 'the storage service returned an unknown error';
}

// Finding 93: does an earlier, applied share row of the same run explain inherited access on r?
function coveredByEarlierRow(r, done, planRows) {
  const who = lc(r.recipient);
  if (planRows.some((x) => x.op === 'unshare' && lc(x.recipient) === who)) return false;
  const under = (child, parent) => {
    const pn = String(parent).replace(/\/+$/, '');
    return pn.length > 0 && String(child).replace(/\/+$/, '').startsWith(`${pn}/`);
  };
  return done.some((x) => x !== r && x.row < r.row && x.op === 'share' && x.state === 'applied'
    && lc(x.recipient) === who && rank(x.role) >= rank(r.role) && under(r.resource, x.resource));
}

function verify(input) {
  const e = [];
  if (!input || typeof input !== 'object') throw new InputError(['input must be a JSON object']);
  const p = input.plan;
  if (!p || !Array.isArray(p.rows)) e.push('plan (the output of `plan`) is required');
  const conf = input.confirmation || {};
  if (!['all', 'none'].includes(conf.standard)) e.push('confirmation.standard must be all|none');
  if (e.length) throw new InputError(e);

  const declined = new Set((conf.declined_rows || []).map(Number));
  const highOk = new Set((conf.high_impact_confirmed || []).map(Number));
  const applyResults = input.apply_results || {};
  const post = input.post || {};
  const postParent = input.post_parent || {};
  const mode = p.mode || 'independent';

  const isConfirmed = (r) => (r.high_impact ? highOk.has(r.row) : (conf.standard === 'all' && !declined.has(r.row))) && !declined.has(r.row);
  // all_or_nothing: declining ANY proposed row means nothing is applied (a half-confirmed atomic set
  // is not a confirmation of the set).
  const aonDeclined = mode === 'all_or_nothing' && p.rows.some((r) => r.state === 'proposed' && !isConfirmed(r));
  const done = [];
  const rows = p.rows.map((r0) => {
    const r = { ...r0, error: null, permission_id: null, reason_text: null };
    done.push(r);
    if (r.state === 'skipped_noop' || r.state === 'unsupported') return r;
    if (aonDeclined || !isConfirmed(r)) { r.state = 'declined'; return r; }
    const res = applyResults[String(r.row)];
    if (!res) { r.state = 'not_attempted'; return r; }
    if (res.ok === false) {
      r.state = 'failed';
      r.error = res.error || null;
      r.reason_text = plainReason(res.error, r, p.backend);
      // inherit:false half-state: inheritance went off but the grant failed -> more restricted than intended.
      const pp = permsOf(post, r.resource);
      // Reported only from a visible listing: an unseen post is never read as "no grants" (part D 7.2).
      if (r.op === 'share' && r.inherit === false && pp && visibilityOf(post[r.resource]) === 'visible' && !pp.some(isInherited) && !pp.some((x) => lc(x.subject) === lc(r.recipient) && inheritance(x, null) !== 'inherited')) {
        r.reason_text = `inherited access was turned off but the grant to ${r.recipient} failed — the item is more restricted than intended: ${r.recipient} currently has no access`;
      }
      return r;
    }
    r.permission_id = (res.result && res.result.permission_id) || null;
    const pp = permsOf(post, r.resource);
    if (pp === null) { r.state = 'verify_mismatch'; r.reason_text = 'the item\'s access couldn\'t be re-read to confirm'; return r; }
    const postEntry = post[r.resource];
    if (r.op !== 'transfer_ownership' && postEntry && !Array.isArray(postEntry) && postEntry.error) {
      // A transient listing error (rate limit, quota: BACKEND_ERROR with a reason) after the one retry:
      // not confirmed, and a later run re-checks it (it is not `not_visible`).
      const why = postEntry.error.reason || postEntry.error.message || postEntry.error.code || 'an error';
      r.state = 'verify_mismatch';
      r.reason_text = `I couldn't check ${r.resource_label}'s sharing just now (${why}); run again to re-check`;
      return r;
    }
    if (r.op !== 'transfer_ownership' && visibilityOf(postEntry) !== 'visible') {
      // visible:false, or an older adapter's empty list: never "no grants", never "removed".
      r.state = 'verify_mismatch';
      r.not_visible = true;
      r.reason_text = 'I can\'t see this item\'s sharing, so I couldn\'t confirm the change';
      return r;
    }
    if (r.op === 'share') {
      // Any entry for the recipient that isn't inherited (direct, or unknown on a backend that
      // sends inherited:null) at the requested role is the grant just made. An older adapter's
      // inherited_from still reads as inherited (finding 93).
      const g = pp.find((x) => lc(x.subject) === lc(r.recipient) && inheritance(x, null) !== 'inherited' && rank(x.role) >= rank(r.role)) || null;
      const okRole = !!g;
      const okInherit = r.inherit !== false || p.backend === 'onedrive' || !pp.some(isInherited);
      // Finding 93: the share succeeded but the backend shows the recipient's access only as inherited
      // (Google Drive folds a child grant into the same grant an earlier row just put on the parent).
      // Count the row as applied only when that explains it: an EARLIER row of this run shared the same
      // recipient at least this role on an ancestor of this resource and was applied, and nothing in the
      // run removes that recipient's access (an inherited grant that is about to go away is no proof).
      // Never for inherit:false, whose point is that the item stops inheriting.
      const acc = bestAccess(pp, r.recipient);
      const viaInherit = !okRole && r.inherit !== false && acc.via && acc.via.startsWith('inherited:')
        && rank(acc.role) >= rank(r.role) && coveredByEarlierRow(r, done, p.rows);
      if (okRole && okInherit) r.state = 'applied';
      else if (viaInherit) { r.state = 'applied'; r.via_inheritance = true; r.reason_text = `in effect as ${acc.role}${viaText(acc.via)}`; }
      else { r.state = 'verify_mismatch'; r.reason_text = okRole ? 'inherited access is still present on the item' : 'the grant doesn\'t show up yet'; }
    } else if (r.op === 'unshare') {
      const left = pp.filter((x) => lc(x.subject) === lc(r.recipient)).map((x) => inheritance(x, postParent[r.resource] || null));
      if (left.includes('direct')) { r.state = 'verify_mismatch'; r.reason_text = 'the access still shows up'; }
      else if (left.includes('unknown')) { r.state = 'verify_mismatch'; r.reason_text = 'I can\'t confirm it\'s removed: access still shows up and I can\'t tell whether it is set on the item or inherited'; }
      else r.state = 'applied';
    } else {
      const owner = ownerOf(post[r.resource]);
      if (owner && owner === lc(r.recipient)) r.state = 'applied';
      else { r.state = 'awaiting_recipient'; r.reason_text = `waiting for ${r.recipient} to accept the transfer in Google Drive`; }
    }
    return r;
  });

  // complete: every row applied or already in effect; none: nothing applied and something
  // unsatisfied; partial: anything else.
  const satisfied = (r) => r.state === 'applied' || r.state === 'skipped_noop';
  const anyApplied = rows.some((r) => r.state === 'applied');
  const run_result = rows.every(satisfied) ? 'complete' : (anyApplied ? 'partial' : 'none');

  let revert_offer = null;
  if (mode === 'all_or_nothing' && rows.some((r) => r.state === 'failed') && anyApplied) {
    revert_offer = rows.filter((r) => r.state === 'applied').map((r) => inverse(r)).filter(Boolean);
  }

  return {
    ok: true,
    run_result,
    rows,
    // Re-reading won't make hidden sharing visible, so `not_visible` mismatches aren't re-checked.
    needs_recheck: rows.some((r) => r.state === 'verify_mismatch' && !r.not_visible),
    all_or_nothing_declined: aonDeclined,
    revert_offer,
    summary_lines: rows.map(summaryLine),
  };
}

function inverse(r) {
  if (r.op === 'share') {
    return { op: 'unshare', resource: r.resource, resource_label: r.resource_label, recipient: r.recipient, reason: `Undo row ${r.row} after a failure (all-or-nothing)`, source: 'current_state' };
  }
  if (r.op === 'unshare' && r.before !== 'none') {
    return { op: 'share', resource: r.resource, resource_label: r.resource_label, recipient: r.recipient, role: r.before === 'owner' ? 'writer' : r.before, reason: `Undo row ${r.row} after a failure (all-or-nothing)`, source: 'current_state' };
  }
  return null; // ownership transfers are never auto-proposed for revert
}

function summaryLine(r) {
  const what = `#${r.row} ${opWord(r).toLowerCase()} — ${r.resource_label} / ${r.recipient_label}`;
  switch (r.state) {
    case 'applied': return r.reason_text
      ? `${what}: done, confirmed on the storage backend (${r.reason_text}).`
      : `${what}: done, confirmed on the storage backend.`;
    case 'skipped_noop': return `${what}: skipped — ${r.noop_reason}.`;
    case 'unsupported': return `${what}: not available — ${r.backend_note}.`;
    case 'declined': return `${what}: not applied — you didn't confirm it.`;
    case 'not_attempted': return `${what}: not attempted — an earlier change failed (all-or-nothing).`;
    case 'failed': return `${what}: failed — ${r.reason_text}.`;
    case 'verify_mismatch': return r.not_visible
      ? `${what}: Not confirmed: I can't see ${r.resource_label}'s sharing, so I couldn't check the change.`
      : `${what}: not confirmed — ${r.reason_text}. Treated as not applied.`;
    case 'awaiting_recipient': return `${what}: requested — ${r.reason_text}.`;
    default: return `${what}: ${r.state}`;
  }
}

// ---------------------------------------------------------------- record

function record(input) {
  const run = input && input.run;
  const e = [];
  if (!run || typeof run !== 'object') throw new InputError(['run is required']);
  for (const k of ['calling_task', 'purpose', 'confirmer_role', 'backend', 'run_result']) if (!run[k]) e.push(`run.${k} is required`);
  if (!Array.isArray(run.rows)) e.push('run.rows is required (the output rows of `verify`)');
  if (e.length) throw new InputError(e);
  const ts = run.ts || new Date().toISOString();
  const run_id = run.run_id || `${ts.replace(/[-:.TZ]/g, '').slice(0, 14)}-${Math.random().toString(16).slice(2, 8)}`;
  const line = {
    run_id,
    ts,
    calling_task: run.calling_task,
    purpose: run.purpose,
    confirmer_role: run.confirmer_role,
    backend: run.backend,
    table: run.rows.map((r) => ({
      row: r.row, op: r.op, resource: r.resource, recipient: r.recipient, role: r.role,
      inherit: r.inherit, source: r.source, before: r.before, outside_org: r.outside_org, high_impact: r.high_impact,
      ...(r.opt_in ? { opt_in: true } : {}),
    })),
    confirmation_text: run.confirmation_text || null,
    per_row_confirmations: run.per_row_confirmations || {},
    results: run.rows.map((r) => ({ row: r.row, state: r.state, permission_id: r.permission_id || null, error: r.error ? (r.error.code || 'ERROR') : null, ...(r.via_inheritance ? { via_inheritance: true } : {}), ...(r.not_visible ? { not_visible: true } : {}) })),
    run_result: run.run_result,
    _v: 1,
  };
  return { ok: true, line: JSON.stringify(line) };
}

// ---------------------------------------------------------------- CLI

function main(argv) {
  const [cmd, ...rest] = argv;
  let inputPath = null;
  let dryRun = false;
  for (let i = 0; i < rest.length; i++) {
    if (rest[i] === '--input') inputPath = rest[++i];
    else if (rest[i] === '--dry-run') dryRun = true;
    else return fail([`unknown arg: ${rest[i]}`]);
  }
  const fns = { plan, verify, record };
  if (!fns[cmd]) return fail(['usage: permission-changes.js <plan|verify|record> [--input <file.json>] [--dry-run]']);
  let raw;
  try { raw = require('fs').readFileSync(inputPath || 0, 'utf8'); } catch (err) { return fail([`cannot read input: ${err.message}`]); }
  let input;
  try { input = JSON.parse(raw); } catch (err) { return fail([`input is not valid JSON: ${err.message}`]); }
  try {
    const out = fns[cmd](input);
    process.stdout.write(JSON.stringify(dryRun ? { ok: true, dry_run: true, command: cmd } : out, null, 2) + '\n');
    return 0;
  } catch (err) {
    if (err instanceof InputError) return fail(err.errors);
    throw err;
  }
}

function fail(errors) {
  process.stdout.write(JSON.stringify({ ok: false, errors }, null, 2) + '\n');
  return 2;
}

// inheritance and explicitGrant are shared with part B's member-space move (one reading of `inherited`).
module.exports = { plan, verify, record, InputError, SOURCES, OPS, inheritance, explicitGrant, visibilityOf };

if (require.main === module) process.exitCode = main(process.argv.slice(2));

// AIFS:FILE-END

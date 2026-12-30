'use strict';
// Phase U of retire-permission-helper-test-plan.md. Run: node --test lib/permission-changes/
const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { plan, verify, record, InputError } = require('./permission-changes.js');

const GROUP = 'all@example.org';
const ORG_GD = { backend: 'gdrive', all_members_group: GROUP, member_identities: ['owner@example.org', 'pat@example.org', 'sam@example.org'] };
const ORG_OD = { backend: 'onedrive', all_members_group: GROUP, member_identities: ['pat@example.org', 'pat.upn@tenant.onmicrosoft.com'] };

const perm = (subject, role, inherited_from = null) => ({ subject, role, permission_id: `p-${subject}-${role}`, inherited_from });
const base = (changes, current, org = ORG_GD, extra = {}) => ({
  calling_task: 'test-task', purpose: 'Test purpose', confirmer: 'owner', changes, current, org, ...extra,
});
const share = (o = {}) => ({ op: 'share', resource: 'id:F1', recipient: 'pat@example.org', role: 'reader', reason: 'asked', source: 'member_request', ...o });

// ---- plan

test('U1 share: recipient already has same or higher role directly -> skipped', () => {
  const out = plan(base([share({ role: 'reader' })], { 'id:F1': { permissions: [perm('pat@example.org', 'writer')] } }));
  assert.equal(out.rows[0].state, 'skipped_noop');
  assert.equal(out.rows[0].noop_reason, 'already has writer');
  assert.equal(out.nothing_to_change, true);
});

test('U2 share: role held via all-members group -> skipped (group target and member target)', () => {
  const cur = { '/shared/x/': { permissions: [perm(GROUP, 'writer', '/shared/')] } };
  const g = plan(base([share({ resource: '/shared/x/', recipient: GROUP, role: 'writer', source: 'collaborative_acls' })], cur));
  assert.equal(g.rows[0].state, 'skipped_noop');
  assert.match(g.rows[0].noop_reason, /inherited from \/shared\//);
  const m = plan(base([share({ resource: '/shared/x/', role: 'reader' })], cur));
  assert.equal(m.rows[0].state, 'skipped_noop');
  assert.match(m.rows[0].noop_reason, /via all@example.org/);
});

test('U3 share: lower role -> proposed with before/after', () => {
  const out = plan(base([share({ role: 'writer' })], { 'id:F1': { permissions: [perm('pat@example.org', 'reader')] } }));
  const r = out.rows[0];
  assert.equal(r.state, 'proposed');
  assert.equal(r.before, 'reader');
  assert.equal(r.after, 'writer');
  assert.equal(r.high_impact, false);
  assert.deepEqual(out.standard_rows, [1]);
  assert.match(out.table_markdown, /\| 1 \| Share \|/);
  assert.match(out.confirmation_prompt, /Reply \*\*confirm\*\*/);
});

test('U4 unshare with explicit grant -> proposed, high impact', () => {
  const out = plan(base([{ op: 'unshare', resource: 'id:F1', recipient: 'pat@example.org', reason: 'asked', source: 'member_request' }],
    { 'id:F1': { permissions: [perm('pat@example.org', 'writer')] } }));
  assert.equal(out.rows[0].state, 'proposed');
  assert.equal(out.rows[0].high_impact, true);
  assert.deepEqual(out.high_impact_rows, [1]);
  assert.match(out.table_markdown, /Needs individual confirmation/);
});

test('U5 unshare where access is inherited only -> skipped with explanation', () => {
  const out = plan(base([{ op: 'unshare', resource: 'id:F1', recipient: 'pat@example.org', reason: 'asked', source: 'member_request' }],
    { 'id:F1': { permissions: [perm('pat@example.org', 'reader', '/parent/')] } }));
  assert.equal(out.rows[0].state, 'skipped_noop');
  assert.equal(out.rows[0].noop_reason, "access is inherited from /parent/ and can't be removed here");
});

test('U6 recipient outside the org is flagged, not blocked', () => {
  const out = plan(base([share({ recipient: 'friend@other.com' })], { 'id:F1': { permissions: [] } }));
  assert.equal(out.rows[0].outside_org, true);
  assert.equal(out.rows[0].state, 'proposed');
  assert.match(out.table_markdown, /outside your org/);
  assert.match(out.consequence_lines[0], /outside your org/);
});

test('U7 recipient matched by sharing_identity (onedrive UPN) is not outside-org', () => {
  const out = plan(base([share({ recipient: 'Pat.UPN@tenant.onmicrosoft.com' })], { 'id:F1': { permissions: [] } }, ORG_OD));
  assert.equal(out.rows[0].outside_org, false);
});

test('U8 inherit:false on gdrive is high impact', () => {
  const out = plan(base([share({ inherit: false })], { 'id:F1': { permissions: [perm(GROUP, 'reader', '/shared/')] } }));
  assert.equal(out.rows[0].high_impact, true);
  assert.match(out.rows[0].backend_note, /organizer/);
  assert.match(out.consequence_lines[0], /lose access/);
});

test('U9 inherit:false on onedrive is additive with a note', () => {
  const out = plan(base([share({ inherit: false })], { 'id:F1': { permissions: [] } }, ORG_OD));
  assert.equal(out.rows[0].high_impact, false);
  assert.match(out.rows[0].backend_note, /additive; parent access unchanged/);
});

test('U10 transfer on onedrive or Shared Drive is unsupported and not offered', () => {
  const t = { op: 'transfer_ownership', resource: 'id:F1', recipient: 'pat@example.org', reason: 'asked', source: 'member_request' };
  const od = plan(base([t], { 'id:F1': { permissions: [] } }, ORG_OD));
  assert.equal(od.rows[0].state, 'unsupported');
  const sd = plan(base([t], { 'id:F1': { permissions: [], location: 'shared_drive' } }));
  assert.equal(sd.rows[0].state, 'unsupported');
  assert.deepEqual(sd.high_impact_rows, []);
  const md = plan(base([t], { 'id:F1': { permissions: [perm('owner@example.org', 'owner')], location: 'my_drive' } }));
  assert.equal(md.rows[0].state, 'proposed');
  assert.equal(md.rows[0].before, 'owner: owner@example.org');
});

test('U11 every row a no-op -> nothing to change', () => {
  const out = plan(base([share()], { 'id:F1': { permissions: [perm('pat@example.org', 'reader')] } }));
  assert.equal(out.nothing_to_change, true);
  assert.equal(out.confirmation_prompt, null);
  assert.match(out.table_markdown, /Nothing to change/);
});

test('U12 invalid inputs are rejected with no partial output', () => {
  const cur = { 'id:F1': { permissions: [] } };
  for (const bad of [share({ source: undefined }), share({ role: 'owner' }), share({ resource: 'id:F1/doc.md' }), share({ recipient: 'nobody' }), share({ reason: '' }), share({ reason: 42 })]) {
    assert.throws(() => plan(base([bad], cur)), InputError);
  }
  assert.throws(() => plan(base([share()], {})), /current state missing/);
  assert.throws(() => plan(base([share()], cur, ORG_GD, { confirmer: 'agent' })), InputError);
});

test('U15 reason defaults to the run purpose; collection_admin confirmer accepted', () => {
  const c = share(); delete c.reason;
  const out = plan(base([c], { 'id:F1': { permissions: [] } }, ORG_GD, { confirmer: 'collection_admin' }));
  assert.equal(out.rows[0].reason, 'Test purpose');
  assert.equal(out.confirmer, 'collection_admin');
});

test('U13 a source describing read content cannot be expressed', () => {
  for (const s of ['document', 'read_content', 'tool_output', 'message']) {
    assert.throws(() => plan(base([share({ source: s })], { 'id:F1': { permissions: [] } })), /content the agent read/);
  }
});

// ---- verify

const plannedShare = () => plan(base([share({ role: 'writer' })], { 'id:F1': { permissions: [] } }));
const all = { standard: 'all' };

test('V1 applied when the grant shows up', () => {
  const out = verify({ plan: plannedShare(), confirmation: all, apply_results: { 1: { ok: true, result: { shared: true, permission_id: 'X' } } },
    post: { 'id:F1': { permissions: [perm('pat@example.org', 'writer')] } } });
  assert.equal(out.rows[0].state, 'applied');
  assert.equal(out.rows[0].permission_id, 'X');
  assert.equal(out.run_result, 'complete');
});

test('V2 verify_mismatch when the grant does not show up', () => {
  // core 4.3.0: the post listing must be visible for this to be a re-checkable mismatch; an older
  // adapter's empty list is "can't see" (P-U5), which is not re-checked.
  const out = verify({ plan: plannedShare(), confirmation: all, apply_results: { 1: { ok: true, result: { shared: true } } }, post: { 'id:F1': { permissions: [perm('owner@example.org', 'owner')] } } });
  assert.equal(out.rows[0].state, 'verify_mismatch');
  assert.equal(out.rows[0].not_visible, undefined);
  assert.equal(out.needs_recheck, true);
  assert.equal(out.run_result, 'none');
  const old = verify({ plan: plannedShare(), confirmation: all, apply_results: { 1: { ok: true, result: { shared: true } } }, post: { 'id:F1': { permissions: [] } } });
  assert.equal(old.rows[0].state, 'verify_mismatch');
  assert.equal(old.rows[0].not_visible, true);
  assert.equal(old.needs_recheck, false);
});

test('V3 failed with plain-words reason', () => {
  const out = verify({ plan: plannedShare(), confirmation: all, apply_results: { 1: { ok: false, error: { code: 'INVALID_RECIPIENT', message: 'x' } } }, post: { 'id:F1': { permissions: [] } } });
  assert.equal(out.rows[0].state, 'failed');
  assert.match(out.rows[0].reason_text, /isn't a valid account/);
});

test('V4 inherit:false half-state reported as more restricted than intended', () => {
  const p = plan(base([share({ inherit: false })], { 'id:F1': { permissions: [perm(GROUP, 'reader', '/shared/')] } }));
  const out = verify({ plan: p, confirmation: { standard: 'none', high_impact_confirmed: [1] },
    apply_results: { 1: { ok: false, error: { code: 'RATE_LIMITED' } } }, post: { 'id:F1': { listing_version: 2, visible: true, permissions: [] } } });
  assert.equal(out.rows[0].state, 'failed');
  assert.match(out.rows[0].reason_text, /more restricted than intended/);
  const denied = verify({ plan: p, confirmation: { standard: 'none', high_impact_confirmed: [1] },
    apply_results: { 1: { ok: false, error: { code: 'ACCESS_DENIED' } } }, post: { 'id:F1': { permissions: [perm(GROUP, 'reader', '/shared/')] } } });
  assert.match(denied.rows[0].reason_text, /organizer/);
});

test('V5 transfer: owner unchanged -> awaiting_recipient; changed -> applied', () => {
  const t = { op: 'transfer_ownership', resource: 'id:F1', recipient: 'pat@example.org', reason: 'asked', source: 'member_request' };
  const p = plan(base([t], { 'id:F1': { permissions: [perm('owner@example.org', 'owner')], location: 'my_drive' } }));
  const c = { standard: 'none', high_impact_confirmed: [1] };
  const ok = { 1: { ok: true, result: { transferred: true } } };
  const waiting = verify({ plan: p, confirmation: c, apply_results: ok, post: { 'id:F1': { permissions: [perm('owner@example.org', 'owner')] } } });
  assert.equal(waiting.rows[0].state, 'awaiting_recipient');
  const done = verify({ plan: p, confirmation: c, apply_results: ok, post: { 'id:F1': { owner: 'pat@example.org', permissions: [] } } });
  assert.equal(done.rows[0].state, 'applied');
});

test('V6 all_or_nothing: stop at failure, later rows not attempted, revert offered (never applied)', () => {
  const changes = [share({ resource: 'id:A' }), share({ resource: 'id:B' }), share({ resource: 'id:C' })];
  const empty = { permissions: [] };
  const p = plan(base(changes, { 'id:A': empty, 'id:B': empty, 'id:C': empty }, ORG_GD, { mode: 'all_or_nothing', confirmer: 'admin' }));
  const out = verify({ plan: p, confirmation: all,
    apply_results: { 1: { ok: true, result: { shared: true } }, 2: { ok: false, error: { code: 'ACCESS_DENIED' } } },
    post: { 'id:A': { permissions: [perm('pat@example.org', 'reader')] }, 'id:B': empty, 'id:C': empty } });
  assert.deepEqual(out.rows.map((r) => r.state), ['applied', 'failed', 'not_attempted']);
  assert.equal(out.run_result, 'partial');
  assert.equal(out.revert_offer.length, 1);
  assert.equal(out.revert_offer[0].op, 'unshare');
  assert.equal(out.revert_offer[0].source, 'current_state');
});

test('V7 run_result and confirmation handling', () => {
  const changes = [share({ resource: 'id:A' }), share({ resource: 'id:B' })];
  const empty = { permissions: [] };
  const p = plan(base(changes, { 'id:A': empty, 'id:B': empty }));
  const posted = { 'id:A': { permissions: [perm('pat@example.org', 'reader')] }, 'id:B': empty };
  const skip2 = verify({ plan: p, confirmation: { standard: 'all', declined_rows: [2] }, apply_results: { 1: { ok: true, result: {} } }, post: posted });
  assert.deepEqual(skip2.rows.map((r) => r.state), ['applied', 'declined']);
  assert.equal(skip2.run_result, 'partial');
  const cancelled = verify({ plan: p, confirmation: { standard: 'none' }, apply_results: {}, post: {} });
  assert.deepEqual(cancelled.rows.map((r) => r.state), ['declined', 'declined']);
  assert.equal(cancelled.run_result, 'none');
  // high-impact rows are declined unless individually confirmed, even when the table was confirmed
  const u = plan(base([{ op: 'unshare', resource: 'id:A', recipient: 'pat@example.org', reason: 'r', source: 'current_state' }],
    { 'id:A': { permissions: [perm('pat@example.org', 'reader')] } }));
  const notIndividually = verify({ plan: u, confirmation: { standard: 'all' }, apply_results: { 1: { ok: true, result: {} } }, post: { 'id:A': empty } });
  assert.equal(notIndividually.rows[0].state, 'declined');
});

test('V9 all_or_nothing: declining any row declines the whole set, even if others were confirmed', () => {
  const un = (res) => ({ op: 'unshare', resource: res, recipient: 'pat@example.org', reason: 'r', source: 'current_state' });
  const held = { permissions: [perm('pat@example.org', 'writer')] };
  const p = plan(base([un('id:A'), un('id:B')], { 'id:A': held, 'id:B': held }, ORG_GD, { mode: 'all_or_nothing', confirmer: 'admin' }));
  const out = verify({ plan: p, confirmation: { standard: 'none', high_impact_confirmed: [1] }, apply_results: {}, post: {} });
  assert.deepEqual(out.rows.map((r) => r.state), ['declined', 'declined']);
  assert.equal(out.all_or_nothing_declined, true);
  assert.equal(out.run_result, 'none');
  const indep = plan(base([un('id:A'), un('id:B')], { 'id:A': held, 'id:B': held }));
  // core 4.3.0: the post listing still shows the owner (an empty old-adapter list would be "can't see").
  const out2 = verify({ plan: indep, confirmation: { standard: 'none', high_impact_confirmed: [1] }, apply_results: { 1: { ok: true, result: {} } }, post: { 'id:A': { permissions: [perm('owner@example.org', 'owner')] }, 'id:B': held } });
  assert.deepEqual(out2.rows.map((r) => r.state), ['applied', 'declined']);
});

// ---- record

// getpermsinheritedmask (3.32.0 live test): from gdrive adapter 2.11.2 a principal with BOTH an
// inherited and a direct grant on the same item is reported as two entries. The procedure must
// verify the direct grant and be able to plan its removal.
test('V10 direct grant layered on inherited access: verify applied; unshare plannable', () => {
  const cur = { '/shared/x/': { permissions: [perm(GROUP, 'reader', '/shared/')] } };
  const p = plan(base([share({ resource: '/shared/x/', recipient: GROUP, role: 'writer', source: 'collaborative_acls' })], cur, ORG_GD, { confirmer: 'admin' }));
  assert.equal(p.rows[0].state, 'proposed');
  const post = { '/shared/x/': { permissions: [perm(GROUP, 'reader', '/shared/'), perm(GROUP, 'writer')] } };
  const out = verify({ plan: p, confirmation: { standard: 'all' }, apply_results: { 1: { ok: true, result: { shared: true } } }, post });
  assert.equal(out.rows[0].state, 'applied');
  const un = plan(base([{ op: 'unshare', resource: '/shared/x/', recipient: GROUP, reason: 'asked', source: 'member_request' }], post, ORG_GD, { confirmer: 'admin' }));
  assert.equal(un.rows[0].state, 'proposed');
  const after = { '/shared/x/': { permissions: [perm(GROUP, 'reader', '/shared/')] } };
  const done = verify({ plan: un, confirmation: { standard: 'none', high_impact_confirmed: [1] }, apply_results: { 1: { ok: true, result: { unshared: true } } }, post: after });
  assert.equal(done.rows[0].state, 'applied');
});

test('V13 child row satisfied by inheritance from an earlier row in the same table (finding 93)', () => {
  const cur = {
    '/shared/c/': { permissions: [perm(GROUP, 'reader', '/shared/')] },
    '/shared/c/idx/': { permissions: [perm(GROUP, 'reader', '/shared/')] },
  };
  const p = plan(base([
    share({ resource: '/shared/c/', recipient: GROUP, role: 'writer', source: 'collaborative_acls' }),
    share({ resource: '/shared/c/idx/', recipient: GROUP, role: 'writer', source: 'collaborative_acls' }),
  ], cur, ORG_GD, { confirmer: 'admin' }));
  assert.deepEqual(p.rows.map((r) => r.state), ['proposed', 'proposed']);
  const ok = { 1: { ok: true, result: { shared: true } }, 2: { ok: true, result: { shared: true } } };
  // Drive folded row 2's grant into the one row 1 put on the parent: only inherited writer shows.
  const post = {
    '/shared/c/': { permissions: [perm(GROUP, 'reader', '/shared/'), perm(GROUP, 'writer')] },
    '/shared/c/idx/': { permissions: [perm(GROUP, 'writer', 'id:ROOT/c')] },
  };
  const out = verify({ plan: p, confirmation: { standard: 'all' }, apply_results: ok, post });
  assert.deepEqual(out.rows.map((r) => r.state), ['applied', 'applied']);
  assert.equal(out.run_result, 'complete');
  assert.equal(out.needs_recheck, false);
  assert.match(out.summary_lines[1], /inherited from id:ROOT\/c/);
  // An inherited role BELOW the requested one is still a mismatch.
  const low = { ...post, '/shared/c/idx/': { permissions: [perm(GROUP, 'reader', '/shared/')] } };
  const out2 = verify({ plan: p, confirmation: { standard: 'all' }, apply_results: ok, post: low });
  assert.equal(out2.rows[1].state, 'verify_mismatch');
  // The record says the row is satisfied through inheritance.
  const rec = JSON.parse(record({ run: { calling_task: 't', purpose: 'p', confirmer_role: 'admin', backend: 'gdrive', run_result: out.run_result, rows: out.rows } }).line);
  assert.equal(rec.results[1].via_inheritance, true);
  assert.equal(rec.results[0].via_inheritance, undefined);
  // A lone row (no earlier row granting the parent) is not explained by inheritance: still a mismatch.
  const lone = plan(base([share({ resource: '/shared/c/idx/', recipient: GROUP, role: 'writer', source: 'collaborative_acls' })],
    { '/shared/c/idx/': cur['/shared/c/idx/'] }, ORG_GD, { confirmer: 'admin' }));
  const out4 = verify({ plan: lone, confirmation: { standard: 'all' }, apply_results: { 1: ok[1] }, post: { '/shared/c/idx/': post['/shared/c/idx/'] } });
  assert.equal(out4.rows[0].state, 'verify_mismatch');
  // A run that also removes the recipient's access elsewhere never counts inherited access (it may be about to go).
  const cur5 = { '/shared/c/': { permissions: [perm(GROUP, 'writer')] }, '/shared/c/idx/': { permissions: [perm(GROUP, 'writer', '/shared/c/')] } };
  const p5 = plan(base([
    share({ resource: '/shared/c/', recipient: GROUP, role: 'writer', source: 'collaborative_acls' }),
    { op: 'unshare', resource: '/shared/c/', recipient: GROUP, reason: 'asked', source: 'member_request' },
    share({ resource: '/shared/c/idx/', recipient: GROUP, role: 'writer', source: 'collaborative_acls' }),
  ], { '/shared/c/': { permissions: [perm(GROUP, 'reader', '/shared/')] }, '/shared/c/idx/': { permissions: [perm(GROUP, 'reader', '/shared/')] } }, ORG_GD, { confirmer: 'admin' }));
  const out5 = verify({ plan: p5, confirmation: { standard: 'all', high_impact_confirmed: [2] },
    apply_results: { 1: ok[1], 2: { ok: true, result: { unshared: true } }, 3: ok[1] }, post: cur5 });
  assert.equal(out5.rows[2].state, 'verify_mismatch');
  // inherit:false never counts inherited access as success.
  const pf = plan(base([share({ inherit: false })], { 'id:F1': { permissions: [] } }));
  const out3 = verify({ plan: pf, confirmation: { standard: 'none', high_impact_confirmed: [1] }, apply_results: { 1: { ok: true, result: { shared: true } } },
    post: { 'id:F1': { permissions: [perm('pat@example.org', 'reader', 'id:P')] } } });
  assert.equal(out3.rows[0].state, 'verify_mismatch');
});

test('V8 record line matches schema', () => {
  const p = plannedShare();
  const v = verify({ plan: p, confirmation: all, apply_results: { 1: { ok: true, result: { permission_id: 'X' } } }, post: { 'id:F1': { permissions: [perm('pat@example.org', 'writer')] } } });
  const { line } = record({ run: { calling_task: 'test-task', purpose: 'Test purpose', confirmer_role: 'owner', backend: 'gdrive', rows: v.rows, run_result: v.run_result, confirmation_text: 'confirm', ts: '2026-10-01T12:00:00.000Z', run_id: 'r1' } });
  assert.equal(line.includes('\n'), false);
  const o = JSON.parse(line);
  assert.equal(o._v, 1);
  assert.equal(o.run_id, 'r1');
  assert.equal(o.confirmation_text, 'confirm');
  assert.deepEqual(o.results, [{ row: 1, state: 'applied', permission_id: 'X', error: null }]);
  assert.equal(o.table[0].source, 'member_request');
  assert.throws(() => record({ run: { rows: [] } }), InputError);
});

// ---- 4.0.1 (findings 63, 65, 72, 75)

test('U16 drive-qualified id anchor is accepted as a resource (OneDrive cross-drive)', () => {
  const out = plan(base([share({ resource: 'id:b!drive123:ITEM9' })], { 'id:b!drive123:ITEM9': { permissions: [] } }, ORG_OD));
  assert.equal(out.rows[0].state, 'proposed');
  assert.throws(() => plan(base([share({ resource: 'id:b!drive123:ITEM9/api' })], { 'id:b!drive123:ITEM9/api': { permissions: [] } }, ORG_OD)), /composite/);
});

test('U17 task_spec reader row where the group already holds writer -> skipped with a visible excess note', () => {
  const cur = { '/projects': { permissions: [perm(GROUP, 'writer', '/')] } };
  const out = plan(base([share({ resource: '/projects', recipient: GROUP, role: 'reader', source: 'task_spec' })], cur, ORG_OD, { confirmer: 'admin' }));
  assert.equal(out.rows[0].state, 'skipped_noop');
  assert.equal(out.rows[0].excess_access, true);
  assert.match(out.rows[0].noop_reason, /^already has writer .*more than this needs \(reader\)$/);
  assert.match(out.table_markdown, /Not changing[\s\S]*more than this needs/);
  // same role held -> plain no-op, no note; member_request rows never get the note
  const same = plan(base([share({ resource: '/projects', recipient: GROUP, role: 'writer', source: 'task_spec' })], cur, ORG_OD));
  assert.equal(same.rows[0].excess_access, false);
  const req = plan(base([share({ role: 'reader' })], { 'id:F1': { permissions: [perm('pat@example.org', 'writer')] } }));
  assert.equal(req.rows[0].excess_access, false);
});

test('U18 onedrive outside-org share carries the tenant sharing note', () => {
  const out = plan(base([share({ recipient: 'friend@gmail.com' })], { 'id:F1': { permissions: [] } }, ORG_OD));
  assert.equal(out.rows[0].outside_org, true);
  assert.match(out.rows[0].backend_note, /tenant's sharing settings/);
  const gd = plan(base([share({ recipient: 'friend@gmail.com' })], { 'id:F1': { permissions: [] } }));
  assert.equal(gd.rows[0].backend_note, null);
});

test('V11 external-share policy refusal and onedrive non-tenant INVALID_SUBJECT get distinct plain wording', () => {
  const p = plan(base([share({ recipient: 'friend@gmail.com' })], { 'id:F1': { permissions: [] } }, ORG_OD));
  const pol = verify({ plan: p, confirmation: all, apply_results: { 1: { ok: false, error: { code: 'EXTERNAL_SHARE_BLOCKED', message: "Your organization's sharing settings don't allow sharing with people outside the organization", reason: 'External sharing is disabled for this site' } } }, post: { 'id:F1': { permissions: [] } } });
  assert.equal(pol.rows[0].state, 'failed');
  assert.match(pol.rows[0].reason_text, /Microsoft 365 sharing settings don't allow sharing with people outside the org \(the backend said: External sharing is disabled/);
  const inv = verify({ plan: p, confirmation: all, apply_results: { 1: { ok: false, error: { code: 'INVALID_SUBJECT', message: 'x' } } }, post: { 'id:F1': { permissions: [] } } });
  assert.match(inv.rows[0].reason_text, /isn't a valid account or group in your Microsoft 365 tenant — they must be added to the tenant first \(a guest account counts\)/);
  const gp = plan(base([share({ recipient: 'friend@gmail.com' })], { 'id:F1': { permissions: [] } }));
  const gpol = verify({ plan: gp, confirmation: all, apply_results: { 1: { ok: false, error: { code: 'POLICY_DENIED', message: 'Sharing outside of your domain is not allowed by your administrator' } } }, post: { 'id:F1': { permissions: [] } } });
  assert.equal(gpol.rows[0].reason_text, "your Google Workspace sharing settings don't allow sharing with people outside the org (the backend said: Sharing outside of your domain is not allowed by your administrator)");
});

test('V12 generic backend refusal is worded as likely, not as fact (finding 84)', () => {
  const p = plan(base([share({ recipient: 'friend@gmail.com' })], { 'id:F1': { permissions: [] } }, ORG_OD));
  const canned = "Your organization's sharing settings don't allow sharing with people outside the organization";
  // Graph's generic 400 sharingFailed: the adapter infers EXTERNAL_SHARE_BLOCKED, Graph's text names no policy.
  const gen = verify({ plan: p, confirmation: all, apply_results: { 1: { ok: false, error: { code: 'EXTERNAL_SHARE_BLOCKED', message: canned, reason: 'There was a problem sharing, please try again later.', graph_status: 400, graph_code: 'sharingFailed' } } }, post: { 'id:F1': { permissions: [] } } });
  assert.equal(gen.rows[0].state, 'failed');
  assert.equal(gen.rows[0].reason_text, "Microsoft refused to share outside the org — usually the tenant's external-sharing setting (SharePoint admin center → Policies → Sharing) (the backend said: sharingFailed: There was a problem sharing, please try again later.)");
  assert.doesNotMatch(gen.rows[0].reason_text, /settings don't allow/);
  // No Graph text at all: the adapter's canned message is never treated as the backend's own words.
  const none = verify({ plan: p, confirmation: all, apply_results: { 1: { ok: false, error: { code: 'EXTERNAL_SHARE_BLOCKED', message: canned, reason: null, graph_status: 400, graph_code: null } } }, post: { 'id:F1': { permissions: [] } } });
  assert.equal(none.rows[0].reason_text, "Microsoft refused to share outside the org — usually the tenant's external-sharing setting (SharePoint admin center → Policies → Sharing)");
  // A policy-specific Graph reason keeps the direct wording.
  const spec = verify({ plan: p, confirmation: all, apply_results: { 1: { ok: false, error: { code: 'EXTERNAL_SHARE_BLOCKED', message: canned, reason: 'External sharing is disabled for this site', graph_status: 403, graph_code: 'notAllowed' } } }, post: { 'id:F1': { permissions: [] } } });
  assert.match(spec.rows[0].reason_text, /^your Microsoft 365 sharing settings don't allow sharing with people outside the org \(the backend said: External sharing is disabled for this site\)$/);
  // gdrive with no text.
  const gp = plan(base([share({ recipient: 'friend@gmail.com' })], { 'id:F1': { permissions: [] } }));
  const gnone = verify({ plan: gp, confirmation: all, apply_results: { 1: { ok: false, error: { code: 'POLICY_DENIED', message: '' } } }, post: { 'id:F1': { permissions: [] } } });
  assert.equal(gnone.rows[0].reason_text, "Google refused to share outside the org — usually the domain's external-sharing setting (Google Admin → Drive sharing)");
});

// ---- core 4.3.0: listing version 2, visibility and the `inherited` reading (part D 7.2, 10.3: P-U1 to P-U21)

const { inheritance, explicitGrant } = require('./permission-changes.js');
const v2 = (permissions, extra = {}) => ({ listing_version: 2, visible: true, permissions, ...extra });
const hidden = (extra = {}) => ({ listing_version: 2, visible: false, reason: 'not_editor', message: "I can't see who has access", permissions: [], partial_permissions: [perm('pat@example.org', 'writer')], ...extra });
const e2 = (subject, role, o = {}) => ({ subject, subject_type: 'user', role, permission_id: `p2-${subject}-${role}`, inherited: false, inherited_from: null, inherited_via: null, ...o });
const OWNER2 = e2('owner@example.org', 'owner');
const unshareC = (o = {}) => ({ op: 'unshare', resource: 'id:F1', recipient: 'pat@example.org', reason: 'asked', source: 'member_request', ...o });
const hi = (n = 1) => ({ standard: 'none', high_impact_confirmed: [n] });

test('P-U1 plan with visible:false current -> proposed, before unknown, Now says can\'t see', () => {
  const out = plan(base([share(), unshareC()], { 'id:F1': hidden() }));
  for (const r of out.rows) {
    assert.equal(r.state, 'proposed');
    assert.equal(r.before, 'unknown');
    assert.equal(r.current_unknown, true);
  }
  assert.match(out.table_markdown, /\| can't see \|/);
  assert.match(out.consequence_lines[0], /I can't see who has access to id:F1 now, so this may already be in effect\./);
  // partial_permissions is never read as the list: pat's partial writer entry doesn't make the share a no-op
  assert.equal(out.nothing_to_change, false);
});

test('P-U2 plan with an older adapter\'s empty listing -> the same as visible:false', () => {
  const out = plan(base([share(), unshareC()], { 'id:F1': { permissions: [] } }));
  assert.deepEqual(out.rows.map((r) => [r.state, r.before, r.current_unknown]), [['proposed', 'unknown', true], ['proposed', 'unknown', true]]);
});

test('P-U3 an older adapter\'s non-empty listing -> unchanged behaviour', () => {
  const out = plan(base([share({ role: 'reader' })], { 'id:F1': { permissions: [perm('pat@example.org', 'writer')] } }));
  assert.equal(out.rows[0].state, 'skipped_noop');
  assert.equal(out.rows[0].current_unknown, false);
  assert.equal(out.rows[0].noop_reason, 'already has writer');
});

test('P-U4 verify with visible:false post -> verify_mismatch, not_visible, no re-check; the record keeps it', () => {
  const out = verify({ plan: plannedShare(), confirmation: all, apply_results: { 1: { ok: true, result: {} } }, post: { 'id:F1': hidden() } });
  assert.equal(out.rows[0].state, 'verify_mismatch');
  assert.equal(out.rows[0].not_visible, true);
  assert.equal(out.needs_recheck, false);
  assert.match(out.summary_lines[0], /Not confirmed: I can't see id:F1's sharing, so I couldn't check the change\./);
  const rec = JSON.parse(record({ run: { calling_task: 't', purpose: 'p', confirmer_role: 'owner', backend: 'gdrive', run_result: out.run_result, rows: out.rows } }).line);
  assert.equal(rec.results[0].not_visible, true);
});

test('P-U4t a transient listing error after the retry -> verify_mismatch that IS re-checked', () => {
  const out = verify({ plan: plannedShare(), confirmation: all, apply_results: { 1: { ok: true, result: {} } }, post: { 'id:F1': { error: { code: 'BACKEND_ERROR', reason: 'rateLimitExceeded' } } } });
  assert.equal(out.rows[0].state, 'verify_mismatch');
  assert.equal(out.rows[0].not_visible, undefined);
  assert.equal(out.needs_recheck, true);
  assert.match(out.rows[0].reason_text, /I couldn't check id:F1's sharing just now \(rateLimitExceeded\); run again to re-check/);
});

test('P-U5 verify an unshare against an older adapter\'s empty post listing -> verify_mismatch, never applied', () => {
  const p = plan(base([unshareC()], { 'id:F1': { permissions: [perm('pat@example.org', 'writer')] } }));
  const out = verify({ plan: p, confirmation: hi(), apply_results: { 1: { ok: true, result: {} } }, post: { 'id:F1': { permissions: [] } } });
  assert.equal(out.rows[0].state, 'verify_mismatch');
  assert.equal(out.rows[0].not_visible, true);
});

test('P-U6 verify an unshare against visible:true with no entries -> applied', () => {
  const p = plan(base([unshareC()], { 'id:F1': { permissions: [perm('pat@example.org', 'writer')] } }));
  const out = verify({ plan: p, confirmation: hi(), apply_results: { 1: { ok: true, result: {} } }, post: { 'id:F1': v2([]) } });
  assert.equal(out.rows[0].state, 'applied');
});

test('P-U7 a bare-array listing is accepted', () => {
  const out = plan(base([share({ role: 'reader' })], { 'id:F1': [perm('pat@example.org', 'writer')] }));
  assert.equal(out.rows[0].state, 'skipped_noop');
  const v = verify({ plan: plannedShare(), confirmation: all, apply_results: { 1: { ok: true, result: {} } }, post: { 'id:F1': [perm('pat@example.org', 'writer')] } });
  assert.equal(v.rows[0].state, 'applied');
});

const uninstallInput = (current, org = ORG_GD, extra = {}) => ({
  calling_task: 'uninstall-collection', purpose: "Remove members' access to Capture's folder after uninstalling it", confirmer: 'admin', org,
  changes: [{ op: 'unshare', resource: '/capture', resource_label: 'Capture code folder', is_folder: true, recipient: GROUP, reason: 'Capture was uninstalled; members no longer need to read its files', source: 'task_spec' }],
  current, ...extra,
});

test('P-U8 uninstall\'s change list validates; group access inherited only -> skipped_noop as inherited', () => {
  const out = plan(uninstallInput({ '/capture': v2([OWNER2, e2(GROUP, 'reader', { subject_type: 'group', inherited: true, inherited_from: '/', inherited_via: 'shared_drive' })]) }));
  assert.equal(out.rows[0].state, 'skipped_noop');
  assert.equal(out.rows[0].noop_reason, "access is inherited from / and can't be removed here");
});

test('P-U9 OneDrive: access only through a site_group entry -> skipped_noop has no access to remove', () => {
  const cur = { '/capture': v2([e2('owner@example.org', 'writer', { inherited: null, backend_role: 'owner' }), e2('Org Members', 'writer', { subject_type: 'site_group', inherited: null })]) };
  const out = plan(uninstallInput(cur, ORG_OD));
  assert.equal(out.rows[0].state, 'skipped_noop');
  assert.equal(out.rows[0].noop_reason, 'has no access to remove');
});

test('P-U10 unshare: the group\'s only entry has inherited:null and no parent listing -> can\'t tell, not proposed', () => {
  const out = plan(uninstallInput({ '/capture': v2([OWNER2, e2(GROUP, 'reader', { subject_type: 'group', inherited: null })]) }));
  assert.equal(out.rows[0].state, 'skipped_noop');
  assert.equal(out.rows[0].noop_reason, "I can't tell whether this access is set on the item or inherited, so it can't be removed here");
});

test('P-U11 a direct and an inherited entry for one subject -> the direct one is the explicit grant', () => {
  const perms = [e2('pat@example.org', 'reader', { inherited: true, inherited_from: '/parent', inherited_via: 'folder' }), e2('pat@example.org', 'writer', { inherited: false })];
  assert.equal(explicitGrant(perms, 'pat@example.org', null).role, 'writer');
  const out = plan(base([unshareC()], { 'id:F1': v2([OWNER2, ...perms]) }));
  assert.equal(out.rows[0].state, 'proposed');
});

test('P-U12 OneDrive share verify: the recipient\'s entry has inherited:null at writer -> applied', () => {
  const p = plan(base([share({ role: 'writer' })], { 'id:F1': v2([e2('owner@example.org', 'writer', { inherited: null })]) }, ORG_OD));
  const out = verify({ plan: p, confirmation: all, apply_results: { 1: { ok: true, result: {} } }, post: { 'id:F1': v2([e2('owner@example.org', 'writer', { inherited: null }), e2('pat@example.org', 'writer', { inherited: null })]) } });
  assert.equal(out.rows[0].state, 'applied');
});

test('P-U13 My Drive (gdrive 2.13.0) share verify: inherited:null -> applied', () => {
  const p = plan(base([share({ role: 'reader' })], { 'id:F1': v2([e2('owner@example.org', 'owner', { inherited: null })]) }));
  const out = verify({ plan: p, confirmation: all, apply_results: { 1: { ok: true, result: {} } }, post: { 'id:F1': v2([e2('owner@example.org', 'owner', { inherited: null }), e2('pat@example.org', 'reader', { inherited: null })]) } });
  assert.equal(out.rows[0].state, 'applied');
});

test('P-U13b inherit:false grant failed, recipient\'s only entry has inherited:null -> not reported as having no access', () => {
  const p = plan(base([share({ inherit: false })], { 'id:F1': v2([OWNER2, e2(GROUP, 'reader', { subject_type: 'group', inherited: true, inherited_from: '/shared/' })]) }));
  const c = { standard: 'none', high_impact_confirmed: [1] };
  const out = verify({ plan: p, confirmation: c, apply_results: { 1: { ok: false, error: { code: 'RATE_LIMITED' } } },
    post: { 'id:F1': v2([OWNER2, e2('pat@example.org', 'reader', { inherited: null })]) } });
  assert.equal(out.rows[0].state, 'failed');
  assert.doesNotMatch(out.rows[0].reason_text, /more restricted than intended|currently has no access/);
  // With no entry for the recipient at all, the half-state is still reported.
  const none = verify({ plan: p, confirmation: c, apply_results: { 1: { ok: false, error: { code: 'RATE_LIMITED' } } },
    post: { 'id:F1': v2([OWNER2]) } });
  assert.match(none.rows[0].reason_text, /more restricted than intended/);
  // An unseen post listing (visible:false, or a transient error) is never read as no grants.
  for (const post of [{ 'id:F1': hidden() }, { 'id:F1': { error: { code: 'BACKEND_ERROR' } } }]) {
    const unseen = verify({ plan: p, confirmation: c, apply_results: { 1: { ok: false, error: { code: 'RATE_LIMITED' } } }, post });
    assert.doesNotMatch(unseen.rows[0].reason_text || '', /more restricted than intended|currently has no access/);
  }
});

const odGroup =(o = {}) => e2(GROUP, 'reader', { subject_type: 'group', inherited: null, ...o });
const odOwner = e2('owner@example.org', 'writer', { inherited: null, backend_role: 'owner' });

test('P-U14 OneDrive unshare of a direct group grant (inherited:null, parent without the group) -> proposed, then applied', () => {
  const p = plan(uninstallInput({ '/capture': v2([odOwner, odGroup()]) }, ORG_OD, { current_parent: { '/capture': v2([odOwner]) } }));
  assert.equal(p.rows[0].state, 'proposed');
  const out = verify({ plan: p, confirmation: hi(), apply_results: { 1: { ok: true, result: {} } }, post: { '/capture': v2([odOwner]) } });
  assert.equal(out.rows[0].state, 'applied');
});

test('P-U15 the same with the group on the parent at an equal role -> inherited, no-op', () => {
  const p = plan(uninstallInput({ '/capture': v2([odOwner, odGroup()]) }, ORG_OD, { current_parent: { '/capture': v2([odOwner, odGroup()]) } }));
  assert.equal(p.rows[0].state, 'skipped_noop');
  assert.match(p.rows[0].noop_reason, /inherited from parent/);
});

test('P-U16 inherited:null with the parent not readable -> unknown: no-op for unshare; a remaining unknown entry fails verify', () => {
  const p = plan(uninstallInput({ '/capture': v2([odOwner, odGroup()]) }, ORG_OD));
  assert.equal(p.rows[0].state, 'skipped_noop');
  assert.match(p.rows[0].noop_reason, /can't tell/);
  const p2 = plan(uninstallInput({ '/capture': v2([odOwner, odGroup({ inherited: false })]) }, ORG_OD));
  assert.equal(p2.rows[0].state, 'proposed');
  const out = verify({ plan: p2, confirmation: hi(), apply_results: { 1: { ok: true, result: {} } }, post: { '/capture': v2([odOwner, odGroup()]) } });
  assert.equal(out.rows[0].state, 'verify_mismatch');
  assert.match(out.rows[0].reason_text, /can't confirm it's removed/);
  assert.equal(out.needs_recheck, true);
});

test('P-U17 a site_group entry with inherited:null is unknown whatever the parent says', () => {
  const sg = e2('Org Members', 'writer', { subject_type: 'site_group', inherited: null });
  assert.equal(inheritance(sg, v2([odOwner])), 'unknown');
  assert.equal(inheritance(sg, v2([odOwner, sg])), 'unknown');
  assert.equal(inheritance(sg, null), 'unknown');
});

test('P-U18 id: resource on My Drive: parent read through listing v2 parent; direct share removed', () => {
  const cur = { 'id:F1': v2([e2('owner@example.org', 'owner', { inherited: null }), e2('pat@example.org', 'writer', { inherited: null })], { parent: { id: 'P1', drive_id: null } }) };
  const p = plan(base([unshareC()], cur, ORG_GD, { current_parent: { 'id:F1': v2([e2('owner@example.org', 'owner', { inherited: null })]) } }));
  assert.equal(p.rows[0].state, 'proposed');
  assert.equal(p.rows[0].parent_fallback, undefined);
  const out = verify({ plan: p, confirmation: hi(), apply_results: { 1: { ok: true, result: {} } }, post: { 'id:F1': v2([e2('owner@example.org', 'owner', { inherited: null })], { parent: { id: 'P1', drive_id: null } }) } });
  assert.equal(out.rows[0].state, 'applied');
});

test('P-U19 id: resource on OneDrive with no parent in the listing -> fallback: unshare proposed; a refusal is failed with its reason', () => {
  const cur = { 'id:b!d1:F1': v2([odOwner, e2('pat@example.org', 'writer', { inherited: null })], { parent: null }) };
  const p = plan(base([unshareC({ resource: 'id:b!d1:F1' })], cur, ORG_OD));
  assert.equal(p.rows[0].state, 'proposed');
  assert.equal(p.rows[0].parent_fallback, true);
  const out = verify({ plan: p, confirmation: hi(), apply_results: { 1: { ok: false, error: { code: 'ACCESS_DENIED', message: 'inherited permission' } } }, post: cur });
  assert.equal(out.rows[0].state, 'failed');
  assert.match(out.rows[0].reason_text, /don't have the rights/);
});

test('P-U20 older adapter: the recipient\'s only post entry has inherited_from -> verify_mismatch (no earlier row covers it)', () => {
  const out = verify({ plan: plannedShare(), confirmation: all, apply_results: { 1: { ok: true, result: {} } }, post: { 'id:F1': { permissions: [perm('owner@example.org', 'owner'), perm('pat@example.org', 'writer', '/parent/')] } } });
  assert.equal(out.rows[0].state, 'verify_mismatch');
});

test('P-U21 inherited:null with a hidden, old-empty or bare [] parent listing -> unknown, never direct', () => {
  const g = odGroup();
  assert.equal(inheritance(g, hidden()), 'unknown');
  assert.equal(inheritance(g, { permissions: [] }), 'unknown');
  assert.equal(inheritance(g, []), 'unknown');
  const p = plan(uninstallInput({ '/capture': v2([odOwner, g]) }, ORG_OD, { current_parent: { '/capture': hidden() } }));
  assert.equal(p.rows[0].state, 'skipped_noop');
  assert.match(p.rows[0].noop_reason, /can't tell/);
});

// ---- Opt-in rows (core 4.3.0, part B 3; Q10)

const optInPlan = (changes) => plan(base(changes, { 'id:F1': v2([perm('owner@example.org', 'owner')]), 'id:F2': v2([perm('owner@example.org', 'owner')]) }));

test('O-U1 an opt-in row is not confirmed by "confirm"; it is declined', () => {
  const p = optInPlan([share({ role: 'writer' }), share({ resource: 'id:F2', recipient: 'friend@other.com', opt_in: true })]);
  assert.equal(p.rows[1].opt_in, true);
  assert.equal(p.rows[1].high_impact, true);
  assert.deepEqual(p.standard_rows, [1]);
  assert.deepEqual(p.high_impact_rows, [2]);
  assert.deepEqual(p.opt_in_rows, [2]);
  assert.match(p.table_markdown, /\*\*Only if you keep the line\*\* \(not set up unless you say yes to it\)/);
  assert.match(p.table_markdown, /not re-created unless you keep this line/);
  assert.doesNotMatch(p.table_markdown, /Needs individual confirmation/);
  assert.equal(p.consequence_lines[1], 'friend@other.com (outside your org) will keep read access to id:F2 only if you say yes to #2.');
  const v = verify({ plan: p, confirmation: all, apply_results: { 1: { ok: true, result: {} } },
    post: { 'id:F1': v2([perm('pat@example.org', 'writer')]) } });
  assert.equal(v.rows[0].state, 'applied');
  assert.equal(v.rows[1].state, 'declined');
});

test('O-U2 an opt-in row is confirmed by "#n yes" (high_impact_confirmed)', () => {
  const p = optInPlan([share({ recipient: 'friend@other.com', opt_in: true })]);
  assert.match(p.confirmation_prompt, /one at a time/);
  const v = verify({ plan: p, confirmation: { standard: 'none', high_impact_confirmed: [1] }, apply_results: { 1: { ok: true, result: {} } },
    post: { 'id:F1': v2([perm('friend@other.com', 'reader')]) } });
  assert.equal(v.rows[0].state, 'applied');
  assert.equal(v.run_result, 'complete');
  const line = JSON.parse(record({ run: { calling_task: 't', purpose: 'p', confirmer_role: 'owner', backend: 'gdrive', rows: v.rows, run_result: v.run_result } }).line);
  assert.equal(line.table[0].opt_in, true);
});

test('O-U3 opt_in_if_outside_org sets opt_in only on outside-org rows', () => {
  const p = optInPlan([
    share({ opt_in_if_outside_org: true }),
    share({ resource: 'id:F2', recipient: 'friend@other.com', opt_in_if_outside_org: true }),
    share({ resource: 'id:F2', recipient: GROUP, opt_in_if_outside_org: true }),
  ]);
  assert.deepEqual(p.rows.map((r) => r.opt_in), [false, true, false]);
  assert.deepEqual(p.opt_in_rows, [2]);
  assert.deepEqual(p.standard_rows, [1, 3]);
  const line = JSON.parse(record({ run: { calling_task: 't', purpose: 'p', confirmer_role: 'owner', backend: 'gdrive', rows: p.rows, run_result: 'none' } }).line);
  assert.equal('opt_in' in line.table[0], false);
});

test('O-U4 a run with one declined opt-in row is partial and the row is declined', () => {
  const p = optInPlan([share({ role: 'writer' }), share({ resource: 'id:F2', recipient: 'friend@other.com', opt_in_if_outside_org: true })]);
  const v = verify({ plan: p, confirmation: { standard: 'all', declined_rows: [2] }, apply_results: { 1: { ok: true, result: {} } },
    post: { 'id:F1': v2([perm('pat@example.org', 'writer')]) } });
  assert.equal(v.rows[1].state, 'declined');
  assert.equal(v.run_result, 'partial');
});

test('O-U5 opt-in fields: share only, boolean only; an opt-in row on an unseen listing still says can\'t see', () => {
  const bad = (o) => assert.throws(() => plan(base([o], { 'id:F1': v2([]) })), InputError);
  bad({ op: 'unshare', resource: 'id:F1', recipient: 'pat@example.org', source: 'member_request', opt_in: true });
  bad({ op: 'unshare', resource: 'id:F1', recipient: 'pat@example.org', source: 'member_request', opt_in_if_outside_org: true });
  bad(share({ opt_in: 'yes' }));
  bad(share({ opt_in_if_outside_org: 1 }));
  const p = plan(base([share({ recipient: 'friend@other.com', opt_in: true })], { 'id:F1': hidden() }));
  assert.equal(p.rows[0].opt_in, true);
  assert.equal(p.rows[0].current_unknown, true);
  assert.deepEqual(p.opt_in_rows, [1]);
  assert.match(p.consequence_lines[0], /only if you say yes to #1\. I can't see who has access/);
});

// ---- Finding 161 (03g §2.9): a share is never skipped on access the same table removes

const unshare = (o = {}) => ({ op: 'unshare', resource: '/p/', recipient: 'pat@example.org', reason: 'asked', source: 'member_request', ...o });
const CUR161 = {
  '/p/': { permissions: [perm('pat@example.org', 'reader')] },
  '/p/c/': { permissions: [perm('pat@example.org', 'reader', '/p/')] },
};

test('U19 unshare on the parent + share on the child the person inherits -> share proposed after the unshare (both input orders)', () => {
  const a = plan(base([unshare(), share({ resource: '/p/c/' })], CUR161));
  assert.deepEqual(a.rows.map((r) => [r.row, r.op, r.state]), [[1, 'unshare', 'proposed'], [2, 'share', 'proposed']]);
  const s = a.rows[1];
  assert.equal(s.after, 'reader');
  assert.equal(s.noop, false);
  assert.equal(s.noop_reason, null);
  assert.deepEqual(s.relies_on_removed, [1]);
  assert.equal(s.before, 'reader');
  assert.equal(s.high_impact, false);
  assert.deepEqual(a.standard_rows, [2]);
  assert.match(a.table_markdown, /\| 2 \| Share \|[^\n]*row 1 removes the access they have now/);
  assert.doesNotMatch(a.table_markdown, /Not changing/);
  const b = plan(base([share({ resource: '/p/c/' }), unshare()], CUR161));
  assert.deepEqual(b.rows.map((r) => [r.row, r.op, r.state]), [[1, 'unshare', 'proposed'], [2, 'share', 'proposed']]);
  assert.deepEqual(b.rows[1].relies_on_removed, [1]);
  assert.equal(b.rows[1].after, 'reader');
  assert.deepEqual(b.high_impact_rows, [1]);
  assert.match(b.table_markdown, /row 1 removes/);
});

test('U20 the unshare is on a sibling path -> the share stays skipped_noop', () => {
  const cur = { ...CUR161, '/q/': { permissions: [perm('pat@example.org', 'reader')] } };
  const out = plan(base([unshare({ resource: '/q/' }), share({ resource: '/p/c/' })], cur));
  assert.equal(out.rows[1].state, 'skipped_noop');
  assert.equal(out.rows[1].relies_on_removed, undefined);
  // a sibling whose name only starts with the unshared folder's name is not under it
  const cur2 = { '/p': { permissions: [perm('pat@example.org', 'reader')] }, '/px/c/': { permissions: [perm('pat@example.org', 'reader', '/px/')] } };
  const out2 = plan(base([unshare({ resource: '/p' }), share({ resource: '/px/c/' })], cur2));
  assert.equal(out2.rows[1].state, 'skipped_noop');
});

test('U21 id: resources on both rows -> the share is proposed', () => {
  const cur = { 'id:P': { permissions: [perm('pat@example.org', 'reader')] }, 'id:C': { permissions: [perm('pat@example.org', 'reader', 'id:P')] } };
  const out = plan(base([unshare({ resource: 'id:P' }), share({ resource: 'id:C' })], cur));
  assert.equal(out.rows[1].state, 'proposed');
  assert.deepEqual(out.rows[1].relies_on_removed, [1]);
});

test('U22 access through the all-members group; the table unshares the group on the parent -> proposed; a no-op unshare of pat does not', () => {
  const cur = {
    '/p/': { permissions: [perm(GROUP, 'reader')] },
    '/p/c/': { permissions: [perm(GROUP, 'reader', '/p/')] },
  };
  const out = plan(base([unshare({ recipient: GROUP }), share({ resource: '/p/c/' })], cur));
  assert.match(out.rows[1].before_via, /^group:/);
  assert.equal(out.rows[1].state, 'proposed');
  assert.deepEqual(out.rows[1].relies_on_removed, [1]);
  // pat has nothing of her own on /p/c/: unsharing her there is a no-op and removes nothing
  const own = plan(base([unshare({ resource: '/p/c/' }), share({ resource: '/p/c/' })], cur));
  assert.equal(own.rows[0].state, 'skipped_noop');
  assert.equal(own.rows[1].state, 'skipped_noop');
});

test('U23 same item: unshare writer + share reader -> proposed reader; inherit:false "already in effect" + unshare -> proposed', () => {
  const cur = { '/p/c/': { permissions: [perm('pat@example.org', 'writer')] } };
  const out = plan(base([unshare({ resource: '/p/c/' }), share({ resource: '/p/c/', role: 'reader' })], cur));
  assert.equal(out.rows[1].state, 'proposed');
  assert.equal(out.rows[1].before, 'writer');
  assert.equal(out.rows[1].after, 'reader');
  const cur2 = { '/p/c/': { permissions: [perm('pat@example.org', 'reader')] } };
  const off = plan(base([share({ resource: '/p/c/', inherit: false }), unshare({ resource: '/p/c/' })], cur2));
  assert.deepEqual(off.rows.map((r) => [r.op, r.state]), [['unshare', 'proposed'], ['share', 'proposed']]);
  assert.equal(off.rows[1].high_impact, true);
  assert.deepEqual(off.rows[1].relies_on_removed, [1]);
});

test('U24 a removing row that is itself skipped_noop leaves the share skipped_noop', () => {
  const cur = { '/p/': { permissions: [perm('owner@example.org', 'owner')] }, '/p/c/': { permissions: [perm('pat@example.org', 'reader')] } };
  const out = plan(base([unshare(), share({ resource: '/p/c/' })], cur));
  assert.equal(out.rows[0].noop_reason, 'has no access to remove');
  assert.equal(out.rows[1].state, 'skipped_noop');
});

test('U25 paths differing only in case -> proposed', () => {
  const cur = { '/P/': { permissions: [perm('pat@example.org', 'reader')] }, '/p/c/': { permissions: [perm('pat@example.org', 'reader', '/P/')] } };
  const out = plan(base([unshare({ resource: '/P/' }), share({ resource: '/p/c/' })], cur));
  assert.equal(out.rows[1].state, 'proposed');
});

test('U26 OneDrive outside-org guest in U19\'s shape -> the share row carries the invitation note', () => {
  const guest = 'guest@other.com';
  const cur = { '/p/': { permissions: [perm(guest, 'reader')] }, '/p/c/': { permissions: [perm(guest, 'reader', '/p/')] } };
  const out = plan(base([unshare({ recipient: guest }), share({ resource: '/p/c/', recipient: guest })], cur, ORG_OD));
  assert.equal(out.rows[1].state, 'proposed');
  assert.match(out.rows[1].backend_note, /Microsoft emails them an invitation/);
  assert.match(out.table_markdown, /invitation[^\n]*row 1 removes/);
});

test('V14 U19 end to end: no entry on /p/, a direct reader on /p/c/ -> both applied, complete', () => {
  const p = plan(base([share({ resource: '/p/c/' }), unshare()], CUR161));
  const out = verify({ plan: p, confirmation: { standard: 'all', high_impact_confirmed: [1] },
    apply_results: { 1: { ok: true, result: { unshared: true } }, 2: { ok: true, result: { shared: true } } },
    post: { '/p/': { permissions: [perm('owner@example.org', 'owner')] }, '/p/c/': { permissions: [perm('owner@example.org', 'owner', '/p/'), perm('pat@example.org', 'reader')] } } });
  assert.deepEqual(out.rows.map((r) => r.state), ['applied', 'applied']);
  assert.equal(out.run_result, 'complete');
});

test('V15 U19, pat has no access on /p/c/ afterwards (or only the folded inherited grant) -> verify_mismatch, partial', () => {
  const p = plan(base([unshare(), share({ resource: '/p/c/' })], CUR161));
  const conf = { standard: 'all', high_impact_confirmed: [1] };
  const ok = { 1: { ok: true, result: { unshared: true } }, 2: { ok: true, result: { shared: true } } };
  const gone = verify({ plan: p, confirmation: conf, apply_results: ok,
    post: { '/p/': { permissions: [perm('owner@example.org', 'owner')] }, '/p/c/': { permissions: [perm('owner@example.org', 'owner', '/p/')] } } });
  assert.equal(gone.rows[1].state, 'verify_mismatch');
  assert.equal(gone.run_result, 'partial');
  const folded = verify({ plan: p, confirmation: conf, apply_results: ok,
    post: { '/p/': { permissions: [perm('owner@example.org', 'owner')] }, '/p/c/': { permissions: [perm('pat@example.org', 'reader', '/p/')] } } });
  assert.equal(folded.rows[1].state, 'verify_mismatch');
  assert.notEqual(folded.run_result, 'complete');
});

// ---- CLI / hygiene

test('U14 CLI: exit 2 on bad input, --dry-run, sentinel, LF', () => {
  const script = path.join(__dirname, 'permission-changes.js');
  const bad = spawnSync(process.execPath, [script, 'plan'], { input: '{"changes":[]}' });
  assert.equal(bad.status, 2);
  assert.equal(JSON.parse(bad.stdout).ok, false);
  // --dry-run still validates (exit 2 on bad input) but emits no result payload on success
  const validRun = JSON.stringify({ run: { calling_task: 't', purpose: 'p', confirmer_role: 'owner', backend: 'gdrive', rows: [], run_result: 'complete' } });
  const dry = spawnSync(process.execPath, [script, 'record', '--dry-run'], { input: validRun });
  assert.equal(dry.status, 0);
  assert.deepEqual(JSON.parse(dry.stdout), { ok: true, dry_run: true, command: 'record' });
  const dryBad = spawnSync(process.execPath, [script, 'record', '--dry-run'], { input: '{}' });
  assert.equal(dryBad.status, 2);
  const usage = spawnSync(process.execPath, [script, 'nope'], { input: '{}' });
  assert.equal(usage.status, 2);
  const src = require('node:fs').readFileSync(script, 'utf8');
  assert.equal(src.includes('\r'), false);
  assert.match(src.trimEnd(), /\/\/ AIFS:FILE-END$/);
});

// AIFS:FILE-END

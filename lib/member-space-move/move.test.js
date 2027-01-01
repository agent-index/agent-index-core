'use strict';
// Unit tests for lib/member-space-move/move.js: core 4.3.0 part B 2.15, move cases 1 to 84 (test plan
// TP-G4), and regression cases 85 to 166 for the code-review findings (rounds 1 to 14).
// Run: node --test lib/member-space-move/move.test.js
// Most cases run move.js in-process against the fake executor (test/fake-exec.js) through run()'s
// runner hook; the CLI cases (41, 73 and the CLI smoke test) spawn node with AIFS_SMOVE_TEST=1 and
// exec_override, the path the agent uses.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const M = require('./move.js');
const { Fake, NATIVE_DOC } = require('./test/fake-exec.js');
const pc = require('../permission-changes/permission-changes.js');

process.env.AIFS_SMOVE_TEST = '1';

const HASH = '6b8d7f00e8f5df6c';
const OTHER = 'a1b2c3d4e5f6a7b8';
const ME = 'jeff@acme.com';
const MOVE = path.join(__dirname, 'move.js');
const FAKE = path.join(__dirname, 'test', 'fake-exec.js');
const DIRS = [];
test.after(() => { for (const d of DIRS) fs.rmSync(d, { recursive: true, force: true }); });

function tmpdir() { const d = fs.mkdtempSync(path.join(os.tmpdir(), 'smv-test-')); DIRS.push(d); return d; }
function wjson(p, o) { fs.mkdirSync(path.dirname(p), { recursive: true }); fs.writeFileSync(p, JSON.stringify(o, null, 2) + '\n'); }
const pretty = (o) => JSON.stringify(o, null, 2) + '\n';

// Jeff's shape: projects x6, ideas, library, clients, cx-agent-builder, handoff, cx-studio; one
// recognised pointer in the projects index.
function env(o = {}) {
  const backend = o.backend || 'gdrive';
  const fx = new Fake({ backend, me: ME });
  const dir = tmpdir();
  const uuid = o.uuid === undefined ? 'uuid-1' : o.uuid;
  const org = { org_uuid: uuid, org_id: 'acme', org_name: 'Acme', drive_id: fx.orgDriveId, all_members_group: 'all@acme.com' };
  wjson(path.join(dir, 'agent-index.json'), { remote_filesystem: { backend } });
  wjson(path.join(dir, 'mcp-servers', 'filesystem', 'adapter.json'), { backend_id: backend, version: o.version || (backend === 'gdrive' ? '2.13.0' : '2.9.0') });
  const R = fx.state.roots.org;
  const above = fx.addFolder(R, 'member-spaces');
  const OLD = fx.addFolder(above, 'Agent-Index-Private');
  const E = { fx, dir, org, OLD, above, ids: {}, backend };
  wjson(path.join(dir, 'members', HASH, 'member-index.json'), { member_hash: HASH, member_folder_id: OLD, installed: [] });
  fx.addFile(OLD, '.keep', 'Agent-index private member space');
  fx.addFile(OLD, 'org.json', JSON.stringify({ org_uuid: uuid, org_id: 'acme', org_name: 'Acme' }));
  const od = fx.orgDriveId;
  const projects = fx.addFolder(OLD, 'projects'); E.ids.projects = projects;
  for (let n = 1; n <= 6; n++) {
    const p = fx.addFolder(projects, `p${n}`); E.ids[`p${n}`] = p;
    E.ids[`p${n}md`] = fx.addFile(p, 'project.md', `---\nname: project ${n}\nlocation:\n  folder_id: ${p}\n  item_drive_id: ${od}\n---\n# Project ${n}\n\nNotes live in id:${p}/notes.\n`);
  }
  const ideas = fx.addFolder(OLD, 'ideas'); E.ids.i1 = fx.addFolder(ideas, 'i1'); fx.addFile(E.ids.i1, 'idea.md', '# idea\n');
  const lib = fx.addFolder(OLD, 'library'); E.ids.l1 = fx.addFolder(lib, 'l1'); E.ids.doc = fx.addFile(E.ids.l1, 'doc.md', '# doc\n');
  const cl = fx.addFolder(OLD, 'clients'); E.ids.c1 = fx.addFolder(cl, 'c1'); E.ids.notes = fx.addFile(E.ids.c1, 'notes.md', `Commons drive ${od} is the org drive.\n`);
  const cab = fx.addFolder(OLD, 'cx-agent-builder'); E.ids.agent = fx.addFile(cab, 'agent.txt', 'agent');
  const ho = fx.addFolder(OLD, 'handoff'); E.ids.handoff = ho; E.ids.h = fx.addFile(ho, 'h.md', 'handoff v1\n');
  const cxs = fx.addFolder(OLD, 'cx-studio'); E.ids.inst = fx.addFolder(cxs, 'inst');
  E.ids.instance = fx.addFile(E.ids.inst, 'instance.json', pretty({ name: 'inst', location: { folder_id: E.ids.inst, item_drive_id: od } }));
  // shared
  fx.mkdirp(R, `shared/members/artifacts/${HASH}`);
  fx.otherWrite(`/shared/members/artifacts/${HASH}/member-folder.json`, pretty({ member_hash: HASH, member_folder_id: OLD, previous_folder_id: null, recorded: '2026-06-01T00:00:00Z' }));
  fx.mkdirp(R, 'shared/projects-index'); fx.mkdirp(R, 'shared/library-index'); fx.mkdirp(R, 'shared/updates');
  E.ptr = `/shared/projects-index/${HASH}-life-sciences-agencies.json`;
  fx.otherWrite(E.ptr, pretty({ name: 'Life sciences agencies', owner: HASH, location: { folder_id: E.ids.p1, item_drive_id: od }, status: 'active' }));
  // OLD's sharing: the member and Bill through the Shared Drive
  fx.item(OLD).perms = [
    { subject: ME, subject_type: 'user', role: 'writer', inherited: true, inherited_from: '/', inherited_from_id: od, inherited_via: 'shared_drive' },
    { subject: 'bill@acme.com', subject_type: 'user', role: 'writer', inherited: true, inherited_from: '/', inherited_from_id: od, inherited_via: 'shared_drive' },
  ];
  E.args = (mode, extra = {}) => ({ project_dir: dir, member_hash: HASH, mode, org, member_identity: { email: ME, sharing_identity: ME }, old_folder_id: OLD, ...extra });
  E.run = (mode, extra = {}) => M.run(E.args(mode, extra), { runner: fx.runner }).out;
  E.ok = (mode, extra = {}) => { const r = E.run(mode, extra); assert.equal(r.result, 'ok', `${mode}: ${JSON.stringify({ reason: r.reason, errors: r.errors, detail: r.detail, lines: r.member_lines })}`); return r; };
  E.rec = () => { const t = readTarget(E); return fx.json(`id:${t}/.space-move/progress.json`); };
  E.newId = () => readTarget(E);
  E.editRec = (fn) => { const r = E.rec(); fn(r); fx.otherWrite(`id:${E.newId()}/.space-move/progress.json`, pretty(r)); };
  E.newPath = (rel) => `id:${E.newId()}/${rel}`;
  E.report = () => fx.json(`/shared/members/artifacts/${HASH}/space-move-report.json`);
  E.handshake = () => fx.json(`/shared/members/artifacts/${HASH}/member-folder.json`);
  E.toPrepared = () => { E.ok('inventory', { full: false }); E.ok('inventory', { full: true }); E.ok('copy'); E.ok('prepare'); };
  E.plan = (extra = {}) => E.ok('regrant-plan', extra).summary.regrant;
  E.toVerified = (o2 = {}) => {
    E.toPrepared();
    const plan = E.plan();
    const file = plan.changes.length ? E.apply(plan.changes, o2) : undefined;
    return E.ok('catch-up', { phase: 'pre_switch', ...(file ? { regrant_result_file: file } : {}) });
  };
  E.toSwitched = (o2 = {}) => { E.toVerified(o2); return E.ok('switch'); };
  // Apply a plan's changes the way the permission-changes procedure would; returns a result file.
  E.apply = (changes, o2 = {}) => {
    const rows = changes.map((c, i) => {
      const n = i + 1;
      const state = (o2.decline || []).includes(n) ? 'declined' : (o2.fail || []).includes(n) ? 'failed' : 'applied';
      if (state === 'applied') fx.grant(c.resource.slice(3), c.recipient, c.role);
      return { row: n, op: 'share', resource: c.resource, recipient: c.recipient, role: c.role, state };
    });
    return E.resultFile([{ run_result: rows.every((r) => r.state === 'applied') ? 'complete' : 'partial', rows }]);
  };
  E.resultFile = (arr) => { const f = path.join(tmpdir(), 'regrant.json'); fs.writeFileSync(f, JSON.stringify(arr)); return f; };
  return E;
}

function readTarget(E) {
  const t = JSON.parse(fs.readFileSync(path.join(E.dir, 'members', HASH, 'state', 'space-move', 'target.json'), 'utf8'));
  return t.new_folder_id;
}

const perm = (subject, role, o = {}) => ({ subject, subject_type: 'user', role, inherited: false, inherited_from: null, ...o });
const sd = (E, subject, role = 'writer') => perm(subject, role, { inherited: true, inherited_from: '/', inherited_from_id: E.fx.orgDriveId, inherited_via: 'shared_drive' });

// ---------------------------------------------------------------- inventory

test('1 inventory_counts_jeff_shape', () => {
  const E = env();
  const r = E.ok('inventory', { full: false });
  assert.equal(r.summary.folders, 17);
  assert.equal(r.summary.files, 12);
  assert.deepEqual(r.summary.by_top_folder, { projects: 6, ideas: 1, library: 1, clients: 1, other: ['cx-agent-builder', 'handoff', 'cx-studio'] });
  assert.equal(r.summary.pointers, 1);
  assert.equal(r.summary.unrecognised_pointers, 0);
  assert.equal(r.summary.in_item_rewrites, 7); // six project.md and instance.json
  assert.ok(Array.isArray(r.estimate_minutes) && r.estimate_minutes.length === 2);
  assert.match(r.summary.estimate_text, /^(a few minutes|\d+ to \d+ minutes)$/);
  // round 13: before the full inventory the estimate states its assumption (one sharing plan)
  assert.match(r.summary.estimate_assumes, /^one sharing plan: .*29 items/);
  assert.equal(E.ok('inventory', { full: true }).summary.estimate_assumes, null);
  assert.equal(E.fx.writes().length, 0);
});

test('2 inventory_refuses_old_adapter', () => {
  const E = env();
  E.fx.state.perm_shape = 'old';
  const r = E.run('inventory', { full: true });
  assert.equal(r.result, 'stopped'); assert.equal(r.reason, 'adapter_too_old');
  const E2 = env({ version: '2.12.0' });
  const r2 = E2.run('inventory', { full: false });
  assert.equal(r2.reason, 'adapter_too_old');
  assert.equal(E2.fx.state.calls.length, 0);
  const E3 = env({ backend: 'onedrive', version: '2.8.0' });
  assert.equal(E3.run('inventory').reason, 'adapter_too_old');
});

test('3 inventory_not_on_org_drive', () => {
  const E = env();
  const mine = E.fx.addFolder(E.fx.state.roots.member, 'Agent-Index-Private-uuid-1');
  const r = E.run('inventory', { old_folder_id: mine });
  assert.equal(r.reason, 'not_on_org_drive');
  const O = env({ backend: 'onedrive' });
  const mine2 = O.fx.addFolder(O.fx.state.roots.member, 'space');
  const r2 = O.run('inventory', { old_folder_id: mine2 });
  assert.equal(r2.reason, 'not_on_org_drive');
  assert.ok(O.fx.callsOf('aifs_stat').some((c) => c.args.path === `id:${O.fx.orgDriveId}:${mine2}`), 'OneDrive checks by the drive-qualified id');
  const E3 = env(); E3.fx.state.no_drive_id = true; // adapter older than 2.11.4: can't tell
  assert.equal(E3.run('inventory').reason, 'not_on_org_drive');
});

test('4 inventory_other_org', () => {
  const E = env();
  E.fx.otherWrite(`id:${E.OLD}/org.json`, JSON.stringify({ org_uuid: 'uuid-OTHER', org_id: 'other' }));
  const before = E.fx.state.calls.length;
  const r = E.run('inventory');
  assert.equal(r.reason, 'other_org');
  assert.equal(E.fx.state.calls.slice(before).filter((c) => c.tool === 'aifs_write' || c.tool === 'aifs_copy').length, 0);
});

// ---------------------------------------------------------------- pointers (pure)

test('5 pointer_recognised_shapes', () => {
  const ids = new Set(['1Q000000000001', '1Q000000000002']);
  const shapes = [
    { name: 'p', location: { folder_id: '1Q000000000001', item_drive_id: '0AP3' }, status: 'active' }, // projects
    { id: 'x', folder_id: '1Q000000000001', item_drive_id: null, title: 'doc' }, // library top level
    { brand: 'b', location: { folder_id: '1Q000000000002' } }, // brand-book, no drive id
    { item_id: '1Q000000000002', item_drive_id: '0AP3' }, // runtime-reference item_id form
  ];
  for (const s of shapes) {
    const c = M.classifyPointer(JSON.stringify(s), ids);
    assert.equal(c.shape, 'recognised', JSON.stringify(s));
  }
  assert.equal(M.classifyPointer(JSON.stringify(shapes[2]), ids).drive_action, 'add');
  assert.equal(M.classifyPointer(JSON.stringify(shapes[0]), ids).drive_action, 'replace');
});

test('6 pointer_unrecognised', () => {
  const ids = new Set(['1Q000000000001']);
  const bad = [
    JSON.stringify({ path: 'id:1Q000000000001/x' }),
    JSON.stringify({ folders: ['1Q000000000001'] }),
    JSON.stringify({ location: { folder_ref: '1Q000000000001' } }),
    JSON.stringify({ location: { folder_id: '1Q000000000001', item_drive_id: 7 } }),
    'folder: 1Q000000000001',
  ];
  for (const t of bad) assert.equal(M.classifyPointer(t, ids).shape, 'unrecognised', t);
  // one recognised location plus another mention -> the whole file is unrecognised
  assert.equal(M.classifyPointer(JSON.stringify({ location: { folder_id: '1Q000000000001' }, link: 'id:1Q000000000001' }), ids).shape, 'unrecognised');
  // never written: end to end in case 47
});

test('7 pointer_skip_other_owner_prefix', () => {
  const E = env();
  const otherPtr = `/shared/projects-index/${OTHER}-x.json`;
  const libPtr = `/shared/library-index/${'1Qabc'}-company-facts.json`;
  E.fx.otherWrite(otherPtr, pretty({ location: { folder_id: E.ids.p2 } }));
  E.fx.otherWrite(libPtr, pretty({ id: 'd1', folder_id: E.ids.l1, item_drive_id: E.fx.orgDriveId }));
  const r = E.ok('inventory');
  assert.equal(E.fx.callsOf('aifs_read', otherPtr).length, 0, 'another owner\'s pointer is not read');
  assert.ok(E.fx.callsOf('aifs_read', libPtr).length >= 1);
  assert.equal(r.summary.pointers, 2);
});

test('8 drive_rule_gdrive', () => {
  const t = M.rewritePointerText(pretty({ location: { folder_id: 'OLD1', item_drive_id: '0AP3' } }), { OLD1: 'NEW1' }, null);
  assert.deepEqual(JSON.parse(t.text), { location: { folder_id: 'NEW1', item_drive_id: null } });
  const t2 = M.rewritePointerText(pretty({ folder_id: 'OLD1', title: 'x' }), { OLD1: 'NEW1' }, null);
  assert.equal(t2.text, pretty({ folder_id: 'NEW1', item_drive_id: null, title: 'x' }));
  const E = env();
  E.fx.otherWrite('/shared/library-index/d1-facts.json', pretty({ id: 'd1', folder_id: E.ids.l1, title: 'facts' }));
  E.toSwitched();
  assert.equal(E.fx.json(E.ptr).location.item_drive_id, null);
  assert.equal(E.fx.json(E.ptr).location.folder_id, E.rec().id_map[E.ids.p1]);
  const lib = E.fx.json('/shared/library-index/d1-facts.json');
  assert.ok('item_drive_id' in lib); assert.equal(lib.item_drive_id, null);
});

test('9 drive_rule_onedrive', () => {
  const O = env({ backend: 'onedrive' });
  O.fx.otherWrite('/shared/library-index/d1-facts.json', pretty({ id: 'd1', folder_id: O.ids.l1, title: 'facts' }));
  O.toSwitched();
  assert.equal(O.fx.json(O.ptr).location.item_drive_id, O.fx.memberDriveId);
  assert.equal(O.fx.json('/shared/library-index/d1-facts.json').item_drive_id, O.fx.memberDriveId);
  // never written id-only: the new space has no drive id -> the pointer is left and reported
  const N = env({ backend: 'onedrive' });
  N.fx.state.member_drive_id = null;
  const before = N.fx.text(N.ptr);
  N.toSwitched();
  assert.equal(N.fx.text(N.ptr), before);
  assert.ok(N.report().pointers_not_rewritten.some((p) => p.path === N.ptr && p.reason === 'refused'));
});

// ---------------------------------------------------------------- copy

test('10 copy_folders_then_files_id_map', () => {
  const E = env();
  E.ok('inventory'); E.ok('inventory', { full: true });
  const start = E.fx.state.calls.length;
  const r = E.ok('copy');
  assert.equal(r.state, 'copied'); assert.equal(r.next, 'prepare');
  const calls = E.fx.state.calls.slice(start);
  const firstCopy = calls.findIndex((c) => c.tool === 'aifs_copy');
  const keeps = calls.map((c, i) => [c, i]).filter(([c]) => c.tool === 'aifs_write' && /\/\.keep$/.test(c.args.path) && !c.args.path.startsWith('id:root/'));
  assert.equal(keeps.length, 17);
  assert.ok(keeps.every(([, i]) => i < firstCopy), 'folders before files');
  const rec = E.rec();
  for (const it of rec.inventory.items) if (!it.skip) assert.ok(rec.id_map[it.old_id], it.path);
  assert.equal(rec.id_map[E.OLD], E.newId());
  assert.ok(!calls.some((c) => c.tool === 'aifs_copy' && (c.args.source.endsWith(`${E.OLD}/.keep`) || c.args.source.endsWith(`${E.OLD}/org.json`))));
  assert.equal(JSON.parse(E.fx.text(E.newPath('org.json'))).org_uuid, 'uuid-1');
});

test('11 copy_maybe_landed_no_duplicate', () => {
  const E = env();
  E.ok('inventory'); E.ok('inventory', { full: true });
  E.fx.rule({ tool: 'aifs_copy', match: 'projects/p1/project.md', error: { error: 'BACKEND_ERROR', message: 'timeout after send' }, land: true });
  E.ok('copy');
  const p1new = E.rec().folders[E.ids.p1].new_id;
  assert.equal(E.fx.children(p1new).filter((c) => c.name === 'project.md').length, 1);
  assert.equal(E.fx.callsOf('aifs_write', 'projects/p1/project.md').length, 0, 'no read+write fallback');
});

test('12 target_in_use', () => {
  const E = env();
  const t = E.fx.addFolder(E.fx.state.roots.member, 'Agent-Index-Private-uuid-1');
  E.fx.addFile(t, 'stuff.md', 'mine');
  E.ok('inventory'); E.ok('inventory', { full: true });
  const r = E.run('copy');
  assert.equal(r.result, 'stopped'); assert.equal(r.reason, 'target_in_use');
  const E2 = env();
  const t2 = E2.fx.addFolder(E2.fx.state.roots.member, 'Agent-Index-Private-uuid-1');
  E2.fx.addFile(t2, '.keep', 'x');
  E2.ok('inventory'); E2.ok('inventory', { full: true });
  E2.ok('copy');
  assert.equal(E2.newId(), t2);
});

test('13 in_item_rewrite_json_and_markdown', () => {
  const E = env();
  E.fx.addFile(E.ids.p2, 'loose.md', `---\nfolder_id: ${E.ids.p2}\ntitle: x\n---\nbody\n`);
  E.toPrepared();
  const rec = E.rec();
  const md = E.fx.text(E.newPath('projects/p1/project.md'));
  const p1new = rec.id_map[E.ids.p1];
  assert.equal(md, `---\nname: project 1\nlocation:\n  folder_id: ${p1new}\n  item_drive_id: null\n---\n# Project 1\n\nNotes live in id:${p1new}/notes.\n`);
  const loose = E.fx.text(E.newPath('projects/p2/loose.md'));
  assert.equal(loose, `---\nfolder_id: ${rec.id_map[E.ids.p2]}\nitem_drive_id: null\ntitle: x\n---\nbody\n`);
  const inst = E.fx.text(E.newPath('cx-studio/inst/instance.json'));
  assert.equal(inst, pretty({ name: 'inst', location: { folder_id: rec.id_map[E.ids.inst], item_drive_id: null } }));
  assert.equal(E.fx.text(E.newPath('clients/c1/notes.md')), `Commons drive ${E.fx.orgDriveId} is the org drive.\n`, 'an org drive id elsewhere is left alone');
  assert.equal(rec.copies[E.ids.p1md].how, 'rewrite');
  // the old space is never touched
  assert.match(E.fx.text(`id:${E.OLD}/projects/p1/project.md`), new RegExp(E.ids.p1));
  // OneDrive: the member's drive id
  const out = M.rewriteText('instance.json', JSON.stringify({ location: { folder_id: 'A1', item_drive_id: 'LIB' } }), { map: { A1: 'B1' }, re: M.tokenRegex(['A1']), driveValue: 'b!me', orgDriveId: 'LIB' });
  assert.equal(out.text, JSON.stringify({ location: { folder_id: 'B1', item_drive_id: 'b!me' } }));
});

// ---------------------------------------------------------------- regrant-plan

test('14 regrant_direct_vs_inherited_gdrive', () => {
  const E = env();
  E.fx.item(E.OLD).perms.push(perm('sam@acme.com', 'reader'));
  E.fx.item(E.ids.h).perms = [sd(E, ME), perm('sam@acme.com', 'reader')]; // My Drive-style repeat under the space grant: covered
  E.fx.item(E.ids.p1).perms = [sd(E, ME), perm('ana@acme.com', 'writer')];
  E.fx.item(E.ids.p2).perms = [sd(E, ME), perm('sam@acme.com', 'writer')];
  E.toPrepared();
  const plan = E.plan();
  const rows = plan.changes.map((c) => [c.resource_label, c.recipient, c.role]);
  assert.deepEqual(rows, [['(your private space)', 'sam@acme.com', 'reader'], ['projects/p1', 'ana@acme.com', 'writer'], ['projects/p2', 'sam@acme.com', 'writer']]);
  assert.equal(plan.changes[0].resource, `id:${E.newId()}`);
  assert.match(plan.changes[0].reason, /also covers 1 item inside it/);
  const sdg = plan.not_carried.find((g) => g.source === 'shared_drive');
  assert.ok(sdg && sdg.subjects.some((s) => s.subject === 'bill@acme.com'));
  assert.ok(plan.not_carried_text.some((l) => /bill@acme.com/.test(l)));
});

test('15 regrant_inherited_without_inherited_from', () => {
  const O = env({ backend: 'onedrive' });
  O.fx.item(O.above).perms = [perm('pat@acme.com', 'writer')];
  O.fx.item(O.OLD).perms = [
    perm(ME, 'writer', { backend_role: 'owner', inherited: null }),
    { subject: 'Acme Members', subject_type: 'site_group', role: 'writer', inherited: null, inherited_from: null },
    perm('pat@acme.com', 'writer', { inherited: null }),
  ];
  O.toPrepared();
  const plan = O.plan();
  assert.equal(plan.changes.length, 0);
  assert.equal(plan.nothing_to_regrant, true);
  assert.ok(plan.not_carried.find((g) => g.source === 'site_groups').subjects.some((s) => s.subject === 'Acme Members'));
  assert.ok(plan.not_carried.find((g) => g.source === 'parent_folder').subjects.some((s) => s.subject === 'pat@acme.com'));
});

test('16 regrant_outside_org_opt_in', () => {
  const E = env();
  E.fx.item(E.ids.l1).perms = [sd(E, ME), perm('partner@other.com', 'reader'), { subject: 'link:abc', subject_type: 'link', role: 'reader', inherited: false },
    { subject: '*', subject_type: 'anyone', role: 'reader', inherited: false }];
  E.toPrepared();
  const plan = E.plan();
  const row = plan.changes.find((c) => c.recipient === 'partner@other.com');
  assert.ok(row && row.opt_in_if_outside_org === true);
  assert.ok(plan.not_carried.some((g) => g.source === 'links' && g.items.includes('library/l1')));
  assert.ok(plan.not_carried.some((g) => g.source === 'anyone'));
  assert.ok(!plan.changes.some((c) => c.recipient === '*' || c.recipient.startsWith('link:')));
  // the procedure's plan turns the flag into an opt-in row (MV2's opt_in, in permission-changes.js)
  const out = pc.plan({ calling_task: 'apply-updates', purpose: 'p', confirmer: 'owner', changes: [row], current: { [row.resource]: { visible: true, permissions: [perm(ME, 'owner')] } },
    org: { backend: 'gdrive', all_members_group: 'all@acme.com', member_identities: [ME] } });
  assert.equal(out.rows[0].outside_org, true);
  assert.equal(out.rows[0].opt_in, true);
  assert.ok(out.opt_in_rows.includes(1));
});

test('17 regrant_unknown_items', () => {
  const E = env();
  E.fx.item(E.ids.p3).hidden = true;
  E.toPrepared();
  const plan = E.plan();
  assert.ok(plan.unknown.some((u) => u.item_path === 'projects/p3'));
  const plan2 = E.plan({ unknown_named: [{ item_path: 'projects/p3', recipient: 'kim@acme.com', role: 'writer' }] });
  const row = plan2.changes.find((c) => c.recipient === 'kim@acme.com');
  assert.equal(row.source, 'member_request');
  assert.equal(row.resource, `id:${E.rec().id_map[E.ids.p3]}`);
});

// ---------------------------------------------------------------- verify

test('18 verify_extra_access_stops', () => {
  const E = env();
  E.fx.item(E.OLD).perms.push(perm('sam@acme.com', 'reader'));
  E.toPrepared();
  const plan = E.plan();
  const file = E.apply(plan.changes);
  E.fx.grant(E.newId(), 'eve@acme.com', 'writer');
  const r = E.run('catch-up', { phase: 'pre_switch', regrant_result_file: file });
  assert.equal(r.reason, 'sharing_extra');
  assert.equal(E.rec().state, 'regranted');
  assert.ok(r.member_lines.some((l) => /eve@acme.com/.test(l)));
});

test('19 verify_failed_row_gates_switch', () => {
  const E = env();
  E.fx.item(E.OLD).perms.push(perm('sam@acme.com', 'reader'));
  E.toPrepared();
  const file = E.apply(E.plan().changes, { fail: [1] });
  const r = E.run('catch-up', { phase: 'pre_switch', regrant_result_file: file });
  assert.equal(r.reason, 'regrant_incomplete');
  assert.ok(r.member_lines.some((l) => /didn't apply/.test(l)));
  assert.notEqual(E.rec().state, 'verified');
});

test('20 verify_mydrive_parent_grant_on_child', () => {
  const E = env();
  E.fx.item(E.OLD).perms.push(perm('sam@acme.com', 'writer'));
  const r = E.toVerified();
  assert.equal(r.state, 'verified');
  // the child listings showed sam with no details (My Drive: inherited null) and that was expected
  const child = E.fx._perms(E.newPath('handoff/h.md'));
  assert.ok(child.permissions.some((p) => p.subject === 'sam@acme.com' && p.inherited === null));
});

// ---------------------------------------------------------------- catch-up before the switch, and the switch

test('21 pre_switch_catch_up_overwrite_keeps_id', () => {
  const E = env();
  E.toPrepared(); E.ok('regrant-plan');
  const before = E.rec().copies[E.ids.p1md];
  E.fx.otherWrite(`id:${E.OLD}/projects/p1/project.md`, `---\nname: renamed\nlocation:\n  folder_id: ${E.ids.p1}\n  item_drive_id: ${E.fx.orgDriveId}\n---\nedited in the old space\n`);
  E.ok('catch-up', { phase: 'pre_switch' });
  const after = E.rec().copies[E.ids.p1md];
  assert.equal(after.new_id, before.new_id);
  assert.equal(E.fx.resolve(E.newPath('projects/p1/project.md')).id, before.new_id);
  const t = E.fx.text(E.newPath('projects/p1/project.md'));
  assert.match(t, /edited in the old space/);
  assert.match(t, new RegExp(`folder_id: ${E.rec().id_map[E.ids.p1]}`));
  assert.ok(!t.includes(E.ids.p1));
  assert.ok(E.rec().carried.some((k) => k.old_id === E.ids.p1md && k.how === 'over' && k.phase === 'pre_switch'));
});

test('22 switch_cut_off_from_backend_time', () => {
  const E = env();
  E.toVerified();
  E.fx.state.clock = Date.parse('2020-01-01T00:00:00.000Z');
  E.ok('switch');
  const rec = E.rec();
  assert.match(rec.cut_off, /^2020-01-01T/);
  assert.equal(E.handshake().move.cut_off, rec.cut_off);
  assert.ok(Date.parse(rec.switched) > Date.parse('2026-01-01'), 'switched is the script clock');
  assert.equal(E.report().cut_off, rec.cut_off);
});

test('23 switch_pointer_edited_during_move', () => {
  const E = env();
  E.toVerified();
  E.fx.otherWrite(E.ptr, pretty({ name: 'Renamed project', owner: HASH, location: { folder_id: E.ids.p1, item_drive_id: E.fx.orgDriveId }, status: 'archived', archived_at: '2026-12-20' }));
  E.ok('switch');
  assert.deepEqual(E.fx.json(E.ptr), { name: 'Renamed project', owner: HASH, location: { folder_id: E.rec().id_map[E.ids.p1], item_drive_id: null }, status: 'archived', archived_at: '2026-12-20' });
});

test('24 switch_pointer_conflict_retry', () => {
  const E = env();
  E.toVerified();
  E.fx.rule({ tool: 'aifs_write', match: E.ptr, times: 2, error: { error: 'REVISION_CONFLICT', stage: 'before_write' } });
  E.ok('switch');
  assert.equal(E.rec().pointer_changes.find((p) => p.path === E.ptr).state, 'done');
  assert.equal(E.fx.json(E.ptr).location.folder_id, E.rec().id_map[E.ids.p1]);
  const F = env();
  F.toVerified();
  F.fx.rule({ tool: 'aifs_write', match: F.ptr, times: 5, error: { error: 'REVISION_CONFLICT', stage: 'before_write' } });
  const r = F.ok('switch');
  assert.equal(F.fx.callsOf('aifs_write', F.ptr).length, 4, 'up to 4 attempts');
  assert.ok(F.report().pointers_not_rewritten.some((p) => p.path === F.ptr && p.reason === 'conflict'));
  assert.equal(r.summary.links_not_rewritten.conflict, 1);
});

test('25 switch_pointer_refused', () => {
  const E = env();
  E.toVerified();
  E.fx.rule({ tool: 'aifs_write', match: E.ptr, times: 0, error: { error: 'ACCESS_DENIED' } });
  const r = E.ok('switch');
  assert.equal(r.state, 'switched');
  assert.ok(E.report().pointers_not_rewritten.some((p) => p.path === E.ptr && p.reason === 'refused'));
  assert.equal(E.handshake().member_folder_id, E.newId());
});

test('26 switch_interrupted_resume', () => {
  const E = env();
  const p2 = `/shared/projects-index/${HASH}-two.json`; const p3 = `/shared/projects-index/${HASH}-three.json`;
  E.fx.otherWrite(p2, pretty({ location: { folder_id: E.ids.p2, item_drive_id: E.fx.orgDriveId } }));
  E.fx.otherWrite(p3, pretty({ location: { folder_id: E.ids.p3, item_drive_id: E.fx.orgDriveId } }));
  E.toVerified();
  E.fx.rule({ tool: 'aifs_write', match: `${HASH}-three.json`, error: { error: 'NOT_AUTHENTICATED' } });
  const r = E.run('switch');
  assert.equal(r.reason, 'not_signed_in');
  const mid = E.rec();
  assert.equal(mid.state, 'switching');
  const cut1 = mid.cut_off;
  const done = [E.ptr, p2].filter((p) => E.fx.text(p).includes(mid.id_map[E.ids.p1]) || E.fx.text(p).includes(mid.id_map[E.ids.p2]));
  assert.ok(done.length >= 1, 'at least one pointer rewritten before the stop');
  const writesBefore = Object.fromEntries([E.ptr, p2, p3].map((p) => [p, E.fx.callsOf('aifs_write', p).length]));
  E.ok('switch'); // a new run: a new cut-off
  const rec = E.rec();
  assert.equal(rec.state, 'switched');
  assert.notEqual(rec.cut_off, cut1); assert.ok(rec.cut_off_history.includes(cut1));
  for (const p of done) assert.equal(E.fx.callsOf('aifs_write', p).length, writesBefore[p], `${p} not written again`);
  assert.equal(E.fx.json(p3).location.folder_id, rec.id_map[E.ids.p3]);
});

test('27 switch_handshake_keeps_unknown_keys and switch_handshake_conflict_stops_switching', () => {
  const E = env();
  E.fx.otherWrite(`/shared/members/artifacts/${HASH}/member-folder.json`, pretty({ member_hash: HASH, member_folder_id: E.OLD, previous_folder_id: null, recorded: 'x', future_field: { keep: true } }));
  E.toSwitched();
  const h = E.handshake();
  assert.deepEqual(h.future_field, { keep: true });
  assert.equal(h.member_folder_id, E.newId()); assert.equal(h.previous_folder_id, E.OLD);
  assert.equal(h.move.cut_off, E.rec().cut_off);
  const F = env();
  F.toVerified();
  F.fx.rule({ tool: 'aifs_write', match: 'member-folder.json', times: 0, error: { error: 'REVISION_CONFLICT', stage: 'before_write' } });
  const r = F.run('switch');
  assert.equal(r.reason, 'handshake_not_written');
  assert.equal(F.rec().state, 'switching');
  assert.equal(F.fx.callsOf('aifs_write', 'member-folder.json').length, 3);
});

test('28 switch_local_member_index_written_and_parsed', () => {
  const E = env();
  E.toSwitched();
  const mi = JSON.parse(fs.readFileSync(path.join(E.dir, 'members', HASH, 'member-index.json'), 'utf8'));
  assert.equal(mi.member_folder_id, E.newId());
  assert.deepEqual(mi.installed, []);
  const st = JSON.parse(fs.readFileSync(path.join(E.dir, 'members', HASH, 'state', 'space-move', 'status.json'), 'utf8'));
  assert.equal(st.post_switch_catch_up, 'pending'); assert.equal(st.move_seen, true);
});

test('29 report_has_no_names', () => {
  const E = env();
  E.fx.otherWrite(`/shared/library-index/${HASH}-odd.json`, pretty({ path: `id:${E.ids.l1}/x` }));
  E.toVerified();
  E.fx.rule({ tool: 'aifs_write', match: E.ptr, times: 0, error: { error: 'ACCESS_DENIED' } });
  E.ok('switch');
  E.fx.otherWrite(`id:${E.OLD}/handoff/h.md`, 'secret project names v2\n');
  E.ok('catch-up', { phase: 'post_switch' });
  const rep = E.report();
  assert.ok(rep.carried.length >= 1 && rep.pointers_not_rewritten.length >= 2);
  const ok = (s) => /^1Q\d{12}$/.test(s) || /^MYROOT/.test(s) || /^0AP3/.test(s) || /^r\d{5}$/.test(s) || /^\d{4}-\d\d-\d\dT[\d:.]+Z$/.test(s)
    || s.startsWith('/shared/') || ['gdrive', 'space-move-report/1', 'pending', 'done', 'over', 'conflict_copy', 'new', 'native_beside', 'switch', 'post_switch', 'other_install', 'refused', 'conflict', 'no_revision', 'unrecognised', 'record_mismatch', HASH].includes(s);
  const walk = (v) => { if (typeof v === 'string') assert.ok(ok(v), `not allowed in the move report: ${v}`); else if (v && typeof v === 'object') Object.values(v).forEach(walk); };
  walk(rep);
  assert.ok(!JSON.stringify(rep).includes('handoff') && !JSON.stringify(rep).includes('h.md'));
  assert.ok(E.rec().carried.some((k) => k.path === 'handoff/h.md'), 'the private progress record keeps names');
});

// ---------------------------------------------------------------- after the switch

test('30 post_switch_unchanged_new_copy_overwritten', () => {
  const E = env();
  E.toSwitched();
  const nid = E.rec().copies[E.ids.h].new_id;
  E.fx.otherWrite(`id:${E.OLD}/handoff/h.md`, 'handoff v2 from a collaborator\n');
  const r = E.ok('catch-up', { phase: 'post_switch' });
  assert.equal(E.fx.text(E.newPath('handoff/h.md')), 'handoff v2 from a collaborator\n');
  assert.equal(E.fx.resolve(E.newPath('handoff/h.md')).id, nid);
  assert.equal(r.summary.carried, 1);
  assert.equal(E.rec().post_switch_catch_up, 'done');
  assert.equal(E.report().post_switch_catch_up, 'done');
  assert.ok(E.report().carried.some((k) => k.old_id === E.ids.h && k.how === 'over' && k.phase === 'post_switch'));
});

function bothChanged(E) {
  E.toSwitched();
  E.fx.otherWrite(`id:${E.OLD}/handoff/h.md`, 'old space edit\n');
  E.fx.otherWrite(E.newPath('handoff/h.md'), 'new space edit\n');
  return E.ok('catch-up', { phase: 'post_switch' });
}

test('31 post_switch_both_changed_conflict_copy', () => {
  const E = env();
  const ptrBefore = () => E.fx.text(E.ptr);
  const r = bothChanged(E);
  const p = ptrBefore();
  assert.equal(E.fx.text(E.newPath('handoff/h.md')), 'new space edit\n');
  const ho = E.rec().folders[E.ids.handoff].new_id;
  const cc = E.fx.children(ho).find((c) => /^h \(conflict copy from old space \d{4}-\d\d-\d\d\)\.md$/.test(c.name));
  assert.ok(cc, 'conflict copy beside it');
  assert.equal(Buffer.from(cc.b64, 'base64').toString(), 'old space edit\n');
  assert.ok(r.member_lines.some((l) => l.includes(cc.name)));
  assert.ok(!p.includes(cc.id), 'nothing re-pointed to the conflict copy');
  assert.equal(r.summary.conflict_copies, 1);
});

test('32 post_switch_second_install_no_repeat', () => {
  const E = env();
  bothChanged(E);
  const r = E.ok('catch-up', { phase: 'other_install' });
  assert.equal(r.summary.carried, 0);
  const ho = E.rec().folders[E.ids.handoff].new_id;
  assert.equal(E.fx.children(ho).filter((c) => /conflict copy/.test(c.name)).length, 1);
});

test('33 post_switch_write_during_pointer_rewrites', () => {
  const E = env();
  E.toVerified();
  E.fx.rule({ tool: 'aifs_write', match: E.ptr, before: { write: { path: `id:${E.OLD}/handoff/h.md`, content: 'written while the links were updated\n' } } });
  E.ok('switch');
  assert.notEqual(E.fx.text(E.newPath('handoff/h.md')), 'written while the links were updated\n');
  assert.ok(Date.parse(E.fx.item(E.ids.h).modified) >= Date.parse(E.rec().cut_off));
  E.ok('catch-up', { phase: 'post_switch' });
  assert.equal(E.fx.text(E.newPath('handoff/h.md')), 'written while the links were updated\n');
  assert.ok(E.report().carried.some((k) => k.old_id === E.ids.h && k.phase === 'post_switch'));
});

test('34 post_switch_new_pointer_into_old_space', () => {
  const E = env();
  E.toSwitched();
  const np = '/shared/library-index/d9-new.json';
  E.fx.otherWrite(np, pretty({ id: 'd9', folder_id: E.ids.l1, item_drive_id: E.fx.orgDriveId }));
  E.ok('catch-up', { phase: 'post_switch' });
  assert.equal(E.fx.json(np).folder_id, E.rec().id_map[E.ids.l1]);
  assert.equal(E.fx.json(np).item_drive_id, null);
});

test('35 catch_up_other_org_refused', () => {
  const E = env();
  E.toSwitched();
  E.fx.otherWrite(`id:${E.OLD}/org.json`, JSON.stringify({ org_uuid: 'uuid-OTHER', org_id: 'other' }));
  E.fx.otherWrite(`id:${E.OLD}/handoff/h.md`, 'changed\n');
  const n = E.fx.writes().length;
  const r = E.run('catch-up', { phase: 'other_install' });
  assert.equal(r.reason, 'other_org');
  assert.equal(E.fx.writes().length, n);
});

test('36 rename_in_old_space and delete_in_old_space', () => {
  const E = env();
  E.toPrepared(); E.ok('regrant-plan');
  E.fx.rename(E.ids.h, 'h2.md');
  E.fx.remove(E.ids.agent);
  const r = E.ok('catch-up', { phase: 'pre_switch' });
  assert.equal(E.fx.text(E.newPath('handoff/h.md')), 'handoff v1\n', 'the earlier copy is left');
  assert.equal(E.fx.text(E.newPath('handoff/h2.md')), 'handoff v1\n');
  assert.equal(E.rec().copies[E.ids.h].path, 'handoff/h2.md');
  assert.ok(r.member_lines.some((l) => /handoff\/h.md was moved to handoff\/h2.md/.test(l)));
  assert.ok(E.fx.resolve(E.newPath('cx-agent-builder/agent.txt')), 'nothing deleted in the new space');
  assert.ok(r.member_lines.some((l) => /cx-agent-builder\/agent.txt was deleted/.test(l)));
});

test('37 native_google_file', () => {
  const E = env();
  const nat = E.fx.addFile(E.ids.l1, 'Plan', null, { native: true, mime: NATIVE_DOC });
  E.toSwitched();
  assert.ok(E.fx.resolve(E.newPath('library/l1/Plan')), 'copied');
  E.fx.touchNative(nat);
  const r = E.ok('catch-up', { phase: 'post_switch' });
  const l1 = E.rec().folders[E.ids.l1].new_id;
  assert.ok(E.fx.children(l1).some((c) => /^Plan \(updated in old space \d{4}-\d\d-\d\d\)$/.test(c.name)));
  assert.ok(E.rec().carried.some((k) => k.old_id === nat && k.how === 'native_beside'));
  assert.ok(r.member_lines.some((l) => /library\/l1\/Plan/.test(l)));
});

test('38 budget_partial_and_resume', () => {
  const E = env();
  E.ok('inventory'); E.ok('inventory', { full: true });
  E.fx.rule({ sleep_ms: 100, times: 0 });
  let r; let n = 0;
  do { r = E.run('copy', { budget_s: 3 }); n++; } while (r.result === 'partial' && n < 30);
  assert.equal(r.result, 'ok');
  assert.ok(n > 1, 'at least one partial');
  assert.equal(E.fx.callsOf('aifs_copy').length, 12, 'every file copied exactly once');
  assert.equal(E.rec().state, 'copied');
  assert.equal(M.reserveMs(150), 20000); assert.equal(M.reserveMs(40), 10000); assert.equal(M.reserveMs(undefined), 20000);
});

test('39 concurrent_run', () => {
  const E = env();
  E.ok('inventory'); E.ok('inventory', { full: true }); E.ok('copy');
  E.fx.rule({ tool: 'aifs_write', match: '.space-move/progress.json', error: { error: 'REVISION_CONFLICT', stage: 'before_write' } });
  const r = E.run('prepare');
  assert.equal(r.result, 'stopped'); assert.equal(r.reason, 'concurrent_run');
});

test('40 not_signed_in_mid_run', () => {
  const E = env();
  E.ok('inventory'); E.ok('inventory', { full: true });
  E.fx.rule({ tool: 'aifs_copy', nth: 3, error: { error: 'NOT_AUTHENTICATED', needs_auth: true } });
  const r = E.run('copy');
  assert.equal(r.result, 'stopped'); assert.equal(r.reason, 'not_signed_in');
  const r2 = E.ok('copy');
  assert.equal(r2.state, 'copied');
  for (const id of [E.ids.p1md, E.ids.h]) assert.ok(E.rec().copies[id]);
});

test('41 no_bundle and script_error', () => {
  const E = env();
  const env0 = { ...process.env }; delete env0.AIFS_SMOVE_TEST;
  const af = path.join(tmpdir(), 'args.json'); wjson(af, E.args('status'));
  const r = spawnSync(process.execPath, [MOVE, af], { env: env0, encoding: 'utf8' });
  assert.equal(r.status, 0);
  const out = JSON.parse(r.stdout);
  assert.equal(out.result, 'stopped'); assert.equal(out.reason, 'rules_unavailable');
  const bad = path.join(tmpdir(), 'bad.json'); fs.writeFileSync(bad, '{not json');
  const r2 = spawnSync(process.execPath, [MOVE, bad], { encoding: 'utf8' });
  assert.equal(r2.status, 1);
  assert.equal(r2.stdout.trim().split('\n').length, 1);
  assert.equal(JSON.parse(r2.stdout).result, 'script_error');
});

test('42 estimate_ranges', () => {
  assert.equal(M.estimate({ items: 10 }).text, 'a few minutes');
  const e = M.estimate({ items: 160 }); // 8 minutes
  assert.equal(e.text, '10 to 20 minutes'); assert.deepEqual(e.range, [10, 20]);
  const jeff = M.estimate({ items: 70, pointers: 1, perm_reads: 80 });
  assert.ok(jeff.minutes > 5 && jeff.minutes < 8);
});

test('43 regrant_direct_layered_on_shared_drive', () => {
  const E = env();
  E.fx.item(E.ids.p1).perms = [sd(E, ME), sd(E, 'bill@acme.com'), perm('bill@acme.com', 'writer')];
  E.fx.item(E.ids.p2).perms = [sd(E, ME), perm('pat@acme.com', 'reader', { inherited: true, inherited_from: 'id:' + E.above, inherited_from_id: E.above, inherited_via: 'folder' })];
  E.toPrepared();
  const plan = E.plan();
  assert.deepEqual(plan.changes.map((c) => [c.resource_label, c.recipient]), [['projects/p1', 'bill@acme.com']]);
  assert.ok(plan.not_carried.find((g) => g.source === 'shared_drive').subjects.some((s) => s.subject === 'bill@acme.com'));
  assert.ok(plan.not_carried.find((g) => g.source === 'parent_folder').subjects.some((s) => s.subject === 'pat@acme.com'));
});

test('44 regrant_outside_org_flag', () => {
  const E = env();
  E.fx.item(E.OLD).perms.push(perm('sam@acme.com', 'reader'));
  E.fx.item(E.ids.l1).perms = [perm('partner@other.com', 'reader')];
  E.toPrepared();
  const plan = E.plan();
  assert.ok(plan.changes.length === 2 && plan.changes.every((c) => c.opt_in_if_outside_org === true && c.op === 'share' && c.source === 'current_state'));
  assert.equal(E.fx.state.calls.filter((c) => JSON.stringify(c.args).includes('members-registry')).length, 0);
});

test('45 regrant_declined_folder_replans_children', () => {
  const E = env();
  E.fx.item(E.OLD).perms.push(perm('sam@acme.com', 'reader'));
  E.fx.item(E.ids.p1).perms = [sd(E, ME), perm('sam@acme.com', 'reader')];
  E.fx.item(E.ids.h).perms = [sd(E, ME), perm('sam@acme.com', 'reader')];
  E.toPrepared();
  const base = E.plan();
  assert.equal(base.changes.length, 1);
  assert.deepEqual(base.changes[0].covers, ['handoff/h.md', 'projects/p1']);
  const second = E.plan({ declined_rows: [1] });
  assert.equal(second.second_table, true);
  assert.deepEqual(second.changes.map((c) => c.resource_label).sort(), ['handoff/h.md', 'projects/p1']);
});

test('46 move_gate_partial_with_declined_opt_in', () => {
  const E = env();
  E.fx.item(E.OLD).perms.push(perm('sam@acme.com', 'reader'));
  E.fx.item(E.ids.l1).perms = [perm('partner@other.com', 'reader')];
  E.toPrepared();
  const plan = E.plan();
  const n = plan.changes.findIndex((c) => c.recipient === 'partner@other.com') + 1;
  const file = E.apply(plan.changes, { decline: [n] });
  assert.equal(JSON.parse(fs.readFileSync(file, 'utf8'))[0].run_result, 'partial');
  const r = E.ok('catch-up', { phase: 'pre_switch', regrant_result_file: file });
  assert.equal(r.state, 'verified');
  assert.ok(E.rec().regrant.declined.some((d) => d.recipient_hash && !('recipient' in d)));
});

test('47 inventory_detects_old_id_inside_string', () => {
  const E = env();
  const odd = `/shared/library-index/${HASH}-odd.json`;
  E.fx.otherWrite(odd, pretty({ path: `id:${E.ids.p2}/notes` }));
  const r = E.ok('inventory');
  assert.equal(r.summary.unrecognised_pointers, 1);
  assert.deepEqual(r.summary.unrecognised_pointer_paths, [odd]);
  const before = E.fx.text(odd);
  E.toSwitched();
  assert.equal(E.fx.text(odd), before);
  assert.equal(E.fx.callsOf('aifs_write', odd).length, 0);
  assert.ok(E.report().pointers_not_rewritten.some((p) => p.path === odd && p.reason === 'unrecognised'));
});

test('48 light_then_full_inventory', () => {
  const E = env();
  E.ok('inventory', { full: false });
  assert.equal(E.fx.callsOf('aifs_get_permissions').length, 0);
  const n0 = E.fx.state.calls.length;
  const r = E.ok('inventory', { full: false });
  assert.equal(r.summary.reused, true);
  assert.ok(!E.fx.state.calls.slice(n0).some((c) => c.tool === 'aifs_list' && c.args.recursive));
  E.ok('inventory', { full: true });
  assert.ok(E.fx.callsOf('aifs_get_permissions').length >= 30);
  const pj = JSON.parse(fs.readFileSync(path.join(E.dir, 'members', HASH, 'state', 'space-move', 'permissions.json'), 'utf8'));
  assert.ok(pj.items[E.OLD] && pj.root_parent);
  assert.equal(E.fx.writes().length, 0, 'nothing written remotely');
  // a change in the old space's root -> the light inventory is retaken
  E.fx.addFile(E.OLD, 'new.md', 'x');
  assert.ok(!E.ok('inventory').summary.reused);
});

test('49 switch_catch_up_by_revision_not_clock', () => {
  const E = env();
  E.toVerified();
  const cutLike = E.fx.state.clock;
  E.fx.state.clock = Date.parse('2019-01-01T00:00:00Z'); // the old space's file carries an earlier time
  E.fx.otherWrite(`id:${E.OLD}/handoff/h.md`, 'changed after the pre-switch catch-up\n');
  E.fx.state.clock = cutLike;
  E.ok('switch');
  assert.equal(E.fx.text(E.newPath('handoff/h.md')), 'changed after the pre-switch catch-up\n');
  assert.ok(E.rec().carried.some((k) => k.old_id === E.ids.h && k.phase === 'switch'));
});

test('50 catch_up_revision_compare_old_modified_time', () => {
  const E = env();
  E.toSwitched();
  const saved = E.fx.state.clock;
  E.fx.state.clock = Date.parse('2019-01-01T00:00:00Z');
  E.fx.otherWrite(`id:${E.OLD}/handoff/h.md`, 'synced late with an old time\n');
  E.fx.state.clock = saved;
  assert.ok(Date.parse(E.fx.item(E.ids.h).modified) < Date.parse(E.rec().cut_off));
  E.ok('catch-up', { phase: 'post_switch' });
  assert.equal(E.fx.text(E.newPath('handoff/h.md')), 'synced late with an old time\n');
});

// ---------------------------------------------------------------- conflicts with details, resume, budgets

test('51 pointer_conflict_restored_false', () => {
  // our_write_current: true -> done, recorded, no retry
  const A = env();
  A.toVerified();
  A.fx.rule({ tool: 'aifs_write', match: A.ptr, land: true, error: { error: 'REVISION_CONFLICT', stage: 'after_write', restored: false, our_write_current: true, other_revision: 'rOTHER' } });
  const ra = A.ok('switch');
  assert.equal(A.fx.callsOf('aifs_write', A.ptr).length, 1);
  assert.equal(A.rec().pointer_changes.find((p) => p.path === A.ptr).state, 'done');
  assert.ok(A.report().other_saves_replaced.some((o) => o.path === A.ptr && o.other_revision === 'rOTHER'));
  assert.ok(ra.member_lines.some((l) => /someone else saved it at the same moment/.test(l) && l.includes('rOTHER')));
  // our_write_current: null and the change absent -> re-substituted and written once more
  const B = env();
  B.toVerified();
  B.fx.rule({ tool: 'aifs_write', match: B.ptr, land: false, error: { error: 'REVISION_CONFLICT', stage: 'after_write', restored: false, our_write_current: null, other_revision: 'rX' } });
  B.ok('switch');
  assert.equal(B.fx.callsOf('aifs_write', B.ptr).length, 2);
  const t = B.fx.text(B.ptr); const nid = B.rec().id_map[B.ids.p1];
  assert.equal(t.split(nid).length - 1, 1, 'the new id appears once');
  // the handshake with null and `move` absent -> re-applied
  const C = env();
  C.toVerified();
  C.fx.rule({ tool: 'aifs_write', match: 'member-folder.json', land: false, error: { error: 'REVISION_CONFLICT', stage: 'after_write', restored: false, our_write_current: null, other_revision: 'rH' } });
  C.ok('switch');
  assert.equal(C.handshake().move.cut_off, C.rec().cut_off);
  assert.equal(C.fx.callsOf('aifs_write', 'member-folder.json').length, 2);
});

test('52 rewritten_file_then_caught_up', () => {
  const E = env();
  E.toPrepared(); E.ok('regrant-plan');
  const c = E.rec().copies[E.ids.p1md];
  assert.equal(c.how, 'rewrite');
  const n = E.fx.callsOf('aifs_write', 'projects/p1/project.md').length;
  E.ok('catch-up', { phase: 'pre_switch' });
  assert.equal(E.fx.callsOf('aifs_write', 'projects/p1/project.md').length, n, 'unchanged in the old space: no overwrite');
  assert.ok(!E.fx.children(E.rec().folders[E.ids.p1].new_id).some((x) => /conflict copy/.test(x.name)));
  E.fx.otherWrite(`id:${E.OLD}/projects/p1/project.md`, `folder: ${E.ids.p1}\n`);
  E.ok('catch-up', { phase: 'pre_switch' });
  const w = E.fx.callsOf('aifs_write', 'projects/p1/project.md').at(-1);
  assert.equal(w.args.if_revision, c.new_revision_written, 'guarded by the rewrite\'s revision');
  assert.equal(E.fx.text(E.newPath('projects/p1/project.md')), `folder: ${E.rec().id_map[E.ids.p1]}\n`);
});

test('53 old_onedrive_binary_text_mode', () => {
  const bin = Buffer.from([0x50, 0x4b, 0xff, 0xfe, 0x00, 0x81]);
  const E = env({ backend: 'onedrive' });
  const blob = E.fx.addFile(E.ids.handoff, 'blob.bin', '');
  E.fx.setBytes(blob, bin);
  E.toSwitched();
  E.fx.setBytes(blob, Buffer.from([0x50, 0x4b, 0xff, 0xfe, 0x00, 0x82]));
  E.fx.rule({ tool: 'aifs_read', match: 'blob.bin', times: 0, text_mode: true });
  E.ok('catch-up', { phase: 'post_switch' });
  const ho = E.rec().folders[E.ids.handoff].new_id;
  const cc = E.fx.children(ho).find((c) => /^blob \(conflict copy/.test(c.name));
  assert.ok(cc, 'aifs_copy beside it');
  assert.deepEqual(Buffer.from(cc.b64, 'base64'), Buffer.from([0x50, 0x4b, 0xff, 0xfe, 0x00, 0x82]));
  assert.deepEqual(Buffer.from(E.fx.resolve(E.newPath('handoff/blob.bin')).b64, 'base64'), bin, 'never written from inexact bytes');
  const F = env({ backend: 'onedrive' });
  const b2 = F.fx.addFile(F.ids.handoff, 'blob.bin', ''); F.fx.setBytes(b2, bin);
  F.toPrepared(); F.ok('regrant-plan');
  F.fx.setBytes(b2, Buffer.from([0x50, 0xff, 0x01]));
  F.fx.rule({ tool: 'aifs_read', match: 'blob.bin', times: 0, text_mode: true });
  const r = F.run('catch-up', { phase: 'pre_switch' });
  assert.equal(r.reason, 'verify_failed');
  assert.ok(r.member_lines.some((l) => /couldn't read handoff\/blob.bin exactly/.test(l)));
});

test('54 switch_continue_keeps_cut_off', () => {
  const mk = () => {
    const E = env();
    E.toVerified();
    E.fx.rule({ tool: 'aifs_write', match: E.ptr, sleep_ms: 3200 });
    const r = E.run('switch', { budget_s: 3 });
    assert.equal(r.result, 'partial'); assert.equal(r.next, 'switch');
    assert.equal(E.rec().state, 'switching');
    return E;
  };
  const A = mk();
  const cut = A.rec().cut_off;
  A.ok('switch', { continue: true });
  assert.equal(A.rec().cut_off, cut); assert.equal(A.rec().cut_off_history.length, 0);
  const B = mk();
  const cutB = B.rec().cut_off;
  B.ok('switch');
  assert.notEqual(B.rec().cut_off, cutB); assert.deepEqual(B.rec().cut_off_history, [cutB]);
});

test('55 stat_batch_timeout_halves', () => {
  const E = env();
  E.fx.rule({ tool: 'aifs_stat_batch', min_paths: 2, times: 0, error: { error: 'EXEC_TIMEOUT' } });
  const r = E.ok('inventory');
  assert.equal(r.summary.files, 12);
  const sizes = E.fx.callsOf('aifs_stat_batch').map((c) => c.args.paths.length);
  assert.deepEqual(sizes.slice(0, 12), [20, 10, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1]);
  assert.ok(Math.max(...sizes) <= 20);
});

test('56 concurrent_start_duplicate_target', () => {
  const E = env();
  E.ok('inventory'); E.ok('inventory', { full: true });
  E.fx.rule({ tool: 'aifs_write', match: 'id:root/Agent-Index-Private-uuid-1/.keep', land: true, error: { error: 'DUPLICATE_FILE', ours: 'a', others: ['b'] } });
  assert.equal(E.run('copy').reason, 'concurrent_run');
  const F = env();
  F.ok('inventory'); F.ok('inventory', { full: true });
  const other = { schema: 'space-move-progress/1', member_hash: HASH, run_nonce: 'someone-else', state: 'copying', new: { folder_id: 'x' } };
  F.fx.rule({ tool: 'aifs_write', match: '.space-move/progress.json', after: { write: { path: 'id:root/Agent-Index-Private-uuid-1/.space-move/progress.json', content: pretty(other) } } });
  const r = F.run('copy');
  assert.equal(r.reason, 'concurrent_run');
  assert.equal(F.fx.callsOf('aifs_copy').length, 0, 'nothing copied');
});

test('57 handshake_absent_created', () => {
  const E = env();
  E.fx.remove(E.fx.resolve(`/shared/members/artifacts/${HASH}/member-folder.json`).id);
  E.toSwitched();
  const w = E.fx.callsOf('aifs_write', 'member-folder.json');
  assert.equal(w.length, 1);
  assert.equal(w[0].args.if_revision, undefined);
  assert.equal(E.handshake().member_folder_id, E.newId());
  assert.equal(E.handshake().member_hash, HASH);
});

function sharedWrites(E, from) { return E.fx.state.calls.slice(from).filter((c) => c.tool === 'aifs_write' && c.args.path.startsWith('/shared/')); }

test('58 record_mismatch_stops_before_shared_writes', () => {
  const E = env();
  E.toVerified();
  E.editRec((r) => { r.id_map[E.ids.p1] = '1Q999999999999'; });
  const n = E.fx.state.calls.length;
  const r = E.run('switch');
  assert.equal(r.reason, 'record_mismatch');
  assert.equal(sharedWrites(E, n).length, 0);
  assert.equal(E.rec().shared_writes_started, false);
});

test('59 json_token_inside_string_rewritten', () => {
  const E = env();
  E.fx.addFile(E.ids.c1, 'strategy.json', pretty({ shared_path: `id:${E.OLD}/strategies/x/`, other: 'plain' }));
  E.toPrepared();
  assert.deepEqual(E.fx.json(E.newPath('clients/c1/strategy.json')), { shared_path: `id:${E.newId()}/strategies/x/`, other: 'plain' });
});

test('60 local_workspace_hits_listed', () => {
  const E = env();
  const lf = path.join(E.dir, 'members', HASH, 'profile', 'strategy.json');
  wjson(lf, { shared_path: `id:${E.OLD}/strategies/x/` });
  const before = fs.readFileSync(lf, 'utf8');
  E.toVerified();
  const r = E.ok('switch');
  assert.ok(r.member_lines.some((l) => l.startsWith(`members/${HASH}/profile/strategy.json on this computer still names your old space`)));
  assert.equal(fs.readFileSync(lf, 'utf8'), before);
});

test('61 status_lookups', () => {
  const E = env();
  assert.equal(E.ok('status').state, null);
  E.ok('inventory'); E.ok('inventory', { full: true }); E.ok('copy');
  assert.equal(E.ok('status').summary.found_via, 'target');
  const tj = path.join(E.dir, 'members', HASH, 'state', 'space-move', 'target.json');
  const saved = fs.readFileSync(tj, 'utf8');
  fs.unlinkSync(tj);
  const s2 = E.ok('status');
  assert.equal(s2.summary.found_via, 'name'); assert.equal(s2.state, 'copied');
  fs.writeFileSync(tj, saved);
  E.ok('prepare'); E.ok('regrant-plan'); E.ok('catch-up', { phase: 'pre_switch' }); E.ok('switch');
  fs.unlinkSync(tj);
  const s3 = E.ok('status', { org: { ...E.org, org_uuid: 'uuid-renamed' } });
  assert.equal(s3.summary.found_via, 'handshake'); assert.equal(s3.state, 'switched');
  assert.equal(s3.summary.post_switch_catch_up, 'pending');
  const N = env({ uuid: null });
  N.ok('inventory'); N.ok('inventory', { full: true }); N.ok('copy');
  assert.equal(N.fx.item(N.newId()).name, 'Agent-Index-Private (acme)');
  fs.unlinkSync(path.join(N.dir, 'members', HASH, 'state', 'space-move', 'target.json'));
  assert.equal(N.ok('status').summary.found_via, 'name');
});

test('62 verify_failed_recopy', () => {
  const E = env();
  E.toPrepared(); E.ok('regrant-plan');
  const nid = E.rec().copies[E.ids.h].new_id;
  E.fx.setBytes(nid, Buffer.from('hand'), false);
  E.fx.rule({ tool: 'aifs_write', match: 'handoff/h.md', times: 0, truncate: 3 });
  const r = E.run('catch-up', { phase: 'pre_switch' });
  assert.equal(r.reason, 'verify_failed');
  assert.equal(E.fx.callsOf('aifs_write', `${E.newId()}/handoff/h.md`).length, 1, 're-copied once');
  assert.ok(r.member_lines.some((l) => /handoff\/h.md didn't copy correctly/.test(l)));
  const r2 = E.run('catch-up', { phase: 'pre_switch' });
  assert.equal(r2.reason, 'verify_failed');
  assert.equal(E.fx.callsOf('aifs_write', `${E.newId()}/handoff/h.md`).length, 1, 'only once, across runs');
  // review 2: the first failure says try again; once the re-copy is used up, tell the admin
  assert.ok(r.member_lines.includes("handoff/h.md didn't copy correctly to your new space, so I haven't switched you over. Say @ai:update to try again."));
  assert.ok(r2.member_lines.includes("handoff/h.md didn't copy correctly to your new space, so I haven't switched you over. Tell your admin; your old space is unchanged."));
  assert.ok(!r2.member_lines.some((l) => /try again/.test(l)));
});

test('63 copy_failed_native_unreadable', () => {
  const E = env();
  E.fx.addFile(E.ids.l1, 'Board deck', null, { native: true, mime: NATIVE_DOC });
  E.ok('inventory'); E.ok('inventory', { full: true });
  E.fx.rule({ tool: 'aifs_copy', match: 'Board deck', times: 0, error: { error: 'ACCESS_DENIED' } });
  const r = E.run('copy');
  assert.equal(r.reason, 'copy_failed');
  assert.ok(r.member_lines.some((l) => /library\/l1\/Board deck/.test(l)));
  assert.equal(Object.keys(E.rec().copies).length, 12, 'the rest are copied');
  assert.equal(E.rec().state, 'copying');
});

test('64 pointer_no_revision', () => {
  const E = env();
  E.toVerified();
  E.fx.rule({ tool: 'aifs_stat', match: E.ptr, times: 0, revision_null: true });
  E.ok('switch');
  assert.ok(E.report().pointers_not_rewritten.some((p) => p.path === E.ptr && p.reason === 'no_revision'));
  assert.equal(E.fx.callsOf('aifs_write', E.ptr).length, 0);
});

test('65 pointer_added_mid_move_rewritten', () => {
  const E = env();
  E.toPrepared();
  const p7 = E.fx.addFolder(E.ids.projects, 'p7');
  E.fx.addFile(p7, 'project.md', '# seven\n');
  const ptr7 = `/shared/projects-index/${HASH}-seven.json`;
  E.fx.otherWrite(ptr7, pretty({ location: { folder_id: p7, item_drive_id: E.fx.orgDriveId } }));
  E.ok('regrant-plan');
  E.ok('catch-up', { phase: 'pre_switch' });
  assert.ok(E.rec().id_map[p7]);
  E.ok('switch');
  assert.deepEqual(E.fx.json(ptr7).location, { folder_id: E.rec().id_map[p7], item_drive_id: null });
});

test('66 new_item_direct_grant_pre_switch', () => {
  const E = env();
  E.toPrepared(); E.ok('regrant-plan');
  const nf = E.fx.addFile(E.ids.p1, 'shared-note.md', 'x');
  E.fx.item(nf).perms = [sd(E, ME), perm('sam@acme.com', 'writer')];
  const r = E.run('catch-up', { phase: 'pre_switch' });
  assert.equal(r.reason, 'regrant_needed');
  assert.ok(r.summary.regrant_needed.some((x) => x.path === 'projects/p1/shared-note.md' && x.recipient_hash === M.recipientHash('sam@acme.com', E.newId()) && !('recipient' in x)));
  // regrant-plan then plans a row for it
  assert.ok(E.plan().changes.some((c) => c.resource_label === 'projects/p1/shared-note.md'));
  const F = env();
  F.toSwitched();
  const nf2 = F.fx.addFile(F.ids.p1, 'later.md', 'x');
  F.fx.item(nf2).perms = [sd(F, ME), perm('sam@acme.com', 'writer')];
  const r2 = F.ok('catch-up', { phase: 'post_switch' });
  assert.ok(r2.member_lines.some((l) => l === 'projects/p1/later.md was shared with sam@acme.com in your old space; share it again in your new space if they still need it.'));
});

test('67 owner_role_mapped_to_writer', () => {
  const O = env({ backend: 'onedrive' });
  // OneDrive reports full control as role writer with Graph's role in backend_role (the real shape)
  O.fx.item(O.ids.p1).perms = [perm(ME, 'writer', { backend_role: 'owner' }), perm('pat@acme.com', 'writer', { backend_role: 'owner' })];
  O.toPrepared();
  const row = O.plan().changes.find((c) => c.recipient === 'pat@acme.com');
  assert.equal(row.role, 'writer');
  assert.equal(row.reason, 'had full control; set up as can edit');
  const out = pc.plan({ calling_task: 'apply-updates', purpose: 'Set up sharing on your moved private space', confirmer: 'owner', changes: [row],
    current: { [row.resource]: { visible: true, permissions: [perm(ME, 'owner')] } }, org: { backend: 'onedrive', all_members_group: 'all@acme.com', member_identities: [ME, 'pat@acme.com'] } });
  assert.equal(out.rows.length, 1); assert.equal(out.rows[0].role, 'writer');
});

test('68 record_mismatch_shared_folder', () => {
  const E = env();
  const sharedWithMe = E.fx.addFolder(E.fx.state.roots.member, 'someone-elses-folder');
  E.toVerified();
  E.editRec((r) => { r.id_map[E.ids.p1] = sharedWithMe; });
  const n = E.fx.state.calls.length;
  assert.equal(E.run('switch').reason, 'record_mismatch');
  assert.equal(sharedWrites(E, n).length, 0);
});

test('69 switch_already_moved', () => {
  const E = env();
  E.toVerified();
  E.fx.otherWrite(`/shared/members/artifacts/${HASH}/member-folder.json`, pretty({ member_hash: HASH, member_folder_id: '1Q888888888888', previous_folder_id: E.OLD, move: { cut_off: 'x', switched: 'y' } }));
  const n = E.fx.state.calls.length;
  assert.equal(E.run('switch').reason, 'already_moved');
  assert.equal(E.fx.state.calls.slice(n).filter((c) => c.tool === 'aifs_write' || c.tool === 'aifs_copy').length, 0);
  // two target folders: the newer run stops
  const F = env();
  F.ok('inventory'); F.ok('inventory', { full: true });
  F.fx.rule({ tool: 'aifs_write', match: '/org.json', after: { mk_older: { parent: F.fx.state.roots.member, name: 'Agent-Index-Private-uuid-1' } } });
  const r = F.run('copy');
  assert.equal(r.reason, 'concurrent_run');
  assert.equal(F.fx.callsOf('aifs_copy').length, 0);
});

test('70 pre_switch_over_conflict', () => {
  const E = env();
  E.toPrepared();
  E.fx.otherWrite(`id:${E.OLD}/handoff/h.md`, 'old space edit\n');
  E.fx.otherWrite(E.newPath('handoff/h.md'), 'collaborator edit in the new copy\n');
  E.ok('regrant-plan');
  E.ok('catch-up', { phase: 'pre_switch' });
  assert.equal(E.fx.text(E.newPath('handoff/h.md')), 'collaborator edit in the new copy\n');
  const ho = E.rec().folders[E.ids.handoff].new_id;
  const cc = E.fx.children(ho).find((c) => /^h \(conflict copy/.test(c.name));
  assert.equal(Buffer.from(cc.b64, 'base64').toString(), 'old space edit\n');
});

test('71 regrant_result_two_runs', () => {
  const E = env();
  E.fx.item(E.OLD).perms.push(perm('sam@acme.com', 'reader'));
  E.fx.item(E.ids.p1).perms = [sd(E, ME), perm('ana@acme.com', 'writer')];
  E.toPrepared();
  const plan = E.plan();
  for (const c of plan.changes) E.fx.grant(c.resource.slice(3), c.recipient, c.role);
  const f = E.resultFile(plan.changes.map((c) => ({ run_result: 'complete', rows: [{ row: 1, op: 'share', resource: c.resource, recipient: c.recipient, role: c.role, state: 'applied' }] })));
  E.ok('catch-up', { phase: 'pre_switch', regrant_result_file: f });
  const rows = E.rec().regrant.rows.map((r) => [r.run, r.n, r.recipient]);
  assert.deepEqual(rows, [[1, 1, 'sam@acme.com'], [2, 1, 'ana@acme.com']]);
  // the same file given again (a re-invocation) is not appended twice
  E.ok('catch-up', { phase: 'pre_switch', regrant_result_file: f });
  assert.equal(E.rec().regrant.rows.length, 2);
});

test('72 source_stat_before_copy', () => {
  const E = env();
  E.ok('inventory'); E.ok('inventory', { full: true });
  E.fx.rule({ tool: 'aifs_copy', match: 'handoff/h.md', before: { write: { path: `id:${E.OLD}/handoff/h.md`, content: 'landed between the stat and the copy\n' } } });
  E.ok('copy'); E.ok('prepare'); E.ok('regrant-plan');
  const c = E.rec().copies[E.ids.h];
  assert.notEqual(c.old_revision, E.fx.item(E.ids.h).revision, 'the source stat was taken before the copy');
  E.ok('catch-up', { phase: 'pre_switch' });
  assert.ok(E.rec().carried.some((k) => k.old_id === E.ids.h && k.how === 'over'));
});

// ---------------------------------------------------------------- packaging, inheritance helpers

function cli(E, mode, extra = {}, layoutDir) {
  const state = path.join(tmpdir(), 'state.json');
  E.fx.save(state);
  const af = path.join(tmpdir(), 'args.json');
  wjson(af, { ...E.args(mode, extra), exec_override: FAKE });
  const script = layoutDir ? path.join(layoutDir, 'move.js') : MOVE;
  const r = spawnSync(process.execPath, [script, af], { env: { ...process.env, AIFS_SMOVE_TEST: '1', AIFS_SMOVE_FAKE_STATE: state }, encoding: 'utf8' });
  E.fx.state = JSON.parse(fs.readFileSync(state, 'utf8'));
  return { status: r.status, out: JSON.parse(r.stdout), stderr: r.stderr };
}

test('73 runs_from_fetched_layout', () => {
  const E = env();
  const lib = path.join(E.dir, '.agent-index', 'tmp', 'lib');
  fs.mkdirSync(path.join(lib, 'member-space-move'), { recursive: true });
  fs.mkdirSync(path.join(lib, 'permission-changes'), { recursive: true });
  fs.copyFileSync(MOVE, path.join(lib, 'member-space-move', 'move.js'));
  fs.copyFileSync(path.join(__dirname, '..', 'permission-changes', 'permission-changes.js'), path.join(lib, 'permission-changes', 'permission-changes.js'));
  assert.ok(!fs.existsSync(path.join(E.dir, 'agent-index-core')));
  const r = cli(E, 'inventory', {}, path.join(lib, 'member-space-move'));
  assert.equal(r.status, 0); assert.equal(r.out.result, 'ok', r.stderr); assert.equal(r.out.summary.files, 12);
  // permission-changes.js is loaded only when needed, so a missing copy never surfaces as script_error
  fs.rmSync(path.join(lib, 'permission-changes'), { recursive: true });
  const r2 = cli(E, 'inventory', { full: true }, path.join(lib, 'member-space-move'));
  assert.equal(r2.out.result, 'ok');
  for (const f of [MOVE, FAKE, __filename]) assert.match(fs.readFileSync(f, 'utf8').trimEnd(), /\/\/ AIFS:FILE-END$/, f);
  assert.equal(fs.readFileSync(MOVE, 'utf8').split('\n')[0], '#!/usr/bin/env node');
});

test('74 unknown_site_group_not_carried', () => {
  const out = M.planRegrant({ items: [], rootId: 'R', idMap: { R: 'N' }, backend: 'onedrive', inheritance: pc.inheritance,
    perms: { root_parent: { visible: true, permissions: [] }, items: { R: { visible: true, permissions: [{ subject: 'Acme Visitors', subject_type: 'site_group', role: 'reader', inherited: null }] } } } });
  assert.equal(out.changes.length, 0);
  assert.ok(out.not_carried.find((g) => g.source === 'site_groups').subjects.some((s) => s.subject === 'Acme Visitors'));
});

test('75 unknown_person_opt_in', () => {
  const listing = { visible: true, permissions: [perm('pat@acme.com', 'writer', { inherited: null })] };
  for (const parent of [undefined, { visible: false, reason: 'not_editor', permissions: [] }]) {
    const out = M.planRegrant({ items: [], rootId: 'R', idMap: { R: 'N' }, backend: 'onedrive', inheritance: pc.inheritance, perms: { root_parent: parent || null, items: { R: listing } } });
    assert.equal(out.changes.length, 1);
    assert.equal(out.changes[0].opt_in, true, 'never a default-on share');
    assert.match(out.changes[0].reason, /I can't tell whether pat@acme.com was given this directly/);
  }
});

test('76 rename_updates_copies (extended: a renamed folder named by a pointer)', () => {
  const E = env();
  E.toPrepared();
  const oldNew = E.rec().id_map[E.ids.p1];
  E.fx.rename(E.ids.p1, 'p1-renamed');
  E.fx.rename(E.ids.doc, 'doc2.md');
  E.ok('regrant-plan');
  E.ok('catch-up', { phase: 'pre_switch' });
  const rec = E.rec();
  assert.equal(rec.copies[E.ids.doc].path, 'library/l1/doc2.md');
  assert.equal(rec.copies[E.ids.doc].new_id, E.fx.resolve(E.newPath('library/l1/doc2.md')).id);
  assert.equal(rec.folders[E.ids.p1].path, 'projects/p1-renamed');
  assert.notEqual(rec.id_map[E.ids.p1], oldNew);
  assert.equal(rec.id_map[E.ids.p1], E.fx.resolve(E.newPath('projects/p1-renamed')).id);
  const r = E.ok('switch');
  assert.equal(r.state, 'switched');
  assert.equal(E.fx.json(E.ptr).location.folder_id, rec.id_map[E.ids.p1]);
});

test('77 regrant_needed_in_switch (extended: after shared writes started)', () => {
  const E = env();
  E.toVerified();
  const nf = E.fx.addFile(E.ids.p2, 'new.md', 'x');
  E.fx.item(nf).perms = [sd(E, ME), perm('sam@acme.com', 'reader')];
  const n = E.fx.state.calls.length;
  const r = E.run('switch');
  assert.equal(r.reason, 'regrant_needed');
  const rec = E.rec();
  assert.equal(rec.state, 'regranted'); assert.equal(rec.switch_step, null);
  assert.equal(sharedWrites(E, n).length, 0);
  // extended: shared writes already started -> carried, member line, the switch goes on
  const F = env();
  F.toVerified();
  F.editRec((x) => { x.state = 'switching'; x.switch_step = 'catch_up'; x.shared_writes_started = true; x.cut_off = '2026-12-20T15:00:00.000Z'; });
  const nf2 = F.fx.addFile(F.ids.p2, 'new.md', 'x');
  F.fx.item(nf2).perms = [sd(F, ME), perm('sam@acme.com', 'reader')];
  const r2 = F.ok('switch', { continue: true });
  assert.equal(r2.state, 'switched');
  assert.ok(F.rec().copies[nf2]);
  assert.ok(r2.member_lines.some((l) => /projects\/p2\/new.md was shared with sam@acme.com/.test(l)));
});

test('78 regrant_result_later_run', () => {
  const E = env();
  E.fx.item(E.OLD).perms.push(perm('sam@acme.com', 'reader'));
  E.toPrepared();
  const c = E.plan().changes[0];
  const f1 = E.resultFile([{ run_result: 'none', rows: [{ row: 1, op: 'share', resource: c.resource, recipient: c.recipient, role: c.role, state: 'failed' }] }]);
  assert.equal(E.run('catch-up', { phase: 'pre_switch', regrant_result_file: f1 }).reason, 'regrant_incomplete');
  E.fx.grant(c.resource.slice(3), c.recipient, c.role);
  const f2 = E.resultFile([{ run_result: 'complete', rows: [{ row: 1, op: 'share', resource: c.resource, recipient: c.recipient, role: c.role, state: 'applied' }] }]);
  E.ok('catch-up', { phase: 'pre_switch', regrant_result_file: f2 });
  assert.deepEqual(E.rec().regrant.rows.map((r) => [r.run, r.state]), [[1, 'failed'], [2, 'applied']]);
});

test('79 old_adapter_catch_up', () => {
  const E = env();
  E.toSwitched();
  wjson(path.join(E.dir, 'mcp-servers', 'filesystem', 'adapter.json'), { backend_id: 'gdrive', version: '2.12.0' });
  E.fx.state.perm_shape = 'old';
  E.fx.addFile(E.ids.p3, 'added.md', 'x');
  const np = '/shared/library-index/d7-late.json';
  E.fx.otherWrite(np, pretty({ id: 'd7', folder_id: E.ids.l1, item_drive_id: E.fx.orgDriveId }));
  const r = E.ok('catch-up', { phase: 'post_switch' });
  assert.ok(r.member_lines.includes("I couldn't check who had access to projects/p3/added.md; share it in your new space if anyone still needs it."));
  assert.equal(E.fx.json(np).folder_id, E.rec().id_map[E.ids.l1]);
  // the old adapter's pre-switch modes are refused
  assert.equal(E.run('inventory').reason, 'adapter_too_old');
});

test('80 uncertain_conflict_pointer_and_handshake', () => {
  const E = env();
  E.toVerified();
  const unc = { error: 'REVISION_CONFLICT', stage: 'after_write', restored: 'uncertain', our_write_current: false, overwritten_revisions: [{ id: 'rSLIP', author: 'x' }] };
  E.fx.rule({ tool: 'aifs_write', match: E.ptr, land: false, error: unc });
  E.fx.rule({ tool: 'aifs_write', match: 'member-folder.json', land: false, error: unc });
  E.ok('switch');
  assert.equal(E.fx.json(E.ptr).location.folder_id, E.rec().id_map[E.ids.p1]);
  assert.equal(E.rec().pointer_changes.find((p) => p.path === E.ptr).state, 'done');
  assert.equal(E.handshake().move.cut_off, E.rec().cut_off);
  const others = E.report().other_saves_replaced;
  assert.ok(others.some((o) => o.path === E.ptr && o.other_revision === 'rSLIP'));
  assert.ok(others.some((o) => o.path.endsWith('member-folder.json') && o.other_revision === 'rSLIP'));
  assert.equal(E.fx.callsOf('aifs_write', E.ptr).length, 2);
});

test('81 switch_resume_after_local_write_failed (extended through Migration 1 and 2)', () => {
  const E = env();
  E.toVerified();
  const mi = path.join(E.dir, 'members', HASH, 'member-index.json');
  const good = fs.readFileSync(mi, 'utf8');
  fs.writeFileSync(mi, '{ torn');
  const r = E.run('switch');
  assert.equal(r.reason, 'local_write_failed');
  assert.equal(E.rec().state, 'switching');
  assert.equal(E.handshake().member_folder_id, E.newId());
  const cut = E.rec().cut_off;
  // another install's catch-up on the switching record
  const o = E.run('catch-up', { phase: 'other_install' });
  assert.equal(o.reason, 'switch_in_progress');
  assert.equal(E.rec().post_switch_catch_up, null);
  fs.writeFileSync(mi, good);
  const r2 = E.ok('switch');
  assert.equal(r2.state, 'switched');
  assert.equal(E.rec().cut_off, cut); assert.equal(E.rec().cut_off_history.length, 0);
  assert.equal(E.report().post_switch_catch_up, 'pending');
  E.ok('catch-up', { phase: 'post_switch' });
  assert.equal(E.report().post_switch_catch_up, 'done');
});

test('82 declined_row_supersedes_failed', () => {
  const E = env();
  E.fx.item(E.OLD).perms.push(perm('sam@acme.com', 'reader'));
  E.toPrepared();
  const c = E.plan().changes[0];
  const row = (state) => ({ row: 1, op: 'share', resource: c.resource, recipient: c.recipient, role: c.role, state });
  const f = E.resultFile([{ run_result: 'none', rows: [row('failed')] }, { run_result: 'none', rows: [row('declined')] }]);
  const r = E.ok('catch-up', { phase: 'pre_switch', regrant_result_file: f });
  assert.equal(r.state, 'verified');
});

test('83 declined_new_item_grant_not_reasked', () => {
  const E = env();
  E.toPrepared(); E.ok('regrant-plan');
  const nf = E.fx.addFile(E.ids.p1, 'x.md', 'x');
  E.fx.item(nf).perms = [sd(E, ME), perm('sam@acme.com', 'writer')];
  assert.equal(E.run('catch-up', { phase: 'pre_switch' }).reason, 'regrant_needed');
  const c = E.plan().changes.find((x) => x.resource_label === 'projects/p1/x.md');
  const f = E.resultFile([{ run_result: 'none', rows: [{ row: 1, op: 'share', resource: c.resource, recipient: c.recipient, role: c.role, state: 'declined' }] }]);
  const r = E.ok('catch-up', { phase: 'pre_switch', regrant_result_file: f });
  assert.equal(r.state, 'verified');
});

test('84 switching_record_blocks_copy', () => {
  const E = env();
  E.toVerified();
  E.editRec((x) => { x.state = 'switching'; x.switch_step = 'pointers'; });
  for (const mode of ['copy', 'prepare', 'regrant-plan']) {
    const r = E.run(mode);
    assert.equal(r.reason, 'switch_in_progress', mode);
  }
  assert.equal(E.run('catch-up', { phase: 'pre_switch' }).reason, 'switch_in_progress');
});

test('38b inventory partial resumes without continue; 55b an unreadable item stops the inventory', () => {
  const E = env();
  E.fx.rule({ sleep_ms: 60, times: 0 });
  let r; let n = 0;
  do { r = E.run('inventory', { full: true, budget_s: 2 }); n++; } while (r.result === 'partial' && n < 40);
  assert.equal(r.result, 'ok'); assert.ok(n > 1);
  assert.equal(r.summary.files, 12);
  const F = env();
  F.fx.rule({ tool: 'aifs_stat_batch', times: 0, error: { error: 'BACKEND_ERROR' } });
  F.fx.rule({ tool: 'aifs_stat', match: 'handoff/h.md', times: 0, error: { error: 'ACCESS_DENIED' } });
  const s = F.run('inventory');
  assert.equal(s.result, 'stopped'); assert.equal(s.reason, 'remote_error');
  assert.ok(s.errors.some((e) => e.path === 'handoff/h.md'));
});

// ---------------------------------------------------------------- review round 1 (85 onward)

test('85 post_switch_new_copy_stat_failed_not_overwritten (review 1)', () => {
  const E = env();
  E.toSwitched();
  E.fx.otherWrite(`id:${E.OLD}/handoff/h.md`, 'old space edit\n');
  E.fx.otherWrite(E.newPath('handoff/h.md'), 'new space edit\n');
  E.fx.rule({ tool: 'aifs_stat', match: `${E.newId()}/handoff/h.md`, error: { error: 'BACKEND_ERROR', message: 'Graph 503' } });
  const r = E.ok('catch-up', { phase: 'post_switch' });
  assert.equal(E.fx.text(E.newPath('handoff/h.md')), 'new space edit\n', 'never written unguarded on a failed stat');
  assert.equal(E.rec().post_switch_catch_up, 'pending');
  assert.ok(r.errors.some((x) => x.path === 'handoff/h.md' && x.code === 'BACKEND_ERROR'));
  assert.equal(r.summary.not_carried, 1);
});

test('86 post_switch_new_file_stat_failed_no_duplicate (review 1)', () => {
  const E = env();
  E.toSwitched();
  E.fx.addFile(E.ids.p1, 'late.md', 'old late\n');
  E.fx.otherWrite(E.newPath('projects/p1/late.md'), 'mine\n');
  E.fx.rule({ tool: 'aifs_stat', match: `${E.newId()}/projects/p1/late.md`, error: { error: 'EXEC_TIMEOUT' } });
  E.ok('catch-up', { phase: 'post_switch' });
  const p1 = E.rec().folders[E.ids.p1].new_id;
  assert.equal(E.fx.children(p1).filter((c) => c.name === 'late.md').length, 1, 'no second same-named file');
  assert.equal(E.fx.text(E.newPath('projects/p1/late.md')), 'mine\n');
  assert.equal(E.rec().post_switch_catch_up, 'pending');
});

test('87 catch_up_stat_batch_entry_failed_not_deleted (review 1)', () => {
  const fail = { tool: 'aifs_stat_batch', match: 'handoff/h.md', times: 0, entry_error: { error: 'BACKEND_ERROR' }, entry_match: 'handoff/h.md' };
  // post_switch: never recorded as deleted, the catch-up stays pending
  const E = env();
  E.toSwitched();
  E.fx.rule(fail);
  const r = E.ok('catch-up', { phase: 'post_switch' });
  assert.ok(!r.member_lines.some((l) => /handoff\/h.md was deleted/.test(l)));
  assert.ok(!E.rec().notes.some((n) => n.deleted === E.ids.h));
  assert.equal(E.rec().post_switch_catch_up, 'pending');
  assert.ok(r.errors.some((x) => x.path === 'handoff/h.md'));
  // pre_switch: stops with remote_error, never verified
  const F = env();
  F.toPrepared(); F.ok('regrant-plan');
  F.fx.rule(fail);
  const rf = F.run('catch-up', { phase: 'pre_switch' });
  assert.equal(rf.reason, 'remote_error');
  assert.notEqual(F.rec().state, 'verified');
  assert.ok(!F.rec().notes.some((n) => n.deleted === F.ids.h));
  // an entry left out of the batch is the same
  const G = env();
  G.toPrepared(); G.ok('regrant-plan');
  G.fx.rule({ tool: 'aifs_stat_batch', match: 'handoff/h.md', times: 0, entry_missing: 'handoff/h.md' });
  assert.equal(G.run('catch-up', { phase: 'pre_switch' }).reason, 'remote_error');
  // switch: stops before any shared write
  const H = env();
  H.toVerified();
  H.fx.rule(fail);
  const n = H.fx.state.calls.length;
  assert.equal(H.run('switch').reason, 'remote_error');
  assert.equal(sharedWrites(H, n).length, 0);
});

test('88 post_switch_new_file_conflict_copy_once (review 1)', () => {
  const E = env();
  E.toSwitched();
  E.fx.addFile(E.ids.p1, 'late.md', 'old late\n');
  E.fx.otherWrite(E.newPath('projects/p1/late.md'), 'mine\n');
  E.ok('catch-up', { phase: 'post_switch' });
  E.ok('catch-up', { phase: 'post_switch' });
  E.ok('catch-up', { phase: 'other_install' });
  const p1 = E.rec().folders[E.ids.p1].new_id;
  assert.equal(E.fx.children(p1).filter((c) => /^late \(conflict copy/.test(c.name)).length, 1);
  assert.equal(E.fx.text(E.newPath('projects/p1/late.md')), 'mine\n');
});

test('89 copy_adopted_after_resume_is_carried_again (review 1)', () => {
  const E = env();
  E.ok('inventory'); E.ok('inventory', { full: true });
  E.fx.rule({ tool: 'aifs_copy', match: 'handoff/h.md', land: true, error: { error: 'NOT_AUTHENTICATED', needs_auth: true } });
  assert.equal(E.run('copy').reason, 'not_signed_in');
  E.fx.setBytes(E.ids.h, Buffer.from('handoff v2\n')); // same size as v1: the resumed copy adopts it
  E.ok('copy');
  const c = E.rec().copies[E.ids.h];
  assert.equal(c.old_revision, null); assert.equal(c.old_size, null); assert.equal(c.old_modified, null);
  E.ok('prepare'); E.ok('regrant-plan');
  E.ok('catch-up', { phase: 'pre_switch' });
  assert.equal(E.fx.text(E.newPath('handoff/h.md')), 'handoff v2\n');
});

test('90 handshake_and_report_need_the_target (review 1)', () => {
  const tj = (E) => path.join(E.dir, 'members', HASH, 'state', 'space-move', 'target.json');
  // no pending pointer: the handshake still checks the record's new space first
  const E = env();
  E.fx.remove(E.fx.resolve(E.ptr).id);
  E.toVerified();
  wjson(tj(E), { new_folder_id: '1Q777777777777', org_uuid: 'uuid-1' });
  const n = E.fx.state.calls.length;
  assert.equal(E.run('switch').reason, 'record_mismatch');
  assert.equal(sharedWrites(E, n).length, 0);
  assert.equal(E.handshake().member_folder_id, E.OLD);
  // shared_writes_started is set before the handshake write
  const F = env();
  F.fx.remove(F.fx.resolve(F.ptr).id);
  F.toSwitched();
  assert.equal(F.rec().shared_writes_started, true);
  // post-switch: no report write on a mismatch
  const before = JSON.stringify(F.report());
  const good = fs.readFileSync(tj(F), 'utf8');
  wjson(tj(F), { new_folder_id: '1Q777777777777', org_uuid: 'uuid-1' });
  const m = F.fx.state.calls.length;
  assert.equal(F.run('catch-up', { phase: 'post_switch' }).reason, 'record_mismatch');
  assert.equal(sharedWrites(F, m).length, 0);
  assert.equal(JSON.stringify(F.report()), before);
  fs.writeFileSync(tj(F), good);
});

test('91 switch_regrant_result_reruns_gate (review 1)', () => {
  const E = env();
  E.fx.item(E.OLD).perms.push(perm('sam@acme.com', 'reader'));
  E.toPrepared();
  const file = E.apply(E.plan().changes);
  E.ok('catch-up', { phase: 'pre_switch', regrant_result_file: file });
  // the same file on the switch call adds nothing (applied_files) and the switch goes on
  const r0 = E.ok('switch', { regrant_result_file: file });
  assert.equal(r0.state, 'switched');
  // a new result with a failed row: the gate stops the switch before any shared write
  const F = env();
  F.fx.item(F.OLD).perms.push(perm('sam@acme.com', 'reader'));
  F.toVerified();
  const bad = F.resultFile([{ run_result: 'none', rows: [{ row: 1, op: 'share', resource: `id:${F.newId()}`, recipient: 'ana@acme.com', role: 'reader', state: 'failed' }] }]);
  const n = F.fx.state.calls.length;
  const r = F.run('switch', { regrant_result_file: bad });
  assert.equal(r.reason, 'regrant_incomplete');
  assert.equal(F.rec().state, 'regranted'); assert.equal(F.rec().switch_step, null);
  assert.equal(sharedWrites(F, n).length, 0);
  // an applied row the new space doesn't show: the sharing check stops it too
  const G = env();
  G.toVerified();
  const ghost = G.resultFile([{ run_result: 'complete', rows: [{ row: 1, op: 'share', resource: `id:${G.newId()}`, recipient: 'kim@acme.com', role: 'reader', state: 'applied' }] }]);
  assert.equal(G.run('switch', { regrant_result_file: ghost }).reason, 'regrant_incomplete');
  assert.equal(G.rec().state, 'regranted');
});

test('92 pre_switch_needs_regrant_results (review 1)', () => {
  const E = env();
  E.fx.item(E.OLD).perms.push(perm('sam@acme.com', 'reader'));
  E.toPrepared();
  const c = E.plan().changes[0];
  const r = E.run('catch-up', { phase: 'pre_switch' });
  assert.equal(r.result, 'stopped'); assert.equal(r.reason, 'not_ready'); assert.equal(r.next, 'regrant-plan');
  assert.notEqual(E.rec().state, 'verified');
  // an all-declined result is a result
  const f = E.resultFile([{ run_result: 'none', rows: [{ row: 1, op: 'share', resource: c.resource, recipient: c.recipient, role: c.role, state: 'declined' }] }]);
  assert.equal(E.ok('catch-up', { phase: 'pre_switch', regrant_result_file: f }).state, 'verified');
});

test('93 rewrite_conflict_rereads (review 1)', () => {
  const E = env();
  E.ok('inventory'); E.ok('inventory', { full: true }); E.ok('copy');
  const np = E.newPath('projects/p1/project.md');
  E.fx.rule({ tool: 'aifs_write', match: `${E.newId()}/projects/p1/project.md`, before: { write: { path: np, content: `collab ${E.ids.p1}\n` } } });
  E.ok('prepare');
  assert.equal(E.fx.text(np), `collab ${E.rec().id_map[E.ids.p1]}\n`, 'the collaborator\'s version, re-transformed');
});

test('94 rewrite_landed_unconfirmed_refreshes_revision (review 1)', () => {
  const E = env();
  E.ok('inventory'); E.ok('inventory', { full: true }); E.ok('copy');
  const np = E.newPath('projects/p1/project.md');
  E.fx.rule({ tool: 'aifs_write', match: `${E.newId()}/projects/p1/project.md`, land: true, error: { error: 'BACKEND_ERROR', message: 'timeout after send' } });
  assert.equal(E.run('prepare').reason, 'remote_error');
  E.ok('prepare');
  assert.equal(E.rec().copies[E.ids.p1md].new_revision_written, E.fx.resolve(np).revision);
  E.fx.otherWrite(`id:${E.OLD}/projects/p1/project.md`, `changed ${E.ids.p1}\n`);
  E.ok('regrant-plan');
  E.ok('catch-up', { phase: 'pre_switch' });
  assert.equal(E.fx.text(np), `changed ${E.rec().id_map[E.ids.p1]}\n`, 'carried over, not as a conflict copy');
});

test('95 checkpoint_on_stop (review 1)', () => {
  const E = env();
  E.ok('inventory'); E.ok('inventory', { full: true });
  E.fx.rule({ tool: 'aifs_write', match: 'cx-studio/inst/.keep', times: 0, error: { error: 'ACCESS_DENIED' } });
  const r = E.run('copy');
  assert.equal(r.reason, 'remote_error');
  assert.ok(Object.keys(E.rec().folders).length >= 7, 'the folders made before the stop are recorded');
});

test('96 verify_accepts_new_copy_edit and clears recopied (review 1)', () => {
  const E = env();
  E.toPrepared(); E.ok('regrant-plan');
  E.fx.otherWrite(E.newPath('handoff/h.md'), 'collaborator edit, longer than before\n');
  const n = E.fx.callsOf('aifs_write', `${E.newId()}/handoff/h.md`).length;
  const r = E.ok('catch-up', { phase: 'pre_switch' });
  assert.equal(r.state, 'verified');
  assert.equal(E.fx.text(E.newPath('handoff/h.md')), 'collaborator edit, longer than before\n');
  assert.equal(E.fx.callsOf('aifs_write', `${E.newId()}/handoff/h.md`).length, n, 'not re-copied over the edit');
  assert.equal(E.rec().copies[E.ids.h].expected_size, null);
  // a one-time re-copy that fixes the size: verified, and the mark is cleared
  const F = env();
  F.toPrepared(); F.ok('regrant-plan');
  F.fx.setBytes(F.rec().copies[F.ids.h].new_id, Buffer.from('hand'), false);
  F.ok('catch-up', { phase: 'pre_switch' });
  assert.deepEqual(F.rec().verify.recopied, []);
});

test('97 record_claimed_before_any_write (review 1)', () => {
  const E = env();
  E.ok('inventory'); E.ok('inventory', { full: true }); E.ok('copy');
  E.fx.rule({ tool: 'aifs_write', match: '.space-move/progress.json', error: { error: 'REVISION_CONFLICT', stage: 'before_write' } });
  const n = E.fx.state.calls.length;
  assert.equal(E.run('prepare').reason, 'concurrent_run');
  assert.equal(E.fx.state.calls.slice(n).filter((c) => c.tool === 'aifs_write' && !c.args.path.includes('.space-move/')).length, 0);
});

test('98 conflict_copy_skipped_when_bytes_already_there (review 1)', () => {
  const E = env();
  E.toSwitched();
  E.fx.otherWrite(`id:${E.OLD}/handoff/h.md`, 'same edit\n');
  E.fx.otherWrite(E.newPath('handoff/h.md'), 'same edit\n'); // another run already carried it
  const r = E.ok('catch-up', { phase: 'post_switch' });
  const ho = E.rec().folders[E.ids.handoff].new_id;
  assert.equal(E.fx.children(ho).filter((c) => /conflict copy/.test(c.name)).length, 0);
  assert.equal(r.summary.conflict_copies, 0);
  assert.ok(E.rec().carried.some((k) => k.old_id === E.ids.h && k.how === 'over'));
  assert.equal(E.rec().copies[E.ids.h].new_revision_written, E.fx.resolve(E.newPath('handoff/h.md')).revision);
});

test('99 onedrive_full_control_detected (review 1)', () => {
  for (const br of ['owner', 'sp.full control', 'write,SP.Full Control']) {
    const out = M.planRegrant({ items: [], rootId: 'R', idMap: { R: 'N' }, backend: 'onedrive', inheritance: pc.inheritance,
      perms: { root_parent: { visible: true, permissions: [perm('x@acme.com', 'writer')] }, items: { R: { visible: true, permissions: [perm('pat@acme.com', 'writer', { backend_role: br, inherited: null })] } } } });
    assert.equal(out.changes.length, 1, br);
    assert.equal(out.changes[0].role, 'writer');
    assert.equal(out.changes[0].reason, 'had full control; set up as can edit', br);
  }
});

test('100 subject_without_address_not_a_row (review 1)', () => {
  const O = env({ backend: 'onedrive' });
  O.fx.item(O.OLD).perms = [perm(ME, 'writer', { backend_role: 'write', inherited: true, inherited_from_id: O.fx.state.roots.org, inherited_from_drive_id: O.fx.orgDriveId, inherited_via: 'folder' }),
    perm('sam@acme.com', 'reader', { backend_role: 'read', inherited: null })];
  O.fx.item(O.ids.p1).perms = [perm(ME, 'writer', { backend_role: 'write', inherited: true, inherited_via: 'folder' }),
    perm('Pat Smith', 'writer', { backend_role: 'write', inherited: null })];
  O.toPrepared();
  const plan = O.plan();
  assert.ok(!plan.changes.some((c) => c.recipient === 'Pat Smith'));
  assert.ok(plan.not_carried.find((g) => g.source === 'unknown_source').subjects.some((s) => s.subject === 'Pat Smith'));
  // the change list goes through the procedure's validation
  const current = Object.fromEntries(plan.changes.map((c) => [c.resource, { visible: true, permissions: [perm(ME, 'writer', { backend_role: 'owner' })] }]));
  const out = pc.plan({ calling_task: 'apply-updates', purpose: 'p', confirmer: 'owner', changes: plan.changes, current,
    org: { backend: 'onedrive', all_members_group: 'all@acme.com', member_identities: [ME, 'sam@acme.com'] } });
  assert.equal(out.rows.length, plan.changes.length);
  // a new item shared with an unaddressable subject: a line, never a regrant_needed row
  const F = env({ backend: 'onedrive' });
  F.toPrepared(); F.ok('regrant-plan');
  const nf = F.fx.addFile(F.ids.p1, 'n.md', 'x');
  F.fx.item(nf).perms = [perm(ME, 'writer', { backend_role: 'write', inherited: true, inherited_via: 'folder' }), perm('i:0#.f|membership|pat', 'writer', { backend_role: 'write', inherited: null })];
  const r = F.ok('catch-up', { phase: 'pre_switch' });
  assert.equal(r.state, 'verified');
  assert.ok(r.member_lines.some((l) => l.startsWith('projects/p1/n.md was shared with i:0#.f|membership|pat')));
});

test('101 not_authenticated_network_is_remote_error (review 1)', () => {
  const E = env();
  E.ok('inventory'); E.ok('inventory', { full: true });
  E.fx.rule({ tool: 'aifs_copy', nth: 2, error: { error: 'NOT_AUTHENTICATED', needs_auth: false, reason: 'network_error', message: 'getaddrinfo ENOTFOUND' } });
  const r = E.run('copy');
  assert.equal(r.reason, 'remote_error'); assert.equal(r.detail, 'network_error');
  const F = env();
  F.ok('inventory'); F.ok('inventory', { full: true });
  F.fx.rule({ tool: 'aifs_copy', error: { error: 'NOT_AUTHENTICATED', reason: 'credential_lock_busy' } });
  assert.equal(F.run('copy').reason, 'remote_error');
});

test('102 switch_cut_off_never_stale (review 1)', () => {
  const STALE = '2026-01-01T00:00:00.000Z';
  const E = env();
  E.toVerified();
  E.editRec((x) => { x.cut_off = STALE; });
  E.fx.rule({ tool: 'aifs_stat', match: '.space-move/progress.json', nth: 2, error: { error: 'BACKEND_ERROR' } });
  assert.equal(E.run('switch').reason, 'remote_error');
  assert.equal(E.rec().cut_off, null);
  assert.ok(E.rec().cut_off_history.includes(STALE));
  E.ok('switch', { continue: true });
  assert.ok(E.rec().cut_off && E.rec().cut_off !== STALE);
  assert.equal(E.handshake().move.cut_off, E.rec().cut_off);
});

test('103 rules_unavailable_before_any_write (review 1)', () => {
  const E = env();
  E.toSwitched();
  E.fx.addFile(E.ids.p1, 'late.md', 'x');
  const lib = path.join(E.dir, '.agent-index', 'tmp', 'lib');
  fs.mkdirSync(path.join(lib, 'member-space-move'), { recursive: true });
  fs.copyFileSync(MOVE, path.join(lib, 'member-space-move', 'move.js'));
  const n = E.fx.state.calls.length;
  const r = cli(E, 'catch-up', { phase: 'post_switch' }, path.join(lib, 'member-space-move'));
  assert.equal(r.out.reason, 'rules_unavailable');
  assert.equal(E.fx.state.calls.slice(n).filter((c) => c.tool === 'aifs_write' || c.tool === 'aifs_copy').length, 0);
});

test('104 verify_problems_hold_no_names (review 1)', () => {
  const E = env();
  E.fx.item(E.OLD).perms.push(perm('sam@acme.com', 'reader'));
  E.toPrepared();
  const file = E.apply(E.plan().changes);
  E.fx.grant(E.newId(), 'eve@acme.com', 'writer');
  const r = E.run('catch-up', { phase: 'pre_switch', regrant_result_file: file });
  assert.equal(r.reason, 'sharing_extra');
  const v = E.rec().verify;
  assert.ok(v.problems.length && v.problems.every((p) => !('who' in p) && p.kind === 'sharing_extra'));
  assert.ok(!JSON.stringify(v).includes('eve@acme.com'));
  assert.ok(r.member_lines.some((l) => l.includes('eve@acme.com')), 'the member line still names them');
});

test('105 onedrive_library_root_is_shared_drive (review 1)', () => {
  const ent = (from) => ({ subject: 'bill@acme.com', subject_type: 'user', role: 'writer', backend_role: 'write', inherited: true, inherited_from: 'id:' + from,
    inherited_from_id: from, inherited_from_drive_id: 'b!org', inherited_via: 'folder' });
  // the space sits in the library root: the root parent is the drive root
  const a = M.planRegrant({ items: [], rootId: 'R', idMap: { R: 'N' }, backend: 'onedrive', orgDriveId: 'b!org', inheritance: pc.inheritance,
    perms: { root_parent: { visible: true, item_id: 'LIBROOT', parent: null, permissions: [] }, items: { R: { visible: true, parent: { id: 'LIBROOT', drive_id: 'b!org' }, permissions: [ent('LIBROOT')] } } } });
  assert.ok(a.not_carried.find((g) => g.source === 'shared_drive').subjects.some((s) => s.subject === 'bill@acme.com'));
  // deeper: the drive root named by the caller
  const b = M.planRegrant({ items: [], rootId: 'R', idMap: { R: 'N' }, backend: 'onedrive', orgDriveId: 'b!org', driveRootId: 'LIBROOT', inheritance: pc.inheritance,
    perms: { root_parent: { visible: true, item_id: 'SPACES', parent: { id: 'LIBROOT' }, permissions: [] }, items: { R: { visible: true, parent: { id: 'SPACES', drive_id: 'b!org' }, permissions: [ent('LIBROOT')] } } } });
  assert.ok(b.not_carried.some((g) => g.source === 'shared_drive'));
  assert.ok(!b.not_carried.some((g) => g.source === 'parent_folder'));
});

test('106 in_item_rewrites_record_old_ids (review 1)', () => {
  const E = env();
  E.toPrepared();
  const rec = E.rec();
  assert.deepEqual(rec.in_item_rewrites['projects/p1/project.md'].old_ids, [E.ids.p1]);
  assert.deepEqual(rec.in_item_rewrites['cx-studio/inst/instance.json'].old_ids, [E.ids.inst]);
});

// ---------------------------------------------------------------- review 2

const LINE_BEFORE = "Something in your move's record doesn't match your new space, so I've stopped the move before switching you over. You're still using your old space and nothing has been deleted; some of your org's links may already open the new space. Tell your admin.";
const LINE_AFTER = "Something in your move's record doesn't match your new space, so I've stopped before changing anything more in your org's shared lists. Your move is done and you're using your new space. Tell your admin.";
const recWrites = (E) => E.fx.callsOf('aifs_write', '.space-move/progress.json').length;

test('107 switch_other_org_before_claim (review 2)', () => {
  const E = env();
  E.toVerified();
  E.fx.otherWrite(`id:${E.OLD}/org.json`, JSON.stringify({ org_uuid: 'uuid-OTHER', org_id: 'other' }));
  const n = recWrites(E);
  const r = E.run('switch');
  assert.equal(r.reason, 'other_org');
  assert.equal(E.rec().state, 'verified');
  assert.equal(E.rec().switch_step, null);
  assert.equal(recWrites(E), n, 'the record is not written');
});

test('108 resumed_copy_size_differs_overwritten_in_place (review 2)', () => {
  for (const backend of ['gdrive', 'onedrive']) {
    const E = env({ backend });
    E.ok('inventory'); E.ok('inventory', { full: true });
    E.fx.setBytes(E.ids.h, Buffer.from('handoff v1.5\n')); // changed size after the inventory
    E.fx.rule({ tool: 'aifs_copy', match: 'handoff/h.md', land: true, error: { error: 'NOT_AUTHENTICATED', needs_auth: true } });
    assert.equal(E.run('copy').reason, 'not_signed_in', backend);
    E.fx.setBytes(E.ids.h, Buffer.from('handoff v2, now longer\n')); // and again before the resume
    E.ok('copy');
    const ho = E.fx.resolve(E.newPath('handoff')).id;
    assert.equal(E.fx.children(ho).filter((c) => c.name === 'h.md').length, 1, `${backend}: no second same-named file`);
    assert.equal(E.fx.text(E.newPath('handoff/h.md')), 'handoff v2, now longer\n', `${backend}: the current source bytes`);
    const c = E.rec().copies[E.ids.h];
    assert.equal(c.old_revision, E.fx.item(E.ids.h).revision, backend);
    assert.equal(c.expected_size, 'handoff v2, now longer\n'.length, backend);
    const w = E.fx.callsOf('aifs_write', `${E.newId()}/handoff/h.md`).at(-1);
    assert.ok(w && w.args.if_revision, `${backend}: a guarded write`);
  }
});

test('109 native_adopted_on_resume_records_source_modified (review 2 nit)', () => {
  const E = env();
  const nat = E.fx.addFile(E.ids.l1, 'Plan', null, { native: true, mime: NATIVE_DOC });
  E.ok('inventory'); E.ok('inventory', { full: true });
  E.fx.rule({ tool: 'aifs_copy', match: 'library/l1/Plan', land: true, error: { error: 'NOT_AUTHENTICATED', needs_auth: true } });
  assert.equal(E.run('copy').reason, 'not_signed_in');
  E.ok('copy');
  assert.equal(E.rec().copies[nat].old_modified, E.fx.item(nat).modified, 'known current: the source was not changed after the copy');
  E.ok('prepare'); E.ok('regrant-plan');
  E.ok('catch-up', { phase: 'pre_switch' });
  assert.ok(!E.rec().carried.some((k) => k.old_id === nat), 'no "(updated in old space)" copy');
  // changed after the interrupted copy: not adopted as current, so it is carried again
  const F = env();
  const nat2 = F.fx.addFile(F.ids.l1, 'Plan', null, { native: true, mime: NATIVE_DOC });
  F.ok('inventory'); F.ok('inventory', { full: true });
  F.fx.rule({ tool: 'aifs_copy', match: 'library/l1/Plan', land: true, error: { error: 'NOT_AUTHENTICATED', needs_auth: true } });
  assert.equal(F.run('copy').reason, 'not_signed_in');
  F.fx.touchNative(nat2);
  F.ok('copy');
  assert.equal(F.rec().copies[nat2].old_modified, null);
  F.ok('prepare'); F.ok('regrant-plan');
  F.ok('catch-up', { phase: 'pre_switch' });
  assert.ok(F.rec().carried.some((k) => k.old_id === nat2 && k.how === 'native_beside'));
});

test('110 regrant_results_gate_needs_every_planned_row (review 2)', () => {
  // (a) a declined folder row, then a second-table plan that is never applied
  const E = env();
  E.fx.item(E.OLD).perms.push(perm('sam@acme.com', 'reader'));
  E.fx.item(E.ids.p1).perms = [sd(E, ME), perm('sam@acme.com', 'reader')];
  E.fx.item(E.ids.h).perms = [sd(E, ME), perm('sam@acme.com', 'reader')];
  E.toPrepared();
  const base = E.plan();
  const declined = E.apply(base.changes, { decline: [1] });
  const second = E.plan({ declined_rows: [1] });
  assert.equal(second.changes.length, 2);
  const r = E.run('catch-up', { phase: 'pre_switch', regrant_result_file: declined });
  assert.equal(r.reason, 'not_ready'); assert.equal(r.next, 'regrant-plan'); assert.equal(r.detail, 'regrant_results_missing');
  assert.deepEqual(r.summary, { planned_changes: 2, without_result: 2 });
  assert.notEqual(E.rec().state, 'verified');
  const file = E.apply(second.changes);
  assert.equal(E.ok('catch-up', { phase: 'pre_switch', regrant_result_file: file }).state, 'verified');
  // a re-plan needs a new verify
  E.plan({ declined_rows: [1] });
  assert.equal(E.rec().state, 'regranted');
  assert.equal(E.ok('catch-up', { phase: 'pre_switch' }).state, 'verified', 'every row of the re-plan already has a result');
  // (b) regrant-plan never ran
  const F = env();
  F.toPrepared();
  const rf = F.run('catch-up', { phase: 'pre_switch' });
  assert.equal(rf.reason, 'not_ready'); assert.equal(rf.detail, 'regrant_results_missing');
  assert.deepEqual(rf.summary, { planned_changes: null, without_result: null });
  assert.equal(F.rec().state, 'prepared');
});

test('111 switch_gate_reruns_after_budget_stop (review 2)', () => {
  const E = env();
  E.toVerified();
  const ghost = E.resultFile([{ run_result: 'complete', rows: [{ row: 1, op: 'share', resource: `id:${E.newId()}`, recipient: 'kim@acme.com', role: 'reader', state: 'applied' }] }]);
  E.fx.rule({ tool: 'aifs_get_permissions', sleep_ms: 1600 });
  const r = E.run('switch', { regrant_result_file: ghost, budget_s: 2 });
  assert.equal(r.result, 'partial');
  assert.equal(E.rec().regrant.gate_pending, true);
  const n = E.fx.state.calls.length;
  const r2 = E.run('switch', { continue: true, regrant_result_file: ghost });
  assert.equal(r2.reason, 'regrant_incomplete');
  assert.equal(E.rec().state, 'regranted');
  assert.equal(sharedWrites(E, n).length, 0);
});

test('112 resumed_copy_claims_the_record (review 2)', () => {
  const E = env();
  E.ok('inventory'); E.ok('inventory', { full: true });
  E.fx.rule({ tool: 'aifs_copy', match: 'handoff/h.md', error: { error: 'NOT_AUTHENTICATED', needs_auth: true } });
  assert.equal(E.run('copy').reason, 'not_signed_in');
  E.fx.rule({ tool: 'aifs_write', match: '.space-move/progress.json', error: { error: 'REVISION_CONFLICT', stage: 'before_write' } });
  const n = E.fx.state.calls.length;
  assert.equal(E.run('copy').reason, 'concurrent_run');
  assert.equal(E.fx.state.calls.slice(n).filter((c) => (c.tool === 'aifs_write' || c.tool === 'aifs_copy') && !String(c.args.path || c.args.destination).includes('.space-move/')).length, 0);
});

test('113 record_mismatch_lines_before_and_after_the_handshake (review 2)', () => {
  // before: a pending pointer whose id doesn't check out (switch step pointers)
  const E = env();
  E.toVerified();
  E.editRec((r) => { r.id_map[E.ids.p1] = '1Q999999999999'; });
  const r = E.run('switch');
  assert.equal(r.reason, 'record_mismatch');
  assert.ok(r.member_lines.includes(LINE_BEFORE)); assert.ok(!r.member_lines.includes(LINE_AFTER));
  // before: the handshake step
  const tj = (X) => path.join(X.dir, 'members', HASH, 'state', 'space-move', 'target.json');
  const F = env();
  F.fx.remove(F.fx.resolve(F.ptr).id);
  F.toVerified();
  wjson(tj(F), { new_folder_id: '1Q777777777777', org_uuid: 'uuid-1' });
  assert.ok(F.run('switch').member_lines.includes(LINE_BEFORE));
  // after: post_switch and other_install
  const G = env();
  G.toSwitched();
  wjson(tj(G), { new_folder_id: '1Q777777777777', org_uuid: 'uuid-1' });
  for (const phase of ['post_switch', 'other_install']) {
    const g = G.run('catch-up', { phase });
    assert.equal(g.reason, 'record_mismatch', phase);
    assert.ok(g.member_lines.includes(LINE_AFTER), phase); assert.ok(!g.member_lines.includes(LINE_BEFORE), phase);
  }
  // after: the switch's report step
  const H = env();
  H.toVerified();
  H.editRec((x) => { x.state = 'switching'; x.switch_step = 'report'; x.shared_writes_started = true; x.cut_off = '2026-12-20T15:00:00.000Z'; });
  wjson(tj(H), { new_folder_id: '1Q777777777777', org_uuid: 'uuid-1' });
  const h = H.run('switch', { continue: true });
  assert.equal(h.reason, 'record_mismatch');
  assert.ok(h.member_lines.includes(LINE_AFTER));
});

// ---------------------------------------------------------------- review round 3 (114 onward)

test('114 pre_switch_catch_up_never_overwrites_an_unrecorded_file (review 3)', () => {
  // a collaborator's file at the path (after the re-grant): a different size, then the same size
  for (const theirs of ['a collaborator wrote this, longer\n', 'collab!!\n']) {
    const E = env();
    E.toPrepared(); E.plan();
    E.fx.addFile(E.ids.p1, 'late.md', 'old late\n');
    E.fx.otherWrite(E.newPath('projects/p1/late.md'), theirs);
    const r = E.ok('catch-up', { phase: 'pre_switch' });
    assert.equal(E.fx.text(E.newPath('projects/p1/late.md')), theirs, 'the collaborator\'s file is unchanged');
    const p1 = E.rec().folders[E.ids.p1].new_id;
    const cc = E.fx.children(p1).filter((c) => /^late \(conflict copy/.test(c.name));
    assert.equal(cc.length, 1, 'a conflict copy beside it');
    assert.equal(Buffer.from(cc[0].b64, 'base64').toString('utf8'), 'old late\n');
    // a new item: the "is new" wording (review 4), not "changed in both places"
    assert.ok(r.member_lines.some((l) => l.startsWith('projects/p1/late.md is new in your old space, and your new space already has a file with that name')));
    assert.ok(!r.member_lines.some((l) => /changed in both places/.test(l)));
    E.ok('switch');
    assert.equal(E.fx.text(E.newPath('projects/p1/late.md')), theirs, 'not overwritten by the switch catch-up either');
    assert.equal(E.fx.children(p1).filter((c) => /^late \(conflict copy/.test(c.name)).length, 1);
  }
  // an earlier run's raw copy (links not yet rewritten) is adopted and rewritten, no conflict copy
  const F = env();
  F.toPrepared(); F.plan();
  const raw = `see id:${F.ids.p1}\n`;
  const lid = F.fx.addFile(F.ids.p1, 'late.md', raw);
  F.fx.otherWrite(F.newPath('projects/p1/late.md'), raw);
  F.ok('catch-up', { phase: 'pre_switch' });
  const np1 = F.rec().folders[F.ids.p1].new_id;
  assert.equal(F.fx.text(F.newPath('projects/p1/late.md')), `see id:${np1}\n`);
  assert.ok(!F.fx.children(np1).some((c) => /conflict copy/.test(c.name)));
  assert.ok(F.rec().copies[lid]);
  // a native file: copied beside, never adopted
  const G = env();
  G.toPrepared(); G.plan();
  const nat = G.fx.addFile(G.ids.l1, 'Plan', null, { native: true, mime: NATIVE_DOC });
  G.fx.otherWrite(G.newPath('library/l1/Plan'), 'theirs\n');
  G.ok('catch-up', { phase: 'pre_switch' });
  assert.equal(G.fx.text(G.newPath('library/l1/Plan')), 'theirs\n');
  assert.ok(G.rec().carried.some((k) => k.old_id === nat && k.how === 'native_beside'));
  assert.ok(!G.rec().copies[nat], 'never adopted');
});

test('115 verify_transient_stat_failure_no_recopy (review 3)', () => {
  // (a) the batch entry fails, the single stat shows the copy is fine: nothing re-copied
  const E = env();
  E.toPrepared(); E.plan();
  const np = `${E.newId()}/handoff/h.md`;
  E.fx.rule({ tool: 'aifs_stat_batch', match: np, entry_error: { error: 'BACKEND_ERROR' }, entry_match: np });
  const n = E.fx.state.calls.length;
  assert.equal(E.ok('catch-up', { phase: 'pre_switch' }).state, 'verified');
  assert.equal(E.fx.state.calls.slice(n).filter((c) => c.tool === 'aifs_write' && c.args.path.includes(np)).length, 0);
  // (b) the single stat fails too: try again, the one re-copy isn't used, never "tell your admin"
  const F = env();
  F.toPrepared(); F.plan();
  const fp = `${F.newId()}/handoff/h.md`;
  for (let i = 0; i < 2; i++) {
    F.fx.rule({ tool: 'aifs_stat_batch', match: fp, entry_error: { error: 'BACKEND_ERROR' }, entry_match: fp });
    F.fx.rule({ tool: 'aifs_stat', match: fp, error: { error: 'BACKEND_ERROR' } });
    const r = F.run('catch-up', { phase: 'pre_switch' });
    assert.equal(r.reason, 'verify_failed');
    assert.deepEqual(F.rec().verify.recopied, []);
    assert.ok(r.member_lines.some((l) => l.includes('handoff/h.md') && /try again/.test(l)));
    assert.ok(!r.member_lines.some((l) => /Tell your admin/.test(l)));
  }
  assert.equal(F.ok('catch-up', { phase: 'pre_switch' }).state, 'verified');
});

test('116 free_name_stat_failure_carries_nothing (review 3)', () => {
  const E = env();
  E.toSwitched();
  E.fx.addFile(E.ids.p1, 'late.md', 'old late\n');
  E.fx.otherWrite(E.newPath('projects/p1/late.md'), 'mine\n');
  E.fx.rule({ tool: 'aifs_stat', match: 'late (conflict copy', times: 0, error: { error: 'BACKEND_ERROR' } });
  const r = E.ok('catch-up', { phase: 'post_switch' });
  const p1 = E.rec().folders[E.ids.p1].new_id;
  assert.ok(!E.fx.children(p1).some((c) => /conflict copy/.test(c.name)), 'nothing written under a name not known to be free');
  assert.equal(r.summary.not_carried, 1);
  assert.ok(r.member_lines.some((l) => /I couldn't carry projects\/p1\/late.md/.test(l)));
});

test('117 switch_gate_after_shared_writes_says_finished (review 3)', () => {
  const E = env();
  E.toVerified();
  const ghost = E.resultFile([{ run_result: 'complete', rows: [{ row: 1, op: 'share', resource: `id:${E.newId()}`, recipient: 'kim@acme.com', role: 'reader', state: 'applied' }] }]);
  E.editRec((x) => { x.state = 'switching'; x.switch_step = 'catch_up'; x.shared_writes_started = true; x.cut_off = '2026-12-20T15:00:00.000Z'; });
  const r = E.run('switch', { continue: true, regrant_result_file: ghost });
  assert.equal(r.result, 'ok'); assert.equal(E.rec().state, 'switched');
  assert.ok(r.member_lines.includes("Some sharing changes you confirmed aren't in place on your new space; your switch was already under way, so I finished it. Share those items again if people still need them."));
  assert.ok(!r.member_lines.some((l) => /I haven't switched you/.test(l)));
});

test('118 post_switch_status_reset_from_done (review 3)', () => {
  const E = env();
  const status = () => JSON.parse(fs.readFileSync(path.join(E.dir, 'members', HASH, 'state', 'space-move', 'status.json'), 'utf8'));
  E.toSwitched();
  E.ok('catch-up', { phase: 'post_switch' });
  assert.equal(status().post_switch_catch_up, 'done');
  E.fx.addFile(E.ids.p1, 'late.md', 'old late\n');
  E.fx.rule({ tool: 'aifs_stat', match: `${E.newId()}/projects/p1/late.md`, error: { error: 'EXEC_TIMEOUT' } });
  const r = E.ok('catch-up', { phase: 'other_install' });
  assert.equal(r.summary.not_carried, 1);
  assert.equal(E.rec().post_switch_catch_up, 'pending');
  assert.equal(status().post_switch_catch_up, 'pending');
  assert.equal(E.report().post_switch_catch_up, 'pending');
});

test('119 sharing_unreadable_has_a_member_line (review 3)', () => {
  const E = env();
  E.toPrepared(); E.plan();
  // the new space's own folder only (not its children)
  E.fx.rule({ tool: 'aifs_get_permissions', exact: `id:${E.newId()}`, error: { error: 'BACKEND_ERROR' }, times: 0 });
  const r = E.run('catch-up', { phase: 'pre_switch' });
  assert.equal(r.reason, 'regrant_incomplete');
  assert.ok(r.member_lines.includes("I couldn't read the sharing on (your new space) in your new space, so I haven't switched you. Say @ai:update to try again."));
});

// ---------------------------------------------------------------- review round 4 (120 onward)

const stateFile = (X, name) => path.join(X.dir, 'members', HASH, 'state', 'space-move', name);

test('120 onedrive_new_item_sharing_without_local_permissions (review 4 M1)', () => {
  // OneDrive's direct grant on the item itself is inherited: null; telling it needs the parent's listing
  const direct = (s) => perm(s, 'writer', { backend_role: 'write', inherited: null });
  const mine = perm(ME, 'writer', { backend_role: 'write', inherited: true, inherited_via: 'folder', inherited_from_id: 'LIBROOT0000000' });
  // (a) pre_switch resumed on a second computer: regrant-plan ran on the first, no permissions.json here
  const O = env({ backend: 'onedrive' });
  O.toPrepared(); O.plan();
  fs.rmSync(stateFile(O, 'permissions.json'));
  const nf = O.fx.addFile(O.ids.p1, 'shared-note.md', 'x');
  O.fx.item(nf).perms = [mine, direct('ann@acme.com')];
  const r = O.run('catch-up', { phase: 'pre_switch' });
  assert.equal(r.reason, 'regrant_needed');
  assert.ok(r.summary.regrant_needed.some((x) => x.path === 'projects/p1/shared-note.md' && x.recipient_hash === M.recipientHash('ann@acme.com', O.newId()) && !x.unknown));
  assert.ok(O.plan().changes.some((c) => c.resource_label === 'projects/p1/shared-note.md' && c.recipient === 'ann@acme.com'));
  // (b) the parent's sharing can't be seen: still regrant_needed, as an opt-in row
  const P = env({ backend: 'onedrive' });
  P.toPrepared(); P.plan();
  fs.rmSync(stateFile(P, 'permissions.json'));
  P.fx.item(P.ids.p1).hidden = true;
  const nf2 = P.fx.addFile(P.ids.p1, 'shared-note.md', 'x');
  P.fx.item(nf2).perms = [mine, direct('ann@acme.com')];
  const r2 = P.run('catch-up', { phase: 'pre_switch' });
  assert.equal(r2.reason, 'regrant_needed');
  assert.ok(r2.summary.regrant_needed.some((x) => x.path === 'projects/p1/shared-note.md' && x.recipient_hash === M.recipientHash('ann@acme.com', P.newId()) && x.unknown === true));
  assert.ok(P.plan().changes.some((c) => c.resource_label === 'projects/p1/shared-note.md' && c.recipient === 'ann@acme.com' && c.opt_in === true));
  // (c) other_install, same setup: the member is told
  const Q = env({ backend: 'onedrive' });
  Q.toSwitched();
  fs.rmSync(stateFile(Q, 'permissions.json'));
  const nf3 = Q.fx.addFile(Q.ids.p1, 'later.md', 'x');
  Q.fx.item(nf3).perms = [mine, direct('ann@acme.com')];
  const r3 = Q.ok('catch-up', { phase: 'other_install' });
  assert.ok(r3.member_lines.includes('projects/p1/later.md was shared with ann@acme.com in your old space; share it again in your new space if they still need it.'));
  // (d) other_install with the parent's sharing hidden: "I can't tell"
  const S = env({ backend: 'onedrive' });
  S.toSwitched();
  fs.rmSync(stateFile(S, 'permissions.json'));
  S.fx.item(S.ids.p1).hidden = true;
  const nf4 = S.fx.addFile(S.ids.p1, 'later.md', 'x');
  S.fx.item(nf4).perms = [mine, direct('ann@acme.com')];
  const r4 = S.ok('catch-up', { phase: 'other_install' });
  assert.ok(r4.member_lines.includes("I can't tell whether ann@acme.com was given projects/p1/later.md directly; share it again in your new space if they still need it."));
});

test('121 conflict_and_native_beside_check_sharing_and_moves (review 4 S1)', () => {
  const E = env();
  E.toSwitched();
  const nf = E.fx.addFile(E.ids.p1, 'late.md', 'old late\n');
  E.fx.item(nf).perms = [sd(E, ME), perm('sam@acme.com', 'writer')];
  E.fx.otherWrite(E.newPath('projects/p1/late.md'), 'mine\n');
  const nat = E.fx.addFile(E.ids.l1, 'Plan', null, { native: true, mime: NATIVE_DOC });
  E.fx.item(nat).perms = [sd(E, ME), perm('kim@acme.com', 'reader')];
  E.fx.otherWrite(E.newPath('library/l1/Plan'), 'theirs\n');
  E.fx.rename(E.ids.h, 'h2.md');
  E.fx.otherWrite(E.newPath('handoff/h2.md'), 'someone else\n');
  const r = E.ok('catch-up', { phase: 'post_switch' });
  const L = r.member_lines;
  assert.ok(L.some((l) => l.startsWith('projects/p1/late.md is new in your old space, and your new space already has a file with that name, so I saved the old space\'s version beside it as "projects/p1/late (conflict copy')));
  assert.ok(L.includes('projects/p1/late.md was shared with sam@acme.com in your old space; share it again in your new space if they still need it.'));
  assert.ok(L.includes('library/l1/Plan was shared with kim@acme.com in your old space; share it again in your new space if they still need it.'));
  assert.ok(L.includes('handoff/h.md was moved to handoff/h2.md in your old space during the move; your new space has both.'));
  // before the switch the copy beside isn't in rec.copies: its sharing is told, never a regrant row
  const F = env();
  F.toPrepared(); F.plan();
  const nf2 = F.fx.addFile(F.ids.p1, 'late.md', 'old late\n');
  F.fx.item(nf2).perms = [sd(F, ME), perm('sam@acme.com', 'writer')];
  F.fx.otherWrite(F.newPath('projects/p1/late.md'), 'mine\n');
  const r2 = F.ok('catch-up', { phase: 'pre_switch' });
  assert.equal(r2.state, 'verified');
  assert.ok(r2.member_lines.includes('projects/p1/late.md was shared with sam@acme.com in your old space; share it again in your new space if they still need it.'));
});

test('122 not_carried_stops_pre_switch_and_switch (review 4 S2)', () => {
  // pre_switch: a changed file whose old-space read fails
  const E = env();
  E.toPrepared(); E.plan();
  E.fx.otherWrite(`id:${E.OLD}/handoff/h.md`, 'old space edit\n');
  E.fx.rule({ tool: 'aifs_read', match: `${E.OLD}/handoff/h.md`, error: { error: 'BACKEND_ERROR' }, times: 0 });
  const r = E.run('catch-up', { phase: 'pre_switch' });
  assert.equal(r.reason, 'copy_failed');
  assert.notEqual(E.rec().state, 'verified');
  assert.ok(r.member_lines.includes("I couldn't carry handoff/h.md over to your new space; it's still in your old space."));
  E.fx.state.rules = [];
  assert.equal(E.ok('catch-up', { phase: 'pre_switch' }).state, 'verified');
  assert.equal(E.fx.text(E.newPath('handoff/h.md')), 'old space edit\n');
  // switch: the write to the new copy fails; stopped before any shared write
  const F = env();
  F.toVerified();
  F.fx.otherWrite(`id:${F.OLD}/handoff/h.md`, 'old space edit\n');
  F.fx.rule({ tool: 'aifs_write', match: `${F.newId()}/handoff/h.md`, error: { error: 'BACKEND_ERROR' }, times: 0 });
  const n = F.fx.state.calls.length;
  const s = F.run('switch');
  assert.equal(s.reason, 'copy_failed');
  assert.ok(s.member_lines.includes("I couldn't carry handoff/h.md over to your new space; it's still in your old space."));
  assert.equal(sharedWrites(F, n).length, 0);
  assert.equal(F.handshake().member_folder_id, F.OLD);
  assert.equal(F.rec().switch_step, 'catch_up');
  F.fx.state.rules = [];
  assert.equal(F.ok('switch').state, 'switched');
  assert.equal(F.fx.text(F.newPath('handoff/h.md')), 'old space edit\n');
});

test('123 pointer_ids_found_at_rewrite_are_validated (review 4 S3)', () => {
  const edit = (X) => X.fx.otherWrite(X.ptr, pretty({ name: 'Life sciences agencies', owner: HASH, location: { folder_id: X.ids.p2, item_drive_id: X.fx.orgDriveId }, status: 'active' }));
  // switch (before the handshake): the pointer now names p2, whose recorded new id doesn't check out
  const E = env();
  const elsewhere = E.fx.addFolder(E.fx.state.roots.member, 'someone-elses-folder');
  E.toVerified();
  edit(E);
  E.editRec((x) => { x.id_map[E.ids.p2] = elsewhere; });
  const before = E.fx.text(E.ptr);
  const n = E.fx.state.calls.length;
  const r = E.run('switch');
  assert.equal(r.reason, 'record_mismatch');
  assert.ok(r.member_lines.includes(LINE_BEFORE));
  assert.equal(E.fx.text(E.ptr), before);
  assert.equal(sharedWrites(E, n).length, 0);
  // post_switch (after the handshake)
  const F = env();
  const elsewhere2 = F.fx.addFolder(F.fx.state.roots.member, 'someone-elses-folder');
  F.toSwitched();
  edit(F);
  F.editRec((x) => { x.id_map[F.ids.p2] = elsewhere2; });
  const before2 = F.fx.text(F.ptr);
  const r2 = F.run('catch-up', { phase: 'post_switch' });
  assert.equal(r2.reason, 'record_mismatch');
  assert.ok(r2.member_lines.includes(LINE_AFTER));
  assert.equal(F.fx.text(F.ptr), before2);
});

test('124 verify_recreates_a_deleted_copy (review 4 S5)', () => {
  const E = env();
  E.toPrepared(); E.plan();
  E.fx.remove(E.rec().copies[E.ids.h].new_id);
  const r = E.ok('catch-up', { phase: 'pre_switch' });
  assert.equal(r.state, 'verified');
  assert.equal(E.fx.text(E.newPath('handoff/h.md')), 'handoff v1\n');
  const nid = E.fx.resolve(E.newPath('handoff/h.md')).id;
  assert.equal(E.rec().copies[E.ids.h].new_id, nid);
  assert.equal(E.rec().id_map[E.ids.h], nid);
  assert.ok(!r.member_lines.some((l) => /Tell your admin/.test(l)));
  assert.equal(E.ok('switch').state, 'switched');
});

test('125 already_moved_abandoned_second_record (review 4 SL1)', () => {
  const E = env();
  E.toSwitched();
  const X = E.newId();
  const recX = () => E.fx.json(`id:${X}/.space-move/progress.json`);
  // a concurrent start's second target folder with its own record, named by this computer's target.json
  const Y = E.fx.addFolder(E.fx.state.roots.member, 'Agent-Index-Private-uuid-1');
  const ab = recX(); ab.new.folder_id = Y; ab.state = 'verified'; ab.switch_step = null; ab.cut_off = null; ab.cut_off_history = []; ab.switched = null;
  E.fx.otherWrite(`id:${Y}/.space-move/progress.json`, pretty(ab));
  wjson(stateFile(E, 'target.json'), { new_folder_id: Y, org_uuid: 'uuid-1' });
  const s = E.ok('status');
  assert.equal(s.state, 'switched');
  assert.equal(s.summary.new_folder_id, X);
  assert.equal(s.summary.abandoned_new_folder_id, Y);
  for (const phase of ['post_switch', 'other_install']) {
    const r = E.ok('catch-up', { phase });
    assert.equal(r.state, 'switched', phase);
  }
  assert.equal(E.fx.json(`id:${Y}/.space-move/progress.json`).state, 'verified', 'the abandoned record is left alone');
  // a handshake naming a record whose cut-off isn't the handshake's: not adopted
  const F = env();
  F.toSwitched();
  const X2 = F.newId();
  const Y2 = F.fx.addFolder(F.fx.state.roots.member, 'other');
  const ab2 = F.fx.json(`id:${X2}/.space-move/progress.json`); ab2.new.folder_id = Y2; ab2.state = 'verified';
  F.fx.otherWrite(`id:${Y2}/.space-move/progress.json`, pretty(ab2));
  wjson(stateFile(F, 'target.json'), { new_folder_id: Y2, org_uuid: 'uuid-1' });
  const h = F.handshake(); h.move.cut_off = '2020-01-01T00:00:00.000Z';
  F.fx.otherWrite(`/shared/members/artifacts/${HASH}/member-folder.json`, pretty(h));
  const s2 = F.ok('status');
  assert.equal(s2.summary.new_folder_id, Y2);
  assert.equal(s2.summary.handshake_folder_id, X2);
});

// ---------------------------------------------------------------- review round 5

const LOST_SHARING = (p) => `${p} was deleted from your new space, so I copied it again; the sharing you confirmed on it has to be set up again before I switch you.`;
const COPY_FAILED = "I haven't switched you over: the items above couldn't be carried to your new space. If one of them can't be opened at all (for example a Google Site or a shortcut), move it out of your old space or ask your admin, then say @ai:update.";

test('126 verify_recreate_keeps_confirmed_sharing (review 5 M1)', () => {
  const E = env();
  E.fx.item(E.ids.h).perms = [perm('carol@acme.com', 'writer')];
  E.toPrepared();
  const plan = E.plan();
  const prevId = E.rec().copies[E.ids.h].new_id;
  assert.ok(plan.changes.some((c) => c.resource === `id:${prevId}` && c.recipient === 'carol@acme.com'));
  const file = E.apply(plan.changes);
  E.fx.remove(prevId);
  const r = E.run('catch-up', { phase: 'pre_switch', regrant_result_file: file });
  assert.equal(r.reason, 'regrant_incomplete');
  assert.notEqual(E.rec().state, 'verified');
  assert.ok(r.member_lines.includes(LOST_SHARING('handoff/h.md')));
  const newId = E.rec().copies[E.ids.h].new_id;
  assert.notEqual(newId, prevId);
  assert.deepEqual(E.rec().regrant.planned.map((p) => p.resource), [`id:${newId}`]);
  assert.deepEqual(E.rec().verify.problems, [{ kind: 'sharing_missing', path: 'handoff/h.md' }]);
  // the same result file again: the moved row has no result
  const r2 = E.run('catch-up', { phase: 'pre_switch', regrant_result_file: file });
  assert.equal(r2.reason, 'not_ready'); assert.equal(r2.detail, 'regrant_results_missing');
  // the re-plan puts the row on the new copy; once applied the move verifies
  const plan2 = E.plan();
  assert.deepEqual(plan2.changes.map((c) => [c.resource, c.recipient]), [[`id:${newId}`, 'carol@acme.com']]);
  const file2 = E.apply(plan2.changes);
  assert.equal(E.ok('catch-up', { phase: 'pre_switch', regrant_result_file: file2 }).state, 'verified');
  assert.equal(E.ok('switch', { regrant_result_file: file2 }).state, 'switched');
});

// A space of many items behind a slow executor: every call makes progress and the mode finishes.
function bulkEnv(n = 40) {
  const E = env();
  const bulk = E.fx.addFolder(E.OLD, 'bulk');
  E.ids.bulk = [];
  for (let i = 0; i < n; i++) E.ids.bulk.push(E.fx.addFile(bulk, `f${i}.md`, `v1 ${i}\n`));
  E.cursor = () => { const c = E.rec().catch_up_run; return c ? JSON.parse(c) : null; };
  E.progress = () => {
    const c = E.cursor();
    let m = E.rec().carried.length;
    if (c) m += (c.done ? 100000 : 0) + (Array.isArray(c.entries) ? 1 : 0) + (c.stats ? c.stats.filter((x) => x !== null).length : 0)
      + c.verify_checked.length + c.sharing_checked.length;
    return m;
  };
  E.slow = () => {
    E.fx.rule({ tool: 'aifs_stat_batch', sleep_ms: 130, times: 0 });
    E.fx.rule({ tool: 'aifs_get_permissions', sleep_ms: 40, times: 0 });
    E.fx.rule({ sleep_ms: 8, times: 0 });
  };
  E.edit = (v = 'v2') => { E.ids.bulk.forEach((id, i) => E.fx.setBytes(id, Buffer.from(`${v} changed ${i}\n`))); };
  // Run mode until it isn't partial (continue:true after each partial); every partial must have
  // made progress. Returns {r, partials: [{done, step}]}.
  E.drive = (mode, extra) => {
    const partials = []; let last = -1; let r = E.run(mode, { ...extra, budget_s: 0.6 });
    for (let n = 0; r.result === 'partial' && n < 80; n++) {
      const m = E.progress(); const c = E.cursor();
      assert.ok(m > last, `call ${n + 1} made no progress (${m} after ${last})`); last = m;
      partials.push({ done: !!(c && c.done), step: E.rec().switch_step, cursor: !!c });
      r = E.run(mode, { ...extra, budget_s: 0.6, continue: true });
    }
    return { r, partials };
  };
  return E;
}

test('127 catch_up_and_verify_resume_across_partial (review 5 M2)', () => {
  // pre_switch: the catch-up and the verify both take several calls
  const E = bulkEnv();
  E.toPrepared(); E.plan();
  E.edit(); E.slow();
  const { r, partials } = E.drive('catch-up', { phase: 'pre_switch' });
  assert.equal(r.result, 'ok', JSON.stringify(r.reason)); assert.equal(r.state, 'verified');
  assert.ok(partials.filter((p) => !p.done).length >= 2, `catch-up partials: ${JSON.stringify(partials)}`);
  assert.ok(partials.filter((p) => p.done).length >= 2, `verify partials: ${JSON.stringify(partials)}`);
  assert.equal(E.rec().catch_up_run, undefined, 'the cursor is gone once verified');
  assert.equal(E.rec().catch_ups.filter((c) => c.phase === 'pre_switch').length, 1);
  E.ids.bulk.forEach((id, i) => assert.equal(E.fx.text(E.newPath(`bulk/f${i}.md`)), `v2 changed ${i}\n`));
  // switch: its catch-up takes several calls, then the switch finishes
  E.fx.state.rules = [];
  E.edit('v3'); E.slow();
  const s = E.drive('switch', {});
  assert.equal(s.r.result, 'ok', JSON.stringify(s.r.reason)); assert.equal(s.r.state, 'switched');
  assert.ok(s.partials.filter((p) => p.step === 'catch_up' && p.cursor).length >= 2, `switch partials: ${JSON.stringify(s.partials)}`);
  assert.equal(E.rec().catch_up_run, undefined);
  E.ids.bulk.forEach((id, i) => assert.equal(E.fx.text(E.newPath(`bulk/f${i}.md`)), `v3 changed ${i}\n`));
  // a run without continue drops a cursor left by a partial
  const F = bulkEnv(10);
  F.toPrepared(); F.plan(); F.edit();
  F.fx.rule({ tool: 'aifs_stat_batch', sleep_ms: 500, times: 0 });
  assert.equal(F.run('catch-up', { phase: 'pre_switch', budget_s: 0.6 }).result, 'partial');
  assert.equal(typeof F.rec().catch_up_run, 'string');
  F.fx.state.rules = [];
  assert.equal(F.ok('catch-up', { phase: 'pre_switch' }).state, 'verified');
  assert.equal(F.rec().catch_up_run, undefined);
});

test('127b inventory_per_folder_listing_resumes (review 5 M2)', () => {
  const E = env();
  E.fx.rule({ tool: 'aifs_list', match: E.OLD, recursive: true, error: { error: 'EXEC_TIMEOUT' }, times: 0 });
  E.fx.rule({ tool: 'aifs_list', sleep_ms: 120, times: 0 });
  const invFile = stateFile(E, 'inventory.json');
  const STAGES = ['pre', 'list', 'stat', 'scan', 'index', 'perms', 'summary', 'done'];
  const prog = () => {
    const inv = JSON.parse(fs.readFileSync(invFile, 'utf8'));
    const lp = inv.list_prog || {};
    const listed = Array.isArray(lp.entries) ? lp.entries.filter((e) => e.type === 'folder').length + 1 - lp.queue.length : 0;
    return { stage: inv.stage, m: STAGES.indexOf(inv.stage) * 1e6 + listed * 1000 + (lp.entries ? lp.entries.length : 0)
      + inv.items.filter((i) => i.old_id).length + inv.items.filter((i) => i.scanned).length + (inv.candidates ? 1 : 0) + (inv.cand_done || 0) };
  };
  let r = E.run('inventory', { budget_s: 0.6 }); let n = 0; let last = -1; let inList = 0;
  while (r.result === 'partial' && n < 60) {
    const p = prog(); assert.ok(p.m > last, `inventory call ${n + 1} made no progress`); last = p.m;
    if (p.stage === 'list') inList++;
    r = E.run('inventory', { budget_s: 0.6, continue: true }); n++;
  }
  assert.equal(r.result, 'ok'); assert.ok(inList >= 2, `partials in the listing: ${inList}`);
  assert.equal(r.summary.folders, 17);
  assert.equal(r.summary.files, 12);
});

test('128 verify_no_recreate_into_a_deleted_folder (review 5 S1)', () => {
  const E = env();
  E.toPrepared(); E.plan();
  const p1new = E.rec().folders[E.ids.p1].new_id;
  const projectsNew = E.rec().folders[E.ids.projects].new_id;
  E.fx.remove(p1new);
  const r = E.run('catch-up', { phase: 'pre_switch' });
  assert.equal(r.reason, 'verify_failed');
  assert.ok(r.member_lines.includes("projects/p1/project.md didn't copy correctly to your new space, so I haven't switched you over. Say @ai:update to try again."));
  assert.equal(E.fx.child(projectsNew, 'p1'), null, 'the folder is not created again');
  const r2 = E.run('catch-up', { phase: 'pre_switch' });
  assert.equal(r2.reason, 'verify_failed');
  assert.ok(r2.member_lines.includes("projects/p1/project.md didn't copy correctly to your new space, so I haven't switched you over. Tell your admin; your old space is unchanged."));
  assert.equal(E.fx.child(projectsNew, 'p1'), null);
  assert.notEqual(E.rec().state, 'verified');
});

test('129 verify_recreate_repoints_other_copies (review 5 S2)', () => {
  const E = env();
  E.ids.idx = E.fx.addFile(E.ids.handoff, 'index.json', pretty({ doc: { item_id: E.ids.h }, note: `see id:${E.ids.h}` }));
  E.toPrepared(); E.plan();
  const prevId = E.rec().copies[E.ids.h].new_id;
  assert.ok(E.fx.text(E.newPath('handoff/index.json')).includes(prevId));
  E.fx.remove(prevId);
  const r = E.ok('catch-up', { phase: 'pre_switch' });
  assert.equal(r.state, 'verified');
  const newId = E.rec().copies[E.ids.h].new_id;
  assert.notEqual(newId, prevId);
  const t = E.fx.text(E.newPath('handoff/index.json'));
  assert.ok(t.includes(newId) && !t.includes(prevId), t);
  assert.equal(E.rec().id_remap[prevId], newId);
  assert.equal(E.rec().in_item_rewrites['handoff/index.json'].done, true);
  assert.equal(E.ok('switch').state, 'switched');
});

test('130 copy_failed_has_a_way_out (review 5 S3)', () => {
  const E = env();
  E.toPrepared(); E.plan();
  E.fx.otherWrite(`id:${E.OLD}/handoff/h.md`, 'old space edit\n');
  E.fx.rule({ tool: 'aifs_read', match: `${E.OLD}/handoff/h.md`, error: { error: 'BACKEND_ERROR' }, times: 0 });
  const r = E.run('catch-up', { phase: 'pre_switch' });
  assert.equal(r.reason, 'copy_failed');
  assert.ok(r.member_lines.includes(COPY_FAILED));
  assert.ok(r.member_lines.indexOf(COPY_FAILED) > r.member_lines.indexOf("I couldn't carry handoff/h.md over to your new space; it's still in your old space."));
  const F = env();
  F.toVerified();
  F.fx.otherWrite(`id:${F.OLD}/handoff/h.md`, 'old space edit\n');
  F.fx.rule({ tool: 'aifs_write', match: `${F.newId()}/handoff/h.md`, error: { error: 'BACKEND_ERROR' }, times: 0 });
  const s = F.run('switch');
  assert.equal(s.reason, 'copy_failed');
  assert.ok(s.member_lines.includes(COPY_FAILED));
  const md = fs.readFileSync(path.join(__dirname, '..', '..', 'api', 'apply-updates.md'), 'utf8');
  assert.ok(/`copy_failed` \S+ show `member_lines` and go to Step 5 without switching/.test(md));
});

test('131 handshake_found_record_passes_the_target_check (review 5 S4)', () => {
  const E = env();
  E.toSwitched();
  const X = E.newId();
  fs.rmSync(stateFile(E, 'target.json'));
  E.fx.rename(X, 'My moved space');
  E.fx.addFile(E.ids.p2, 'later.md', 'added after the switch\n');
  const r = E.run('catch-up', { phase: 'other_install' });
  assert.equal(r.result, 'ok', JSON.stringify({ reason: r.reason, lines: r.member_lines }));
  assert.equal(E.fx.text(`id:${X}/projects/p2/later.md`), 'added after the switch\n');
  // a handshake whose cut-off isn't the record's: not trusted
  const F = env();
  F.toSwitched();
  const X2 = F.newId();
  fs.rmSync(stateFile(F, 'target.json'));
  F.fx.rename(X2, 'My moved space');
  const h = F.handshake(); h.move.cut_off = '2020-01-01T00:00:00.000Z';
  F.fx.otherWrite(`/shared/members/artifacts/${HASH}/member-folder.json`, pretty(h));
  assert.equal(F.run('catch-up', { phase: 'other_install' }).reason, 'record_mismatch');
});

test('132 no_unguarded_write_without_a_recorded_revision (review 5 nits)', () => {
  // pre-switch catch-up: the old version goes beside the copy
  const E = env();
  E.toPrepared(); E.plan();
  E.editRec((x) => { x.copies[E.ids.h].new_revision_written = null; });
  E.fx.otherWrite(`id:${E.OLD}/handoff/h.md`, 'old space edit\n');
  const r = E.ok('catch-up', { phase: 'pre_switch' });
  assert.equal(r.state, 'verified');
  assert.equal(E.fx.text(E.newPath('handoff/h.md')), 'handoff v1\n');
  const ho = E.rec().folders[E.ids.handoff].new_id;
  assert.ok(E.fx.children(ho).some((c) => /^h \(conflict copy from old space \d{4}-\d\d-\d\d\)\.md$/.test(c.name)));
  // verify: a copy of another size with no recorded revision is taken as edited, never re-copied
  const F = env();
  F.toPrepared(); F.plan();
  F.editRec((x) => { x.copies[F.ids.h].new_revision_written = null; });
  F.fx.setBytes(F.fx.resolve(F.newPath('handoff/h.md')).id, Buffer.from('a collaborator edited this copy\n'));
  const r2 = F.ok('catch-up', { phase: 'pre_switch' });
  assert.equal(r2.state, 'verified');
  assert.equal(F.fx.text(F.newPath('handoff/h.md')), 'a collaborator edited this copy\n');
  assert.ok(F.rec().notes.some((n) => n.edited_in_new_space === F.ids.h));
});

// ---------------------------------------------------------------- review round 6

// Run mode until it isn't partial (continue:true after each partial); prog() must grow at every
// partial. Returns {r, partials: [whatever note() returns at each partial]}.
function driveWith(E, mode, extra, prog, note) {
  const partials = []; let last = -1; let r = E.run(mode, { ...extra, budget_s: 0.6 });
  for (let n = 0; r.result === 'partial' && n < 120; n++) {
    const m = prog();
    assert.ok(m > last, `${mode} call ${n + 1} made no progress (${m} after ${last})`); last = m;
    partials.push(note());
    r = E.run(mode, { ...extra, budget_s: 0.6, continue: true });
  }
  return { r, partials };
}

test('133 progress_record_holds_no_recipient_address (review 6 M1, compact record)', () => {
  const E = bulkEnv();
  E.toPrepared(); E.plan();
  const nf = E.fx.addFile(E.ids.p1, 'shared-note.md', 'x');
  E.fx.item(nf).perms = [sd(E, ME), perm('sam@acme.com', 'writer')];
  E.edit();
  E.fx.rule({ tool: 'aifs_write', sleep_ms: 30, times: 0 });
  E.slow();
  const raw = () => E.fx.text(`id:${E.newId()}/.space-move/progress.json`);
  const h = M.recipientHash('sam@acme.com', E.newId());
  let seen = 0;
  const { r } = driveWith(E, 'catch-up', { phase: 'pre_switch' }, E.progress, () => {
    const c = E.cursor();
    if (c && c.cr.regrantNeeded.length) {
      seen++;
      assert.ok(!raw().includes('sam@acme.com'), 'the saved cursor names nobody');
      assert.deepEqual(c.cr.regrantNeeded.map((x) => [x.path, x.recipient_hash, 'recipient' in x]), [['projects/p1/shared-note.md', h, false]]);
    }
    return null;
  });
  assert.ok(seen >= 1, 'a partial came after the shared item was found');
  assert.equal(r.reason, 'regrant_needed');
  assert.ok(r.summary.regrant_needed.every((x) => !('recipient' in x)));
  assert.ok(!raw().includes('sam@acme.com'));
  // written compactly: one line
  assert.equal(raw().trimEnd().split('\n').length, 1);
});

test('134 pointer_rescan_resumes_across_partial (review 6 M2)', () => {
  const E = env();
  const od = E.fx.orgDriveId;
  const ptrs = [];
  for (let i = 0; i < 64; i++) {
    const p = `/shared/projects-index/${HASH}-bulk-${i}.json`;
    E.fx.otherWrite(p, pretty(i % 2 ? { name: `n${i}` } : { name: `n${i}`, location: { folder_id: E.ids[`p${1 + (i % 6)}`], item_drive_id: od } }));
    if (!(i % 2)) ptrs.push(p);
  }
  E.toVerified();
  const slow = () => {
    E.fx.rule({ tool: 'aifs_read', match: '/shared/projects-index/', sleep_ms: 40, times: 0 });
    E.fx.rule({ tool: 'aifs_list', match: '/shared', sleep_ms: 60, times: 0 });
  };
  const STEPS = ['catch_up', 'rescan', 'pointers', 'handshake', 'local', 'report', 'done'];
  const prog = () => {
    const x = E.rec(); const rr = x.rescan_run; const l = rr && rr.list;
    return STEPS.indexOf(x.switch_step || 'catch_up') * 1e6 + x.catch_ups.length * 1e5
      + (rr ? 1 + rr.done + (rr.cands ? 1000 : 0) + (l ? (l.tops ? 1 : 0) + (l.sub_done || 0) + (l.dir_done || 0) : 0) : 0)
      + x.pointer_changes.filter((p) => p.state === 'done').length * 10;
  };
  const note = () => { const x = E.rec(); return { step: x.switch_step, rescan: !!x.rescan_run }; };
  slow();
  const s = driveWith(E, 'switch', {}, prog, note);
  assert.equal(s.r.result, 'ok', JSON.stringify(s.r.reason)); assert.equal(s.r.state, 'switched');
  assert.ok(s.partials.filter((p) => p.step === 'rescan' && p.rescan).length >= 2, `switch partials: ${JSON.stringify(s.partials)}`);
  assert.equal(E.rec().rescan_run, undefined, 'the re-scan cursor is gone once done');
  for (const p of ptrs) assert.equal(E.fx.json(p).location.item_drive_id, null, p);
  // post_switch: the re-scan takes several calls too, and finds a pointer made since
  E.fx.state.rules = [];
  const late = `/shared/projects-index/${HASH}-late.json`;
  E.fx.otherWrite(late, pretty({ location: { folder_id: E.ids.p3, item_drive_id: od } }));
  slow();
  const ps = driveWith(E, 'catch-up', { phase: 'post_switch' }, prog, note);
  assert.equal(ps.r.result, 'ok', JSON.stringify(ps.r.reason));
  assert.ok(ps.partials.filter((p) => p.rescan).length >= 2, `post_switch partials: ${JSON.stringify(ps.partials)}`);
  assert.equal(E.rec().rescan_run, undefined);
  assert.deepEqual(E.fx.json(late).location, { folder_id: E.rec().id_map[E.ids.p3], item_drive_id: null });
  // a run without continue drops a re-scan cursor left by a partial
  E.fx.state.rules = [];
  E.fx.rule({ tool: 'aifs_read', match: '/shared/projects-index/', sleep_ms: 200, times: 0 });
  assert.equal(E.run('catch-up', { phase: 'post_switch', budget_s: 0.6 }).result, 'partial');
  assert.ok(E.rec().rescan_run);
  E.fx.state.rules = [];
  assert.equal(E.ok('catch-up', { phase: 'post_switch' }).result, 'ok');
  assert.equal(E.rec().rescan_run, undefined);
});

test('135 regrant_needed_survives_a_dropped_cursor (review 6 S1)', () => {
  const E = env();
  E.toPrepared(); E.plan();
  const nf = E.fx.addFile(E.ids.p1, 'shared-note.md', 'x');
  E.fx.item(nf).perms = [sd(E, ME), perm('sam@acme.com', 'writer')];
  // a stop after the shared item is carried, before the catch-up ends
  E.fx.otherWrite(`id:${E.OLD}/handoff/h.md`, 'old space edit\n');
  E.fx.rule({ tool: 'aifs_read', match: `${E.OLD}/handoff/h.md`, error: { error: 'NOT_AUTHENTICATED', needs_auth: true } });
  const r = E.run('catch-up', { phase: 'pre_switch' });
  assert.equal(r.reason, 'not_signed_in');
  assert.ok(E.rec().copies[nf], 'the shared item was carried before the stop');
  assert.deepEqual(E.rec().regrant.replan_items, [nf]);
  // a fresh run (no continue) drops the cursor, never the need to re-plan
  const r2 = E.run('catch-up', { phase: 'pre_switch' });
  assert.equal(r2.reason, 'regrant_needed');
  assert.notEqual(E.rec().state, 'verified');
  const plan = E.plan();
  assert.ok(plan.changes.some((c) => c.resource_label === 'projects/p1/shared-note.md' && c.recipient === 'sam@acme.com'));
  assert.equal(E.rec().regrant.replan_items, undefined, 'regrant-plan clears it');
  const file = E.apply(plan.changes);
  assert.equal(E.ok('catch-up', { phase: 'pre_switch', regrant_result_file: file }).state, 'verified');
  // the same in the switch, before any shared write
  const F = env();
  F.toVerified();
  const nf2 = F.fx.addFile(F.ids.p2, 'new.md', 'x');
  F.fx.item(nf2).perms = [sd(F, ME), perm('sam@acme.com', 'reader')];
  F.fx.otherWrite(`id:${F.OLD}/handoff/h.md`, 'old space edit\n');
  F.fx.rule({ tool: 'aifs_read', match: `${F.OLD}/handoff/h.md`, error: { error: 'NOT_AUTHENTICATED', needs_auth: true } });
  assert.equal(F.run('switch').reason, 'not_signed_in');
  const n = F.fx.state.calls.length;
  const s2 = F.run('switch');
  assert.equal(s2.reason, 'regrant_needed');
  assert.equal(F.rec().state, 'regranted');
  assert.equal(sharedWrites(F, n).length, 0);
});

test('136 remap_regrant_reads_the_latest_rows (review 6 S2)', () => {
  // (a) a declined row a later applied row superseded stays where it is: the lost grant needs a result
  const E = env();
  E.fx.item(E.ids.h).perms = [perm('carol@acme.com', 'writer')];
  E.toPrepared();
  const p1 = E.plan();
  const carolN = p1.changes.findIndex((c) => c.recipient === 'carol@acme.com') + 1;
  const f1 = E.apply(p1.changes, { decline: [carolN] });
  assert.equal(E.ok('catch-up', { phase: 'pre_switch', regrant_result_file: f1 }).state, 'verified');
  const f2 = E.apply(E.plan().changes);
  const prevId = E.rec().copies[E.ids.h].new_id;
  E.fx.remove(prevId);
  const r = E.run('catch-up', { phase: 'pre_switch', regrant_result_file: f2 });
  assert.equal(r.reason, 'regrant_incomplete');
  assert.ok(r.member_lines.includes(LOST_SHARING('handoff/h.md')));
  assert.equal(E.rec().regrant.declined[0].resource, `id:${prevId}`, 'the superseded declined row is left on the earlier id');
  const r2 = E.run('catch-up', { phase: 'pre_switch' });
  assert.equal(r2.reason, 'not_ready'); assert.equal(r2.detail, 'regrant_results_missing');
  // (b) a declined_rows re-plan replaced the plan: the applied grant on the copy is still found lost
  const F = env();
  F.fx.item(F.OLD).perms.push(perm('dave@acme.com', 'reader'));
  F.fx.item(F.ids.h).perms = [perm('carol@acme.com', 'writer')];
  F.toPrepared();
  const q = F.plan();
  const daveN = q.changes.findIndex((c) => c.recipient === 'dave@acme.com') + 1;
  assert.ok(daveN > 0 && q.changes.some((c) => c.recipient === 'carol@acme.com'));
  const file = F.apply(q.changes, { decline: [daveN] });
  const q2 = F.plan({ declined_rows: [daveN] });
  assert.equal(q2.second_table, true); assert.equal(q2.changes.length, 0);
  const prev2 = F.rec().copies[F.ids.h].new_id;
  F.fx.remove(prev2);
  const s = F.run('catch-up', { phase: 'pre_switch', regrant_result_file: file });
  assert.equal(s.reason, 'regrant_incomplete');
  assert.ok(s.member_lines.includes(LOST_SHARING('handoff/h.md')));
  const newId = F.rec().copies[F.ids.h].new_id;
  assert.deepEqual(F.rec().regrant.planned.map((p) => p.resource), [`id:${newId}`]);
  const s2 = F.run('catch-up', { phase: 'pre_switch' });
  assert.equal(s2.reason, 'not_ready'); assert.equal(s2.detail, 'regrant_results_missing');
});

test('137 copy_mode_copy_failed_has_a_way_out (review 6 S3)', () => {
  const E = env();
  E.ok('inventory'); E.ok('inventory', { full: true });
  E.fx.rule({ tool: 'aifs_copy', match: 'handoff/h.md', error: { error: 'BACKEND_ERROR' }, times: 0 });
  E.fx.rule({ tool: 'aifs_read', match: `${E.OLD}/handoff/h.md`, error: { error: 'BACKEND_ERROR' }, times: 0 });
  const r = E.run('copy');
  assert.equal(r.reason, 'copy_failed');
  const item = "I couldn't copy handoff/h.md to your new space, so I haven't switched you over. Nothing was lost; it's still in your old space.";
  assert.ok(r.member_lines.includes(item));
  assert.ok(r.member_lines.includes(COPY_FAILED));
  assert.ok(r.member_lines.indexOf(COPY_FAILED) > r.member_lines.indexOf(item));
});

test('138 rewrite_never_adopts_a_collaborator_edit (review 6 S4)', () => {
  const E = env();
  E.fx.addFile(E.ids.handoff, 'index.json', pretty({ doc: { item_id: E.ids.h }, note: 'v1' }));
  E.toPrepared(); E.plan();
  const prevId = E.rec().copies[E.ids.h].new_id;
  // after the re-grant a collaborator edits the copy; then the copy it links to is deleted
  E.fx.otherWrite(E.newPath('handoff/index.json'), pretty({ doc: { item_id: prevId }, note: 'collaborator edit' }));
  E.fx.remove(prevId);
  assert.equal(E.ok('catch-up', { phase: 'pre_switch' }).state, 'verified');
  const newId = E.rec().copies[E.ids.h].new_id;
  assert.notEqual(newId, prevId);
  assert.deepEqual(E.fx.json(E.newPath('handoff/index.json')), { doc: { item_id: newId, item_drive_id: null }, note: 'collaborator edit' }, 'the link is rewritten on their version');
  // the old space's version changes: the switch's catch-up keeps the edit and puts the old one beside it
  E.fx.otherWrite(`id:${E.OLD}/handoff/index.json`, pretty({ doc: { item_id: E.ids.h }, note: 'v2 in the old space' }));
  assert.equal(E.ok('switch').state, 'switched');
  assert.equal(E.fx.json(E.newPath('handoff/index.json')).note, 'collaborator edit');
  const ho = E.rec().folders[E.ids.handoff].new_id;
  const cc = E.fx.children(ho).find((c) => /^index \(conflict copy from old space/.test(c.name));
  assert.ok(cc, 'the old space version is beside it');
  assert.equal(JSON.parse(Buffer.from(cc.b64, 'base64').toString()).note, 'v2 in the old space');
});

test('139 id_remap_reaches_copies_a_catch_up_wrote (review 6 S5)', () => {
  const E = env();
  E.toPrepared(); E.plan();
  const prevId = E.rec().copies[E.ids.h].new_id;
  E.fx.addFile(E.ids.handoff, 'link.md', `see id:${E.ids.h}\n`);
  E.fx.remove(prevId);
  assert.equal(E.ok('catch-up', { phase: 'pre_switch' }).state, 'verified');
  const newId = E.rec().copies[E.ids.h].new_id;
  assert.notEqual(newId, prevId);
  assert.equal(E.fx.text(E.newPath('handoff/link.md')), `see id:${newId}\n`);
  assert.ok(E.rec().in_item_rewrites['handoff/link.md'].old_ids.includes(E.ids.h));
  assert.equal(E.rec().in_item_rewrites['handoff/link.md'].done, true);
});

test('140 failed_sharing_read_never_planned_as_no_access (review 7 M1)', () => {
  const E = env();
  E.fx.item(E.ids.h).perms = [perm('carol@acme.com', 'writer')];
  // the listing fails in the full inventory (cached as {error}) and again when regrant-plan reads it
  E.fx.rule({ tool: 'aifs_get_permissions', match: 'handoff/h.md', error: { error: 'BACKEND_ERROR', message: 'boom' }, times: 2 });
  E.toPrepared();
  const r = E.run('regrant-plan');
  assert.equal(r.result, 'stopped'); assert.equal(r.reason, 'remote_error');
  assert.ok(r.errors.some((x) => x.path === 'handoff/h.md' && x.code === 'BACKEND_ERROR'), JSON.stringify(r.errors));
  assert.ok(!E.rec().regrant.planned_at, 'nothing was planned');
  // the next run reads it again and plans its grants
  const plan = E.plan();
  assert.ok(plan.changes.some((c) => c.recipient === 'carol@acme.com' && c.resource_label === 'handoff/h.md'));
  // planRegrant: a listing that failed is unknown sharing, never "nobody has access"
  const p = M.planRegrant({ items: [{ old_id: 'F1', path: 'a.md', type: 'file' }], rootId: 'R', idMap: {}, backend: 'gdrive', inheritance: pc.inheritance,
    perms: { root_parent: { visible: false, permissions: [] }, items: { R: { visible: true, permissions: [] }, F1: { error: { code: 'BACKEND_ERROR', message: '' } } } } });
  assert.ok(p.unknown.some((u) => u.old_id === 'F1'));
});

test('141 failed_catch_up_link_rewrite_is_retried (review 7 S1)', () => {
  const NC = (p) => `I couldn't carry ${p} over to your new space; it's still in your old space.`;
  const linkCopy = (X) => Object.values(X.rec().copies).find((c) => c.path === 'handoff/link.md');
  // pre_switch: the new copy's link rewrite fails once -> copy_failed; the next run rewrites and verifies
  const E = env();
  E.toPrepared(); E.plan();
  E.fx.addFile(E.ids.handoff, 'link.md', `see id:${E.ids.h}\n`);
  E.fx.rule({ tool: 'aifs_write', match: 'handoff/link.md', error: { error: 'BACKEND_ERROR' } });
  const r = E.run('catch-up', { phase: 'pre_switch' });
  assert.equal(r.reason, 'copy_failed');
  assert.ok(r.member_lines.includes(NC('handoff/link.md')));
  assert.equal(E.rec().in_item_rewrites['handoff/link.md'].done, false);
  assert.ok(linkCopy(E).pending_write, 'the unconfirmed rewrite is noted');
  assert.equal(E.ok('catch-up', { phase: 'pre_switch' }).state, 'verified');
  assert.equal(E.fx.text(E.newPath('handoff/link.md')), `see id:${E.rec().copies[E.ids.h].new_id}\n`);
  assert.equal(E.rec().in_item_rewrites['handoff/link.md'].done, true);
  assert.equal(linkCopy(E).pending_write, undefined);
  // post_switch: the catch-up stays pending; the retry rewrites the link and clears it
  const F = env();
  F.toSwitched();
  F.fx.addFile(F.ids.handoff, 'link.md', `see id:${F.ids.h}\n`);
  F.fx.rule({ tool: 'aifs_write', match: 'handoff/link.md', error: { error: 'BACKEND_ERROR' } });
  const s = F.ok('catch-up', { phase: 'post_switch' });
  assert.ok(s.member_lines.includes(NC('handoff/link.md')));
  assert.equal(F.rec().post_switch_catch_up, 'pending');
  assert.equal(F.rec().in_item_rewrites['handoff/link.md'].done, false);
  F.ok('catch-up', { phase: 'post_switch' });
  assert.equal(F.rec().post_switch_catch_up, 'done');
  assert.equal(F.fx.text(F.newPath('handoff/link.md')), `see id:${F.rec().copies[F.ids.h].new_id}\n`);
  assert.equal(F.rec().in_item_rewrites['handoff/link.md'].done, true);
  assert.equal(linkCopy(F).pending_write, undefined);
});

test('142 same_moment_save_in_a_copy_is_reported (review 7 S2)', () => {
  const SAME = /someone else saved it at the same moment/;
  const conflict = (match, rev) => ({ tool: 'aifs_write', match, land: true, error: { error: 'REVISION_CONFLICT', stage: 'after_write', restored: false, our_write_current: true, other_revision: rev } });
  // a catch-up's guarded "over" write onto the copy
  const E = env();
  E.toSwitched();
  E.fx.otherWrite(`id:${E.OLD}/handoff/h.md`, 'old space edit\n');
  E.fx.rule(conflict('handoff/h.md', 'rOVER'));
  const r = E.ok('catch-up', { phase: 'post_switch' });
  assert.ok(r.member_lines.some((l) => SAME.test(l) && l.includes('handoff/h.md') && l.includes('rOVER')), JSON.stringify(r.member_lines));
  assert.ok(E.rec().other_saves_replaced.some((o) => o.path === 'handoff/h.md' && o.other_revision === 'rOVER'));
  // a catch-up's link rewrite of a new copy
  const F = env();
  F.toPrepared(); F.plan();
  F.fx.addFile(F.ids.handoff, 'link.md', `see id:${F.ids.h}\n`);
  F.fx.rule(conflict('handoff/link.md', 'rLINK'));
  const s = F.ok('catch-up', { phase: 'pre_switch' });
  assert.ok(s.member_lines.some((l) => SAME.test(l) && l.includes('handoff/link.md') && l.includes('rLINK')), JSON.stringify(s.member_lines));
  assert.ok(F.rec().other_saves_replaced.some((o) => o.path === 'handoff/link.md' && o.other_revision === 'rLINK'));
  // review 8 M1: the move report (every org member can read it) holds no private path; the record does
  noPrivatePath(E.report());
  F.ok('switch');
  noPrivatePath(F.report());
  assert.ok(F.rec().other_saves_replaced.some((o) => o.path === 'handoff/link.md'), 'kept in the record');
  // private entries an earlier report held are dropped too
  const rep = F.report();
  rep.other_saves_replaced.push({ path: 'handoff/old.md', other_revision: 'rX', pinned: true });
  rep.pointers_not_rewritten.push({ path: 'clients/c1/notes.md', reason: 'conflict' });
  rep.carried.push({ old_id: 'OLDX', old_revision: 'r1', how: 'over', phase: 'post_switch', at: '2026-12-01T00:00:00.000Z', path: 'handoff/old.md', copy_path: 'handoff/old (2).md' });
  F.fx.otherWrite(`/shared/members/artifacts/${HASH}/space-move-report.json`, pretty(rep));
  F.ok('catch-up', { phase: 'post_switch' });
  noPrivatePath(F.report());
  // 03h F178b: carried[] comes from the record only, so an entry the record doesn't hold is dropped
  assert.ok(!F.report().carried.some((k) => k.old_id === 'OLDX'), 'an entry not in the record is dropped');
});

// Every string in the move report that looks like a path is a /shared/ path (review 8 M1).
function noPrivatePath(rep) {
  const strings = (o, out = []) => { if (typeof o === 'string') out.push(o); else if (o && typeof o === 'object') for (const v of Object.values(o)) strings(v, out); return out; };
  assert.equal(rep.schema, 'space-move-report/1');
  for (const s of strings({ ...rep, schema: null })) assert.ok(!s.includes('/') || s.startsWith('/shared/'), `a private path in the move report: ${s}`);
}

// ---------------------------------------------------------------- review round 8

test('143 unreadable_sharing_listing_has_a_way_out (review 8 M2)', () => {
  // (a) a listing that keeps failing: stop, then carry on as unknown sharing (the member's choice)
  const E = env();
  E.fx.item(E.ids.h).perms = [perm('carol@acme.com', 'writer')];
  E.fx.rule({ tool: 'aifs_get_permissions', match: 'handoff/h.md', error: { error: 'BACKEND_ERROR', message: 'boom' }, times: 0 });
  E.toPrepared();
  for (let n = 0; n < 2; n++) {
    const r = E.run('regrant-plan');
    assert.equal(r.reason, 'remote_error');
    assert.ok(r.errors.some((x) => x.path === 'handoff/h.md' && x.code === 'BACKEND_ERROR'), JSON.stringify(r.errors));
  }
  const plan = E.plan({ accept_unreadable: true });
  assert.ok(plan.unknown.some((u) => u.old_id === E.ids.h), JSON.stringify(plan.unknown));
  assert.ok(!plan.changes.some((c) => c.resource_label === 'handoff/h.md'), 'nothing planned from a failed read');
  assert.ok(E.rec().regrant.unknown_items.includes(E.ids.h));
  const file = plan.changes.length ? E.apply(plan.changes) : undefined;
  assert.equal(E.ok('catch-up', { phase: 'pre_switch', ...(file ? { regrant_result_file: file } : {}) }).state, 'verified');
  // (b) a re-read that finds the item gone: no error, nothing planned, not unknown
  const F = env();
  F.fx.item(F.ids.h).perms = [perm('carol@acme.com', 'writer')];
  F.fx.rule({ tool: 'aifs_get_permissions', match: 'handoff/h.md', error: { error: 'BACKEND_ERROR', message: 'boom' }, times: 1 });
  F.toPrepared();
  assert.ok(JSON.parse(fs.readFileSync(stateFile(F, 'permissions.json'), 'utf8')).items[F.ids.h].error, 'the inventory cached a failed listing');
  F.fx.remove(F.ids.h);
  const q = F.plan();
  assert.ok(!q.unknown.some((u) => u.old_id === F.ids.h));
  assert.ok(!q.changes.some((c) => c.resource_label === 'handoff/h.md'));
  assert.equal(JSON.parse(fs.readFileSync(stateFile(F, 'permissions.json'), 'utf8')).items[F.ids.h].gone, true);
  const md = fs.readFileSync(path.join(__dirname, '..', '..', 'api', 'apply-updates.md'), 'utf8');
  assert.ok(md.includes('accept_unreadable'));
  assert.ok(md.includes("I couldn't read who has access to {items}. Try again later, or carry on and tell me who should keep access? (try later / carry on)"));
});

test('144 new_item_sharing_read_failed_never_switches_without_a_replan (review 8 S1)', () => {
  const E = env();
  E.toVerified();
  const nf = E.fx.addFile(E.ids.p2, 'new.md', 'x');
  E.fx.item(nf).perms = [sd(E, ME), perm('sam@acme.com', 'reader')];
  E.fx.rule({ tool: 'aifs_get_permissions', match: 'p2/new.md', error: { error: 'BACKEND_ERROR' }, times: 1 });
  const n = E.fx.state.calls.length;
  const s = E.run('switch');
  assert.equal(s.reason, 'regrant_needed', JSON.stringify({ reason: s.reason, lines: s.member_lines }));
  assert.equal(E.rec().state, 'regranted');
  assert.equal(sharedWrites(E, n).length, 0);
  assert.ok(s.summary.regrant_needed.some((x) => x.old_id === nf && x.unknown === true));
  // regrant-plan reads it again and plans its grant; the switch then goes ahead
  const plan = E.plan();
  assert.ok(plan.changes.some((c) => c.resource_label === 'projects/p2/new.md' && c.recipient === 'sam@acme.com'));
  const file = E.apply(plan.changes);
  assert.equal(E.ok('catch-up', { phase: 'pre_switch', regrant_result_file: file }).state, 'verified');
  assert.equal(E.ok('switch').state, 'switched');
});

test('145 gone_copy_never_loops_its_link_rewrite (review 8 S2)', () => {
  const linkEntry = (X) => Object.values(X.rec().copies).find((c) => c.path === 'handoff/link.md');
  // before the switch: not counted; verify creates the copy again with its links rewritten
  const E = env();
  E.toPrepared(); E.plan();
  E.fx.addFile(E.ids.handoff, 'link.md', `see id:${E.ids.h}\n`);
  E.fx.rule({ tool: 'aifs_write', match: 'handoff/link.md', error: { error: 'BACKEND_ERROR' } });
  assert.equal(E.run('catch-up', { phase: 'pre_switch' }).reason, 'copy_failed');
  E.fx.remove(linkEntry(E).new_id);
  const r = E.ok('catch-up', { phase: 'pre_switch' });
  assert.equal(r.state, 'verified');
  assert.equal(E.fx.text(E.newPath('handoff/link.md')), `see id:${E.rec().copies[E.ids.h].new_id}\n`);
  assert.equal(E.rec().in_item_rewrites['handoff/link.md'].done, true);
  // after the switch: the rewrite is dropped and noted; the catch-up is done
  const F = env();
  F.toSwitched();
  F.fx.addFile(F.ids.handoff, 'link.md', `see id:${F.ids.h}\n`);
  F.fx.rule({ tool: 'aifs_write', match: 'handoff/link.md', error: { error: 'BACKEND_ERROR' } });
  F.ok('catch-up', { phase: 'post_switch' });
  assert.equal(F.rec().post_switch_catch_up, 'pending');
  F.fx.remove(linkEntry(F).new_id);
  const s = F.ok('catch-up', { phase: 'post_switch' });
  assert.equal(F.rec().post_switch_catch_up, 'done', JSON.stringify(s.member_lines));
  assert.equal(F.rec().in_item_rewrites['handoff/link.md'].done, true);
  assert.equal(F.rec().in_item_rewrites['handoff/link.md'].gone, true);
  assert.ok(F.rec().notes.some((x) => x.rewrite_dropped === 'handoff/link.md'));
  assert.equal(F.report().post_switch_catch_up, 'done');
});

test('146 failed_pointer_scan_is_never_skipped (review 8 S3)', () => {
  // the switch stops before any shared write
  const E = env();
  E.toVerified();
  E.fx.rule({ tool: 'aifs_list', match: '/shared/projects-index', error: { error: 'BACKEND_ERROR', message: 'boom' }, times: 0 });
  const n = E.fx.state.calls.length;
  const s = E.run('switch');
  assert.equal(s.reason, 'remote_error', JSON.stringify(s.reason));
  assert.ok(s.errors.some((x) => x.path === '/shared/projects-index' && x.code === 'BACKEND_ERROR'), JSON.stringify(s.errors));
  assert.equal(sharedWrites(E, n).length, 0);
  assert.equal(E.handshake().member_folder_id, E.OLD);
  assert.notEqual(E.rec().state, 'switched');
  E.fx.state.rules = [];
  assert.equal(E.ok('switch').state, 'switched');
  // a post-switch catch-up whose pointer read fails stays pending, then the next one scans again
  const F = env();
  F.toSwitched();
  F.fx.rule({ tool: 'aifs_read', exact: F.ptr, error: { error: 'BACKEND_ERROR', message: 'boom' }, times: 0 });
  const r = F.ok('catch-up', { phase: 'post_switch' });
  assert.ok(r.errors.some((x) => x.path === F.ptr && x.code === 'BACKEND_ERROR'), JSON.stringify(r.errors));
  assert.equal(F.rec().post_switch_catch_up, 'pending');
  assert.equal(F.report().post_switch_catch_up, 'pending');
  F.fx.state.rules = [];
  F.ok('catch-up', { phase: 'post_switch' });
  assert.equal(F.rec().post_switch_catch_up, 'done');
  // the inventory counts what it couldn't scan
  const G = env();
  G.fx.rule({ tool: 'aifs_list', match: '/shared/library-index', error: { error: 'BACKEND_ERROR' }, times: 0 });
  const inv = G.ok('inventory');
  assert.ok(inv.summary.pointer_scan_failed >= 1);
  assert.ok(inv.errors.some((x) => x.path === '/shared/library-index'));
});

test('147 link_rewrite_never_unguarded (review 8 nit)', () => {
  const E = env();
  E.ok('inventory', { full: false }); E.ok('inventory', { full: true }); E.ok('copy');
  const addr = `${E.newId()}/projects/p1/project.md`;
  E.fx.rule({ tool: 'aifs_stat', match: addr, revision_null: true, times: 0 });
  const r = E.run('prepare');
  assert.equal(r.reason, 'remote_error');
  assert.equal(E.fx.callsOf('aifs_write', addr).length, 0, 'nothing written without a revision to guard by');
  E.fx.state.rules = [];
  assert.equal(E.ok('prepare').state, 'prepared');
});

test('148 pre_switch_over_onto_an_unconfirmed_rewrite (review 8 nit)', () => {
  const E = env();
  E.toPrepared(); E.plan();
  // the move's link rewrite of the copy landed but wasn't confirmed: the record has the older revision
  const cur = E.fx.resolve(E.newPath('projects/p1/project.md'));
  const sha = require('node:crypto').createHash('sha256').update(Buffer.from(cur.b64, 'base64')).digest('hex').slice(0, 16);
  E.editRec((x) => { x.copies[E.ids.p1md].pending_write = sha; x.copies[E.ids.p1md].new_revision_written = 'rSTALE'; });
  E.fx.otherWrite(`id:${E.OLD}/projects/p1/project.md`, `edited in the old space\nsee id:${E.ids.p1}\n`);
  assert.equal(E.ok('catch-up', { phase: 'pre_switch' }).state, 'verified');
  const newP1 = E.rec().folders[E.ids.p1].new_id;
  assert.equal(E.fx.text(E.newPath('projects/p1/project.md')), `edited in the old space\nsee id:${newP1}\n`);
  assert.ok(!E.fx.children(newP1).some((c) => /conflict copy/.test(c.name)), 'no conflict copy beside the move\'s own write');
  assert.equal(E.rec().copies[E.ids.p1md].pending_write, undefined);
});

// ---------------------------------------------------------------- review 9

const APPLY_MD = () => fs.readFileSync(path.join(__dirname, '..', '..', 'api', 'apply-updates.md'), 'utf8');
const PUBLISH_MD = () => fs.readFileSync(path.join(__dirname, '..', '..', 'api', 'publish-updates.md'), 'utf8');

test('149 renamed_item_is_not_gone_its_grant_is_planned (review 9 M1)', () => {
  // renamed before regrant-plan ran on another computer (no permissions.json there): read by id
  for (const backend of ['gdrive', 'onedrive']) {
    const E = env({ backend });
    E.fx.item(E.ids.h).perms = [perm('carol@acme.com', 'writer')];
    E.toPrepared();
    fs.rmSync(stateFile(E, 'permissions.json'));
    E.fx.rename(E.ids.h, 'h2.md');
    const plan = E.plan();
    const row = plan.changes.find((c) => c.recipient === 'carol@acme.com');
    assert.ok(row, `${backend}: ${JSON.stringify(plan.changes)}`);
    assert.equal(row.resource, `id:${E.rec().id_map[E.ids.h]}`);
    const byId = backend === 'onedrive' ? `id:${E.fx.orgDriveId}:${E.ids.h}` : `id:${E.ids.h}`;
    assert.ok(E.fx.callsOf('aifs_get_permissions').some((c) => c.args.path === byId), `${backend}: read by id`);
  }
  // really gone (deleted): still gone, and checked again on the next regrant-plan
  const G = env();
  G.fx.item(G.ids.h).perms = [perm('carol@acme.com', 'writer')];
  G.toPrepared();
  fs.rmSync(stateFile(G, 'permissions.json'));
  G.fx.remove(G.ids.h);
  assert.ok(!G.plan().changes.some((c) => c.recipient === 'carol@acme.com'));
  assert.equal(JSON.parse(fs.readFileSync(stateFile(G, 'permissions.json'), 'utf8')).items[G.ids.h].gone, true);
  const n0 = G.fx.callsOf('aifs_get_permissions').filter((c) => c.args.path === `id:${G.ids.h}`).length;
  G.plan();
  assert.ok(G.fx.callsOf('aifs_get_permissions').filter((c) => c.args.path === `id:${G.ids.h}`).length > n0, 'a gone item is re-checked');
});

test('150 rename_before_the_switch_keeps_the_sharing (review 9 M2)', () => {
  // a file renamed after its grant was applied: regrant_needed, then the grant is on the new copy
  const E = env();
  E.fx.item(E.ids.h).perms = [perm('carol@acme.com', 'writer')];
  E.toPrepared();
  const file = E.apply(E.plan().changes);
  E.fx.rename(E.ids.h, 'h2.md');
  const r = E.run('catch-up', { phase: 'pre_switch', regrant_result_file: file });
  assert.equal(r.reason, 'regrant_needed', JSON.stringify(r.member_lines));
  const newCopy = E.rec().id_map[E.ids.h];
  const plan2 = E.plan();
  assert.ok(plan2.changes.some((c) => c.resource === `id:${newCopy}` && c.recipient === 'carol@acme.com'), JSON.stringify(plan2.changes));
  const file2 = E.apply(plan2.changes);
  assert.equal(E.ok('catch-up', { phase: 'pre_switch', regrant_result_file: file2 }).state, 'verified');
  assert.equal(E.ok('switch', { regrant_result_file: file2 }).state, 'switched');
  assert.ok((E.fx.item(newCopy).grants || []).some((p) => p.subject === 'carol@acme.com'), 'carol is on the live copy');
  // a renamed folder gets the check too
  const F = env();
  F.fx.item(F.ids.handoff).perms = [perm('dave@acme.com', 'reader')];
  F.toPrepared();
  const ff = F.apply(F.plan().changes);
  F.fx.rename(F.ids.handoff, 'handoff2');
  assert.equal(F.run('catch-up', { phase: 'pre_switch', regrant_result_file: ff }).reason, 'regrant_needed');
  const nf = F.rec().id_map[F.ids.handoff];
  assert.ok(F.plan().changes.some((c) => c.resource === `id:${nf}` && c.recipient === 'dave@acme.com'));
  // after the switch: the member is told
  const P = env();
  P.fx.item(P.ids.h).perms = [perm('carol@acme.com', 'writer')];
  P.toSwitched();
  P.fx.rename(P.ids.h, 'h2.md');
  const pr = P.ok('catch-up', { phase: 'post_switch' });
  assert.ok(pr.member_lines.some((l) => l.includes('handoff/h2.md was shared with carol@acme.com')), JSON.stringify(pr.member_lines));
});

test('151 unlistable_shared_folder_before_the_switch_has_a_way_out (review 9 M3)', () => {
  const E = env();
  E.toVerified();
  E.fx.rule({ tool: 'aifs_list', match: 'library-index', error: { error: 'ACCESS_DENIED', message: 'no' }, times: 0 });
  for (let n = 0; n < 2; n++) {
    const s = E.run('switch');
    assert.equal(s.reason, 'remote_error'); assert.equal(s.detail, 'pointer_scan_failed');
    assert.deepEqual(s.summary.pointer_scan_failed, ['/shared/library-index']);
    assert.equal(s.errors.filter((x) => x.path === '/shared/library-index').length, 1, 'reported once (review 9 nit)');
  }
  const ok = E.ok('switch', { accept_unscanned: true });
  assert.equal(ok.state, 'switched');
  assert.equal(ok.summary.links_not_rewritten.not_checked, 1);
  assert.deepEqual(E.report().pointers_not_rewritten, [{ path: '/shared/library-index', reason: 'not_checked' }]);
  assert.ok(E.fx.text(E.ptr).includes(E.rec().folders[E.ids.p1].new_id), 'the other pointers were rewritten');
  // /shared itself can't be listed: recorded, never thrown
  const F = env();
  F.toVerified();
  F.fx.rule({ tool: 'aifs_list', exact: '/shared', error: { error: 'ACCESS_DENIED', message: 'no' }, times: 0 });
  const f1 = F.run('switch');
  assert.equal(f1.detail, 'pointer_scan_failed'); assert.deepEqual(f1.summary.pointer_scan_failed, ['/shared']);
  assert.equal(F.ok('switch', { accept_unscanned: true }).state, 'switched');
  assert.ok(F.report().pointers_not_rewritten.some((x) => x.path === '/shared' && x.reason === 'not_checked'));
  // the text: the question, the arg, and publish-updates' reason
  const md = APPLY_MD();
  assert.ok(md.includes("I couldn't check {paths} for links to your old space. Try again later, or go on and leave any links there for your admin? (try later / go on)"));
  assert.ok(md.includes('`accept_unscanned`'));
  assert.ok(PUBLISH_MD().includes("couldn't check (the member couldn't list this folder)"));
});

test('152 unlistable_shared_folder_after_the_switch_reaches_done (review 9 M3)', () => {
  const E = env();
  E.toSwitched();
  assert.deepEqual(E.report().pending_why, ['no_catch_up_yet']);
  E.fx.rule({ tool: 'aifs_list', match: 'library-index', error: { error: 'ACCESS_DENIED', message: 'no' }, times: 0 });
  const r = E.ok('catch-up', { phase: 'post_switch' });
  assert.deepEqual(r.summary.pointer_scan_failed, ['/shared/library-index']);
  assert.equal(E.rec().post_switch_catch_up, 'pending');
  assert.deepEqual(E.report().pending_why, ['pointer_scan_failed']);
  const r2 = E.ok('catch-up', { phase: 'post_switch', accept_unscanned: true });
  assert.deepEqual(r2.summary.pointer_scan_failed, []);
  assert.equal(E.rec().post_switch_catch_up, 'done');
  assert.equal(E.report().post_switch_catch_up, 'done');
  assert.deepEqual(E.report().pending_why, []);
  assert.ok(E.report().pointers_not_rewritten.some((x) => x.path === '/shared/library-index' && x.reason === 'not_checked'));
  // a later scan that answers drops it
  E.fx.state.rules = [];
  E.ok('catch-up', { phase: 'post_switch' });
  assert.ok(!E.rec().pointer_changes.some((x) => x.state === 'not_checked'));
  assert.ok(!E.report().pointers_not_rewritten.some((x) => x.reason === 'not_checked'));
  assert.ok(PUBLISH_MD().includes('`pending_why[]`'));
});

test('153 failed_row_on_a_deleted_copy_never_blocks_for_ever (review 9 S1)', () => {
  const E = env();
  E.fx.item(E.ids.h).perms = [perm('carol@acme.com', 'writer')];
  E.toPrepared();
  const plan = E.plan();
  E.fx.remove(E.fx.resolve(E.newPath('handoff/h.md')).id);
  const file = E.apply(plan.changes, { fail: [plan.changes.findIndex((c) => c.resource_label === 'handoff/h.md') + 1] });
  const r1 = E.run('catch-up', { phase: 'pre_switch', regrant_result_file: file });
  assert.equal(r1.reason, 'regrant_incomplete');
  assert.ok(r1.member_lines.includes(LOST_SHARING('handoff/h.md')), JSON.stringify(r1.member_lines));
  assert.ok(E.fx.resolve(E.newPath('handoff/h.md')), 'created again');
  const r2 = E.run('catch-up', { phase: 'pre_switch', regrant_result_file: file });
  assert.equal(r2.detail, 'regrant_results_missing');
  const nid = E.rec().id_map[E.ids.h];
  const plan2 = E.plan();
  assert.ok(plan2.changes.some((c) => c.resource === `id:${nid}` && c.recipient === 'carol@acme.com'));
  const file2 = E.apply(plan2.changes);
  assert.equal(E.ok('catch-up', { phase: 'pre_switch', regrant_result_file: file2 }).state, 'verified');
  assert.equal(E.ok('switch', { regrant_result_file: file2 }).state, 'switched');
});

test('154 remote_error_stop_reason_text (review 9 S2)', () => {
  assert.ok(APPLY_MD().includes('`remote_error` -> show `member_lines` when there are any; otherwise one line from `errors` or `detail`'));
});

test('155 status_reports_shared_writes_started (review 9 S3)', () => {
  const E = env();
  E.toVerified();
  assert.equal(E.ok('status').summary.shared_writes_started, false);
  E.editRec((x) => { x.state = 'switching'; x.switch_step = 'rescan'; x.shared_writes_started = true; });
  const s = E.ok('status');
  assert.equal(s.summary.switch_step, 'rescan');
  assert.equal(s.summary.shared_writes_started, true);
  assert.ok(APPLY_MD().includes('or `summary.shared_writes_started` is true'));
});

test('156 regrant_plan_sharing_stop_has_its_detail (review 9 S4)', () => {
  const E = env();
  E.fx.rule({ tool: 'aifs_get_permissions', match: 'handoff/h.md', error: { error: 'BACKEND_ERROR', message: 'boom' }, times: 0 });
  E.toPrepared();
  const r = E.run('regrant-plan');
  assert.equal(r.reason, 'remote_error');
  assert.equal(r.detail, 'sharing_unreadable');
  assert.ok(APPLY_MD().includes('`detail: "sharing_unreadable"`'));
});

test('157 failed_row_on_a_renamed_items_earlier_copy_never_blocks_for_ever (review 10 S1)', () => {
  // a file: the failed row is on the earlier copy of an item renamed in the old space
  const E = env();
  E.fx.item(E.ids.h).perms = [perm('carol@acme.com', 'writer')];
  E.toPrepared();
  const plan = E.plan();
  const file = E.apply(plan.changes, { fail: [plan.changes.findIndex((c) => c.resource_label === 'handoff/h.md') + 1] });
  E.fx.rename(E.ids.h, 'h2.md');
  assert.equal(E.run('catch-up', { phase: 'pre_switch', regrant_result_file: file }).reason, 'regrant_needed');
  const file2 = E.apply(E.plan().changes);
  const r = E.run('catch-up', { phase: 'pre_switch', regrant_result_file: file2 });
  assert.equal(r.state, 'verified', JSON.stringify(r));
  assert.equal(E.ok('switch', { regrant_result_file: file2 }).state, 'switched');
  // a folder: the same, on the earlier copy of a renamed folder
  const F = env();
  F.fx.item(F.ids.handoff).perms = [perm('dave@acme.com', 'reader')];
  F.toPrepared();
  const fplan = F.plan();
  const ff = F.apply(fplan.changes, { fail: [fplan.changes.findIndex((c) => c.recipient === 'dave@acme.com') + 1] });
  F.fx.rename(F.ids.handoff, 'handoff2');
  assert.equal(F.run('catch-up', { phase: 'pre_switch', regrant_result_file: ff }).reason, 'regrant_needed');
  const ff2 = F.apply(F.plan().changes);
  const fr = F.run('catch-up', { phase: 'pre_switch', regrant_result_file: ff2 });
  assert.equal(fr.state, 'verified', JSON.stringify(fr));
  assert.equal(F.ok('switch', { regrant_result_file: ff2 }).state, 'switched');
});

test('158 rows_gate_line_names_the_path (review 10 follow-up 3)', () => {
  const E = env();
  E.fx.item(E.ids.h).perms = [perm('carol@acme.com', 'writer')];
  E.toPrepared();
  const plan = E.plan();
  const file = E.apply(plan.changes, { fail: [plan.changes.findIndex((c) => c.resource_label === 'handoff/h.md') + 1] });
  const r = E.run('catch-up', { phase: 'pre_switch', regrant_result_file: file });
  assert.equal(r.reason, 'regrant_incomplete');
  const line = r.member_lines.find((l) => /didn't apply/.test(l));
  assert.ok(line && line.includes('carol@acme.com on handoff/h.md') && !line.includes(' on id:'), JSON.stringify(r.member_lines));
});

test('159 declined_folder_row_never_hides_a_direct_grant_on_a_new_item (review 11)', () => {
  const E = env();
  E.fx.item(E.ids.handoff).perms = [perm('xena@acme.com', 'writer')];
  E.toPrepared();
  const p1 = E.plan();
  const n = p1.changes.findIndex((c) => c.resource_label === 'handoff') + 1;
  E.plan({ declined_rows: [n] });
  const rows1 = p1.changes.map((c, i) => ({ row: i + 1, op: 'share', resource: c.resource, recipient: c.recipient, role: c.role, state: i + 1 === n ? 'declined' : 'applied' }));
  const f = E.resultFile([{ run_result: 'partial', rows: rows1 }]);
  const nid = E.fx.addFile(E.ids.handoff, 'new.md', 'new\n');
  E.fx.item(nid).perms = [perm('xena@acme.com', 'writer')];
  const r = E.run('catch-up', { phase: 'pre_switch', regrant_result_file: f });
  assert.equal(r.reason, 'regrant_needed', JSON.stringify(r));
});

const resultRows = (changes, st) => changes.map((c, i) => ({ row: i + 1, op: 'share', resource: c.resource, recipient: c.recipient, role: c.role, state: st(c, i + 1) }));

test('160 failed_row_covered_by_a_later_applied_folder_row_never_blocks_for_ever (review 12 S1)', () => {
  const E = env();
  E.fx.item(E.ids.handoff).perms = [perm('xena@acme.com', 'writer')];
  E.fx.item(E.ids.h).perms = [perm('xena@acme.com', 'writer')];
  E.toPrepared();
  const p1 = E.plan();
  const n = p1.changes.findIndex((c) => c.resource_label === 'handoff') + 1;
  const p2 = E.plan({ declined_rows: [n] });
  assert.deepEqual(p2.changes.map((c) => c.resource_label), ['handoff/h.md']);
  const r1 = resultRows(p1.changes, (c, i) => (i === n ? 'declined' : (E.fx.grant(c.resource.slice(3), c.recipient, c.role), 'applied')));
  const r2 = resultRows(p2.changes, () => 'failed');
  let r = E.run('catch-up', { phase: 'pre_switch', regrant_result_file: E.resultFile([{ run_result: 'partial', rows: r1 }, { run_result: 'none', rows: r2 }]) });
  assert.equal(r.reason, 'regrant_incomplete', JSON.stringify(r));
  // the member re-plans and confirms the folder row this time: it covers h.md, so no re-plan lists h.md again
  const p3 = E.plan();
  assert.ok(!p3.changes.some((c) => c.resource_label === 'handoff/h.md'));
  const r3 = resultRows(p3.changes, (c) => { const live = (E.fx.item(c.resource.slice(3)).grants || []).some((x) => x.subject === c.recipient); if (!live) E.fx.grant(c.resource.slice(3), c.recipient, c.role); return live ? 'skipped_noop' : 'applied'; });
  r = E.run('catch-up', { phase: 'pre_switch', regrant_result_file: E.resultFile([{ run_result: 'complete', rows: r3 }]) });
  assert.equal(r.state, 'verified', JSON.stringify(r));
  assert.equal(E.ok('switch').state, 'switched');
});

test('161 failed_row_whose_grant_left_the_old_space_is_dropped_by_a_full_replan (review 12 S2)', () => {
  const failH = (E) => {
    E.fx.item(E.ids.h).perms = [perm('carol@acme.com', 'writer')];
    E.toPrepared();
    const p1 = E.plan();
    const f = E.apply(p1.changes, { fail: [p1.changes.findIndex((c) => c.resource_label === 'handoff/h.md') + 1] });
    assert.equal(E.run('catch-up', { phase: 'pre_switch', regrant_result_file: f }).reason, 'regrant_incomplete');
  };
  const noCache = (E) => fs.rmSync(path.join(E.dir, 'members', HASH, 'state', 'space-move', 'permissions.json'), { force: true });
  // the grant is gone from the old space: a full re-plan drops the stuck row, with a note
  const E = env();
  failH(E);
  E.fx.item(E.ids.h).perms = [];
  noCache(E);
  const p2 = E.plan();
  assert.ok(!p2.changes.some((c) => c.resource_label === 'handoff/h.md'));
  const f2 = p2.changes.length ? E.apply(p2.changes) : null;
  const r = E.run('catch-up', { phase: 'pre_switch', ...(f2 ? { regrant_result_file: f2 } : {}) });
  assert.equal(r.state, 'verified', JSON.stringify(r));
  assert.ok(r.member_lines.some((l) => l.includes('carol@acme.com no longer has that access to handoff/h.md')), JSON.stringify(r.member_lines));
  assert.equal(E.rec().regrant.dropped_rows.length, 1);
  assert.ok(!JSON.stringify(E.rec().regrant.dropped_rows).includes('carol'));
  // the grant is still there: the full re-plan lists it again, so the row stays gated
  const F = env();
  failH(F);
  noCache(F);
  assert.ok(F.plan().changes.some((c) => c.resource_label === 'handoff/h.md'));
  assert.equal(F.run('catch-up', { phase: 'pre_switch' }).reason, 'regrant_incomplete');
  // a declined_rows second table that leaves the row out never drops it (the full plan still has it)
  const G = env();
  G.fx.item(G.ids.handoff).perms = [perm('xena@acme.com', 'writer')];
  failH(G);
  const pf = G.plan();
  const nx = pf.changes.findIndex((c) => c.resource_label === 'handoff' && c.recipient === 'xena@acme.com') + 1;
  const p3 = G.plan({ declined_rows: [nx] });
  assert.ok(!p3.changes.some((c) => c.recipient === 'carol@acme.com'));
  const f3 = G.resultFile([{ run_result: 'partial', rows: resultRows(pf.changes, (c, i) => (i === nx ? 'declined' : 'skipped_noop')).filter((x) => x.recipient === 'xena@acme.com') }]);
  const rg = G.run('catch-up', { phase: 'pre_switch', regrant_result_file: f3 });
  assert.equal(rg.reason, 'regrant_incomplete', JSON.stringify(rg));
  assert.ok(rg.member_lines.some((l) => l.includes('carol@acme.com on handoff/h.md')), JSON.stringify(rg.member_lines));
});

const pjPath = (E) => path.join(E.dir, 'members', HASH, 'state', 'space-move', 'permissions.json');

test('162 stale_permissions_json_on_another_computer_never_drops_a_row_for_a_grant_still_there (review 13 R1)', () => {
  const E = env();
  // computer A: the full inventory caches h.md's sharing (nobody)
  E.toPrepared();
  const cacheA = fs.readFileSync(pjPath(E));
  // carol is given h.md in the old space afterwards; computer B (no permissions.json) plans, her row fails
  E.fx.item(E.ids.h).perms = [perm('carol@acme.com', 'writer')];
  fs.rmSync(pjPath(E));
  const p1 = E.plan();
  const n = p1.changes.findIndex((c) => c.resource_label === 'handoff/h.md' && c.recipient === 'carol@acme.com') + 1;
  assert.ok(n > 0);
  assert.equal(E.run('catch-up', { phase: 'pre_switch', regrant_result_file: E.apply(p1.changes, { fail: [n] }) }).reason, 'regrant_incomplete');
  // back on computer A, with its own older permissions.json: the full re-plan reads h.md fresh
  fs.writeFileSync(pjPath(E), cacheA);
  const p2 = E.plan();
  assert.ok(p2.changes.some((c) => c.resource_label === 'handoff/h.md' && c.recipient === 'carol@acme.com'));
  const r = E.run('catch-up', { phase: 'pre_switch' });
  assert.equal(r.reason, 'regrant_incomplete', JSON.stringify(r));
  assert.ok(!r.member_lines.some((l) => l.includes('no longer has that access')), JSON.stringify(r.member_lines));
  assert.equal((E.rec().regrant.dropped_rows || []).length, 0);
  assert.notEqual(E.run('switch').state, 'switched');
  // the pass is over once the plan is recorded, and each listing the plan read carries its read_at
  assert.equal(E.rec().regrant.perm_pass, undefined);
  const pj = JSON.parse(fs.readFileSync(pjPath(E), 'utf8'));
  for (const l of [pj.root_parent, pj.items[E.OLD], pj.items[E.ids.h], pj.items[E.ids.handoff]]) assert.equal(typeof l.read_at, 'string');
});

test('163 grant_added_after_the_full_inventory_on_an_existing_item_is_carried (review 13 R2)', () => {
  const E = env();
  E.toPrepared();
  // the member (or a writer) shares an existing, unchanged file after the full inventory
  E.fx.item(E.ids.doc).perms = [perm('dave@acme.com', 'writer')];
  const p = E.plan();
  assert.equal(p.changes.filter((c) => c.recipient === 'dave@acme.com').length, 1);
  const v = E.run('catch-up', { phase: 'pre_switch', regrant_result_file: E.apply(p.changes) });
  assert.equal(v.state, 'verified', JSON.stringify(v));
  assert.equal(E.ok('switch').state, 'switched');
  const newDoc = E.rec().copies[E.ids.doc].new_id;
  assert.ok((E.fx.item(newDoc).grants || []).some((g) => g.subject === 'dave@acme.com'));
});

test('163b a plan pass stopped part-way resumes and reads only what it has not read in that pass (review 13)', () => {
  const E = env();
  E.toPrepared();
  // a pass is under way (its stamp is kept): on the budget re-invocation in the same run
  // (continue:true, round 14) listings already read in it are not read again
  E.editRec((r) => { r.regrant.perm_pass = '2026-12-11T00:00:00.000Z'; });
  const pj = JSON.parse(fs.readFileSync(pjPath(E), 'utf8'));
  for (const [id, l] of Object.entries(pj.items)) if (id !== E.ids.h) l.read_at = '2026-12-11T00:00:00.000Z';
  pj.root_parent.read_at = '2026-12-11T00:00:00.000Z';
  fs.writeFileSync(pjPath(E), JSON.stringify(pj));
  const before = E.fx.state.calls.length;
  E.plan({ continue: true });
  const reads = E.fx.state.calls.slice(before).filter((c) => c.tool === 'aifs_get_permissions');
  assert.equal(reads.length, 1, JSON.stringify(reads));
  assert.equal(E.rec().regrant.perm_pass, undefined);
  // the next pass reads every listing again
  const b2 = E.fx.state.calls.length;
  E.plan();
  assert.ok(E.fx.state.calls.slice(b2).filter((c) => c.tool === 'aifs_get_permissions').length > 2);
});

// Round 14. Drive one plan pass through its budget partials (continue:true); every address is read
// at most once in the pass. Returns the last result and the number of calls.
function planPass(E, extra = {}) {
  const before = E.fx.state.calls.length;
  let r = E.run('regrant-plan', { ...extra, budget_s: 0.6 }); let n = 1;
  while (r.result === 'partial' && n < 30) { r = E.run('regrant-plan', { ...extra, budget_s: 0.6, continue: true }); n++; }
  const reads = E.fx.state.calls.slice(before).filter((c) => c.tool === 'aifs_get_permissions').map((c) => JSON.stringify(c.args));
  assert.equal(new Set(reads).size, reads.length, 'a listing was read twice in one pass');
  return { r, n };
}

test('164 gone and unreadable items that fill the budget never stall a plan pass (review 14 F1)', () => {
  // the member deletes a large folder in the old space after the copy: every item in it is gone
  const E = bulkEnv(40);
  E.toPrepared();
  E.fx.remove(E.fx.child(E.OLD, 'bulk').id);
  E.fx.rule({ tool: 'aifs_get_permissions', sleep_ms: 40, times: 0 });
  const a = planPass(E);
  assert.equal(a.r.result, 'ok', JSON.stringify(a.r));
  assert.ok(a.n > 1 && a.n < 30, String(a.n));
  // listings that keep failing: the pass ends with the sharing_unreadable stop naming every one
  const F = bulkEnv(40);
  F.toPrepared();
  F.fx.rule({ tool: 'aifs_get_permissions', match: 'bulk/', sleep_ms: 40, times: 0, error: { error: 'PERMISSION_DENIED' } });
  F.fx.rule({ tool: 'aifs_get_permissions', sleep_ms: 40, times: 0 });
  const b = planPass(F);
  assert.equal(b.r.result, 'stopped', JSON.stringify(b.r));
  assert.equal(b.r.detail, 'sharing_unreadable');
  assert.ok(b.n > 1, String(b.n));
  assert.equal(b.r.errors.filter((e) => e.path.startsWith('bulk/')).length, 40, JSON.stringify(b.r.errors));
  // carry on (accept_unreadable, a new pass) with the same permanent failures: the plan is recorded
  const c = planPass(F, { accept_unreadable: true });
  assert.equal(c.r.result, 'ok', JSON.stringify(c.r));
  assert.ok(c.n < 30, String(c.n));
  assert.equal(F.rec().regrant.perm_pass, undefined);
});

test('165 a pass started on a computer whose clock is ahead never lends its listings to a later pass (review 14 F2)', () => {
  const E = env();
  E.toPrepared();
  // the pass was started on a computer whose clock is 10 minutes fast; this one records the plan
  E.editRec((r) => { r.regrant.perm_pass = new Date(Date.now() + 10 * 60000).toISOString(); });
  E.plan({ continue: true });
  // dave is given doc.md in the old space; the next pass (this computer's clock) reads it fresh
  E.fx.item(E.ids.doc).perms = [perm('dave@acme.com', 'writer')];
  const before = E.fx.state.calls.length;
  const p = E.plan();
  assert.ok(E.fx.state.calls.slice(before).filter((c) => c.tool === 'aifs_get_permissions').length > 2);
  assert.equal(p.changes.filter((c) => c.recipient === 'dave@acme.com').length, 1, JSON.stringify(p.changes));
  E.ok('catch-up', { phase: 'pre_switch', regrant_result_file: E.apply(p.changes) });
  assert.equal(E.ok('switch').state, 'switched');
  assert.ok((E.fx.item(E.rec().copies[E.ids.doc].new_id).grants || []).some((g) => g.subject === 'dave@acme.com'));
});

test('166 the run after a sharing_unreadable stop (try later) starts a new pass (review 14 F3)', () => {
  const E = env();
  E.toPrepared();
  // one listing fails; the member answers try later
  E.fx.rule({ tool: 'aifs_get_permissions', match: 'handoff/h.md', times: 0, error: { error: 'BACKEND_ERROR' } });
  const r1 = E.run('regrant-plan');
  assert.equal(r1.detail, 'sharing_unreadable', JSON.stringify(r1));
  E.fx.state.rules = E.fx.state.rules.filter((x) => x.match !== 'handoff/h.md');
  // later, dave is given doc.md (already read in that stopped pass); the next run reads it again
  E.fx.item(E.ids.doc).perms = [perm('dave@acme.com', 'writer')];
  const p = E.plan();
  assert.equal(p.changes.filter((c) => c.recipient === 'dave@acme.com').length, 1, JSON.stringify(p.changes));
  E.ok('catch-up', { phase: 'pre_switch', regrant_result_file: E.apply(p.changes) });
  assert.equal(E.ok('switch').state, 'switched');
  assert.ok((E.fx.item(E.rec().copies[E.ids.doc].new_id).grants || []).some((g) => g.subject === 'dave@acme.com'));
});

test('CLI smoke: status and inventory through the spawned fake executor', () => {
  const E = env();
  const r = cli(E, 'status');
  assert.equal(r.status, 0); assert.equal(r.out.result, 'ok'); assert.equal(r.out.state, null); assert.equal(r.out.script_version, '1.0.0');
  const r2 = cli(E, 'inventory');
  assert.equal(r2.out.summary.folders, 17);
  assert.ok(E.fx.state.calls.every((c) => c.tool.startsWith('aifs_')));
});

// ---------------------------------------------------------------- 03h round-1 fixes (findings 173-179)

test('200 copy_is_looked_at_again_before_it_fails (03h F177a)', () => {
  const { statSettled, Budget } = M._internal;
  const mk = (n, left = 100000) => {
    const slept = []; let calls = 0;
    const ctx = { reserveMs: 5000, sleep: (ms) => slept.push(ms),
      x: { timeLeft: () => left, stat: () => (++calls <= n ? { ok: false, code: 'FILE_NOT_FOUND', message: 'nf' } : { ok: true, data: { id: 'X' } }) } };
    return { ctx, slept, calls: () => calls };
  };
  let t = mk(2); let d = statSettled(t.ctx, 'id:N/a.md');
  assert.ok(d.ok); assert.deepEqual(t.slept, [2000, 3000]);
  t = mk(9); d = statSettled(t.ctx, 'id:N/a.md');
  assert.equal(d.code, 'FILE_NOT_FOUND'); assert.deepEqual(t.slept, [2000, 3000, 5000]); assert.equal(t.calls(), 4);
  t = mk(0); d = statSettled(t.ctx, 'id:N/a.md'); assert.ok(d.ok); assert.deepEqual(t.slept, []);
  // another error is returned at once
  const ctxE = { reserveMs: 5000, sleep: () => assert.fail('no wait'), x: { timeLeft: () => 100000, stat: () => ({ ok: false, code: 'ACCESS_DENIED' }) } };
  assert.equal(statSettled(ctxE, 'id:N/a.md').code, 'ACCESS_DENIED');
  // too little time left for a wait: Budget (the unit runs again next call)
  t = mk(9, 6000); assert.throws(() => statSettled(t.ctx, 'id:N/a.md'), (e) => e instanceof Budget);
});

test('201 cut_off_recursive_listing_goes_per_folder (03h F173)', () => {
  const { listTree, Budget } = M._internal;
  const tree = { '': [{ name: 'a', type: 'directory' }, { name: 'f.md', type: 'file', size: 1 }], a: [{ name: 'g.md', type: 'file', size: 2 }] };
  let recursiveCalls = 0;
  const x = { list: (p, rec) => {
    if (rec) { recursiveCalls++; throw new Budget(); }
    const rel = p === 'ROOT' ? '' : p.slice('ROOT/'.length);
    return { ok: true, data: { entries: tree[rel] || [] } };
  } };
  const ctx = { beginUnit() {}, endUnit() {}, x };
  const prog = {};
  assert.throws(() => listTree(ctx, 'ROOT', prog), (e) => e instanceof Budget);
  assert.deepEqual(prog.queue, [''], 'per-folder mode is saved with the progress');
  const ents = listTree(ctx, 'ROOT', prog);
  assert.equal(recursiveCalls, 1, 'the whole recursive listing is not tried again');
  assert.deepEqual(ents.map((e) => e.path).sort(), ['a', 'a/g.md', 'f.md']);
  assert.equal(prog.queue, null);
  // a Budget before the listing starts (beginUnit) leaves the mode alone
  const p2 = {};
  const ctx2 = { beginUnit() { throw new Budget(); }, endUnit() {}, x };
  assert.throws(() => listTree(ctx2, 'ROOT', p2), (e) => e instanceof Budget);
  assert.equal(p2.queue, undefined);
});

test('202 stale_local_hit_not_reported (03h F174a)', () => {
  const E = env();
  E.toSwitched();
  const { stillNamesOld } = M._internal;
  const rec = E.rec();
  const other = path.join(E.dir, 'members', HASH, 'profile', 'notes.md');
  wjson(path.join(E.dir, 'members', HASH, 'profile', 'x.json'), { a: 1 });
  fs.writeFileSync(other, `old space id:${E.OLD}\n`);
  const ctx = { rec, hash: HASH, a: { project_dir: E.dir } };
  const hits = [`members/${HASH}/member-index.json`, `members/${HASH}/profile/notes.md`, `members/${HASH}/profile/x.json`];
  assert.deepEqual(stillNamesOld(ctx, hits), [`members/${HASH}/profile/notes.md`]);
  // and the switch names no "edit by hand" line for member-index.json
  const F = env();
  F.toVerified();
  const r = F.ok('switch');
  assert.ok(!r.member_lines.some((l) => l.includes('member-index.json')), JSON.stringify(r.member_lines));
  // one time for "switched" (03h F174c)
  assert.equal(F.handshake().move.switched, F.rec().switched);
});

test('203 catch_up_lines_held_until_the_last_call (03h F174b)', () => {
  const E = env();
  E.toSwitched();
  const held = stateFile(E, 'pending-lines.json');
  wjson(held, ['an earlier line']);
  const r = E.ok('catch-up', { phase: 'post_switch', continue: true });
  assert.ok(r.member_lines.includes('an earlier line'));
  assert.ok(!fs.existsSync(held), 'the file is removed with the finishing call');
  wjson(held, ['a stale line']);
  const r2 = E.ok('catch-up', { phase: 'post_switch' });
  assert.ok(!r2.member_lines.includes('a stale line'), 'a call without continue drops a leftover file');
  assert.ok(!fs.existsSync(held));
});

test('204 names_leave_the_record_when_done (03h F176)', () => {
  const E = env();
  E.fx.item(E.ids.p1).perms = [sd(E, ME), perm('sam@acme.com', 'writer')];
  E.toSwitched();
  assert.ok(JSON.stringify(E.rec().regrant).includes('sam@acme.com'), 'names kept while the move runs');
  const r = E.ok('catch-up', { phase: 'post_switch' });
  assert.equal(E.rec().post_switch_catch_up, 'done');
  assert.ok(!JSON.stringify(E.rec()).includes('@'), 'no address in the record after done');
  assert.ok(E.rec().regrant.trimmed && E.rec().regrant.trimmed.applied >= 1);
  assert.ok(r);
  // a later catch-up: a new file in p1 with sam's direct grant; sam already has p1 in the new space
  const nf = E.fx.addFile(E.ids.p1, 'later.md', 'x');
  E.fx.item(nf).perms = [sd(E, ME), perm('sam@acme.com', 'writer')];
  const r2 = E.ok('catch-up', { phase: 'other_install' });
  assert.ok(!r2.member_lines.some((l) => /share it again/.test(l)), JSON.stringify(r2.member_lines));
  // without that access in the new space the member is still told
  const nf2 = E.fx.addFile(E.ids.p2, 'later2.md', 'x');
  E.fx.item(nf2).perms = [sd(E, ME), perm('kim@acme.com', 'writer')];
  const r3 = E.ok('catch-up', { phase: 'other_install' });
  assert.ok(r3.member_lines.some((l) => l.includes('projects/p2/later2.md was shared with kim@acme.com')), JSON.stringify(r3.member_lines));
});

test('205 switch_lists_new_links_of_reshared_items (03h F179)', () => {
  const E = env();
  E.fx.item(E.ids.p1).perms = [sd(E, ME), perm('sam@acme.com', 'writer')];
  const r = E.toSwitched();
  const items = r.summary.shared_items;
  assert.ok(Array.isArray(items) && items.some((i) => i.path === 'projects/p1' && /^https:\/\/fake\.example\//.test(i.web_url)), JSON.stringify(items));
  assert.ok(!JSON.stringify(items).includes('@'), 'no names');
  assert.equal(r.summary.people, 1);
});

test('206 copy_counts_folders_done (03h F169f)', () => {
  const E = env();
  E.ok('inventory', { full: false }); E.ok('inventory', { full: true });
  const r = E.ok('copy');
  assert.equal(r.counts.folders_done, r.counts.folders);
});

test('207 partial_inventory_shows_what_it_has_listed (03h F169d)', () => {
  const E = env();
  E.fx.rule({ tool: 'aifs_list', match: E.OLD, recursive: true, error: { error: 'EXEC_TIMEOUT' }, times: 0 });
  E.fx.rule({ tool: 'aifs_list', sleep_ms: 300, times: 0 });
  const r = E.run('inventory', { full: false, budget_s: 2 });
  assert.equal(r.result, 'partial', JSON.stringify(r));
  assert.ok(r.counts.folders > 0 || r.counts.files > 0, JSON.stringify(r.counts));
});

test('208 partial_catch_up_holds_its_lines_for_the_finishing_call (03h F174b)', () => {
  const E = env();
  E.toSwitched();
  const nf = E.fx.addFile(E.ids.p1, 'later.md', 'x');
  E.fx.item(nf).perms = [sd(E, ME), perm('sam@acme.com', 'writer')];
  E.fx.rule({ tool: 'aifs_list', match: E.OLD, recursive: true, error: { error: 'EXEC_TIMEOUT' }, times: 0 });
  E.fx.rule({ tool: 'aifs_list', sleep_ms: 250, times: 0 });
  const held = stateFile(E, 'pending-lines.json');
  let r = E.run('catch-up', { phase: 'post_switch', budget_s: 2 }); let n = 0; let partials = 0;
  while (r.result === 'partial' && n < 60) {
    partials++;
    assert.deepEqual(r.member_lines, [], 'a partial call returns no lines; they are held');
    r = E.run('catch-up', { phase: 'post_switch', budget_s: 2, continue: true }); n++;
  }
  assert.ok(partials > 0, 'at least one partial call');
  assert.equal(r.result, 'ok', JSON.stringify(r));
  assert.ok(r.member_lines.some((l) => l.includes('projects/p1/later.md was shared with sam@acme.com')), JSON.stringify(r.member_lines));
  assert.ok(!fs.existsSync(held));
});

// AIFS:FILE-END

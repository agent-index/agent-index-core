'use strict';
// Driver tests for lib/clone (core 4.3.0, part D 2.9: D-U1 to D-U12). Run: node --test lib/clone/clone-drivers.test.js
// Builds bare git repos in a temp folder and runs each driver against file:// URLs:
//   bash-node    clone-repos.sh with Node on PATH (resolve-refs.js decides)
//   bash-nonode  clone-repos.sh with AGENT_INDEX_CLONE_NO_NODE=1 (the built-in python3 resolver)
//   pwsh         clone-repos.ps1 under pwsh, only when pwsh is on PATH (skipped with a note otherwise;
//                the Windows live cases cover Windows PowerShell 5.1)
const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const fs = require('node:fs');
const os = require('node:os');
const { spawnSync } = require('node:child_process');

const SH = path.join(__dirname, 'clone-repos.sh');
const PS1 = path.join(__dirname, 'clone-repos.ps1');
const has = (cmd) => spawnSync('bash', ['-c', `command -v ${cmd}`], { encoding: 'utf8' }).status === 0;
const HAS_GIT = has('git') && has('python3');
const HAS_PWSH = has('pwsh');
const NODE_DIR = path.dirname(process.execPath);

const PATHS = [
  { id: 'bash-node', run: (m, env) => spawnSync('bash', [SH, m], { encoding: 'utf8', env: { ...env, PATH: NODE_DIR + path.delimiter + env.PATH } }) },
  { id: 'bash-nonode', run: (m, env) => spawnSync('bash', [SH, m], { encoding: 'utf8', env: { ...env, AGENT_INDEX_CLONE_NO_NODE: '1' } }) },
];
if (HAS_PWSH) PATHS.push({ id: 'pwsh', run: (m, env) => spawnSync('pwsh', ['-NoProfile', '-NonInteractive', '-File', PS1, '-Manifest', m], { encoding: 'utf8', env: { ...env, PATH: NODE_DIR + path.delimiter + env.PATH } }) });
if (HAS_PWSH) PATHS.push({ id: 'pwsh-nonode', run: (m, env) => spawnSync('pwsh', ['-NoProfile', '-NonInteractive', '-File', PS1, '-Manifest', m], { encoding: 'utf8', env: { ...env, AGENT_INDEX_CLONE_NO_NODE: '1' } }) });
const JS_PATHS = new Set(['bash-node', 'pwsh']);

const ROOT = HAS_GIT ? fs.mkdtempSync(path.join(os.tmpdir(), 'clone-drivers-')) : null;
const GIT_ENV = { ...process.env, GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@example.invalid', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@example.invalid', GIT_CONFIG_NOSYSTEM: '1' };
const RUN_ENV = { ...process.env };
delete RUN_ENV.AGENT_INDEX_CLONE_NO_NODE;

function git(cwd, ...args) {
  const r = spawnSync('git', args, { cwd, encoding: 'utf8', env: GIT_ENV });
  if (r.status !== 0) throw new Error(`git ${args.join(' ')}: ${r.stderr}`);
  return r.stdout.trim();
}

/** A bare remote. main: commits in order, each {version, tags}; branches: {name: version} (one commit off main's tip). */
const remotes = {};
function remote(name, { main = [{ version: '1.0.0' }], branches = {} } = {}) {
  if (remotes[name]) return remotes[name];
  const work = path.join(ROOT, 'src', name);
  fs.mkdirSync(work, { recursive: true });
  git(work, 'init', '-q', '-b', 'main');
  const shas = {};
  for (const c of main) {
    fs.writeFileSync(path.join(work, 'collection.json'), JSON.stringify({ name, version: c.version }) + '\n');
    git(work, 'add', '-A'); git(work, 'commit', '-q', '-m', `v ${c.version}`);
    for (const t of c.tags || []) { git(work, 'tag', t); shas[t] = git(work, 'rev-parse', 'HEAD'); }
  }
  shas.main = git(work, 'rev-parse', 'HEAD');
  for (const [b, version] of Object.entries(branches)) {
    git(work, 'checkout', '-q', '-b', b, 'main');
    fs.writeFileSync(path.join(work, 'collection.json'), JSON.stringify({ name, version, branch: b }) + '\n');
    git(work, 'add', '-A'); git(work, 'commit', '-q', '-m', b);
    shas[b] = git(work, 'rev-parse', 'HEAD');
    git(work, 'checkout', '-q', 'main');
  }
  const bare = path.join(ROOT, 'remotes', name + '.git');
  fs.mkdirSync(path.dirname(bare), { recursive: true });
  git(ROOT, 'clone', '-q', '--bare', work, bare);
  remotes[name] = { url: 'file://' + bare, shas };
  return remotes[name];
}

let seq = 0;
/** Run one driver path over a manifest in a fresh (or given) install root. */
function drive(p, manifest, installRoot) {
  const root = installRoot || fs.mkdtempSync(path.join(ROOT, `inst-${p.id}-${++seq}-`));
  const mpath = path.join(root, `manifest-${++seq}.json`);
  fs.writeFileSync(mpath, JSON.stringify({ host_os: 'linux', install_root: root, backend: 'gdrive', ...manifest }));
  const r = p.run(mpath, RUN_ENV);
  let record = null;
  try { record = JSON.parse(fs.readFileSync(path.join(root, '.agent-index', 'clone-resolution.json'), 'utf8')); } catch (_) { /* none */ }
  return { root, status: r.status, out: (r.stdout || '') + (r.stderr || ''), record };
}
const summary = (rec, name) => { const e = rec && rec.repos && rec.repos[name]; return e ? [e.ref_type, e.ref, e.commit, e.pin == null ? null : e.pin] : null; };
const headOf = (dir) => git(dir, 'rev-parse', 'HEAD');
const versionIn = (dir) => JSON.parse(fs.readFileSync(path.join(dir, 'collection.json'), 'utf8')).version;

// D-U8 collects each case's per-repo decisions per path and compares them at the end.
const parity = {};
function note(caseId, pathId, value) { (parity[caseId] = parity[caseId] || {})[pathId] = value; }

const opts = HAS_GIT ? {} : { skip: 'git and python3 are needed for the driver tests' };

test('D-U0 paths under test', opts, (t) => {
  if (!HAS_PWSH) t.diagnostic('pwsh not on PATH: the PowerShell driver cases are skipped (Windows live AT-1 / AT-3 cover Windows PowerShell 5.1)');
  assert.ok(PATHS.length >= 2);
});

test('D-U1 catalog, repo with no tags -> default-branch head, no phantom check, record mode catalog', opts, () => {
  const cat = remote('cat-notags', { main: [{ version: '0.0.0' }] });
  for (const p of PATHS) {
    const r = drive(p, { mode: 'catalog', repos: [{ name: 'cat', git_url: cat.url }] });
    assert.equal(r.status, 0, `${p.id}: ${r.out}`);
    assert.match(r.out, /OK {4}cat -- main@\w{7} \(catalog, default-branch head -- the catalog has no release tag\)/, p.id);
    assert.equal(r.record.repos.cat.ref_type, 'branch_head', p.id);
    assert.equal(r.record.repos.cat.mode, 'catalog', p.id);
    assert.equal(r.record.repos.cat.pin, null, p.id);
    note('D-U1', p.id, [r.status, summary(r.record, 'cat')]);
  }
});

test('D-U2 infra, zero-tag repo whose version differs from the manifest -> phantom FAILED (guard kept)', opts, () => {
  const s3 = remote('s3-notags', { main: [{ version: '1.0.0' }] });
  for (const p of PATHS) {
    const r = drive(p, { mode: 'infra', repos: [{ name: 's3', git_url: s3.url, version: '2.0.0' }] });
    assert.equal(r.status, 1, `${p.id}: ${r.out}`);
    assert.match(r.out, /FAILED s3 -- .*phantom/, p.id);
    note('D-U2', p.id, [r.status, summary(r.record, 's3')]);
  }
});

test('D-U3 infra, pin to the older release -> that tag, record pin, label held', opts, () => {
  const core = remote('core', { main: [{ version: '1.0.0', tags: ['v1.0.0'] }, { version: '2.0.0', tags: ['v2.0.0'] }], branches: { 'channel/dev-2': '2.1.0' } });
  for (const p of PATHS) {
    const r = drive(p, { mode: 'infra', repos: [{ name: 'agent-index-core', git_url: core.url, pin: '1.0.0' }] });
    assert.equal(r.status, 0, `${p.id}: ${r.out}`);
    assert.equal(versionIn(path.join(r.root, 'agent-index-core')), '1.0.0', p.id);
    assert.deepEqual(summary(r.record, 'agent-index-core'), ['tag', 'v1.0.0', core.shas['v1.0.0'], '1.0.0'], p.id);
    assert.equal(r.record.repos['agent-index-core'].mode, 'infra', p.id);
    assert.match(r.out, /OK {4}agent-index-core -- v1\.0\.0@\w{7} \(release tag, held at 1\.0\.0\)/, p.id);
    note('D-U3', p.id, [r.status, summary(r.record, 'agent-index-core')]);
  }
});

test('D-U4 infra, pin to a missing tag -> FAILED names the tag; the existing checkout is not changed', opts, () => {
  const core = remote('core');
  for (const p of PATHS) {
    const first = drive(p, { mode: 'infra', repos: [{ name: 'agent-index-core', git_url: core.url, pin: '1.0.0' }] });
    assert.equal(first.status, 0, `${p.id}: ${first.out}`);
    const before = headOf(path.join(first.root, 'agent-index-core'));
    const r = drive(p, { mode: 'infra', repos: [{ name: 'agent-index-core', git_url: core.url, pin: '9.9.9' }] }, first.root);
    assert.equal(r.status, 1, `${p.id}: ${r.out}`);
    assert.match(r.out, /FAILED agent-index-core -- release tag v9\.9\.9 not found on the remote \(held at 9\.9\.9\); not taking another release/, p.id);
    assert.equal(headOf(path.join(first.root, 'agent-index-core')), before, p.id);
    note('D-U4', p.id, [r.status, summary(r.record, 'agent-index-core')]);
  }
});

test('D-U5 channel dev-2, repo with channel/dev-2 -> channel ref on every path (no Node needed)', opts, () => {
  const core = remote('core');
  for (const p of PATHS) {
    const r = drive(p, { mode: 'infra', channel: 'dev-2', repos: [{ name: 'agent-index-core', git_url: core.url }] });
    assert.equal(r.status, 0, `${p.id}: ${r.out}`);
    assert.doesNotMatch(r.out, /FATAL/, p.id);
    assert.deepEqual(summary(r.record, 'agent-index-core'), ['channel', 'channel/dev-2', core.shas['channel/dev-2'], null], p.id);
    assert.equal(r.record.channel, 'dev-2', p.id);
    assert.equal(r.record.repos['agent-index-core'].channel, 'dev-2', p.id);
    note('D-U5', p.id, [r.status, summary(r.record, 'agent-index-core')]);
  }
});

test('D-U6 channel name "Dev 2" -> exit 2 with the same message on every path', opts, () => {
  const core = remote('core');
  const msgs = new Set();
  for (const p of PATHS) {
    const r = drive(p, { mode: 'infra', channel: 'Dev 2', repos: [{ name: 'agent-index-core', git_url: core.url }] });
    assert.equal(r.status, 2, `${p.id}: ${r.out}`);
    const line = r.out.split(/\r?\n/).find((l) => l.startsWith('FATAL:'));
    assert.ok(line, `${p.id}: ${r.out}`);
    assert.ok(line.includes('invalid channel name \\"Dev 2\\" -- use lowercase letters, digits and hyphens (max 40), e.g. dev-1'), `${p.id}: ${line}`);
    msgs.add(line.trim());
  }
  assert.equal(msgs.size, 1, [...msgs].join('\n'));
});

test('D-U7 refresh over existing clones with the pin removed -> highest tag; other repos kept in the record', opts, () => {
  const core = remote('core');
  const adapter = remote('adapter', { main: [{ version: '2.12.0', tags: ['v2.12.0'] }] });
  for (const p of PATHS) {
    const first = drive(p, { mode: 'infra', repos: [{ name: 'agent-index-core', git_url: core.url, pin: '1.0.0' }, { name: 'agent-index-filesystem-gdrive', git_url: adapter.url }] });
    assert.equal(first.status, 0, `${p.id}: ${first.out}`);
    const r = drive(p, { mode: 'infra', repos: [{ name: 'agent-index-core', git_url: core.url }] }, first.root);
    assert.equal(r.status, 0, `${p.id}: ${r.out}`);
    assert.equal(versionIn(path.join(r.root, 'agent-index-core')), '2.0.0', p.id);
    assert.deepEqual(summary(r.record, 'agent-index-core'), ['tag', 'v2.0.0', core.shas['v2.0.0'], null], p.id);
    assert.deepEqual(summary(r.record, 'agent-index-filesystem-gdrive'), ['tag', 'v2.12.0', adapter.shas['v2.12.0'], null], p.id);
    note('D-U7', p.id, [r.status, summary(r.record, 'agent-index-core'), summary(r.record, 'agent-index-filesystem-gdrive')]);
  }
});

test('D-U9 pre-release above a release: resolve-refs.js takes it, the built-in resolvers do not (recorded difference)', opts, () => {
  const pre = remote('prerelease', { main: [{ version: '1.9.0', tags: ['v1.9.0'] }, { version: '2.0.0-rc1', tags: ['v2.0.0-rc1'] }] });
  for (const p of PATHS) {
    const r = drive(p, { mode: 'infra', repos: [{ name: 'pre', git_url: pre.url }] });
    assert.equal(r.status, 0, `${p.id}: ${r.out}`);
    const want = JS_PATHS.has(p.id) ? 'v2.0.0-rc1' : 'v1.9.0';
    assert.equal(r.record.repos.pre.ref, want, p.id);
  }
});

test('D-U10 files: .ps1 ASCII with no apostrophe inside a double-quoted string; .sh passes bash -n; both end with FILE-END', opts, () => {
  const ps = fs.readFileSync(PS1, 'utf8');
  assert.ok(/^[\x09\x0a\x0d\x20-\x7e]*$/.test(ps), 'clone-repos.ps1 is not ASCII');
  // A small PowerShell lexer: report any ' that sits inside a "..." string (comments and '...' strings skipped).
  const offenders = [];
  ps.split('\n').forEach((line, i) => {
    let q = null;
    for (let k = 0; k < line.length; k++) {
      const c = line[k];
      if (q === null) {
        if (c === '#') break;
        if (c === '"' || c === "'") q = c;
      } else if (q === "'") {
        if (c === "'" && line[k + 1] === "'") k++; else if (c === "'") q = null;
      } else {
        if (c === '`') k++;
        else if (c === '"' && line[k + 1] === '"') k++;
        else if (c === '"') q = null;
        else if (c === "'") offenders.push(`${i + 1}: ${line.trim()}`);
      }
    }
  });
  assert.deepEqual(offenders, []);
  assert.equal(spawnSync('bash', ['-n', SH]).status, 0);
  for (const f of [PS1, SH]) assert.match(fs.readFileSync(f, 'utf8').trimEnd(), /# AIFS:FILE-END$/, f);
});

test('D-U11 bash: an infra pin with no version is not shifted into want_version; a collections version with no pin stays the version', opts, () => {
  const core = remote('core');
  const coll = remote('coll', { main: [{ version: '1.0.0', tags: ['v1.0.0'] }, { version: '1.1.0', tags: ['v1.1.0'] }] });
  for (const p of PATHS.filter((x) => x.id.startsWith('bash'))) {
    const a = drive(p, { mode: 'infra', repos: [{ name: 'agent-index-core', git_url: core.url, pin: '1.0.0' }] });
    assert.equal(a.status, 0, `${p.id}: ${a.out}`);
    assert.equal(a.record.repos['agent-index-core'].pin, '1.0.0', p.id);
    assert.match(a.out, /\(release tag, held at 1\.0\.0\)/, p.id);
    const b = drive(p, { mode: 'collections', repos: [{ name: 'coll', git_url: coll.url, version: '1.0.0' }] });
    assert.equal(b.status, 0, `${p.id}: ${b.out}`);
    assert.deepEqual(summary(b.record, 'coll'), ['tag', 'v1.0.0', coll.shas['v1.0.0'], null], p.id);
    assert.equal(b.record.repos.coll.mode, 'collections', p.id);
    assert.match(b.out, /\(collection, release tag from manifest version\)/, p.id);
  }
});

test('D-U12 pin in a catalog manifest, and pin "latest" -> FAILED with the resolve-refs.js text on every path', opts, () => {
  const core = remote('core');
  for (const p of PATHS) {
    const a = drive(p, { mode: 'catalog', repos: [{ name: 'agent-index-core', git_url: core.url, pin: '1.0.0' }] });
    assert.equal(a.status, 1, `${p.id}: ${a.out}`);
    assert.match(a.out, /FAILED agent-index-core -- pin is only valid in infra mode \(this manifest is catalog\)/, p.id);
    const b = drive(p, { mode: 'infra', repos: [{ name: 'agent-index-core', git_url: core.url, pin: 'latest' }] });
    assert.equal(b.status, 1, `${p.id}: ${b.out}`);
    assert.match(b.out, /FAILED agent-index-core -- invalid pin "latest" -- use a release version such as 4\.2\.0/, p.id);
    const failedLine = (o) => o.split(/\r?\n/).find((l) => l.includes('FAILED agent-index-core')).trim();
    note('D-U12', p.id, [a.status, summary(a.record, 'agent-index-core'), failedLine(a.out), b.status, summary(b.record, 'agent-index-core'), failedLine(b.out)]);
  }
});

test('D-U8 parity: every path decides the same (ref_type, ref, commit, pin) for every case above', opts, () => {
  for (const [caseId, byPath] of Object.entries(parity)) {
    const ids = Object.keys(byPath);
    assert.equal(ids.length, PATHS.length, caseId);
    for (const id of ids.slice(1)) assert.deepEqual(byPath[id], byPath[ids[0]], `${caseId}: ${id} vs ${ids[0]}`);
  }
  assert.ok(Object.keys(parity).length >= 6);
});

test.after(() => { if (ROOT) fs.rmSync(ROOT, { recursive: true, force: true }); });

// AIFS:FILE-END

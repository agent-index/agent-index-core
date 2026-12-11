'use strict';
// Phase U of distribution-channels-test-plan.md. Run: node --test lib/clone/resolve-refs.test.js
const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const fs = require('node:fs');
const os = require('node:os');
const { spawnSync } = require('node:child_process');
const { parseLsRemote, highestTag, resolveManifest, CLONE_FEATURES } = require('./resolve-refs.js');

const LS = (lines) => lines.join('\n');
const CORE = LS([
  'ref: refs/heads/main\tHEAD',
  'aaaaaaa1\tHEAD',
  'aaaaaaa1\trefs/heads/main',
  'ccccccc1\trefs/heads/channel/dev-1',
  'ddddddd1\trefs/heads/feature/x',
  '1111111\trefs/tags/v3.9.1',
  '2222222\trefs/tags/v3.29.2',
  '3333333\trefs/tags/v3.10.0',
  '4444444\trefs/tags/v3.29.2^{}',
  '5555555\trefs/tags/not-a-release',
]);
const NOTAGS = LS(['ref: refs/heads/main\tHEAD', 'eeeeeee1\trefs/heads/main']);
const fx = { 'https://x/core.git': CORE, 'https://x/s3.git': NOTAGS };
const ls = (url) => { if (!(url in fx)) throw new Error('no fixture'); return fx[url]; };

test('U1 tag ordering is numeric: v3.29.2 beats v3.10.0 and v3.9.1 (the old bash bug)', () => {
  assert.equal(highestTag(parseLsRemote(CORE).tags), 'v3.29.2');
});

test('U2 suffix tags rank below the same release and do not break parsing', () => {
  assert.equal(highestTag({ 'v3.32.0-rc1': 'a', 'v3.32.0': 'b', 'v3.31.9': 'c' }), 'v3.32.0');
  assert.equal(highestTag({ 'v3.32.0-rc2': 'a', 'v3.31.0': 'b' }), 'v3.32.0-rc2');
  assert.equal(highestTag({ 'v3.32.0-rc2': 'a', 'v3.32.0-rc10': 'b' }), 'v3.32.0-rc10');
});

test('U3 annotated tags resolve to the peeled commit', () => {
  assert.equal(parseLsRemote(CORE).tags['v3.29.2'], '4444444');
});

test('U4 channel branch present -> channel head', () => {
  const r = resolveManifest({ mode: 'infra', channel: 'dev-1', repos: [{ name: 'core', git_url: 'https://x/core.git' }] }, ls);
  assert.deepEqual([r.repos[0].ref_type, r.repos[0].ref, r.repos[0].commit], ['channel', 'channel/dev-1', 'ccccccc1']);
});

test('U5 channel branch absent -> falls back to the highest tag (infra)', () => {
  const r = resolveManifest({ mode: 'infra', channel: 'dev-2', repos: [{ name: 'core', git_url: 'https://x/core.git' }] }, ls);
  assert.deepEqual([r.repos[0].ref_type, r.repos[0].ref], ['tag', 'v3.29.2']);
});

test('U6 no channel set -> highest tag (production behaviour)', () => {
  const r = resolveManifest({ mode: 'infra', repos: [{ name: 'core', git_url: 'https://x/core.git' }] }, ls);
  assert.equal(r.channel, null);
  assert.equal(r.repos[0].ref, 'v3.29.2');
});

test('U7 zero tags -> default-branch head (infra), want_version carried for the phantom check', () => {
  const r = resolveManifest({ mode: 'infra', repos: [{ name: 's3', git_url: 'https://x/s3.git', version: '1.0.0' }] }, ls);
  assert.deepEqual([r.repos[0].ref_type, r.repos[0].ref, r.repos[0].want_version], ['branch_head', 'main', '1.0.0']);
});

test('U8 collections mode without version: channel when present, else default-branch head', () => {
  const a = resolveManifest({ mode: 'collections', channel: 'dev-1', repos: [{ name: 'core', git_url: 'https://x/core.git' }] }, ls);
  assert.equal(a.repos[0].ref_type, 'channel');
  const b = resolveManifest({ mode: 'collections', repos: [{ name: 'core', git_url: 'https://x/core.git' }] }, ls);
  assert.deepEqual([b.repos[0].ref_type, b.repos[0].ref], ['branch_head', 'main']);
});

test('U8b collections mode with version: tag v<version>, not default-branch head (bug 20260926-8d20ea22-133903-0ddf)', () => {
  const r = resolveManifest({ mode: 'collections', repos: [{ name: 'core', git_url: 'https://x/core.git', version: '3.10.0' }] }, ls);
  assert.deepEqual([r.repos[0].ref_type, r.repos[0].ref, r.repos[0].commit, r.repos[0].want_version], ['tag', 'v3.10.0', '3333333', '3.10.0']);
  // not the highest tag either: the manifest version wins
  const a = resolveManifest({ mode: 'collections', repos: [{ name: 'core', git_url: 'https://x/core.git', version: '3.29.2' }] }, ls);
  assert.deepEqual([a.repos[0].ref, a.repos[0].commit], ['v3.29.2', '4444444']);
  // a leading "v" in the manifest version is tolerated
  const v = resolveManifest({ mode: 'collections', repos: [{ name: 'core', git_url: 'https://x/core.git', version: 'v3.9.1' }] }, ls);
  assert.equal(v.repos[0].ref, 'v3.9.1');
});

test('U8c collections mode with version but no such tag -> loud per-repo error, no HEAD fallback', () => {
  const r = resolveManifest({ mode: 'collections', repos: [{ name: 'core', git_url: 'https://x/core.git', version: '9.9.9' }] }, ls);
  assert.equal(r.repos.length, 0);
  assert.equal(r.errors.length, 1);
  assert.match(r.errors[0].error, /v9\.9\.9 not found.*tagnofallback/);
});

test('U8e collections mode with version on a zero-tag repo -> default-branch head + want_version (driver phantom check)', () => {
  const r = resolveManifest({ mode: 'collections', repos: [{ name: 's3', git_url: 'https://x/s3.git', version: '1.0.0' }] }, ls);
  assert.deepEqual([r.repos[0].ref_type, r.repos[0].ref, r.repos[0].want_version], ['branch_head', 'main', '1.0.0']);
});

test('U8d collections mode with version on a channel org: channel branch still wins, tag when the branch is absent', () => {
  const a = resolveManifest({ mode: 'collections', channel: 'dev-1', repos: [{ name: 'core', git_url: 'https://x/core.git', version: '3.10.0' }] }, ls);
  assert.deepEqual([a.repos[0].ref_type, a.repos[0].ref], ['channel', 'channel/dev-1']);
  const b = resolveManifest({ mode: 'collections', channel: 'dev-2', repos: [{ name: 'core', git_url: 'https://x/core.git', version: '3.10.0' }] }, ls);
  assert.deepEqual([b.repos[0].ref_type, b.repos[0].ref], ['tag', 'v3.10.0']);
});

test('U12 catalog mode, zero tags -> default-branch head, no want_version, no error (bug 7f2e)', () => {
  const r = resolveManifest({ mode: 'catalog', repos: [{ name: 'catalog-repo', git_url: 'https://x/s3.git' }] }, ls);
  assert.equal(r.errors.length, 0);
  assert.deepEqual([r.repos[0].ref_type, r.repos[0].ref, r.repos[0].want_version, r.repos[0].mode], ['branch_head', 'main', null, 'catalog']);
});

test('U13 catalog mode with release tags -> highest tag; channel branch still wins on a channel org', () => {
  const t = resolveManifest({ mode: 'catalog', repos: [{ name: 'cat', git_url: 'https://x/core.git' }] }, ls);
  assert.deepEqual([t.repos[0].ref_type, t.repos[0].ref], ['tag', 'v3.29.2']);
  const c = resolveManifest({ mode: 'catalog', channel: 'dev-1', repos: [{ name: 'cat', git_url: 'https://x/core.git' }] }, ls);
  assert.deepEqual([c.repos[0].ref_type, c.repos[0].ref], ['channel', 'channel/dev-1']);
});

test('U14 unknown modes are still rejected', () => {
  assert.throws(() => resolveManifest({ mode: 'catalogue', repos: [] }, ls), /mode must be infra\|collections\|catalog/);
});

// ---- holds (core 4.3.0, CI-037; part D 2.9) ----

test('U15 infra pin -> that release tag, not the highest; output carries pin', () => {
  const r = resolveManifest({ mode: 'infra', repos: [{ name: 'core', git_url: 'https://x/core.git', pin: '3.10.0' }] }, ls);
  assert.equal(r.errors.length, 0);
  assert.deepEqual([r.repos[0].ref_type, r.repos[0].ref, r.repos[0].commit, r.repos[0].pin], ['tag', 'v3.10.0', '3333333', '3.10.0']);
  // no pin -> pin: null in the output
  const n = resolveManifest({ mode: 'infra', repos: [{ name: 'core', git_url: 'https://x/core.git' }] }, ls);
  assert.equal(n.repos[0].pin, null);
});

test('U16 a leading v on the pin is tolerated', () => {
  const r = resolveManifest({ mode: 'infra', repos: [{ name: 'core', git_url: 'https://x/core.git', pin: 'v3.9.1' }] }, ls);
  assert.deepEqual([r.repos[0].ref, r.repos[0].pin], ['v3.9.1', '3.9.1']);
});

test('U17 pin to a missing tag -> per-repo error naming the tag and the hold; other repos resolve', () => {
  const r = resolveManifest({ mode: 'infra', repos: [{ name: 'core', git_url: 'https://x/core.git', pin: '9.9.9' }, { name: 's3', git_url: 'https://x/s3.git' }] }, ls);
  assert.equal(r.errors.length, 1);
  assert.equal(r.errors[0].name, 'core');
  assert.match(r.errors[0].error, /v9\.9\.9/);
  assert.match(r.errors[0].error, /held/);
  assert.deepEqual(r.repos.map((x) => x.name), ['s3']);
});

test('U18 channel branch wins over a pin', () => {
  const r = resolveManifest({ mode: 'infra', channel: 'dev-1', repos: [{ name: 'core', git_url: 'https://x/core.git', pin: '3.10.0' }] }, ls);
  assert.deepEqual([r.repos[0].ref_type, r.repos[0].ref, r.repos[0].pin], ['channel', 'channel/dev-1', '3.10.0']);
});

test('U19 channel set but no channel branch -> the pinned tag, not the highest', () => {
  const r = resolveManifest({ mode: 'infra', channel: 'dev-2', repos: [{ name: 'core', git_url: 'https://x/core.git', pin: '3.10.0' }] }, ls);
  assert.deepEqual([r.repos[0].ref_type, r.repos[0].ref], ['tag', 'v3.10.0']);
});

test('U20 pin in collections or catalog mode -> per-repo error', () => {
  for (const mode of ['collections', 'catalog']) {
    const r = resolveManifest({ mode, repos: [{ name: 'core', git_url: 'https://x/core.git', pin: '3.10.0' }] }, ls);
    assert.equal(r.repos.length, 0);
    assert.match(r.errors[0].error, /only valid in infra mode/);
  }
});

test('U21 a pin that is not a release version -> per-repo error', () => {
  const r = resolveManifest({ mode: 'infra', repos: [{ name: 'core', git_url: 'https://x/core.git', pin: 'latest' }] }, ls);
  assert.equal(r.repos.length, 0);
  assert.match(r.errors[0].error, /invalid pin "latest"/);
});

test('U22 CLONE_FEATURES exported with pin; the source line carries the marker', () => {
  assert.ok(Array.isArray(CLONE_FEATURES));
  for (const f of ['catalog', 'pin', 'nonode-channel', 'record-mode']) assert.ok(CLONE_FEATURES.includes(f), f);
  const src = fs.readFileSync(path.join(__dirname, 'resolve-refs.js'), 'utf8');
  assert.match(src, /^const CLONE_FEATURES = \[.*'pin'.*\]; \/\/ CLONE_FEATURES$/m);
  for (const d of ['clone-repos.sh', 'clone-repos.ps1']) {
    assert.match(fs.readFileSync(path.join(__dirname, d), 'utf8'), /^# CLONE_FEATURES: .*\bpin\b/m, d);
  }
});

test('U23 catalog mode, zero tags, channel set but no branch -> default-branch head, no error', () => {
  const r = resolveManifest({ mode: 'catalog', channel: 'dev-2', repos: [{ name: 'cat', git_url: 'https://x/s3.git' }] }, ls);
  assert.equal(r.errors.length, 0);
  assert.deepEqual([r.repos[0].ref_type, r.repos[0].ref, r.repos[0].mode], ['branch_head', 'main', 'catalog']);
});

test('U9b the channel error text is ASCII (-- instead of an em dash), the same on every driver', () => {
  assert.throws(() => resolveManifest({ mode: 'infra', channel: 'Dev 2', repos: [] }, ls), (e) => e.message === 'invalid channel name "Dev 2" -- use lowercase letters, digits and hyphens (max 40), e.g. dev-1');
});

test('U9 invalid channel names are rejected', () => {
  for (const bad of ['Dev-1', 'dev 1', 'channel/dev-1', '-dev', 'x'.repeat(41), 'dev_1']) {
    assert.throws(() => resolveManifest({ mode: 'infra', channel: bad, repos: [] }, ls), /invalid channel name/);
  }
});

test('U10 per-repo failures are reported, other repos still resolve', () => {
  const r = resolveManifest({ mode: 'infra', repos: [{ name: 'core', git_url: 'https://x/core.git' }, { name: 'gone', git_url: 'https://x/gone.git' }, { name: 'nourl' }] }, ls);
  assert.equal(r.repos.length, 1);
  assert.equal(r.errors.length, 2);
});

test('U11 CLI: output schema, exit 2 on a bad channel, fixture mode', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rr-'));
  const fxp = path.join(dir, 'fx.json'); fs.writeFileSync(fxp, JSON.stringify(fx));
  const good = path.join(dir, 'm.json'); fs.writeFileSync(good, JSON.stringify({ mode: 'infra', channel: 'dev-1', repos: [{ name: 'core', git_url: 'https://x/core.git' }] }));
  const out = spawnSync(process.execPath, [path.join(__dirname, 'resolve-refs.js'), good, '--ls-remote-fixture', fxp], { encoding: 'utf8' });
  assert.equal(out.status, 0);
  const j = JSON.parse(out.stdout);
  assert.deepEqual(Object.keys(j).sort(), ['channel', 'errors', 'mode', 'ok', 'repos']);
  const bad = path.join(dir, 'b.json'); fs.writeFileSync(bad, JSON.stringify({ mode: 'infra', channel: 'Bad Name', repos: [] }));
  assert.equal(spawnSync(process.execPath, [path.join(__dirname, 'resolve-refs.js'), bad, '--ls-remote-fixture', fxp]).status, 2);
  const src = fs.readFileSync(path.join(__dirname, 'resolve-refs.js'), 'utf8');
  assert.equal(src.includes('\r'), false);
  assert.match(src.trimEnd(), /\/\/ AIFS:FILE-END$/);
});

// AIFS:FILE-END

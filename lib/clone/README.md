# lib/clone -- committed repo-clone tooling (level-3)

These scripts replace the old pattern where the agent transcribed `templates/clone-script-generator.md`
into a bespoke per-run `.ps1`/`.sh` (fragile -- see bug `clonescripttagassumption`, where the agent
dropped the branch-HEAD logic; and token-heavy -- a full script emitted every run). All clone/tag
logic now lives here, written once and version-controlled. The calling task (`create-org`,
`install-collection`/`download-collection`, `apply-updates`) emits ONLY a small **data manifest** and
invokes the committed script.

## Which ref each repo gets (core 3.32.0)

`resolve-refs.js` is the **only** place that decides. Both drivers call it, then just execute its decision:

| Case | Ref |
|---|---|
| manifest `channel` set and the repo has branch `channel/<channel>` | that branch head (`ref_type: channel`) |
| infra mode, entry has `pin` (a hold, core 4.3.0, CI-037), no channel branch | tag `v<pin>`; tag missing = per-repo FAILED ("held at"), never another release (`ref_type: tag`) |
| infra mode, the repo has `v*` tags | highest release tag by numeric semver; a pre-release sorts below its release (`ref_type: tag`) |
| infra mode, zero tags | default-branch head, plus the phantom check against `version` (`ref_type: branch_head`) |
| collections mode, no channel branch, entry has `version` | tag `v<version>`; tag missing on a repo that has release tags = per-repo FAILED, no default-branch fallback; zero-tag repo = default-branch head + phantom check (`ref_type: tag`; bug `20260926-8d20ea22-133903-0ddf`) |
| collections mode, no channel branch, no `version` | default-branch head (`ref_type: branch_head`) |
| catalog mode, no channel branch | highest release tag if the repo has one (`ref_type: tag`), else default-branch head (`ref_type: branch_head`). **No phantom check:** a catalog carries no version (CI-030, bug `20261018-8d20ea22-163327-7f2e`) |

Rows are tried top to bottom: a channel branch wins over a `pin`, as it wins over a collection's `version`. `pin` in collections or catalog mode is a per-repo error ("pin is only valid in infra mode"), never ignored.

Every run merges its decisions into `<install_root>/.agent-index/clone-resolution.json` (`clone-resolution/1`: `channel`, `resolved_at`, `repos{name: {ref_type, ref, commit, version, channel, mode, pin}}`). `mode` is the manifest mode of the run that resolved the repo and `pin` the hold it applied (null when none); both are new in core 4.3.0 and readers ignore fields they don't know, so older records without them are read as before. Publishing, update detection and displays read this record. Channel names must match `^[a-z0-9][a-z0-9-]{0,39}$`. The branch is `channel/<name>`.

**Features marker.** `resolve-refs.js` declares `const CLONE_FEATURES = [...]; // CLONE_FEATURES` and both drivers carry `# CLONE_FEATURES: catalog pin nonode-channel record-mode`. edit-org reads the local clone's files for `pin` before offering a hold: an older driver reads only `name`, `git_url` and `version` and would ignore `pin` silently.

**Without Node.** Both drivers have a built-in resolver (python3 in `clone-repos.sh`, PowerShell in `clone-repos.ps1`) with the same precedence as `resolve-refs.js`: channels and holds work without Node, and an invalid channel name fails with the same message. Known difference: the built-in resolvers don't consider pre-release tags (`v1.2.0-rc1`); `resolve-refs.js` ranks them. agent-index releases are never pre-release tags. The drivers print `note: Node.js not found on this host -- using the built-in resolver (...)` when they use it.

**Test switch.** `AGENT_INDEX_CLONE_NO_NODE=1` makes a driver take the built-in resolver even when Node is present. For tests only.

Tests: `node --test lib/clone/resolve-refs.test.js lib/clone/clone-drivers.test.js`. The driver tests build bare git repos in a temp folder and run `clone-repos.sh` with Node, with `AGENT_INDEX_CLONE_NO_NODE=1`, and `clone-repos.ps1` under `pwsh` when it is on PATH (skipped with a note otherwise).

## Files
- `resolve-refs.js` (+ `resolve-refs.test.js`) -- the ref decision (channel / tag / default-branch head); no git writes.
- `clone-drivers.test.js` -- real-git tests of both drivers (with and without Node).
- `clone-repos.ps1` / `clone-repos.sh` -- the driver. Reads a manifest, clones/pins each repo with the
  three-way tag / branch-HEAD / phantom discrimination, `clonescriptdirty` resilience (clear index.lock,
  reset --hard, continue-past-failure + per-repo summary). A target folder that exists without `.git` is
  cloned into when empty and refused (`exists but is not a git repo: <path>`) otherwise; failures carry
  git's own error text (bug `20261010-8d20ea22-145943-72ef`). Core 4.0.0 removed the permission-helper
  binary install that infra mode used to run (the helper is retired; `lib/uninstall/` removes old copies).

## Manifest contract (the ONLY thing the agent produces -- pure data, no logic)
```json
{
  "mode": "infra" | "collections" | "catalog",
  "host_os": "windows" | "darwin" | "linux",
  "host_arch": "amd64" | "arm64",
  "install_root": "<abs path to agent-index/ folder>",
  "backend": "gdrive" | "onedrive",
  "channel": null | "dev-1",
  "repos": [ { "name": "agent-index-core", "git_url": "https://.../x.git", "version": "3.28.0", "pin": "4.2.0" } ]
}
```
`version` is optional, and catalog entries carry none. Infra mode uses it only to disambiguate a zero-tag branch-HEAD repo from a phantom. Collections mode pins the repo to tag `v<version>` (a channel branch still wins on a channel org); omit it to take the default-branch head.

`pin` (core 4.3.0) is optional and valid in infra mode only: a release version (`^v?\d+(\.\d+)*(-[0-9A-Za-z.-]+)?$`, a leading `v` tolerated). It holds the repo at tag `v<pin>` instead of the highest tag. Only edit-org → Refresh clones sets it, after asking the admin; `templates/clone-script-generator.md` says how other refreshes carry a hold forward.

When a refresh needs several modes, the caller writes one manifest per mode (`.agent-index/clone-manifest-infra.json`, `-catalog.json`, `-collections.json`) and runs them in that order: infra first, because it may refresh core's own `lib/clone/`. A single-mode run may keep `clone-manifest.json`.

## Invocation (surfaced to the admin by the calling task)
Windows: `powershell -ExecutionPolicy Bypass -File "<install_root>\agent-index-core\lib\clone\clone-repos.ps1" -Manifest "<install_root>\.agent-index\clone-manifest.json"`
darwin/linux: `bash "<install_root>/agent-index-core/lib/clone/clone-repos.sh" "<install_root>/.agent-index/clone-manifest.json"`

Exit codes: 0 all ok; 1 one or more repos failed (summary printed); 2 fatal (bad manifest).

<!-- AIFS:FILE-END -->

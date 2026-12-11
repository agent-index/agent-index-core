# Subroutine: clone-manifest-emitter (was: clone-script-generator)

**Type:** shared subroutine (Release C; reworked to level-3 committed tooling in C.1.5.0). Invoked by `create-org` (initial), `install-collection`/`download-collection` (add a collection), and `apply-updates`/upgrade (move the org to a newer release).

## C.1.5.0 change -- commit the logic, emit only data (retires `clonescripttagassumption`, `ps1nonascii`)
Previously this subroutine had the agent **transcribe** a full clone `.ps1`/`.sh` every run. That was fragile (the agent dropped the branch-HEAD discrimination in Part-3 validation even though the template was correct -- `clonescripttagassumption`) and token-heavy (a whole script emitted per run). The clone/tag logic now lives in **committed, version-controlled scripts** at `agent-index-core/lib/clone/`:
- `clone-repos.ps1` / `clone-repos.sh` -- driver (three-way tag/branch-HEAD/phantom discrimination; `clonescriptdirty` resilience; `singletag`/`tls12`/ASCII hardening baked in).

> **HARD PROHIBITION (C.1.5.1, `clonescripttagassumption`): NEVER author a bespoke clone script.** Do NOT write, generate, or hand-craft a `clone-<name>.ps1`/`.sh` (or anything 'modeled on the existing clone scripts'). The ONLY sanctioned path is: (1) write the data manifest, (2) surface the invocation of the COMMITTED `agent-index-core/lib/clone/clone-repos.{ps1,sh}`. If you find yourself about to emit git/clone/checkout logic into a script, STOP -- that logic already lives in the committed script; you only supply the manifest. Leftover `clone-*.ps1` files in the workspace are NOT templates to copy; ignore them (and delete them). Validation caught the agent regenerating a bespoke script even with the committed one deployed -- this prohibition closes that.

**The agent now produces ONLY a data manifest and surfaces the committed-script invocation. The agent still makes ZERO GitHub calls** -- all `git ls-remote`/clone/fetch happen inside the committed scripts on the host (C.1 invariant, unchanged).

## What the subroutine does now
1. Detect `host_os`, `install_root`, and (infra) `backend`. (`host_arch` is optional and unused since core 4.0.0; the scripts still parse it, so older manifests stay valid.) Assemble the `repos[]` set for the mode:
   - **infra:** `agent-index-core`, `agent-index-filesystem-<backend>`, `agent-index-marketplace`, `agent-index-resource-listings`. An entry may carry **`pin`** (core 4.3.0, CI-037; infra mode only): a release version such as `4.2.0`. The repo is then cloned at tag `v<pin>` instead of the highest tag (a channel branch still wins), and a missing tag FAILS that repo. `pin` is a separate field from `version`, which keeps its one meaning in infra mode (the phantom check of a zero-tag repo). See "Holds" below for who sets it.
   - **catalog** (CI-030, bug `20261018-8d20ea22-163327-7f2e`): subscribed `clone` catalogs that aren't already in the infra set (`agent-index-resource-listings` stays infra), each `{ name, git_url }`, with no `version` and no `pin`. A catalog carries no collection version, so this mode takes the channel branch, else the highest release tag, else the default-branch head, and the driver never applies the phantom check to it. **Catalog repos are always emitted in a catalog manifest, never in the infra one, by every caller:** create-org (none at creation: only the listings, which stay infra), `edit-org` Steps 5.6 (Refresh clones), 5.7 (channel) and 5.9 (subscribe), upgrade-collection `--check-upstream`, and check-updates' channel refresh. An infra manifest that carries a tagless catalog would hit the phantom refusal (bug 7f2e again).
   - **collections:** the selected collection repo(s), each `{ name, git_url }` (+ `version`: the release to install, e.g. `marketplace-directory.json` `current_version` or the upgrade target — **always the catalog `current_version` or an explicit upgrade target, never the org's installed version**, or a refresh would pin to the installed tag and every check would say "up to date"). With `version` the repo is cloned at tag `v<version>` and a missing tag FAILS that repo (no default-branch fallback; a zero-tag repo gets default-branch head plus the phantom check; bug `20260926-8d20ea22-133903-0ddf`); without it, default-branch head. A channel branch still wins on a channel org.
   - **`channel` (core 3.32.0, REQUIRED field, may be null):** the org's distribution channel. Read org-config `distribution_channel`; before org-config exists (create-org Phase 1), read the admin's `agent-index.json` `distribution_channel`. **Always pass it.** A manifest without it makes a channel org silently fall back to released code, the revert the channels design exists to prevent. `null` = released code.
2. Write the **manifest** to `<install_root>/.agent-index/clone-manifest.json` (torn-write discipline: read it back and confirm before surfacing). **When a refresh needs several modes, write one file per mode** (core 4.3.0): `.agent-index/clone-manifest-infra.json`, `clone-manifest-catalog.json`, `clone-manifest-collections.json`, run in that order (infra first, because it may refresh core's own `lib/clone/`). A single-mode run may keep `clone-manifest.json`. Shape:
   ```json
   { "mode": "infra|collections|catalog", "channel": null, "host_os": "...",
     "install_root": "<abs>", "backend": "gdrive|onedrive",
     "repos": [ { "name": "...", "git_url": "https://.../x.git", "version": "3.28.0" },
                { "name": "agent-index-core", "git_url": "https://.../agent-index-core.git", "pin": "4.2.0" } ] }
   ```
   `backend` is required in infra mode only. `pin` is valid in infra mode only (in another mode the driver fails that repo: "pin is only valid in infra mode").
3. **Surface the committed-script invocation** for the admin to run natively (execution-policy bypass on Windows), once per manifest file, in the order above:
   - windows: `powershell -ExecutionPolicy Bypass -File "<install_root>\agent-index-core\lib\clone\clone-repos.ps1" -Manifest "<install_root>\.agent-index\clone-manifest.json"`
   - darwin/linux: `bash "<install_root>/agent-index-core/lib/clone/clone-repos.sh" "<install_root>/.agent-index/clone-manifest.json"`
   The driver prints a per-repo status line and a summary; exit 0 = all ok, 1 = one or more repos failed, 2 = fatal. A held repo prints `OK    agent-index-core -- v4.2.0@1a2b3c4 (release tag, held at 4.2.0)`.

## Holds (core 4.3.0, CI-037)

An infra refresh takes the highest release tag, so refreshing to get a new adapter would also pull a newly tagged core or marketplace into the admin's clone, and the next publish would ship it. A `pin` keeps them where the org is.

- **Who may set or clear `pin`:** only `edit-org` Step 5.6 (Refresh clones, also reached from Step 5's adapter deploy), after asking the admin. No other caller adds a pin of its own.
- **Carried forward by the other refresh callers, while it still matches the org.** When building an infra manifest for check-updates' channel refresh or upgrade-collection `--check-upstream` (create-org never has a hold), copy a repo's `pin` from its entry in the last `.agent-index/clone-resolution.json` **only while that pin equals the repo's current org-config `installed_collections[]` `version`**, and say: "Core is held at {pin}{ (marketplace at {pin})}; this refresh keeps the hold. To take the latest, use edit-org → Refresh clones." A recorded pin that no longer equals the org's `version` (the org moved on by another path: a channel, or `publish-updates --check-upstream`, which pulls ZIPs and never writes the record) is **dropped, never applied**: "Core's earlier hold at {pin} no longer matches your org ({version}), so it's dropped."
- **`edit-org` Step 5.7 (channel) drops every pin:** a channel switch moves everything by design.
- **A hold ends with the publish that ships the held version.** Publish 6a then writes that `version`, so the pin equals it only until the next release is taken in Step 5.6.
- **After a run with pins, check the record.** Read `clone-resolution.json`: each held repo's `ref` must be `v<pin>`, or its `ref_type` must be `channel` (a channel branch wins over a pin by design and counts as honouring the hold). Otherwise an older driver ignored `pin`: say "{name} moved to {ref} although it was meant to be held at {pin}. Nothing has been published. Re-clone core at your org's release first, then refresh again." and stop before anything is published.
- **Then rewrite the on-disk infra manifest without `pin`.** The hold lives only in `clone-resolution.json` (each repo's `pin`), where the guarded carry-forward above reads it, so re-running an old manifest file later (check-updates' "run the clone script and re-run" hint) can never apply a stale pin. Same torn-write discipline as step 2.

The mode split (infra, collections, and catalog since CI-030) is expressed by the manifest `mode`. The two-script split at create-org still exists because collection selection is interactive and the catalog only appears after the infra clone lands.

## Invariants preserved (now enforced in `lib/clone/`, not re-derived per run)
- **Ref decision lives in `lib/clone/resolve-refs.js` (core 3.32.0), shared by both drivers.** A repo with branch `channel/<channel>` comes from that branch head. Otherwise infra repos with a `pin` are tag-pinned to `v<pin>` (fail loud if missing), other infra repos to the highest `v*` (numeric semver; this fixes the bash first-field sort bug); collections are pinned to tag `v<version>` when the manifest entry carries `version` (fail loud if missing), else default-branch HEAD-pinned (`colltags`). Without Node, the drivers' built-in resolvers apply the same precedence, channels and holds included (core 4.3.0); they ignore pre-release tags.
- Every run writes `<install_root>/.agent-index/clone-resolution.json` (`clone-resolution/1`: channel; per repo ref_type, ref, commit, version, and since core 4.3.0 `mode` and `pin`). Publishing, update detection and displays read it; a record without `mode` / `pin` is read as before.
- **Features marker (core 4.3.0):** `resolve-refs.js` and both drivers carry `CLONE_FEATURES` (`catalog pin nonode-channel record-mode`). Before offering a hold, `edit-org` Step 5.6 checks the local clone's tooling lists `pin`: an older driver reads only `name`, `git_url` and `version` and would ignore `pin` silently.
- Three-way discrimination: tag exists -> checkout; zero tags AND cloned `collection.json`/`adapter.json` version == cataloged -> branch-HEAD SUCCESS; has tags but not this one (or zero tags + version mismatch) -> fail loud, no `main` fallback (`tagnofallback`). Catalog mode skips the version check: zero tags -> default-branch head SUCCESS, recorded as `branch_head` (CI-030).
- `clonescriptdirty`: clear `index.lock`, `reset --hard`, continue-past-failure with a per-repo summary. A target folder without `.git` is cloned into when empty, else that repo FAILS with `exists but is not a git repo: <path>`; FAILED lines carry git's own error text (bug `20261010-8d20ea22-145943-72ef`).
- TLS 1.2 for every HTTPS call (`tls12`).
- Scripts are committed ASCII, apostrophe-free (`ps1nonascii`, `clonescriptps1`) -- verified once at authoring, not re-risked each run.

## After the admin runs it (caller responsibility -- unchanged)
- Confirm clones are present at the refs `clone-resolution.json` records (refuse to proceed on a missing clone or a FAILED line). On a channel org, expect `channel/<name>@…` lines for repos that have the branch and `(release tag)` for the rest (`(release tag, held at {pin})` for a held repo; check holds as "Holds" above says).
- Infra mode: read the now-local `marketplace-directory.json` to drive collection selection.
- Diff the local clone against the backend and republish only what changed; compute the adapter bundle checksum on git-blob LF bytes (`git show HEAD:dist/aifs-exec.bundle.js`), not the working tree. (HEAD is the resolved ref: a tag or a channel head.)

## Notes
- If `lib/clone/` scripts are ever changed, that is a normal versioned code change (bump core, changelog, preflight) -- NOT an agent edit at run time. This is the whole point of level-3: the logic is reviewed and tested once.

<!-- AIFS:FILE-END -->

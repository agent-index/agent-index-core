---
name: publish-updates
type: task
version: 3.23.0
collection: agent-index-core
description: Generates update instructions from the current org state and publishes them to the remote filesystem so members can apply updates via '@ai:update'.
stateful: false
produces_artifacts: false
produces_shared_artifacts: true
dependencies:
  skills: []
  tasks: []
external_dependencies:
  - name: Remote filesystem exec bundle
    description: Reads org state and writes update log entries to the remote filesystem via the on-demand executor (aifs-exec.bundle.js).
reads_from: null
writes_to: "/shared/updates/"
---

<!-- check22-owned-ids: previous_folder_id -->

## About This Task

After an admin installs collections, upgrades infrastructure, updates CLAUDE.md, refreshes the adapter bundle, or makes any other org-level change, this task captures what changed and publishes structured update instructions to the remote filesystem. Members then consume these instructions by saying `@ai:update`.

This task bridges the gap between admin-side changes and member-side awareness. Without it, members have no way to know what changed or what actions to take — they only see version-mismatch notices with no prescribed resolution path.

The task is designed to be run explicitly by an admin after completing a batch of org changes. It is not triggered automatically. The admin decides when their changes are ready for members to consume.

### Inputs

None required. The task infers what changed by comparing the current org state against the last published snapshot.

Optionally, the admin can provide:
- A summary annotation — a human-readable note about what these updates are for (e.g., "Q2 collection rollout" or "Security patch for adapter bundle")
- `--dry-run` — show what would be published without writing anything

### Outputs

- `/shared/updates/update-log.json` — appended with a new entry (created if it doesn't exist)
- `/shared/updates/published-state.json` — overwritten with the current org state snapshot

---

## Workflow

> **Source-of-truth rule for "update our org" / publishing a new release (M1, `adminupstreamstale`, core 3.22.4 / C.1.3.4 — HIGH).** This org is **self-distributing**: the admin holds the infrastructure source as local **git clones** (created/refreshed by the `infra-clone` / `collections-clone` scripts, which `git fetch` and check out the highest release **tags**), and `publish-updates` broadcasts what those clones hold to `/shared/dist/` + `/shared/updates/`. Two hard rules follow:
> 1. **The canonical "what is the latest release?" source is the admin's local clones (git), never a web search.** When the admin says "update our org," "publish the new release," or "is there a newer version," the answer comes from `git` in the clones (refresh via the clone scripts, then `git describe --tags` / compare `collection.json` `version` in the clone working tree). **NEVER use `WebSearch` to discover versions, releases, or directory state** — `WebSearch` returns a cached, weeks-stale snapshot of the *public* directory and was the exact cause of `adminupstreamstale` (an admin "update our org" concluded "nothing to update" against a June-9 cache while the org was many releases ahead). Do not web-search the resource-listings/public directory for this purpose at all.
> 2. **The public broadcast directory (`infrastructure_directory_url`, etc.) is the MEMBER-facing authority and is by design BEHIND a self-distributing org's internal versions.** It is meaningful only as the upstream-consume input for orgs that pull releases from the public directory — which a self-distributing org does not. For this org, treat the local clones as upstream. The SHA-pinned GitHub fetch in Step 0a below applies ONLY when an org genuinely consumes infrastructure from the public GitHub directory; for a clone-publishing org, "refresh upstream" means re-running the clone scripts (git), and Step 0 then syncs the refreshed clones to remote.
>
> If you find yourself about to `WebSearch` or raw-fetch a directory to answer an admin version/release question, stop — read the clone's `collection.json`/tags instead. Repairs of a corrupt remote file likewise re-source from the local clone (`git show HEAD:<path>`), never from a web fetch.

### Step 0a: Pull Upstream Updates (added in core 3.5.0; only when `--check-upstream` flag is passed)

If the admin invoked `@ai:publish-updates` **without** the `--check-upstream` flag, skip this step entirely and proceed to Step 0g (then Step 0).

**Refused on channel orgs (core 3.32.0).** If org-config `distribution_channel` is set, do not run this step. It overwrites working trees from GitHub default-branch ZIPs, which would silently revert the org to `main`. Say: *"This org runs distribution channel {name}. Refresh its clones with the committed clone script instead (the clone-manifest emitter passes the channel), then publish."* Then continue from Step 0 without pulling.

When `--check-upstream` is present, fetch the latest infrastructure source from GitHub before scanning local. This closes the manual `git pull` step from the admin's mental model — they say one verb and the task pulls upstream + syncs to remote + publishes.

1. Read `agent-index.json` → `infrastructure_directory_url`. Fetch the JSON (30s timeout) **using the Distribution fetch protocol (SHA-pinned) — `admin-distribution.md` § "Distribution fetch protocol (SHA-pinned) — admin-side / deprecated fallback"**: resolve the repo's branch head SHA via the commits **LIST** endpoint, `api.github.com/repos/{owner}/{repo}/commits?sha={branch}&per_page=1&nonce={epoch}` → `[0].sha` — never the single-commit `commits/{branch}` form, which the fetch layer serves stale (bug `20260617-8d20ea22-165359-6715`) — then GET `raw.githubusercontent.com/{owner}/{repo}/{SHA}/{path}`. **Required:** bare branch-form raw URLs are served from a stale fetch-layer cache and `?t=` cache-busters are **stripped on the raw redirect** (bug `20260601-8d20ea22-2`) — an unpinned fetch here reads pre-release versions, concludes "all infrastructure already at upstream," and silently fails to pull a release you just made. If SHA resolution fails, follow the protocol's fallback ladder (jsdelivr → bare URL); a fallback-sourced result is advisory and is **never sufficient** to conclude "already at upstream." Parse.
2. For each entry in `infrastructure[]` (currently: `agent-index-core`, `agent-index-marketplace`):
   - Read the local `<project_dir>/<entry-name>/collection.json` → `version` field. If the directory or file is missing locally, treat the local version as "absent."
   - Compare against the directory's `current_version`.
   - If `local_version == directory.current_version`: this entry is already at upstream; no fetch needed.
   - If `local_version` is absent OR `local_version < directory.current_version`: this entry is an upstream-fetch candidate.
3. Surface the candidates list (or surface "All infrastructure already at upstream — nothing to fetch." and proceed to Step 0):

   ```
   Upstream updates available:

     agent-index-core           3.4.0 → 3.5.0    https://github.com/.../main.zip
     agent-index-marketplace    2.2.0 → 2.3.0    https://github.com/.../main.zip

   Pull?  [a]ll  [s]elect each  [n]one
   ```

4. **Response handling:**
   - `[a]ll` (or `--all` flag passed at invocation, which auto-answers `a`): pull every candidate without further prompts. Per-entry: GET the archive **at the SHA resolved in step 1** — rewrite the `zip_url` to its SHA-pinned form, `https://codeload.github.com/{owner}/{repo}/zip/{SHA}`, so the archive pull cannot be served stale (`admin-distribution.md` § "Distribution fetch protocol (SHA-pinned) — admin-side / deprecated fallback") — save to `<project_dir>/.agent-index/staging/upstream-fetch-<timestamp>/`, extract, then **overwrite the local `<project_dir>/<entry-name>/` directory contents** with the extracted files. Preserve any `.git/` directory present locally. Apply LF normalization to all text-shaped files (`.sh`, `.js`, `.json`, `.md`, `.html`, `.yaml`, `.yml`, `.go`) before writing — same logic as Step 0 (closes bug `20260504-8d20ea22-7` in this code path too).
   - `[s]elect`: for each candidate, ask `Pull <name> <local_version> → <directory_version>? [Y/N]`. Y → pull as above. N → skip this entry.
   - `[n]one`: skip all upstream pulls. Halt with "No fetch performed. Re-run without --check-upstream to publish whatever is currently local, or run with --check-upstream again when ready to fetch upstream." (Don't proceed to Step 0 — admin clearly didn't want any of this.)

5. **Per-entry failure handling during fetch:**
   - **Allowlist-blocked signature** (added in core 3.7.4 to close section D of idea `allowlist-failure-mode-warnings-in-tasks`): HTTP 403 with empty body and no upstream-server headers, OR connection-refused, OR connection-timeout against `raw.githubusercontent.com`, `github.com`, or `codeload.github.com`. Surface the canonical Allowlist Failure Recognition message (see `agent-index-core/collection-authoring-guide.md` § "Allowlist failure recognition") naming the blocked host. Recommend `@ai:verify-network-allowlist` to test all required hosts at once. Halt (do not offer skip — the admin almost certainly wants all infrastructure pulled, and a half-pulled state is risky).
   - GitHub returns non-2xx (with body and upstream headers — i.e., a real GitHub error, not a proxy block): surface error + URL + status code, ask "skip this entry and continue with others? [Y/N]". On Y, skip; on N, halt.
   - Zip is corrupt or extract fails: same skip-or-halt prompt.
   - Local `.git/` accidentally clobbered (defensive check after extract): surface, halt — don't continue with a damaged source tree.

6. After Step 0a completes (or is skipped because `--check-upstream` wasn't passed), the local source tree reflects either the pre-existing state or the freshly-pulled upstream. Step 0 then proceeds with that as the basis.

Surface a one-line confirmation per entry pulled (`✓ pulled <name> <local> → <target>`).

---

### Step 0g: Core 3.x → 4.x gate (core 4.0.1 — findings 61, 64)

Runs before Step 0 on every invocation, **including `--no-sync` and `--dry-run`**, because Step 0 is what puts the new core files on the backend, where members read capability definitions from. Before 4.0.1 this gate lived only as admin reading in `upgrade/3-to-4.md` §1 and publish-updates never checked it, so a 3.x org could publish core 4.0.0 with helper-calling collections still installed (finding 64).

1. **Does this publish cross 3.x → 4.x?** Target = the local clone's `agent-index-core/collection.json` `version`. Current = org-config `agent_index_version` (read it as Step 1 does: `aifs_read({org-config})`, see "Addressing"), and `published-state.json` `infrastructure["agent-index-core"]` when that file exists; if either is below 4.0.0, the org is on 3.x. The gate applies only when the org is on 3.x and the target is ≥ 4.0.0. Otherwise skip this step silently.
2. **Work out the version each collection will be on after this publish (finding 61).** Start from org-config `installed_collections[]` (every entry whose `status` is `installed` or `downloaded`), then override with what this same publish carries:
   - `agent-index-marketplace` — the local clone's `agent-index-marketplace/collection.json` `version` (Step 0 uploads it and Step 6a records it as the `marketplace-update`); under `--no-sync`, use the `collection.json` version already on the backend instead.
   - every other collection — the `version` in its `collection.json` on the backend (`/{name}/collection.json`, by plain path on every backend), when that is higher than org-config's: `upgrade-collection` has already uploaded it, and this publish's `collection-update` (Step 3) and 6a writeback record it.
   Never gate on org-config alone: on an org upgrading from 3.x it still says marketplace 2.15.0 until Step 6a of this publish, although the same publish carries marketplace 2.22.1.
3. **Evaluate every row** of the minimum-version table in the local clone's `agent-index-core/upgrade/3-to-4.md` §1 against those effective versions, plus that section's live-helper-call search for collections not in the table (third-party or org-authored).
4. **If anything fails, halt before Step 0** (nothing uploaded, nothing written) with the full list of blockers, in the shape `upgrade/3-to-4.md` §1 shows: "Core 4.0.0 can't be published yet. These collections still use the removed permission helper: `projects` 4.3.1 (needs 4.4.0), … Upgrade them first with `@ai:upgrade-collection`, then publish again." There is no override.
5. If every row passes, say one line ("✓ 3.x → 4.x gate: every installed collection is ready for core {target}.") and continue to Step 0.

---

### Step 0: Sync Local Infrastructure to Remote (added in core 3.4.0)

Before computing the diff, walk the admin's local `agent-index-core/` and `agent-index-marketplace/` directories and reconcile against what's at remote. The admin's typical flow is `git pull` to update their local source, then `@ai:publish-updates` to broadcast the change. Pre-3.4.0 publish-updates did not push the new local files to remote — admins had to do that manually before running this task. As of 3.4.0 this step does it for them.

**Step 0 MUST compute and compare file-level SHA-256 hashes on every run — never conclude "already synced" from a version match (pubstep0versionmatch, C.1.4.0).** A source file can be hand-edited without any version bump; a version-equality check misses it entirely — this is the publish-side sibling of `d1rv` ("staleness keyed off version alone; content changed without a bump is invisible"), and a file edited without a bump would then silently never publish. Always do the content-based walk defined below (hash each in-scope source file, compare to the remote bytes, upload what differs). Do **not** substitute "versions match remote and I didn't edit source this session" for the walk. To keep the walk feasible in the tool window — the reason agents were tempted to shortcut it — use the batch stat/write op (`aifs_write_batch`, gdrive adapter 2.9.0+ / onedrive 2.x+; bug `bulkuploadserial`) so hundreds of files reconcile in one process instead of timing out. Optional exact fast-path: since the admin publishes from git clones, compare the git-blob SHAs the admin already has (`git cat-file`) instead of re-hashing every file live. Either way the comparison is content-based, never version-based.

**Version floor: never publish an older core or marketplace (core 4.3.0).** Before walking or uploading anything, compare the local clone's `agent-index-core/collection.json` `version` with org-config `agent_index_version` (read as Step 0g does), and the local clone's `agent-index-marketplace/collection.json` `version` with the `agent-index-marketplace` entry's `version` in org-config `installed_collections[]` (versions compared numerically, one component at a time). If a clone is **lower** than what the org runs, refuse to sync it and stop: "Your local {core|marketplace} clone is at {clone version}, below what your org runs ({org version}). I won't publish an older version. Refresh your clones (edit-org → Refresh clones) and publish again." Nothing is uploaded. Equal or higher → continue as below (on a channel org the channel head may carry the same version; equal is allowed). **Except on a channel change:** when org-config `distribution_channel` differs from `published-state.json` `distribution_channel` (absent, or no `published-state.json`, read as null), a lower clone is the intended move (edit-org Step 5.7; Step 3's channel rule): say "{core|marketplace} moves from {org version} to {clone version} with the channel change." and continue. This catches a clone left behind by a stale hold or an old clone manifest re-run after the org moved on (`templates/clone-script-generator.md` § "Holds (core 4.3.0, CI-037)").

**Pre-publish version-mismatch guard (M3, core 3.22.4 / C.1.3.4).** Before uploading anything, cross-check that the pieces about to be published are version-consistent, and surface any drift for the admin to resolve up front rather than discover mid-publish: (a) the local `agent-index-core/collection.json` `version` and the version the core CHANGELOG's top entry claims (the entry's date may be the `<RELEASE_DATE>` placeholder on a channel org — channel code is unreleased and the date is stamped at release; that's expected, not drift, so don't report it — `channeldateplaceholder`, finding 29); (b) the deployed adapter (`mcp-servers/filesystem/adapter.json` `version`) against the adapter version the core release notes pair with — if core's notes say "pairs with onedrive adapter X.Y.Z" and the deployed bundle is behind, flag it ("deploy the adapter via `@ai:edit-org` first, then publish, or the baseline records the older adapter"); (c) each installed collection's local `collection.json` `version` against its `api/*-manifest.json` `collection_version` (restamp drift). Report drift as a checklist with the resolving action; proceed only on the admin's confirmation. This makes the adapter/core mismatch the ms_install_10 publish caught *by hand* an explicit gate.

**Adapter requirement: a hard stop (core 4.2.0, CI-025).** Separately from the checklist above, read `requires_adapter` from the local `agent-index-core/collection.json` and from every collection this publish carries (its `collection.json`): `{"gdrive": "X.Y.Z", "onedrive": "X.Y.Z"}`. Compare the entry for this org's backend with the **deployed** adapter (`mcp-servers/filesystem/adapter.json` `version`). If the deployed adapter is older, **stop before uploading anything**: "Core {version} (or {collection} {version}) needs filesystem adapter {required} or later; this org has {deployed}. Deploy it first with '@ai:edit-org' → Update adapter bundle, then publish again." No override: content that addresses org files by plain path must never reach members ahead of the adapter that resolves it. When the requirement is met, Step 5 copies `requires_adapter` onto the `core-update`, `claude-md-update` and `collection-update` operations it writes for that content, so apply-updates (Phase 0a) can hold them back for a member whose own adapter is still older.

**Durable read-back verify on every uploaded file (M2, `collectionjson-tornwrite`, core 3.22.4 / C.1.3.4 — HIGH).** Every file this step uploads (and every file `create-org` Step 9 uploads) MUST be verified by **reading the committed bytes back from the backend and comparing byte count + canonical SHA-256 against the local source** — NOT by trusting `aifs_write`'s response-size check alone. The response size is write-time metadata; a OneDrive simple-PUT can report a full size while durably committing a truncated object, and the adapter's only re-read is gated to sentinel-bearing files, so a non-sentinel `collection.json`/manifest can ship truncated and undetected (this is exactly how ms_install_10's core `collection.json` shipped at 31030/32402 bytes). Use the **Canonical SHA-256 rule** (`templates/backend-distribution.md`: `aifs_stat` `size` → `head -c <size>` → `sha256sum`; never hash `aifs_read` stdout). On a mismatch right after the write, wait ~5 s and re-read once before treating it as a mismatch (OneDrive read-after-write lag — runtime-reference.md § "Adapter Operations Contract", durable read-back, finding 78); if it still differs, re-upload from source and re-verify (retry up to 2×); if still mismatched, halt naming the file. This is the `/shared/dist/` round-trip self-check extended to the source-sync uploads.

**Source-tree skip-list (applied symmetrically to upload AND delete decisions; revised in core 3.6.0).** The following paths are filtered out of the diff entirely — neither uploaded nor proposed for deletion in the normal diff (they appear only in item 4.5's separate, confirmed leftovers list — finding 76). Step 0 is a **source-tree** sync; non-source files are out of scope in both directions:

- `.git/`, `node_modules/`, `dist/` (build output)
- Dotfiles and dot-folders at **any depth, including the repo root** (`dotfileupload`, finding 23 — the old "path containing `/.`" pattern missed root-level files, so `.gitignore` and `.gitattributes` shipped): every path segment starting with `.` — `.gitignore`, `.gitattributes`, `.gitmodules`, `.github/`, `.DS_Store`, `.vscode/`, `.idea/`, `.editorconfig` — **except** the explicitly-shipped ones: `.claude/` (core's `CLAUDE.md.template` and hooks), `cowork-plugin/.claude-plugin/` and `cowork-plugin/.mcp.json`, and `.gitkeep`. create-org Step 9 uses the same list; marketplace `download-collection` / `upgrade-collection` use a collection-source list that also skips `node_modules/`, `Thumbs.db` and editor temp files.
- Editor and temp files: `*.swp`, `*.swo`, `*.bak`, `*.tmp`
- Compiled binaries: `*.exe`, `*.dll`, `*.so`, `*.dylib` — never uploaded
- OS metadata: `.DS_Store`, `Thumbs.db`
- Ephemeral scratch files: `test_*.{txt,md,json}`, `tmp_*` — these are common scratch/test artifacts; the friction is intentional. Authors who DO want to ship a file matching one of these patterns can rename it.

The principle: **Step 0 only manages files it would itself upload. If a file's path pattern means Step 0 wouldn't upload it, Step 0 won't delete it either.** Pre-3.6.0 the skip-list was applied only on the upload side, which produced spurious "delete this remote .exe?" prompts when leftover binaries lingered at remote. Post-3.6.0 the filter is symmetric — those files are filtered out of both walks. Since core 4.0.1 they are not silently ignored either: item 5 below lists skip-listed files already on the remote as leftovers and offers them for deletion as a separate list the admin confirms (finding 76).

For each of the two infrastructure roots (`agent-index-core/`, `agent-index-marketplace/`):

1. **Walk the local directory recursively.** For each file, compute the relative path from the directory root and the SHA-256 of the local file's content. Apply the skip-list above; filtered files are excluded entirely (they will not appear as `local_only`, `differs`, or `synced`).
2. **Get the remote side in ONE process, not per-file (`bulkuploadserial`).** Pass all the walked relative paths to **`aifs_stat_batch`** (gdrive 2.9.0+ / onedrive 2.6.0+); for each it returns existence, `size`, and the backend `md5Checksum`. Use md5 (or `size`) as the change signal: a file is `differs` when its remote md5/size ≠ the local file's, `local_only` when the remote entry is absent. This performs the mandated content-based comparison in a single process instead of ~150 separate `aifs_read` spawns — the timeout that used to push agents to shortcut this walk. **Exact fast-path (preferred when publishing from git clones):** compare local git-blob SHAs (`git cat-file`) against the last-published state — cheaper still. **Fallback** (adapter predates the batch op): per-file `aifs_read` + SHA-256. Never substitute a version match for this content comparison (`pubstep0versionmatch`). **Newline hygiene (`batchopsnotadvertised` secondary):** compute the LOCAL side over the SAME canonical bytes that get uploaded — LF-normalized text (upload step 1 below) — and compare against the remote `md5Checksum`/`size`, NOT against `aifs_read` stdout (which appends a trailing newline). Otherwise files that are byte-identical after normalization show as spurious trailing-newline `differs`, cluttering the diff and risking a real un-versioned change hiding in the noise.
3. **Classify each local file:**
   - `local_only` — local exists, remote missing → upload
   - `differs` — local exists, remote exists, hashes differ → upload (overwrite)
   - `synced` — hashes match → no-op
4. **Detect remote files that no longer exist locally.** List the remote directory recursively via `aifs_list`. **Apply the skip-list above to the remote walk as well** — a remote file matching any skip-list pattern is filtered out (not flagged as `remote_only`, not proposed for deletion). For each remaining remote file with no local counterpart, mark `remote_only`. These are candidates for deletion (e.g., a file that was renamed or removed on a `git pull`).
5. **Collect remote leftovers the walks above don't manage (finding 76, bug `20260824-68dff8bf-021702-b49a`).** From the same remote listing, list separately as `leftover`:
   - remote files that match the skip-list (dotfiles such as `/agent-index-core/.gitignore` and `.gitattributes`, binaries such as `bin/agent-index-show-plan.exe`, temp files) and have no local counterpart that would ship;
   - every remote file or folder under a directory the local clone no longer has at all (e.g. `/agent-index-core/lib/permission-helper-go/` after core 4.0.0), whatever its name;
   - empty remote folders the local clone doesn't have, and folders left empty once the deletions above are applied.
   The shipped exceptions (`.claude/`, `cowork-plugin/.claude-plugin/`, `cowork-plugin/.mcp.json`, `.gitkeep`) are never leftovers. Leftovers are **reported on every run** (so publish never silently skips remote files), never auto-deleted, and never mixed into the `remote_only` delete list.

Aggregate counts for both roots:

```
Source-to-remote sync summary:

  /agent-index-core/        upload: 47   delete: 1   synced: 132
  /agent-index-marketplace/ upload:  3   delete: 0   synced:  41

Files to upload:
  /agent-index-core/internal/permission-changes.md    (new)
  /agent-index-core/CHANGELOG.md                      (modified)
  ...

Files to delete from remote:
  /agent-index-core/agent-index.json   (Phase 2 of template-disambiguation)

Proceed with sync? [Y/N]

Leftovers on the remote that Step 0 doesn't ship (not part of the sync above):
  /agent-index-core/.gitignore                                  (skip-listed)
  /agent-index-core/lib/permission-helper-go/.goreleaser.yaml   (folder gone from the clone)
  /agent-index-core/lib/permission-helper-go/cmd/               (empty folder)
  ...

Delete these leftovers too? [Y/N]
```

The leftover list is a **separate confirmed list** with its own question (finding 76): the admin can sync without deleting them. On `Y`, delete each leftover file with `aifs_delete`, then the folders deepest-first (a folder is deleted only once it is empty), with a `✓ delete {path}` line each; a failed delete is reported and the rest continue. On `N`, leave them and say so; the next publish lists them again. If there are none, omit the section. Under `--dry-run`, list them and delete nothing.

On `N`: abort, no changes written. Surface "Sync cancelled. Re-run @ai:publish-updates when ready."

On `Y`:

1. **Upload all `local_only` and `differs` files via `aifs_write_batch` in FIXED sub-batches of ~10 files per call** (one process per sub-batch, resume-safe — `pubstep0nobatch`). A single whole-diff batch still runs inside one ~45s tool window, so a release with many/large files (e.g. two ~160KB CHANGELOGs) overruns it and commits only partially (observed 26/34); fixed ~10-file sub-batches keep each call under the window, and a re-run skips files already synced. Falls back to per-file `aifs_write` issued in the same ~10-file sub-batches if the deployed adapter predates the batch op (`bulkuploadserial`) — never one unbounded sequential loop. Use the same LF-normalization as the `apply-updates` manifest-sync subroutine (step 4): read the local bytes, replace `\r\n` with `\n` and standalone `\r` with `\n` for all text file types (`.sh`, `.js`, `.json`, `.md`, `.html`, `.yaml`, `.yml`, `.go`, `.template.json`). Compiled binaries are never uploaded. If a non-text non-shipped file is encountered, surface a warning and skip it.
2. **Delete `remote_only` files** sequentially via `aifs_delete`. Each deletion is logged so the admin sees what was removed.
3. **Surface a one-line confirmation** per file processed (`✓ upload {path}`, `✓ delete {path}`).
4. **On any individual file failure:** surface the error, continue with the rest of the batch (best-effort). At the end, report `N succeeded, M failed`. The admin can re-run to retry only the failures.

After sync completes, the remote `/agent-index-core/` and `/agent-index-marketplace/` directories match the admin's local copy. Proceed to Step 1.

**Idempotent re-runs:** If everything is already synced, the summary shows `upload: 0   delete: 0   synced: N` (plus the leftover list and its own question, if any) and asks "Nothing to sync. Continue to publish-updates diff phase? [Y/N]". On Y, proceed to Step 1; on N, halt.

**Optional `--no-sync` flag:** for power users or recovery scenarios where the admin wants to skip this step entirely (e.g., if files were already pushed via a script). When passed, Step 0 is skipped and the task continues at Step 1 after Step 0g (the 3.x → 4.x gate still runs).

**Why limited to `agent-index-core/` and `agent-index-marketplace/`:** Marketplace collections (`projects`, `strategy`, etc.) are managed via `download-collection`/`install-collection`/`upgrade-collection` and have their own update flow. Adapter bundles ship via `edit-org` Step 2. Step 0 here only covers the two infrastructure collections that don't have any other shipping path.

---

### Step 0b: Detect Prerequisites Triggered by the Diff (added in core 3.5.0)

Step 0 produced a file-level diff (which files were uploaded, which were deleted, which were synced). Some of those changes have implications beyond just "files changed at remote": they may require the bootstrap zip to be regenerated, or specific CHANGELOG-entry types to be added. This step walks the diff and infers those implications so admins don't have to remember which file changes need which prereq tasks.

Walk the file paths from Step 0's `upload` + `delete` sets. For each path, apply the **prerequisite lookup table**:

| File path matches | Prereq triggered | CHANGELOG entry implication |
|---|---|---|
| `mcp-servers/filesystem/aifs-exec.bundle.js` | Bootstrap regen (rebuilt only if its content differs) | `adapter-bundle-update` (from→target version from `mcp-servers/filesystem/adapter.json`) |
| `mcp-servers/filesystem/aifs-exec.sh` | Bootstrap regen (rebuilt only if its content differs) | (folded into adapter-bundle-update if bundle.js also changed; otherwise standalone adapter-bundle-update) |
| `mcp-servers/filesystem/adapter.json` | (no prereq) | (folded into adapter-bundle-update if bundle.js also changed) |
| `CLAUDE.md` (root) | Bootstrap regen (rebuilt only if its content differs) (canonical CLAUDE.md ships in bootstrap) | `claude-md-update` |
| `agent-index-core/.claude/CLAUDE.md.template` | **`render_root_claude_md`** — re-render the root `/CLAUDE.md` from the new template (Step 0c), which then triggers the `CLAUDE.md (root)` row above (bootstrap regen + `claude-md-update`). Without this, a template change never reaches an *updated* org — bug `claudemdnorender` | `claude-md-update` (via the re-render) |
| `members-registry.json` (root) | Bootstrap regen (rebuilt only if its content differs) (members-registry ships as bootstrap seed) | `members-registry-update` (new entry type as of 3.5.0 — `update-log.json` consumers must tolerate unknown entry types) |
| `org-config.json` → `remote_filesystem.connection.all_members_group` change | Bootstrap regen (rebuilt only if its content differs) (controls bootstrap zip share recipients) | `org-config-update` with `changes: ["all_members_group"]` |
| `org-config.json` → `paths.bootstrap_zip_path` change | Bootstrap regen (rebuilt only if its content differs) (location changed) | `org-config-update` |
| `org-config.json` → other fields (`org_name`, `admins[]`, `org_roles[]`, etc.) | NO bootstrap regen | `org-config-update` with the changed fields listed |
| `agent-index.json` change | NO bootstrap regen (Step 0 already synced it; bootstrap reads from local at next regen anyway) | (folded into `core-update` if version field changed) |
| `agent-index-core/collection.json` version field changed | NO bootstrap regen | `core-update` |
| `agent-index-marketplace/collection.json` version field changed | NO bootstrap regen | `marketplace-update` |
| Any other file under `agent-index-core/` | (folded into `core-update`) | n/a |
| Any other file under `agent-index-marketplace/` | (folded into `marketplace-update`) | n/a |

**Also derive prerequisites from state, not only from this run's uploads (`step0bprereqlost`, core 4.0.0 live test finding 31).** Step 0 is idempotent: if an earlier run uploaded the template or bundle and then stopped (declined, halted, re-run on a newer publish-updates), the re-run's upload set is empty and the table above fires nothing, so the change never reaches members. After walking the upload set, check these regardless of it:
- **Template vs root CLAUDE.md.** Render the current local `agent-index-core/.claude/CLAUDE.md.template` in memory (the same substitution `render_root_claude_md` uses) and compare it with the remote root `/CLAUDE.md`, ignoring the preserve-marker regions. If they differ, add `render_root_claude_md`.
- **CLAUDE.md vs last publish.** If the LF-normalized SHA-256 of the local project `CLAUDE.md` (the same source and bytes as Step 1.3) differs from `published-state.json` `claude_md_hash`, add `bootstrap_regen` and a `claude-md-update`.
- **Adapter vs last publish.** If the local `mcp-servers/filesystem/adapter.json` `exec_bundle_checksum` differs from `published-state.json` `commits.adapter.checksum`, add `bootstrap_regen` and an `adapter-bundle-update`. If the snapshot has no `commits.adapter` (written before core 3.32.0), skip this check; Step 3's comparison handles it.
- **Bootstrap zip vs last publish (bug `20260803-8d20ea22-230939-a1f3`).** Compute the bootstrap content hash for the current inputs exactly as `templates/regenerate-bootstrap.md` Steps 1–5 do (assemble the layout and build the `.plugin` in a `mktemp -d` dir, then the Step 5 content hash — the sorted `path<TAB>sha256` lines of the input files, the `.plugin` archive's inner files included and the archive itself excluded, finding 91), with the local `agent-index.json` as it will be after Step 0c's `org_config_id` re-stamp (current `aifs_stat("/org-config.json")` id) **and the version stamp** (`version` = the core version this publish records, as Step 0c defines it, unless that is lower than the local `version`: regenerate-bootstrap Step 1.1 never lowers it) — compute in memory, don't write. A publish whose only change is the core version therefore rebuilds the zip, so the zip carries the new version. Upload nothing. If it differs from `published-state.json` `bootstrap_content_hash`, or that field is absent, add `bootstrap_regen` (the first publish after 4.0.1 regenerates once, because older hashes were computed differently) — even when Step 0 uploaded nothing. A zip built by an older core (e.g. no `org_config_id`, stale CLAUDE.md) is then repaired on the next publish instead of never.
(No `published-state.json` yet — an org's first publish — means the CLAUDE.md, template and bootstrap checks count as changed.)

Aggregate the results:

- A `Set<prerequisite>` — for 3.5.0 this is just `{bootstrap_regen}` or empty.
- A `Map<entry_type, entry_payload>` — the set of CHANGELOG entries to be added.

Surface the aggregated picture to the admin:

```
Detected from your diff:

  Prerequisites:
    ✓ Bootstrap zip: inputs changed; rebuilt only if its content differs (checked before upload)
      Triggered by: mcp-servers/filesystem/aifs-exec.bundle.js (sha A → sha B)
      Triggered by: CLAUDE.md (sha C → sha D)

  CHANGELOG entries to be written:
    - core-update           3.4.0 → 3.5.0
    - adapter-bundle-update 2.2.1 → 2.2.2
    - claude-md-update      (refresh)

Run prerequisites and proceed to publish? [Y/N]
```

The bootstrap line never says "required" (core 4.3.0, CI-035 F-10): Step 0c passes `<allow-skip>: true`, and regenerate-bootstrap compares the new content hash with `published-state.json` `bootstrap_content_hash` and keeps the existing zip when they are equal, so inputs that changed without changing the zip's content build no second zip.

If no prereqs were detected and at least one CHANGELOG entry was inferred: surface only the entries section and the same Y/N prompt.

If neither prereqs nor entries were detected (no file changes in core or marketplace, and the state checks above found nothing): **continue to Step 1 — don't halt here** (`step0bfirstpublishhalt`, 3.32.0 live test). Step 0 only sees the core and marketplace source trees. Collection upgrades, adapter changes, channel commits and an org's first publish (no `published-state.json` yet) are found by the diff in Steps 1–3, and Step 3 is where "Nothing has changed since the last publish" is decided (after the Standing Reconciles).

On `N`: halt without running prereqs or writing CHANGELOG. Step 0's sync already happened; remote files reflect local state. Subsequent `@ai:publish-updates` re-runs will see no diff (idempotent) and report no-op.

On `Y`: proceed to Step 0c.

---

### Step 0c: Run Prerequisites (added in core 3.5.0)

For each prerequisite in the aggregated set:

**`bootstrap_regen`:** Follow the shared subroutine at `agent-index-core/templates/regenerate-bootstrap.md`. Pass parameters:

- `<project_dir>`: the agent-index install directory.
- `<source-trigger>`: a concise summary of the changes that triggered the regen, e.g. `"adapter bundle 2.2.1 → 2.2.2"` or `"CLAUDE.md and adapter bundle changed"`.
- `<allow-skip>`: `true` (publish-updates is OK with a no-op regen if the content hash hasn't actually changed — this happens when files moved through Step 0 but ended up with the same byte-for-byte content as what's already in the deployed bootstrap).
- `<publish-version>` (core 4.3.0, finding 104): **the core version this publish records** — the local core clone's `agent-index-core/collection.json` `version` normally; under `--no-sync`, the backend's `/agent-index-core/collection.json` `version` (Step 0 uploaded nothing, and Step 1 reads core's version from the backend; the same rule Step 0g uses for the marketplace). The stamp happens inside the procedure (its Step 1.1), after the `org_config_id` re-stamp below: it sets the admin's local `agent-index.json` `version` to this value (never lower) and records `core_version_before_sync` in the admin's `member-index.json`, so the zip and the admin's install carry the version just published.

**Re-stamp `org_config_id` into the local `agent-index.json` BEFORE the subroutine assembles the zip (id-anchored bootstrap — bug `groupshareapivisibility`).** The bootstrap zip bakes in the local `agent-index.json`, and that copy must carry the current Drive id of `/org-config.json` at `remote_filesystem.connection.org_config_id` — the single seed the executor's org map starts from, so a new member's plain-path reads work with no web-UI visit (until core 4.4.0, member-bootstrap's older-adapter read of org-config also uses it). On EVERY publish that regenerates the zip: `aifs_stat("/org-config.json")` → take its Drive file id → write it into the local `agent-index.json` at `remote_filesystem.connection.org_config_id` (shell-first: compose the full JSON in memory, write with a single shell redirection to an executor-readable path, then read back and `JSON.parse` to confirm `org_config_id` is present — the Cowork-mount torn-write guard, bug `20260615-8d20ea22-localcfgtrunc`). This makes the id self-healing: even an org whose zip predates the manifest gets a correct `org_config_id` baked in on the admin's next publish. Do this before invoking `regenerate-bootstrap.md`.

The subroutine handles assembling zip contents, LF normalization, zip creation, upload to `/shared/bootstrap/member-bootstrap.zip`, all-members re-share, and updating `published-state.json`'s `bootstrap_content_hash` field.

If the subroutine reports the bootstrap content was unchanged (the `<allow-skip>` no-op path): surface "Bootstrap content unchanged; existing zip retained." and continue. Don't fail; it's possible for `mcp-servers/filesystem/aifs-exec.bundle.js` to be byte-identical to what's already in the zip even though Step 0 saw it as `differs` (e.g., a checksum-only change in `adapter.json` without a content change in the bundle — unusual but valid).

If the subroutine fails: surface the error and halt. Files from Step 0 stay at remote (idempotent retry-friendly), but no CHANGELOG entry is written. Admin can fix the cause and re-run.

**`render_root_claude_md` (claudemdnorender, C.1.4.0):** A core update that changes `agent-index-core/.claude/CLAUDE.md.template` does NOT by itself change the org's active root `/CLAUDE.md` — so CLAUDE.md-borne behavior (natural-language routing, Agent-Index-First, member-bootstrap routing, the OAuth start→complete flow) would silently reach only *fresh create-orgs*, never an org that *updates*. This prerequisite (fired when the template is in Step 0's `differs`/upload set) re-renders the root `/CLAUDE.md` from the new template **before** the CLAUDE.md-hash step, so the change flows through the normal `claude-md-update` + bootstrap path automatically instead of depending on the admin remembering to re-render.

1. **Back up** the current root `/CLAUDE.md` (local `/CLAUDE.md.bak-{YYYYMMDD-HHMMSS}`) so an org-specific customization can be recovered.
2. **Render** the new template: substitute the same org placeholders `create-org` uses (`{org_name}` and any others) from `org-config.json`. Preserve any org-specific hand-edits found between the template's designated preserve markers. If the current root `/CLAUDE.md` has diverged from a clean render of the *previous* template in ways that can't be safely reconciled (i.e. an out-of-band manual edit outside the preserve markers), surface the diff and ask the admin before overwriting — never silently clobber a customization.
3. **Write** the re-rendered file to BOTH the local project-dir `/CLAUDE.md` and the remote org root, and verify each with the **Canonical SHA-256 rule** (read committed bytes back, compare byte count + SHA).
4. Because the root `/CLAUDE.md` content now changes, the **`CLAUDE.md (root)`** prereq row applies: fold in `bootstrap_regen`, and the CLAUDE.md-hash step (Step 2) will see the new hash and generate the `claude-md-update` automatically. This makes template→render propagation automatic on the update path (the template→render sibling of the `d1rv`/`pubstep0versionmatch` content-vs-version class).

If the re-render fails or the admin declines the reconcile: surface it and halt; Step 0's file sync already happened and is idempotent, so a re-run after resolving is safe.

After all prerequisites complete, surface a one-line summary per prereq (`✓ Bootstrap regenerated and uploaded`, `✓ Root CLAUDE.md re-rendered from template`) and proceed to Step 1.

---

### Step 1: Verify Admin and Read Current Org State

Read `org-config.json` from the remote filesystem via `aifs_read({org-config})` (see "Addressing" under Directives).

Compute the current member's hash: SHA256(lowercase email from session context), first 16 hex characters. Check whether this hash matches any entry in `admins[].member_hash` in org-config.json.

If not an admin: surface "Only org admins can publish updates. The current admins are: {admin list}. Contact one of them if updates need to be published." Halt.

**Channel consistency check (core 3.32.0).** Read `.agent-index/clone-resolution.json`. If any infra repo's recorded `channel` (absent = null) differs from org-config `distribution_channel`, **refuse to publish**: *"Your local clones were last refreshed for {recorded} but the org is set to {configured}. Refresh the clones (the clone-manifest emitter passes the org's channel), then publish."* This stops a channel org publishing tag clones, and a released org publishing channel clones, by accident.

Read and assemble the current org state — this is the "truth" that members should converge to:

1. **Infrastructure versions:** Read `collection.json` for `agent-index-core` and `agent-index-marketplace` by plain path on every backend, as item 2 does: `aifs_read("/agent-index-core/collection.json")` and `aifs_read("/agent-index-marketplace/collection.json")`. Extract `version` from each.

2. **Installed collections:** Read `installed_collections` from `org-config.json`. For each entry whose `status` is neither `removed` nor `downloaded` (core 4.3.0: a removed entry is left out of the current state, as Step 0g and the dist manifest already do, so Step 3 emits its `collection-remove`; a `downloaded` entry isn't set up yet and members couldn't read it, so it is left out until install-collection sets it to `installed`, as 6e already does, finding 165), also read the collection's `collection.json` via `aifs_read("/{collection}/collection.json")`, by plain path on every backend, to get the current `version` and `api` array.

3. **CLAUDE.md hash:** Read `CLAUDE.md` from the local project directory. Compute SHA-256 of its content **after LF normalization** (`\r\n` and lone `\r` → `\n`) — the same bytes the bootstrap zip ships, so a member's check of the zip copy matches on a Windows admin's machine. This is used to detect changes without storing the full file.

4. **Adapter bundle version:** Read the local `mcp-servers/filesystem/adapter.json`. Extract `version` and `bundle_built_at`.

5. **Org config metadata:** Record `org_roles` array (role IDs and their `default_collections`) and `last_updated` timestamp from org-config.

Assemble this into a structured state object:

```json
{
  "snapshot_date": "{ISO timestamp}",
  "infrastructure": {
    "agent-index-core": "{version}",
    "agent-index-marketplace": "{version}"
  },
  "installed_collections": [
    {
      "name": "{collection-name}",
      "version": "{version}",
      "api_members": ["{skill-or-task-name}", ...]
    }
  ],
  "claude_md_hash": "{SHA-256 hex}",
  "adapter_bundle": {
    "version": "{version}",
    "bundle_built_at": "{ISO timestamp}"
  },
  "org_roles": [
    {
      "role_id": "{role-id}",
      "default_collections": ["{collection-name}", ...]
    }
  ]
}
```

**On success:** Proceed to Step 2.

---

### Step 2: Read Last Published State

Read `/shared/updates/published-state.json` from the remote filesystem via `aifs_read({shared}/updates/published-state.json)`.

If the file does not exist (first time publishing): treat every element of the current state as new. All installed collections will generate `collection-install` operations. Infrastructure versions, CLAUDE.md, and the adapter bundle will all be included. Proceed to Step 3 with `previous_state = null`.

If the file exists: parse it. This is the state snapshot from the last time `publish-updates` was run. Proceed to Step 3 with `previous_state` populated.

**On success:** Proceed to Step 3.

---

### Step 3: Compute the Diff

Compare the current state (from Step 1) against `previous_state` (from Step 2) to determine what changed. Generate a list of operations.

**Infrastructure changes:**

For each infrastructure component (`agent-index-core`, `agent-index-marketplace`):
- If current version > previous version: generate a `core-update` or `marketplace-update` operation with `from_version` and `target_version`
- If versions are equal: no operation (but see the channel rule below)

**Channel orgs and channel changes: change detection by commit (core 3.32.0, `admin-distribution.md` § "Distribution channels (core 3.32.0)").**

**When the rule applies:**
- org-config `distribution_channel` is set; **or**
- it differs from `previous_state.distribution_channel` (treat absent as null; a channel was set, changed or cleared since the last publish); **or**
- any `previous_state.commits[*].ref` starts with `channel/` (the org was on a channel and its backend may still hold candidate content).

**The commit is read from what is actually on the backend after this publish, never just from the clone:**

| Component | Commit / identity compared | Why |
|---|---|---|
| `agent-index-core`, `agent-index-marketplace` | `.agent-index/clone-resolution.json` `repos[<name>].commit` | Step 0 syncs these local clones to the backend in this same publish |
| each installed collection | org-config `installed_collections[<name>].source_commit` | written by download-/upgrade-collection when they upload that commit's content; a refreshed clone isn't on the backend until upgrade-collection runs |
| the adapter | the deployed `mcp-servers/filesystem/adapter.json` `exec_bundle_checksum` | the bundle reaches members only via the deployed copy (edit-org Step 5) and the bootstrap zip |

Compare each with `previous_state.commits[<key>]`, keyed by the clone/collection name; the adapter is keyed `adapter`:
- **Differs** (or no previous value) → generate the same operation type as for a version change (`core-update`, `marketplace-update`, `collection-update`, `adapter-bundle-update`), **whatever the version direction**, and add `ref` and `commit` (adapter: `checksum`) to the operation. A same-version candidate iteration and a move back to a lower released version both count.
- **Equal** → no operation.
- **A collection whose refreshed clone commit differs from its `source_commit`** isn't published yet. Note it in the draft as "run `@ai:upgrade-collection {name}` to bring the backend to the clone", instead of emitting an operation for content the backend doesn't have.

Production orgs (no channel before or now) keep the version rule above unchanged.

**Collection changes:**

For each collection in the current `installed_collections`:
- If the collection exists in previous state and the version increased: generate a `collection-update` operation with `collection`, `from_version`, `target_version`, and `has_migration` (true if the MAJOR version changed — check whether `aifs_exists("{base}/upgrade/{from_major}.x-to-{target_major}.x")` — `{base}` is `/{collection}`, by plain path, as in Step 1 — or equivalent upgrade scripts exist)
- If the collection exists in previous state and the API member list changed (new members added, members removed): note the changes in the operation's `api_changes` field
- If the collection does not exist in previous state: generate a `collection-install` operation with `collection`, `version`, and `category` (from the collection's `collection.json`)
- If a collection existed in previous state but is absent from current state: generate a `collection-remove` operation with `collection` and `last_version` (the previous state's version). An entry `@ai:uninstall-collection` marked `status: "removed"` is absent from the current state (Step 1 item 2), so this is emitted once: the next publish's previous state doesn't list it either. Only for a collection whose org-config entry has `status: "removed"` or no longer exists; a collection skipped because its `collection.json` couldn't be read (Edge Cases) is not absent: no operation, and Step 5 keeps its previous-state entry.
- **Deregistrations with a removal (core 4.3.0).** For each `collection-remove`, if the org-config entry has `deregistered_capabilities`, add one `provider-deregister` operation per capability to the same entry: `{type: "provider-deregister", capability, provider_collection: {name}, reason: "collection-removed", provider_count: (the number of providers left for that capability in org-config capability_providers), affected_bindings: [{consumer_collection, binding_name: null}]}`, with one `affected_bindings` item per consumer that uninstall-collection recorded on the entry as `deregistered_consumers` (empty when there were none). `binding_name` is `null` because named bindings aren't implemented (`capability-provider-spec.md`; `requires[]` entries have no name). Being tied to the `collection-remove`, it is emitted exactly once too.

**CLAUDE.md changes:**

- If `claude_md_hash` differs from previous state (or previous state is null): generate a `claude-md-update` operation

**Adapter bundle changes:**

- If `adapter_bundle.version` differs from previous state (or previous state is null): generate an `adapter-bundle-update` operation with `from_version` and `target_version`

**Org config changes:**

Compare `org_roles` arrays. If roles were added, removed, or had their `default_collections` modified: generate an `org-config-update` operation with a `changes` summary listing what shifted.

**Record changes (core 4.3.0; CI-031 item 2, F-16).** A changed channel or ref is a change even when no commit or version changed. Also compare, with an absent value read as null:
- org-config `distribution_channel` with `previous_state.distribution_channel`;
- for core and marketplace, the clone record's `ref` (`.agent-index/clone-resolution.json` `repos[<name>].ref`) with `previous_state.commits[<name>].ref`; for each collection in the current state, its org-config `source_ref` with `previous_state.commits[<name>].ref`. A ref counts only where the commit is equal (a different commit is already an operation above).

Under `--no-sync`, skip the core and marketplace comparison (the clones weren't synced to the backend, so a refreshed clone's ref isn't what the org holds); compare only the channel and the collections.

If any differ, this publish has **record changes**. With operations, they are simply written with them (Step 5 writes the snapshot with the new channel and refs; 6a writes the core and marketplace provenance). **With no operations, it is a record-only publish.** Ask **first**, before the Standing Reconciles: (On --dry-run, show the draft without asking, then go on as for No.)

> No member-facing changes since the last publish. I'll update the org's records: {channel none → dev-2}{; {name}: now recorded as {ref} (same commit {sha7})}…. Update the records? (yes / no)

- **Yes** (not on `--dry-run`): write `published-state.json` (Step 5's snapshot, including `distribution_channel` and `commits`) but **no update-log entry and no `latest.json`**; for core and marketplace whose ref changed, set their org-config `source_ref` / `source_commit` / `source_tag` / `source_ref_type` from the clone record as 6a does (one safe org-config rewrite); run Step 6.5 items 2–3 (the dist manifest's `channel`, `channel_head` and `sources`); then the Standing Reconciles (6d–6j); then Step 7 item 4 (the dist-manifest check). Say "Records updated (no new update entry): {same list}." followed by 6e's not-set-up lines and 6d's private-space report when they have anything to say, then Step 7.5, and halt.
- **No, or `--dry-run`:** none of these record writes. The Standing Reconciles still run (they run on every publish), except that 6i compares `collections[]` only (not `channel`, `channel_head` or `sources`), and on `--dry-run` 6j reports instead of stamping. So "no" writes none of the record changes: the dist manifest's channel, channel_head and sources, published-state.json, and the core and marketplace provenance in org-config stay as they were (the standing reconciles still heal their own drift, including 6j raising an admin install that is behind the version the org already runs). Then finish as below ("Nothing has changed…").

Members aren't told of a channel change by an entry (a channel-change operation is out of scope, CI-031 item 1): the dist manifest and org-config carry the channel members' banner reads (apply-updates Migration 5 mirrors it).

If no operations were generated and there are no record changes (nothing changed since last publish), or the record-only publish was declined: **first run the Standing Reconciles (6d–6j from Step 6) — unconditional on every publish, `standingreconcileunreachable`** — then surface "Nothing has changed since the last publish on {previous snapshot_date}. No update instructions to generate.", followed by 6e's not-set-up lines and 6d's private-space report when they have anything to say. Then Step 7.5 (not on `--dry-run`). Halt.

**On success:** Proceed to Step 4.

---

### Step 4: Present Draft and Confirm

Present the computed operations to the admin:

> **Update Instructions Draft**
>
> The following changes will be published for members to apply:
>
> {For each operation, a one-line summary:}
> - **agent-index-core** updated from 3.0.0 to 3.1.0
> - **projects** collection updated from 3.0.4 to 4.0.0 (major — migration required)
> - **email-triage** collection newly installed (v1.0.0)
> - **CLAUDE.md** updated
> - **Adapter bundle** updated from 1.0.0 to 1.1.0
> - **Org roles** changed: added "sales-rep" role
> - **legacy-reports** removed from the org (members' next `@ai:update` takes it out of their workspace)
> - **brand-book** provider legacy-reports deregistered
>
> {If `--dry-run`}: "This is a dry run — nothing will be written."
> {Otherwise}: "Ready to publish? Members will see these updates next time they run '@ai:update'."

**Unpinned collections (core 4.3.0, C2 #9).** A `collection-update` or `collection-install` whose org-config entry has `source_ref_type: "branch_head"` (or derives to it, below) gets the suffix " — no release tag; from {source_ref} head {sha7} (unpinned)", for example "**capture** updated from 1.0.3 to 1.0.4 — no release tag; from main head 3f9c2ab (unpinned)". `{sha7}` is the first 7 characters of `source_commit`. An entry written before 4.3.0 has no `source_ref_type`; derive it, testing `source_ref` first: starts with `channel/` → `channel`; else `source_tag` present and equal to `source_ref` → `tag`; else `source_ref` matches `^v\d` → `tag`; any other `source_ref` → `branch_head`; no `source_ref` → none (sideloaded).

**Removals (core 4.3.0).** A `collection-remove` reads "**{name}** removed from the org (members' next `@ai:update` takes it out of their workspace)", and each `provider-deregister` with it "**{capability}** provider {name} deregistered".

If `--dry-run`: display the draft and halt. No writes.

Ask the admin if they want to add a summary annotation (a brief human-readable note about the purpose of this update batch). This is optional — if skipped, the `summary` field will be auto-generated from the operations list.

On confirmation: proceed to Step 5.

---

### Step 5: Write Update Log Entry and State Snapshot

**Read or initialize the update log:**

Read `/shared/updates/update-log.json` from the remote filesystem via `aifs_read({shared}/updates/update-log.json)`.

If the file does not exist: initialize it as:

```json
{
  "version": "1.0.0",
  "entries": []
}
```

**Determine the next entry ID:**

If the entries array is empty: the next ID is `"001"`.
Otherwise: take the last entry's `id`, parse as integer, increment by 1, zero-pad to 3 digits. If the log has grown past 999 entries, use 4-digit zero-padding (this is unlikely but handle it).

**Assemble the entry:**

```json
{
  "id": "{next_id}",
  "published": "{ISO timestamp}",
  "published_by": "{admin member_hash}",
  "summary": "{admin-provided annotation or auto-generated summary}",
  "operations": [
    {
      "type": "core-update",
      "target_version": "3.1.0",
      "from_version": "3.0.0"
    },
    {
      "type": "collection-update",
      "collection": "projects",
      "target_version": "3.0.0",
      "from_version": "2.0.0",
      "has_migration": true,
      "api_changes": {
        "added": ["project-pulse"],
        "removed": []
      }
    },
    {
      "type": "collection-install",
      "collection": "email-triage",
      "version": "1.0.0",
      "category": "communication"
    },
    {
      "type": "collection-remove",
      "collection": "legacy-reports",
      "last_version": "1.2.0"
    },
    {
      "type": "provider-deregister",
      "capability": "brand-book",
      "provider_collection": "legacy-reports",
      "reason": "collection-removed",
      "provider_count": 0,
      "affected_bindings": [ { "consumer_collection": "client-intelligence", "binding_name": null } ]
    },
    {
      "type": "claude-md-update",
      "hash": "{new SHA-256 hash}"
    },
    {
      "type": "adapter-bundle-update",
      "target_version": "1.1.0",
      "from_version": "1.0.0"
    },
    {
      "type": "org-config-update",
      "changes": ["added role 'sales-rep'", "updated 'engineer' default_collections"]
    }
  ]
}
```

Only include the operation types that were actually generated in Step 3. The example above shows all possible types for reference.

**Write the update log:**

Append the new entry to `entries` array. Write the full `update-log.json` back via `aifs_write({shared}/updates/update-log.json, ...)`.

**Write the state snapshot:**

Write the current state object (assembled in Step 1) to `/shared/updates/published-state.json` via `aifs_write({shared}/updates/published-state.json, ...)`. This becomes the baseline for the next `publish-updates` run. A collection Step 3 skipped because its `collection.json` couldn't be read (Edge Cases) keeps its previous-state entry, and its previous `commits` entry, so the next publish doesn't read it as removed or new. **From core 3.32.0 the snapshot also records `distribution_channel` and a `commits` map** `{<name>: {ref, commit}}`, for every org, channel or not:
- core and marketplace from `clone-resolution.json` when Step 0 ran in this publish (it synced exactly those trees); under `--no-sync`, from their org-config entries' `source_ref` / `source_commit`;
- collections from `installed_collections[].source_ref` / `source_commit`, for the same entries as Step 1 item 2 (not removed, not downloaded; core 4.3.0: a removed collection leaves `commits` too, so Step 3's channel rule and check-updates stop counting it);
- `adapter: {ref, checksum}` from the deployed `adapter.json`. Older snapshots without `commits` are treated as "no previous commit".

**Write the latest ID file:**

Write a lightweight pointer file at `{shared}/updates/latest.json` via `aifs_write`:

```json
{
  "latest_id": "{next_id}",
  "published": "{ISO timestamp}"
}
```

This file exists so that lightweight checks (session-start) can read a single small file to determine whether updates are pending, rather than reading the full update log.

**On success:** Proceed to Step 6.

---

### Step 6: Write Back to `org-config.json`

Added in core 3.7.1 (closed bug `20260512-8d20ea22-2`); clarified, fixed, and extended in core 3.7.4 (closes bug `20260522-8d20ea22-4`).

Pre-3.7.1 this writeback didn't exist. Pre-3.7.4 the spec described it but lived as a sub-section inside Step 5 alongside a Constraints contradiction (the old Constraints line forbade ALL `org-config.json` writes, including the documented one) — the agent correctly hit the contradiction and the writeback never ran. The 3.7.4 release corrects the constraint, promotes the writeback to its own clearly-named step, and extends it to cover the top-level `agent_index_version` field.

After Step 5's writes succeed, update `org-config.json` to reflect the just-published state. This keeps the org's record of "what's installed" in sync with what publish-updates has actually shipped.

#### 6.0 Remove the retired `binaries` key (core 4.0.0)

If `org-config.json` still has a `binaries` key (the pin for the permission helper, which core 4.0.0 removed), drop it in the same safe org-config rewrite as 6a/6b. Nothing reads it any more. Report it in the summary as "Removed the retired permission-helper pin from org-config."

#### 6a. Per-operation `installed_collections[]` writeback

Read `aifs_read({org-config})`. For each operation in the new update-log entry:

- **`core-update`:** Find the `installed_collections[]` entry with `name: "agent-index-core"`. Update its `version` to the operation's `target_version`. Update its `upgraded_date` to today (`YYYY-MM-DD`). If the entry doesn't exist (corrupt or hand-edited org-config), surface a notice and skip.
- **`marketplace-update`:** Same for the `name: "agent-index-marketplace"` entry.
- **Source provenance for core and marketplace (finding 89):** with each `core-update` / `marketplace-update`, and for core or marketplace whose ref is a record change (Step 3, "Record changes"), also set the entry's `source_ref` ← `repos[<name>].ref` and `source_commit` ← `repos[<name>].commit` from `.agent-index/clone-resolution.json` (the clones Step 0 just synced). Not under `--no-sync`: the clones weren't synced, so leave these fields (and `source_ref_type` / `source_tag` below) as they are. These are the same fields `upgrade-collection` writes for collections, on channel and tag orgs alike. Also set `source_ref_type` ← `repos[<name>].ref_type` (core 4.3.0: `tag`, `channel` or `branch_head`). When `ref_type` is `tag`, also set `source_tag` ← the ref; **otherwise remove `source_tag` from the entry** (core 4.3.0, C2 #4: a stale release tag is no longer kept next to a channel ref). The record-only publish (Step 3, "Record changes") writes the same four fields for core and marketplace. (Without this a channel org's org-config kept the previous channel ref/commit after a publish.)
- **`collection-update`:** Find the `installed_collections[]` entry with `name: <operation.details.collection>`. Update `version` to `target_version`, `upgraded_date` to today.
- **`collection-install`:** Add a new entry to `installed_collections[]` if not present: `{ name, version, installed_date: today, repo_url: <from operation>, status: "installed" }`. If an entry exists but is marked `status: "removed"`, update its `version` + `upgraded_date` and flip `status` back to `"installed"`.
- **`collection-remove`:** Find the entry and set its `status` to `"removed"` (preserve historical record). From core 4.3.0 `@ai:uninstall-collection` has already set it, so this is normally a no-op.
- **`provider-deregister`:** no write (uninstall-collection already removed the provider from `capability_providers` in its own org-config write).
- **Other operation types** (`claude-md-update`, `adapter-bundle-update`, `members-registry-update`, `org-config-update`): no `installed_collections[]` write.

#### 6b. Top-level `agent_index_version` writeback

Added in core 3.7.4 to close the `agent_index_version` portion of bug `20260522-8d20ea22-4`. Pre-3.7.4 this field drifted because nothing wrote it on a `core-update`; check-updates, session-start, and other tasks read it as "what agent-index version is the org at," producing stale data. On Bill's install at 3.7.4 publish time, the field was at `3.5.0` — multi-version drift; the one-time backfill in Step 6c handles this.

- If the new update-log entry contains a `core-update` operation, update `agent_index_version` (top-level field in `org-config.json`) to the `core-update`'s `target_version`. Otherwise leave `agent_index_version` unchanged.
- **Drift source for the Step 6c backfill comparison:** `published-state.json` does NOT have a top-level `agent_index_version` field. Its `infrastructure` object is shaped `{ "agent-index-core": "<version>", "agent-index-marketplace": "<version>" }`. The backfill comparison reads `published-state.infrastructure["agent-index-core"]` as the authoritative "what core version is the org at right now per the published record." The semantic intent of `org-config.agent_index_version` IS the core version, so this is the correct read; no schema bump on published-state is needed.

#### 6c. One-time backfill prompt on detected drift

Added in core 3.7.4. Before completing Step 6, compare the current `org-config.json` `installed_collections[]` and `agent_index_version` values against what `published-state.json` records:

- For each collection in `published-state.installed_collections[]`: compare `org-config.installed_collections[name].version` to `published-state.installed_collections[where name==name].version`. Mismatch in either direction (stale or ahead-of-published) is drift.
- For `agent_index_version`: compare `org-config.agent_index_version` to `published-state.infrastructure["agent-index-core"]`. Mismatch in either direction is drift.
- For each infrastructure collection in `published-state.infrastructure` (currently `agent-index-core` and `agent-index-marketplace`): compare `org-config.installed_collections[name].version` to `published-state.infrastructure[name]`. Mismatch is drift.

If any drift is detected, surface a prompt:

> *"Detected `org-config.json` drift between the org's record and what's actually been published. Affected:*
> *{for each drift entry:}*
> *- `installed_collections[{name}].version`: `{current}` → `{published}` ({reason: stale | ahead-of-published})*
> *{if agent_index_version drifts:}*
> *- `agent_index_version`: `{current}` → `{published}` ({reason})*
>
> *This typically results from pre-3.7.4 publish-updates runs that hit a spec contradiction and skipped the writeback. Reconcile now?"*

On admin **confirmation:** apply the backfill values together with the per-operation updates from 6a/6b. The single write to `/org-config.json` is atomic. Re-running publish-updates after a successful backfill is a no-op (no drift detected; nothing to prompt about).

On admin **decline:** skip the backfill but still apply the per-operation updates from 6a/6b for the current publish. The drift state persists; next publish-updates run will surface the same prompt.

#### Standing reconciles (6d–6j) — run on EVERY publish, INCLUDING an empty-diff / no-op publish (`standingreconcileunreachable`)

The reconciles below (6d handshake, 6e member-read grant, 6f `resource_ids`, 6g marketplace subscriptions + provenance, 6h `org_uuid`, 6i dist-manifest currency, 6j admin install version) heal drift that has **no content diff** — a revoked/absent all-members reader grant on core/marketplace, a stale member-folder handshake, a missing `resource_ids` block, an admin install left on an older core version. Because that drift produces no publishable operations, these reconciles **MUST NOT sit behind the empty-diff early-halt**. Whenever `publish-updates` would otherwise halt with "Nothing has changed" (Step 0b, Step 3, or the rapid-re-run edge case), **run 6d–6j FIRST, then halt.** On a normal (has-diff) publish 6d–6h and 6j run here in Step 6 in the usual order and 6i is covered by Step 6.5. All seven are idempotent no-ops on a healthy org, so running them unconditionally on every invocation is cheap and safe.

(Fixes `standingreconcileunreachable`: a no-op publish previously exited at Step 0b/Step 3 before ever reaching Step 6, so a missing member-read grant — exactly the state 6e is designed to heal — was never auto-fixed. That made the C.1.4.4 `memberreadgrantnotauto` hardening inert in its target case, since an org whose only problem is a missing grant has nothing else to publish.)

#### 6d. Member-folder handshake reconcile (added in core 3.9.0)

Members create their private space in their own My Drive at bootstrap and cannot write the registry; their bootstrap records the folder ID in a handshake file instead. This step copies handshakes into the registry — it runs on EVERY publish-updates invocation, even when nothing else is being published:

1. `aifs_list({shared}/members/artifacts/)` → for each member hash directory, check for `member-folder.json`. Read each one found.
2. For each handshake whose `member_folder_id` differs from the corresponding `members-registry.json` entry (including entries where it is `null`): update the registry entry's `member_folder_id` in `{registry}` (revision-aware write, same retry semantics as invite-member Step 8).
3. Surface one line: "Reconciled {N} member folder ID(s) into the registry." (or nothing if N=0).
4. Handshake with no matching registry entry (member removed but artifacts dir retained): skip, note in the summary.

No admin prompt — the handshake is the member's authoritative self-report about a folder they own; the registry is a directory listing, not an approval.

**Where each private space is (core 4.3.0).** Items 5–9 run on every publish too, including the empty-diff path. They read metadata only (no file contents) and change nothing.

"On the org drive", for a folder id `F`: on Google Drive, `aifs_stat("id:{F}")` and compare its `drive_id` with org-config `remote_filesystem.connection.drive_id` (a result with no `drive_id` key: couldn't check); on OneDrive, look `F` up in the org's document library, `aifs_stat("id:{drive_id}:{F}")` with the org's `drive_id`: found means on the org drive, `FILE_NOT_FOUND` / `PATH_NOT_FOUND` means not (a bare id would look in the admin's own OneDrive). Any other error, including `ACCESS_DENIED`, means not on the org drive: a folder the admin can't see isn't reported. <!-- check22-allow:owned-content -->

5. **Spaces on the org drive.** For every handshake read in item 1, check its `member_folder_id`; then, for every registry entry that has a `member_folder_id` and **no** handshake, check that one. Those on the org drive go in list A. The member's current space is addressed as `id:{member_folder_id}` on Google Drive and as `id:{drive_id}:{member_folder_id}` on OneDrive. <!-- check22-allow:owned-content -->
6. **Old spaces left after a move.** For each handshake with a `move` record whose `previous_folder_id` is on the org drive, check the old space:
   0. **Who saved it (core 4.3.0, findings 178, 182).** `aifs_stat` the handshake (read in item 1) and, when item 6.1 reads it, the move report; on Google Drive pass `"resolve_modified_by": true`. Each is used only if it was last saved by the member: its `modified_by` (lower-cased) equals the member's registry `email` or `sharing_identity`. A different address → "couldn't check (the move record was last saved by someone other than {name})". `modified_by` null → "couldn't check (I couldn't tell who last saved the move record)". A stat result without the `modified_by` key (an adapter older than gdrive 2.13.0 / onedrive 2.9.0) is checked as before. If the stat is refused with `INVALID_ARGS` naming `resolve_modified_by` (a gdrive 2.13.0 build from before this fix), stat again without it and apply the same rule, and say once: "Deploy the current adapter with `@ai:edit-org` so I can check who saved move records."
   1. Read `space-move-report.json` in the same artifacts folder (`{shared}/members/artifacts/{member_hash}/space-move-report.json`). Missing or unparseable → "couldn't check (no move report)".
   2. Its `post_switch_catch_up` is `"pending"` → **not ready**, with the reason from the report's `pending_why[]` (one clause per value, joined with "and"): `no_catch_up_yet` -> "{name} hasn't run `@ai:update` since the move"; `not_carried` -> "{name}'s last `@ai:update` couldn't carry some files over to the new space"; `pointer_scan_failed` -> "{name}'s last `@ai:update` couldn't check all of the org's shared lists for links to the old space". An empty or missing `pending_why` (a report from an earlier script) -> "{name}'s move hasn't finished catching up; ask {name} to run `@ai:update`".
   3. List the old space recursively as yourself: on Google Drive `aifs_list("id:{previous_folder_id}", recursive)`. Listing fails → "couldn't check".
      On OneDrive the same listing is `aifs_list("id:{drive_id}:{previous_folder_id}", recursive)`. <!-- check22-allow:owned-content -->
   4. For each file whose `modified` is at or after the handshake's `move.cut_off`, except the old root's `.keep` and `org.json` (the move never carries them): `aifs_stat` it (id, revision). It counts as carried **only if** the report's `carried[]` has an entry with that `old_id` whose `old_revision` equals the current revision (when the revision is null: whose `old_modified` equals the current `modified`). Otherwise it is not carried. (A Google Drive file synced late can carry a `modified` earlier than the cut-off, so it isn't checked here; the member's own catch-ups compare revisions and do carry it.)
   5. No uncarried file → **ready to archive**. Any → **not ready**, naming the files by their path **from your own listing** (never from the report, which holds no names).
7. **Earlier migrations.** A handshake with a `previous_folder_id` and **no** `move` record, whose previous folder is on the org drive → "earlier migration, not checked" (no listing, no ready or not-ready judgement, and never reported as a move).
8. **Links not rewritten.** A report is used here only if both the handshake and the report pass item 0's check. For a member item 6 didn't reach (the old space is no longer on the org drive), stat the handshake and report here with the same rule (on Google Drive with `resolve_modified_by`, with the same `INVALID_ARGS` fallback). A report that fails the check gives no links for that member; instead add "{member}: not listed (the move report couldn't be trusted)" to the links line. From each move report used, its `pointers_not_rewritten[]`: the pointer-file paths, by member, with the reason ("couldn't update" for `refused`, `conflict`, `no_revision` and `record_mismatch`; "not recognised" for `unrecognised`; "couldn't check (the member couldn't list this folder)" for `not_checked`, a `/shared/` folder or file the member chose to go on without).
9. **Cost:** one stat per handshake and per handshake-less registry entry; for a moved member whose old space is still on the org drive, two stats (item 0), one report read, one recursive listing and one stat per file modified after the cut-off; nothing beyond one handshake stat, one report read and one report stat (item 8) for an old space that has been archived (no longer on the org drive). On Google Drive, plus one sharing listing (per page) for each handshake or move-report stat (items 0 and 8) whose saver Drive hides.

**The private-space report** goes in Step 7's confirmation, and after the "Nothing has changed since the last publish" line when the publish halts there. `{name}` is the registry entry's `display_name` and email; `{link}` is the stat's `web_url`. One line per group; leave out a group with no members, and say nothing when every group is empty:

> Private spaces on the org Shared Drive: {name}, {link}; … They're offered a move to their own My Drive on their next `@ai:update`.
> Old spaces left after a move, ready to archive (checked against what {name}'s move report says was carried over; the move report is a guide, not a guarantee, so look before you delete anything): {name}, {link}{, {c} kept as conflict copies beside {name}'s own version}; …
> Old spaces not ready to archive yet: {name}, {link}: {k} files were changed there after the move and aren't shown as carried to {name}'s new space ({list}). Ask {name} to run `@ai:update` if they haven't since the move, or copy these files across yourself, before archiving. (Or, for a pending catch-up: item 6.2's reason, for example "{name} hasn't run `@ai:update` since the move.")
> Old spaces I couldn't check: {name}, {link} ({no move report, the move record was last saved by someone other than {name}, I couldn't tell who last saved the move record, or the listing failed}).
> Old spaces from an earlier migration (not a move; not checked, look before you archive): {name}, {link}; …
> Links a member couldn't update after their move, or that are in a format the move didn't recognise (you can fix them, or leave them: they still open the old space): {member}: {pointer-file paths} ({reason}); …

`{c}` (core 4.3.0): the number of the report's `carried[]` entries with `how: "conflict_copy"`; leave the clause out when it is 0. The not-ready line gets the same clause after its `({list})`.

On OneDrive, "Shared Drive" reads "SharePoint document library" and "My Drive" reads "OneDrive". Nothing is deleted or archived automatically.

#### Write semantics

Write the updated `org-config.json` back via `aifs_write({org-config}, ...)`. Idempotent: re-running publish-updates with the same target_version is a no-op for these fields. If the write fails after Step 5's writes succeeded, surface the failure but do NOT roll back the log entry (members can still apply the update; org-config drift is a bookkeeping issue, recoverable on the next publish).

---

#### 6e. Member-read grant reconcile (memberorgreadblocked — self-heal for existing orgs)

Ensure the all-members group can read the two infrastructure roots members need — `/agent-index-core/` and `/agent-index-marketplace/` — so a non-drive-member's `member-bootstrap` can read core + marketplace capability definitions (without these, member-bootstrap can't reach core: resolving an address is not the same as having *permission* to read it). create-org (3.24.0+) grants these at install; this standing check **back-fills orgs created before that**.

**Extended in C.1.5.0 (`collreadgrantmissing`) to cover every installed collection code dir, not just the two infrastructure roots.** The same member-read requirement applies to each installed collection: a non-drive-member reads a collection's capabilities only if the all-members group holds reader on its code dir (`/{name}`). install-collection grants this at install, but a collection installed before that step existed (e.g. `client-intelligence`), or whose grant was declined or failed at install (install-collection does NOT roll back on that; it records `member_read_grant: "pending"`), is left structurally unreadable with no other self-heal. So 6e now reconciles the all-members reader grant on **`/agent-index-core/`, `/agent-index-marketplace/`, AND every `org-config.json` `installed_collections[]` entry's code dir `/{name}`**. Skip entries with `status: "removed"`, and entries with `status: "downloaded"` (core 4.3.0, finding 101: not set up yet; install-collection Step 5.5 grants the reader when it finishes). Name each skipped downloaded collection in the publish report: "{name} is downloaded but not set up yet, so members weren't given access. Run `@ai:install-collection {name}` to finish." Step 7's confirmation lists these lines (and the "Nothing has changed" and record-only endings in Step 3). Collect every root whose `all@` reader grant is absent.

**Also `/shared` (core 4.0.1, bug `20260803-8d20ea22-231012-b7c2`).** The all-members group's direct reader grant on `/shared` is what lets members enumerate the shared tree and read `/shared/dist/` and `/shared/bootstrap/`. create-org grants it, but an org created before that step, whose members relied on per-member reader shares that invite-member no longer issues (`catbredundant`), has no other path back. Check it like the roots above, by the plain path `/shared`. Same behaviour: already a reader → silent no-op; missing → one more `share` row in the table below (`resource_label` "shared folder", `reason` "Members need read to enumerate /shared and read /shared/dist and /shared/bootstrap").

For each root collected above: `aifs_get_permissions` on its plain path — `/agent-index-core`, `/agent-index-marketplace`, `/{name}`, `/shared` — (include inherited), on every backend; the same path is the `resource` of the share row below (the adapter resolves it through the org map). If `{all_members_group}` is already a reader: don't add a change, and **skip it silently** (idempotent — the common case on a healthy org). In that case, if the root is an installed collection whose `member_read_grant` is `"pending"` (e.g. the grant was later applied by hand), set it to `"granted"`. If the reader grant is missing, the root goes into the table below.

**If any grant is MISSING, apply it through the core permission-changes procedure, and do NOT defer it (`memberreadgrantnotauto`).** The old "direct path, else silently skip" wording meant the grant was quietly dropped. Members then stayed unable to read core/marketplace (the exact block this heals) until an admin happened to run a separate migration. Instead, follow `/agent-index-core/internal/permission-changes.md` with one table holding every missing grant:

```json
{
  "calling_task": "publish-updates",
  "purpose": "Let all members read the org's core, marketplace and installed collection files",
  "confirmer": "admin",
  "changes": [
    { "op": "share", "resource": "/{root}", "resource_label": "{root name} code folder", "is_folder": true,
      "recipient": "{all_members_group}", "role": "reader", "reason": "Members need read to load capability definitions", "source": "org_config" }
  ]
}
```

That is one `share` row per missing root: core, marketplace, any installed-collection code dir, and `/shared`.

- State the consequence plainly with the table: *"members cannot read {roots} until these are applied."*
- **Do NOT report the publish as fully complete** unless the procedure returns `complete`.
- For each installed collection whose row ends `applied` or `skipped_noop`, set its org-config `member_read_grant` to `"granted"` (revision-aware write). Leave any other row's collection at `"pending"`, and list it as the outstanding completion step.

Admin-side only (members cannot self-provision read access).

This is cheap and safe to run every publish; on a healthy org it is a silent no-op, and on an org missing the grant it produces a single confirm-and-apply table rather than a deferred, easily-missed migration.

#### 6f. `resource_ids` back-fill reconcile (groupshareapivisibility — self-heal for existing orgs)

Ensure `org-config.json` carries the recorded resource ids — the `resource_ids` object with `shared_root` (Drive id of `/shared`) and `members_registry` (Drive id of `/members-registry.json`). create-org (Step 11.5) stamps these at install; this standing check **back-fills orgs created before that** so every existing org gets them on the admin's next publish. The executor's org map is built from them, which is what lets members reach the org tree by plain path with no web-UI visit; until core 4.4.0 the older-adapter reads in the update-path tasks and CLAUDE.md also use them (bug `groupshareapivisibility`).

Read `org-config.json` (already read in Step 6). If `resource_ids` is absent, OR `resource_ids.shared_root` is missing/null, OR `resource_ids.members_registry` is missing/null:

1. `aifs_stat("/shared")` → its Drive folder id (`shared_root`).
2. `aifs_stat("/members-registry.json")` → its Drive file id (`members_registry`).
3. Populate `resource_ids` via the **safe org-config rewrite rule** (unique `mktemp` staging, identity assert on `org_id` + `site_id`/`drive_id`, content assert that both ids are now non-null, never re-select the staged file by glob/mtime — same rule create-org uses). This is additive to the `installed_collections[]`/`agent_index_version` writeback in Step 6; fold it into the same atomic `org-config.json` write when possible, or write it as its own safe rewrite.

Idempotent: skip silently if `resource_ids` already has both ids. core/marketplace/collection roots need nothing added — each already carries `folder_id` under `installed_collections[]`; nested items like `/shared/dist` need no id of their own (the org map resolves them under the shared root; tasks name them by plain path). Cheap and safe to run every publish.

#### 6g. Marketplace subscriptions + provenance back-fill (added in core 3.30.0 — multi-marketplace)

Brings a pre-3.30.0 org onto the `admin-distribution.md` § "Marketplaces: catalogs, subscriptions, provenance (normative — core 3.30.0; collision rules revised in 3.31.0)" model with **no behaviour change**. Read `org-config.json` (already read in Step 6).

1. **Subscriptions.** If `marketplaces[]` is absent, write exactly the synthesised legacy entry defined in `admin-distribution.md` § "Legacy orgs": `id: "agent-index-public"`, `display_name: "Agent Index Marketplace"`, `enabled: true`, `namespace: null`, `skip_if_unavailable: false`; `source` = `{ "kind": "clone", "ref": "agent-index-resource-listings", "git_url": "https://github.com/agent-index/agent-index-resource-listings.git" }` if that clone exists under the install root, else `{ "kind": "url", "ref": <agent-index.json marketplace_directory_url> }`; `trust_anchor.git_url` = the same git URL for `clone`; `subscribed_date` = today, `subscribed_by` = this admin. **`ref` is relative to the install root — never write an absolute or `/sessions/…` path** (`appspathsandboxleak`).
2. **Provenance.** For every `installed_collections[]` entry with **no `marketplace_id` key at all**, set `"marketplace_id": "agent-index-public"`. An entry whose key is present — including an explicit `null` (sideloaded) — is **never touched**: provenance is written at install and never recomputed. Exception: if a key-less entry's `name` does not appear in the public catalog's `collections[]` (read via the synthesised subscription), set `null` instead and list it in the publish summary as "recorded as sideloaded — no public catalog entry" so the admin can correct it. **`agent-index-core` and `agent-index-marketplace` are exempt from that exception and always get `"agent-index-public"`** — they are listed in `infrastructure-directory.json`, not in the marketplace catalog, so a catalog lookup would wrongly mark them sideloaded.
3. Write via the **safe org-config rewrite rule** (unique `mktemp` staging, identity assert on `org_id` + `site_id`/`drive_id`, **content assert** that `marketplaces[]` is present and no `installed_collections[]` entry lacks a `marketplace_id` key, never re-select the staged file by glob/mtime). Fold into the same atomic `org-config.json` write as 6a/6b/6f when possible.

Idempotent: once `marketplaces[]` exists and every entry has the key, this is a silent no-op. It never edits an existing subscription and never changes a present `marketplace_id` — subscription changes are `@ai:edit-org` → Manage marketplaces.

#### 6h. `org_uuid` back-fill (core 4.0.0 — `privatespacecrossorg`)

Every org carries a permanent random identifier, org-config `org_uuid`, that names its members' private spaces (`Agent-Index-Private-{org_uuid}`, member-bootstrap Step 5 item 0) so two orgs can never collide in a member's My Drive. create-org generates it; this standing check back-fills orgs created before core 4.0.0.

If org-config has no `org_uuid`: generate a random UUID v4 (lowercase, e.g. from `crypto.randomUUID()` / `uuidgen`), write it via the **safe org-config rewrite rule** (unique `mktemp` staging, identity assert on `org_id` + `drive_id`/`site_id`, content assert that `org_uuid` is now present, never re-select the staged file by glob/mtime), read it back. Surface one line: "Gave the org its permanent ID for member private spaces." **Never change an existing `org_uuid`** — members' spaces are tagged with it. Silent no-op once present.

#### 6i. Dist-manifest currency (core 4.1.0 — finding 97)

`upgrade-collection` records its update-log entry and `published-state.json` itself (its Step 10), so the publish that follows has an empty diff and used to halt before Step 6.5, the only step that rewrites `/shared/dist/manifest.json`. The manifest then kept the old collection versions although upgrade-collection tells the admin it updates "after your next `@ai:publish-updates`".

On an empty-diff publish (only there; a has-diff publish runs Step 6.5): read `{shared}/dist/manifest.json` and compare:
- its `collections[]` with org-config `installed_collections[]` (`status: "installed"`, name and `version`);
- **(core 4.3.0, CI-031 item 2)** its `channel` with org-config `distribution_channel`, its `channel_head` with the rule in Step 6.5 item 2, and its `sources` with the rule in Step 6.5 item 2 (what the org's backend holds). Skip these three when this publish had record changes that the admin declined, or on `--dry-run`: then compare `collections[]` only, as in core 4.2.0, so "no" to the record-only question leaves the manifest as it was.

If they match, this is a silent no-op. If not, run Step 6.5 items 2–3 now: rewrite the manifest with `collections[]` from org-config and `channel` / `channel_head` / `sources` by item 2's rule (when the comparison above skipped those three, keep the manifest's current values), keeping `org_release_tag` (= the core version already published) and the directory-artifact SHAs (recompute them per item 1 only if the listings clone changed), then the round-trip self-check. Say one line naming what changed, for example: "Refreshed `/shared/dist/manifest.json`: channel none → dev-2; projects 4.5.0 → 4.5.1." This writes no update-log entry. (On `--dry-run`, say what would be refreshed and write nothing.)

#### 6j. Admin install version (core 4.3.0, finding 104)

After 6b (or, on an empty-diff or record-only publish, with the other standing reconciles): `V` = org-config `agent_index_version` as written by this publish (Step 0c's "core version this publish records" whenever this publish carried a `core-update`). Apply `templates/regenerate-bootstrap.md` Step 1.1 items 2–5 with that `V`: never lower the admin's local `agent-index.json` `version`; when raising it, first record `core_version_before_sync` in the admin's own `members/{member_hash}/member-index.json` if that file exists and has none; write `version` (shell-first, read back, `JSON.parse`); say "Stamped your install's core version {L} → {V}, the version your org runs." Silent when nothing changes (for example when Step 0c's regeneration already stamped it). On `--dry-run`, say what would be stamped and write nothing.

This covers a publish that publishes a core version without rebuilding the zip, and an admin install left behind by older cores. It runs from core 4.3.0's own publish-updates (the publish after the one that ships 4.3.0); don't use `--no-sync` for the publish that ships 4.3.0, or nothing is stamped until the next publish.

### Step 6.5: Republish `/shared/dist/` (added in core 3.22.0 — closes `publishdistgap`)

**This step is mandatory on every publish that changes any distributed artifact** (a directory file or a collection version). Before C.1.3, publish-updates wrote the `/shared/updates/` log but never refreshed `/shared/dist/` — so `manifest.json` (the org's version authority) went stale after an in-place update, and members reading the backend-distribution layer saw the *old* versions/SHAs. `/shared/dist/` is only as current as its last publish; this step keeps it current.

Run the **backend-distribution publish flow** (canonical definition: `templates/backend-distribution.md` § "Publish flow (admin side — create-org Phase 2, publish-updates; no other caller)") against the artifacts touched by this publish:

1. **Recompute the manifest.** For each directory file (from the local `resource-listings` clone), compute the SHA **per the Canonical SHA-256 rule** in `backend-distribution.md` (stored/git-blob LF bytes — **never `aifs_read` stdout**). Diff against the current `{shared}/dist/manifest.json` (read with `aifs_read`) and upload only changed/new artifacts; read back and verify each upload with the canonical member-side recipe (stat `size` + `head -c` truncation).
2. **Rewrite `{shared}/dist/manifest.json`** (`dist-manifest/2`) with the new `org_release_tag` (= the core version just published), and `channel` / `channel_head` / `sources` from **what the org's backend holds** (core 4.3.0, finding 100; before 4.3.0 they were copied from the admin's clone record, which can be ahead of the backend):
   - `channel` ← org-config `distribution_channel`;
   - `channel_head` ← a **string**, `"channel/<name>@<sha7>"` (the channel branch and the first 7 hex characters of the core commit published: the clone record's core commit when Step 0 ran in this publish, org-config's core `source_commit` under `--no-sync`; e.g. `"channel/dev-2@3f9c2ab"`), or `null` when `channel` is null; never an object (finding 77);
   - `sources`: `agent-index-core` and `agent-index-marketplace` ← the clone record's `{ref_type, ref, commit, version}` when Step 0 ran in this publish (it synced exactly those trees), else from their org-config entries; `agent-index-resource-listings` ← the clone record's entry, when item 1 read the directory files from that clone; each collection with `status: "installed"` ← its org-config entry, under its repo name (the last path segment of its `repo_url`, without `.git`, else `agent-index-marketplace-{collection}`; the same keys as the clone record, never the collection's short name), `{ref_type: source_ref_type (or derived as in Step 4), ref: source_ref, commit: source_commit, version}` (an entry with no `source_ref`, sideloaded: `{ref_type: null, ref: null, commit: null, version}`); `adapter` ← `{ref_type: "deployed", ref: published-state commits.adapter.ref, checksum: commits.adapter.checksum, version: the deployed adapter.json version}`;
   - the refreshed artifact SHAs (directory files only; the manifest has no binary entries since core 4.0.0), and **`collections[]` taken from `org-config.json` → `installed_collections[]` (`status: "installed"`) with each entry's installed `version`** — after this publish's Step 6 writeback. **Never use a catalog `current_version`** (core 3.31.0 — bug `20260924-8d20ea22-015603-a4ac`: publish #076 advertised email-triage 1.2.3 while the org ran 1.2.2). Assert each `collections[]` version equals both the org-config version and the Step 1 state snapshot (which Step 5 just wrote as `published-state.json`); abort on mismatch. This step and create-org Step 11 are the only writers of `/shared/dist/manifest.json` (`backend-distribution.md`, "Who rewrites the manifest" — finding 74). Verify it reads back + parses.
3. **Round-trip self-check (manifestsha guard):** after writing the manifest, re-verify the `infrastructure-directory.json` artifact via the member-side recipe and confirm the computed SHA equals the value just written. If it does not, the publish computed a SHA members will reject — **abort and fix** (do not report success). This is the gate that would have caught the `412094b4` vs `e1d549e4` mismatch at publish time.
4. **Delete retired binaries (core 4.0.0).** Core 4.0.0 removed the permission helper, so nothing reads `/shared/dist/binaries/` any more. If it exists on the backend (normally only on the first publish after the upgrade), `aifs_list({shared}/dist/binaries/)`, show the admin every file that will be deleted, and delete them and the folder on confirmation, the same way Step 0 confirms remote deletes. If the admin declines, leave it and say it is unused; the next publish offers it again. Idempotent: once the folder is gone this is a silent no-op.

If this publish changed nothing distributed (e.g. a docs-only org-config edit), this step is a no-op — but still read `{shared}/dist/manifest.json` and confirm it already advertises the current versions; if it doesn't (a pre-C.1.3 org whose dist was never refreshed), republish it now to heal the org.

---

### Step 7: Verify Propagation, Then Confirm to Admin

**Propagation check (added in core 3.11.0 — closes the "pushed ≠ visible" class structurally).** If this publish involved any upstream listing change (directory files in `agent-index-resource-listings`: infrastructure, marketplace, or adapter directories — whether pushed in this session or assumed pushed beforehand), verify the org-visible state BEFORE reporting success:

1. Re-fetch each touched directory file using the **Distribution fetch protocol (SHA-pinned)** — `admin-distribution.md` § "Distribution fetch protocol (SHA-pinned) — admin-side / deprecated fallback". **On a channel org,** don't fetch the GitHub default branch (it never advertises channel versions). Read the local catalog clone at its resolved ref (`git show <ref>:<file>`, read-only) and apply steps 2–3 to that.
2. Confirm the fetched copy advertises the versions just published (and that `directory_version` itself was bumped — a listing content change under an unchanged `directory_version` is invisible to consumers; see bug `20260607-8d20ea22-131906-d1rv`).
3. If the fetched copy does NOT reflect the publish: **the publish report must say so as a failure**, naming the stale or unbumped file. Do not report overall success. Typical causes: the listing push was missed, or `directory_version` wasn't bumped. Direct the admin to push/bump and re-run the check.
4. **Backend-dist check (added 3.22.0 — the member-facing authority).** `aifs_read({shared}/dist/manifest.json)` and confirm it advertises the versions/`org_release_tag` just published, that **every `collections[]` version equals `org-config.json` `installed_collections[].version`** (3.31.0), AND that the `infrastructure-directory.json` artifact SHA in it passes the member-side verify recipe (Step 6.5.3 already did this on write; re-confirm here so the report reflects the bytes members will actually read). Members read `/shared/dist/`, **not** the GitHub listing — a green GitHub re-fetch with a stale/uncomputed dist manifest is still a member-visible failure. If the dist manifest is stale or its SHA doesn't verify, report failure and re-run Step 6.5.

If no listing or collection was touched, skip steps 1–3 but still run step 4 (the dist manifest must always be current for members).

After Step 5, Step 6, and the propagation check succeed, surface confirmation:

> "Update instructions published (entry #{id}). Members will see these on their next session start and can apply them with '@ai:update'."
>
> {channel org: "This org runs distribution channel **{name}** (unreleased code): {n} repo(s) from channel/{name}, the rest from release tags."}
>
> **What members will experience:**
> - On next session start: a notice that updates are available
> - When they run '@ai:update': a guided update process that applies all pending changes
> {If adapter-bundle-update was included}: "Members get the new adapter with `@ai:update` (checksum-verified, ready straight away); new members get it in the bootstrap zip."
> {If a MAJOR collection update was included}: "Note: the {collection} update is a major version change. Members may need to provide input during the upgrade for reset parameters."
>
> {6e's not-set-up lines, one per downloaded collection it skipped (core 4.3.0): "{name} is downloaded but not set up yet, so members weren't given access. Run `@ai:install-collection {name}` to finish."}
>
> {6d's private-space report, when it has anything to say (core 4.3.0)}

Then Step 7.5.

---

### Step 7.5: Offer to Update the Admin's Own Install (core 4.3.0, C2 #6)

Runs after Step 7's confirmation, and also after the "Nothing has changed" and record-only endings in Step 3. Not on `--dry-run`.

1. Read the admin's local `members/{member_hash}/member-index.json` (absent → skip this step silently). `n` = its `last_applied_update` (null or absent → none); `m` = the org's `latest.json` `latest_id` (as Step 5 just wrote it, or as read with `aifs_read({shared}/updates/latest.json)`).
2. If `n` is none or lower than `m`, or `deferred_ops[]` is non-empty, ask: "Your own install is on update #{n}; the org is now on #{m}. Update your install now? (yes / later)" (`n` none: "Your own install hasn't applied any updates yet; the org is now on #{m}. Update your install now? (yes / later)"). Otherwise say nothing.
3. **yes** → follow `/agent-index-core/api/apply-updates.md` for the admin's member workspace in this session (the admin confirms its plan as any member does). **later** → nothing is written.

When this publish stamped the admin's install (Step 0c or 6j), apply-updates shows "agent-index-core will be updated from {L} to {V}": its Migration 5 keeps the `core_version_before_sync` the stamp recorded (it writes the field only when absent) and Step 3 uses it as the `from_version`.

---

## Directives

### Remote Filesystem Access

All `aifs_*` operations are invoked via the on-demand executor shell wrapper: `bash <project_dir>/mcp-servers/filesystem/aifs-exec.sh <tool_name> '<json_args>'`. Each call runs a fresh Node process, executes one operation, and exits. There is no persistent server or bridge. If the shell wrapper is not found, the exec bundle is missing from the install — surface an error and suggest '@ai:member-bootstrap'. In Cowork, `<project_dir>` resolves to the mounted workspace directory containing `agent-index.json`.

**Addressing.** Every org-config, registry and `/shared` read and write in this task uses the plain path (CLAUDE.md § "Addressing"). `{org-config}` = `/org-config.json`, `{registry}` = `/members-registry.json`, `{shared}` = `/shared`, on every backend.

**Scratch files: `mktemp` only (bug `20260928-8d20ea22-140909-e0a9`).** Stage every remote read (update log, `published-state.json`, org-config, dist manifest) in a directory this run creates with `mktemp -d`, never a fixed `/tmp/<name>` — in Cowork another session's leftover `/tmp/ul.json` can't be overwritten and was parsed as the org's log during a publish. No `2>/dev/null` before the redirect; check the exit status and that the file parses before using it.

### Behavior

This task is the admin's publishing step — the final action after making org-level changes. Treat it as consequential: always present the full draft and require confirmation before writing.

Keep the draft presentation clear and scannable. Admins should be able to verify in seconds that the correct changes are being published.

The summary annotation is valuable context for members who will see these updates weeks later. Encourage the admin to provide one, but don't block on it.

### Constraints

Only org admins may run this task. The admin check in Step 1 is mandatory.

Never invent operations that don't correspond to actual state changes. The diff in Step 3 is strictly mechanical — compare current state to previous state, generate operations for differences, nothing else.

Never modify collection directories or any file outside the documented write surfaces. The documented write surfaces are:

- `/shared/updates/update-log.json`
- `/shared/updates/latest.json`
- `/shared/updates/published-state.json`
- `/shared/bootstrap/member-bootstrap.zip` (when bootstrap regen fires per Step 0c's prerequisite subroutine)
- `/org-config.json` — ONLY these fields, each written by the step named: removal of the retired `binaries` key (6.0), `installed_collections[]` (6a, including `marketplace_id` from 6g, and `source_ref` / `source_commit` / `source_tag` / `source_ref_type` on the core and marketplace entries — finding 89; core 4.3.0 removes a `source_tag` that isn't the current tag, and the record-only publish in Step 3 writes the same fields), `agent_index_version` (6b), `resource_ids` (6f), `marketplaces[]` (6g, only when absent), `org_uuid` (6h, only when absent), `installed_collections[].member_read_grant` (6e, 3.32.0). No other org-config fields are mutated. (3.31.0 — bug `20260924-8d20ea22-015604-f386`: the 3.30.0 list omitted 6f and 6g, the same contradiction shape that silently suppressed the 3.7.1 writeback.)
- `/shared/dist/` (Step 6.5)
- the admin's local `agent-index.json` `version` and `members/{member_hash}/member-index.json` `core_version_before_sync` (regenerate-bootstrap Step 1.1 through Step 0c, and 6j; core 4.3.0)

The pre-3.7.4 Constraints section forbade ALL `org-config.json` writes, contradicting the Step 5 writeback added in 3.7.1 and effectively suppressing it. 3.7.4 corrects this with the precisely-scoped surface list above.

Never auto-publish. The admin must confirm every publish action. The `--dry-run` flag exists for admins who want to preview before committing.

### Edge Cases

If `published-state.json` exists but is malformed: surface the issue. Offer to rebuild from current state (treating everything as new), or halt for manual inspection. Do not silently overwrite a corrupted file without the admin's decision.

If the update log has entries but `published-state.json` is missing (file was deleted but log remains): the log is still valid. Reconstruct the baseline from the last log entry's operations (best-effort) or treat everything as new. Surface this to the admin.

If the admin runs `publish-updates` twice in rapid succession without making any org changes between runs: Step 3 produces no operations. Run the Standing Reconciles (6d–6j), surface "Nothing has changed since the last publish", then Step 7.5 (not on `--dry-run`), and halt. Do not create empty log entries.

If a collection on the remote filesystem has a `collection.json` that cannot be parsed: skip that collection in the diff (no operation, not a `collection-remove`; Step 5 keeps its previous-state entry), surface a notice to the admin, and continue with the remaining collections. Do not block the entire publish on one unreadable collection.

If the admin has made changes to the local project directory but hasn't pushed them to the remote filesystem (e.g., updated CLAUDE.md locally but not uploaded it): the diff will detect the CLAUDE.md hash change based on the local file. This is correct — the admin is responsible for ensuring the remote state is current before publishing. Surface a reminder: "The update instructions reflect your local state. Make sure all changes have been pushed to the remote filesystem before members apply updates."

<!-- AIFS:FILE-END -->

---
name: apply-updates
type: task
version: 4.5.0
collection: agent-index-core
description: Reads pending update instructions from the org remote, merges them into a cohesive update plan, and executes all steps needed to bring the member's local agent-index installation current — including capability upgrades, new collection installs, CLAUDE.md sync, and adapter bundle updates.
stateful: true
produces_artifacts: false
produces_shared_artifacts: false
dependencies:
  skills:
    - org-setup
  tasks: []
external_dependencies:
  - name: Remote filesystem exec bundle
    description: Reads update instructions and collection definitions from the remote filesystem via the on-demand executor (aifs-exec.bundle.js).
reads_from: "/shared/updates/"
writes_to: null
---

<!-- ci025-addressing-exception: this update-path task keeps its id-anchor reads until core 4.4.0, so a member on an older adapter can always run the update that brings the new one (CI-025 technical design §8.3; kept in core 4.3.0, Q4). Remove in core 4.4.0, together with CLAUDE.md's "On an older adapter" paragraph. -->

## About This Task

This is the member-facing half of the update system. When a member says `@ai:update`, this task reads the update log from the remote filesystem, determines what the member hasn't applied yet, merges overlapping instructions into one cohesive plan, and walks the member through applying everything needed to bring their local installation current.

The task handles the full spectrum of update types: infrastructure changes, collection upgrades and installs, CLAUDE.md refreshes, adapter bundle updates, and org config changes. For updates that require member input (like collection upgrades with reset parameters or new collection installs with setup interviews), the task pauses to gather that input before continuing.

Members can be in widely different states of un-updated. One member may be one publish behind; another may have missed six months of publishes. The merge algorithm handles both cases identically — it collapses all pending instructions into the net desired state and builds a single plan to get there.

### Inputs

None required. The task reads the member's update cursor from `member-index.json` and the update log from the remote filesystem to determine what is pending.

Optionally:
- `--dry-run` — show the merged update plan without applying anything
- `--skip-optional` — auto-decline optional items (new collection installs) and only apply required updates (upgrades to already-installed capabilities, CLAUDE.md, adapter)

### Outputs

- Local `member-index.json` — updated with new versions, new entries, and advanced update cursor
- Local installed capability files — upgraded or newly installed definitions, setup responses, manifests
- Local `CLAUDE.md` — replaced if updated
- Local `mcp-servers/filesystem/` — replaced if the adapter bundle is updated (used from the next call; no restart)
- Local `members/{member_hash}/archive/` — capabilities of a collection the org removed, archived (Phase 7)
- Local `pending-update-plan.json` — written if the plan is interrupted (session ended mid-update)

---

## Workflow

### Step 1: Check for Interrupted Update

Before anything else, check for a local `pending-update-plan.json` in `.agent-index/install-state/`. **A plan with `"status": "resolved"` is historical** — a finished run marks it so instead of deleting it (finding 83, Step 6); ignore it and treat it as no pending plan. If an unresolved plan exists:

1. Read the file. It contains a partially completed update plan from a previous session that was interrupted (session ended mid-update).
2. Surface to the member: "You have a pending update that was interrupted last session. Want to pick up where you left off?"
3. On confirmation: skip to Step 5 with the remaining operations from the pending plan. The merge has already been done — just execute what's left.
4. If the member declines: set the pending plan's `status` to `"resolved"` (don't delete it — finding 83) and proceed with Step 2 to compute a fresh plan from the update log. This handles the case where the admin has published new updates since the interruption — the fresh plan will incorporate everything.

If no pending plan exists: proceed to Step 1.5.

---

### Step 1.5: Member-State Self-Heal (standing migrations)

These checks run on EVERY `@ai:update` invocation — even when no entries are pending and even if the member's cursor is current. They are idempotent and exist because schema additions to member-local files otherwise never reach existing members (ensure-cached logic in org-setup/member-bootstrap only runs for new members).

**Order:** Migration 8 runs first, then Migrations 1 to 7 in order. Migration 8 restores `org_config_id`, which Migration 5 and other steps need to read org-config (§ "Remote addressing").

**Migration 8 — restore `org_config_id` (Google Drive; core 4.3.0, finding 142):**

1. **Skip** (silent) unless `agent-index.json` `remote_filesystem.backend` is `gdrive` and `remote_filesystem.connection.org_config_id` is missing or empty. OneDrive needs nothing (its org map records the item id itself).
2. **Find it.** `aifs_stat("/org-config.json")` by plain path (the executor finds it through its org map, or by its drive-root name search limited to the org's drive). If the stat fails: `aifs_search({"scope": "/", "name_contains": "org-config.json", "type": "file", "max_results": 50})`, keep the hits named exactly `org-config.json`, `aifs_stat` each by `id:{hit id}`, and keep those whose `drive_id` is the org's. No candidate, or more than one → couldn't (step 5).
3. **Accept the candidate only if all of these hold:**
   - its stat `drive_id` equals local `remote_filesystem.connection.drive_id`;
   - its content, read by `id:{candidate id}` into a fresh `mktemp` file and parsed, has `remote_filesystem.connection.drive_id` equal to the local `drive_id` (the same identity check session-start Step 2 makes);
   - the org matches this install's: when the member's space `org.json` can be read (`id:{member_folder_id}/org.json`), its `org_uuid` (else `org_id`) equals the candidate's. When it can't (a pre-4.0 space on the org drive has none), the two drive checks above decide.
4. **Write** `org_config_id` into local `agent-index.json` under `remote_filesystem.connection`: compose the full JSON, write it with one shell redirect, read it back, `JSON.parse` it and confirm the field. Say: "Restored your org's settings id on this install (checked against {org_name}'s drive)."
5. **Couldn't:** say "I couldn't find your org's settings file to restore that setting ({reason}). Ask your admin for a fresh install zip; your work isn't affected otherwise." `{reason}` is one of: "the file isn't visible to you", "more than one candidate", "the file found belongs to another drive", "the org it names doesn't match this install". This never blocks the update, and the next `@ai:update` tries again while the field is missing.
6. **`--dry-run`:** steps 2–3 may run (they only read); step 4 writes nothing. The plan gets the line "This install's org settings id is missing; `@ai:update` would restore it (checked against {org_name}'s drive)."

This migration writes only the local `agent-index.json`; it makes no remote write.

**Migration 1 — `member_folder_id` re-cache (3.8.0, reworked 3.9.0):**

Precedence rule: **the member's own handshake file outranks the registry** — the handshake is written by the owner about a folder they own; the registry is an admin-side mirror that may lag until the next publish-updates reconcile (6d).

1. Read local `members/{member_hash}/member-index.json`, the member's handshake file `/shared/members/artifacts/{member_hash}/member-folder.json` (if any), and the member's entry in `/members-registry.json`.
2. **If a handshake exists:** its `member_folder_id` is authoritative. If local differs, write the handshake value into `member-index.json` ("✓ Refreshed your member folder ID."). Ignore the registry here — never overwrite local with a registry value that contradicts the handshake (the registry is stale until reconcile).
   - **2a. Catch up after a move made on another computer (core 4.3.0).** If the handshake has a `move` record **and** either the local value step 2 just replaced equals the handshake's `previous_folder_id` (this install was behind the move) or local `members/{member_hash}/state/space-move/status.json` has `catch_up_due: true` (member-bootstrap's Guard 0 re-cached it): first read `id:{previous_folder_id}/org.json` (on OneDrive `id:{drive_id}:{previous_folder_id}/org.json`, `drive_id` from local `agent-index.json`); if it names another org (another `org_uuid`, or another `org_id`), copy nothing and skip the rest of 2a. Otherwise fetch the move script and run it (§ "Running the move script") with `mode: "catch-up"`, `phase: "other_install"` until it returns `ok` or `stopped`. When it returns `ok`, say "This computer now uses your new private space. {n} items created here after the move were carried over to it." ({n} = `summary.carried`, this run's count), or "Nothing needed carrying over." when it is 0. When `summary.conflict_copies` is above 0, add: "{c} files had been changed in both places since the move, so I kept both: your new space's version is unchanged, and this computer's version is saved beside it as a conflict copy: {names}. Compare them and keep what you want." ({names} from `member_lines`), and show the other `member_lines`. When 2a completes (`ok`), re-read local `status.json` (the script just wrote it): only if it says `"post_switch_catch_up": "done"` **and** the result's `summary.not_carried` is 0, clear `catch_up_due` (read it, change only that key, write the whole file once, read it back and parse it), the same rule as Migration 2 item 2. A catch-up that left items not carried over keeps it set; it runs again on the next `@ai:update`. An `ok` result with a non-empty `summary.pointer_scan_failed` (shared folders it couldn't check for links): show `member_lines` and ask Step 4.5 item 8's "I couldn't check {paths} for links to your old space..." question; go on -> run this `catch-up` again with `accept_unscanned: true` (then the `status.json` check above again); try later -> carry on. A `stopped` result with `reason: "switch_in_progress"` means the move's switch isn't finished: leave `catch_up_due` set and say nothing here; Migration 2 item 1 finishes the switch, and item 2 then runs the post-switch catch-up. Any other `stopped` result: say why in one line and carry on with the update. 2a runs on an adapter older than gdrive 2.13.0 / onedrive 2.9.0 too (the script carries files there, and says when it couldn't check who had access to a new item).
   - **2b.** Without a `move` record, step 2 only re-caches, whatever `previous_folder_id` says (a 3.9.0 copy, or Migration 7's switch to this org's own space).
   - Because Migration 1 runs before Migration 2, an install that was re-cached here is not offered a second move.
   - **`--dry-run`:** step 2 doesn't write `member-index.json` (it says "would refresh your member folder ID" instead) and 2a doesn't run. When 2a would run, the plan gets the line "This computer would switch to your moved private space and carry over anything created here since the move."
3. **If no handshake exists** (pre-3.9.0 state): a registry value that differs from local may be cached locally as a stopgap, but Migration 2 below will run anyway (no handshake → ensure-my-drive-space) and supersede it in the same invocation.
4. If all three lack it: proceed — Migration 2 handles creation.

**Migration 2 — the member's private space: create it, find one on the org drive, finish a move (introduced core 3.9.0; reworked core 4.3.0):**

Every existing private space on the org's Shared Drive (OneDrive: the org's SharePoint document library) is kept where it is and offered the move to the member's own My Drive (OneDrive: their own OneDrive) in Step 4.5. Nothing is copied out of the org drive here. In order:

0. **When to run the move script at all** (a member who never moved pays nothing). Fetch the move script and run its `status` mode (§ "Running the move script") only if one of these holds: `members/{member_hash}/state/space-move/target.json` exists; item 4's trigger fires (the recorded space is on the org drive; make item 4's check first); or the handshake read in Migration 1 has a `move` record and local `state/space-move/status.json` doesn't say `"post_switch_catch_up": "done"`. Otherwise skip items 1–2.
1. **An unfinished switch is finished first.** Run `status` (a few stats and reads). **A copy left by an earlier attempt** (a concurrent start can leave a second new space with its own record): if the handshake read in Migration 1 has a `move` record and `status` reports a `summary.new_folder_id` other than the handshake's `member_folder_id`, never offer to finish that record: say "There's an unfinished copy of your private space from an earlier attempt that didn't complete; your move is done. Tell your admin so they can remove the extra copy.", skip the rest of this item and item 2, and carry on. If `status` reports `summary.abandoned_new_folder_id` (it found the handshake's own record and returns that one), say the same line, then go on with this item and item 2 as usual. If it returns `state: "switching"`:
   - If the installed adapter is below gdrive 2.13.0 / onedrive 2.9.0 (`mcp-servers/filesystem/adapter.json` `name` and `version`, compared numerically one component at a time; an unreadable `adapter.json` counts as below), don't resume. Say "Your space move is unfinished; once your adapter is updated, `@ai:update` will finish it." and go on to item 3.
   - Otherwise ask, when `status` `summary.switch_step` is `catch_up` or `rescan` and `summary.shared_writes_started` is not true: "Your space move stopped just before switching you over; nothing has changed for your links yet. Finish it now? (yes / not now)"; at any later step, or whenever `summary.shared_writes_started` is true (some links were already updated): "Your space move stopped while I was updating your org's links: some now open your new space, some your old one. Both are intact. Let's finish it now so they all point to the same place. (yes / not now)". **Yes** → run `switch` until it returns `ok` (re-invoking with `continue: true` after `partial`), then show Step 4.5 item 9's Done message; on `stopped`, handle it as Step 4.5 item 8 (for `regrant_needed`, or `regrant_incomplete` answered yes, run Step 4.5 items 6–8 now; for `sharing_extra`, show `member_lines` and don't switch; for `detail: "pointer_scan_failed"`, or an `ok` with a non-empty `summary.pointer_scan_failed`, show `member_lines` and ask item 8's "I couldn't check {paths} for links to your old space..." question: go on -> after the `stopped` switch, run `switch` again with `accept_unscanned: true`; after an `ok` switch, run `catch-up` with `phase: "post_switch"` and `accept_unscanned: true` instead (a switched record's `switch` returns at once); try later -> carry on with the update). Then continue the update. **Not now** → carry on; it is asked again on the next `@ai:update`.
   This is asked here, before the plan, because an unfinished switch is offered first. The move offer itself comes after the plan (Step 4.5).
2. **Post-switch catch-up on the install that moved.** Skip this item when Migration 1 2a's catch-up returned `ok` this run. If item 1 ran `switch` in this run, re-read the handshake and `member-index.json` first (the switch wrote both). If the handshake has a `move` record, its `member_folder_id` equals local `member_folder_id`, and either local `status.json` doesn't say `"post_switch_catch_up": "done"` or `status` reports `"post_switch_catch_up": "pending"` (the progress record decides whenever it says pending): when it is `"pending"`, run `catch-up` with `phase: "post_switch"` until `ok` (no question). Say "{n} files were added or changed in your old space after the move (for example by people you share with); I've carried them over to your new space." ({n} = `summary.carried`, this run's count; nothing when it is 0), plus the conflict-copy sentence of Migration 1 2a when `summary.conflict_copies` is above 0, and the other `member_lines`. When it returns `ok`, re-read local `status.json` (the script just wrote it): if it says `"post_switch_catch_up": "done"` **and** the result's `summary.not_carried` is 0, also clear `catch_up_due` in `status.json` (as 2a does). A post-switch catch-up that comes back with items not carried over (`summary.not_carried` above 0) or left pending (a failed stat; `post_switch_catch_up` not `done`) doesn't clear it; it runs again on the next `@ai:update`. When its `ok` result has a non-empty `summary.pointer_scan_failed` (shared folders it couldn't check for links), show `member_lines` and ask Step 4.5 item 8's "I couldn't check {paths} for links to your old space..." question: go on -> run `catch-up` with `phase: "post_switch"` again with `accept_unscanned: true` (then the `status.json` check above again); try later -> carry on (the next update scans again). On `stopped`, say why in one line (§ "Running the move script") and carry on.
3. **Existing trigger.** If local `member-index.json` has no `member_folder_id`, or the handshake `/shared/members/artifacts/{member_hash}/member-folder.json` doesn't exist: run the **ensure-my-drive-space subroutine** (canonical definition: `member-bootstrap.md` Step 5). From core 4.3.0 its guards make it create a space only for a member who has none: a recorded space on the org drive is kept (no copy, no new space, no handshake; Guard A), so is the recorded space while a move is unfinished (Guard B), and a move finished on another computer is never undone (Guard 0). Show its message (for example "✓ Your private member space is now in your own My Drive.", or Guard A's "Your private space is on your org's Shared Drive. `@ai:update` will offer to move it to your own My Drive.").
4. **New trigger: the recorded space is on the org drive.** Take local `member_folder_id`, else the handshake's, else the registry entry's, and check it:
   - **Google Drive:** `aifs_stat("id:{folder_id}")`; on the org drive if its `drive_id` equals local `agent-index.json` `remote_filesystem.connection.drive_id`. A stat result with no `drive_id` key (an adapter older than 2.11.4) means "can't tell".
   - **OneDrive:** `aifs_stat("id:{drive_id}:{folder_id}")` (`drive_id` = the org's): found → on the org drive; `FILE_NOT_FOUND` / `PATH_NOT_FOUND` → not on it. Never a bare `id:` for this check (it would look in the member's own OneDrive first).
   - Any other error, including `ACCESS_DENIED` → not on the org drive.
   If item 1 ran `switch` this run, check the `member_folder_id` re-read in item 2, not item 0's earlier result. On `--dry-run`, when Migration 1 step 2 would have re-cached, check the handshake's `member_folder_id` instead of local.
   On the org drive → set `space_move = {old_folder_id: <that id>, unfinished: <the state status returned, if any>}` for Steps 4 and 4.5. Not on it, or can't tell → nothing.
5. **Adapter gate.** If `space_move` is set and the installed adapter is below gdrive 2.13.0 / onedrive 2.9.0 (as in item 1): no offer. Mark `space_move.adapter_too_old`; Step 4.5 says instead "Your private agent-index space is on your org's Shared Drive. Once your filesystem adapter is updated, `@ai:update` will offer to move it to your own My Drive." If this run's plan installs a new enough adapter, it adds "(this update installs it, so your next `@ai:update` will offer the move)".

Items 1–2 write only to the member's own spaces, the handshake, the move report and (when re-pointing) the member's own pointer files in the org's shared indexes (§ "Constraints"). Never block the update on a failure here: surface it and continue. **`--dry-run`:** items 1–3 don't run (item 0's `status`, read-only, still runs to choose the plan line); the plan says "`@ai:update` would finish your unfinished space move", or "`@ai:update` would carry over what changed in your old space since the move", or "`@ai:update` would set up your private space", as applies. Item 4's check (read-only) still runs, for Step 4's line.

The admin's next `@ai:publish-updates` copies handshakes into the registry and reports where each member's space is (6d).

**Migration 3 — raw-URL normalization (introduced core 3.9.1, closes finding F7 / bug `20260604-8d20ea22-144009-20c2`):**

The fetch layer strips query params on `refs/heads/main` raw.githubusercontent URLs and serves long-stale cached bytes (observed: a weeks-old directory served despite the cache-buster — which silently breaks directory SHA verification). The `/main/` short-form is cache-correct.

1. Read local `agent-index.json`. For each of the known URL fields (`marketplace_directory_url`, `filesystem_adapter_directory_url`, `infrastructure_directory_url`, `core_version_url`, `marketplace_version_url`), if the value contains `raw.githubusercontent.com` AND `/refs/heads/main/`, rewrite that segment to `/main/`.
2. If any field changed: write `agent-index.json` back and surface one line: "✓ Normalized {n} directory URL(s) (one-time migration)." Otherwise silent.
3. Never touch non-raw URLs (`*_repo_url`, `log_collector_url`, zip URLs in directories).

**Migration 4 — collection-access backfill (introduced core 3.10.1; ADMIN-GATED self-heal; closes bugs cr01 `20260608-8d20ea22-160001-cr01` and the discovery half of cr02 `20260608-8d20ea22-160002-cr02`):**

Post-3.9.0, non-admin members are not Drive members and reach a collection's code dir only if it is (a) directly shared with them (all@ reader) and (b) addressable by a stored `folder_id`. Collections installed before 3.10.1 have neither captured. This migration backfills both. It requires Manager/owner rights, so it runs **only when the member applying updates is an org admin** (check `org-config.json` `admins[]` for the local `member_hash`); non-admins skip it silently (they benefit once an admin has run it).

1. If the local member is NOT in `org-config.json` `admins[]`: skip Migration 4 entirely (silent).
2. Read `org-config.json` → `installed_collections[]` (status `installed`). For each collection `C`:
   - **folder_id capture:** if `C.folder_id` is absent/empty, `aifs_stat("/{C.name}")` to resolve its Drive ID. If resolved, stage `C.folder_id = <id>` for a single revision-aware `org-config.json` write at the end. If `/{C.name}` can't be stat'd (not yet on remote / ambiguous), note and skip that collection's capture.
   - **reader-grant check:** `aifs_get_permissions` on `id:{C.folder_id}` when a folder_id is known (stored or captured this run), else `/{C.name}`. **On OneDrive always use `/{C.name}`** — for this read and for the share row's `resource` — because a bare `id:` there resolves against the admin's own drive, not the org's site drive (finding 63). If `{all_members_group}` already holds `reader` (directly or inherited) and `C.member_read_grant` is `"pending"`, stage `member_read_grant: "granted"`. If it lacks `reader`, add a change `{op:"share", resource: "id:{C.folder_id}" (gdrive, whenever a folder_id is known; else, and always on OneDrive, "/{C.name}"), recipient: "{all_members_group}", role: "reader", reason: "Members need read to load {C.name} capabilities", source: "org_config"}` to one list.
3. **Apply:** if any reader grants are needed, follow `/agent-index-core/internal/permission-changes.md` ONCE with that list (`calling_task: "apply-updates"`, `confirmer: "admin"`, purpose "Let all members read installed collections"). The admin sees and confirms every missing grant in one table. For each collection whose row ends `applied` or `skipped_noop`, stage `member_read_grant: "granted"`; leave the others `"pending"` (verified-outcome gate). Then, if any folder_id or `member_read_grant` was staged, write `org-config.json` once (revision-aware, `if_revision`). Do not write a pointer/scope; these are infrastructure grants.
4. Surface a one-line summary: "✓ Backfilled collection access: {n} folder_id(s) captured, {m} read grant(s) provisioned{, k pending}." Idempotent: on a fully-backfilled org this migration is a no-op (every collection has folder_id and the grant).
5. Never block the update on a backfill failure — surface what couldn't be done and continue; the next admin update retries.

**Migration 5 — `agent_index_version` field sync (introduced core 3.22.1; direction corrected in 3.22.3, `migration5wrongdir`):**

`agent-index.json` `version` and `member-index.json` `agent_index_version` both record the installed core version and can drift apart (observed: 3.21.0 vs 3.20.0). It's informational, but drift confuses `check-updates`-style reporting. **The authoritative source is NOT either local field** — the 3.22.1 version of this migration copied `agent-index.json.version` → member-index, which is **backwards on a fresh org**: create-org sets member-index correctly from `collection.json` (e.g. 3.22.2) while `agent-index.json.version` was born stale at the template's 3.1.1 (the `createorgversionstale` bug, fixed in create-org 3.9.1 but still present on orgs created before that). Copying the stale field would have **downgraded the correct one**. So reconcile to the org's authority instead:

**Skip this migration while `member-index.json` `deferred_ops[]` holds a `core-update`** (CI-025 finding 119): the install isn't on the org's core version yet, so the local fields must keep the installed one until that update applies.

0. **Remember the installed core version first (`m5beforemerge`, core 4.0.0 live test).** Migration 5 runs before the core files are updated, so after it the local field already shows the target and the plan would read "4.0.0 → 4.0.0". Before this migration raises either field, store the current local `agent-index.json` `version` in `member-index.json` as **`core_version_before_sync`** — only if that field is absent (a run that stopped before Phase 1 keeps the original value). Step 3 uses it as the core-update `from_version`; Phase 1 removes it once the core files are updated, and Step 6 removes it if the run had no core-update.
1. Read **`org-config.json` `agent_index_version`** (the org's authoritative installed core version — set by create-org, advanced by publish-updates) via `aifs_read` (gdrive `id:{org_config_id}`, OneDrive `/org-config.json`; see "Remote addressing" under Directives), staged in a fresh `mktemp` file and checked before use ("Scratch files" under Directives). Also read local `agent-index.json` `version` and `member-index.json` `agent_index_version`.
2. **Never downgrade (bug `20260928-8d20ea22-140909-e0a9`).** If the org-config value is *lower* than either local field, don't write anything: a stale or foreign org-config read (e.g. a leftover `/tmp/oc.json` from another session) looks exactly like this. Re-read org-config into a fresh `mktemp` file, check its `org_id` is this org's and its size matches `aifs_stat`; if it is still lower, leave both fields as they are and surface "Your org's record says core {org value}, but this install shows {local value}; not lowering it. Tell your admin if this persists." Continue the update.
   If `org-config.agent_index_version` is present, not lower than either local field, and **either** local field differs from it, set **both** `agent-index.json.version` AND `member-index.json.agent_index_version` to the org-config value (verify-after-write each). Surface one line: "✓ Synced local version fields to org core version {version}." Otherwise silent.
3. If `org-config.json` can't be read (offline/transient), do **nothing** — never reconcile two local fields against each other (that's the `migration5wrongdir` footgun: it can't tell which is stale). Skip and retry next run.
4. Idempotent no-op once all three agree. Never block the update on failure.
5. **Channel mirror (core 3.32.0).** Also copy org-config `distribution_channel` (null if absent) into local `agent-index.json` `distribution_channel` when they differ. It's display-only for members (session-start's banner; members never clone). Surface "✓ This org runs distribution channel {name}" only when it changes.

**Migration 6 — `layoutdrift`: remove stale unqualified install-dir duplicates (introduced core 3.28.0, closes `layoutdrift`).**

`instdir` (core 3.27.0) moved local capability installs to the collection-qualified path `members/{hash}/installed/{collection}/{type}/{name}/`, but the migration that wrote the new layout did not always remove the OLD unqualified `installed/{type}/{name}/` copy -- leaving a member with two copies of the same capability and ambiguity about which one runs. This migration removes the stale duplicate under a hard guardrail: **never delete an unqualified dir until the superseding collection-qualified copy is positively confirmed present and complete.** This is the only member-local migration that DELETES files, so the confirmation is mandatory.

1. Enumerate legacy unqualified dirs: `members/{hash}/installed/{type}/{name}/` where `{type}` is `tasks`/`skills` (or the singular `task`/`skill` some older installs used) and the path sits directly under `installed/` (exactly two segments below it, i.e. NOT under a `{collection}` segment). If none exist, this migration is a silent no-op.
2. Resolve each legacy dir's owning collection from `member-index.json` (the installed-capability record carries `collection` as of `instdir`). If it cannot be resolved, **leave the dir in place** and surface one line ("could not resolve the collection for legacy install {type}/{name}; left untouched -- report to your admin"). Never guess a collection.
3. **Positively confirm the superseding copy** before any deletion: `installed/{collection}/{type}/{name}/` MUST exist AND contain the same capability definition file(s) the legacy dir holds, each non-empty (the `{name}.md` and any `*-manifest.json` present, byte-count > 0, same file set). Only if this passes:
4. Remove the legacy unqualified dir and **log each deletion**: "OK removed stale duplicate install {type}/{name} (superseded by {collection}/{type}/{name})". If the superseding copy is absent or incomplete, **do NOT delete** -- surface it so this same `@ai:update` re-materializes the qualified copy first; the deletion then runs safely on the next pass. Idempotent; must not block the update on failure.

(org-setup writes the collection-qualified layout directly on a fresh org, so no drift originates there; this upgrade-path migration is where legacy duplicates are reconciled.)

**Migration 7 — the private space belongs to this org (`privatespacecrossorg`, core 4.0.0 live test findings 9/40).** Before core 4.0.0 every org named the member space `Agent-Index-Private`, so a person in two orgs could end up with one folder used by both. Spaces are now identified by org-config `org_uuid` (`member-bootstrap.md` Step 5, item 0). The local `member_folder_id` is this org's own record, so start from it:
1. Read `id:{member_folder_id}/org.json`. If it names this org's `org_uuid`: done (silent).
2. If `org.json` is missing, or names this org's `org_id` without an `org_uuid` (tagged by an earlier 4.0.0 build), and the folder is outside the org's Shared Drive (`aifs_stat` `drive_id` null or a different drive; **if the stat result has no `drive_id` key, the installed adapter predates gdrive 2.11.4 — skip, and the next `@ai:update` (after Phase 3 installs the new adapter) tags it**): tag it — write `org.json` `{"org_uuid", "org_id", "org_name", "tagged"}`. The folder keeps its name (there's no rename, and nothing finds the space by name). Silent. If org-config has no `org_uuid` yet, skip; the next run tags it.
   **Space older than the org (finding 68).** Before tagging, compare the folder's creation date (the `created` field of the `aifs_stat` above) with org-config `created`. If the folder is older, still tag it — it is the space this org has on record for the member — but add one line: "Your private space ({folder name}) was created on {date}, before this org existed ({org created date}), so it may also hold files from another agent-index org." Skip the comparison if either date is missing.
3. If `org.json` names a **different** org (another `org_uuid`, or another `org_id`): the folder belongs to that org. Run the ensure-my-drive-space subroutine, which creates this org's own `Agent-Index-Private-{org_uuid}`, writes the handshake and updates `member_folder_id`. Don't move any content. Surface: "Your private space was being used by another agent-index org ({other org_name}). This org now has its own private space; your earlier private items stay where they were."
Never block the update on failure; surface and continue.

Future member-local schema migrations append here as numbered entries; each must be idempotent and must not block the update on failure.

---

### Step 1.6: Remove the retired permission helper (core 4.0.0; standing, runs on EVERY invocation)

Core 4.0.0 removed the permission-change helper (the `agent-index-show-plan` binary and its `agent-index` URL handler). Every permission change goes through `/agent-index-core/internal/permission-changes.md`; nothing installs, updates, or uses the helper any more. This step removes what an older install left behind. It is idempotent and a cheap no-op when there is nothing to remove.

1. **Decide whether to run.** Run the removal when EITHER `<install_root>/mcp-servers/permission-helper-go/` exists, OR local `member-index.json` has no `"helper_removed": true` marker. The marker check covers the URL handler: on Windows it lives in the registry (`HKCU\Software\Classes\agent-index`), which the agent can't see, so a member who ever had the helper is cleaned up once even if the folder is already gone. If the folder is absent and the marker is set, skip items 2–7 silently (item 8 still checks for the retired skill's entry). Workspaces created by core 4.0.0 or later start with the marker set (create-org Step 13, member-bootstrap), so they never see this step.
2. **Old Node helper folder.** If `<install_root>/mcp-servers/permission-helper/` exists (the Node helper retired in 3.7.4), delete it directly; it is a plain local folder. If the delete fails, note it and continue.
3. **Put the removal script where the member's machine can run it (`uninstallscriptmissing`, core 4.0.0 live test finding 35).** Step 1.6 runs before Phase 1, and a member install has no local `agent-index-core/lib/` at all (only an admin's clone does). So: if `<install_root>/agent-index-core/lib/uninstall/remove-permission-helper.{ps1,sh}` exists locally, use it as `<script_dir>`. Otherwise read both scripts from the org's core through its read base (gdrive `id:{core folder_id}/lib/uninstall/remove-permission-helper.ps1` and `.sh`, `folder_id` from org-config `installed_collections[]`; OneDrive `/agent-index-core/lib/uninstall/...`), write them byte-exact (LF-normalized) to `<install_root>/.agent-index/tmp/uninstall/`, and use that as `<script_dir>`. Read the script before handing it over; it only removes the handler key, the `mcp-servers/permission-helper-go` folder and the binary under `%LOCALAPPDATA%\Agent-Index\bin` (or the macOS/Linux equivalents).
4. **Surface the native removal command.** The handler and binary are host-side, so the member runs one command on their own machine (in Cowork the agent is in a Linux sandbox and can't run it for them; outside Cowork, run it directly if the shell is host-native). Use the host path of `<script_dir>`:
   - Windows: `powershell -ExecutionPolicy Bypass -File "<script_dir>\remove-permission-helper.ps1" -InstallRoot "<install_root>"`
   - macOS / Linux: `bash "<script_dir>/remove-permission-helper.sh" "<install_root>"`

   Say in one line why: "This removes the old permission helper, which agent-index no longer uses, and archives its retired skill from your workspace." (The second half is item 8.)
5. **Read the result.** The script prints one JSON line `{handler_removed, binary_removed, stray_ext_removed, errors[]}` and exits 0 (everything removed, or nothing to remove) or 1 (partial). Ask the member to paste it, or read it if the agent ran the command.
6. **On success** (exit 0, `errors` empty): set `"helper_removed": true` in `member-index.json` and delete `<install_root>/.agent-index/tmp/uninstall/` if this run created it. One summary line, e.g. "✓ Removed the retired permission helper."
7. **On failure** (exit 1, non-empty `errors`, or the member can't run it): do NOT fail the update and do NOT set the marker. Say: "The old permission helper couldn't be fully removed; it's unused and safe to leave." Repeat the manual command from item 4 and continue. The next `@ai:update` offers it again until it succeeds.
8. **Archive the retired skill's entry (`helperorphan`, finding 69).** Independently of items 1–7 and of the script's result: if `member-index.json` has an installed skill named `permission-change-helper` (any `collection`, normally `agent-index-core`), remove that entry and move its folders — whichever exist of `members/{member_hash}/installed/agent-index-core/skills/permission-change-helper/` (or `skill/`), the unqualified `installed/permission-change-helper/` or `installed/skills/permission-change-helper/`, and the pre-3.6 `members/{member_hash}/skills/permission-change-helper/` — to `members/{member_hash}/archive/{YYYYMMDDTHHMMSSZ}-permission-change-helper/` (archive, never delete). Also drop its `routing.json` mappings (`source: collection-default`; switch customized ones to `active: false`). This is part of the helper removal announced in item 4, so it needs no separate confirmation; it is reported in the Step 4 plan as "Archived the retired permission-change-helper skill." Without it the orphaned entry made the `agent-index-core` manifest sync fail on every run and stay at 3.x (ms_prod_10). Idempotent: no entry, nothing to do.

Proceed to Step 1.7.

### Step 1.7: Routing cleanup (standing, runs on EVERY invocation; finding 98)

Remove default phrases for capabilities the member never installed. Before the installed-only rule (finding 90), the trigger merge added every trigger a collection declared, so older `routing.json` files hold `collection-default` rows for capabilities the member doesn't have (member.three: `view-bugs`, `forward-bug`). They can't route (CLAUDE.md § "Routing rules"), but "show my phrases" lists them.

This step is local only: it compares `members/{member_hash}/profile/routing.json` with `member-index.json` and makes no remote calls. If `routing.json` doesn't exist, skip it (the file is built in Phase 5 or, with nothing pending, in Step 2). If `routing.json` exists but can't be parsed, skip this step and never rewrite the file (as in `session-start` Step 1.5 and `preferences-management`): rewriting it would discard the member's customizations.

- Remove every mapping with `source: "collection-default"` whose `collection` is not `agent-index-core` or `agent-index-marketplace` and whose `capability` has no installed entry in `member-index.json` with that `name` and `collection`.
- Never touch a `member-custom` mapping. A default the member switched off or changed is already `member-custom` (`preferences-management`), so this never removes a recorded choice.
- If anything was removed, write the file and add one line to the Step 4 plan (or the up-to-date message): "Removed {n} routing phrases for capabilities you don't have installed." Otherwise write nothing and say nothing.

**When it writes (intended).** Like Step 1.6 item 8, this step writes before the Step 4 plan is confirmed, and on `--dry-run` too. That is deliberate: it only removes phrases that can't route, it never touches a member-custom phrase, and it is idempotent, so it needs no confirmation. The plan reports what was removed.

Proceed to Step 2.

---

### Step 2: Read Update Log and Determine Pending Entries

Read the member's `member-index.json` from the local filesystem. Extract `last_applied_update`. This is the cursor — a string ID (e.g., `"004"`) representing the last update entry the member successfully applied. If `last_applied_update` is null or absent, the member has never applied an update.

Read the update log via `aifs_read("id:{resource_ids.shared_root}/updates/update-log.json")` (path `/shared/updates/update-log.json` as the fallback; on OneDrive the path first; see "Remote addressing" under Directives). Stage it in a fresh `mktemp` file and check the read succeeded before parsing ("Scratch files" under Directives).

If the file does not exist: if `routing.json` is missing, run Phase 5 first (it doesn't depend on the update log); on `--dry-run`, don't run it and say "routing.json is missing; `@ai:update` will create it." Then surface "No update instructions have been published for your org yet. Your admin can publish updates by running '@ai:publish-updates'." Halt.

If the file exists: parse the `entries` array. Filter to entries whose `id` is greater than `last_applied_update` (using string comparison on zero-padded IDs, which preserves numeric ordering). If `last_applied_update` is null, all entries are pending.

**Baseline entries:** create-org seeds entry `000` with `type: "baseline"` and no operations (core 3.32.0). It changes nothing; when it's pending, count it as applied and move the cursor past it. A member whose only pending entry is `000` is up to date.

**Deferred operations (core 4.2.0, CI-025) — check these before deciding the member is up to date:** if `member-index.json` has a non-empty `deferred_ops[]` (operations an earlier run held back because they needed a newer adapter; see Phase 0a), add those operations to this run's plan ahead of the new entries' operations, even when no new entries are pending; if the same `entry_id`, operation `type` and (for collection operations) `collection` also appears among the pending entries, keep one. They go through Phase 0a again, are applied by the same phases, and are removed from `deferred_ops` once applied, declined (Phase 6 step 2, including the automatic decline on `--skip-optional`), or dropped by the Step 3 merge (replaced by a later operation for the same target, cancelled, or superseded by a remove), or not applicable (a `collection-update` for a collection the member has no capabilities installed from, which Phase 4 skips). A deferred item whose operation the merge replaced leaves `deferred_ops` when the replacing operation is applied, declined, deferred again (stored under its own `entry_id`) or itself dropped by the merge (cancelled or superseded by a remove), so an older version never comes back on its own. On `--dry-run`, leave `deferred_ops` unchanged. A member with deferred operations is not "up to date", so the halt below doesn't apply to them.

If no entries are pending (the member's cursor matches or exceeds the latest entry) and `deferred_ops` is empty: **before saying so, cross-check the log against `/shared/updates/latest.json`** (same addressing as the log). If `latest_id` is higher than the log's last entry `id`, or higher than the cursor, the log read is stale or wrong — don't conclude "up to date": re-read the log into a fresh `mktemp` file and recheck; if it still disagrees, stop and say "The update log I read ends at #{last id} but your org's latest update is #{latest_id}; not applying anything. Try again in a moment." (bug `20260928-8d20ea22-140909-e0a9`: a stale `/tmp/ul.json` from another session ended at #076 while the real log ended at #079). Only when they agree: if `routing.json` is missing, run Phase 5 now (nothing pending is exactly the case where it would otherwise never be built; session-start and `preferences-management` both tell the member that `@ai:update` creates it); on `--dry-run`, don't run it and say "routing.json is missing; `@ai:update` will create it." Then remove `core_version_before_sync` from `member-index.json` if it's there (Migration 5 may have stored it this run; with nothing to apply, Step 6 never runs to clear it, finding 123).

**Nothing pending, but something to offer (core 4.3.0).** Before saying "You're up to date", check two things (read org-config as Migration 5 does, and `/shared/updates/published-state.json` with the same addressing as the update log; stage each in a fresh `mktemp` file and check it parses):
- **The org's adapter is newer than this install's** (not on `--skip-optional`) (Step 3's rule "The org's published adapter is newer than this install's").
- **A removal to finish** (Phase 7's retry rule): a collection whose org-config entry has `status: "removed"`, that `published-state.json` `installed_collections[]` no longer lists, and from which the member still has `member-index.json` entries. If `published-state.json` can't be read or parsed, treat every removal as not yet published: remove nothing and show no line for it.

If either holds, show a plan in Step 4's format holding just those lines: the Phase 7 removal line and its dependency lines under "Required updates", as Step 4 does, the adapter line under "Optional", and Step 4's private-space line when its conditions hold (Step 4.5 follows in the same run). On `--dry-run`, show it and halt. Declined → "Not now." and halt; nothing records a decline, so the next `@ai:update` offers it again. When the only update line is the optional adapter, "no" to it is not a decline of the plan: run Step 4.5 when `space_move` is set. On confirmation, run Phase 7 for the removals, then Phase 3 for the adapter when the member said yes to it (not on `--skip-optional`; without Phase 3 steps 6 and 8: no pending-plan file, and no later phase runs), then Step 4.5 when `space_move` is set. In this plan there is **no `target_cursor`**: the cursor is unchanged. Finish with the completion lines instead of "You're up to date": after an adapter install, run Step 6 for them (it writes no `last_applied_update` and has no "You're now current through" line); after removals only, say Phase 7's done line(s) and don't run Step 6; when neither ran (the adapter was declined and there were no removals), say "You're up to date. No pending updates." Halt.

Otherwise, if Migration 2 set `space_move`, run Step 4.5 (the private-space move offer) now, so a member with nothing pending is still offered the move; on `--dry-run` say "Your private space is on your org's Shared Drive. `@ai:update` will offer to move it to your own My Drive." instead. Then surface "You're up to date. No pending updates." and halt.

Collect all pending entries in chronological order (by `id`). Proceed to Step 3.


**On success:** Proceed to Step 3.

---

### Step 3: Merge Pending Entries into a Net Update Plan

The merge algorithm collapses all pending update entries into a single set of operations representing the net desired end state. Members should never replay intermediate states — they jump directly from their current state to the target state.

**Initialize an empty merged plan** with these target buckets:

- `core_update` — null or a single operation
- `marketplace_update` — null or a single operation
- `claude_md_update` — null or a single operation
- `adapter_bundle_update` — null or a single operation
- `collection_updates` — map of collection name → single operation
- `collection_installs` — map of collection name → single operation
- `collection_removes` — map of collection name → single operation
- `org_config_updates` — array of change descriptions (accumulated, not deduplicated — org config changes don't supersede each other cleanly)

**Commit-carrying operations (core 3.32.0, distribution channels).** An operation that carries `ref`/`commit` (published by a channel org, or on a channel switch) is a real change **even when its `target_version` equals the member's installed version**, or is lower (a move back to released code). Never drop it as "already at that version". Apply it like any update of its type; Step 6 records the applied commit in `member-index.json` `applied_commits`. Latest-supersedes merging works as usual: the latest entry's commit wins.

**Entries with no `operations[]` (`flatupdateentry`, finding 27).** `upgrade-collection` before marketplace 2.22.1 wrote entries with the operation fields at entry level (`type: "collection-update"`, `collection`, `target_version`, `ref`/`commit`) and no `operations[]`. Treat such an entry as one operation built from those fields. A flat entry is a real change; never skip it as empty.

**Walk each pending entry chronologically** and apply its operations to the merged plan:

For each operation in the entry:

**`core-update`:** Replace the existing `core_update` with this operation. If a previous `core-update` existed in the merged plan, the new one supersedes it (the latest `target_version` is the only one that matters). Set `from_version` to `member-index.json` `core_version_before_sync` when present (recorded by Migration 5 step 0, before it synced the version fields), else the local `agent-index.json` `version` — never the operation's `from_version` field. A `core-update` that comes from `deferred_ops` uses the `from_version` stored in its deferred item (Phase 0a step 3), and so does a newer entry's `core-update` that supersedes it (finding 124): the install is still on that version.

**`marketplace-update`:** Same logic as `core-update` — latest supersedes.

**`collection-update`:** If the collection already has an entry in `collection_updates`, replace it — latest version wins. Always set `from_version` to the member's currently installed version of that collection (from `member-index.json` capability entries), not from the operation's `from_version`. If the collection also appears in `collection_installs` (it was newly installed in an earlier pending entry and then upgraded in a later one), merge: update the install operation's `version` to the latest and drop the update operation.

**`collection-install`:** Add to `collection_installs`. If a later entry has a `collection-remove` for the same collection, both cancel out — remove from both maps. If a later entry has a `collection-update` for the same collection, update the install's version to the latest. **Removed, then installed again (core 4.3.0, D9):** if the collection is already in `collection_removes` (an earlier pending entry removed it, and the admin brought it back), drop the removal. If the member still has capabilities from it (`member-index.json`), turn this install into a `collection-update` to the install's `version` (in `collection_updates`, `from_version` as above), so nothing is archived; otherwise keep the `collection-install`.

**`collection-remove`:** Add to `collection_removes`. If the collection exists in `collection_installs` (installed and then removed within the pending window), both cancel out. If the collection exists in `collection_updates`, drop the update — a removal supersedes an upgrade.

**`claude-md-update`:** Replace the existing `claude_md_update`. Multiple CLAUDE.md changes collapse to a single "pull the current version" operation.

**`adapter-bundle-update`:** Replace the existing `adapter_bundle_update`. Latest version wins. Set `from_version` to the member's currently installed adapter version (from local `adapter.json`).

**`org-config-update`:** Append the `changes` array entries to `org_config_updates`. These are informational and don't need deduplication — the member benefits from seeing the full history of what changed.

**`provider-register` / `provider-deregister`:** informational for members (the provider registry lives in org-config and is read at run time); add a one-line description to `org_config_updates`. **An entry may carry more than one operation** — e.g. `upgrade-collection` writes a `collection-update` plus a `provider-register` in the same entry (finding 62). Process every operation in `operations[]`, whatever the count; never reject or skip an entry for having more than one. An operation type this task doesn't know is skipped with a one-line notice and doesn't block the entry.

**Retired capabilities (finding 69).** Core and the marketplace can drop capabilities between versions (core 4.0.0 dropped `permission-change-helper` and `pin-binary-version`), and nothing else removes them from a member's install. When the plan has a `core_update` or `marketplace_update`, read that collection's `collection.json` from its read base (the org's copy, which is the target version) and put every `member-index.json` entry with that `collection` whose `name` isn't in `api[]` into a `retired_capabilities` list. Step 4 shows it; Phase 1 archives them. (`permission-change-helper` is already handled by Step 1.6 item 8.)

**Removals to finish (core 4.3.0).** For each collection meeting Phase 7's retry rule (org-config `status: "removed"`, `published-state.json` no longer lists it, read as Step 2's check does, and the member still has `member-index.json` entries from it; unreadable → none) that isn't already in `collection_removes`, add a `collection-remove` to `collection_removes`, so Step 4 shows its line and Phase 7 runs it.

**After processing all entries:** the merged plan represents the minimum set of operations to bring the member from their current state to the org's current desired state.

Record the `target_cursor` — the `id` of the last pending entry. This is what `last_applied_update` will be set to after successful completion. If no entries are pending (only deferred operations), `target_cursor` is the current `last_applied_update`: Step 6 leaves the cursor unchanged. If at least one of them was applied, Step 6's last line becomes "Applied the updates held back earlier." in place of "You're now current through ..."; if none was, Step 6 has no "You're now current through" line. If the merge leaves the plan with no operations (every deferred item was dropped or isn't applicable, or the pending entries cancel out), don't go to Step 4. If no entries were pending, first cross-check the log against `/shared/updates/latest.json` as Step 2 does, and stop with Step 2's message if it still disagrees, before writing anything. Not on `--dry-run`: update `deferred_ops`, set `last_applied_update` to `target_cursor`, and remove `core_version_before_sync`. Then finish as Step 2 does when nothing is pending: build `routing.json` (Phase 5) if it's missing (on `--dry-run`, say it's missing instead), run Step 2's "Nothing pending, but something to offer" check and, when it shows a plan, finish as it says (that plan carries the move offer); otherwise run the Step 4.5 offer if `space_move` is set (Step 2), say "You're up to date. No pending updates." and halt.

**An adapter the plan needs but doesn't carry (CI-025, findings 122, 124).** If any operation in the merged plan carries `requires_adapter`, the plan has no `adapter-bundle-update`, and the installed `mcp-servers/filesystem/adapter.json` `version` is older than the requirement for this org's backend: read `published-state.json` now (`adapter_bundle.version`, `commits.adapter.checksum`; `/shared/updates/published-state.json`). If its version meets the requirement, add an `adapter-bundle-update` with that version and checksum (`ref: published-state`) to the plan here, so Step 4 shows it and the member approves it; Phase 0a then runs it first. Otherwise the plan stays as is, and Phase 0a holds the operations back. The same applies, with 2.12.0 (gdrive) / 2.8.0 (onedrive) as the requirement, when the plan has a `collection-install` (except on `--skip-optional`), or a `collection-update` for a collection the member has capabilities installed from, and the installed adapter is below that version or `adapter.json` can't be read (Phase 0a step 3a).

**The org's published adapter is newer than this install's (core 4.3.0).** When the merged plan has operations (an empty plan finishes through the empty-plan halt above, which runs Step 2's check), if the plan still has no `adapter-bundle-update` after the rule above, read `published-state.json` (same addressing as the update log, Step 2; staged in a fresh `mktemp` file and checked; if it can't be read or parsed, skip this rule). The org's adapter is newer when `adapter_bundle.version` is higher than the installed `mcp-servers/filesystem/adapter.json` `version` (numerically, one component at a time), or, when `commits.adapter.ref` starts with `channel/`, when `commits.adapter.checksum` differs from the installed `exec_bundle_checksum`. If so, add an `adapter-bundle-update` with that version and checksum (`ref: published-state`) as an **optional** item (`optional: true`). Nothing records a decline, so the next `@ai:update` offers it again while the installed adapter is older. When the rule above adds it as required, this one doesn't apply.

**On success:** Proceed to Step 4.

---

### Step 4: Present the Update Plan

Present the merged plan to the member. Group operations by category with clear descriptions:

> **Updates Available**
> Published between {first pending entry date} and {last pending entry date}
> {admin summary from last entry, if present}
>
> **Required updates** (applied automatically):
> {core-update, if present}: agent-index-core will be updated from {from} to {target}
> {marketplace-update, if present}: agent-index-marketplace will be updated from {from} to {target}
> {claude-md-update, if present}: CLAUDE.md will be refreshed with current org directives (takes effect in your next session)
> {adapter-bundle-update, if present and not optional}: Adapter bundle will be updated from {from} to {target}
> {collection-updates, for collections the member has capabilities installed from}: {collection} will be upgraded from {from} to {target} {if has_migration: "(may require your input during setup)"}
> {collection-removes, for collections the member has capabilities installed from (core 4.3.0)}: {collection} has been removed from your org; its capabilities ({list}) will be removed from your workspace (files archived, not deleted)
> {for each installed capability from another collection (not itself being removed) whose manifest `dependencies.skills` names a capability being removed}: {task} uses {skill}, which is being removed; it may stop working
> {retired_capabilities, if any}: {name} ({collection}) no longer exists in {collection} {target}; it will be removed from your workspace and its files archived (not deleted)
> {if Step 1.6 item 8 ran}: Archived the retired permission-change-helper skill
> {if Step 1.7 removed rows}: Removed {n} routing phrases for capabilities you don't have installed
>
> **Optional:**
> {collection-installs}: {collection display name} ({category}) — {description from collection.json}. You can choose to install capabilities from this collection.
> {adapter-bundle-update with `optional: true` (Step 3; core 4.3.0)}: Filesystem adapter {installed} → {org's}: your org has published a newer one. Install it? (checksum-verified, ready straight away)
>
> **Informational:**
> {org-config-updates}: Org configuration changes: {change descriptions}
> {if Migration 2 set `space_move`, the adapter gate passed, and `space_move.unfinished` is not `switching` or `switched`}: Your private space is on your org's Shared Drive. After you confirm this plan, I'll offer to move it to your own My Drive.
>
> Proceed with updates?

If `--dry-run`: display the plan and halt. On `--dry-run`, mark each operation Phase 0a would hold back (the installed and published adapters are both below its requirement, or below 2.12.0 / 2.8.0 for step 3a's set) as "(held back until filesystem adapter {version})".

If `--skip-optional`: note that optional items will be skipped (the optional adapter line included).

A `collection-remove` for a collection the member has no capabilities from shows nothing (Phase 7 skips it silently). The optional adapter line is answered here: yes → Phase 3 installs it; no → it is dropped from this run's plan and nothing is recorded.

The private-space line: on OneDrive "Shared Drive" reads "SharePoint document library" and "My Drive" reads "OneDrive", here and in Step 4.5. On `--dry-run` it reads "Your private space is on your org's Shared Drive. `@ai:update` will offer to move it to your own My Drive." and nothing runs. On `--skip-optional` the move is treated as "not now" (Step 4.5 doesn't run).

On confirmation: proceed to Step 4.5 when `space_move` is set, else to Step 5.

---

### Step 4.5: Offer to Move the Private Space (core 4.3.0)

Runs after the member confirms the plan in Step 4 and before Step 5, when Migration 2 set `space_move` (and from Step 2 or Step 3 just before "You're up to date" when nothing is pending). Not on `--dry-run` or `--skip-optional`, and not on a resumed plan (Step 1 → Step 5). Every call to the move script follows § "Running the move script". A move that stops part-way never blocks the update: say why in one line and go on to Step 5.

When Step 4.5 was run from Step 2 or Step 3 (nothing pending), every "go to Step 5" below means: return to that step, say "You're up to date. No pending updates." and halt (or, when Step 2 showed its adapter or removal plan, finish with that plan's completion lines instead).

On OneDrive, "Shared Drive" reads "your org's SharePoint document library" and "My Drive" reads "your own OneDrive" in every message below.

1. **Older adapter first** (`space_move.adapter_too_old`, Migration 2 item 5): check this before fetching anything; make no offer, fetch nothing and run nothing. Say "Your private agent-index space is on your org's Shared Drive. Once your filesystem adapter is updated, `@ai:update` will offer to move it to your own My Drive." (plus "(this update installs it, so your next `@ai:update` will offer the move)" when this run's plan installs a new enough adapter; for an unfinished move, "Your space move is unfinished; once your adapter is updated, `@ai:update` will finish it." instead, or nothing when Migration 2 item 1 already said that line this run), then go to Step 5.
   **Otherwise fetch the move script.** If it can't be loaded completely, say "I couldn't load the space-move tool completely; try `@ai:update` again later." and go to Step 5.
1a. **A `switching` record** (`space_move.unfinished` is `switching` or `switched`): make no offer here. Migration 2 item 1 already asked, and "not now" there means not now. Go to Step 5. (The script's `copy`, `prepare`, `regrant-plan` and pre-switch `catch-up` modes return `stopped` with `reason: "switch_in_progress"` on a `switching` or `switched` record.)
2. **Unfinished move before the switch** (`space_move.unfinished` is `copying`, `copied`, `prepared`, `regranted` or `verified`): ask "Your space move stopped partway last time (at {step}). Nothing was lost and you're still using the old space. Finish it now? (yes / not now)". `{step}` in words: copying your files (`copying`), preparing your links (`copied`), setting up sharing (`prepared`), checking the copy (`regranted`, `verified`). **Yes** → continue from that state at item 5 (the inventory is in the progress record): the mode to start with is the record's `next` (`copy`, `prepare`, `regrant-plan`, `catch-up` or `switch`). If the `catch-up` returns `regrant_incomplete`, handle it as item 7 says (that takes you to item 6). **Not now** → "OK, I've left it where it is and I'm carrying on with the update. I'll ask again next time you run `@ai:update`." and go to Step 5.
3. **Light inventory.** Say "Checking your private space so I can tell you what would move…", then run `inventory` with `old_folder_id: space_move.old_folder_id` and `full: false` until `ok` (the script reuses a recent unchanged inventory). On `stopped`, say why in one line and go to Step 5: `adapter_too_old` → the older-adapter line of item 1; `not_on_org_drive` → nothing; `other_org` → "Your private space's folder is tagged for another agent-index org, so I won't move it. Tell your admin."; anything else → the reason in plain words.
4. **The offer**, with the counts from the result's `summary` and `estimate_minutes` ("a few minutes" under 5, else "{low} to {high} minutes"):
   > Your private agent-index space is on your org's Shared Drive, where people on that drive (for example your admins) can see it. I can move it to your own My Drive so it's private to you. I found {n} folders and {m} files: projects ({a}), ideas ({b}), library ({c}), clients ({d}), and {e} other folders ({names}). {k} links in your org's shared lists point into it; I'll update them.
   > What happens: I copy everything to your My Drive, set up sharing again for the people you've shared items with (you'll confirm the list), check the copy, then update the links and switch you over in one last step. Nothing is deleted: your old space stays where it is until your admin archives it.
   > This takes about {estimate}; you and the people you share with can keep working meanwhile, and anything changed during the move is carried over. Move it now? (yes / not now)

   Where the values come from (all in the light inventory's `summary`): `{n}` = `folders`, `{m}` = `files`, `{k}` = `pointers`; `{a}`–`{d}` = `by_top_folder.projects`, `.ideas`, `.library`, `.clients`; `{e}` = the length of `by_top_folder.other` and `{names}` = its entries; `{estimate}` = `estimate_text`.

   Leave out parts that are 0. **Not now** → "OK, I've left it where it is and I'm carrying on with the update. I'll ask again next time you run `@ai:update`." and go to Step 5. Nothing has been written.
5. **Full inventory, copy and prepare.** Say "Reading who has access to your items…" and run `inventory` with `full: true`, then `copy`, then `prepare`, each until `ok`, re-invoking with `continue: true` after `partial` and showing progress between invocations ("Copied {x} of {m} files…", from `counts.copied` and `counts.files`).
6. **Re-grant the sharing.** Run `regrant-plan`.
   - If it returns `stopped` with `reason: "remote_error"` and `detail: "sharing_unreadable"` (sharing listings that still couldn't be read; the script read each one again first), show the items (`errors[].path`; `""` is your private space itself) and ask: "I couldn't read who has access to {items}. Try again later, or carry on and tell me who should keep access? (try later / carry on)". **Carry on** → run `regrant-plan` again with `accept_unreadable: true` (pass it on every later `regrant-plan` call in this run too); those items come back in `summary.regrant.unknown[]`, and the unknown-items question below follows. **Try later** → go to Step 5 (the next run reads everyone's access again). Any other `remote_error` from `regrant-plan` goes by § "Running the move script" -> "Stop reasons" (no question).
   - If `summary.regrant.unknown[]` isn't empty, ask about each item before showing any table: "I can't see who has access to {item} (only people who can edit it can see its sharing). Is there anyone who should keep access to it after the move?" Run `regrant-plan` again with `unknown_named: [{item_path, recipient, role}]` for the people the member names (their own request). Ask once; on the re-run, don't ask again.
   - If `summary.regrant.nothing_to_regrant` is true: "Nobody else has been given access to items in your space, so there's no sharing to set up. {`summary.regrant.not_carried_text`, if not empty} Continue? (yes / not now)". Not now → as item 4's not now.
   - Otherwise follow `/agent-index-core/internal/permission-changes.md` once with `{calling_task: "apply-updates", purpose: "Set up sharing on your moved private space", confirmer: "owner", mode: "independent", changes: summary.regrant.changes}`. Show the procedure's table, followed by the "Not carried over" lines from `summary.regrant.not_carried_text` (shown as given; `not_carried` is the structured list behind it). Rows outside the org come as opt-in rows (asked one at a time; default no).
   - If the member declined a folder row that covers grants on items inside it, run `regrant-plan` again with `declined_rows: [{row numbers}]` and run the procedure once more for the rows it returns.
   - Write the procedure's Step 9 return values, as a JSON array in run order (the main table, then any second table), to a file in a `mktemp -d` directory. That file is `regrant_result_file` for item 7.
   - **A cancelled table** (anything else in the procedure's Step 5) cancels the move here: "I've stopped before setting up sharing. Your files are copied to your My Drive but nothing has switched; say `@ai:update` to carry on." Go to Step 5. (The next run resumes at this item.)
7. **Catch up and verify.** Run `catch-up` with `phase: "pre_switch"` until `ok` (`state: "verified"`). Pass `regrant_result_file` (the file item 6 wrote last) on every `catch-up` `pre_switch` call and every `switch` call in this run, including `continue: true` re-invocations and re-runs after `not_signed_in` or `remote_error`. The script records each file once. On `stopped`:
   - `sharing_extra` → "Someone has access to your new space that you didn't confirm: {who} on {item}. I haven't switched you. Check the sharing in your My Drive, then say `@ai:update`." (from `member_lines`);
   - `regrant_incomplete` → if `member_lines` names only items whose sharing couldn't be read, show them and go to Step 5 without asking. Otherwise show `member_lines`, then ask "Set up those sharing changes again now? (yes / not now)". **Yes** → go back to item 6: the procedure's table lists the rows again, rows already in place come back as already done, and the member can leave out a line ("confirm except #n"), which drops it; then run this item again. **Not now** → go to Step 5 without switching; on the next run the first `catch-up` returns `regrant_incomplete` or `not_ready` again; follow it.
   - `verify_failed` → name the items from `member_lines`;
   - `regrant_needed` → go back to item 6 for the new items, then run this item again;
   - `copy_failed` → show `member_lines` and go to Step 5 without switching (the last line says what to do about an item that can never be read);

   then, for `sharing_extra` and `verify_failed`, go to Step 5 without switching.
8. **Switch.** Run `switch` (with `regrant_result_file`, item 7) until `ok`. On `stopped` with `regrant_needed`, go back to item 6 for the new items (then item 7) and run `switch` again. On `stopped` with `regrant_incomplete` (the switch re-ran the verify gate with the result file and some confirmed changes didn't apply; the record is back at `regranted`): handle it as item 7's `regrant_incomplete` (yes → items 6–7, then run `switch` again; not now → go to Step 5 without switching). On `stopped` with `sharing_extra` (the record is back at `regranted`): show `member_lines` and go to Step 5 without switching. **A shared folder that couldn't be checked:** on `stopped` with `reason: "remote_error"` and `detail: "pointer_scan_failed"`, or an `ok` result with a non-empty `summary.pointer_scan_failed`, show `member_lines`, then ask "I couldn't check {paths} for links to your old space. Try again later, or go on and leave any links there for your admin? (try later / go on)" ({paths} = `summary.pointer_scan_failed`). **Go on** -> after a `stopped` switch, run `switch` again with `accept_unscanned: true`; after an `ok` switch (the record is `switched`, and `switch` would return at once without scanning), run `catch-up` with `phase: "post_switch"` and `accept_unscanned: true` instead (those paths go in the move report for your admin as not checked); **try later** -> go to Step 5 (a stopped switch is asked again on the next `@ai:update`; after the switch the next update scans again). Migration 2 items 1 and 2 and Migration 1 2a handle it the same way. Migration 2 item 1's "some links now open your new space" wording is used only when `status` shows `switch_step` at `pointers` or later, or `summary.shared_writes_started` is true. Other `stopped` reasons: `already_moved` → "Your space was already moved from another computer; I'll use the new one.", then run Migration 1 step 2 (and 2a) again now, and re-read `member-index.json`; `handshake_not_written` or `local_write_failed` → "Your space move stopped while I was updating your org's links. Say `@ai:update` to finish it."; everything else as § "Running the move script" → "Stop reasons" says.
9. **Done:**
   > Done. Your private space is now in your My Drive ({web_url}): {m} files copied, {k} links updated, sharing set up for {p} people and checked. New private items will be saved there. Your old space is still on the Shared Drive for your admin to archive. Anything people add to your old space from now on is carried over the next time you say `@ai:update`. If you use agent-index on another computer too, say `@ai:update` there next, before creating anything, so it switches to the new space.

   The numbers come from the `switch` result's `summary` (files copied, links updated, people with sharing, `web_url`). With links not rewritten, add: "{x} links couldn't be updated because you don't have permission to change them, and {y} are in a format I don't recognise, so I left them as they are; they still open your old space. I've listed them in a move report your admin will see when they next publish updates." Leave out each part that is 0; `conflict` and `no_revision` count with "couldn't be updated", worded "were being changed by someone else" when all of them are conflicts. Then show `member_lines` (for example files on this computer that still name the old space).
10. Continue with Step 5 (or return to Step 2/3's halt, as above).

The same steps run when the member says yes to finishing an unfinished move (item 2), starting from the record's state.

---

### Step 5: Execute the Update Plan

Execute operations in dependency order. Each category is a phase — complete one phase before starting the next.

**Phase 0 — Prerequisite checks**

If the update plan includes a `core-update` with target version ≥ 3.1.0, run these prerequisite checks before any operations are applied. If a check fails, halt the update with a clear message — the member must resolve the prerequisite and re-run `@ai:update`.

**Prerequisite: all_members_group must be configured.**

The 3.1.0 release introduces native filesystem permissions, which depend on a Workspace-maintained Google Group whose membership is the authoritative agent-index member roster. Admin-published infrastructure files (CLAUDE.md, org-config.json, members-registry.json, bootstrap zip, marketplace cache) are shared with this address.

1. Read the local `org-config.json` and check `remote_filesystem.connection.all_members_group`.
2. If the field is present and non-empty: the prerequisite is satisfied. Continue to Phase 1.
3. If the field is missing or empty:
   - Surface to the admin:
     > **Prerequisite needed before applying agent-index-core 3.1.0:**
     >
     > 3.1.0 ships native filesystem permissions, which require a Workspace-level Google Group whose membership is the authoritative agent-index member roster. Admin-published files (CLAUDE.md, org-config, registry, bootstrap zip, marketplace cache) are shared with this group.
     >
     > Two things to confirm before continuing:
     > 1. Does a group exist at the Workspace level with all current agent-index members in it? (e.g., `agent-index-all@{your-domain}`.) If not, create it via Google Workspace Admin Console or your IT team. The group must be configured to allow members of your domain to view content shared with it.
     > 2. Once it exists, paste the full group address here and I'll write it to `org-config.json` and continue the upgrade.
     >
     > **Or, defer this upgrade.** Reply "later" and I'll exit cleanly. Re-run `@ai:update` once the group is in place.
   - If the admin replies with an email address: validate that it is a syntactically valid email (contains `@` and a `.` after the `@`). Write the address to `org-config.json` at `remote_filesystem.connection.all_members_group`. Confirm: "Saved `{group_address}` to org-config.json. Continuing the upgrade." Proceed to Phase 1.
   - If the admin replies "later" / "skip" / "defer": surface "Upgrade deferred. Your install remains at v{current}. Re-run `@ai:update` once the all-members group is configured." Exit cleanly without writing anything to local state.
   - If the admin asks how to create the group: provide instructions — admin.google.com → Apps → Google Workspace → Groups for Business → create a new group with the address `agent-index-all@{your-domain}`, set "Who can view conversations" and "Who can view members" to "Members of organization", add all agent-index members. Then return to the prompt.

This prerequisite check is gated on target version ≥ 3.1.0. Updates that do not include a `core-update` to 3.1.0+ skip this phase entirely.

**Phase 0a — Operations that need a newer adapter (core 4.2.0, CI-025)**

An operation may carry `requires_adapter: {"gdrive": "2.12.0", "onedrive": "2.8.0"}` (a `claude-md-update`, a `core-update`, or a `collection-update` from the plain-path cleanup releases): it must not reach a member whose adapter is older, because its content addresses org locations by plain path. This phase runs before Phase 1, because a `core-update` is applied there.

**Effective requirement (finding 127).** For a `core-update` or a `claude-md-update`, the requirement is the higher of the operation's own `requires_adapter` and the `requires_adapter` in the org's core `collection.json` (core's read base, the same file Phase 1 reads; absent means none). An org upgrading from 4.1.x publishes 4.2.0 with its old publish-updates, which writes these operations without `requires_adapter`; the org's core `collection.json` (uploaded by that same publish) still carries it, so the member is protected either way. A `collection-update` uses its own `requires_adapter` only. Everywhere this phase and Step 3 say an operation "carries `requires_adapter`", read "has an effective requirement".

1. If any operation in the plan carries `requires_adapter` and the plan has an `adapter-bundle-update`, **run Phase 3 (adapter bundle) now, first of all**, and skip it when its turn comes.
   **If the plan has no `adapter-bundle-update`** (normally Step 3 has already added one from `published-state.json`, so the member saw it in the plan; this is the fallback) but the installed adapter is older than an operation needs (typically a member who declined or missed the adapter step on an earlier run, so the entry that carried it is already behind the cursor; CI-025 Phase C finding 122): read the org's published adapter from `published-state.json` (`adapter_bundle.version` and `commits.adapter.checksum`; `/shared/updates/published-state.json`). If that version meets the requirement, add an `adapter-bundle-update` to this run's plan with that version and checksum (ref: `published-state`), and run Phase 3 now, first of all, exactly as for one from an entry (bundle from the org's bootstrap zip, checksum gate). Without this, the held-back operations would be held back again on every run with no way out. If published-state can't be read, or its adapter is still older, carry on to step 2.
2. Then compare the installed `mcp-servers/filesystem/adapter.json` `version` with the requirement for this org's backend (`agent-index.json` `remote_filesystem.backend`).
3. If it is older (no adapter update was published yet, or the adapter step didn't complete), **take that operation out of the plan** (a `collection-update` for a collection the member has no capabilities installed from is not deferred: Phase 4 wouldn't apply it, so drop it from the plan): append `{entry_id, operation}` to `member-index.json` `deferred_ops[]` (unless an item with the same `entry_id`, operation `type` and (for collection operations) `collection` is already there) and tell the member in one line, choosing by the org's published adapter (`published-state.json`, already read in step 1): if it meets {version}, "Held back {what} until your filesystem adapter is updated to {version}. Say '@ai:update' again to install the adapter your org has published." If it is also older (or couldn't be read), "Held back {what}: it's waiting for your org's admin to deploy filesystem adapter {version}. Nothing to do on your side; it applies automatically on a later '@ai:update'." (CodePath C2 review, finding 133; same wording as session-start's 130(d) notice.) Everything else in the plan still applies, and the cursor still advances (Step 6); the next run picks up `deferred_ops` first (Step 2).
   **A held-back `core-update` keeps the install's version where it was (finding 119):** store its `from_version` in the deferred item (`core_version_before_sync` when present, else the local `agent-index.json` `version`), set `agent-index.json` `version` and `member-index.json` `agent_index_version` back to that `from_version` (Migration 5 may already have raised them this run). When a deferred `core-update` comes back through Step 3, its `from_version` is the one stored in the deferred item.
3a. **Collection installs and updates wait for the plain-path adapter (core 4.3.0).** If the plan has any `collection-install` (except on `--skip-optional`), or a `collection-update` for a collection the member has capabilities installed from, and an `adapter-bundle-update` that step 1 didn't already run, run Phase 3 (adapter bundle) now, as step 1 does, and skip it when its turn comes. If the plan has no `adapter-bundle-update` and the installed adapter is below 2.12.0 (gdrive) / 2.8.0 (onedrive), or `adapter.json` can't be read, apply step 1's fallback for these operations too (read `published-state.json`; if its adapter meets that version, add the `adapter-bundle-update` and run Phase 3 now). Then, after steps 1–3, compare the installed `mcp-servers/filesystem/adapter.json` `version` once more (numerically, one component at a time: 2.9.0 is below 2.12.0; 2.10.0 is not below 2.8.0): if it is still below 2.12.0 (gdrive) / 2.8.0 (onedrive), or `adapter.json` can't be read, defer **every remaining `collection-install` (except on `--skip-optional`, which declines them: Phase 6 step 2 applies), and every remaining `collection-update` for a collection the member has capabilities installed from (Phase 4's condition),** in the plan the same way as step 3 (append `{entry_id, operation}` to `deferred_ops[]`, unless an item with the same `entry_id`, operation `type` and `collection` is already there), whatever its own `requires_adapter`: they are applied through `org-setup` (Phase 4 step 3; Phase 6; § "Delegation to org-setup"), which names org locations by plain path from core 4.3.0 and stops on an older adapter. Tell the member in one line, choosing by the org's published adapter as step 3 does (read `published-state.json` as step 1 does if it hasn't been read this run): if it meets 2.12.0 / 2.8.0, "Held back {n} collection update(s) or new collection(s) until your filesystem adapter is updated to 2.12.0 / 2.8.0: they're set up through a step that needs it. Say '@ai:update' again to install the adapter your org has published." If it is also older (or couldn't be read), "Held back {n} collection update(s) or new collection(s) until your filesystem adapter is updated to 2.12.0 / 2.8.0: they're set up through a step that needs it. It's waiting for your org's admin to deploy that adapter; nothing to do on your side, it applies automatically on a later '@ai:update'." They come back through Step 2 and apply on the run that has the adapter. A `collection-remove` is not deferred (Phase 7 is local-only). Phase 4.5's drift sweep already skips the held-back collections (finding 132).

**Phase 1 — Infrastructure updates**

If `core-update` is present:
1. Read the updated `agent-index-core/collection.json` from core's read base (gdrive `id:{core folder_id}/collection.json`; see "Remote addressing")
2. Nothing else is read here: step 3 writes no core `api/` file on either install kind, so don't read them. A member install reads only the session hook, in step 3.
3. **Overwrite the local core files with the updated versions** — the set depends on the install kind (bug `20261019-8d20ea22-231132-1928`):
   - **Member install** (no `agent-index-core/.git`): the only core file on disk is the session hook, `agent-index-core/.claude/hooks/session-bootstrap.sh` (what `.claude/settings.json`'s SessionStart hook runs). Read `{base}/.claude/hooks/session-bootstrap.sh` (publish ships `.claude/`), LF-normalize it as in the manifest-sync subroutine step 4, overwrite the local copy and keep it executable. If the read, the write or making it executable fails, keep the existing copy, say one line ("Couldn't update the session hook ({error}); the current one still works and the next update retries.") and carry on: it doesn't block the rest of the update. Core's `api/` files are not stored locally on a member install: they're read from the read base when a capability runs (CLAUDE.md § "How to execute a skill or task").
   - **Admin install with a core clone** (`agent-index-core/.git` exists): overwrite nothing. The clone is a git working tree, refreshed by the committed clone script (`lib/clone/clone-repos`); writing into it would leave it dirty.
4. Update the local `agent-index.json` version field. Also migrate any new top-level fields that are present in the canonical workspace template (read from remote) but missing locally. The canonical template lives at `agent-index-core/templates/agent-index.template.json` (introduced in core 3.4.0; the legacy collection-root path `agent-index-core/agent-index.json` was retired in core 3.6.0). Read it from core's read base, as steps 1–2 do: `aifs_read("{base}/templates/agent-index.template.json")` (gdrive `id:{core folder_id}`, OneDrive `/agent-index-core`; see "Remote addressing"). A bare `/agent-index-core/...` path returns not found for a member who isn't in the Shared Drive, which silently skipped this migration (CI-017). Specifically as of 3.1.1: if `infrastructure_directory_url` is missing locally, copy it from the canonical template — without it, `check-updates` cannot determine the latest core or marketplace version. Field migrations are non-destructive: never overwrite a field the member has already set, only add fields that are absent, never `_file_end` (the template's integrity marker).
5. **Clean up deprecated v2 artifacts:** If `agent-index-core/tools/aifs-bridge/` exists locally, delete the entire directory (it contains `aifs-bridge.mjs` and `aifs-call.sh` which reference the removed `server.bundle.js`). Also delete `mcp-servers/filesystem/server.bundle.js` if present. These are pre-v3 artifacts that cause errors if Claude discovers and tries to use them.

   **Strip stale `remote_filesystem.mcp_server` and `remote_filesystem.exec` blocks from `org-config.json`** (the `mcp_server` strip added in core 3.3.1, the `exec` strip added in core 3.6.0; together they close bug `20260502-8d20ea22-3`): read `org-config.json` (gdrive `id:{org_config_id}`). Then:

   a. **`mcp_server` strip (3.3.1):** If `remote_filesystem.mcp_server` exists AND its `bundle_path` field references the v2 default `mcp-servers/filesystem/server.bundle.js`, delete the entire `mcp_server` block from `remote_filesystem`. Migration is non-destructive: only strips the block if the `bundle_path` is the v2 default; if an admin has manually edited the block, leave it alone and surface a notice.

   b. **`exec` strip (3.6.0):** If `remote_filesystem.exec` exists in `org-config.json`, delete the entire `exec` block from `remote_filesystem`. The v3 design puts the adapter exec config (`bundle_path`, `shell_wrapper`, `adapter_version`) in `agent-index.json → remote_filesystem.exec`, NOT in `org-config.json`. Pre-3.6.0 the `create-org` template incorrectly wrote an `exec` block to both files; the duplicate in `org-config.json` was unread at runtime (the v3 wrapper finds its bundle by walking outward from its own directory) but persists as a footgun for any future task or human who reads `org-config.json` for adapter info. Migration is non-destructive in the same sense: only strips the block; if an admin has hand-rolled a different shape, leave it alone and surface a notice.

   Write the updated `org-config.json` back via `aifs_write` if either strip ran. Rationale (both strips): in v3 the bundle path moved to `agent-index.json → remote_filesystem.exec.bundle_path` exclusively. Both `mcp_server` (v2 leftover) and `exec` (3.6.0 fix to create-org template) in `org-config.json` are obsolete. Each strip step runs at most once per install — subsequent runs are no-ops because the blocks are already gone.
6. **Merge triggers into routing.json.** After updating core files, check the updated `agent-index-core/collection.json` for trigger arrays. If present and `routing.json` exists, merge new triggers using the same logic as Phase 4 step 4. If `routing.json` doesn't exist, skip this: Phase 5 builds the complete file at the end of this update. Core capabilities (org-setup, preferences-management, system-tutorial, apply-updates, author-collection, validate-collection) have triggers that should appear in routing.json alongside member-installed collection triggers.
7. Remove `core_version_before_sync` from `member-index.json`.
8. **Archive retired core capabilities** (`retired_capabilities` from Step 3 with `collection: agent-index-core`; confirmed with the plan): for each, use org-setup's "Removing an Installed Capability" mechanics without its per-item prompt — remove the `member-index.json` entry and move its install folder(s) to `members/{member_hash}/archive/{YYYYMMDDTHHMMSSZ}-{name}/`, never delete. The routing prune in step 6 above (Phase 4 step 4's `routingstale` rule) drops their mappings.
9. Surface: "agent-index-core updated to {target_version}."

If `marketplace-update` is present:
1. Same pattern — read updated marketplace files from remote, overwrite local
2. **Merge triggers into routing.json.** Same as core-update step 6 — check the updated `agent-index-marketplace/collection.json` for trigger arrays and merge into routing.json if present. If `routing.json` doesn't exist, skip this: Phase 5 builds the complete file at the end of this update.
3. Archive retired marketplace capabilities, as core-update step 8.
4. Surface: "agent-index-marketplace updated to {target_version}."

**Phase 2 — CLAUDE.md**

If `claude-md-update` is present:
1. Read the org's `CLAUDE.md`. On gdrive a member takes it from the bootstrap zip (`id:{resource_ids.shared_root}/bootstrap/member-bootstrap.zip`), since a member can't reliably read the root `/CLAUDE.md` by path; an admin (Drive member) and OneDrive members read `/CLAUDE.md`. Check the SHA-256 of its **LF-normalized** bytes against the `claude-md-update` operation's `hash`. On a mismatch, don't overwrite the local file: surface "The CLAUDE.md your org published doesn't match the copy available to you; ask your admin to re-publish." and continue with the other phases (the CLAUDE.md update counts as processed).
2. Overwrite the local `CLAUDE.md` with the remote version
3. Surface: "CLAUDE.md updated with current org directives."

**Phase 3 — Adapter bundle**

If `adapter-bundle-update` is present (and Phase 0a didn't already apply it). An optional one (Step 3's "The org's published adapter is newer than this install's", core 4.3.0) runs only when the member said yes to its line in Step 4 (never on `--skip-optional`), exactly like any other adapter update: bundle from the bootstrap zip, checksum gate, smoke test. The new bundle is used from the next executor call; no restart is needed.
1. Read the bootstrap zip (gdrive `id:{resource_ids.shared_root}/bootstrap/member-bootstrap.zip`, else `/shared/bootstrap/member-bootstrap.zip`) (or the adapter bundle files directly if the admin has published them to a known location).
2. **Verify bundle integrity BEFORE overwriting anything — and do not defer on the sandbox proxy notice.** The fetch runs through the sandbox's transport proxy, so an `[aifs] Proxy detected — added CA certificate from …` line is **expected, benign, and not a trust signal** — it is documented adapter behavior (since v2.0.2) and prints on every aifs-exec call. Bundle authenticity is established by the **checksum gate below, not by transport trust**, so proceed through these checks rather than pausing on the proxy notice:
   - **Checksum gate (required).** Compute the fetched `aifs-exec.bundle.js`'s SHA-256 and compare it to the `exec_bundle_checksum` declared in the target `adapter.json` (which itself comes from the trusted org backend). On mismatch: **abort, do not install**, surface "adapter bundle checksum mismatch — expected `<declared>`, got `<actual>`; this is a security failure, not retrying. Report to your admin." A matching hash defeats any in-transit tampering regardless of the proxy.
   - **Embedded-URL scan (advisory).** List the hostnames that appear in the bundle and compare them with the adapter's declared `required_domains`. Bundles carry many URLs that are never contacted (library comments, JSON-schema ids, spec links, alternative auth paths such as `iamcredentials`/`sts`), so an unlisted hostname is a **note in the summary, not an abort** (`adapterdomainscan`, 3.32.0 live test: the required scan aborted every real gdrive bundle). The checksum gate is the integrity control; the bundle's contents are fixed by that hash.
   - Once the checksum gate passes, continue to step 3.
   - **If the adapter step stops for any reason** (checksum mismatch, failed smoke test), stop the whole update there: don't run later phases and don't advance the cursor. Re-running `@ai:update` resumes it.
3. Extract and overwrite `mcp-servers/filesystem/aifs-exec.bundle.js` and `aifs-exec.sh` and `adapter.json`.
4. **Sync `agent-index.json`'s `remote_filesystem.exec.adapter_version`** (added in core 3.7.2; closes idea `bundle-vs-config-adapter-drift`). After step 3 writes the new `adapter.json`, parse the freshly-installed `mcp-servers/filesystem/adapter.json` and read its `version` field. If `agent-index.json`'s `remote_filesystem.exec.adapter_version` differs from this value, rewrite `agent-index.json` to bring them into agreement. The `adapter.json` `version` is the authoritative source — it ships with the bundle and is what the bundle implementation actually exposes; `agent-index.json`'s field is denormalized metadata that historically wasn't kept in sync. Idempotent: same-value no-op. Without this step, the two files can drift indefinitely (the bundle gets updated by this phase but the config field stays at install-time value), which breaks downstream code that reads `agent-index.json` to gate behavior on the adapter version.
5. **Post-install smoke test (required).** Run `aifs_auth_status` against the newly installed bundle to confirm it loads and authenticates. If it fails, surface the failure and stop before advancing the cursor (leave the pending plan in place for a retry) — do not report the bundle as installed.
6. Create `.agent-index/install-state/` if it doesn't exist (it is a folder beside the file `.agent-index/install-state.json`, which some installs have instead), then write a pending plan file at `.agent-index/install-state/pending-update-plan.json` containing the remaining operations (collection upgrades, installs, etc.), the `target_cursor` and `"status": "pending"` (overwriting any resolved plan from an earlier run).
7. Surface: "Adapter bundle updated to {target_version} (checksum-verified). The new executor bundle is ready to use immediately; continuing with the remaining updates." (CodePath C2 #12: the old text asked the member to say '@ai:update' although step 8 continues in this session.)
8. Continue to Phase 4 in this session (when Phase 0a ran this phase early, return to Phase 0a instead and continue with its next step; Phases 1 and 2 then run as usual).

> **Why not defer on the proxy notice (mitmcadefer, C.1.3.5).** A member applying unattended previously stalled at cursor n-1 because the flow treated the expected `[aifs] Proxy detected` CA notice as a reason to pause the code-bundle update. Integrity here is the checksum gate above (hash vs. the backend-declared `exec_bundle_checksum`), which is unaffected by the transport proxy — so the proxy notice alone must never block the bundle step. The verification (checksum / domain scan / smoke test) is mandatory and stays; only the unwarranted deferral is removed. Closes bug `20260630-8d20ea22-mitmcadefer`.

**Phase 4 — Collection upgrades (already-installed collections)**

For each `collection-update` where the member has capabilities installed from that collection (check `member-index.json`):

1. Determine the member's current installed version and the target version
2. Determine the upgrade path — check for upgrade scripts on the remote filesystem:
   - For same-MAJOR upgrades (e.g., 2.0.0 → 2.3.0): no upgrade script needed, carry responses forward
   - For cross-MAJOR upgrades (e.g., 2.0.0 → 3.0.0): read upgrade script via `aifs_read("{base}/upgrade/{from_major}-to-{target_major}.md")` (the collection's read base)
   - For multi-MAJOR jumps (e.g., 1.0.0 → 3.0.0): chain upgrade scripts — read 1-to-2, then 2-to-3. Apply in sequence.
3. For each of the member's installed capabilities from this collection:
   - Delegate to the org-setup skill's upgrade flow (Phase 4 steps 1–9 of org-setup's "Upgrading an Installed Capability" section)
   - This handles: reading the new definition from remote, reading the existing setup responses, running the upgrade script's migration, presenting reset parameters to the member for input, writing updated files, updating `member-index.json`

3.5. **Sync local capability files for this specific upgraded collection** (added in core 3.6.0; revised in core 3.6.1 to delegate the actual sync mechanics to the standalone subroutine described below). After step 3 above runs (which handles reset-parameter prompts and `member-index.json` upgraded_date stamps), invoke the **manifest-sync subroutine** (defined at the end of this section) for this collection at its target version. The subroutine handles the file reads, LF-normalization, local writes, manifest field synchronization, and `manifest_sync[<collection>]` bookkeeping. In 3.6.0 the mechanics lived inline here, but that placement made step 3.5 unreachable when an apply-updates batch contained no collection-update operations (so the manifest_sync backfill described in the original spec never ran on the very upgrade that introduced the feature — closes bug `20260511-8d20ea22` filed against 3.6.0). In 3.6.1 the mechanics moved to a standalone subroutine called from both here AND from a new Phase 4.5 that runs unconditionally — see below.

4. **Merge new triggers into routing.json.** After upgrading all capabilities from a collection, read the updated `collection.json` from remote and check whether it contains trigger arrays (object-format `api` entries with a `triggers` field). If it does:
   - Read the member's existing `routing.json` from `members/{member_hash}/profile/routing.json`. **If it does not exist, skip this sub-step: Phase 5 builds the complete file at the end of this update.** Don't create it here. A file started here holds only this collection's phrases, and because Phase 5 skips when the file exists, the member's other collections would never be added.
   - **Only the member's installed capabilities (finding 90).** Merge a trigger only if its capability is installed for this member — an entry in `member-index.json` with that `name` and `collection`. Skip triggers for capabilities the member hasn't installed (member.three got `view-bugs` and `forward-bug` phrases with only other bug-reports capabilities installed). `agent-index-core` and `agent-index-marketplace` are exempt: their capabilities are always available and aren't listed in `member-index.json`. Existing defaults for uninstalled capabilities are removed by Step 1.7 (finding 98); this rule stops adding them.
   - For each remaining trigger in the updated collection, look for an existing mapping with the same phrase (compared ignoring case, punctuation and quote style, as `preferences-management` does):
     - **None:** add it with `source: "collection-default"`, `active: true`.
     - **`source: "member-custom"`, from any collection:** leave it exactly as it is, including `active`. The member changed, moved or switched off this phrase on purpose; a customized phrase never changes on update.
     - **`source: "collection-default"`, same collection:** update `capability` (and `description`) to this trigger's current target. Leave `active` as it is. Collections do move a default to a different capability between versions (cx-studio 4.x moved "research this competitor product" to `research-shared-foundation`), and a default must follow the collection.
     - **`source: "collection-default"`, different collection:** a real collision. Present it to the member and let them choose; mark the one not chosen `active: false`.
   - **Prune mappings the collection no longer declares (`routingstale`, finding 33).** For each mapping whose `collection` is this collection:
     - **Its `capability` is not in the updated `collection.json` `api[]`:** remove it if `source` is `collection-default`; if the member customized it (`member-custom`), set `active: false` and say "'{phrase}' pointed at {capability}, which {collection} no longer has; it's switched off."
     - **A `collection-default` whose `phrase` is no longer among that capability's `triggers`** (a collection may retire a phrase, as client-intelligence 2.4.1 did with "view permissions"): remove it.
     - **A `member-custom` phrase pointing at a capability the collection still has is never pruned**, even though the collection doesn't declare it. The member added or changed it on purpose (`preferences-management`, CI-009).

     Apply the same pruning when core or the marketplace is updated (Phase 1 step 6) — core 4.0.0, for example, removed two retired capabilities.
   - Write the updated `routing.json`.
   - Surface: "Natural language triggers updated for {collection}."
   
   If the updated collection has no trigger arrays: skip this sub-step.
5. Surface: "{collection} capabilities upgraded to {target_version}."

If a capability's upgrade requires member input (reset parameters or new required parameters): pause, gather input, then continue. The member is not asked about preserved parameters — those carry forward silently.

**Phase 4.5 — manifest_sync drift sweep (added in core 3.6.1, sentinel-trigger added in core 3.7.1)**

This phase runs **unconditionally** on every `apply-updates` invocation that reaches Phase 4 (i.e. any run with at least one operation in the merged plan, regardless of operation type — `core-update`, `marketplace-update`, `collection-update`, or `adapter-bundle-update`). It detects drift between the member's locally-synced capability files and the org's currently-installed collection versions, and re-runs the manifest-sync subroutine for any collection that's out of sync. This is the structural fix for the 3.6.0 spec bug where step 3.5's drift-detection prose described a one-time backfill that was never reachable because it lived inside Phase 4's per-collection-update loop.

**Held-back collections are skipped (finding 132).** Leave out of this sweep, and out of Phase 4 step 3.5, any collection that has an operation in `member-index.json` `deferred_ops[]`, including one Phase 0a deferred in this run: its local files stay at the installed version until the held-back update applies, and the sweep picks the collection up on that run. Otherwise the sweep would see org-config's newer version and copy down files that need the newer adapter, which is exactly what the hold-back prevents. (Core and marketplace capabilities are read from the org, never synced locally, so in practice this concerns `collection-update`s that carry `requires_adapter`: the plain-path cleanup releases.)

**Subroutine revision constant.** The manifest-sync subroutine (defined below) has a `CURRENT_SUBROUTINE_REVISION` constant that bumps whenever a step is added or its data-shape semantics change. As of core 4.3.0 this constant is **`9`** (revision 9 merges step 5's `parameter_provenance` key by key and drops end-marker keys (cp-07), makes step 7 also write `dependency_status` / `missing_dependencies` (cp-06), leaves Python caches out of step 5a (cp-10), and records `known_capabilities` in step 8 (cp-01a); without the bump an install already at revision 8 would keep the old results until its collections next change). Prior: as of core 4.1.1 this constant was **`8`** (revision 8 made step 5's `manifest.json` write and step 9's setup-responses reconcile merges, and removes the stale `{name}-manifest.json` duplicate — bugs `20261019-8d20ea22-231131-155b`, `20261020-8d20ea22-232723-4284`, `20261019-8d20ea22-231132-1928`; without the bump an install already at revision 7 would never be re-swept). Prior: as of core 3.29.2 this constant was **`7`** (revision 7 changed step 5b's stored form from an absolute path to one relative to `project_dir` — `appspathsandboxleak`; without this bump, an install that already advanced to revision 6 under 3.29.1 would keep a recorded value naming a Cowork sandbox that no longer exists). Prior: as of core 3.29.1 this constant was **`6`** (revision 6 added step 5b — record the core-injected `apps_path` in each affected capability's setup-responses). Prior: as of core 3.29.0 this constant was **`5`** (revision 5 added step 5a — materialize the collection's bundled `apps/` directory into the member-local install layout). Prior: as of core 3.10.1 this constant was **`4`** (revision 4 added step 1.5 — id-anchored read base via the collection's stored `folder_id`, falling back to the legacy `/{collection}` path; this forces a one-time re-sync per collection so reads migrate to id-anchored addressing wherever a `folder_id` is present). Prior: as of core 3.7.6 this constant was **`3`** (revision 1 was the 3.6.1 release with steps 1–6 and step 8; revision 2 added step 7 in 3.7.0, which reconciles `member-index.installed[].version` with the `.md` frontmatter version; revision 3 added step 9 in 3.7.6, which reconciles setup-responses org-mandated values against `collection-setup-responses.md` at the corrected path — closes the data half of bug `20260527-8d20ea22-4`). Phase 4.5 uses this constant alongside `manifest_sync[C]` to decide when to re-run the subroutine — this protects against the structural bug `20260512-8d20ea22` where a 3.7.0 install with already-populated `manifest_sync` (from a 3.6.1+ backfill) had the new step 7 silently skipped.

1. Read `member-index.json`'s `manifest_sync` object (default to `{}` if the field is absent — pre-3.6.1 installs won't have it). Also read `manifest_sync_subroutine_revision` (default to `{}` if absent — pre-3.7.1 installs won't have it; effectively all entries default to revision 0).
2. Build the org's collection-version map: read org-config (gdrive `aifs_read("id:{org_config_id}")`, OneDrive `/org-config.json`; see "Remote addressing") and extract `installed_collections[]`. For each entry `{ name, version, status }` with `status: "installed"`, record `orgCollectionVersions[name] = version`. (Skip entries that are removed/deprecated.)
3. Build the member's effective collection set: union of the collections appearing in `member-index.installed.skills[].collection` and `member-index.installed.tasks[].collection`. (Members may have a subset of the org's installed collections.)
4. For each collection `C` in the effective set:
   - **Removed collections (core 4.3.0).** If `C` is in this run's `collection_removes`: skip it silently (Phase 7 removes it). If `C`'s org-config entry has `status: "removed"` and the removal is published — `/shared/updates/published-state.json` `installed_collections[]` no longer lists `C` (use the result of Step 3's "Removals to finish" read when Step 3 ran in this run; only on a resumed plan (Step 1 → Step 5) read it here, once, with the same addressing as the update log) — but `C` isn't in this run's `collection_removes`: run Phase 7's removal for it now (the retry rule in Phase 7) and skip it here. If `published-state.json` can't be read or parsed, treat the removal as not yet published. A removed entry whose removal isn't published yet: skip it silently and remove nothing (until the admin publishes, `@ai:update` removes nothing). None of these shows the notice below.
   - Let `orgVersion = orgCollectionVersions[C]` (the version the org has installed). If absent (collection is in member's installs but not in org-config — this is an inconsistency; surface a notice and skip).
   - Let `syncedVersion = manifest_sync[C]` (may be undefined).
   - Let `syncedRevision = manifest_sync_subroutine_revision[C]` (may be undefined; treat as 0).
   - Let `canonicalAnchorsMissing` = result of the filesystem-existence sub-check for `C` (see step 4.1 below). Added in core 3.7.3 to close bug `20260519-8d20ea22-2` Layer 1.
   - **This collection is drifted if ANY of:**
     - `syncedVersion` is undefined (never synced), OR
     - `syncedVersion !== orgVersion` (collection version advanced since last sync), OR
     - `syncedRevision < CURRENT_SUBROUTINE_REVISION` (subroutine logic has new steps that haven't run on this collection yet), OR
     - `canonicalAnchorsMissing` (filesystem state doesn't match bookkeeping — added in core 3.7.3).
   - If drifted via `canonicalAnchorsMissing` (regardless of other criteria): surface the filesystem-drift notice (see step 4.2 below) before invoking the subroutine.
   - If drifted: invoke the manifest-sync subroutine for `(C, orgVersion)`.
   - If not drifted: skip.

   **4.1. Filesystem-existence sub-check for collection C** (added in core 3.7.3). Verifies on-disk presence of the canonical install layout, not just the `manifest_sync` bookkeeping field. Catches two known drift classes: (a) pre-3.6.x installs whose capability files exist only at the legacy path (`members/{member_hash}/{type}/{name}/`) and were never backfilled to the canonical path (`members/{member_hash}/installed/{collection}/{type}/{name}/`, collection-qualified as of bug `instdir`) because dual-write only fires on install/upgrade; (b) any flow that advances `manifest_sync` without writing local files (bookkeeping-without-files state).

   1. Read `member-index.json`'s `installed.skills[]` and `installed.tasks[]`, filter to entries with `collection === C`. This gives the list of `{type, name}` pairs to check.
   2. For each `{type, name}`: stat the anchor file `{install_dir}/{name}.md` (local), where `{install_dir}` is the entry's `installed_path` when it has one (a value starting `members/` is project-relative; otherwise it is relative to `members/{member_hash}/`), else the collection-qualified `members/{member_hash}/installed/{C}/{type}/{name}/` (finding 70 — never flag an install that lives where its `installed_path` says). The anchor file is authoritative — other files (manifest.json, setup.md) can be re-derived from the subroutine if missing; the `.md` file is the capability definition.
   3. Issue the stats in parallel across all capabilities for this collection. Implementations that cannot parallelize fall back to sequential — the result is the same, only the latency differs. For a typical 7-collection install, parallel completes in 1–2 seconds; sequential ~10–20 seconds.
   4. `canonicalAnchorsMissing` is **true** if ANY stat returns "not found." Errors other than not-found (permission denied, network timeout) are treated as "unknown": skip the filesystem check for this collection this run, do NOT set `canonicalAnchorsMissing`, and let the other drift criteria apply. A transient failure should not cause spurious notices.
   5. **Bundled-scripts sub-check (added in core 3.29.0).** If collection C ships bundled scripts (`aifs_exists("{base}/apps")` is true, `{base}` = C's read base), also stat `members/{member_hash}/installed/{C}/apps/` locally. If the directory is absent, set `appsMissing` — a drift condition in its own right, independent of `canonicalAnchorsMissing`. This is the third and now most common drift class on this install base: every member who installed a collection before core 3.29.0 has correct capability files and no `apps/` at all, and without this check the sweep reports the layout complete while every `{apps_path}` invocation in that collection fails. The same "unknown on non-not-found errors" rule in item 4 applies.

   **4.2. Notice format on filesystem-drift detection** (added in core 3.7.3). When `canonicalAnchorsMissing` is what triggers the drift classification, surface this line in the apply-updates progress narration immediately before invoking the subroutine:

   > "Detected filesystem drift on collection `{C}`: {N} of {M} installed capabilities are missing from the canonical install layout (`installed/{collection}/{type}/{name}/`). Re-syncing now."

   Where `{N}` is the count of capabilities with missing anchor files, `{M}` is the total installed capability count for the collection. The notice is informational; the subroutine then runs and (per its current step 5) dual-writes to both legacy and canonical paths, populating the missing canonical anchors.

   When `appsMissing` is what triggers the classification (with or without missing anchors), surface instead:

   > "Collection `{C}` bundles scripts that aren't on this machine yet (`installed/{C}/apps/`). Materializing them now."

4.5. **Drop entries for collections the member no longer has capabilities from (finding 82).** For each key in `manifest_sync` or `manifest_sync_subroutine_revision` that isn't in the effective set from step 3 — e.g. `agent-index-core` once Step 1.6 item 8 or a retired-capability archive removed the member's last core capability — remove the key from both objects and from `known_capabilities` and write `member-index.json` (silent). Otherwise the entry stays frozen at the version of the last sync (3.22.4 / revision 4 on ms_prod_10) and reads as drift that nothing can repair. If the member later installs from that collection, the install records a fresh entry (Phase 6 step 3).

5. After the loop, both `manifest_sync` and `manifest_sync_subroutine_revision` fields reflect the current synced state and the subroutine revision that last completed for every collection the member has installed.

**First-run sweep behavior on pre-3.6.1 installs.** On the very first 3.6.1 apply-updates run, no collection has a `manifest_sync` entry, so every installed collection is detected as drifted. The subroutine runs for each — for a typical 7-collection / 45-capability install that's ~135 `aifs_read` calls plus writes. Bounded, acceptable, and idempotent (subsequent runs only sweep collections that actually changed). This is the same backfill behavior promised in the 3.6.0 CHANGELOG but couldn't deliver due to the spec bug; the 3.6.1 placement actually delivers it.

**Partial-failure recovery.** If the subroutine fails partway through a collection (e.g. one `aifs_read` errors), `manifest_sync[C]` is left at its prior value (NOT advanced). The next apply-updates run detects the same drift and retries. More robust than a one-shot boolean gate.

**Cost on a no-op run.** If everything is already synced, Phase 4.5 reads `org-config.json` (one remote read) plus N parallel `aifs_stat` calls — one per installed capability, ~45 for a typical install — to power step 4.1's filesystem-existence sub-check. Parallelized, the stat batch completes in 1–2 seconds against the gdrive backend. No file reads, no file writes. Cheap enough to run every invocation. (Pre-3.7.3 the cost was just the single `org-config.json` read; the N stats were added to close bug `20260519-8d20ea22-2`.)

**First-run sweep on pre-3.7.3 installs with legacy-layout-only state.** On the very first 3.7.3 apply-updates run for any install whose canonical install layout (`installed/{type}/{name}/`) is empty for one or more collections — typical of pre-3.6.x installs that never had a collection upgrade trigger the dual-write — step 4.1's filesystem check classifies every such collection as drifted. The subroutine runs for each and dual-writes to both paths via its existing step 5, populating the missing canonical anchors. For an install with all 7 user collections in legacy-only state (~41 capabilities missing canonical anchors), that's ~123 `aifs_read` calls + ~123 `aifs_write` calls, parallelizable per-capability within each collection. Bounded; ~30–60 seconds added latency on first 3.7.3 update; surfaced in the per-cap progress narration. Subsequent runs are clean.

---

**Subroutine: sync local capability files for a collection at a target version** (called from Phase 4 step 3.5 and from Phase 4.5)

Given `(collection, targetVersion)`:

1. **Identify the capabilities to sync.** Read `member-index.json`'s `installed.skills[]` and `installed.tasks[]`, filter to entries with `collection === <collection>`. Each entry has `name` and (implicit by which array) `type`. **`{type}` in install paths is the singular `skill` or `task`** (finding 70) — the entry's type, as org-setup writes new installs. **When an entry has `installed_path`, write where it points** (some installs from 3.x record the plural `skills/`/`tasks/` folders there); never create a second copy under the other spelling. **Leave out orphans (`helperorphan`, finding 69):** once step 3 has read `coll` (read it before step 2), drop every capability whose `name` isn't in `coll.api[]` (entries may be strings or `{name}` objects) — the collection no longer has it, so its files can't be read. Say once per orphan: "{name} is no longer part of {collection} {coll.version}; it's left as installed but not synced. Remove it via '@ai:setup' (its files are archived)." An orphan is **not** a failure for step 8: sync the rest and advance `manifest_sync`. Before 4.0.1 the unreadable `permission-change-helper` definition failed the whole `agent-index-core` sweep on every run.

1.5. **Resolve the read base — backend-dependent (core 3.22.2, J0; gdrive order flipped in core 4.0.0, `memberpathreads`).** Read `org-config.json` → `installed_collections[]`, find the entry for `<collection>`. **On gdrive, `id:{folder_id}` is the primary and the path the fallback**: a non-Drive-member's root-level name lookup is unreliable and, before adapter 2.11.3, could resolve into another org's drive (finding 34). **On OneDrive keep the order below** — path primary, `id:{folder_id}` fallback:
   - **OneDrive primary: `base = "/{collection}"`** — the collection-root path. This is the read that works for a non-admin member on OneDrive: the all-members group holds `reader` on each collection root (install-collection cr01 / Migration 4), so the path is enumerable; and on OneDrive the path resolves against the configured **site drive**, which is where collection files live.
   - **Why this is the correction:** 3.22.0 (Option A / `memberapplynotdistaware`) made `id:{folder_id}` the *only* base. On OneDrive a **bare `id:{folder_id}` resolves against the member's OWN drive (`/me/drive`), not the site drive** where the collection lives, so every member collection read 404'd (`i1onedrivebreak`, ms_prod_9). The `/{collection}` path is not "legacy" — it is the correct site-drive read. Restoring it as primary fixes OneDrive and keeps gdrive working (org-setup proves the path read on both backends).
   - **OneDrive fallback: `id:{folder_id}`** — if the path read in steps 2–3 fails (read error / PATH_NOT_FOUND) AND a non-empty `folder_id` is recorded, retry that read against `id:{folder_id}`. This is the gdrive determinism/enumeration safety net (and on gdrive a bare id-anchor resolves globally). If both the path and the id-anchor fail (or no `folder_id` to try), treat the collection as unreadable: surface a logged notice (`"{collection}: not readable via /{collection} or id:{folder_id} — ask your admin to (re-)publish / grant access"`) and **skip** it (leave `manifest_sync[<collection>]` unadvanced so a later run retries). Never silently conclude success on an unread collection.

   All reads in steps 2–3 use `{base}/...` (the primary), falling back per above. **Note (cross-backend):** the bare `id:{folder_id}` anchor is backend-sensitive — global on gdrive, own-drive-scoped on OneDrive — which is exactly why the path is primary. (A future unification could use the qualified cross-drive anchor `id:{site_drive_id}:{folder_id}` on OneDrive; tracked separately, not required here.)

1.6. **Config-validity gate before any bulk write (core 3.22.0 — closes `applyerrorpollution`).** Before issuing the parallel reads/writes below, validate that `agent-index.json` and the just-read `org-config.json` parse as complete JSON, and that the first `aifs_*` probe returns a well-formed envelope (not a `CONFIG_ERROR`/`NOT_AUTHENTICATED`/parse error). **If any `aifs_*` call returns an error envelope or unparseable output at any point in this subroutine, ABORT the whole subroutine immediately — do not write the payload anywhere.** Historically (member apply session, ms_prod_9) a mount served a truncated `agent-index.json` (missing its final `}`), every `aifs-exec` call then returned `CONFIG_ERROR`, and the error text was **written into all 38 manifest files**. Guard rules, mandatory:
   - **Never persist a payload that parses as an aifs error envelope** (has an `error`/`code` shape, or contains `CONFIG_ERROR`/`NOT_AUTHENTICATED`/`PATH_NOT_FOUND` markers) or that fails the file's own format check (e.g. a `.json` artifact that doesn't `JSON.parse`). Treat any such read as a hard failure for that capability and abort.
   - **Validate-then-write:** every file written in step 5 must first pass a shape check (`.json` parses; `.md` is non-empty and not an error string). A read that fails the check aborts before the write.
   - **Bound the parallelism AND retry transient reads (J4, `aifsreadflaky`):** issue the per-capability reads in **small batches (≤ 4 concurrent)**, not an unbounded fan-out — the high-volume parallel run amplified the mount-tear exposure. **Concurrent `aifs_read` on OneDrive intermittently fails under load even at ≤4** (observed: a single file's read blipping repeatedly, ms_prod_9). So a transient read failure (network/throttle/empty result — NOT a parsed error envelope) is **retryable**: retry the individual read up to 3× with a small backoff (e.g. 0.5s, 1s, 2s) before treating it as a real failure. Keep the two cases distinct: a **transient read failure → retry** (then skip the collection if still failing, unadvanced); a **CONFIG_ERROR / error-envelope / unparseable payload → hard-abort the whole subroutine** (the applyerrorpollution guard — never write it, never push through). Do not conflate the two: don't abort the run on a retryable blip, and don't retry-then-persist an actual error payload.

2. **Read the three canonical files from remote** for each capability (issued in **bounded batches of ≤ 4 concurrent per the 1.6 gate**, not an unbounded fan-out). Every read is checked against the 1.6 guard before use:
   - `def_md = aifs_read("{base}/api/{name}.md")`
   - `setup_md = aifs_read("{base}/api/{name}-setup.md")` — if the file exists; some capabilities have no setup template, in which case `setup_md` is null.
   - `manifest_json = aifs_read("{base}/api/{name}-manifest.json")`

3. **Read the collection.json once** for this collection: `coll = aifs_read("{base}/collection.json")`. Use `coll.version` as the authoritative collection version for the manifest field sync below. (This is the value the org has on remote, which equals `targetVersion` in steady state.) Apply the 1.6 guard: if `coll` doesn't parse, abort this collection — do not proceed to write with a malformed `coll`.

4. **LF-normalize text content** (added in core 3.6.1; mechanic inlined here in core 3.7.4). Read the remote file's bytes; replace any `\r\n` sequence with `\n`; replace any standalone `\r` with `\n`; then write. Apply to all `.md` and `.json` content. When the install runs on a Windows host the file-write APIs default to applying CRLF; this normalization step makes the writes deterministic regardless of host OS (closes the data-shape side of bug `20260504-8d20ea22-7` for this code path).

5. **Write each file to the member-local install path(s).** The canonical install layout is the collection-qualified `members/{member_hash}/installed/{collection}/{type}/{name}/` — set `{install_dir}` to the entry's `installed_path` when it has one (resolved as in Phase 4.5 step 4.1), else to this (finding 70). The `{collection}` segment (added for bug `instdir`) prevents same-named capabilities from different collections from colliding on `installed/{type}/{name}/`; it is derivable here because each member-index entry records its `collection`. **Old-unqualified migration:** if a pre-`instdir` directory exists at the unqualified `members/{member_hash}/installed/{type}/{name}/`, move it to `{install_dir}` before writing (or, if `{install_dir}` already has content, archive the unqualified directory to a timestamped backup) so no stale duplicate is left behind — this piggybacks on the normal resync write and needs no separate migration script. Separately, while the pre-3.6.x legacy layout `members/{member_hash}/{type}/{name}/` still exists on a given install, continue writing to it too to keep it in sync (that single-layout migration is tracked separately and is not in scope here). Specifically write:
   - `{install_dir}/{name}.md` (from `def_md`)
   - `{install_dir}/{name}-setup.md` (from `setup_md`, if read)
   - `{install_dir}/manifest.json` — **a merge, not a replace** (bug `20261020-8d20ea22-232723-4284`). Take every field from `manifest_json` (the remote definition), then keep every key in the local file that the remote copy doesn't define. Those are the install records: `installed_date`, `provenance` and `presetup_unmet` as `org-setup` Phase 4b writes them today, and on older installs keys such as `installed`, `installed_by`, `install_path`, `setup_status`, `pre_setup_check` and `pre_setup_notes`. Never drop one (4.1.1 live test: a member install carried those six on all 71 capabilities). **`parameter_provenance` is merged key by key (cp-07, revision 9):** start from the local map; for each key the remote map defines, take the remote value (the author's declaration wins); keep a local key the remote doesn't define if the parameter still exists for this install — it has a `### {key}` block in the capability's local `setup-responses.md` (any section), or it is `apps_path` and `installed/{collection}/apps/` exists; drop other local keys. An empty or absent remote map therefore no longer wipes local entries. The merge never adds an entry and never changes a kept local value: in particular it never makes `apps_path` `org-mandated` (it stays `core-injected`, as step 5b records it). **End-marker keys:** never write a top-level `_file_end` or `_end` key, or any top-level key whose value is the string `AIFS:FILE-END`, and remove one already in the local file (core's manifests carry `_file_end`, other collections `_end`). **Re-evaluate the dependency fields** rather than keeping them: `missing_dependencies` = the names in the merged file's `dependencies.skills` and `dependencies.tasks` that this member doesn't have installed (per `member-index.json`; `agent-index-core` and `agent-index-marketplace` capabilities always count as installed, finding 90), and `dependency_status` = `complete` when that list is empty, else `incomplete`. This clears a dependency installed since, and catches one a newer version added. If `member-index.json` can't be read, keep the local values of both. If the local file is missing or doesn't parse, write `manifest_json` as is. Step 6 then sets `version` and `collection_version`. Idempotent: write only if the result differs.
   - **Stale duplicate (bug `20261019-8d20ea22-231132-1928`):** older installs also hold `{install_dir}/{name}-manifest.json`, a copy of the remote file under its remote name that nothing local reads and nothing updates. Remove it. If the delete is refused (a Cowork mount refuses deletes until the member grants folder-delete permission; finding 83), say one line — "Couldn't remove the old duplicate `{name}-manifest.json` (the folder doesn't allow deletes); it's unused and safe to leave." — and carry on. A refused delete is not a failure for this collection.

   **5a. Materialize the collection's bundled scripts (added in core 3.29.0).** Once per collection — not once per capability — after the per-capability writes above and before step 8 advances the sync fields:

   - If `aifs_exists("{base}/apps")` is false, skip. Most collections ship no scripts.
   - Otherwise copy `{base}/apps` to `members/{member_hash}/installed/{collection}/apps/`, preserving nested structure, LF-normalizing text content per step 4. Re-resolve the core-injected `apps_path` for this collection's capabilities (the developer collection's `marketplace-eligibility.md` § "Core-Injected Parameters (core 3.29.0+)"): stored **relative** as `members/{member_hash}/installed/{collection}/apps`, consumed absolute by joining onto the current runtime's `project_dir` at invocation. The local copy must end up matching `{base}/apps` exactly, apart from Python's caches — `apps/` is collection-owned and core-managed; nothing else writes there, so there is nothing to preserve and no merge to perform. **Overwrite files in place; don't remove the directory and re-copy (finding 83).** On a Cowork member install the mount refuses deletes until the member grants folder-delete permission, so a remove-then-copy stalls an unattended update. Write every remote file over its local copy, then delete only local files under `apps/` that the remote no longer ships. If a delete is refused, say one line ("Couldn't remove the retired script `apps/{path}` (the folder doesn't allow deletes); it's unused and safe to leave.") and carry on — a refused delete of a retired file is not a failure for this step.
   - Skip dotfiles in the copy (`.gitignore`, `.DS_Store`, any `.`-prefixed path segment except `.gitkeep`; finding 23), as publish-updates Step 0's skip-list does.
   - **Python's caches are not part of the comparison (cp-10, revision 9).** Under the local `apps/`, `__pycache__/` folders and `*.pyc` files (any depth) are never deleted as "no longer shipped", never counted or listed, and never a reason to call the collection out of sync; and they are not copied if a collection ships them.
   - `apps/` sits as a sibling of the `skill/` and `task/` folders (or `skills/`/`tasks/` where `installed_path` records them) under `installed/{collection}/`, never inside them, and never at the unqualified legacy paths — the old-unqualified and pre-3.6.x dual-write rules above do not apply to it. `apps/` is a 3.29.0 concept and has no legacy layout to reconcile.
   - On any failure to read or write a file the remote ships, treat the collection as failed for this run: do not advance `manifest_sync` (step 8), and let the next run retry. A partially materialized `apps/` is worse than none, because setup-time existence gates can pass against it. (A refused delete of a retired file, above, is not such a failure.)

   **5b. Record `apps_path` in each affected capability's setup-responses (added in core 3.29.1 — closes `appspathnotbackfilled`).** Materializing the directory without recording the parameter that points at it leaves `{apps_path}` unresolved on every install that predates 3.29.0 — the scripts are present and still uncallable. `org-setup` Phase 4a/4b writes `apps_path` for a *fresh* install; 3.29.0 shipped no equivalent for the *migration* path, so existing members received the files and nothing else. This step is that equivalent.

   For each capability of this collection in `member-index.json`, write `apps_path` into `members/{member_hash}/installed/{collection}/{type}/{name}/setup-responses.md` under the `## Org-Mandated Parameters` section, value `members/{member_hash}/installed/{collection}/apps` — **relative to `project_dir`, never absolute** (`appspathsandboxleak`):

   - **Canonical-format file** (a `## Org-Mandated Parameters` heading exists): add or replace the `### apps_path` block, keeping the `- **Value:**` single-line shape step 9 machine-parses. Leave every other parameter untouched.
   - **Legacy flat-YAML or prose file** (no `##` sections — e.g. `email-triage`'s `delivery_method: chat` shape, or the placeholder `"Installed with org defaults."`): do NOT rewrite it into canonical format here. Converting a member's setup state as a side effect of an unrelated resync is out of scope and risks losing values this step does not understand. Instead append a canonical `## Org-Mandated Parameters` section carrying only `apps_path`. Step 9's parser matches on the heading prefix and will find it; the legacy body above is left exactly as it was.
   - **Idempotent:** if the recorded value already equals the freshly resolved path, write nothing.
   - **Re-resolve, never carry forward.** The recorded value is a record of the last resolution, not an input to the next one (the developer collection's `marketplace-eligibility.md` § "Core-Injected Parameters (core 3.29.0+)"). Because the stored form is relative it no longer varies by machine or session, but this step still rewrites it on every run so a value left by 3.29.0/3.29.1 — an absolute path naming a dead Cowork sandbox — is replaced rather than preserved.
   - A capability whose collection ships no `apps/` gets nothing — do not write an empty or placeholder `apps_path`.

   Failures here are **not** collection-fatal: the files are already materialized and correct. Surface the capability that failed and continue; the next run retries. This differs deliberately from 5a, where a partial directory can pass an existence gate and mislead.

6. **Synchronize manifest.json fields** that are mechanically derivable from authoritative sources elsewhere:
   - `manifest.json` `version` ← the value of `version` in the freshly-written `{name}.md` frontmatter (parsed from the `.md` file just written).
   - `manifest.json` `collection_version` ← `coll.version` from step 3.
   - Idempotent: read current values, write only if different. No-op if both already match.

7. **Synchronize `member-index.json` `installed[].version` for this capability** (added in core 3.7.0). Locate the member-index entry for `{type: <type>, name: <name>}` and set its `version` field to the value of `version` in the `.md` frontmatter (the same value just written to `manifest.json` in step 6). This is the data-repair counterpart to the spec clarification in `org-setup` Phase 4 step 11 and Upgrading flow step 9 (also added in 3.7.0): both flows record the `.md` frontmatter version, not the collection version. Pre-3.7.0 installs frequently recorded the collection version here, producing spurious "local ahead of remote" rows in `check-updates`. The Phase 4.5 first-run sweep on a 3.6.x install will reconcile every capability's recorded version with its frontmatter. Idempotent: write only if different from the current value. **Also set the entry's `dependency_status` and `missing_dependencies`** to the values step 5 computed for the merged `manifest.json` (both directions: `incomplete` → `complete` and back; cp-06, revision 9), writing them when they are missing from the entry as well as when they differ. If the member-index entry is missing (the capability was uninstalled out-of-band): skip the write and surface a notice that the local install directory exists for a capability not in member-index.

8. **Runs last, after step 9.** **After all capabilities for this collection have been resynced successfully**, set `manifest_sync[<collection>] = coll.version` AND `manifest_sync_subroutine_revision[<collection>] = CURRENT_SUBROUTINE_REVISION` (currently 9) in `member-index.json` and write the file. **In the same write, record which capabilities the collection has (cp-01a, revision 9):** `known_capabilities` is an object keyed by collection name, each value the capability names in that collection's `coll.api[]` (entries are strings or `{name}` objects) at the last sync. Before setting `known_capabilities[<collection>]` to `coll.api[]`'s names:
   - if `known_capabilities[<collection>]` exists: `new` = `coll.api[]` names − the member's installed names for this collection − `known_capabilities[<collection>]`; if `new` isn't empty, add `{collection, version: coll.version, names: new}` to this run's `new_capabilities[]` (Step 6 item 3 names them);
   - if it doesn't exist (the first 4.3.0 run, or the first sync of a collection): record the baseline only and name nothing. A re-sweep at the same version adds nothing new, so the revision-9 re-sweep is silent too.

   Both sync fields advance together; if any capability failed in steps 2–7, step 5a, or step 9 (step 5b is non-fatal — see its own note), do NOT advance either field; the failure leaves them at their prior values, and the next apply-updates run retries.

9. **Reconcile setup-responses org-mandated values — a merge, never a replace** (added in core 3.7.6 for bug `20260527-8d20ea22-4`; made a merge in revision 8 for bug `20261019-8d20ea22-231131-155b`). For each capability just resynced in steps 2–7, bring the org-mandated values **it uses** into line with the org's `collection-setup-responses.md`, and leave every other block alone.

   Why a merge: `org-setup` Phase 4b injects into each capability only its own subset of the collection's parameters (create-project gets 3 of projects' 15). Comparing a capability's section with the whole canonical file counted every collection-level key as drift (73 of 73 capabilities on Dev Three), and replacing the section deleted step 5b's `apps_path` and any capability-specific key.

   **Mechanics:**
   - Read `{base}/setup/collection-setup-responses.md` once per subroutine invocation. Parse its `## Org-Mandated Parameters` section (older files use `## Parameters`; accept either): one `### {param_name}` block per parameter with a `- **Value:** {value}` line (`org-setup` Phase 4b step 8; finding 14). Flat-YAML or prose files carry no structured parameters: a safe no-op. Result: `canonical`, a map `param_name → value`.
   - **The keys a capability uses** are the `parameter_provenance` entries whose value is `"org-mandated"` in its `manifest.json` (the merged file from step 5). A capability with none uses no org-mandated parameters: skip it.
   - For each used key that `canonical` has:
     - Read the capability's local `members/{member_hash}/installed/{collection}/{type}/{name}/setup-responses.md` and find its `## Org-Mandated Parameters` section (match the heading prefix; the literal heading is usually `## Org-Mandated Parameters (from collection setup)`).
     - **Drift** = the key's block is missing, or its `- **Value:**` differs from `canonical`. Add or replace **that block only**.
   - A used key that `canonical` doesn't have: note it once ("{collection} setup has no value for `{key}`, which {name} uses; ask your admin to re-run the collection setup") and change nothing.
   - **Never remove a block.** A key removed from `parameter_provenance`, or changed from org-mandated to member-overridable, keeps its old block here; `org-setup`'s upgrade flow (reset parameters) is where that changes. Keys this step doesn't manage (`apps_path` from step 5b, capability-specific keys, keys an earlier revision added) stay exactly as they are, and so do the member-defined and role-suggested sections, `setup_status` flags, comments and frontmatter.
   - No `## Org-Mandated Parameters` section yet (e.g. a placeholder `setup-responses.md`) and at least one drifting key: insert the section directly after the YAML frontmatter, or after the title `# {capability} — Setup Responses` if there's none, holding just the added blocks.
   - **Idempotent:** a second run finds no drift and writes nothing.

   **Failure handling:** if `{base}/setup/collection-setup-responses.md` doesn't exist, the collection has no org setup values: there is nothing to reconcile, so this step is a silent no-op and counts as success. If it exists but can't be read (permission denied, or a read that still fails after the step 1.6 retries), skip this step for the collection with a notice (`"setup-responses reconciliation skipped for {collection}: {error}"`) and count it as a failure for step 8: don't advance `manifest_sync` or the revision for this collection, so the next apply-updates run retries (otherwise the revision would move past this step and it would never run again). A file without structured parameters (flat-YAML or prose) is the no-op described under Mechanics, not a failure. Either way, it doesn't block the other collections or the rest of apply-updates.

   **Idempotency contract:** the step is safe to re-run on the same install. If the org-mandated values a capability uses haven't changed at remote, no local writes happen. If they have changed (e.g., admin edited `collection-setup-responses.md` post-install), every member's local install picks up the new values for the keys each capability uses on their next apply-updates run.

   **First-run behavior (revision 8).** The bump from 7 to 8 re-sweeps every collection once. Steps 1–4 are no-ops on a synced install. Step 5 merges each `manifest.json` (restoring nothing that was already lost, but losing nothing more) and removes stale `{name}-manifest.json` copies. Step 5b rewrites `apps_path`, which also restores it on an install where an earlier step 9 deleted it. Step 9 adds or updates only the keys each capability uses; keys an earlier revision copied in wholesale are left in place (unused and harmless).

   **First-run behavior (revision 9).** The bump from 8 to 9 re-sweeps every collection once more: step 5 now merges `parameter_provenance` key by key and drops end-marker keys (cp-07; provenance already lost is not rebuilt), step 5a leaves Python caches out (cp-10), step 7 writes the dependency fields to member-index when they differ or are missing (cp-06), and step 8 records each collection's `known_capabilities` baseline without naming any capability as new (cp-01a).

   **First-run behavior on existing installs.** Pre-3.7.6 installs have `manifest_sync_subroutine_revision[*] ≤ 2`. The CURRENT_SUBROUTINE_REVISION bump from 2 to 3 in this release means Phase 4.5 classifies every installed collection as drifted on first 3.7.6 apply-updates run. The subroutine runs for each. Steps 1–7 are no-ops (already synced); step 8 advances the revision to 3; step 9 reads `collection-setup-responses.md` and re-injects org-mandated values for every capability with drift. For a 7-collection / 45-capability install with full drift, that's ~7 collection-setup-responses reads + up to ~45 local setup-responses re-injects. Bounded; ~10–20 seconds added latency on first 3.7.6 apply-updates; subsequent runs are no-op.

   **First-run behavior on existing installs (core 3.29.2).** An install that applied 3.29.1 sits at revision 6 with `apps/` materialized and an *absolute* `apps_path` recorded — in Cowork, one naming a sandbox from a finished session. The bump from 6 to 7 re-sweeps it and step 5b overwrites the value with the relative form. 5a is a cheap no-op (byte-identical re-copy). An install on 3.29.0 gets the 5b write for the first time; one on 3.28.x or earlier gets 5a and 5b together.

   **First-run behavior on pre-3.29.0 installs.** Those have `manifest_sync_subroutine_revision[*] ≤ 4`. The bump from 4 to 6 classifies every installed collection as drifted on the first 3.29.0 apply-updates run, which is exactly the intent: this is how existing members receive `apps/` without reinstalling anything. Steps 1–7 and 9 are no-ops on an already-synced collection; step 5a does the real work, and only for collections that actually ship scripts. On the current install base that is at most four collections, tens of files, a few seconds. Subsequent runs are no-op because the local directory is then present.

**Setup-responses: org-mandated values reconciled; member-defined and role-suggested values preserved** (3.7.6+; a per-key merge since revision 8). Pre-3.7.6, this subroutine did NOT touch setup-responses at all. Step 9 brings the org-mandated keys each capability uses (its `manifest.json` `parameter_provenance`) into line with `{base}/setup/collection-setup-responses.md`, without removing anything — closing the data half of bug `20260527-8d20ea22-4`. Member-defined and role-suggested values, as well as `setup_status` flags and comments, are preserved untouched. The `org-setup` upgrade flow (called from Phase 4 step 3) remains the one place that mutates the non-org-mandated portions of setup state, with the appropriate carry-forward / reset-parameter logic.

---

**Phase 5 — Natural language routing initialization**

Run this phase whenever the member's `routing.json` does not exist at `members/{member_hash}/profile/routing.json`, whatever the plan contains. It runs here at the end of an update, and from Step 2 when nothing is pending or no update log has been published yet (never on `--dry-run`) (CI-009: it used to run only with a pending core update, so a member with a missing file and nothing pending never got one). Earlier phases never create the file, so this phase always builds it complete.

1. Build the list of collections to scan for triggers. Start with `agent-index-core` and `agent-index-marketplace` (these are infrastructure collections whose triggers are always relevant but are not listed in `member-index.json`). Then add every unique collection name from the member's `member-index.json` installed capabilities. For each collection in this combined list, read the collection's `collection.json` from its read base (gdrive: `id:{folder_id}/collection.json`; see "Remote addressing").
2. Extract trigger entries from each collection's `api` array — entries using the object format with a `triggers` array. For collections other than `agent-index-core` and `agent-index-marketplace`, keep only entries whose capability is installed for this member in `member-index.json` (finding 90; same rule as Phase 4 step 4).
3. Build the initial `routing.json`:
   ```json
   {
     "version": "1.0.0",
     "member_hash": "{member_hash}",
     "last_updated": "{ISO timestamp}",
     "mappings": [
       {
         "phrase": "{trigger phrase}",
         "capability": "{capability name}",
         "collection": "{collection name}",
         "description": "{trigger description}",
         "source": "collection-default",
         "active": true
       }
     ]
   }
   ```
4. Check for cross-collection phrase collisions (two collections claiming the same phrase). If any exist, present the collision to the member and let them choose which collection handles it. Mark the unchosen mapping as `active: false`.
5. Present the complete routing table to the member:
   > "Natural language routing has been set up for your installed collections. Here are the phrases that will route to your capabilities:"
   Show the table organized by collection. Note that the member can customize these anytime via `@ai:preferences` (or "edit my routing").
6. Write `routing.json` to `members/{member_hash}/profile/routing.json`.

**Build it complete or not at all.** If any `collection.json` in the list can't be read (after the addressing fallback in "Remote addressing"), don't write `routing.json`. A partial file would never be completed, because this phase skips when the file exists. Don't fail the update either; say: "I couldn't set up your routing phrases this time ({collection} couldn't be read), so I'm still using the default phrases. Running `@ai:update` again will retry." Never write a file with no mappings, or one holding only member-custom phrases: the defaults are added only when the file is first built.

If zero triggers are found across all installed collections (all collections are still on pre-trigger versions): **do not write routing.json**. Skip this phase silently. The file's absence signals that routing initialization has not yet completed, and this phase runs again on the next `@ai:update`.

If `routing.json` already exists (the member has already been through this process, or `org-setup` created it): skip this phase entirely. Existing routing customizations are never overwritten by apply-updates.

**Phase 6 — New collection installs (optional)**

For each `collection-install` (on `--skip-optional`, each one counts as declined, as in step 2, without asking):

1. Present the collection to the member: "{display_name} ({category}) is newly available in your org. {description}. Would you like to install capabilities from it?"
2. If the member declines: skip. Record the decision — the member won't be asked again for this specific collection-install entry (tracked by noting the entry ID in the cursor advancement).
3. If the member accepts: install capabilities by reading definitions from the **org remote copy** (the admin already placed the collection there via install-collection) — NEVER by re-downloading from GitHub/marketplace, and NEVER by writing collection files to the org remote. Specifically:
   - **Resolve the read base — path-primary, id-anchor fallback (core 3.22.2, J0).** Use `base = "/{collection}"` as primary (the site-drive/path read that works for members on both backends — same as org-setup; see Step 1.5's rationale and the `i1onedrivebreak` correction), with `id:{folder_id}` as the fallback if the path read fails and a `folder_id` is recorded. Read `coll = aifs_read("{base}/collection.json")`. If neither resolves, fall through to the unreadable-base handling below.
   - **If `{base}` is unreadable** (e.g. `folder_id` absent AND the path won't resolve because the member lacks the all@ reader grant — bug cr01): surface "‘{display_name}’ isn't readable on the org remote yet — ask your admin to (re-)publish it or grant access (`@ai:publish-updates` / re-run `@ai:install-collection {collection}`)." Then SKIP this collection. Do **not** download-and-install, do **not** write any collection files to the org remote. (This is the cr02 safeguard: a non-admin member never performs an org-level collection install.)
   - Present available capabilities from `coll.api[]`; let the member select which to install.
   - For each selected capability, read its definition from `{base}/api/{name}.md` (+ `-setup.md`, `-manifest.json`), run the setup interview, and write the capability into the member's LOCAL workspace (same read+LF-normalize+local-write mechanics as the manifest-sync subroutine; reuse it). Local writes only.
   - Write to `member-index.json`; set `manifest_sync[<collection>]` and `manifest_sync_subroutine_revision[<collection>]` so the new install is recorded as synced, and `known_capabilities[<collection>]` to the names in `coll.api[]` (the subroutine's step 8), so a later upgrade has a baseline. Merge the triggers of the capabilities just installed into `routing.json` (Phase 4 step 4's rule — finding 90).
4. After installation (or skip): surface result and continue.

**Phase 7 — Collection removals (core 4.3.0: the installer removes them)**

For each `collection-remove` the member has capabilities from (local `member-index.json` only; this phase makes no remote read, so it works when the member's access to the collection's folder is already gone). A member with nothing from the collection: skip it silently. Removals are never deferred (Phase 0a).

1. For each capability with that `collection` in `member-index.json`: archive the folder its `installed_path` names (resolved as Phase 4.5 step 4.1 does: plural `skills/` / `tasks/` and paths relative to `members/{member_hash}/` included, finding 70), else `members/{member_hash}/installed/{collection}/{type}/{name}/`, to `members/{member_hash}/archive/{YYYYMMDDTHHMMSSZ}-{collection}/{type}/{name}/`, and any pre-3.6 `members/{member_hash}/{type}/{name}/` copy (when it is a different folder) to `members/{member_hash}/archive/{YYYYMMDDTHHMMSSZ}-{collection}/pre-3.6/{type}/{name}/`; then remove its `member-index.json` entry (only after its folders are archived, so a failed archive leaves the entry and the retry rule completes it). `{YYYYMMDDTHHMMSSZ}` is one timestamp per collection per run, so every folder this run archives for the collection lands in the same `archive/{YYYYMMDDTHHMMSSZ}-{collection}/`. `installed/{collection}/apps/` is archived to that archive folder too. Never delete: these are org-setup's "Removing an Installed Capability" mechanics without its per-item prompt (the plan was confirmed). Archive = copy, compare the byte count, then remove the original. **A refused delete** (a Cowork mount without delete permission, finding 83) is one line, not a failure: "Couldn't remove the old copy of {collection} from `installed/` (this folder doesn't allow deletes); it is archived and no longer used." A folder that doesn't exist is nothing to archive, not a failure: remove the entry. Archive `apps/`, then do steps 2–4, before removing the last remaining entry; step 5 follows the removal (so until steps 2–4 are done an entry remains, and the retry rule finishes them if this run stops). If an archive fails, stop this collection's removal there: leave its remaining entries, `apps/`, routing, `manifest_sync` and `deferred_ops` items as they are, skip steps 2–5, and say "Couldn't finish removing {collection} ({error}); your next `@ai:update` finishes it."
2. `routing.json` (if it exists and parses): mappings with `collection` = this collection: a `collection-default` is removed; a `member-custom` is set `active: false`, with "'{phrase}' pointed at {capability} in {collection}, which your org removed; it's switched off."
3. Remove `manifest_sync[{collection}]`, `manifest_sync_subroutine_revision[{collection}]` and `known_capabilities[{collection}]` from `member-index.json`.
4. Remove `{collection}` items from `deferred_ops[]`.
5. Say: "Removed {collection} from your workspace: {n} capabilities archived in `archive/{folder}`." `{n}` counts the capabilities whose folders this run archived, and `{folder}` is this run's `{YYYYMMDDTHHMMSSZ}-{collection}` (one timestamp per collection per run). When {n} is 0 (every capability folder was already archived or missing; an `apps/` archived by this run still goes to `archive/{folder}`), say "Removed {collection} from your workspace." instead.

A failure in one collection's removal is reported and the others continue; the cursor advances (Step 6) as usual.

**Retry is a standing rule.** This removal runs, and says its done line, through Step 3's "Removals to finish" (or Step 2's offer when nothing is pending), with Phase 4.5 step 4 as a fallback on a resumed plan (Step 1 → Step 5, where Step 3 didn't run; otherwise Phase 4.5 uses Step 3's read and adds nothing the confirmed plan didn't show), for any collection whose org-config entry has `status: "removed"` **and** whose removal is published (`/shared/updates/published-state.json` `installed_collections[]` no longer lists it; read with the same addressing as the update log; unreadable or unparseable → not yet published, remove nothing, no plan line) and from which the member still has `member-index.json` entries, instead of the "in member's installs but not in org-config" notice. So a removal that failed, or one a member skipped by declining the plan, is completed on a later `@ai:update` without a new update entry. Until the admin publishes, `@ai:update` removes nothing.

**Phase 8 — Org config changes (informational)**

If `org_config_updates` is non-empty: surface a brief summary of what changed:
> "Your org's configuration has been updated: {change descriptions}."
> {If role changes affect the member's current role}: "Your role ({role name}) has updated default collections. Say '@ai:setup' to review what's newly available."

---

### Step 6: Advance the Cursor and Confirm

After all phases complete (or after the member has declined all optional items):

1. Re-read `member-index.json` from disk, then update it with `"last_applied_update": "{target_cursor}"` (the ID of the last entry in the pending batch) **and** `applied_commits[<repo name>]` = the `commit` of every operation applied this run that carried one, and `last_updated` (the current ISO time), in the same write (shell-first: compose the whole file, one redirect, read it back and parse it). Operations declined, held back (Phase 0a) or failed record nothing. The key (core 4.3.0, the repo name the clone record `.agent-index/clone-resolution.json` uses):
   - `core-update` → `agent-index-core`; `marketplace-update` → `agent-index-marketplace`;
   - `collection-update` / `collection-install` → the last path segment, without `.git`, of the collection's org-config `installed_collections[].repo_url`; if that is absent, of the operation's `repo_url`; if both are absent, `agent-index-marketplace-{collection}`, with the summary line "recorded {collection}'s commit under its default repo name";
   - `adapter-bundle-update` → not recorded here (it carries a bundle checksum, not a commit).
   An existing key that isn't a repo name (a URL, as some earlier runs wrote) is rewritten to its last path segment (without `.git`) in the same write; if that collides with an existing key, the value from this run wins.
2. If `pending-update-plan.json` exists, set its `status` to `"resolved"` (with `resolved_at`) — don't delete it: on a Cowork member install the mount refuses deletes until the member grants folder-delete permission, and an unattended run would stall here (finding 83). Step 1 ignores resolved plans. Remove `core_version_before_sync` from `member-index.json` if it's still there
3. Surface the completion summary:

> "Updates applied successfully.
> {Summary of what was done: N capabilities upgraded, N new capabilities installed, CLAUDE.md refreshed (takes effect in your next session), Phase 7's "Removed {collection} from your workspace…" lines, etc.}
> {Any items skipped or deferred}
> You're now current through update #{target_cursor} (published {date})."

After the summary lines, one line per `new_capabilities[]` item (the subroutine's step 8, cp-01a), naming at most 10 names, then "and {n} more": "New in {collection} {version}: {names}. To add one, say '@ai:setup' and ask to install it by name (for example, 'install {first name}')." Nothing is installed or removed and no question is asked. A capability the member doesn't add is not named again (it is in `known_capabilities` from then on).

If no operation was applied this run (every one held back, declined or skipped, e.g. Phase 0a step 3 or 3a held everything back), say "Nothing else to apply." in place of "Updates applied successfully.", followed by the held-back or declined lines. With entries pending, keep the "You're now current through update #{target_cursor}" line: the cursor still advances.

---

## Directives

### Remote Filesystem Access

**Remote addressing (`memberpathreads`, findings 34/36) — Google Drive orgs.** A member who isn't a member of the org's Shared Drive can't look up root-level names reliably, and before gdrive adapter 2.11.3 such a lookup could land in another org's drive. On gdrive, read the org's top-level resources by id anchor, and use a path only as the fallback. **On OneDrive, use the paths** (path first, id as the fallback): there a bare `id:` resolves against the member's own drive, not the org's site drive.

| Resource | Read as |
|---|---|
| `/org-config.json` | `id:{org_config_id}` (local `agent-index.json` → `remote_filesystem.connection.org_config_id`); on OneDrive `/org-config.json`, which never depends on `org_config_id` (finding 63) |
| `/members-registry.json` | `id:{resource_ids.members_registry}` (from org-config) |
| `/shared/...` (update log, `latest.json`, bootstrap zip) | `id:{resource_ids.shared_root}/...` |
| `/{collection}/...` on gdrive (core, marketplace, collections) | `id:{folder_id}/...` (org-config `installed_collections[]`) |
| `/CLAUDE.md` | the copy inside the bootstrap zip, verified against the entry's hash |

Everywhere this task says "read base" or names an `id:` form, apply this rule. If a read by path returns content whose identity doesn't match this org (an `org-config.json` with another `org_id`, a `collection.json` version that disagrees with org-config `installed_collections[]`), discard it and re-read by id. Never fall back to the storage connector.

**Scratch files: `mktemp` only (bug `20260928-8d20ea22-140909-e0a9`, `staletmpinject`).** In Cowork, `/tmp` holds files left by other sessions that this session can neither overwrite nor delete, so a fixed name like `/tmp/ul.json` or `/tmp/oc.json` silently keeps another session's bytes. Stage every remote read (update log, `latest.json`, org-config, registry) in a directory this run creates with `mktemp -d`, never a fixed `/tmp/<name>`. Don't put `2>/dev/null` in front of the redirect (it hides the redirect's own error). After each staging read, check the exit status and that the file is non-empty and parses before using it; on any failure stop that step loudly, never fall through to what was already there.

All `aifs_*` operations are invoked via the on-demand executor shell wrapper: `bash <project_dir>/mcp-servers/filesystem/aifs-exec.sh <tool_name> '<json_args>'`. Each call runs a fresh Node process, executes one operation, and exits. There is no persistent server or bridge. If the shell wrapper is not found, the exec bundle is missing from the install — surface an error and suggest '@ai:member-bootstrap'. In Cowork, `<project_dir>` resolves to the mounted workspace directory containing `agent-index.json`.

### Running the move script

The private-space move (Migrations 1 and 2, Step 4.5) is done by core's script `lib/member-space-move/move.js` (its `README.md` has the modes, arguments and results). It is the member's own executor with exactly the member's access; it never calls `aifs_share` (sharing goes through `internal/permission-changes.md`, Step 4.5 item 6).

**Fetching it** (once per run, before its first use):
- If `<project_dir>/agent-index-core/lib/member-space-move/move.js` exists (an admin's clone), run that copy (it finds `../permission-changes/permission-changes.js` beside it).
- Otherwise read `/agent-index-core/lib/member-space-move/move.js` and `/agent-index-core/lib/permission-changes/permission-changes.js` (plain paths) and write them byte-exact to `<project_dir>/.agent-index/tmp/lib/member-space-move/move.js` and `<project_dir>/.agent-index/tmp/lib/permission-changes/permission-changes.js` (the script requires the second by that relative path). Check that each file's last non-blank line is `// AIFS:FILE-END`; a file without it is re-read once. Still incomplete → run neither, say "I couldn't load the space-move tool completely; try `@ai:update` again later.", and carry on with the update (the move is never required for it).

**Calling it:**
- Write an args file in a directory made with `mktemp -d` and run `node <script> <args file>` (one argument, so Git Bash never rewrites a path). The args file holds `project_dir`, `member_hash`, `mode` (`inventory`, `copy`, `prepare`, `regrant-plan`, `catch-up`, `switch` or `status`), `org` = `{org_uuid, org_id, org_name, drive_id, all_members_group}` from the org-config this run read (`remote_filesystem.connection.drive_id` and `all_members_group`; read org-config as § "Remote addressing" says if this run hasn't yet). On OneDrive, also put `drive_root_id` in `org`: the `id` from `aifs_stat("id:{drive_id}:root")` (the document library's root folder; one stat per run, before the first `regrant-plan`; `drive_id` = the org's). If that stat fails, leave it out. On Google Drive leave it out. The args file also holds `member_identity` = the member's own `{email, sharing_identity}` (their registry entry), and as the mode needs: `phase` (`catch-up`: `pre_switch`, `post_switch` or `other_install`), `old_folder_id` (`inventory`), `full` (`inventory`), `declined_rows`, `unknown_named` and `accept_unreadable` (`regrant-plan`; Step 4.5 item 6), `accept_unscanned` (`switch` and `catch-up`, only after the member answered "go on"; Step 4.5 item 8), `regrant_result_file` (`catch-up` with `phase: "pre_switch"`, and `switch`; Step 4.5 item 7), `continue: true` (a re-invocation after `partial` in this run). Pass `budget_s: 40` if the host's shell window turns out to be about 45 seconds; otherwise leave it out (150 s).
- Always read the one JSON object on stdout (`result`, `mode`, `state`, `next`, `reason`, `counts`, `summary`, `member_lines`, `errors`, `estimate_minutes`), never the exit code alone. `result: "partial"` (`reason: "budget"`) → run the same mode again with the same args plus `continue: true` until it returns `ok` or `stopped`. `result: "script_error"` → say "The space-move tool hit an error ({errors}); nothing more was changed. Say `@ai:update` to try again." and carry on with the update. `reason: "not_signed_in"` → restore the sign-in (CLAUDE.md) and run the mode again (a connection problem comes back as `remote_error`, not `not_signed_in`, so it never starts a sign-in).
- **Stop reasons** (every mode; a step's own list above takes precedence for the reasons it names). On `stopped`, by `reason`:
  - `concurrent_run` → "Your space move is running on another computer right now. Let that one finish, then say `@ai:update` here."
  - `target_in_use` → "Your My Drive already has a folder named {space} with files in it, so I haven't copied anything into it. Ask your admin." (`{space}` = `Agent-Index-Private-{org_uuid}`; OneDrive: "your OneDrive"), then carry on with the update.
  - `copy_failed`, `verify_failed` → show `member_lines`; nothing is switched (Step 4.5 item 7: go to Step 5).
  - `not_ready` → run the mode named in `next`, then the one you asked for (for `next: "regrant-plan"`, that means Step 4.5 item 6, then item 7).
  - `inventory_missing` → run `inventory` with `full: true` again, then this mode.
  - `record_mismatch` → show `member_lines` (the script's line says whether you were switched over); carry on with the update.
  - `regrant_needed`, `regrant_incomplete`, `sharing_extra` → Step 4.5 items 6–8.
  - `already_moved` → "Your space was already moved from another computer; I'll use the new one.", then run Migration 1 step 2 (and 2a) again now, and re-read `member-index.json` (Step 4.5 item 8).
  - `handshake_not_written`, `local_write_failed` → "Your space move stopped while I was updating your org's links. Say `@ai:update` to finish it."
  - `not_on_org_drive` → nothing; `other_org` → Step 4.5 item 3's line.
  - `remote_error` -> show `member_lines` when there are any; otherwise one line from `errors` or `detail`. Then carry on with the update. (`detail: "sharing_unreadable"` is handled at Step 4.5 item 6, and `detail: "pointer_scan_failed"` at Step 4.5 item 8.)
  - `no_record`, `rules_unavailable`, `adapter_too_old`, `switch_in_progress` → one line from `reason`, `errors` or `detail`, then carry on with the update.
  - Any reason not listed here → one line from `reason`, `errors` or `detail`, then carry on with the update.
  An `ok` result with `reason: "report_not_updated"` (the move report couldn't be updated) → show `member_lines`; the mode itself succeeded.
- `member_lines` hold ready-to-show lines that name files; show them to the member only.
- Never edit the progress record (`.space-move/progress.json`) or the move report by hand, and never run two modes at once.
- **After any move mode returns, re-read `member-index.json` from disk before any later write to it in this run.** The `switch` mode and Migration 1 change `member_folder_id`; a later write composed from a copy read earlier would put the old space back.

**`--dry-run`:** only `status` may run; no other mode runs (a dry run may fetch the script into `.agent-index/tmp/`; it changes nothing else).

### Behavior

This task is the member's primary update mechanism. It should feel reliable and predictable. Members should trust that running `@ai:update` will bring them current without breaking anything.

Present the plan clearly before executing. Members should always know what is about to change before it changes. The plan presentation in Step 4 is not optional (except when the merged plan is empty; Step 3).

For collection upgrades that require member input: explain what changed and why input is needed. Reference the upgrade script's migration notes when available. Don't just dump parameter questions without context.

For new collection installs: present them as opportunities, not obligations. The member decides whether to install. Use the collection's description and category to help them decide — don't oversell.

Keep progress visible throughout. For multi-capability upgrades, announce each one as it's processed so the member has a sense of progress.

### Delegation to org-setup

This task delegates capability-level operations (upgrades and installs) to the org-setup skill's existing flows. It does not re-implement setup interviews, upgrade script processing, alias collision handling, or dependency resolution. Those are org-setup's domain.

The division of responsibility:
- `apply-updates` owns: reading the update log, merging entries, building the plan, orchestrating the execution order, managing the cursor, handling adapter and CLAUDE.md updates
- `org-setup` owns: capability installation, setup interviews, upgrade scripts, dependency trees, alias collisions, manifest and setup-responses writes

When delegating to org-setup, pass the necessary context: which collection, which capabilities, the target version, and whether this is an upgrade or a fresh install. Org-setup handles the rest.

### Merge Correctness

The merge algorithm in Step 3 must produce a correct net plan regardless of how many entries are pending or how they overlap. The key invariants:

- For any given target (collection, infrastructure component, CLAUDE.md, adapter), only one operation should exist in the merged plan
- The `from_version` in merged operations must reflect the member's *actual current state*, not the operation's original `from_version` (which reflected the org state at the time of that publish)
- Install-then-remove cancels out. Install-then-update becomes install-at-latest. Update-then-remove becomes remove. Remove-then-install (an uninstalled collection brought back) drops the removal: an update for a member who still has capabilities from it, else the install (core 4.3.0).
- An operation carrying a `commit` is never skipped for having the same (or a lower) version than installed (channel candidates and channel→release moves).
- `applied_commits` is keyed by repo name, as in the clone record (Step 6).
- The cursor advances to the last entry ID regardless of which individual operations were applied, skipped, or declined — the cursor tracks what was *processed*, not what was *accepted*

### Constraints

Never modify org files on the remote filesystem (collections, org-config, registry, `/shared/updates/`). This task reads them and writes the member's local workspace. The only remote writes are to the member's own space and handshake, by the standing migrations that maintain them (Migration 2 creates the space and writes the handshake; Migration 7 writes the space's `org.json`), **and the private-space move (Step 4.5, Migrations 1 and 2): the new space, its progress record, the handshake, the move report next to it, and, at the switch and in later catch-ups only, the member's own pointer files in the org's shared indexes** (`applyremotewrites`, finding 51).

Phase 7 writes inside `members/{member_hash}/installed/` as the installer (it archives a removed collection's capabilities and `apps/`), as Phase 1 step 8 does for retired capabilities.

Never skip the plan presentation (Step 4) unless resuming from a pending plan (Step 1), where the plan was already presented in the previous session, or the merged plan has no operations (Step 3 finishes as up to date).

Never advance the cursor without completing or explicitly declining all operations in the merged plan. If the session must end mid-plan (interrupted: session ended mid-update), create `.agent-index/install-state/` if it doesn't exist (it is a folder beside the file `.agent-index/install-state.json`, which some installs have instead), then write `pending-update-plan.json` with `"status": "pending"` and the remaining operations (Step 1's resume path) and leave the cursor unmoved — the cursor advances only when the plan is fully resolved.

<!-- RECONSTRUCTED 2026-06-10: final-sentence completion of a tail lost to truncation (bug 20260608-8d20ea22-003039-trunc); reviewed and approved by Bill. -->

<!-- AIFS:FILE-END -->

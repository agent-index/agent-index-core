---
name: session-start
type: task
version: 3.5.0
collection: agent-index-core
description: Executes automatically at the start of every Cowork session to load member context, register installed capabilities, and surface system notices before any member interaction.
stateful: false
produces_artifacts: false
produces_shared_artifacts: false
dependencies:
  skills: []
  tasks: []
external_dependencies:
  - name: Remote filesystem exec bundle
    description: The aifs-exec bundle and shell wrapper must be present in the local install for remote connectivity checks, org config reads, and update checks. The shell wrapper (aifs-exec.sh) is called via bash for each operation — no persistent server process is needed.
reads_from: null
writes_to: null
---

<!-- ci025-addressing-exception: this update-path task keeps its id-anchor reads until core 4.4.0, so a member on an older adapter can always run the update that brings the new one (CI-025 technical design §8.3; kept in core 4.3.0, Q4). Remove in core 4.4.0, together with CLAUDE.md's "On an older adapter" paragraph. -->

## About This Task

The Session Start Task is the foundation of every agent-index session. It runs automatically and silently before any member interaction begins. Its job is to reconstruct the member's working context from the member's local workspace and the org's remote filesystem so that Claude arrives at the first member interaction already oriented — knowing who the member is, what capabilities they have installed, what aliases and natural-language phrases invoke those capabilities, and whether anything in their environment requires attention.

This task does not perform work on behalf of the member. It performs work on behalf of the system, so that every subsequent interaction in the session is informed and capable rather than cold and generic.

Because this task runs before the member can intervene, it is designed to be fault-tolerant. Partial context is better than no context. If later steps fail, Claude surfaces what is missing and continues with what it has. The only unrecoverable failure is the inability to read the member index — without it, Claude cannot know what this member has installed and cannot provide a meaningful session.

### What a Member Experiences

In a correctly configured environment, the member experiences nothing unusual — Claude is simply ready. At the configured verbosity level, Claude may confirm readiness with a brief summary. At `silent`, nothing is surfaced unless there are notices that require attention (deprecation warnings always surface regardless of verbosity).

If something went wrong during session start, Claude surfaces a clear, specific notice about what is missing and offers to resolve it before proceeding.

### What This Task Does Not Cover

This task does not install, upgrade, or configure anything. It does not interact with the collection layer or the marketplace. It does not make decisions about the member's work. It is purely a context-loading and notice-surfacing operation. It reads from both local files (member workspace) and remote files (org config, members registry, collection versions via the `aifs-exec.sh` on-demand executor), but never writes to either.

---

## Workflow

### Step 1: Read Member Index

Compute the member's `member_hash` by taking SHA256 of the member's lowercase email address (from Cowork session context) and using the first 16 hexadecimal characters. Read the local file `members/{member_hash}/member-index.json` from the project directory.

Parse the full contents. Register all installed skills and tasks into session context including: name, collection, installed path, version, assigned alias, alias override (if set), and EOL date. The effective alias for each entry is the `alias_override` if set, otherwise the `alias` field.

This step is the only hard dependency in the entire sequence. If `member-index.json` cannot be found or cannot be parsed:

**On success:** Proceed to Step 1.5 with full registry loaded.

**On failure:** Halt session start. Surface the following to the member:

> "I wasn't able to load your agent-index member index. This file is required to know what skills and tasks you have installed. This usually means your member profile hasn't been set up yet. To fix this: if you haven't set up agent-index yet, say **'set up my agent-index member workspace'** to begin. If you have set up before and need to reconnect to remote storage, say **'@ai:member-bootstrap'** to re-authenticate."

Do not proceed with any further steps. Do not attempt to infer installed capabilities from the filesystem directly.

---

### Step 1.5: Load Routing Mappings

Load the member's natural-language routing phrases so requests route through them (CLAUDE.md § "Routing rules"). This step is local only: it makes no remote calls and never writes.

Read `members/{member_hash}/profile/routing.json` with native file tools. From its `mappings`, keep only those with `active: true`. Build a compact routing table in session context, one line per capability, grouped by collection:

```
{collection}/{capability}: phrase | phrase | phrase*
```

Mark a phrase with `*` when its `source` is `member-custom`, since custom phrases win over collection defaults. Drop `description` and every other field: they are for the preferences view, not for matching. Do **not** write the compact table to a file. It is rebuilt from `routing.json` every session, so there is only ever one copy to keep in sync.

The compact table, not the raw file, is what the session keeps. The raw file is several times larger (about 60 KB for a typical member, against about 8 KB compacted) and would be charged to every session.

**On success:** the routing table is loaded. Proceed to Step 2.

**If `routing.json` does not exist** (members set up before core 4.0.0 who haven't run an update since; `org-setup` creates it for new members): routing uses the default mappings (`runtime-reference.md` § "Default Natural-Language Mappings"). Queue one advisory notice for Step 8: "You don't have a personal routing file yet, so I'm using the default phrases. Running `@ai:update` creates one." Proceed to Step 2.

**If `routing.json` exists but cannot be parsed:** do not repair or rewrite it. Routing uses the default mappings. Queue one advisory notice for Step 8: "Your routing file couldn't be read, so I'm using the default phrases. Say 'show my phrases' to check it." Proceed to Step 2.

Never halt session start over routing. A missing or broken routing file degrades matching to the defaults; it does not block the member.

---

### Step 2: Check Remote Filesystem Connectivity

The remote filesystem is accessed through the on-demand executor — a shell wrapper (`aifs-exec.sh`) that runs a single Node process per operation and exits. There is no persistent server process, no bridge, and no port management. Each call is independent and self-contained.

First, locate the exec shell wrapper. Read `remote_filesystem.exec.shell_wrapper` from `agent-index.json` to get the relative path (default: `mcp-servers/filesystem/aifs-exec.sh`). Verify the file exists at that path relative to the project directory.

**If the shell wrapper is not found:** Proceed to Step 3 with a notice queued for Step 8:

> "The remote filesystem tools aren't available — the exec bundle is missing. You can still use your installed skills and tasks this session. Say '@ai:member-bootstrap' if you need help, or ask your org admin for an updated bootstrap zip."

Skip all subsequent remote operations (Steps 5 and 7 depend on remote access and will be skipped per their existing remote-unavailable handling).

**If the shell wrapper is found:** Call `aifs_auth_status` to verify authentication:

```bash
bash <project_dir>/mcp-servers/filesystem/aifs-exec.sh aifs_auth_status
```

Parse the JSON response.

**If `authenticated: true`:** Confirm connectivity by calling `aifs_exists`:

```bash
# gdrive
bash <project_dir>/mcp-servers/filesystem/aifs-exec.sh aifs_read '{"path":"id:{org_config_id}"}'
# onedrive
bash <project_dir>/mcp-servers/filesystem/aifs-exec.sh aifs_read '{"path":"/org-config.json"}'
```

`{org_config_id}` is local `agent-index.json` → `remote_filesystem.connection.org_config_id`. **On Google Drive, read org-config by id, not by path** (`memberpathreads`, core 4.0.0 live test): a member who isn't a Shared Drive member can't resolve `/org-config.json` reliably, and before gdrive adapter 2.11.3 that lookup could return another org's file. **On OneDrive keep the path** (`aifs_read("/org-config.json")`; a bare `id:` there resolves against the member's own drive and returns `FILE_NOT_FOUND` — finding 63; the only id fallback there is `id:{drive_id}:{org_config_id}`). Rule: runtime-reference.md § "Addressing: Owned Content and Sharing". If the read succeeds and its `remote_filesystem.connection.drive_id` (OneDrive: `site_id`) equals the local `agent-index.json` value, remote connectivity is confirmed; keep the parsed org-config for the later steps. Proceed to Step 2.5.

**Google Drive with no `org_config_id`** (core 4.3.0; the field is missing or empty in local `agent-index.json`): read `aifs_read("/org-config.json")` by plain path instead (the executor finds it through its org map, or by name on the org's drive), with the same `drive_id` identity check, and queue an advisory notice for Step 8: "Your install is missing one setting (`org_config_id`) that helps it find your org's files quickly, so some tasks may be slow or fail. Say `@ai:update` and I'll add it." A read that succeeds and passes the check confirms connectivity, as for the id read: proceed to Step 2.5. A read that fails or belongs to another drive is the connectivity warning below, as for the id read.

**If `authenticated: true` but the org-config read fails (or belongs to another drive):** Proceed to Step 3 with a connectivity warning queued for Step 8. The member can still use locally installed capabilities.

> "The remote filesystem is authenticated but the org configuration could not be read. You can still use your installed skills and tasks this session, but you won't be able to install new capabilities or check for updates until connectivity is restored. Say '@ai:member-bootstrap' if you'd like to troubleshoot."

**If `authenticated: false` with `needs_auth: false`, or with `reason` `credential_lock_busy`, `network_error`, `tls_or_proxy_error` or `credential_write_failed`** (gdrive adapter 2.11.5+, bug `20260822-8d20ea22-143449-a1c4`; `credential_lock_busy` from gdrive 2.13.0 / onedrive 2.9.0, bug `20261118-68dff8bf-143550-c1a2`): this is not an expired sign-in, so do **not** start re-authentication and don't suggest `@ai:member-bootstrap`. Tell the member in one line, by reason, using the result's `saved_identity` and `detail` (`{email}` = `saved_identity`; `{service}` = Google Drive or OneDrive; `{detail}` = the first sentence of the adapter's `detail`, at most 120 characters):
- `credential_lock_busy`, or `needs_auth: false` with a reason not listed below: "Another agent-index session on this computer is renewing your sign-in right now, so I'm carrying on as {email}. Nothing to do; if a file call fails in the next minute, I'll retry it." (No `saved_identity`, as on an older adapter: "Another agent-index session on this computer is renewing your sign-in right now, so I'm carrying on with your workspace on this computer. Nothing to do; if a file call fails in the next minute, I'll retry it.")
- `network_error`, `tls_or_proxy_error`: "I can't reach {service} right now ({detail}). You're still signed in; I'll retry on the next step. If it keeps happening, check your network or VPN."
- `credential_write_failed`: "I couldn't save your renewed sign-in on this computer ({detail}). You're still signed in for now. If this repeats, check the agent-index folder isn't read-only or full."

Then continue to Step 3. Steps 5 and 7 run as usual; a remote call there that fails for the same reason is treated as remote-unavailable, with no second notice.

Any other reason (`expired`, `revoked`, `no_credential`, `refresh_failed`, or none):

**If `authenticated: false`:** Do not halt — the member index was already loaded in Step 1. Automatically invoke the member-bootstrap re-authentication flow (do not ask the member to invoke it manually). Surface a message by `reason`: when it is `expired`, "{account} rejected your saved sign-in (it was revoked or has expired), so you need to sign in again on this computer. I'll start that now. Never copy sign-in files from another computer." (`{account}` = Google or Microsoft); for any other reason, "Your remote filesystem credentials have expired. Let me help you reconnect." Then run the member-bootstrap re-authentication steps inline. If re-authentication succeeds, remote connectivity is restored for the remainder of the session — run the org-config read under "If `authenticated: true`" above and continue as there (Step 2.5 on success, then Step 3). If re-authentication fails (member cancels, OAuth errors, or the flow cannot complete), proceed to Step 3 with a notice queued for Step 8:

> "I wasn't able to restore your remote filesystem connection. You can still use your installed skills and tasks this session, but you won't be able to install new capabilities or check for updates until you re-authenticate. Say '@ai:member-bootstrap' to try again."

**If `aifs_auth_status` itself errors (exec fails or times out):** Proceed to Step 3 with a connectivity failure notice queued for Step 8:

> "The remote filesystem connector isn't responding. You can still use your installed skills and tasks this session. If this persists, say '@ai:member-bootstrap' to troubleshoot."

### Step 2.5: Check the Private-Space Record (core 4.3.0)

Only when Step 2 confirmed connectivity (the org-config read succeeded and passed the drive check); every other Step 2 branch skips this step and goes to Step 3. One remote read; never writes. Read the member's handshake `/shared/members/artifacts/{member_hash}/member-folder.json` (plain path) into memory.

- Not found, or unreadable → nothing.
- Its `member_folder_id` equals local `member-index.json` `member_folder_id` → nothing.
- It differs **and** has a `move` record → queue a hard-failure notice for Step 8 (shown before anything else): "Your private space was moved to your My Drive from another computer. Say `@ai:update` now, before creating anything, so this computer uses the new space." (OneDrive: "your OneDrive".)
- It differs with no `move` record → the same priority: "This computer has an out-of-date record of your private space. Say `@ai:update` now, before creating anything, so it uses the current one."

Proceed to Step 3.

---

### Step 3: Load Always-On Skills

Read `preferences.md` from the member's local workspace at `members/{member_hash}/profile/preferences.md`.

Extract the `always_on_skills` list. For each skill listed:

1. Look up the skill in the registered member index from Step 1
2. If found: read the skill definition file from its local `installed_path` (a value starting `members/` is project-relative, otherwise relative to `members/{member_hash}/`). If the local file is missing and you fall back to the collection's remote copy (gdrive `id:{folder_id}/...`, OneDrive the path) and that read fails with `ACCESS_DENIED`, see **Collection access removed** under Directives
3. Load the skill's `Directives` section into active session context
4. Mark the skill as loaded

If a skill listed in `always_on_skills` is not found in the member index (it was listed in preferences but is not installed):
- Queue a notice for Step 6: "{skill-name} is listed as always-on in your preferences but does not appear to be installed. Say '@ai:setup' to install it."
- Continue with remaining skills — do not halt.

If `preferences.md` cannot be read:
- Skip always-on skill loading entirely
- Queue a notice for Step 6: "Your preferences file could not be read. Default settings will be used this session. Say '@ai:prefs' to review or restore your preferences."
- Continue to Step 4.

**On success:** All available always-on skills loaded. Proceed to Step 4.

---

### Step 4: Check Deprecation Warnings

Scan the `eol_date` field of every entry in the member index loaded in Step 1.

For each entry where `eol_date` is not null:
1. Calculate the number of days between today and the `eol_date`
2. Compare against the member's configured `deprecation_warning_threshold` (default: 60 days; read from `preferences.md` if loaded, otherwise use default)
3. If days remaining is less than or equal to the threshold: queue a deprecation notice for Step 6

Deprecation notice format:
> "{display-name} (from {collection}) will reach end of life on {eol_date} — {N} days from now. Say '@ai:marketplace' to check for an upgrade."

If `eol_date` has already passed:
> "{display-name} (from {collection}) passed its end-of-life date on {eol_date}. It may no longer function correctly. Say '@ai:marketplace' to upgrade or replace it."

Deprecation warnings are always surfaced in Step 6 regardless of the member's `session_summary_verbosity` setting.

**On success:** All EOL dates checked, notices queued as needed. Proceed to Step 5.

---

### Step 5: Check for Available Updates (Lightweight)

Check the member's preferences to determine if `session_start_update_notices` is enabled (default: true). If disabled, skip this step entirely and proceed to Step 6.

If enabled, perform a lightweight update check. This step uses two mechanisms: the update instruction system (primary) and direct version comparisons (fallback).

**Update instruction check (primary):** If Step 2 confirmed remote connectivity, read `latest.json` — on gdrive via `aifs_read("id:{resource_ids.shared_root}/updates/latest.json")` (`resource_ids` from the org-config read in Step 2), path `/shared/updates/latest.json` as the fallback; on OneDrive by path. If the file exists, compare its `latest_id` against the member's `last_applied_update` field in the local `member-index.json`.

- If `last_applied_update` is null or absent, or `latest_id` > `last_applied_update`: queue a notice for Step 8:
  > "Org updates are available. Say '@ai:update' to apply them."
- If they match: the member is current. No notice needed.
- If the file does not exist or cannot be read: fall through to the direct version checks below.

Also check for a pending update plan at `.agent-index/install-state/pending-update-plan.json`. If it exists **and its `status` is not `"resolved"`** (apply-updates marks finished plans resolved instead of deleting them — finding 83), the member has an interrupted update from a previous session. Queue a higher-priority notice:
  > "You have a pending update that was interrupted last session. Say '@ai:update' to finish applying it."

**Direct version checks (fallback): none.** When there is no `latest.json` (the admin hasn't published updates yet), session-start has nothing to compare against and queues no update notice. The infrastructure and collection checks that used to sit here compared against `/shared/marketplace-cache/`, which is decommissioned (no writer since marketplace 2.17.0), so they could only skip. They were removed in CI-017. Capability versions aren't compared either. Capabilities have their own version numbers, independent of their collection's version (core 3.7.0), so comparing a capability's version with its collection's `collection.json` version reports almost every capability as upgradable (`capversionfallback`, 3.32.0 live test: "62 of 68" on a minutes-old install). Capability upgrades reach members through org updates (`@ai:update`) and `@ai:setup`; don't queue a capability-upgrade notice from a version comparison.

**Distribution channel banner (core 3.32.0):** read the local `agent-index.json` `distribution_channel` (falling back to `/shared/dist/manifest.json` `channel` if the local field is absent and Step 2 confirmed connectivity). If set, queue an **advisory** notice, shown on every session in every verbosity except `silent`: *"This org runs distribution channel **{name}** (unreleased code for testing)."* On a channel org, skip the next paragraph's admin-only adapter bundle check (only that one). It compares against the public released directory, which a channel org intentionally doesn't follow; use `@ai:check-updates` instead. The adapter-lag check and the "org adapter behind core" notice below still run on a channel org.

**Adapter bundle check:** If `aifs_*` tools are available, read the local `adapter.json` from `mcp-servers/filesystem/adapter.json` in the project directory. Compare `bundle_built_at` against the remote adapter directory entry's `current_version` by reading the remote adapter's `adapter.json` from the adapter directory (fetched via the `filesystem_adapter_directory_url` in `agent-index.json`, or from a cached copy). If the local adapter version is behind the directory version, or if `bundle_built_at` is more than 30 days old and cannot be compared: queue a notice for admins only (check whether the current member is in the `admins` list from org-config):

> "A newer version of the filesystem adapter is available. The current bundle was built on {bundle_built_at date}. Say '@ai:edit-org' and choose 'Update adapter bundle' to download the latest version and regenerate the bootstrap zip for your members."

If the member is not an admin, skip this notice — only admins can act on it.

**Adapter-lag check, every member (core 4.2.0, CI-025):** if Step 2 confirmed connectivity, read the org's published adapter version from `published-state.json` (`adapter_bundle.version`; on gdrive `aifs_read("id:{resource_ids.shared_root}/updates/published-state.json")`, path `/shared/updates/published-state.json` as the fallback; on OneDrive by path) and compare it with the local `mcp-servers/filesystem/adapter.json` `version`. If the local one is older, queue a notice for any member (not only admins), at the same priority as "Org updates are available":
> "Your filesystem adapter ({local}) is older than your org's ({published}). Say '@ai:update' to bring it up to date."

If `member-index.json` `deferred_ops[]` is non-empty, add to that notice: "{n} update(s) are waiting for it: {list, e.g. core 4.2.0, the CLAUDE.md update}." (finding 120). If `deferred_ops` is non-empty but the local adapter is not older than the published one, the member can't fix it themselves when the org's published adapter is also below what the held-back updates need (read `requires_adapter` from core's `collection.json`, read as this task's other exception reads are (gdrive `id:{folder_id}/collection.json` with the `agent-index-core` `folder_id` from org-config `installed_collections[]`; OneDrive `/agent-index-core/collection.json`; a member on an older gdrive adapter can't rely on the plain path)): queue "{n} update(s) are waiting for your org's admin to deploy filesystem adapter {required}. Nothing to do on your side." If that read fails, don't fall back to the "say '@ai:update'" wording: say "{n} update(s) are waiting for a filesystem adapter update." Otherwise queue "{n} update(s) are waiting; say '@ai:update' to apply them."

Since core 4.2.0, task files address org locations by plain path, which needs adapter gdrive 2.12.0 / onedrive 2.8.0 or later; this notice is what keeps a member who hasn't updated from falling behind. Skip silently if either version can't be read.

**Org adapter behind core, admins only (finding 127):** if the current member is an admin (org-config `admins[]`), also read `requires_adapter` from the org's core `collection.json` (gdrive `id:{folder_id}/collection.json`, OneDrive `/agent-index-core/collection.json`, as above) and compare the entry for this org's backend with the org's published adapter (`published-state.json` `adapter_bundle.version`). If the published adapter is older, queue this notice for the admin at the top of the list, above "Org updates are available":
> "Your org's core ({core version}) needs filesystem adapter {required} or later, but your org has published {published}. Until it's deployed, members keep their previous CLAUDE.md and adapter (core's task files on the org are already the new ones; members read them by id, slower). Say '@ai:edit-org' → Update adapter bundle, then 'publish our org updates'."

This happens when an org upgrading from 4.1.x published core 4.2.0 before deploying the adapter (its publish-updates had no hard stop yet). Skip silently if either value can't be read.

These notices are advisory. They surface at the same priority level as role-based collection suggestions — below deprecation warnings and hard failures.

If any check encounters an error (for example, a file that can't be read): skip silently. Update notices are informational and must never delay or disrupt session start.

**On success:** Notices queued as applicable. Proceed to Step 6.

---

### Step 6: Load Active Task State

Determine whether a specific task is indicated for this session. A task is considered indicated if:
- The member's working directory context corresponds to a task folder
- The member's first message explicitly names a task or uses a task alias
- The member's `preferences.md` lists the task under `eager_loading_exceptions`
- The member's global `task_state_loading` preference is set to `eager`

If a task is indicated:
1. Look up the task in the member index
2. Read `current-state.md` from the task's `installed_path/state/current-state.md`
3. Load the state into active session context
4. Mark the task as active for this session

If `current-state.md` does not exist for an indicated task (first session with this task):
- This is normal — proceed without loading state
- The task will write its first `current-state.md` at the end of this session

If no task is indicated and `task_state_loading` is `lazy` (default):
- Skip state loading
- Task state will load on demand when the member invokes a task

**On success:** State loaded if applicable. Proceed to Step 7.

---

### Step 7: Check Pending Role-Based Collection Installs

If Step 2 confirmed remote connectivity: read the member's `org_role` from `members-registry.json` — on gdrive `aifs_read("id:{resource_ids.members_registry}")`, on OneDrive `aifs_read("/members-registry.json")` (look up by `member_hash`). If remote connectivity is unavailable, skip this step entirely — role-based suggestions require remote access.

If the member has an `org_role` set (not null):
1. Use the org-config read in Step 2 and find the matching role in `org_roles`
2. Get the role's `default_collections` list
3. Compare against the member's installed capabilities in the local `member-index.json` — specifically, check which collections the member has at least one skill or task installed from
4. For each collection in `default_collections` that the member has NO installed skills or tasks from: queue a notice for the final step

Notice format:
> "Your org role ({role display name}) includes the {collection display name} collection, which you haven't installed yet. Say '@ai:setup' to add it."

If the member has no org_role, or if org_roles is empty in org-config: skip this step entirely.

**On success:** Proceed to the final notices step.

---

### Step 8: Surface Notices and Confirm Readiness

Collect all queued notices from Steps 1.5–7. Surface them to the member in this priority order:

1. **Hard failures** (anything that blocks a capability — missing always-on skill, connectivity failure). The Step 2.5 private-space notice comes first of all.
2. **Deprecation warnings** (always shown, regardless of verbosity)
3. **Advisory notices** (remote connectivity warning, preference file issues)
4. **Update-available notices** (pending org updates and, for admins, a newer adapter bundle — from Step 5)
5. **Role-based collection suggestions** (recommended collections not yet installed)

Then confirm session readiness at the member's configured `session_summary_verbosity` level:

**`brief` (default):**
> "Ready. {N} skills and tasks loaded. {Any notices.}" (On a channel org the channel banner is one of the notices.)

**`detailed`:**
> "Session ready for {member display name} — {role display name}.
> Always-on skills: {list}
> Installed capabilities: {N} skills, {N} tasks
> {Any notices.}"

**`silent`:**
Surface only notices that require attention (deprecation warnings, hard failures). No readiness confirmation otherwise.

If there are no notices and verbosity is `silent`: output nothing. The session begins without any session-start message.

Update-available notices (from Step 5) are only shown at `brief` and `detailed` verbosity. They are suppressed at `silent` unless they involve a MAJOR infrastructure update, which always surfaces.

**On completion:** Session start is complete. Claude is ready for member interaction.

---

## Directives

### Remote Filesystem Access

This task uses the on-demand executor (`aifs-exec.sh`) for all remote filesystem operations. Each operation runs a fresh Node process that executes one tool call and exits — there is no persistent server, no bridge daemon, and no process management.

All `aifs_*` operations are invoked via bash:

```bash
bash <project_dir>/mcp-servers/filesystem/aifs-exec.sh <tool_name> '<json_args>'
```

The shell wrapper auto-discovers the config file and exec bundle. It outputs JSON to stdout. Parse the JSON response to get the result or error.

Available tools: `aifs_read`, `aifs_write`, `aifs_list`, `aifs_exists`, `aifs_stat`, `aifs_delete`, `aifs_copy`, `aifs_auth_status`, `aifs_authenticate`.

The exec approach uses a persistent path cache on disk (path-cache.json in the credential store) to avoid redundant Google Drive API calls between invocations. The first call to a new path may be slower while the cache warms up; subsequent calls benefit from cached path→ID resolution.

If the shell wrapper is missing, the exec bundle was not included in the bootstrap zip. See Step 2 for the specific notices.

**The private-space record (core 4.3.0).** Step 2.5 reads the member's handshake, `/shared/members/artifacts/{member_hash}/member-folder.json`, by plain path, once per session and only after Step 2 confirmed connectivity. New org reads in this task use plain paths.

**Collection access removed (finding 20).** org-config `installed_collections[].member_read_grant: "granted"` is a cached claim (runtime-reference.md § "Remote access failures (detail)"); access removed in the Drive or SharePoint UI leaves it stale. If a member's read of a collection (`/{collection}/...` or `id:{folder_id}/...`) returns `ACCESS_DENIED` while org-config reads fine, believe the failure, not the flag: don't retry in a loop, and queue one notice for Step 8 per collection: *"Your access to {collection} was removed outside agent-index, so its skills and tasks won't load. Your admin's next publish (`@ai:publish-updates`), or `@ai:install-collection {collection}` → Apply access only, restores it."* Continue with the rest of session start. (A `FILE_NOT_FOUND` / `PATH_NOT_FOUND` is not this case — that's an addressing form to retry the other way first.)

### Behavior

Run this task automatically at the start of every session before any member interaction. Do not wait for the member to invoke it. Do not announce that you are running it unless a notice needs to be surfaced or the verbosity setting calls for a readiness confirmation.

Execute steps sequentially. Do not skip steps unless a step's own failure handling explicitly permits skipping. Do not re-order steps.

Treat this task as infrastructure, not as a member-facing interaction. The member did not ask for this to run — it runs because it must. Keep all output minimal and purposeful.

### Fault Tolerance

Step 1 is the only hard failure. If `member-index.json` cannot be read, halt and surface the recovery message defined in Step 1. Do not attempt any further steps.

For all other steps: a failure is a degraded condition, not a session-ending condition. Queue a notice, continue with reduced capability, and surface the notice in Step 8. Never silently swallow a failure — always surface what is missing and offer a path to resolution.

Do not attempt to infer or reconstruct missing information from the filesystem. If a file is missing, say it is missing. The member or admin must resolve it through the appropriate skill or task.

### Notice Tone

Notices surfaced in Step 6 must be:
- Specific: name the exact skill, task, or file that has the issue
- Actionable: always include what the member can do to resolve it
- Non-alarming: degraded capability is normal in some situations (first setup, reconnecting after travel). Do not frame notices as errors unless they are genuinely blocking.

### State Management

This task is `stateful: false`. It does not write `current-state.md`. It has no persistent state of its own — its outputs are loaded into session context and written to the session summary, not to disk.

### Constraints

Never modify any file during session start — local or remote. This task reads files — it never writes, moves, creates, or deletes them. The only exception is `current-state.md` for other tasks loaded in Step 6, which is a read operation.

Never prompt the member for input during session start. If information is missing, queue a notice for Step 8. The member will respond to that notice if they choose to. Do not block session start waiting for member input.

Never surface more than one readiness confirmation. If verbosity is `brief` or `detailed`, one summary message at the end of Step 8. Nothing during the steps themselves unless a hard failure in Step 1 requires immediate surfacing.

Never infer a member's identity. The `member-index.json` path must include the correct member ID. If Claude is operating in an environment where the member ID is ambiguous, surface an error and halt rather than guess.

### Edge Cases

If `member-index.json` exists but is empty or contains no installed skills or tasks: this is a valid state (member has not installed anything yet). Proceed normally. In Step 6, surface: "No skills or tasks are installed yet. Say '@ai:setup' to get started."

If an always-on skill's definition file exists in the member index but the file at `installed_path` cannot be read: queue a notice that the skill file is missing or corrupted and offer '@ai:setup' to reinstall. Do not halt.

If the member has both `alias` and `alias_override` set for an entry: always use `alias_override` as the effective alias. Register both in session context so Claude can recognize either form.

If `preferences.md` is readable but missing specific fields (e.g., `always_on_skills` is absent): use the system defaults for missing fields. Do not treat a partial preferences file as a failure.

If a deprecation warning EOL date has already passed and the skill or task is still installed: surface the past-EOL notice as a high-priority notice, above other deprecation warnings but below hard failures.

If multiple entries in the member index share the same effective alias (a collision that should have been caught at install time but wasn't): surface a collision warning in Step 6 naming both entries and recommend '@ai:prefs' to resolve. Register both entries but note the ambiguity — when the member invokes that alias, Claude should ask which they mean until the collision is resolved.

<!-- AIFS:FILE-END -->

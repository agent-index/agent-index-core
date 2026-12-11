---
name: edit-org
type: task
version: 3.5.4
collection: agent-index-core
description: Edit org configuration — update the admin list, manage marketplace subscriptions, set the org's distribution channel, or launch the marketplace to install or manage collections.
stateful: false
produces_artifacts: false
produces_shared_artifacts: false
dependencies:
  skills: []
  tasks: []
external_dependencies:
  - name: Remote filesystem exec bundle
    description: Reads and writes org-config.json and members-registry.json on the remote filesystem via the on-demand executor (aifs-exec.bundle.js).
reads_from: null
writes_to: null
---

## About This Task

Edit-org is the ongoing management interface for org-level configuration. It handles three things: managing the org admin list, managing org roles, and launching the marketplace flow to install or manage collections.

After making org-level changes through this task (or through the marketplace), admins should run `@ai:publish-updates` to generate update instructions that members can apply via `@ai:update`. Without publishing, members will see version-mismatch notices but won't have a prescribed resolution path.

Only org admins can run this task effectively — non-admins can invoke it but will be informed they lack the authority to make changes.

### Inputs

The org admin describes what they want to change, or invokes the marketplace flow.

### Outputs

- `org-config.json` — updated in place if admin list changes

---

## Workflow

### Step 1: Read Org Configuration and Verify Admin

Read `org-config.json`: `aifs_read("/org-config.json")`, by plain path on every backend (CLAUDE.md § "Addressing"); the executor resolves it for an admin who isn't on the org's Shared Drive too, whom create-org Step 1 hands to this task (bug `20261011-8d20ea22-183003-2dea`).

If `org-config.json` does not exist or cannot be read (authentication failure, connectivity issue): check `aifs_auth_status()`. If `authenticated: false` with `needs_auth: false` or `reason` `credential_lock_busy`, `network_error`, `tls_or_proxy_error` or `credential_write_failed`, report the `detail` and halt (a connection or local-storage problem, not an expired sign-in). Otherwise, if `authenticated: false`, attempt automatic re-authentication via `aifs_authenticate` and retry the read. If re-auth succeeds and the file exists, proceed normally. If the file does not exist: surface "Your org configuration couldn't be loaded. This could mean the org hasn't been configured yet — say '@ai:create-org' to get started." Halt. If re-auth fails: surface "Your org configuration couldn't be loaded and I wasn't able to restore your remote connection. Try '@ai:member-bootstrap' to troubleshoot." Halt.

Compute the current member's hash: SHA256(lowercase email from session context), take the first 16 hex characters. Check whether this hash matches any entry in `admins[].member_hash` in org-config.json.

If not an admin: surface "Only org admins can edit org configuration. The current admins are: {admin list}. Contact one of them if you need changes made." Halt.

**Unfinished create-org (finding 53).** If the local `.agent-index/install-state.json` has `task: "create-org"`, a `status` other than `"completed"`, and `collected.org_id` equal to this org-config's `org_id`, the org was never finished (no bootstrap zip, collections or admin workspace yet, depending on where it stopped). Say: "This org's setup didn't finish (last step done: {phase3_step, or the last entry of completed_steps}). I'll continue it." and run `create-org`, which resumes from its install state (create-org Step 0). Don't edit a half-created org.

**On success:** Proceed to Step 2.

---

### Step 2: Determine What to Edit

If the member specified what they want in their invocation: proceed directly to the relevant step.

If the member invoked generally: present the management options:

> **Org Configuration — {org_name}**
> Org ID: {org_id}
> Admins: {admin display names}
> Org roles: {role count, or "none defined"}
> Installed collections: {count} — say 'open marketplace' to manage
> Marketplaces: {enabled subscription display names, or "Agent Index Marketplace (default)" if `marketplaces[]` is absent}
> Distribution channel: {org-config `distribution_channel`, or "none — released code"}
>
> What would you like to do?
> 1. Add or remove an org admin
> 2. Add, edit, or remove org roles
> 3. Update adapter bundle and regenerate bootstrap zip
> 4. Open the marketplace
> 5. Publish updates for members
> 6. Manage marketplace subscriptions
> 7. Set the distribution channel (run unreleased code for testing, or go back to released code)
> 8. Refresh clones (core, marketplace, adapter, listings and catalogs)

Route: 1 → Step 3 · 2 → Step 4 · 3 → Step 5 · 4 → Step 6 · 5 → Step 7 · 6 → Step 5.9 · 7 → Step 5.7 · 8 → Step 5.6. Natural language such as "put this org on dev-1" or "switch back to released code" also routes to Step 5.7; "refresh the clones" or "get the new adapter" routes to Step 5.6.

---

### Step 3: Admin List Management

**Adding an admin:**
Ask for the new admin's display name and email address. Compute their member_hash: SHA256(lowercase email), first 16 hex characters. Confirm: "Add {display_name} ({email}) as an org admin?"

On confirmation:
- Add to `org-config.json` admins array with: `member_hash`, `display_name`, `email`, `granted_by` (current admin's hash), and `granted_date` (today YYYY-MM-DD).
- Add or update `members-registry.json` on the remote filesystem via `aifs_read({registry})` (read), modify, then `aifs_write({registry}, ...)` (write back) if the new admin is not already present.
- Write updated `org-config.json` back to remote via `aifs_write({org-config}, ...)` with `last_updated` set to today.

**Removing an admin:**
Present the current admin list by display name. Ask who to remove.

If removing self: warn "You're removing yourself as an org admin. You won't be able to make org-level changes after this. Are you sure?" Require explicit confirmation.

If this would leave zero admins: block the removal. "At least one org admin must remain. Add another admin before removing the last one."

On confirmation: write updated `org-config.json` to remote via `aifs_write({org-config}, ...)` with the admin removed and `last_updated` set to today.

---

### Step 4: Org Roles Management

**Viewing roles:**
Present the current `org_roles` list with `display_name`, `description`, and `default_collections` for each.

**Adding a role:**

1. Ask for role display name and brief description.
2. Generate `role_id`: convert display name to lowercase, replace spaces with hyphens, collapse consecutive hyphens.
3. Check for ID collision with existing roles. If collision: inform the admin and ask for a different display name.
4. Present the list of installed collections (excluding agent-index-core and agent-index-marketplace). Ask which should be defaults for this role (multiple selection).
5. Confirm: "Create role '{display_name}' with default collections: {list}?"
6. On confirmation: write to `org_roles` array in org-config.json:
```json
{
  "role_id": "{role-id}",
  "display_name": "{display name}",
  "description": "{description}",
  "default_collections": ["{collection-name}", ...],
  "created_date": "{today YYYY-MM-DD}",
  "created_by": "{current_admin_hash}"
}
```
7. Write updated `org-config.json` to remote via `aifs_write({org-config}, ...)` with `last_updated` set to today.

**Editing a role:**

1. Present existing roles for selection.
2. Allow changing: `display_name`, `description`, and `default_collections`.
3. Note: `role_id` cannot be changed (would require migration).
4. Confirm changes before writing.
5. Write updated `org-config.json` to remote via `aifs_write({org-config}, ...)` with `last_updated` set to today.

**Removing a role:**

1. Present existing roles for selection.
2. Warn: "Removing this role won't affect members who already have it assigned — their installed capabilities remain. But new members won't see this role as an option during setup."
3. Require explicit confirmation.
4. Remove from `org_roles` array in org-config.json.
5. Write updated `org-config.json` to remote via `aifs_write({org-config}, ...)` with `last_updated` set to today.

---

### Step 5: Update Adapter Bundle and Regenerate Bootstrap Zip

This step downloads the latest adapter bundle and regenerates the member bootstrap zip so new and existing members receive the updated executor bundle.

**1. Check current adapter version:**

Read the local `mcp-servers/filesystem/adapter.json`. Note the current `version` and `bundle_built_at`.

**2. Obtain the adapter bundle:**

If the adapter clone isn't at the release you want, run Step 5.6 first (it asks whether to hold core and the marketplace).

**For a self-distributing org (M1/M3, C.1.3.4), prefer the admin's local adapter clone over a `zip_url` download.** The `infra-clone` script already cloned the adapter repo at its resolved ref (the release tag ("pinned tag" in older text), or on a channel org the `channel/<name>` head; see `.agent-index/clone-resolution.json`, written into `<ref>` below); that clone is the canonical source and avoids a stale `zip_url`/directory fetch (same source-of-truth rule as `publish-updates`). Take `dist/aifs-exec.bundle.js`, `dist/aifs-exec.sh`, and `adapter.json` from the clone at the target tag. Only fall back to the `filesystem-adapter-directory.json` → `zip_url` download if no local adapter clone is present (a non-self-distributing org). Whichever source: do NOT `WebSearch` for the adapter version. **Never on a channel org** (org-config `distribution_channel` set): a ZIP is the default branch and would silently revert the org; refresh the clone with the channel instead (core 3.32.0).

Verify bundle integrity: compute SHA-256 of `aifs-exec.bundle.js` and compare against `exec_bundle_checksum` in the downloaded `adapter.json`. If mismatch, report the error and halt.

Compare the downloaded `adapter.json` version against the local version (**compare `exec_bundle_checksum` instead when the org has a channel, or the last publish recorded a channel adapter** (published-state `commits.adapter.ref` starts with `channel/`). A channel candidate can carry the same version with a different build, and returning to released code can mean a lower version.). If the downloaded version is not newer (channel org: the checksum is unchanged): surface "Your adapter bundle is already up to date (version {version}, built {bundle_built_at})." and offer to regenerate the bootstrap zip anyway (the admin may want to regenerate for other reasons, e.g. updated CLAUDE.md or settings).

**3. Replace the local bundle:**

Overwrite the three deployed files in `mcp-servers/filesystem/`. **Source the text files (`aifs-exec.sh`, `adapter.json`) from the git blob, never a working-tree/zip copy (M3, `adapterdeploydoc`, C.1.3.4 — `admin-distribution.md` § "Release procedure (admin-side)", "Host-deploy byte-exact files via `git cat-file`/`git show`").** A Windows working-tree copy CRLF-converts the shell wrapper and corrupts the executor — observed live in the ms_install_10 publish, where the deployed `aifs-exec.sh` came up CRLF and broke `bash` until it was re-deployed from the blob. So:

- `aifs-exec.bundle.js` — copy **byte-exact** (it is checksum-gated against `exec_bundle_checksum`; preserve it exactly, do not normalize). If sourced from a clone, `git -C <adapter-clone> cat-file blob <ref>:dist/aifs-exec.bundle.js > mcp-servers/filesystem/aifs-exec.bundle.js` (`<ref>` = the adapter's resolved ref from `clone-resolution.json`).
- `aifs-exec.sh` and `adapter.json` — deploy from the git blob (`git -C <adapter-clone> show <ref>:dist/aifs-exec.sh` / `<ref>:adapter.json`), which is LF-correct on every platform, **not** a `Copy-Item`/`cp` from the working tree.

After deploying, **smoke-test the new executor** (an `aifs_auth_status` + a verified read) and confirm the wrapper is LF (no CRLF) before proceeding — catch a torn/CRLF deploy here, not after the bootstrap zip ships it to members.

**Sync `agent-index.json` (`editorgadapterversion`, core 4.0.0 live test finding 28).** Set the local `agent-index.json` `remote_filesystem.exec.adapter_version` to the new `adapter.json` `version` (shell-first write, read back and `JSON.parse`), the same sync apply-updates Phase 3 step 4 does for members. Do it before step 5: the bootstrap zip bakes in this `agent-index.json`, so a stale value would ship to every new member.

Surface: "Adapter bundle updated from version {old_version} (built {old_date}) to version {new_version} (built {new_date})."

**4. Halt for session restart:**

The new executor bundle is ready to use immediately in this session.

Surface:

> "The adapter bundle has been updated locally and is ready to use immediately. I'll now regenerate and redistribute the bootstrap zip."

Proceed immediately to regenerate the bootstrap zip.

**5. Regenerate and redistribute bootstrap zip:**

Follow the shared subroutine at `agent-index-core/templates/regenerate-bootstrap.md`. Pass these parameters:

- `<project_dir>`: the agent-index install directory (the directory containing `agent-index.json` at root).
- `<source-trigger>`: `"adapter bundle updated to <new_version>"` (or, if the regen was forced without an actual bundle change, `"admin-requested regen"`).
- `<allow-skip>`: `false` (always regenerate when triggered from edit-org — admins are running this deliberately).

The subroutine handles assembling zip contents, LF normalization (closes bug `20260504-8d20ea22-7`), zip creation, upload, the all-members re-share, and updating `published-state.json`.

After the subroutine completes, surface the member distribution instructions:

> "The bootstrap zip has been regenerated with the updated adapter bundle and uploaded to your remote filesystem."
>
> **For existing members:** They need to download the new bootstrap zip and replace their local `mcp-servers/filesystem/` directory with the updated files. Send them:
>
> "An updated filesystem adapter is available. Download the latest bootstrap zip from {download location} and replace the files in `mcp-servers/filesystem/` in your `~/agent-index/` directory (`aifs-exec.bundle.js`, `aifs-exec.sh`, and `adapter.json`)."
>
> **For new members:** The bootstrap zip at the download location is already updated — no action needed.

---

### Step 5.6: Refresh Clones (core 4.3.0, CI-037)

Refreshes the admin's local clones of core, the marketplace, the adapter, the resource listings and subscribed catalogs, and can **hold** core and the marketplace at the versions the org runs while the rest move. This is how "deploy the new adapter first" works without pulling a newly tagged core into the next publish. Manifests and holds follow the clone-manifest emitter (`templates/clone-script-generator.md`, § "Holds"). **Never author a clone script and never run git from the sandbox**: the admin runs the committed `lib/clone/clone-repos` script natively.

1. **Read state:** org-config `distribution_channel`; the `agent-index-core` and `agent-index-marketplace` entries of `installed_collections[]` (`version`, `source_ref`, `source_tag`); `marketplaces[]` (subscribed `clone` catalogs); and the local `.agent-index/clone-resolution.json` (absent is fine).
2. **Check the local tooling supports holds.** Read `<install_root>/agent-index-core/lib/clone/resolve-refs.js` and the driver for this host (`clone-repos.ps1` on Windows, `clone-repos.sh` otherwise); both must contain `CLONE_FEATURES` with `pin`. If either doesn't, don't offer a hold. Say "Your local core clone's clone tool predates holds, so this refresh takes the latest core and marketplace. To keep them, don't refresh now." and ask whether to continue. No → stop; yes → item 5 with no pins.
3. **Decide what can be held.** Core and the marketplace only. A repo can be held only when its org-config entry is on a release, decided in this order:
   - `source_ref` starts with `channel/` → not a release, whatever `source_tag` says;
   - `source_tag` present and equal to `source_ref` → a release;
   - `source_ref` matches `^v\d` → a release;
   - any other `source_ref` → not a release;
   - neither `source_ref` nor `source_tag` (an older entry: publish 6a writes them only on a `marketplace-update`) → its `version` is taken as the release `v{version}` (item 6 catches a missing tag).

   On a channel org, a repo can be held only when it has no `channel/<name>` branch, read as: its entry in the last `clone-resolution.json` doesn't have `ref_type: "channel"` (the channel branch wins over a hold anyway).
   **The held release must carry the new clone tooling.** Holding `agent-index-core` checks out that release's `lib/clone/`, which must export `CLONE_FEATURES` with `catalog` and `pin`, or the catalog refresh that follows fails. Core releases below 4.3.0 don't, so a core `version` below 4.3.0 can't be held: "I can't hold agent-index-core at {version}: that release's clone tools are too old for this refresh." (Production always passes: this step exists only from 4.3.0, and the pin equals the org's version.)
   For each repo that can't be held and has a `source_ref`, say: "{name} is on {source_ref}, not a release, so it can't be held; it follows the normal rule."
4. **Ask** (when at least one of core and the marketplace can be held): "Keep core and marketplace at your installed versions ({x}, {y}) for this refresh? (yes / take the latest)". When only one can be held: "Keep {name} at your installed version ({x}) for this refresh? (yes / take the latest)". **yes** → `pin` = the org-config `version` of each holdable repo; **take the latest** → no pins. Any pin recorded by an earlier run is not carried into this refresh: this step decides afresh.
5. **Emit**, one manifest file per mode, all with the org's `channel`:
   - the infra manifest (`.agent-index/clone-manifest-infra.json`): core, the adapter for this backend, the marketplace and `agent-index-resource-listings`, with the pins from item 4;
   - a catalog manifest (`clone-manifest-catalog.json`) for subscribed `clone` catalogs other than `agent-index-resource-listings` (which stays infra), when there are any;
   - on request, and always on a channel org, a collections manifest (`clone-manifest-collections.json`) for installed collections (status `installed` or `downloaded`, with a `repo_url`), each entry per the emitter's collections rule.

   Surface the invocations in that order (infra first: it may refresh core's own `lib/clone/`) and wait until the admin says they ran.
6. **Verify.** Read `clone-resolution.json`. For each held repo, its `ref` must be `v<pin>`, or its `ref_type` must be `channel` (a channel branch wins over a pin by design). If neither: "{name} moved to {ref} although it was meant to be held at {pin}. Nothing has been published. Re-clone core at your org's release first ({instruction}), then refresh again." and stop. `{instruction}` is, for this host: `git -C "<install_root>/agent-index-core" fetch --depth=1 origin "+refs/tags/v{version}:refs/tags/v{version}"` then `git -C "<install_root>/agent-index-core" checkout -f v{version}` ({version} = the org-config `version` of agent-index-core). A FAILED line for a held repo (its release tag is missing) stops the same way, naming the tag.
   Then **rewrite the on-disk infra manifest without `pin`** (torn-write discipline: write, read back, confirm). The hold lives only in `clone-resolution.json`, where the emitter's guarded carry-forward reads it, so re-running the old manifest file later can never apply a stale pin.
   Report one line per repo: name, ref, short commit, and "held" where held.
7. **Next step:** when the adapter clone's bundle checksum (git-blob bytes of `dist/aifs-exec.bundle.js`) differs from the deployed `mcp-servers/filesystem/adapter.json` `exec_bundle_checksum`: "Deploy the new adapter now? (`Update adapter bundle`)" (yes → Step 5); otherwise "Publish when you're ready."

---

### Step 5.7: Distribution Channel (added in edit-org 3.5.0 / core 3.32.0)

See `admin-distribution.md` § "Distribution channels (core 3.32.0)". Show the current value and, if `.agent-index/clone-resolution.json` exists, each repo's resolved ref and short commit.

1. **Choose:** set or change the channel (a name such as `dev-1`, validated against `^[a-z0-9][a-z0-9-]{0,39}$`), or clear it (back to released code).
2. **Explain before writing:**
   - Every repo with a `channel/<name>` branch will come from that branch head; the rest stay on released code.
   - Members get it at their next update.
   - The org shows a channel banner until it's cleared.

   When clearing: the org returns to the latest release tags at the next refresh and publish.
3. **On explicit confirmation,** write org-config `distribution_channel` (safe org-config rewrite rule, revision-aware) and the local `agent-index.json` mirror.
4. **Offer to apply it now, in this order:**
   1. **Refresh clones:** emit the infra manifest, a catalog manifest for every subscribed `clone` catalog that isn't already in the infra set, and a collections manifest for every installed collection repo, all with the new `channel`, through Step 5.6's emitter (one file per mode) **with no hold question and every pin dropped**: a channel switch moves everything by design, and clearing the channel returns to the latest releases. Surface the committed `clone-repos` invocations and wait for the admin to run them.
   2. **Collections:** run `@ai:upgrade-collection {name}` for each installed collection whose refreshed clone commit differs from its `source_commit`. upgrade-collection compares commits here, so a move back to a lower released version works.
   3. **Adapter:** run Step 5 (adapter update) if the adapter clone's bundle checksum differs from the deployed one.
   4. **Publish:** run `@ai:publish-updates`.

   publish-updates sees the channel change and treats every component whose backend identity changed as updated, so members move in either direction, including back to a lower released version.
5. **Never switch silently.** A channel is only ever set or cleared here or by create-org.

### Step 5.8: Capability Provider Management (added in 3.10.0)

If the admin asks to view, deregister, or re-order capability providers:

1. Read `org-config.json` via `aifs_read` → `capability_providers`. Present each capability type with its registered providers (collection, version, operations, registered date/by).
2. **Deregister:** on explicit request, confirm: "Deregistering `{collection}` as a `{capability}` provider means consumer collections that resolve this capability will fall back to their declared fallback behavior on their next run. Proceed?" On yes: remove the provider entry (revision-aware write, `if_revision`), append a `provider-deregister` op to the update log (`reason: "manual"`), and surface which installed collections declare `requires[]` for this capability so the admin knows what degrades.
3. **Re-registration** happens through `@ai:install-collection` (reconfigure) or `@ai:upgrade-collection` — do not hand-edit registry entries here beyond removal and ordering.

If the member asks about registering a provider, direct them to `@ai:install-collection {collection}` — registration is install/upgrade-time, admin-confirmed.

### Step 5.9: Manage Marketplace Subscriptions (added in 3.3.0 / core 3.30.0)

Normative model: `admin-distribution.md` § "Marketplaces: catalogs, subscriptions, provenance (normative — core 3.30.0; collision rules revised in 3.31.0)". Subscriptions are org policy — admin-only, verified in Step 1.

Read `org-config.json` → `marketplaces[]`. If absent, show the synthesised legacy subscription (`agent-index-public`) and note: "This will be recorded on your next publish." Present each subscription: display name, id, source kind + ref, namespace, enabled, `skip_if_unavailable`, and the count of `installed_collections[]` entries whose `marketplace_id` references it.

Actions:

1. **Subscribe to a catalog.**
   - Ask for the source. v1 accepts **`clone`** only for new subscriptions: the catalog repo's git URL. (`url` exists solely for the synthesised legacy entry; `backend` is reserved — refuse with "Backend-hosted catalogs aren't supported yet.")
   - If the repo is not already cloned under the install root, put it in a **catalog clone manifest** (`mode: catalog`, with the org's `channel`) and surface the committed `lib/clone/clone-repos` invocation per the `clone-manifest-emitter` subroutine (`templates/clone-script-generator.md`). Catalog mode takes the channel branch, else the highest release tag, else the default-branch head. It never refuses a catalog for having no release tag, because a catalog carries no version (CI-030, bug `20261018-8d20ea22-163327-7f2e`). **Never author a clone script and never run git from the sandbox** — the admin runs the committed script natively. Halt until the admin confirms it ran; then confirm the clone exists and its `origin` matches the git URL.
   - **Say up front when the catalog has no release tag.** Read the repo's entry in `.agent-index/clone-resolution.json` and, before the subscription is confirmed, tell the admin: if its `ref_type` is `branch_head`, "This catalog has no release tag, so I'll follow its {ref} head (unpinned, now at {short commit}). That's fine for a private catalog; tag a release to pin it."; if it is `channel`, "This catalog comes from its channel/{name} branch (now at {short commit}), as your org runs channel {name}."
   - Read the clone's `marketplace-directory.json`. **Refuse** if it lacks `marketplace_id`, if that id is already subscribed, if any of its collection names is already offered by another subscribed catalog (unique names — core 3.31.0), if any of its names falls in a prefix another subscribed catalog reserves, if any *other* subscribed catalog offers a name in the prefix this catalog reserves, or if its reservation overlaps an existing one. Name the offending entries. A catalog may declare `namespace: null` (reserve nothing), and its own entries may use any names — namespaces only reserve, they do not restrict (3.31.0).
   - Show the admin what they are subscribing to — id, display name, namespace, entry count and names — and confirm.
   - Write the subscription (`source.ref` **relative to the install root**, never absolute — `appspathsandboxleak`; `trust_anchor.git_url`; `enabled: true`; `skip_if_unavailable: false`; `subscribed_date`/`subscribed_by`) via the **safe org-config rewrite rule** (see `create-org` Step 10: unique `mktemp` staging, identity assert, content assert that the new id is present, no glob/mtime re-select). Read back.
2. **Disable / re-enable** — flip `enabled`. Confirm first when disabling a catalog that installed collections reference: "{n} installed collections came from this catalog. They stay installed; update checks will report them as 'source disabled' until you re-enable it."
3. **Unsubscribe** — remove the entry. **Never modify `installed_collections[].marketplace_id`** — provenance survives unsubscription. Confirm with the same count warning, and refuse to unsubscribe or disable `agent-index-public` — `agent-index-core` and `agent-index-marketplace` are always tracked against it.
4. **Toggle `skip_if_unavailable`** — explain before enabling: "If this catalog can't be read, listings will continue without it and say so. Leave off unless the source is known to be flaky."
5. **Set a local display name** — only `display_name`; the `id` is the catalog's and never changes.

There is no priority or ordering setting, by design (`admin-distribution.md` § "Collisions"). If the admin asks for one, explain that names must be unique across subscribed catalogs, so a clash is always refused rather than resolved by ordering, and point to fork-and-rename for replacing a public collection.

No publish is needed after a subscription change: the write above is the record, and subscription changes produce no member update operations — members never read catalogs.

### Step 6: Marketplace Launch

If the member chooses to open the marketplace: invoke `run agent-index-marketplace task list-marketplace-collections`. The marketplace flow takes over.

---

### Step 7: Publish Updates for Members

If the member chooses to publish updates: invoke `run agent-index-core task publish-updates`. The publish-updates task takes over — it will diff the current org state against the last published state, present the draft, and publish update instructions for members.

After the marketplace flow completes (if the admin installed or upgraded collections), suggest: "Would you like to publish these changes so members can apply them? Say '@ai:publish-updates' or choose option 5."

---

## Directives

### Remote Filesystem Access

All `aifs_*` operations are invoked via the on-demand executor shell wrapper: `bash <project_dir>/mcp-servers/filesystem/aifs-exec.sh <tool_name> '<json_args>'`. Each call runs a fresh Node process, executes one operation, and exits. There is no persistent server or bridge. If the shell wrapper is not found, the exec bundle is missing from the install — surface an error and suggest '@ai:member-bootstrap'. In Cowork, `<project_dir>` resolves to the mounted workspace directory containing `agent-index.json`.

**Addressing.** Every org-config, registry and `/shared` read and write in this task uses the plain path (CLAUDE.md § "Addressing"). `{org-config}` = `/org-config.json`, `{registry}` = `/members-registry.json`, `{shared}` = `/shared`, on every backend.

### Behavior

Keep this task efficient. Org admins using it know what they want. Present the current state clearly and act on the request.

Admin list changes are consequential — always confirm before writing. Removing the last admin is blocked at the constraint level, not just warned about.

Org role changes are informational for existing members — they only affect the onboarding experience for new members. Surface this clearly when adding or removing roles.

### Constraints

Never allow the admin list to be emptied. Minimum one admin at all times.

Never allow `org_name`, `org_id`, or remote filesystem configuration to be changed through this task. Those are set at create-org time. Changes to those fields would require a migration process beyond the scope of this task.

Only org admins may execute changes. The admin's identity is verified in Step 1 against `org-config.json`'s `admins[]` (by `member_hash`) before any write; a non-admin invocation is refused there and nothing is modified.

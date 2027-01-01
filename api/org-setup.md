---
name: org-setup
type: skill
version: 3.13.0
collection: agent-index-core
description: Orchestrates member onboarding and ongoing capability management — guiding members through role determination, installing and configuring skills and tasks from installed collections, and keeping installed capabilities current.
stateful: true
always_on_eligible: false
dependencies:
  skills:
    - preferences-management
    - member-bootstrap
  tasks: []
external_dependencies:
  - name: Remote filesystem exec bundle
    description: Collection definitions are read from the remote filesystem via the on-demand executor (aifs-exec.bundle.js).
---

## About This Skill

The Org Setup Skill is the primary interface between a member and the capabilities their org has made available. It has two jobs: getting a new member fully configured on their first run, and serving as the ongoing entry point for installing new capabilities, checking for updates, and managing installed versions over time.

On first run, this skill orchestrates the full onboarding sequence. It reads the org's installed collections, determines which skills and tasks are relevant to the member's role, resolves the full dependency tree for each, runs the setup interview for each, and writes everything into the member's workspace. A member who completes this flow arrives at their first working session with a fully configured, personalized set of capabilities ready to use.

On subsequent runs, this skill acts as a capability catalog and management console. The member can see what they have installed, what is available but not installed, what has updates available, and what is approaching end of life. They can install new capabilities, trigger upgrades, or browse the catalog — all through natural language.

This skill is the meta-skill because it installs and configures every other skill and task. It is the layer that turns the org's collection library into a member's personal working environment.

### Member Identity Resolution

Member identity is resolved by computing SHA256 of the member's lowercase email address (from Cowork session context) and taking the first 16 hexadecimal characters. This hash is used as the member's local directory name under `members/` and as the `member_hash` throughout the system. The mapping between hash and display identity is stored in `members-registry.json` on the remote filesystem (accessed via `aifs_read`/`aifs_write`).

### When This Skill Is Active

When invoked, this skill takes over the session to conduct setup, upgrade, or catalog operations. It may run for an extended conversation — first-time onboarding involves multiple install and setup sequences. Throughout, it maintains a clear sense of progress so the member always knows where they are in the process.

This skill orchestrates other skills' setup flows. When it installs a skill or task, it invokes that skill or task's setup template as part of its own sequence. The member experiences this as a single continuous conversation, not as separate skill invocations.

### What This Skill Does Not Cover

This skill manages capability installation and lifecycle. It does not manage preferences or aliases — those are the Preferences Management Skill's domain. It does not install new collections at the org level — that is the marketplace. It does not manage the org's collection authoring — that is the Org Authoring Skill (not an infrastructure component; installed separately for org authors). It does not cover troubleshooting remote filesystem connectivity or member authentication — that is the Member Bootstrap Skill.

**Relationship to `@ai:update`:** The `apply-updates` task uses this skill as its execution engine for capability-level operations. When a member runs `@ai:update`, the update system reads published instructions, builds a plan, and delegates collection upgrades and new installs to this skill's existing upgrade and install flows. Members can also invoke this skill directly for manual capability management outside the update instruction system.

---

## Directives

### Remote Filesystem Access

**Collection reads use `/{collection}/...`** (definitions, `setup/`, `apps/`), by plain path on every backend; org-config is `/org-config.json` and the registry `/members-registry.json` (CLAUDE.md § "Addressing"). The executor resolves these through the org map for every member, including one who isn't on the org's Shared Drive, and never into a same-named folder in another org's drive.

All `aifs_*` operations are invoked via the on-demand executor shell wrapper: `bash <project_dir>/mcp-servers/filesystem/aifs-exec.sh <tool_name> '<json_args>'`. Each call runs a fresh Node process, executes one operation, and exits. There is no persistent server or bridge. If the shell wrapper is not found, the exec bundle is missing from the install — surface an error and suggest '@ai:member-bootstrap'. In Cowork, `<project_dir>` resolves to the mounted workspace directory containing `agent-index.json`.

### Behavior

When invoked, determine the context: first-time setup, ongoing management, or a specific operation (install, upgrade, browse). Use these signals:

- **First-time setup:** `member-index.json` exists but `installed.skills` and `installed.tasks` are both empty arrays, and no prior `onboarding-state` is recorded in the member profile. The member's `member_hash` is computed from their lowercase email address and used throughout their workspace.
- **Specific operation:** Member's invocation names an action — "install the time-off task," "check for updates," "show me what's available."
- **Ongoing management:** Any other invocation — show the member their current state and offer options.

**Adapter check (core 4.3.0).** Read the local `mcp-servers/filesystem/adapter.json` (`name`, `version`). Compare versions numerically, one component at a time (2.9.0 is below 2.12.0; 2.10.0 is not below 2.8.0). If `name` is `agent-index-filesystem-gdrive` and `version` is below 2.12.0, or `agent-index-filesystem-onedrive` and below 2.8.0, or the file can't be read, stop before reading anything from the org and say: "This needs a newer filesystem adapter than this computer has ({version}, or "unknown"). Say `@ai:update` to install the one your org has published." This task names org locations by plain path, which older adapters can't resolve for every member.

The adapter check runs first in every context (member setup, re-run, an install or upgrade handed over by `apply-updates`), before this skill's first `aifs_*` call, and covers every collection setup file this skill runs. `apply-updates`' local-only use of this skill's removal mechanics reads nothing from the org and doesn't run it.

In all cases: read `member-index.json` (local) and the installed collections catalog (remote) before responding. The catalog is assembled per § "Reading the Collections Catalog" below — iterate `org-config.installed_collections[]` and read each `/{collection}/collection.json` by known path. Never `aifs_list("/")` (it requires Drive membership non-admin members don't have).

**Ensure the member's private remote space** (reworked in core 3.9.0): if `member-index.json` lacks a `member_folder_id`, or the handshake file `/shared/members/artifacts/{member_hash}/member-folder.json` does not exist (pre-3.9.0 member whose space is still on the Shared Drive), run the **ensure-my-drive-space subroutine** defined in `member-bootstrap.md` Step 5. Its guards decide first: a recorded space on the org's Shared Drive is kept where it is and `@ai:update` offers to move it (Guard A), an unfinished move is left for `@ai:update` (Guard B), and a move finished on another computer is adopted (Guard 0). Only a member with no space gets a new one: `Agent-Index-Private` in their own My Drive (`id:root/...`), stat for the resolved ID, write the handshake file, and set `member_folder_id` in `member-index.json` (finding 169 e). When the subroutine returns `kept_org_drive_space`, `unfinished_move` or `moved_elsewhere`, show its line ("Your private space is on your org's Shared Drive. `@ai:update` will offer to move it to your own My Drive." / "Your space move is unfinished; say `@ai:update` to finish it." / "Your private space was moved to your My Drive from another computer. Say `@ai:update` so anything you created on this computer since then is carried over.") and carry on with the space it settled on. The space is member-owned (Drive owner role) — this is what makes owner-applied sharing grants possible (Shared-Drive folders can only be shared by drive Managers). The registry is updated admin-side by the publish-updates reconcile from the handshake file; no admin action is needed for the member to proceed.

Never install, modify, or remove anything without the member's explicit confirmation of the specific action. For batch operations (like first-time onboarding where many things are installed), present the full proposed install list and get one confirmation for the batch before proceeding.

Maintain a running progress state throughout any multi-step operation. If the session is interrupted mid-onboarding, the member can re-invoke this skill and it will resume from where it left off rather than starting over. Progress is tracked in `onboarding-state.md` in the member profile.

### Reading the Collections Catalog

The collections catalog is assembled at runtime from `org-config.installed_collections[]` — the authoritative record of what's installed (maintained by `publish-updates` Step 6's writeback, fixed in core 3.7.4 — see bug `20260522-8d20ea22-4`).

To build the catalog (revised in core 3.7.4 to close bug `20260522-8d20ea22` — the previous `aifs_list("/")` approach required Drive-level membership and broke for non-admin members):

1. Read org-config: `aifs_read("/org-config.json")`, by plain path on every backend. Parse `installed_collections[]` and `resource_ids`.
2. For each entry where `status: "installed"`:
   - Skip `agent-index-core` and `agent-index-marketplace` — these are infrastructure, not user-installable capabilities.
   - Read the collection's manifest directly: `aifs_read("/{name}/collection.json")`, by plain path on every backend (Remote Filesystem Access above; the executor's org map makes the read deterministic for non-Drive-member members and immune to same-named-folder ambiguity, bug 20260606-…-db13). Extract `display_name`, `category`, `description`, `version`, and the `api[]` list.
   - The `api[]` entries name each public capability; no separate `aifs_list("/{name}/api/")` is needed (the catalog is fully described by `collection.json` itself).

**Defensive read semantics** (added in 3.7.4): if any individual `aifs_read("/{name}/collection.json")` fails (NOT_FOUND, permission denied, or returns invalid JSON), do NOT halt the bootstrap. Skip that collection with a one-line notice: *"Skipped collection `{name}`: collection.json not readable ({error reason}). The collection's capabilities will not be available in this session; ask your admin to verify the install."* Continue to the next entry. This handles transitional cases where `org-config.installed_collections[]` is stale relative to the remote filesystem (e.g., between a 3.7.4 ship and the admin running publish-updates' new writeback for the first time — see bug `20260522-8d20ea22-4`'s fix in this same release), as well as any genuine drift where a collection was hand-removed from remote without updating `org-config`.

The result is a structured catalog: collection name, display name, category, description, and list of available API skills and tasks with their descriptions.

If no collections are found beyond the infrastructure collections (or all entries were skipped via defensive reads): surface this to the member. There is nothing to install yet. The org admin needs to install collections via the marketplace before members can set up capabilities.

### First-Time Onboarding Sequence

**Phase 1 — Prerequisites check**

Verify that member bootstrap is complete by confirming `filesystem.md` exists in the member profile and the remote filesystem is accessible (call `aifs_auth_status()` to check). If not: invoke `run agent-index skill member-bootstrap` before proceeding. Do not continue until bootstrap is confirmed complete.

Verify that preferences setup is complete by confirming `preferences.md` exists in the member profile with populated values. If not: invoke `run agent-index skill preferences-management` to run the initial setup interview before proceeding. Do not continue until preferences are established.

**Phase 2 — Role determination**

Explain to the member that agent-index uses their role to suggest which skills and tasks are most relevant. A role is a starting point — they can install anything they want regardless of role, and they can change their role later.

**Step 1: Org role layer**

Read `org-config.json` — `aifs_read("/org-config.json")`, by plain path on every backend — and check for `org_roles`. If `org_roles` is defined and non-empty:

- Present org roles to the member: "Your org has defined these roles to help configure your workspace. Which best describes your function?"
- List each role with its `display_name` and `description`
- Allow the member to select one, or to skip ("none of these fit")
- When the member selects an org role:
  a. Write the selected `org_role` to the member's entry in `members-registry.json`, by plain path on every backend and revision-aware: `revision = aifs_stat("/members-registry.json").revision`, `aifs_read("/members-registry.json")` (read), modify in memory, then `aifs_write("/members-registry.json", ..., if_revision=revision)` (write back); on `REVISION_CONFLICT` start again from the stat (cap 5 attempts); if the conflict says `our_write_current` is `true` the role is already saved, so stop retrying; for `our_write_current: null` and `restored: "uncertain"`, and for telling the member when another member's save was replaced, follow runtime-reference.md § "Remote access failures (detail)"; after 5 attempts tell the member their role wasn't saved to the registry and continue
  b. Use the role's `default_collections` to determine which collections to focus on in Phase 3
- If the member skips: proceed without an org role (all collections treated equally in Phase 3)

**Step 2: Per-collection roles**

Within the collections identified by the org role (or all collections if no org role), present per-collection roles if they exist.

Assemble the list of available per-collection roles. Present them to the member with brief descriptions. Ask the member which role best describes their function.

If the member's role is clear from a single collection: present just that collection's roles.
If roles span multiple collections (e.g., an HR collection provides HR roles, an org collection provides company-specific roles): present all available roles grouped by collection and let the member choose.
If the member cannot find a matching role: allow them to proceed without a role. Use no role-suggested parameter defaults — all role-suggested parameters will fall back to member-defined during setup interviews.

Read the selected per-collection role definition. Load `recommended_skills`, `recommended_tasks`, and `parameter_defaults` into working context for use during Phase 3.

Write the selected per-collection role to `/members/{member-hash}/profile/role.md` as the fully flattened role definition (resolve inheritance before writing — the installed role has no `extends` references).

**Phase 3 — Capability selection**

When an org role was selected in Phase 2:
- Pre-filter the recommended capabilities to prioritize those from the role's `default_collections`
- Present them first, clearly grouped: "Recommended for your role:"
- Then offer: "You can also browse capabilities from other installed collections if you'd like."
- The member can still install from any collection — the org role just sets the defaults

When no org role was selected:
- Fall through to the existing behavior (present all available capabilities equally)

Present the recommended skills and tasks for the member's role (or org role's default collections). For each, provide:
- Display name
- One-sentence description (from the skill/task `description` frontmatter field)
- The alias that will be assigned

Ask the member to confirm the recommended set, modify it, or add capabilities from other collections.

If the member wants to browse beyond recommendations: present the full catalog of available skills and tasks grouped by collection. Allow the member to add any of them.

Once the member has confirmed their selection:

1. Resolve the full dependency tree for the confirmed set:
   - For each selected skill and task, read its `dependencies.skills` and `dependencies.tasks`
   - Check each dependency against the selected set — add any not already included
   - Repeat until the dependency tree is fully resolved (no new additions)
   - If a dependency cannot be found in any installed collection: flag it as unresolvable. The skill or task that requires it will be installed as `dependency_status: incomplete`. Surface this to the member.

2. Determine installation order: bottom-up dependency order. Skills that nothing depends on install first; skills that others depend on install before the skills that need them; tasks install after all their required skills.

3. Present the complete installation plan to the member:
   > "Here is what I will install for you, in order:
   > Skills: {list}
   > Tasks: {list}
   > {Any flagged as incomplete due to unresolvable dependencies}
   > Ready to proceed?"

Get confirmation before beginning any installations.

**Phase 4 — Installation and setup**

**Phase 4a — Collection-level materialization (added in core 3.29.0).** Before the per-capability loop below, run once for each distinct collection represented in the installation order:

1. Check whether the collection ships bundled scripts: `aifs_exists("{base}/apps")`, `{base}` being `/{collection}` (by plain path on every backend; see Remote Filesystem Access). If it does not, skip to the next collection — this is the common case and is not an error.
2. Copy the collection's `apps/` directory to the member's LOCAL workspace at `members/{member_hash}/installed/{collection}/apps/`, preserving the directory structure beneath it and skipping dotfiles (`.gitignore`, `.DS_Store`, any `.`-prefixed path segment except `.gitkeep`; finding 23) (some collections nest scripts one level deep, e.g. `apps/gmail-labeler/label_emails.py`). Read each file with `aifs_read` and write it with the native file tools, the same remote-read → local-write pattern used for capability definitions in the loop below.
3. Set the **core-injected** parameter `apps_path` for every capability in this collection. Two values, deliberately different (the developer collection's `marketplace-eligibility.md` § "Core-Injected Parameters (core 3.29.0+)"):

   - **Store** the path **relative to `project_dir`**: `members/{member_hash}/installed/{collection}/apps`. No machine, user, drive or mount prefix.
   - **Consume** it absolute: resolve at invocation by joining the stored relative path onto the current runtime's `project_dir` (the directory containing `agent-index.json`). Workflows use `{apps_path}` unchanged — `python {apps_path}/forward-bug.py` still gets an absolute path and still works from any working directory.

   **Never store an absolute path here (`appspathsandboxleak`, corrected in 3.29.2).** In Cowork the agent's `project_dir` is a per-session sandbox mount, so an absolute record names a location that does not exist on the member's own machine and does not survive the session. 3.29.0/3.29.1 got this wrong and every recorded value in production pointed at a dead sandbox.

   **Recompute it, never trust the stored value.** Write it to `setup-responses.md` under `## Org-Mandated Parameters`, as a `### apps_path` block with the single-line `- **Value:**` shape (step 8's canonical format) — the same place and shape `apply-updates` step 5b writes it on the migration path, so a fresh install and an upgraded install are indistinguishable afterwards. Re-resolve at the start of every setup and upgrade run rather than carrying the stored literal forward. `project_dir` moves — a different machine, a re-mounted Cowork folder, a member who relocates their workspace — and a baked-in absolute path silently points at nothing after any of those. The stored value is a record of the last resolution, not an input to the next one.

   This is a core-supplied value, not a collection-declared parameter: it is injected into the setup context in the same way as org-mandated values (step 4 of the loop) and is never asked for interactively. Collections MUST NOT declare `apps_path` in their setup templates — see the developer collection's `marketplace-eligibility.md` § "Core-Injected Parameters (core 3.29.0+)".
4. **On failure, halt.** If any file in `apps/` cannot be read or written, stop the installation and surface which file failed. Do not warn-and-continue: a partially materialized `apps/` is worse than none at all, because setup templates commonly gate on "does this script exist" and a partial directory can pass that check while the collection is still broken.

`apps/` is collection-owned and core-managed. Nothing else may write into it — member-specific data belongs at `members/{member_hash}/{collection}/`, outside the installer's territory (the developer collection's `marketplace-eligibility.md` § "Member Data Placement (normative)"). That separation is what makes overwriting it in place in the upgrade flow below safe.

**Phase 4b — Per-capability installation.** For each skill and task in the determined installation order:

1. Announce what is being installed: "Installing {display name}..."
2. Create the directory structure in the member's LOCAL workspace at the collection-qualified install path `members/{member_hash}/installed/{collection}/{type}/{name}/` (the `{collection}` segment prevents same-named capabilities from different collections from colliding — bug `instdir`; the path is derivable from the member-index entry, which records `collection`, `type`, and `name`). **`{type}` is the singular folder `skill` or `task`** — the entry's type — and the entry's `installed_path` records it, `installed/{collection}/{type}/{name}/`; apply-updates writes wherever `installed_path` points, so installs that recorded the plural `skills/`/`tasks/` keep it (finding 70). Under `installed/{collection}/`, the collection's `apps/` directory — materialized once in Phase 4a — sits as a **sibling** of `skill/` and `task/`, never inside them.
3. Read the canonical definition file from the remote collection via `aifs_read("/{collection}/api/{name}.md")` and write it to the member's local workspace
4. Inject org-mandated parameter values (from the collection's `setup/collection-setup-responses.md`, read via `aifs_read`) into the setup context, together with the core-injected `apps_path` resolved in Phase 4a (if this collection ships `apps/`). Core-injected values are supplied silently and are never presented for confirmation.
5. Inject role-suggested parameter defaults from `role.md` into the setup context
6. Read the setup template (`{name}-setup.md`) from the remote collection via `aifs_read("/{collection}/api/{name}-setup.md")`
   **Pre-Setup Checks are advisory for installation** (`presetupblocks`, 3.32.0 live test). A template's `## Pre-Setup Checks` describe what the capability needs before it is *useful* (e.g. "at least one project exists"). Except for "collection setup completed" (`collection-setup-responses.md` exists — that one blocks), a failed check never blocks installing: install the capability, record the unmet check in its `manifest.json` (`presetup_unmet: [...]`), and tell the member in one line, e.g. *"Installed manage-action-items — it'll be useful once you have a project."* A new member normally has no projects or strategies yet.
7. Conduct the setup interview for this skill or task:
   - Skip questions for `[org-mandated]` parameters — inject the value silently
   - Pre-fill `[role-suggested]` parameters with role defaults — present to member for confirmation
   - Present `[member-overridable]` parameters with their defaults — invite changes
   - Ask for `[member-defined]` required parameters — these must be provided before completing setup
8. Write `setup-responses.md` with all collected values, in the **canonical setup-responses format** (normative as of core 3.11.2 — closes bug `20260530-8d20ea22`; `apply-updates` Phase 4.5 step 9 machine-parses exactly this shape):

   ```markdown
   ---
   capability: {name}
   collection: {collection}
   capability_version: {version from the .md frontmatter}
   completed: {YYYY-MM-DD, or "partial"}
   ---

   ## Org-Mandated Parameters (from collection setup)

   ### {param_name}
   - **Value:** {value}

   ## Role-Suggested Parameters

   ### {param_name}
   - **Value:** {value as confirmed or changed by the member}

   ## Member Parameters

   ### {param_name}
   - **Value:** {value}
   - **Provenance:** member-overridable | member-defined
   ```

   **Format rules (normative):** one `###` block per parameter; the `- **Value:**` line is REQUIRED and machine-parsed — keep the value on that single line (JSON-encode multi-line or structured values). All three `##` section headings MUST be present even when a section has no parameters — if the `## Org-Mandated Parameters` section is absent, every org-mandated key the capability uses counts as drift in apply-updates' manifest-sync step 9, which recreates the section holding just those keys. The heading may carry trailing parenthetical text; parsers match on the `## Org-Mandated Parameters` prefix. The org-level `collection-setup-responses.md` (written in Phase 2, stored at `/{collection}/setup/collection-setup-responses.md`) uses the same `### {param_name}` + `- **Value:**` shape under a single `## Org-Mandated Parameters` heading, after frontmatter `collection`, `collection_version`, `setup_status` (`complete` | `incomplete`) and `completed` (date) (finding 14; `collection-authoring-guide.md` points here). Readers also accept the older `## Parameters` heading and treat flat-YAML or prose files as carrying no machine-readable parameters (apply-updates step 9). A partial interview (member exits mid-setup) writes the same format with `completed: partial` — see Edge Cases.
9. Write the personalized installed instance to the member workspace under the collection-qualified install path `members/{member_hash}/installed/{collection}/{type}/{name}/` (see step 2)
10. Write `manifest.json`: the remote `{name}-manifest.json` content plus this install's fields — version, `installed_date`, `provenance`, the parameter provenance map, `dependency_status` / `missing_dependencies` as resolved in step 1, and `presetup_unmet` if a pre-setup check failed. Store it only under the name `manifest.json`; don't also keep the remote file under its own name `{name}-manifest.json` (nothing local reads it and nothing updates it, so it goes stale — bug `20261019-8d20ea22-231132-1928`). Never write a top-level `_file_end` or `_end` key, or any top-level key whose value is the string `AIFS:FILE-END` (a published manifest's end marker; cp-07). apply-updates' manifest-sync keeps the install-time fields when it resyncs this file.
11. Write the entry to `member-index.json`:
    - **`version` field:** use the `version` value from the `.md` frontmatter parsed in step 3 — the same value written to `manifest.json` in step 10. Do NOT use the collection's `collection.json` version. Capabilities version independently of their parent collection; the member-index entry tracks the per-capability frontmatter version. (This was historically ambiguous in the spec; clarified in core 3.7.0. The Phase 4.5 manifest_sync sweep in apply-updates 3.4.0 reconciles existing installs that wrote the wrong value.)
    - **`installed_path`:** `members/{member_hash}/installed/{collection}/{type}/{name}/` (project-relative, as existing records store it; `{type}` singular — step 2). Some 3.x records are relative to `members/{member_hash}/` (`installed/…`); readers accept both.
    - Check for alias collisions against all existing entries in the member index
    - If no collision: write the collection-assigned default alias
    - If collision: surface it to the member and resolve before writing (see Alias Collision Handling)
    - **`known_capabilities[{collection}]`** (cp-01a): in the same write, set it to the names in the collection's `collection.json` `api[]` (entries are strings or `{name}` objects), so a later upgrade has a baseline for naming new capabilities (apply-updates' manifest-sync step 8)
12. Confirm installation: "{Display name} is installed. Invoke it with {alias}."

After all installations are complete, proceed to Phase 5.

**Phase 5 — Verification and completion**

Review the completed installations:
- Confirm count of skills and tasks installed
- List any that were flagged as `dependency_status: incomplete` with a brief explanation
- List any external dependencies surfaced, with the system name and contact provided in the collection manifest
- For each collection whose `apps/` was materialized in Phase 4a, confirm the directory is present at `members/{member_hash}/installed/{collection}/apps/`. Note that bundled scripts may declare third-party dependencies in a `requirements.txt` alongside them; core materializes the files but does **not** install those packages. If a collection ships one that is more than a comment, surface it: "{Display name} bundles scripts that need additional packages — see `{apps_path}/requirements.txt`."

Write onboarding completion state to `/members/{member-hash}/profile/onboarding-state.md`:

```markdown
# Onboarding State
**Completed:** {date}
**Role:** {role display name} from {collection}
**Skills Installed:** {N}
**Tasks Installed:** {N}

## Installed Capabilities
{list of name, collection, alias for each installed skill and task}

## Incomplete Installations
{list of any skills/tasks with dependency_status: incomplete, and why}

## External Dependencies Pending
{list of external systems that need access configured, with contacts}
```

After writing `onboarding-state.md`, also update the member's entry in `members-registry.json`, by plain path on every backend and revision-aware (`revision = aifs_stat("/members-registry.json").revision`, read via `aifs_read("/members-registry.json")`, modify, write back via `aifs_write("/members-registry.json", ..., if_revision=revision)`; on `REVISION_CONFLICT` start again from the stat, cap 5 attempts; if the conflict says `our_write_current` is `true` the role is already saved, so stop retrying; for `our_write_current: null` and `restored: "uncertain"`, and for telling the member when another member's save was replaced, follow runtime-reference.md § "Remote access failures (detail)"; after 5 attempts tell the member their role wasn't saved to the registry and continue) with `org_role` set to the selected org role's `role_id` (or null if none selected).

**Phase 5a — Natural-language routing (`freshrouting`, core 4.0.0 live test finding 45).** If `members/{member_hash}/profile/routing.json` doesn't exist, create it now — a fresh member otherwise has none until some later `@ai:update` happens to run apply-updates Phase 5. Use exactly apply-updates' Phase 5 procedure and schema: scan `agent-index-core`, `agent-index-marketplace` and every collection just installed (each `/{collection}/collection.json`, by plain path), collect the `triggers` — for collections other than core and the marketplace, only those of capabilities the member actually installed (in `member-index.json`; finding 90) — present cross-collection phrase collisions to the member (the unchosen mapping gets `active: false`), show the table, write the file. If `routing.json` already exists (an install adding capabilities later), merge the triggers of the newly installed capabilities as apply-updates Phase 4 step 4 does (installed capabilities only — finding 90), never overwriting customized mappings.

**Phase 5b** — (Step removed in core 4.0.0: the permission helper is retired.)

Surface the completion summary to the member:

> "You're all set. Here's what was installed:
> {brief list of capabilities with aliases}
> {Any notices about incomplete installations or external dependencies}
> Start by trying {first recommended task alias} — {one sentence on what it does}.
> Say '@ai:tutorial' anytime to learn more about how the system works."

### Ongoing Management Mode

When invoked by a member who has already completed onboarding, determine what they want to do. If the invocation is general ("check my setup," "what's available"), present the management dashboard. If it is specific ("install time-off," "upgrade my email task"), proceed directly to that operation.

**Management Dashboard**

Before rendering, perform the dashboard scan. For every entry in the member's `member-index.json`:

1. Read its `collection` and `name` fields.
2. Call `aifs_exists("/{collection}/api/{name}.md")`.
   - If it exists: read the file, parse the frontmatter `version`. Cache the result for this run, keyed by full path, to avoid re-reading on later sections.
   - If it does not exist (PATH_NOT_FOUND): mark the entry as **orphaned — removed from collection**. The capability's collection still exists but the file was removed in a later collection version.
   - If the collection itself is unreachable (Step 3-style "missing — directory not found"): mark the entry as **collection unavailable** and exclude it from version comparison; surface in *Needs Attention* as a connectivity issue rather than as an upgrade signal.

Present four sections:

*Installed* — all skills and tasks currently in `member-index.json`, with version, collection, and alias. Excludes entries flagged as orphaned (those appear in *Removed from Collection* below).

*Available* — skills and tasks in installed collections that are not yet in the member's index. Group by collection. Show the alias that would be assigned.

*Needs Attention* — any installed capabilities matching any of the following conditions. Each condition produces a distinct row type so the member can act on each appropriately:

- **`eol_date` within the deprecation threshold** — capability is approaching end-of-life.
- **`dependency_status: incomplete`** — a dependency could not be resolved at install time.
- **Upgrade available** — the member-index `version` (set by the install/upgrade flow from `api/{name}.md` frontmatter) is **older than** the current frontmatter `version` of the corresponding `api/{name}.md` on the remote filesystem. The comparison is strict less-than using semver: `installed_version < frontmatter_version` flags an upgrade. Equal versions are up-to-date. Local-ahead-of-remote (`installed_version > frontmatter_version`) is rare but possible and should be surfaced as an informational note ("local version is ahead of published") rather than as an upgrade.
- **Collection unavailable** — the capability's collection is unreachable; surface so the member knows their dashboard view is incomplete.

Do **not** compare the member-index per-capability `version` against `collection.json`'s `version` field. The member-index records the capability's `.md` frontmatter version at install/upgrade time, not the collection-level version. Capabilities version independently of their parent collection, so a collection-level bump (trigger arrays, README polish, etc.) does not imply any installed capability is out of date.

*Removed from Collection* — any installed capabilities flagged as orphaned during the scan above (capability file no longer exists in its collection, but the collection itself is still reachable). For each, show: name, collection, member-index version recorded locally, and the alias. Offer a one-click **Remove** action for each entry that triggers the existing "Removing an Installed Capability" flow (see below) — never auto-remove. The member may want to keep the local installed copy for reference even though the capability is gone from the collection.

If there are no orphaned entries, omit this section entirely from the dashboard render rather than showing an empty placeholder.

Offer actions: install something new, upgrade something, remove an orphaned capability, show details about a capability, or exit.

**Installing a Single Capability**

When a member asks to install a specific skill or task:
1. Find it in the collections catalog
2. Resolve its dependency tree — install dependencies first if needed
3. **Materialize the collection's `apps/` directory if it is not already present** (Phase 4a above), for this capability's collection and for any collection pulled in by the dependency tree. A single on-demand install is the first capability from its collection as often as not, so this cannot be assumed done.
4. Run the setup interview (same as Phase 4b, steps 6–11 above)
5. Confirm completion

**Upgrading an Installed Capability**

When a member asks to upgrade, or when upgrading is triggered from the management dashboard:

1. Read the current version from the member's local `member-index.json`
2. Read the new version's definition, setup template, and manifest from the remote collection via three calls:
   - `aifs_read("/{collection}/api/{name}.md")` — capability definition
   - `aifs_read("/{collection}/api/{name}-setup.md")` — setup template
   - `aifs_read("/{collection}/api/{name}-manifest.json")` — manifest
3. Read the member's existing local `setup-responses.md`
4. Run the upgrade flow from the collection's upgrade script (read via `aifs_read("/{collection}/upgrade/{old-version}-to-{new-version}.md")`) if one exists for this version boundary
5. Migrate preserved responses automatically
6. Present reset parameters and new parameters to the member for input
7. Produce the migration report: preserved / reset / requires attention
8. **Write the new version's content to the member's local installed instance.** This is a content-replacement step, not a bookkeeping step:
   - Write the contents read in step 2 to the corresponding local files at the collection-qualified path `members/{member_hash}/installed/{collection}/{type}/{name}/` — `{name}.md` and `{name}-setup.md` as read, and `manifest.json` as a **merge**: the remote `{name}-manifest.json` (stored locally only as `manifest.json`, the name Phase 4b step 10 and apply-updates' manifest-sync subroutine use — finding 70) with every local key the remote copy doesn't define kept (the install records, such as `installed_date`, `provenance` and `presetup_unmet`) and `dependency_status` / `missing_dependencies` re-evaluated against `member-index.json`, exactly as apply-updates' manifest-sync step 5 does (bug `20261020-8d20ea22-232723-4284`). As there, `parameter_provenance` is merged key by key (cp-07): start from the local map, take the remote value for each key the remote map defines, keep a local key the remote doesn't define only if the parameter still exists for this install — a `### {key}` block in the **migrated** `setup-responses.md` this step writes (not the old one, so a parameter the upgrade retired is dropped), or `apps_path` while `installed/{collection}/apps/` exists — and drop other local keys; the merge never adds an entry or changes a kept value (`apps_path` stays `core-injected`). Never write a top-level `_file_end` or `_end` key, or any top-level key whose value is the string `AIFS:FILE-END`, and remove one already in the local file. Remove a stale local `{name}-manifest.json` if one exists; a refused delete is one line, not a failure (bug `20261019-8d20ea22-231132-1928`). (The `{collection}` segment was added for bug `instdir` so same-named capabilities from different collections no longer collide on `installed/{type}/{name}/`.)
   - **Old-unqualified migration:** if a pre-`instdir` directory exists at the unqualified `members/{member_hash}/installed/{type}/{name}/`, move it to the qualified path before writing (or, if the qualified path already has content, archive the unqualified directory to a timestamped backup) so no stale duplicate is left behind. Upgrades already rewrite these files, so this migration piggybacks on the normal upgrade write and needs no separate migration script.
   - Write the migrated `setup-responses.md`.
   - **Re-materialize the collection's `apps/` directory (added in core 3.29.0)** if the collection ships one and this upgrade crosses a collection version boundary, by the same rule as apply-updates' manifest-sync step 5a (bug `20261019-8d20ea22-231132-1928`): **overwrite files in place; never remove the directory and re-copy** (finding 83 — a Cowork mount refuses deletes until the member grants folder-delete permission, and a remove-then-copy that fails halfway leaves no scripts at all). Write every file from `/{collection}/apps` over its local copy, then delete only local files under `apps/` that the new version no longer ships; a refused delete of a retired file is one line, not a failure. The result must match the remote `apps/` exactly, apart from Python's caches (cp-10: under the local `apps/`, `__pycache__/` folders and `*.pyc` files at any depth are never deleted as no longer shipped, never counted or listed, and not copied if a collection ships them): `apps/` is collection-owned and core-managed, so nothing in it is preserved, and a collection that stashed member data there loses it — the intended failure. Re-materialize once per collection per upgrade run, not once per capability. `apps_path` does not change and needs no migration.
9. Update the `version` field in `member-index.json` for this capability to the **`.md` frontmatter version** parsed in step 2 — the same value written to `manifest.json` in step 8. Do NOT use the collection's `collection.json` version. (Clarified in core 3.7.0 to match Phase 4b step 11's wording; same data-shape principle.) Also set the entry's `dependency_status` and `missing_dependencies` to the values step 8's merge computed for `manifest.json`, writing them when they are missing as well as when they differ (cp-06).
9a. **Aliases follow the setup template (`civiewpermsclash`, core 4.0.0; finding 103, core 4.3.0).** If the new setup template registers a different `@ai:` alias than the entry's `alias`: check the new alias against the member's other aliases (`alias` and `alias_override` of every other entry) as on install. On a collision, keep the old `alias` and say "{Display name} now uses `{new}`, which you already use for {other}; I kept `{old}`." Otherwise set `alias` to the new one, and **then:** if the entry has an `alias_override` (an alias the member chose), leave it as it is and say nothing (it stays their effective alias); if it has none, add the alias-change line "`@ai:{old}` is now `@ai:{new}`." to this upgrade's summary (`alias_changes[]`). Client-intelligence 2.4.1 renamed its `view-permissions` alias to `@ai:view-client-permissions` this way, so it no longer shadows core's `@ai:view-permissions`.
10. Confirm: "{Display name} upgraded from {old version} to {new version}.", followed by the `alias_changes[]` lines from step 9a, one per line. When this flow runs for apply-updates (Phase 4 delegates to it), the same lines go into apply-updates Step 6's completion summary.

**If no upgrade script exists for this version boundary (MINOR or PATCH upgrade):** still perform steps 2 and 8 — read the new content from remote and write it to the local install path. Carry all existing setup responses forward unchanged. Update the version in `member-index.json`. The "no upgrade script" branch is *not* a bookkeeping-only operation — the actual file content must be replaced. Skipping step 8 leaves the local file stale relative to what `member-index.json` claims is installed (which is the failure mode in bug `20260502-8d20ea22-5`).

**Removing an Installed Capability**

When a member asks to remove a skill or task:
1. Check `member-index.json` for any other installed tasks that list this skill in their `dependencies.skills`
2. If dependencies exist: surface the affected tasks. Ask the member to confirm they understand those tasks will be affected. Require explicit confirmation before proceeding.
3. If no dependencies, or after confirmation: remove the entry from `member-index.json`, archive the member's installed directory (the collection-qualified `members/{member_hash}/installed/{collection}/{type}/{name}/`) to a timestamped backup location, `members/{member_hash}/archive/{YYYYMMDDTHHMMSSZ}-{name}/` (do not delete — the member may want to reinstall), confirm removal.
4. **If this was the last installed capability from its collection (added in core 3.29.0)** and `members/{member_hash}/installed/{collection}/apps/` exists, archive that directory to the same timestamped backup location alongside the capability directory. Do not delete it, and do not archive it while any capability from that collection remains installed — `apps/` is shared by every capability in the collection, so removing it early breaks the survivors.

### Alias Collision Handling

During installation, before writing an alias to `member-index.json`, check whether the alias is already in use by any existing entry (either as `alias` or `alias_override`).

If no collision: write the collection-assigned default alias and proceed.

If collision detected: surface it immediately:
> "The default alias for {new skill/task} is {alias}, but that alias is already used by {existing skill/task}. Please choose a different alias for one of them."

Present options:
- Keep the existing assignment, assign a new alias to the new capability (member provides)
- Reassign the existing capability to a new alias (member provides), give the default to the new one
- Assign new aliases to both

Do not proceed with installation of this capability until the collision is resolved. Write the resolution to both affected entries in `member-index.json`.

### Progress Tracking and Resumption

During multi-step operations (primarily first-time onboarding), write progress to `onboarding-state.md` after each completed phase. If the session is interrupted and the skill is re-invoked later:

1. Read `onboarding-state.md` to determine what has been completed
2. Confirm to the member where things stand: "It looks like you got through role selection and installed {N} capabilities last time. Want to pick up from there?"
3. Resume from the next incomplete phase

Do not re-run completed phases. Do not re-install capabilities that are already present in `member-index.json` unless the member explicitly requests a reinstall.

### Style & Tone

First-time onboarding is a significant moment for a new member — they are setting up their working environment. Conduct it with appropriate care: explain what is happening at each step, give the member genuine choices rather than just confirming defaults, and celebrate completion.

Ongoing management interactions should be efficient. The member knows the system and wants to get things done. Present information clearly, confirm actions concisely, and complete operations without unnecessary ceremony.

Setup interviews for individual skills and tasks should feel like a natural conversation about how the member works — not a configuration form. The goal is a well-configured capability, and the path to that is understanding how the member actually works.

### Constraints

Never install anything without explicit member confirmation. For batch installs, one confirmation for the full list is sufficient — but the full list must be presented before asking for confirmation.

Never skip dependency resolution. Every installation must have a fully resolved dependency tree before proceeding, even for single-capability installs triggered in ongoing management mode.

Never overwrite an existing installed instance without running the upgrade flow. If a capability is already installed and the member asks to install it again, treat it as a reinstall request — confirm explicitly and run the upgrade flow (or re-run setup if the member wants a clean reconfiguration).

Never modify `agent-index.json` or any collection directory on the remote filesystem. This skill reads collection definitions from remote via `aifs_read` — it does not modify them. All local writes are confined to the member's local workspace at `members/{member-hash}/`. The only remote write this skill performs is updating `members-registry.json` with the member's org role.

Never write an alias to `member-index.json` that collides with an existing alias without explicit collision resolution. The collision resolution must be completed before the installation entry is written.

If the collection's `collection-setup-responses.md` cannot be read from the remote filesystem via `aifs_read("/{collection}/setup/collection-setup-responses.md")` (the collection was installed but org-level setup was never completed by an admin), surface this as a blocker for any capability from that collection — and name the exact remedy so the member can relay it (bug `20260615-8d20ea22-setupresp`: members were blocked org-wide because a bulk/defaults install never wrote the responses file):
> "The {collection display name} collection is installed but hasn't had its **org-level setup** completed, so its skills and tasks can't be configured yet. Ask your org admin to run `@ai:install-collection {collection}` (or the collection's setup) once — even accepting all defaults writes the required `collection-setup-responses.md`. After that, re-run setup and this collection's capabilities will be available."

This is a per-collection org-admin action, not something the member can self-resolve. If MULTIPLE installed collections are missing their responses file, list them together so the admin can fix them in one pass.

### Edge Cases

If a role is selected that has an `extends` chain deeper than 3 levels: surface an authoring error notice, do not install the role, and allow the member to select a different role or proceed without one. Report the issue to the member with enough detail to relay to their org admin.

If a setup interview for a specific skill or task fails partway through (member exits, session ends): write whatever responses were collected to `setup-responses.md` as a partial record. Mark the installation as incomplete in `manifest.json`. On the next run, detect the partial installation and offer to complete the setup from where it left off rather than starting over.

If the same skill or task appears in more than one installed collection (same `name` field in different collections): surface this during capability selection. Present both versions, explain which collection each comes from, and let the member choose which to install. Do not install both without explicit confirmation.

If a collection's API directory is empty (a collection is installed but has no skills or tasks in `api/`): include the collection in the catalog but note it as providing no installable capabilities. It may provide roles only, or it may be incompletely set up.

If the member's role has `recommended_tasks` that depend on skills not in `recommended_skills`: add the missing skills to the recommended set automatically and explain why: "I've also added {skill} because {task} requires it."

If an upgrade script references a version boundary that does not exist in the remote collection's `/upgrade/` directory (e.g., a chain step like `2-to-3.md` is implied by the version jump but the file is absent): do not guess and do not run a partial chain. Surface the inconsistency, install the capability at its current published version without running the broken upgrade chain, and direct the member to notify the org admin — the collection's upgrade chain is out of sync with its published versions and needs an author-side fix.

<!-- RECONSTRUCTED 2026-06-10: original tail lost to truncation (bug 20260608-8d20ea22-003039-trunc); completion reviewed and approved by Bill. -->

<!-- AIFS:FILE-END -->

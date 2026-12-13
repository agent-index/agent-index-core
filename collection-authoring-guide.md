# Collection Authoring Guide

**Companion to:** the developer collection's `marketplace-eligibility.md` (the formal requirements) and `runtime-reference.md` (the runtime rules)
**Last Updated:** 2026-12-13

---

## Purpose

`marketplace-eligibility.md` (developer collection) defines what a collection must contain. This guide explains how to build one well. It covers design decisions, authoring patterns, and practical advice drawn from building the first-party collections (Projects, Strategy, Capture, Email Triage). Read `marketplace-eligibility.md` first — this guide assumes you know the required file structure and schemas.

---

## Thinking About Your Collection

Before writing any files, answer three questions:

**What recurring workflow does this automate?** A collection should map to something a person does repeatedly — triaging email, managing projects, running competitive briefings. If you can't describe the workflow in one sentence, you may be bundling too much into a single collection.

**Who configures it and who uses it?** Agent-index has a two-level configuration model: org admins set policies, members personalize within those policies. If your collection has no org-level decisions (everything is per-member), you still need a `collection-setup.md`, but it can be minimal. If it has heavy org-level configuration (like Projects, which has 10+ feature flags), plan your setup interview carefully.

**What's the minimum viable set of skills and tasks?** Start small. A collection with one task and one config skill is perfectly valid. You can add capabilities in MINOR versions without breaking anything. The email-triage collection launched with 4 API members; Capture launched with 6. Neither needed more at v1.0.

---

## Skills vs. Tasks

The distinction matters for how members interact with your collection:

**Tasks** are things the agent *does*. They run, produce output, and finish. Email triage scans the inbox and delivers a summary. Project creation walks through a brief and writes a project file. Tasks have a clear start and end.

**Skills** are things the agent *knows how to do on demand*. They're interactive capabilities that respond to member requests. Email triage config lets members manage their categories whenever they want. Project editing lets members modify any aspect of a project. Skills are ongoing — there's no single "run" that completes.

The practical difference: tasks typically have a `Workflow` section with numbered steps. Skills typically have a `Directives` section describing how to handle different member requests. Both patterns are valid and well-tested across the existing collections.

### When to split a skill from a task

If your task has a "configure settings" sub-flow that members will want to invoke independently, split it into a separate skill. Email Triage did this: the core triage *task* scans the inbox, but category management is a separate *skill* (`email-triage-config`) because members adjust categories at different times than when they run triage.

If two capabilities share the same state file (like `setup-responses.md`), that's fine — skills and tasks within a collection can read and write the same files. Just document which files each one touches. Note: capability bindings are stored in their own dedicated file (`capability-bindings.json`), separate from `setup-responses.md` — see "Designing for Capability Providers" below.

---

## Designing the Parameter Model

the developer collection's `marketplace-eligibility.md` § "Setup Template Requirements" requires that every parameter in a setup template be annotated with one of four provenance tiers. But the spec doesn't explain *when to use which tier* — that's a design decision. Here's the guidance.

### `org-mandated`

These are decisions the org admin makes once and members can't override. Use this tier for anything where inconsistency across members would cause problems: shared filesystem paths, label naming conventions, delivery channels, platform choices.

**Test:** If two members in the same org configured this differently, would things break or get confusing? If yes, it's org-mandated.

**Examples:** `delivery_method` (email-triage), `projects_default_visibility` (projects), `comms_platform` (projects)

### `role-suggested`

Defaults vary by the member's org role, but the member can override. This tier is rare — most collections don't need it. Use it when a sensible default depends on what someone does in the org (an engineer might want different priority sensitivity than an executive).

**Test:** Would different roles in the org reasonably want different defaults for this parameter? If yes, and you can define those defaults, use role-suggested.

**Examples:** `priority_sensitivity` (email-triage)

### `member-overridable`

There's a default (set by the org or the collection), but members can customize it. This is the most common tier for list-type parameters where you want to give members a starting point but let them personalize.

**Test:** Is there a reasonable default, but members will likely want to tweak it? If yes, it's member-overridable.

**Examples:** `categories` (email-triage), `default_validation_level` (strategy)

### `member-defined`

No default exists — the member must provide this value. Use for inherently personal data: their Slack ID, credential paths, VIP sender lists, relevance criteria.

**Test:** Is there literally no sensible default because the value is unique to each person? If yes, it's member-defined.

**Examples:** `slack_user_id`, `token_dir`, `vip_senders` (email-triage)

### Common mistake: Over-using `org-mandated`

It's tempting to make everything org-mandated for consistency. Resist this. Members who can't customize their experience disengage. The email-triage collection makes `categories` member-overridable even though the org provides defaults — this means every member can add categories for their specific email patterns while still starting from a shared baseline.

---

## Writing Setup Interviews

Setup templates are *interview scripts*, not configuration forms. The agent reads them and conducts a conversation with the member. Write them accordingly.

### Progressive disclosure

Don't ask all questions upfront. Gate questions behind earlier answers:

```markdown
### `brief_enabled` [org-mandated]
Ask: "Would you like to enable structured project briefs?"
- If yes → proceed to `brief_sections`
- If no → skip to `milestones_enabled`
```

This keeps the interview focused. A member who doesn't want briefs shouldn't have to sit through questions about which brief sections to include.

### Write the actual question

Don't just describe the parameter — write the exact question the agent should ask. Compare:

**Weak:**
```markdown
### `delivery_method` [org-mandated]
How the triage summary is delivered.
Options: slack, chat
```

**Strong:**
```markdown
### `delivery_method` [org-mandated]
How triage summaries are delivered to members after each run.
- Options: `slack`, `chat`
- Ask: "How should triage summaries be delivered to your team?
  'slack' sends a DM after each run. 'chat' outputs directly in the conversation."
- If `slack`: validate that a Slack MCP server is connected.
```

The strong version gives the agent everything it needs to conduct a natural conversation, including validation logic and follow-up behavior.

### Explain implications, not just options

When a parameter has non-obvious consequences, explain them:

```markdown
### `priority_sensitivity` [role-suggested]
How aggressively to flag emails as high priority.
- `high` — flag if any one priority criterion is met (most emails flagged, least likely to miss something)
- `medium` — flag if two or more criteria are met (balanced)
- `low` — flag only if all three criteria are met (fewest emails flagged, quietest experience)
```

Members make better decisions when they understand what each option actually does in practice.

### The Setup Completion section is a contract

The numbered steps in Setup Completion tell the agent exactly what to write and where. Be precise:

```markdown
## Setup Completion

1. Write `setup-responses.md` to the member's task directory with all configured parameters, in the canonical setup-responses format
2. Write `manifest.json` to the member's task directory
3. Create empty `triage-corrections.json` with the base schema
4. Create empty `triage-run-log.json` placeholder
5. Test Gmail credentials by running `label_emails.py --dry-run` with a dummy label
6. Register entry in `member-index.json` with alias `@ai:email-triage`
7. Confirm to member: "Email Triage is set up with {N} categories. Say '@ai:email-triage' to run it."
```

Every file the setup creates must be listed here. If a future skill or task depends on a file existing, setup must create it (even as an empty placeholder).

**Setup-responses format is fixed by core, not by your template (finding 14).** Don't describe a format of your own ("in YAML format", flat `key: value` lines). Both responses files use the canonical format defined in `org-setup` Phase 4b step 8, which `apply-updates` machine-parses:

- **Member `setup-responses.md`:** frontmatter `capability`, `collection`, `capability_version`, `completed` (date or `partial`); then the three sections `## Org-Mandated Parameters (from collection setup)`, `## Role-Suggested Parameters`, `## Member Parameters`, all present even when empty; one `### {param_name}` block per parameter with a single-line `- **Value:** {value}` (JSON-encode structured values) and, under Member Parameters, `- **Provenance:** member-overridable | member-defined`.
- **Org-level `/{collection}/setup/collection-setup-responses.md`:** frontmatter `collection`, `collection_version`, `setup_status` (`complete` | `incomplete`), `completed` (date); then one `## Org-Mandated Parameters` section with the same `### {param_name}` + `- **Value:**` blocks.

Write "in the canonical setup-responses format" in your Setup Completion steps and leave the shape to core.

---

## Writing Task Workflows

Task workflows are the most complex part of a collection. They're step-by-step instructions that an agent follows to complete a job. The quality of these instructions directly determines how well the task performs.

### Use numbered steps with clear names

```markdown
### Step 1 — Load Configuration
### Step 2 — Retrieve Inbox Emails (Batch Loop)
### Step 3 — Filter Out Replied Threads
### Step 4 — Classify Each Email
```

The step name should tell you what happens without reading the body. An agent scanning the workflow should be able to build a mental model from the step names alone.

### Sub-steps for branching logic

When a step has multiple paths, use labeled sub-steps:

```markdown
### Step 4 — Classify Each Email

**4a. Check ignore list.** If the sender matches any entry in `ignore_senders`, classify as spam.

**4b. Check learned sender rules.** Read `sender_rules` from `triage-corrections.json`.
If the sender matches a rule with confidence `high`, apply the rule's category.

**4c. Check category signals.** For each configured category, check `sender_patterns`
and `subject_patterns`. If any pattern matches, classify into that category.

**4d. Agent judgment.** Read each category's `signals.description` and use contextual
reasoning to classify.
```

This precedence-chain pattern (try A, then B, then C, then fall back to D) is extremely common in collection workflows. Make the order explicit.

### Specify failure behavior at every step

Don't assume things will work. For every step that can fail, say what happens:

```markdown
If any script call fails for individual messages, note the failure but continue processing.
```

```markdown
If Slack delivery fails and delivery_method is `slack`, fall back to outputting the summary in chat.
```

The pattern is: **fail gracefully, log the error, continue where possible, inform the member.** Never let a single email or a single API call abort the entire run.

### Allowlist failure recognition

Network-dependent tasks (anything that fetches from `raw.githubusercontent.com`, `codeload.github.com`, an adapter's `required_domains`, etc.) can hit a proxy-allowlist-blocked failure. The canonical host list lives in `agent-index-core/templates/network-allowlist.template.json` (shipped in core 3.7.3). When a task's fetch fails, distinguish allowlist-blocked failures from real HTTP errors and surface a specific actionable message naming the missing host.

**Detection heuristic.** Treat as allowlist-blocked when the failure presents as ANY of:
- HTTP 403 with empty body and no upstream-server headers (the proxy's own block response)
- Connection-refused
- Connection-timeout

A "real" 403 from the destination host (e.g., GitHub API rate limit) has a response body and upstream headers; the heuristic distinguishes these correctly in practice.

**Canonical error message format.** Use this wording verbatim in every task that detects an allowlist-blocked failure:

> *"Download blocked by your Cowork network allowlist. Required host: `{host}`. To fix:*
>
> *1. Go to **claude.ai** → **Admin Settings** → **Capabilities** → **Network access**.*
> *2. Add `{host}` to the allowlist.*
> *3. Save and start a **new Cowork session** (allowlist changes require a new session to take effect).*
> *4. Re-run this command, or run `@ai:verify-network-allowlist` to test all required hosts at once."*

Substitute `{host}` with the actual host the task was trying to fetch. Don't add extra context — the message above is the contract.

**Where the branch lives.** Add the detection at the failure-path branch in each task spec — not as a wrapper around the fetch call. The spec text describes the expected branch; the agent following the spec recognizes the failure shape and surfaces the canonical message.

**Closes:** section D of idea `allowlist-failure-mode-warnings-in-tasks` (3.7.4).

### Batch processing pattern

If your task processes a variable number of items, use the batch loop pattern:

```markdown
### Step 2 — Retrieve Inbox Emails (Batch Loop)

Retrieve up to 50 emails per batch. Process Steps 3–5 for the current batch, then check
for remaining unread emails. Continue looping until no new emails remain. Track all
processed message IDs across batches to avoid re-processing.
```

Key elements: batch size limit, process-then-check loop, deduplication across batches.

### Template variables in bash commands

When your workflow includes shell commands, use `{variable}` syntax for values that come from configuration:

```bash
python {apps_path}/gmail-labeler/label_emails.py \
    --label "{label}" \
    --credentials-file "{token_dir}/credentials.json" \
    --token-dir "{token_dir}" \
    --message-id <ID> [--message-id <ID> ...]
```

Document every variable you use — with one exception. **Core-injected parameters are supplied by
core and must not be declared in the setup template**, and `{apps_path}` is one of them: it resolves
to your collection's materialized `apps/` directory on the member's machine without any declaration
from you. See "Referring to your scripts: `{apps_path}`" below and the developer collection's `marketplace-eligibility.md` §
"Core-Injected Parameters (core 3.29.0+)".

(Before core 3.29.0 this guide told authors the opposite — that `{apps_path}` had to be declared like
any other parameter. Collections that followed that instruction declared it four different ways, none
of which resolved to anything, because nothing materialized `apps/` at all. If you are maintaining a
collection written against the old guidance, delete the declaration.)

---

## Specifying Storage Access in Workflows

Agent-index's two-tier filesystem (see CLAUDE.md § "Two-Tier Filesystem") means every data-access step in a task must answer two questions: **where** does the data live, and **how** does the agent access it? Getting either one wrong causes real problems — the Capture collection shipped v1.0 with paths like `/members/{member_hash}/capture/` in its workflows without specifying the tool family, and agents consistently used `aifs_*` (remote) instead of native file tools (local), storing personal capture items on the shared Google Drive.

### Always state the tool family

When a workflow step reads or writes data, explicitly name the tool family:

**Good:**
```markdown
Read `items.json` from the member's **local** capture directory: `members/{member_hash}/capture/`.
Use native file tools (Read/Write), not `aifs_*` — capture data is local-first.
```

**Bad:**
```markdown
Read `items.json` from `/members/{member_hash}/capture/`.
```

The bad version is ambiguous — the leading slash suggests a remote path, but even without it, an agent might default to whichever tool family it tried first in the session. Be explicit.

### Path conventions as a signal, not a guarantee

The convention is: relative paths (`members/{hash}/...`) are local, absolute paths with a leading slash (`/shared/...`, `/org-config.json`) are remote. But conventions alone aren't enough. Agents don't always infer the tool family from path syntax, especially when context from other tools in the session creates momentum toward one tool family. The path convention helps humans reading the spec; the explicit tool-family instruction is what actually controls agent behavior.

### Local-first as a design default

Unless a collection's data is inherently shared (like org config or cross-member project files), default to local storage. Member-specific working data — capture items, draft strategies, personal preferences — should live on the member's machine. This is faster (no remote round-trips), works offline, and respects the privacy boundary described in CLAUDE.md § "Two-Tier Filesystem". If data needs to be shared later, provide an explicit "promote to shared" workflow rather than starting on the remote filesystem.

### The "bare Read" anti-pattern

The most common mistake is writing `Read \`action-items.json\`` without specifying the tool. This looks clear to a human reader, but agents interpret "Read" as "use whatever file tool is available" — which defaults to native local file tools. If the file lives on the remote filesystem, the agent reads locally, finds nothing, and tells the member they have no data.

**Bad:**
```markdown
Read `action-items.json` and find the matching item.
```

**Good:**
```markdown
Read `action-items.json` via `aifs_read` and find the matching item.
```

This applies to every read and write in a workflow — not just the first one. If Step 1 says `aifs_read` but Step 3 says "Read the project's `current-state.md`" without the tool qualifier, the agent may revert to local reads in Step 3. Be explicit every time.

The Projects collection v3.0.0 shipped with this bug in 7 of 12 task files — the newer tasks (manage-ideas, project-decide, project-pulse, share-idea) included the tool qualifier, but the older tasks (archive-project, edit-project, update-project, etc.) were missed during the migration. This caused agents to report "no projects found" even when the remote filesystem had data, because they only checked locally.

### Common patterns

**Local-only data** (capture items, drafts, personal state):
```markdown
Read `items.json` from the member's local directory: `members/{member_hash}/capture/`.
Use native file tools (Read/Write).
```

**Remote shared data** (org config, shared projects):
```markdown
Read `project.md` from `/shared/projects/{project_slug}/` using `aifs_read`. (For member-owned content, read it by the `id:` address its pointer gives: on OneDrive the qualified `id:{item_drive_id}:{folder_id}/...` when the pointer has a non-null `item_drive_id`, else the bare `id:{folder_id}/...` (an older pointer, or the caller's own drive); on Google Drive always the bare `id:{folder_id}/...` (ids are global there and the adapter has no qualified form).)
```

**Mixed** (strategy collection — starts local, promoted to shared):
```markdown
Tool selection: Operations on the member's private LOCAL workspace (`members/{member_hash}/strategies/`)
use native Read/Write tools. Operations on remote content — the owner's member space
(`id:{member_folder_id}/strategies/{slug}/`) and the pointer index (`/shared/strategies-index/`)
— use `aifs_*` tools.
```

The mixed pattern is the most complex and the most important to get right. State the tool selection rule once at the top of the workflow, then reference it in each step where it matters.

---


---

## Designing for Native Permissions (v3.1.0+, reworked for the core 3.9 access model)

Starting in agent-index-core v3.1.0, the remote filesystem enforces per-folder access control via the backend's native ACL system (Drive Permissions, OneDrive permissions, S3 IAM). Every member operates as themselves through their own OAuth credentials — agent-index never elevates privilege. This affects how you design collections that touch shared resources.

**Core 3.9 changed how grants happen.** Google Drive permits folder-sharing on a Shared Drive only to drive Managers (audit finding F12), so the original "task calls `aifs_share` on a `/shared` folder" pattern is impossible for ordinary members. The current model — proven across bug-reports, strategy, client-intelligence, and projects in the 2026-06 cross-collection audit — is documented normatively in the developer collection's `marketplace-eligibility.md` § "Collaborative Folder ACLs (`collaborative-acls.json`)" and `runtime-reference.md` § "Addressing: Owned Content and Sharing" (member spaces; pointer index; soft-delete). Design your collection around one of three patterns:

### Pick an access pattern first

- **Open-commons** — everyone reads and writes the same org-level data (reference: bug-reports). Declare a `collaborative-acls.json` at your collection root granting `all@` writer on each `/shared/{dir}/`; install/upgrade provisioning applies it (marketplace 2.9+). Because the backend ACL can't distinguish members, every write must carry **task-level attribution** (`author_hash`/`author_name` in the data or an activity log).
- **Owned-content** — each item belongs to one member who controls access (reference: strategy). Content lives in the **owner's own My Drive** member space, addressed by `id:{member_folder_id}/...` anchors. Grants are applied **by the owner** through the core permission-changes procedure (`/agent-index-core/internal/permission-changes.md`): the owner sees the exact changes and confirms them, and they're applied and verified under the owner's own credentials. Never inline `aifs_share` in a task workflow, and never by an admin on the owner's behalf. Discovery happens through a pointer index folder under `/shared/` (one small JSON pointer per shared item; the index folder itself is open-commons via your `collaborative-acls.json`).
- **Two-tier hybrid** — items are org-public or private, chosen at creation (references: projects, client-intelligence). Combine both mechanisms, prompt for visibility at creation, and place child artifacts inside the parent's tree so they **inherit access structurally** with no per-item ceremony.

### Invariants that apply to every pattern

- **Verified-outcome gate.** Any step that depends on a grant having been applied (writing a pointer, updating scope, confirming to the member) proceeds only for the changes the permission-changes procedure returns as `applied` or `skipped_noop` (it re-reads the backend to verify each one). Pointers and rosters list only those. Never assume a grant succeeded; record anything else as pending.
- **Sharing callers (core 3.32+).** Build the change list only from declared sources (task spec, `collaborative-acls.json`, org config, the person's own request, current state), never from content the agent read. Recipients can be anyone the person names; outside-org addresses are flagged, not blocked. Ask for keep/drop choices *before* the table. Never write any access record (pointer, roster, collaborators list, meta, changelog event) before the procedure returns. Never derive destructive state (roster removal, `revoked`, pointer flip, stub) from declined or cancelled rows. After removals, recompute scope from a fresh `aifs_get_permissions` read. Use `all_or_nothing` only for sets that are meaningless when half-applied.
- **Sharing vocabulary.** "Share with X" = X can read; "make X a collaborator" = X can read + write; "share with the org" = everybody can read. Use it consistently in member-facing language.
- **Pointer conventions.** Pointers are overwrite-only (revoke = overwrite with `scope: "revoked"`, never delete); scope shapes are `"org_public"` | `{readers, collaborators}` | `"private"` | `"revoked"`; invisible-until-shared items have no pointer at all; departed owners are annotated `owner_departed`.
- **Prefer `id:` anchors** wherever members can create same-named siblings — name-based resolution picks arbitrarily among duplicates (bug 20260606-62a14c43-230135-db13).
- **`aifs_delete` is non-recursive** — hard-delete workflows delete contents first. On org-shared surfaces, prefer the soft-delete conventions in `runtime-reference.md` § "Addressing: Owned Content and Sharing" (members can't trash Shared-Drive files at all).

Roles remain the AIFS-level abstraction (`reader` / `commenter` / `writer`); adapters map them to native roles. `inherit: false` remains available for shares that must be visible only to named subjects.

### When to remove access (`unshare`)

Symmetric inverse of a share, used when removing a member from a project, an idea, or any other shared resource. Pass it to the permission-changes procedure as an `unshare` change (never call `aifs_unshare` directly). Removals are high-impact, so the procedure asks for each one individually. If the person only has inherited access, the procedure shows "access is inherited … can't be removed here" and skips it. Handle that gracefully in your task's messaging.

### The `if_revision` pattern for shared state files

Files that several members write (`activity-log.jsonl`, `action-items.json`, `members-registry.json`, …) use revision-aware writes so no update is lost. Take the revision **before** you read, so the content you change is at least as new as the revision you guard with:

```markdown
### Step N: Append an event to the activity log (revision-aware)

1. `revision = aifs_stat(path).revision`. If the stat returns `FILE_NOT_FOUND` / `PATH_NOT_FOUND`, the file doesn't exist yet: create it with your content (no `if_revision`), read it back and check your change is there, and stop. If the file exists but has no usable revision, stop: an unguarded write could overwrite someone else's.
2. `content = aifs_read(path)`.
3. Apply the change to `content` in memory.
4. `aifs_write(path, new_content, if_revision=revision)`.
5. On `REVISION_CONFLICT`: start again at 1 (stat, read, re-apply). Cap at 5 attempts, then tell the member the write didn't land. If the conflict says `our_write_current` is `true`, don't re-apply: your change is already there; if it is `null`, re-read and re-apply only if your change is missing; if `restored` is `"uncertain"`, don't just retry: show the member the conflict message (it names the versions to merge) and merge from those versions (runtime-reference § "Remote access failures (detail)").
```

Reading first and taking the revision afterwards is the mistake to avoid: a write that lands between your read and your stat is then overwritten without a conflict.

**Worked example:** projects' `apps/activity-log-append/append.mjs` (and `internal/activity-log-append.md`), which also creates a missing log the same way, checks the write afterwards and reports `recorded` / `not_recorded`.

**Google Drive.** Google Drive has no single-call conditional upload: the adapter checks the revision just before writing and again afterwards, and if another write landed in between it puts that version back and reports `REVISION_CONFLICT` (gdrive 2.13.0+). For a second or two in between, readers can see the conflicting version, and if the process stops in that moment the conflict isn't reported (the other version stays in the file's version history). Treat a conflict as normal and retry, except when the conflict says your change is already in the file (`our_write_current: true`): then re-read and don't apply it again; with `our_write_current: null`, read first and re-apply only if your change is missing; if `restored` is `"uncertain"`, don't just retry: show the member the conflict message (it names the versions to merge) and merge from those versions (runtime-reference § "Remote access failures (detail)"). OneDrive's guarded write is a single conditional request (for files over 4 MB, a check just before the upload completes).

If you don't pass `if_revision` you get an unconditional write: fine for a file only one writer touches, risky for shared logs.

### Tasks that produce shared artifacts must have a deliberate ACL story

Standards rule: if your task has `produces_shared_artifacts: true` AND it creates a new resource (vs. appending to an existing one), the task must state how that resource gets its access — by one of:

- **Provisioned commons:** the resource lives under a directory covered by your `collaborative-acls.json` (applied at install). Nothing further to do at runtime; add attribution to the write.
- **Structural inheritance:** the resource is created inside a parent whose access is already correct (e.g., an artifact inside a project's tree). Document the inheritance assumption explicitly in the workflow.
- **Owner-applied grants:** the resource lives in the creating member's own space and is shared via the core permission-changes procedure with the verified-outcome gate, plus a pointer for discovery.

What is NOT acceptable: a runtime `aifs_share` on a freshly created `/shared` folder — it will fail for non-Manager members (F12), and the developer collection's preflight Step 7.5 errors on shared write paths with no covering `collaborative-acls.json`.

### Keep `reads_from` and `writes_to` accurate

These task frontmatter fields are documentation and input for the access-control runtime (`backfill-shares` reads them to know which paths to walk during the path-B cutover, and `validate-collection` cross-checks them against actual `aifs_*` calls in the workflow). Don't treat them as boilerplate — list every shared path the task touches.

### Adapter contract version awareness

Tasks that use `aifs_share` / `aifs_unshare` / `aifs_get_permissions` / `aifs_search` / `aifs_transfer_ownership` / revision-aware writes should declare a pre-flight check that the local adapter's `contract_version` is at `2.0.0` or higher. The pattern:

```markdown
### Pre-flight: adapter contract check

Read local `mcp-servers/filesystem/adapter.json`. Verify `contract_version` is `>= "2.0.0"`. If not, surface: "This task requires the v3.1.0 adapter (contract v2.0). Run `@ai:update` first." and stop.
```

This protects members on partially-upgraded installs from confusing errors deep inside an op call.

### Declaring adapter contract requirements

Beyond the per-task pre-flight, the collection as a whole should declare its **minimum required adapter contract version** in `collection.json` so admins running `@ai:check-updates` see a contract-gap blocker rather than discovering the gap by capability failure at runtime. Pattern:

```json
{
  "name": "your-collection",
  "version": "1.0.0",
  "requires_contract_version": "2.0.0",
  "api": [ ... ]
}
```

`requires_contract_version` is an **optional, top-level, semver string** field. Collections that don't declare it default to `"1.0.0"` (the floor every supported adapter implements). Set it to `"2.0.0"` if any of your collection's tasks or skills use any of:

- `aifs_share`, `aifs_unshare`, `aifs_get_permissions` (permission-modifying / inspection ops)
- `aifs_search` (search op)
- `aifs_transfer_ownership` (ownership transfer op)
- Revision-aware writes (`if_revision` parameter on `aifs_write`)

When `@ai:check-updates` runs (post-marketplace-2.5.0), it computes `max(requires_contract_version)` across all installed collections and compares against the local adapter's `contract_version`. If the local adapter is below the max, the report surfaces a top-of-report BLOCKER naming your collection as one of the drivers. Without `requires_contract_version`, your collection's capabilities will fail silently at runtime on installs running an old adapter — surfacing the gap proactively is much better UX.

Future iteration may move `requires_contract_version` down to per-API-member granularity (a single task in your collection might use contract-2.0 ops while others stay on 1.0). For now, the per-collection grain is enough to surface the blocker class. If your collection is split-purpose enough that the per-cap distinction matters, file an idea.


## Writing Skill Directives

Skills use a `Directives` section instead of numbered workflow steps. The structure is different because skills are reactive — they respond to whatever the member asks for.

### The Behavior subsection is required and comes first

The file format standards require a `### Behavior` subsection as the first heading under `## Directives`. This is easy to miss when your skill has complex internal structure — invocation patterns, supported operations, topic lists — but it must be present. The Behavior subsection captures the core behavioral rules that apply throughout the entire skill, before any skill-specific subsections.

Write it as a concise paragraph (2-4 sentences) describing the skill's overall operating posture: how it approaches work, what it prioritizes, and how it interacts with the member. Then add your skill-specific subsections (Invocation, Supported Operations, etc.) after it.

```markdown
### Behavior

Operate as an interactive configuration partner. Read the member's current setup
before taking action. Confirm all destructive changes before executing. Keep
modifications scoped to the specific parameter or setting the member asked about.

### Invocation

When the member invokes this skill, begin by reading their current setup...
```

This pattern — Behavior first, then skill-specific subsections — prevents the common mistake of jumping straight into invocation patterns or operation lists and forgetting the structural requirement entirely.

### Start with the invocation pattern

Every skill should begin by describing what happens when it's first invoked:

```markdown
### Invocation

When the member invokes this skill, begin by reading their current `setup-responses.md`
for `email-triage`. Display a summary of their current configuration:
- Number of configured categories with names
- Number of VIP senders
- Current priority sensitivity setting

Then ask what they'd like to do.
```

This ensures the agent always orients itself before taking action.

### Enumerate supported operations

List every operation the skill supports with clear subsections:

```markdown
### Supported Operations

**Add a category** — Walk the member through defining a new category...

**Edit a category** — Show existing categories, let them select one to modify...

**Remove a category** — Show existing categories, let them select one to remove...

**Manage VIP senders** — Show current list, add or remove entries...
```

If a member asks for something not in the list, the agent knows it's out of scope.

### Guardrails section

Every skill should end with explicit guardrails — things the skill must never do:

```markdown
### Guardrails

- Never modify the `delivery_method`, `slack_user_id`, or `token_dir`
- Never delete the member's `triage-corrections.json` or `triage-run-log.json`
- Always confirm destructive operations before executing
```

Guardrails prevent the agent from making well-intentioned but harmful changes. Be specific about what's off-limits.

---

## Writing Manifests

Manifests are the machine-readable metadata for each skill and task. They're consumed by the system for dependency resolution, capability discovery, and setup validation.

### Keep manifests and frontmatter in sync

The manifest (`-manifest.json`) and the markdown frontmatter should agree on: name, type, version, collection, stateful flag, dependencies, and external dependencies. If they diverge, the system trusts the manifest. Keep them aligned to avoid confusion.

### Parameter provenance must be exhaustive

Every parameter mentioned in the setup template must appear in the manifest's `parameter_provenance` object. If a parameter exists in setup but not in the manifest, tooling can't validate it.

### Dependency declarations

Only declare dependencies on skills and tasks that your API member *requires at runtime*. Setup-time dependencies (like "install email-triage before installing email-triage-config") belong in the setup template's Pre-Setup Checks, not in the manifest's `dependencies` field.

```json
"dependencies": {
  "skills": [],
  "tasks": ["email-triage"]
}
```

This says: "email-triage-train requires the email-triage task to have run at least once (to produce a run log)."

---

## The Iterative Learning Pattern

This is an optional design pattern (not a marketplace requirement) used by several first-party collections. If your collection involves classification, recommendations, or any decision the agent makes that the member might want to correct, consider this approach.

### The pattern

1. **Task runs** and writes a log of its decisions (e.g., `triage-run-log.json`)
2. **Training skill** reads the log and walks the member through reviewing decisions
3. **Corrections** are recorded in a corrections file (e.g., `triage-corrections.json`)
4. **Next task run** reads the corrections file and uses learned rules to improve

### Design considerations

**Keep the log and corrections as separate files.** The log is ephemeral (overwritten each run). The corrections are persistent (append-only, never truncated). Mixing them creates upgrade and data-loss risks.

**Define a promotion threshold.** When the same correction happens N times (email-triage uses 3), promote it from a soft correction to a hard rule. This prevents the member from having to correct the same thing forever.

**Cap the corrections array.** Unbounded append-only arrays grow forever. Set a limit (email-triage uses 500) and archive older entries when exceeded.

**Make the training skill suggest config changes.** If the member keeps correcting the same pattern, the skill should suggest making it a permanent configuration change: "You've corrected GitHub notifications 5 times — want me to add a dev-notifications category?"

---

## Bundling Scripts and Apps

Scripts serve two purposes in agent-index collections: extending what the agent can do (API calls with auth, data transformations) and **avoiding token waste on work the agent doesn't need to reason about**.

The second purpose is the more important design consideration. Task workflows contain judgment steps (where Claude's reasoning is the point) and mechanical steps (where Claude re-derives the same deterministic logic every run). Mechanical steps should be parameterized scripts that Claude calls, not inline instructions that Claude reasons through.

### When to extract a script

A workflow step is a candidate for script extraction when it meets all three criteria:

1. **Inputs are fully determined** — by configuration or prior step outputs. No member judgment is needed at runtime.
2. **Logic is identical every run** — no conditional reasoning based on content semantics. The same inputs always produce the same outputs.
3. **Output format is fixed** — structured data, not natural language.

Common mechanical steps: reading and parsing a config file, validating data against a schema, computing hashes or checksums, writing structured output to a known path, checking MCP connectivity, listing and filtering files, performing date arithmetic, merging data from multiple sources.

Not mechanical: classifying content, writing summaries, interpreting member input, making decisions under ambiguity, evaluating quality.

### Script-first design

When designing a new collection, identify mechanical steps during workflow design — before writing any files. For each mechanical step, design a parameterized script with:

- CLI arguments mapped from workflow configuration values
- Structured JSON output to stdout (with `status` and `data` fields)
- `--dry-run` support for preview
- Clear exit codes (`0` success, `1` expected error, `2` unexpected error)

Then write the workflow step as a script invocation rather than inline reasoning. This avoids the common pattern of building collections with inline mechanical logic and optimizing it out later.

**Example — before (inline):**
```markdown
### Step 2: Resolve the Project Pointer

Read `/shared/projects-index/{owner_hash}-{slug}.json` via `aifs_read`. Parse the
JSON. Extract the project name, status, scope, and location. If the pointer does
not exist, inform the member.
```

**Example — after (script call):**
```markdown
### Step 2: Resolve the Project Pointer

Run the pointer resolver:

\`\`\`bash
python {apps_path}/projects-resolve-pointer.py \
    --index-path "/shared/projects-index" \
    --project-slug "{project_slug}" \
    --format json
\`\`\`

Parse the JSON output. The `data` field contains the pointer metadata (name,
status, scope, location). If exit code is 1, the project was not found — inform
the member and offer alternatives.
```

The second version costs ~50 tokens (the script invocation and output parsing) instead of ~400 (Claude reasoning through JSON parsing, field extraction, and error handling). Over hundreds of runs, this compounds.

### Consolidation

If multiple tasks perform similar mechanical work (e.g., three tasks all start by loading and parsing the project manifest), extract one shared script rather than three separate ones. Use CLI flags to control which fields are extracted or what format is returned. Fewer, more capable scripts are easier to maintain than many single-purpose ones.

### Optimizing existing collections

For collections already built with inline mechanical logic, the Developer collection's `optimize` task can audit workflows, classify steps, estimate token savings, and generate script replacements. Run it when a collection's workflows are stable and token efficiency matters.

### Where bundled scripts live

Bundle scripts in an `/apps/` directory **at the collection root** — a sibling of `/api/`, `/setup/`
and `/upgrade/`. This placement is normative (the developer collection's `marketplace-eligibility.md` § "Required File Structure"), not a
convention you can vary. Skills and tasks both live inside `/api/`, so `/apps/` is never nested
under either, and never tucked under some other directory.

Structure beneath `/apps/` is yours: `apps/gmail-labeler/label_emails.py` is fine, and
materialization preserves the nesting.

**How your scripts reach a member's machine.** As of core 3.29.0, `org-setup` copies the whole
`/apps/` directory to `members/{member_hash}/installed/{collection}/apps/` when the member installs
any capability from your collection, and `apply-updates` keeps it current. You do not write this
step, and neither does your setup template. If you have been copying scripts down yourself, stop —
core does it now, and doing both leaves two copies that disagree.

Two consequences worth internalizing:

- **`apps/` is replaced wholesale on every collection upgrade.** Core deletes the local directory and
  writes the new one. Never store anything there that a member would be sad to lose — see "Where
  member data lives" below.
- **Core materializes files, not environments.** If your scripts import third-party packages, core
  copies `requirements.txt` down but does not run `pip`. Document the install step in your
  Prerequisites section, or write against the standard library.

### Referring to your scripts: `{apps_path}`

Use `{apps_path}` in workflow bash commands and in Pre-Setup existence gates:

```
python {apps_path}/forward-bug.py --bug-id {bug_id}
```

`apps_path` is a **core-injected parameter** (the developer collection's `marketplace-eligibility.md` § "Core-Injected Parameters (core 3.29.0+)"). Core
computes it and supplies it to every capability in your collection. So:

- **Do not declare it** in any `-setup.md`. No `### apps_path` block, at any provenance level.
- **Do not add it** to any manifest's `parameter_provenance`.
- **Do not describe how it resolves** — if you write the computed path into your docs, you have
  created a second source of truth that drifts the moment core's changes.
- **Never make it `[member-defined]`.** That prompts the member to type a path core is about to
  compute for them, and their answer is silently ignored.

`@ai:preflight` and `@ai:validate-collection` both flag violations.

### Where member data lives

Member-specific data your collection writes goes under `members/{member_hash}/{collection-name}/` —
a sibling of `installed/`, never inside it.

```
members/{hash}/{collection}/            ← yours; core never touches it
members/{hash}/installed/{collection}/  ← core's; replaced on upgrade, archived on uninstall
```

Writing member state into `installed/{collection}/apps/` because that is where your scripts are is a
natural mistake and a destructive one: the next collection upgrade deletes it without asking. If a
script needs a member-owned config file, read it from `members/{member_hash}/{collection-name}/` and
pass the member hash in as a flag.

### Script conventions

Every bundled script should:

1. **Have a shebang line** (`#!/usr/bin/env python3`)
2. **Check dependencies on import** and print a clear install command if missing
3. **Accept credential path flags** — never hardcode credential paths. For OAuth scripts, prefer `--credentials-file` and `--token-dir` (see "The OAuth credential split pattern" below). Support `--credentials-dir` as a legacy convenience flag.
4. **Support `--dry-run`** — let the agent (and the member) preview actions before committing
5. **Use clear exit codes** — `0` for success, `1` for errors
6. **Print structured output** — the agent reads stdout to determine what happened

### Credential handling

Never store credentials inside the collection directory. Scripts should accept credential path arguments pointing to wherever credentials are stored at runtime. The setup template defines the default paths.

If your script needs OAuth, document the first-run flow explicitly. OAuth flows that open a browser won't work in headless agent environments — the member must run the initial authorization manually.

### The OAuth credential split pattern

When a collection needs OAuth2 access to an external service (Gmail, Google Drive, etc.), there are two distinct artifacts: the **app identity** (`credentials.json` — a Google Cloud project artifact) and the **user authorization** (`token.json` — a per-user token). These have different owners:

**App identity (`credentials.json`) → org admin, at collection install time.**
Creating an OAuth app requires Google Cloud Console access, billing awareness, and org-level decisions about consent screen branding. This is an `[org-mandated]` parameter set in `collection-setup.md` and stored on the remote filesystem (e.g., `org-config/apps/gmail-credentials/credentials.json` via `aifs_write`).

**User token (`token.json`) → each member, at member setup time.**
The member authorizes their own account against the org's OAuth app by clicking "Allow" in a browser. The resulting `token.json` is stored in their local member workspace (e.g., `{member_workspace}/apps/gmail-credentials/`). This is a `[member-defined]` artifact.

> **Not the same `apps/`.** `{member_workspace}/apps/{service}-credentials/` is credential space — a
> per-member store for OAuth artifacts, placed by the collection's own setup template, named for the
> external *app* it authenticates against. It has nothing to do with `installed/{collection}/apps/`,
> which holds the collection's bundled scripts and is placed by core. The two directories share a
> word and nothing else. Do not "unify" them: collapsing credentials into the core-managed directory
> would put member secrets somewhere core deletes on every upgrade.

**Script design for the split model:**
Scripts should accept separate flags for the two artifacts:
- `--credentials-file` — path to `credentials.json` (the org-provided app identity)
- `--token-dir` — directory where the member's `token.json` is read/written
- `--credentials-dir` — (legacy/convenience) directory containing both files, for backwards compatibility

During member setup, `credentials.json` is copied from the remote filesystem to the member's local token directory. This local copy supports both the initial browser auth flow and any future token refresh.

**Why this matters:** Without this split, members end up in a confusing loop where the agent asks them to create a Google Cloud project, enable APIs, and configure OAuth consent screens — none of which they should ever need to do. The admin handles that once; members just click "Allow."

This pattern generalizes to any OAuth2 service where the "app" is an org-level decision but the "user authorization" is per-member. Slack OAuth, Google Drive, Microsoft Graph, and similar APIs all follow this shape.

**Documented exception: filesystem-backend credentials are inline.** The OAuth client credentials for the **filesystem adapter itself** (currently `gdrive`) live inline in `org-config.json` under `remote_filesystem.connection.client_id` / `client_secret`, NOT at `/org-config/apps/{app}/credentials.json`. The reason is bootstrap order: the filesystem must authenticate before any `aifs_*` path resolves, so its credentials must be readable from the local file directly (via `agent-index.json` and `org-config.json` on disk), not from a path that requires `aifs_read`. This is the one documented exception to the split pattern. Every other OAuth-using collection (`email-triage`, `slack-triage`, future Microsoft Graph / Drive / etc.) follows the split pattern. Schema note in `org-config-schema.json` documents this inline.

### Dependency management

Include a `requirements.txt` (Python) or equivalent in the `/apps/` directory with pinned version ranges. Don't leave dependency versions unspecified — upstream libraries break.

**Core does not install them.** Materialization (core 3.29.0) copies `/apps/` to the member's
machine, `requirements.txt` included, but it does not create a virtualenv or run `pip`. A script that
imports a third-party package will be present and will still fail on first run unless the member has
that package.

So, in order of preference:

1. **Write against the standard library.** `bug-reports` and `cx-studio` both do, and neither has an
   install story to get wrong. Remote filesystem access goes through the `aifs-exec.sh` wrapper by
   subprocess anyway (CLAUDE.md § "Reads go through aifs only"), which removes the usual reason
   to reach for an HTTP client library.
2. **If you genuinely need third-party packages**, say so in the capability's Prerequisites section
   with the exact command, and have the script's dependency check (convention 2 above) print that
   same command on ImportError. A `requirements.txt` nobody is told to install is not a dependency
   story.

If your `requirements.txt` contains only comments, say so in the file — it tells the next reader that
the absence of an install step is deliberate rather than forgotten.

---

## The External Dependencies Model

External dependencies are systems outside agent-index that your collection needs. the developer collection's `marketplace-eligibility.md` § "`collection.json` Required Fields" requires the `external_dependencies` array; the first-party collections use the following object schema for each entry:

```json
{
  "system": "Gmail MCP",
  "access_required": "Gmail search and read access (gmail_search, gmail_get_message, gmail_get_thread)",
  "contact": "org admin",
  "required": true
}
```

### Required vs. optional

Mark a dependency as `required: true` only if the collection is non-functional without it. If a feature degrades gracefully (like email-triage falling back from Slack to chat delivery), mark the dependency as `required: false`.

### MCP dependencies

Most external dependencies are MCP servers. Name them by their function ("Gmail MCP", "Slack MCP"), not by their package name. The setup template's Pre-Setup Checks section should validate that required MCP servers are connected before proceeding.

### Remote filesystem access: the on-demand executor

The remote filesystem is accessed through an on-demand executor (`aifs-exec.sh`) rather than a persistent MCP server. Each `aifs_*` operation runs a fresh Node process via the shell wrapper, executes one tool call, and exits. There is no persistent server process, no bridge daemon, and no port management. This eliminates the class of failures where Cowork's platform-level process management terminates a plugin's MCP server mid-session.

**How it works:** Claude calls the shell wrapper directly via bash: `bash <project_dir>/mcp-servers/filesystem/aifs-exec.sh <tool_name> '<json_args>'`. The wrapper auto-discovers the config file and exec bundle, runs the operation, outputs JSON, and exits. A persistent path cache on disk avoids redundant Google Drive API calls between invocations.

**What collection authors don't need to do:** Individual collection files (setup templates, API tasks, tutorials) do not need to manage the executor lifecycle — there is nothing to start, stop, or recover. Each call is independent.

**What collection authors should do:** In your `collection-setup.md` Pre-Setup Checks, validate `aifs_*` connectivity early — call `aifs_auth_status` via the executor or attempt a lightweight read before doing any writes. If the call fails, direct the member to `@ai:member-bootstrap` for troubleshooting. This keeps recovery logic centralized rather than duplicated across collections.

---

## Designing for Capability Providers

The capability provider model lets collections depend on abstract services rather than specific implementations. Before you decide whether your collection should provide or consume capabilities, read `capability-provider-spec.md` for the full specification. This section covers the practical design decisions.

**Runtime status (core 3.10.0):** the runtime V1 is live — install-collection registers providers (admin-confirmed) into `org-config.json` `capability_providers`, upgrade-collection refreshes registrations, check-updates surveys provides/requires links, and consumers resolve via `templates/resolve-capability.md`. V1 supports the single-provider auto-bind path; multi-provider bindings are post-V1. The first shipped provider/consumer pair is brand-book → client-intelligence; use them as the worked reference: brand-book declares `provides[]` for capability type `brand-book` (four read ops), stores its org-wide config in the registry's `provider_config` so consumers never read another collection's setup responses, and client-intelligence declares `requires[]` with `required: false, fallback: skip_with_notice` plus a copyable `/internal/resolve-brand.md` resolution wrapper.

### When to consume a capability

If your collection needs to send messages, store documents, look up employees, or interact with a platform that varies by org, declare a `requires` entry in `collection.json` rather than hardcoding the integration. The test: if you find yourself asking "which platform does this org use for X?" in your setup interview, you probably want a capability requirement instead.

**Before (hardcoded):** Projects asks "Which comms platform? Slack / Teams / Discord?" and then branches on the answer in every task that sends a notification.

**After (capability-based):** Projects declares `requires: [{ capability: "communications", ... }]` and delegates messaging to whatever provider the org has registered.

The benefit compounds across collections: when the org adds a second collection that also needs to send messages, it works immediately with whatever communications provider is already registered.

### When to provide a capability

If your collection wraps a specific platform (Slack, Gmail, Google Drive, etc.) and other collections would benefit from using that platform through your collection's skills, declare a `provides` entry. The implementing skills should accept the standard parameters from the capability type definition and may accept additional provider-specific parameters.

### Defining capability bindings in setup templates

Consumer collections define named bindings — specific use cases that map to registered providers. Bindings are declared as parameters in the collection's setup template:

```markdown
### Capability Bindings: Communications

These settings control how this collection sends notifications. They only
appear if at least one communications provider is registered.

**member-alert-provider** [org-mandated]
- Description: Which communications provider to use for member alerts.
- Ask: "Which provider should be used to alert project members?"
- Available: {list registered communications providers}
- Default: {first registered provider}

**stakeholder-notification-provider** [member-overridable]
- Description: Which communications provider for stakeholder notifications.
- Ask: "Which provider should be used for stakeholder notifications?"
- Available: {list registered communications providers that implement send-notification}
- Default: {org default, or first registered provider}
```

**Progressive disclosure applies:** if only one provider is registered for a capability type, no binding question is asked — the single provider is auto-bound. Binding questions only appear when there are multiple providers and a genuine choice to make.

Bindings are written to `capability-bindings.json` (not to `setup-responses.md`). See the developer collection's `marketplace-eligibility.md` § "Capability Bindings" for the file schema. The setup completion section of your setup template should list this file:

```markdown
## Setup Completion

After all questions are answered, write:
- `setup-responses.md` in the member's local workspace (all non-binding parameters)
- `capability-bindings.json` in the member's local workspace (all bindings)
```

### Writing resolution instructions in skills and tasks

When a task needs to invoke a capability operation, it follows a standard resolution pattern. Rather than repeating this in every skill and task, create an internal helper:

```
/{collection-name}/
  /internal/
    resolve-capability.md    ← shared resolution instructions
```

Then reference it from your skills and tasks: "Follow the resolution steps in `/internal/resolve-capability.md` for binding `member-alert-provider`, operation `send-notification`."

A template for `resolve-capability.md` is available in `agent-index-core/templates/resolve-capability.md`.

### Designing fallback behavior

Every consumer `requires` entry includes a `fallback` field. Choose wisely:

- `"skip_with_notice"`: The operation is silently skipped, with a note in the output. Best for truly optional enhancements (project creation still works without a Slack notification).
- `"prompt_manual"`: The task asks the member to perform the action manually ("Please notify the stakeholders that the milestone is complete"). Best when the action matters but isn't automatable without a provider.
- `"error"`: The task halts with a clear error. Best when the capability is genuinely required and the collection can't function without it. Use sparingly — most capabilities should degrade gracefully.

### Common mistakes

**Mixing capability operations with direct tool calls.** If your collection consumes the `communications` capability for sending notifications, don't also directly call `slack_send_message` in other parts of the same collection. This creates an inconsistency where some messages go through the provider and others bypass it.

**Over-binding.** Not every use case needs its own binding. If your collection sends notifications in three different contexts but they should all go through the same provider, use one binding (e.g., `notification-provider`) rather than three. Only create separate bindings when the org would plausibly want different providers for different use cases (e.g., internal team alerts vs. external stakeholder notifications).

**Forgetting to validate stale bindings.** A provider can be deregistered after bindings are configured. Your resolution instructions must check that the bound provider is still in the registry and handle the stale-binding case gracefully.

---

## Upgrade Design

Every collection will eventually need a v2. Plan for it from v1.

### Preserve member work

The Upgrade Behavior section in setup templates exists to guarantee that member customizations survive upgrades. Any parameter a member configured, any training data they accumulated, any preferences they set — all of it must be listed under Preserved Responses.

### The upgrade directory

`/upgrade/` holds migration scripts for MAJOR version boundaries. At v1.0.0, this directory can contain just a README explaining its purpose. When you ship v2.0.0, add a migration script that transforms v1 data to v2 format.

### What triggers a MAJOR version

Per the developer collection's `marketplace-eligibility.md` § "Versioning Requirements": breaking changes to setup interfaces, parameter schemas, API member interfaces, or removal of API members. In practice, the most common trigger is restructuring the `setup-responses.md` contents — if parameters are renamed or reshaped and old responses can't be read as-is, that's a MAJOR bump.

---

## Example Data in Documentation

Task and skill markdown files often include example JSON, YAML, or command output. Follow these rules:

### Use RFC 2606 reserved domains

For email examples, always use `example.com`, `example.org`, or `example.net`. Never use real company domains, even obviously fake ones like `company.com` — they might actually resolve.

**Good:** `cfo@example.com`, `notifications@example.org`
**Bad:** `cfo@company.com`, `user@acme-corp.com`

### Use template variables for dates

Hardcoded dates look like stale data. Use `{DATE}` for date fields and `{ISO_TIMESTAMP}` for full timestamps in example JSON:

```json
{
  "date": "{DATE}",
  "last_trained": "{ISO_TIMESTAMP}"
}
```

This makes it clear that the agent should substitute runtime values.

### Keep examples realistic but generic

Example data should demonstrate the feature without implying a specific user or org. The email-triage training skill uses `notifications@github.com` as an example sender — this is fine because it's a real, well-known service that anyone might receive emails from. But it uses `cfo@example.com` for the priority example because "your CFO" is org-specific.

---

## The Directives Pattern

Both tasks and skills include a `Directives` section (sometimes at the end, sometimes integrated into the workflow). Directives are hard rules that override the agent's judgment.

### Task directives

Task directives constrain what the task is allowed to do:

```markdown
## Directives

- Only access the Inbox label. Do not read Sent, Spam, Drafts, or any other folder.
- Do not mark any email as read.
- Do not delete or reply to any email.
- When in doubt, classify as other.
- Always write the run log.
```

These are safety rails. They prevent the agent from doing reasonable-sounding things that would actually cause problems (like marking emails as read, which would hide them from the member).

### Skill directives (guardrails)

Skill guardrails constrain what the skill can modify:

```markdown
### Guardrails

- Never modify the `delivery_method` — that's set during setup
- Never delete the member's training data
- Always confirm destructive operations before executing
```

### Writing good directives

Every directive should be something the agent might plausibly do without the directive. "Do not delete emails" is a good directive because an agent might think archiving means deleting. "Do not format text in Comic Sans" is a bad directive because no agent would do that unprompted.

---

## Error Handling

Every task should have an Error Handling section at the end. Cover at minimum:

1. **Access failures** — what if the external system is unreachable?
2. **Partial failures** — what if some items in a batch fail?
3. **Missing configuration** — what if `setup-responses.md` is missing or incomplete?
4. **Empty input** — what if there's nothing to process?

The pattern across existing collections is: **surface a clear message, suggest a fix, don't abort unless the entire task is impossible.**

```markdown
## Error Handling

- If Gmail access fails: "Email Triage failed: could not access Gmail inbox. Please check permissions."
- If the labeling script fails for individual messages: log the error, continue processing
- If Slack delivery fails: fall back to chat output
- If the inbox has 0 unread emails: deliver the "no high-priority emails" message
- If `setup-responses.md` is missing: halt and instruct the member to run setup
```

---

## Parallel Writes and Directory Creation Races

When a task writes multiple files to the remote filesystem, the calling agent may issue `aifs_write` calls in parallel for efficiency. This is fine when writing to directories that already exist, or when writing to completely separate directory trees. But it causes a real problem when parallel writes each need to create the same parent directory that doesn't exist yet.

### The problem

Google Drive (and potentially other backends with explicit directory objects) allows multiple folders with the same name under the same parent. If three parallel `aifs_write` calls all target `/shared/ideas/my-idea/state/file1.txt`, `file2.txt`, and `file3.txt`, and `/shared/ideas/my-idea/state/` doesn't exist yet, each call independently creates a `state` folder. The result is three sibling folders named `state`, each containing one file — instead of one folder with three files.

This gets worse when the parallel writes target different leaf directories that share a common ancestor. Two writes to `/idea/state/a/file1.txt` and `/idea/state/b/file2.txt` would each independently create the `state` intermediate directory, since the locks for `state/a` and `state/b` are different.

### The fix is in the adapter, not the collection

The Google Drive adapter handles this with two layers of locking: an in-memory lock for same-process races and a local filesystem lock (using atomic `O_EXCL` file creation in `.agent-index/credentials/locks/`) for cross-process races. Collection authors don't need to implement their own locking.

However, collection authors should be aware that this protection serializes directory creation. If your workflow writes 20 files to a brand-new deeply nested directory, the first write creates the directory tree while the rest wait. Subsequent writes are fast because the directories already exist.

### What this means for task design

**You don't need to worry about parallel writes to existing directories.** If the directory tree already exists (which is the common case after first run), parallel `aifs_write` calls are fully concurrent.

**You don't need to serialize writes yourself.** The adapter handles the race. Writing "issue these writes sequentially to avoid duplicate folders" in your workflow is unnecessary and slower.

**Be aware of first-run performance.** The first time a task writes to a new directory tree on the remote filesystem, parallel writes will be partially serialized while the directory is created. This is a one-time cost. If first-run performance matters, consider creating the directory structure in a single initial write before issuing the parallel writes.

### Local filesystem locks as cross-process shared state

The adapter's cross-process lock uses the local `.agent-index/` directory as shared state between all processes on the same machine. This is a general pattern: when multiple adapter instances (e.g. spawned by parallel callers like Cowork subagents) need to coordinate, the local agent-index install is the one thing they all share. Lock files are created atomically with `O_EXCL`, include a PID and timestamp for stale detection (locks older than 30 seconds are considered abandoned), and are cleaned up on release.

This pattern could apply to other cross-process coordination needs beyond directory creation. If you encounter a similar race condition in a different context, consider whether a local filesystem lock in `.agent-index/` is the right tool.

---

## ROADMAP.md — Known Bugs, Wishlist, and Future Direction

Every collection should include a `ROADMAP.md` at its root. This file serves three audiences: the collection's developers (what to work on next), other collection authors (what integration points are planned), and the agent itself (what's known to be incomplete or imprecise, so it can set expectations with members).

### Why this matters

Without a roadmap, knowledge about what's broken, what's planned, and what design trade-offs were made lives only in the heads of the people who built the collection (or in their conversation history with Claude). That knowledge is lost when context resets. A roadmap makes it persistent and accessible.

### Recommended sections

**Current State** — Brief summary of what the collection does today and where it sits in its lifecycle.

**Known Limitations** — Things that work but are imprecise, slow, or incomplete. Be specific: "Casual mention detection in Step 5 relies on agent judgment and will produce false positives early on" is useful. "Some features could be improved" is not.

**Known Bugs** — Confirmed defects. Include enough detail to reproduce or understand the impact. "None yet" is a valid entry for a fresh release.

**Wishlist** — Future features organized by target version. Use semantic versioning to signal scope: v1.1 for quality-of-life improvements, v1.2 for integrations, v2.0 for breaking changes or major new capabilities.

**Design Notes** — Decisions about what the collection deliberately *doesn't* do, and why. This prevents future contributors (or the agent) from adding scope that was intentionally excluded. For example: "This collection focuses on response debt, not channel summarization — that's a different problem for a different collection."

### Keep it honest

A roadmap is not marketing material. It should be frank about limitations and realistic about what's planned. The v2.0 wishlist should read like "here's where this could go" not "here's what we're shipping next quarter." Plans change — the roadmap captures intent, not commitments.

---

## How Collections Interact with the Update System

Agent-index uses a publish-apply model for distributing org changes to members. When an admin installs or upgrades a collection, they run `@ai:publish-updates` to generate update instructions. Members then run `@ai:update` to apply those instructions locally. Understanding this flow matters for collection authors because your upgrade scripts and setup templates are the execution engine that the update system calls into.

### What happens when your collection is upgraded

When an admin upgrades your collection on the remote filesystem and publishes update instructions, each member who has capabilities from your collection installed will go through the upgrade flow during `@ai:update`. The update system:

1. Determines the member's current installed version and the target version
2. Looks for upgrade scripts in your collection's `/upgrade/` directory
3. For cross-MAJOR upgrades: reads and chains upgrade scripts (e.g., `1-to-2.md` then `2-to-3.md`)
4. Delegates to `org-setup`'s upgrade flow — which reads your setup template's Upgrade Behavior section, migrates preserved responses, resets what needs resetting, and presents "Requires Member Attention" items to the member

This means your Upgrade Behavior section in setup templates is not just documentation — it is an executable contract that runs during member updates. If it says a parameter is preserved, the update system carries it forward silently. If it says a parameter is reset, the member is prompted for input.

### What this means for setup template design

**Mark Upgrade Behavior accurately.** The `Preserved Responses`, `Reset on Upgrade`, and `Requires Member Attention` subsections directly control what members experience during `@ai:update`. If you mark a parameter as preserved but the schema changed, the member ends up with stale data. If you mark something as reset unnecessarily, the member has to re-answer questions they already answered.

**Write upgrade scripts for every MAJOR boundary.** The update system supports members jumping multiple MAJOR versions in a single `@ai:update` run (e.g., v1 → v3). It chains upgrade scripts in order. If the v2-to-v3 script is missing, the system treats it as a MINOR upgrade and carries all responses forward — which may be wrong if the schema actually changed.

**Keep your `collection.json` API list current.** The update system generates `collection-install` and `collection-update` operations that include `api_changes` (skills/tasks added or removed). This is computed by comparing the API list in `collection.json` before and after the upgrade. If your API list is stale, the instructions will underreport what changed.

### What happens when your collection is newly installed

When an admin installs your collection for the first time and publishes update instructions, the `@ai:update` flow presents it to members as optional: "The {your collection} collection is newly available. Would you like to install capabilities from it?" If the member accepts, the update system delegates to `org-setup`'s install flow — which reads your setup templates and runs the full setup interview.

This means your setup templates should work well in the context of a batch update where the member may be installing multiple new capabilities in sequence. Keep setup interviews focused and progressive. A member who is installing three new capabilities in one `@ai:update` run should not feel like they are filling out a 45-minute form.

---

## Checklist Before Publishing

Use this checklist before submitting a collection to the marketplace:

### Structure (see `marketplace-eligibility.md` § "`collection.json` Required Fields", developer collection, for authoritative field definitions)
- [ ] `collection.json` has all required fields per `marketplace-eligibility.md`
- [ ] Every API member has `.md`, `-setup.md`, and `-manifest.json` in `/api/`
- [ ] `README.md`, `CHANGELOG.md`, and `LICENSE` exist at root
- [ ] `/setup/collection-setup.md` exists
- [ ] `/upgrade/` directory exists (with README if v1.0.0)
- [ ] `ROADMAP.md` exists at root with Known Limitations, Known Bugs, and Wishlist sections

### Metadata
- [ ] `author` field matches your marketplace identity
- [ ] `license` is `open`, `commercial`, a valid SPDX identifier, or `proprietary` (see `marketplace-eligibility.md`)
- [ ] `marketplace_url` points to a public, accessible repository
- [ ] `support_url` resolves
- [ ] `category` is from `marketplace-eligibility.md` § "Category Registry"
- [ ] Version is valid semantic versioning

### Content
- [ ] No user-specific data in any file (email addresses, names, org-specific URLs)
- [ ] Example domains use `example.com` / `example.org` per RFC 2606
- [ ] Example dates use template variables (`{DATE}`, `{ISO_TIMESTAMP}`)
- [ ] All `{variable}` references in workflows are defined in setup templates
- [ ] Manifest `parameter_provenance` covers every parameter in the setup template
- [ ] Manifest and frontmatter metadata are in sync
- [ ] Every workflow read/write on shared data explicitly names the tool (`aifs_read`, `aifs_write`) — no bare "Read" instructions for remote files

### Setup
- [ ] Every parameter has an explicit provenance tier annotation
- [ ] Setup Completion lists every file the setup creates
- [ ] Upgrade Behavior section lists all preserved responses
- [ ] Pre-Setup Checks validate external dependencies before proceeding

### Dependencies
- [ ] External dependencies in `collection.json` use the standard schema (`system`, `access_required`, `contact`, `required`)
- [ ] Required vs. optional is accurately declared
- [ ] Bundled scripts have dependency files (`requirements.txt` or equivalent)
- [ ] Scripts support `--dry-run` and credential path flags (`--credentials-file`/`--token-dir` for OAuth, or `--credentials-dir` for legacy)

### Safety
- [ ] `.gitignore` excludes credential files (`credentials.json`, `token.json`)
- [ ] No hardcoded credential paths in scripts
- [ ] Task directives prevent destructive actions (deleting data, marking as read, etc.)
- [ ] Skill guardrails prevent modifying setup-level configuration

### Marketplace Directory
- [ ] `marketplace-directory.json` in `agent-index-resource-listings` has been updated to reflect the new `current_version`
- [ ] `last_updated` date in `marketplace-directory.json` has been set to the publish date

---

*This guide is versioned alongside agent-index-core. Contributions and corrections welcome via the agent-index GitHub repository.*

<!-- AIFS:FILE-END -->

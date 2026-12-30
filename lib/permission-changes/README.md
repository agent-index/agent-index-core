# lib/permission-changes -- committed plan/verify/record tooling (Level 3)

The mechanical half of the core permission-changes procedure
(`internal/permission-changes.md`; normative model: `runtime-reference.md` § "Permission changes: list,
confirm, apply, verify"). Added in agent-index-core 3.32.0. It replaced `lib/permission-spec/`
(the permission-change-helper spec builder), which core 4.0.0 removed along with the helper.

**Pure data.** The script never calls the storage backend. The agent makes every `aifs_*` call and
handles the confirmation turn. The script does the parts that must be identical every run:
diffing against current access, dropping no-ops, flagging outside-org recipients and high-impact
changes, rendering the exact table, judging results against the re-read state, and building the
approval-record line.

## Invocation

```
node "<project_dir>/agent-index-core/lib/permission-changes/permission-changes.js" <plan|verify|record> --input <file.json>
```

(or JSON on stdin). Add `--dry-run` to validate only. Output is JSON on stdout.

Exit codes: `0` ok; `2` invalid input or usage. On exit 2, stdout carries only
`{ok:false, errors[]}`, never a partial result.

## Commands

| Command | Input | Output |
|---|---|---|
| `plan` | `{calling_task, purpose, confirmer: admin\|owner\|collection_admin, mode?: independent\|all_or_nothing, changes[], current: {resource → listing (+ owner?, location?)}, current_parent?: {resource → listing of its parent folder}, org: {backend, all_members_group, member_identities[]}}` | `{rows[], nothing_to_change, standard_rows[], high_impact_rows[], opt_in_rows[], consequence_lines[], table_markdown, confirmation_prompt}`. A share that would be skipped as already in effect while a proposed `unshare` in the same table may remove that access (same recipient, or the all-members group for access through it; same item or a folder above it, or any `id:` item) is proposed instead, with `relies_on_removed: [row numbers]`; rows are renumbered so it comes after them (finding 161). Apply rows in row-number order. |
| `verify` | `{plan: <plan output>, confirmation: {standard: all\|none, declined_rows[], high_impact_confirmed[]}, apply_results: {row → {ok:true, result} \| {ok:false, error:{code,message}}}, post: {resource → listing (+ owner?) \| {error}}, post_parent?: {resource → listing of its parent folder}}` | `{run_result: complete\|partial\|none, rows[] (with final state), needs_recheck, revert_offer, summary_lines[]}` |
| `record` | `{run: {calling_task, purpose, confirmer_role, backend, rows, run_result, confirmation_text?, per_row_confirmations?, ts?, run_id?}}` | `{line}`: one JSONL line for `members/{hash}/state/permission-changes.jsonl` |

A change is `{op: share|unshare|transfer_ownership, resource: id:{itemId}|/abs/path, resource_label?, is_folder?, recipient, role (share only: reader|commenter|writer), inherit? (share only), opt_in? / opt_in_if_outside_org? (share only; § "Opt-in rows"), reason? (defaults to the run's `purpose`), source}`.

`org.member_identities` is every registry member's `email` and `sharing_identity`, **plus** any identities the caller declares as org members for this run (e.g. `invite-member`'s new member, whose registry entry is written later). Append those to the same array.

`source` must be one of `task_spec`, `collaborative_acls`, `org_config`, `member_request` or
`current_state`. **There is no value for content the agent read**, so such a change can't be
proposed. `location` (`my_drive` | `shared_drive`) on a `current` entry tells `plan` whether a
gdrive ownership transfer is possible.

## Listings and visibility (core 4.3.0)

A listing is what `aifs_get_permissions` returned for the resource: `{listing_version: 2, visible, permissions[], parent, …}` from gdrive 2.13.0 / onedrive 2.9.0, `{permissions[]}` from an older adapter, or a bare array. `partial_permissions` is never read as the list.

- **Visibility.** `visible: false` is **hidden**; an older adapter's empty list is **unknown** (an editor always sees at least one entry, so it most likely means "can't see", never "no grants"). For such a resource `plan` proposes every share and unshare row as asked (never a no-op), with `before: "unknown"`, `current_unknown: true`, "can't see" in the table's Now column and the consequence line "I can't see who has access to {item} now, so this may already be in effect." `verify` reports a row whose post listing is hidden or unknown as `verify_mismatch` with `not_visible: true` ("Not confirmed: I can't see {item}'s sharing, so I couldn't check the change."); `needs_recheck` counts only mismatches **without** `not_visible`, and `record` keeps the flag. A `visible: true` listing with no entries is read as it is.
- **Transient listing errors.** A post entry `{error: {code: "BACKEND_ERROR", reason}}` (a rate limit or quota after the procedure's one retry) is `verify_mismatch` "I couldn't check {item}'s sharing just now ({reason}); run again to re-check", which a later run re-checks.
- **`inherited`** (exported `inheritance(entry, parentListing)`): `true`, or absent/null with an `inherited_from` → inherited; `false`, or the key absent (older adapter) → direct; `null` → compared with the parent folder's listing: a `site_group` entry (SharePoint site membership) is always unknown; with no visible parent listing, unknown; else inherited when the parent has an entry for the same subject at an equal or higher role, direct otherwise. `explicitGrant(perms, subject, parentListing)` is the first direct entry. Part B's member-space move uses the same two functions.
- **Unshare.** No direct entry and the recipient's best access is unknown → no-op "I can't tell whether this access is set on the item or inherited, so it can't be removed here". Fallback when the parent can't be addressed at all (an `id:` resource whose listing has no `parent`, or a drive root): an `inherited: null` entry that isn't a `site_group` is proposed (`parent_fallback: true`), as in 4.2.0; a backend refusal comes back as `failed`. Verify: `applied` only when no entry for the recipient is direct; an unknown one left over is `verify_mismatch` ("I can't confirm it's removed").
- **Share verify.** `applied` when the recipient has an entry that isn't inherited (direct or unknown) at the requested role or higher; an older adapter's `inherited_from` still reads as inherited (finding 93's earlier-row rule unchanged).

## Opt-in rows (core 4.3.0, Q10)

A `share` change may carry `opt_in: true`, or `opt_in_if_outside_org: true` (booleans; on any other `op` a validation error). With the second, `plan` sets `opt_in: true` on the row exactly when it finds the recipient outside the org (from `org.member_identities`), so a caller that can't read the registry (the private-space move, `lib/member-space-move/`) still gets "default off" for people outside the org.

- An opt-in row is high impact: it is in `high_impact_rows` and also in `opt_in_rows`, and "confirm" alone never applies it. It is applied only when its number is in `high_impact_confirmed` (the confirmer said yes to that line).
- `table_markdown` shows opt-in rows in their own section, **Only if you keep the line** (not set up unless you say yes to it), after "Needs individual confirmation"; their Why cell adds "not re-created unless you keep this line". The consequence line reads "{who} (outside your org) will keep {read / comment / edit} access to {item} only if you say yes to #{n}." ("(outside your org)" only when it is).
- `verify` gives a declined opt-in row the state `declined`. `run_result` is unchanged: a declined row isn't satisfied, so a run with one is `partial` (or `none`). A caller that needs "every row the member confirmed was applied" reads the row states, not `run_result`. `record` keeps `opt_in: true` on the row.

## Final states

`applied`, `skipped_noop`, `declined`, `failed`, `verify_mismatch`, `not_attempted`, `unsupported`,
`awaiting_recipient`. Only `applied` and `skipped_noop` satisfy a dependent step.

A `task_spec` share row whose recipient already holds a **higher** role (not owner) stays
`skipped_noop` but gets `excess_access: true` and a "more than this needs" note in the
"Not changing" table (finding 65). The script never proposes removing it.

`resource` may be a drive-qualified anchor `id:{driveId}:{itemId}` (OneDrive cross-drive items,
finding 63). Failure codes `EXTERNAL_SHARE_BLOCKED` / `EXTERNAL_SHARE_UNSUPPORTED` / `POLICY_DENIED` read as "your Microsoft
365 / Google Workspace sharing settings don't allow sharing with people outside the org" plus the
backend's message when that message names a policy; when it doesn't (Graph's generic `sharingFailed`),
"Microsoft/Google refused to share outside the org — usually the tenant's external-sharing setting
(…)" plus the backend's code and text (finding 84); on onedrive an outside-org `INVALID_SUBJECT` says the person must be added to the
tenant first (findings 72, 75).

## Tests

`node --test lib/permission-changes/permission-changes.test.js` runs Phase U of `retire-permission-helper-test-plan.md` and the core 4.3.0 listing cases P-U1 to P-U21 and opt-in cases O-U1 to O-U5, and finding 161's U19 to U26, V14 and V15.

<!-- AIFS:FILE-END -->

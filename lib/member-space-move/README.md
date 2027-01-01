# lib/member-space-move -- the private-space move (Level 3)

`move.js` moves a member's private agent-index space from the org's Shared Drive (OneDrive: the
org's SharePoint document library) to the member's own My Drive (OneDrive: their own OneDrive).
It was added in agent-index-core 4.3.0 (technical design part B section 2; solution design section 2.2).
apply-updates drives it (Step 4.5, Migrations 1 and 2). The agent shows the offer, the sharing
table and the results; the script does the copying, the id map, the re-pointing and the checks, which
must be exact every time.

Every file call goes through the member's own aifs executor (`mcp-servers/filesystem/aifs-exec.bundle.js`,
else `mcp-servers/dist/aifs-exec.bundle.js`, else `mcp-servers/filesystem/exec.mjs`), so the script has
exactly the member's access. It never calls `aifs_share`: re-grants go through
`internal/permission-changes.md`, and the script only builds the change list. It passes only the
arguments the executor contract defines. The old space is never changed and nothing is deleted.

Node 18+, CommonJS, standard library only, no `package.json`. It loads
`../permission-changes/permission-changes.js` (for `inheritance()`) only in the modes that classify
sharing, so a member install fetches both files (to `.agent-index/tmp/lib/member-space-move/` and
`.agent-index/tmp/lib/permission-changes/`) and checks that each ends with `// AIFS:FILE-END`.

## Invocation

```
node "<script>" "<args.json>"
```

One positional argument: a JSON args file in a `mktemp -d` directory (so Git Bash never rewrites a
path). Prints exactly one JSON object on stdout. Exit `0` for every handled outcome (`ok`, `partial`,
`stopped`); exit `1` only on `script_error` (an uncaught exception, which still prints one JSON
object). Read the JSON, never the exit code alone. As with projects' `append.mjs`, the output uses
`result`/`reason` rather than `status`/`data`, and there is no `--dry-run`: `inventory` and `status`
are the read-only modes.

## Args file

| Field | Required | Meaning |
|---|---|---|
| `project_dir` | yes | install root (holds `agent-index.json`, `mcp-servers/filesystem/adapter.json`) |
| `member_hash` | yes | |
| `mode` | yes | `inventory`, `copy`, `prepare`, `regrant-plan`, `catch-up`, `switch`, `status` |
| `phase` | `catch-up` | `pre_switch`, `post_switch` or `other_install` |
| `org` | yes | `{org_uuid, org_id, org_name, drive_id, all_members_group}` from the org-config the agent already read; the script never reads org-config or the registry. Optional `drive_root_id` (OneDrive: the library root's item id) lets `regrant-plan` group access inherited from the library root as the library's own when the space isn't directly under it |
| `old_folder_id` | `inventory` | the recorded space on the org drive; later modes read it from the progress record |
| `member_identity` | yes | `{email, sharing_identity}`: left out of grant rows and sharing checks |
| `full` | `inventory` | `false` (default): the light inventory for the offer; `true`: the full one after yes (sharing reads) |
| `regrant_result_file` | `catch-up` `pre_switch` (and `switch`) after a procedure run | a JSON array of the permission-changes procedure's Step 9 return values (`{run_result, rows}`), one per procedure run, in order. Rows are keyed `(run, n)`; runs are numbered after the highest recorded run. A file with the same content is applied once (by content hash), so it may be passed on every pre-switch catch-up and every switch call. Rows that `switch` appends re-run the gate (rows, then the sharing check) before the switch goes on; the record keeps `regrant.gate_pending` until the gate passes, so it re-runs on every later `switch` call (also after a `partial` or a crash) until it does |
| `declined_rows` | `regrant-plan`, optional | numbers of folder rows the member declined; the covered children's grants come back as their own rows (a second table) |
| `unknown_named` | `regrant-plan`, optional | `[{item_path, recipient, role}]`: people the member named for items whose sharing couldn't be seen (`source: member_request`) |
| `accept_unreadable` | `regrant-plan`, optional | `true` when the member chose to carry on without the sharing listings that keep failing: those items are planned as unknown sharing (`summary.regrant.unknown[]`), never as "nobody has access", instead of stopping with `remote_error` |
| `accept_unscanned` | `switch`, `catch-up` (post-switch phases), optional | `true` when the member chose to go on without the `/shared/` folders or pointer files that still can't be listed or read: each such path goes into `pointer_changes` as `{path, ids: {}, drive_action: "none", state: "not_checked"}` (the move report lists it for the admin), and it neither stops the switch nor keeps the catch-up `pending` |
| `continue` | no | `true` when re-invoking after a `partial` in the same run; `switch` then continues from its step without a new cut-off, and a `catch-up` (or the switch's last catch-up) continues from its cursor instead of listing and stating the old space again, and a `regrant-plan` resumes its plan pass (reading only listings not yet read in that pass). Re-invoke with the same args. Without it any saved cursor is dropped and `regrant-plan` starts a new pass |
| `budget_s` | no | default 150 |
| `exec_override` | tests only | path of the fake executor; honoured only when `AIFS_SMOVE_TEST=1` |

Paths in the args file may use Git Bash's `/c/...` form; it is converted on Windows.

## Modes and states

Progress record states, in order: `copying`, `copied`, `prepared`, `regranted`, `verified`,
`switching`, `switched`. After the switch, `post_switch_catch_up` is `pending`, then `done`.

| Mode | Needs | Does | Ends with |
|---|---|---|---|
| `inventory` | adapter gdrive 2.13.0 / onedrive 2.9.0 | Checks the space is on the org drive and that its `org.json` doesn't name another org; lists and stats it; scans text files for old ids; reads the index folders under `/shared/` for pointers that name the old space (skipping files prefixed with another member's hash; a listing or pointer read that fails other than "not found" goes into `errors` and `summary.pointer_scan_failed`, never skipped silently); with `full: true` reads every item's sharing into the local `permissions.json`. A light inventory under 24 hours old is reused while the space's root listing is unchanged. Writes nothing remotely. | `ok`, `summary` (counts, `by_top_folder`, links, unrecognised pointers, the estimate), `next: copy` after the full pass |
| `copy` | a complete full inventory | Chooses the target (`id:root/Agent-Index-Private-{org_uuid}`, else `Agent-Index-Private ({org_id})`, in the member's own drive only; an existing folder qualifies only if it holds nothing but `.keep`, `org.json` and `.space-move/`), creates the progress record (a resumed copy claims the existing one first), then folders (a `.keep` each) and files (source stat first, then `aifs_copy`, else read and write). An item that can't be copied stops it with `copy_failed`, whose last line says what to do about an item that can never be read | `copied`, `next: prepare` |
| `prepare` | `copied` | Rewrites old ids inside the new copies (JSON, JSONL, Markdown front matter and fenced JSON, other text) and builds the pointer change list. Nothing in `/shared/` is written. | `prepared`, `next: regrant-plan` |
| `regrant-plan` | `prepared` or later | Classifies every sharing entry (direct, inherited, unknown) and returns `summary.regrant`: `changes[]` for the permission-changes procedure, `unknown[]`, `not_carried[]` and `not_carried_text`, `nothing_to_regrant`, `second_table`. A subject with no `@` (an OneDrive login or display name) is never a row: it is listed under `not_carried` as `unknown_source`. Full control (Drive `owner`; OneDrive `backend_role` owner or SharePoint full control) is planned as `writer`. Every plan pass reads the sharing of the space, the folder above it and every item fresh (once per pass, resumable; never from the inventory's or an earlier pass's listings), so a grant added or removed in the old space since is planned from what is there now. A sharing listing that couldn't be read is read again; one still failing stops it with `remote_error`, `detail: sharing_unreadable` (`errors`: paths and codes) and nothing is planned, so a failed read is never planned as "nobody has access" (with `accept_unreadable: true` those items are planned as unknown instead). A re-read that finds the item not found by its path reads it by id (a rename or move inside the old space keeps the id); only when the id is not found either is it marked gone (`{gone: true}`): no error, nothing planned. A gone item is read again on every `regrant-plan`. Records the latest plan's rows (resource, recipient hash, role; no names) as `regrant.planned` and their number as `planned_changes`; a re-plan on a `verified` record sets it back to `regranted` (it needs a new verify) | state unchanged (`verified` becomes `regranted`), `next: catch-up` |
| `catch-up` `pre_switch` | `prepared` or later, before `switching` | Applies `regrant_result_file`; stops `not_ready` (`next: regrant-plan`, `detail: regrant_results_missing`, `summary: {planned_changes, without_result}`, both `null` when regrant-plan hasn't run) until regrant-plan has run and every row of its latest plan has a recorded result (applied, failed or declined), matched on resource, recipient hash and role; carries changes from the old space (by revision, never by time; an item whose stat failed stops the run with `remote_error` and is never read as deleted; an item not carried over stops it with `copy_failed`, after any `regrant_needed`), then verifies counts, sizes and sharing, and gates on every confirmed row being `applied`, `skipped_noop` or `declined` (the gate runs after the size check's re-creates, and ignores a row whose resource is no longer any item's current new id (a copy re-created by verify, or the earlier copy of an item renamed or moved in the old space): its grant is planned again on the current copy; the gate's line names each item by its path). The gate also skips a row whose grant an applied or `skipped_noop` row already gives at the same or a higher role on the same item or a folder above it, and drops, with a line, a row recorded before the last full `regrant-plan` (one without `declined_rows`, kept as `regrant.full_planned`) whose grant that plan no longer has on the item or a folder above it, unless that plan couldn't read the item's sharing or the latest plan still lists the row (dropped rows are kept without names in `regrant.dropped_rows`). A new item, and an item renamed or moved inside the old space (its new copy or folder is a new one), gets its sharing read: a grant not on its new copy stops the run with `regrant_needed`. A new copy someone else saved since the move wrote it (or one of another size with no recorded revision of the move's write) is no longer size-checked or re-copied; when its links are rewritten (on their version) the move never takes that write as its own, so a later catch-up puts the old space's version beside it. A file whose size is wrong is re-copied once across runs; while it still fails, `verify_failed` stays, and once its re-copy is used up the member is told to go to their admin rather than to try again. A copy deleted since is created again, unguarded, only when its parent folder in the new space is still the recorded one (else it is a `missing` problem); its new id is recorded, the old new id goes to `id_remap` (copies naming it are rewritten to the new one, including copies a catch-up wrote), and it is decided from the latest recorded row of each grant on the old new id: a declined one moves to the new id and stays declined (a declined row a later row superseded stays where it is), any other is a confirmed grant lost with the copy, planned again on the new id; when one was lost, the run stops with `regrant_incomplete` (line "{item} was deleted from your new space, so I copied it again; the sharing you confirmed on it has to be set up again before I switch you.") and the next one returns `not_ready` / `regrant_results_missing` until it is re-planned and applied. `copy_failed` ends with a line saying what to do about an item that can never be read | `verified`, `next: switch` |
| `switch` | `verified` (or `switching`) | Checks the old space's `org.json` before claiming the record (so `other_org` leaves it as it was, never `switching`; once shared writes started the catch-up checks it instead), cut-off from the backend's time on the progress write (the earlier one moves to the history and is cleared first), re-runs the gate when `regrant_result_file` adds rows, and on every later call until it passes (`regrant.gate_pending`; `regrant_incomplete` or `sharing_extra` set the state back to `regranted` while no shared write has happened), last catch-up (an item not carried over stops it with `copy_failed` while no shared write has happened; a new item whose sharing read fails is a re-plan, `regrant_needed`), pointer re-scan (a failed index listing or pointer read, `/shared/` itself included, stops it with `remote_error`, `detail: pointer_scan_failed` and `summary.pointer_scan_failed` (the paths) before any shared write; with `accept_unscanned: true` those paths are `not_checked` instead; once shared writes started it finishes and the post-switch catch-up stays `pending`), pointer rewrites (validated against the new space first, also any id a pointer names at the rewrite that the record didn't list for it), handshake (the new space is checked first, and `shared_writes_started` set), local `member-index.json`, move report (new space checked first) | `switched` |
| `catch-up` `post_switch` / `other_install` | `switched` (any adapter version) | Carries what changed in the old space with the keep-both rule (conflict copies, never overwriting an edit; a new copy whose stat fails other than "not found" is left and counted as not carried; a conflict copy is made once per old-space revision, and none when the new copy already holds the same bytes), re-points pointers, updates the move report (after checking the new space) and marks the catch-up done when everything was carried and every index listing and pointer read answered (`pointer_scan_incomplete` in the record keeps it `pending` otherwise; `summary.pointer_scan_failed` lists the paths; with `accept_unscanned: true` they are `not_checked` and don't keep it pending; a `not_checked` path that answers in a later scan is dropped). A renamed or moved item's sharing is read too; a grant not on its new copy is told to the member | `ok` |
| `status` | nothing | Finds the progress record (local `target.json`, the space name, the handshake's space). When the handshake's `move` names another space than the record found (a concurrent start left an abandoned record), `status` and the post-switch catch-ups use the handshake's record when its cut-off is the handshake's. A record found only through the handshake (another computer without `target.json`, the space renamed) passes the post-switch target check on the same condition | `{state, post_switch_catch_up, cut_off, new_folder_id, switch_step, found_via, shared_writes_started}` in `summary` (plus `abandoned_new_folder_id` when the handshake's record replaced the one found, or `handshake_folder_id` when it couldn't), or `state: null` |

`copy`, `prepare`, `regrant-plan` and the pre-switch catch-up return `stopped`, `switch_in_progress`
on a `switching` or `switched` record; the post-switch phases return it on a `switching` record.
`catch-up` and `switch` load `permission-changes.js` before anything else, so `rules_unavailable`
stops them before any write. `copy` (when it resumes an existing record), `prepare`, `catch-up` and
`switch` save the progress record as soon as they have checked its state (and, for `catch-up`, the
old space's `org.json`; for `switch`, the handshake and, before any shared write, the old space's
`org.json`), so a second run on the same record stops with `concurrent_run` before it writes anything.

`record_mismatch` has two member lines. Before the handshake is written (switch steps up to and
including `handshake`): "Something in your move's record doesn't match your new space, so I've
stopped the move before switching you over. You're still using your old space and nothing has been
deleted; some of your org's links may already open the new space. Tell your admin." After it (switch
step `report`, `post_switch` and `other_install`): "Something in your move's record doesn't match
your new space, so I've stopped before changing anything more in your org's shared lists. Your move
is done and you're using your new space. Tell your admin."

## Result

```json
{"result": "ok|partial|stopped|script_error", "mode": "copy", "state": "copied", "next": "prepare",
 "reason": null, "counts": {"folders": 0, "files": 0, "bytes": 0, "copied": 0, "rewritten": 0, "pointers": 0,
 "pointers_done": 0, "pointers_not_rewritten": 0, "unrecognised": 0, "carried": 0, "conflict_copies": 0, "grants": 0},
 "summary": {}, "member_lines": [], "errors": [{"path": "", "code": "", "message": ""}],
 "estimate_minutes": [10, 20], "script_version": "1.0.0"}
```

`reason` values: `budget` (with `partial`), `already_moved`, `regrant_needed` (with
`summary.regrant_needed`: path, ids, `recipient_hash` and role, never an address; the agent re-plans
from `regrant-plan`), `adapter_too_old`, `record_mismatch`, `not_on_org_drive`, `other_org`,
`target_in_use`, `concurrent_run`, `not_signed_in`, `rules_unavailable`, `copy_failed`,
`verify_failed`, `sharing_extra`, `regrant_incomplete`, `handshake_not_written`,
`local_write_failed`, `report_not_updated` (a warning on `ok`), `switch_in_progress`,
`script_error`, and four this script adds: `remote_error` (an item or record that couldn't be read or
written; see `errors`; also `NOT_AUTHENTICATED` that isn't a sign-in problem, `needs_auth: false` or
reason `network_error`, `tls_or_proxy_error`, `credential_write_failed` or `credential_lock_busy`,
with that reason in `detail`), `inventory_missing` (`copy` without a full inventory), `not_ready` (a mode run
before its state; `next` names the mode to run) and `no_record` (a mode that needs the progress record
found none). `member_lines` are ready-to-show lines with names, for the member only.

Core 4.3.0 round-1 fixes (03h): `counts.folders_done` (folders made in the new space so far);
a `partial` inventory's counts are what it has listed so far. A `catch-up` holds the member lines of
its `partial` calls in the local `state/space-move/pending-lines.json` and returns them all with the
call that finishes (`ok` or `stopped`); a call without `continue: true` drops a leftover file, so show
the finishing call's `member_lines`. The final `switch` result has `summary.shared_items[]`
(`{path, web_url}` for each re-shared item; no names) for the member to send on, and
`summary.people` (how many people the confirmed rows cover). A copy the backend reports done is
looked at again (2, 3 and 5 s) before it counts as not landed.

## Files

Remote: the new space and its `.space-move/progress.json` (readable by anyone given read access to the whole new space; it holds the confirmed sharing rows with names only until `post_switch_catch_up` is `done`, then `regrant.trimmed` counts instead; each
`copies[]` entry may hold `pending_write`, a hash of the bytes of the move's last link rewrite whose
result wasn't confirmed, so a copy holding exactly those bytes is taken as the move's own write, not
an edit; it is cleared once a rewrite or an over-write settles it), the
handshake `/shared/members/artifacts/{hash}/member-folder.json` (gains `move: {cut_off, switched}`;
other keys kept) and the move report `space-move-report.json` beside it (ids, revisions, times,
`/shared/` paths and enums only, never names; `carried[]` is rebuilt from the record on every write, so an entry the record doesn't hold is dropped: `other_saves_replaced` and `pointers_not_rewritten` hold
`/shared/` paths only, also from an earlier report, and a same-moment save on a private copy stays in
the record and `member_lines`; `pointers_not_rewritten[].reason` is one of `refused`, `conflict`,
`no_revision`, `unrecognised`, `record_mismatch` and `not_checked`; `pending_why[]`, while
`post_switch_catch_up` is `pending`: `no_catch_up_yet`, `not_carried`, `pointer_scan_failed`). Pointer files in the shared indexes are written only at
the switch and by later catch-ups, ids and `item_drive_id` only.

Local, under `members/{hash}/state/space-move/`: `inventory.json`, `permissions.json` (never written
remotely), `target.json`, `status.json` (merged, never replaced), `validated.json` (the pointer validation's
resolved (old id, new id) pairs, for a `continue: true` re-invocation). A sharing listing that
failed is kept in `permissions.json` as `{error}` and read again in the next `regrant-plan` pass; it
is never planned from. `permissions.json` is kept per computer and may be out of date, so
`regrant-plan` never plans from what it finds there: each plan pass (`regrant.perm_pass` in the
record, a timestamp plus a random suffix, set when the pass starts and cleared once its plan is
recorded) reads every listing again, at most once each whatever the read gives (a listing, `{gone}`
or `{error}`), and stamps it `read_at: {pass}`; a listing counts as read in the pass only when its
`read_at` equals the pass id (never compared by order: clocks differ between computers). A pass
stopped by the time budget resumes only on a `continue: true` re-invocation in the same run and reads
only the listings not stamped with that pass; any other call (the run after try later, carry on,
unknown_named, declined_rows) starts a new pass (round 14). The full inventory stamps its listings
with its own pass (`inventory.json` `perm_pass`), so a resumed inventory reads each listing at most
once; the catch-up's new-item check ignores `read_at` and keeps its own refresh rules. The switch writes
`members/{hash}/member-index.json` `member_folder_id` (whole file, read back and parsed).

## Budgets and resume

Each invocation stops starting new work when less than 20 s of its `budget_s` remain (10 s at
`budget_s: 40`, a quarter of any smaller budget), checkpoints and returns `partial` with
`next` = the same mode; re-invoke with the same args (and `continue: true`) until `ok` or `stopped`.
Each executor call is limited to 60 s or the time left. Checkpoints go to the progress record (or the
local `inventory.json` before the record exists) every 25 units of work, on a `partial`, at each
state change, and (best effort) on a `stopped`, except after `concurrent_run`, `record_mismatch` and
`already_moved`. An interruption repeats at most 25 units, all idempotent. A listing that falls back
to one folder at a time (the recursive listing timed out) keeps its queue and entries in what it
checkpoints, so it resumes. The progress record is written compactly (no indent), since it is
rewritten at every checkpoint. A catch-up keeps a cursor in the record, `catch_up_run` (saved as one
JSON string): the listing (or the fallback listing in progress), each entry's stat (only stats that
answered are kept; the rest are stated again), the counts so far, `done`, and the pre-switch verify's
progress (copies checked, problems found, items whose sharing checked out). The pointer re-scan
(switch and post-switch) keeps its own, `rescan_run`: the index-folder listings in progress (each
listing one unit, as in the inventory's index stage), then the candidate paths and how many are
read (one read per unit). A re-invocation with `continue: true` in the same phase reuses a cursor;
it is deleted when its work finishes, may be left in the record by a stop, and is dropped by the
next run without `continue`. The cursor names nobody: a new item found shared before the switch is
kept as its path, ids, recipient hash and role, and the need to re-plan is also recorded durably as
the item's old id in `regrant.replan_items` (cleared by `regrant-plan`), so a run that drops the
cursor still stops with `regrant_needed`. The pointer validation's resolved (old id, new id) pairs
are kept in local `validated.json` for a `continue: true` re-invocation, never in the record. In mode `copy` only, a
copy found already in place on a resumed run is adopted when its size matches, with no source revision, so the next
pre-switch catch-up carries it again; a native Google file is adopted with the source's stat when the
source's last change is no later than the copy's, else with none. A copy found with another size is
overwritten in place (guarded by its revision) with the source's current bytes, recording the source
revision stat'd before that read; it is never copied beside (Google Drive would make a second
same-named file, OneDrive refuses the name). Catch-ups never adopt or overwrite a same-named file
in the new space that the move didn't record (a collaborator's after the re-grant, or the member's):
the old space's version goes beside it as a conflict copy (a native Google file as "(updated in old
space ...)"), a `.keep` is written over, and only a file that already holds exactly the old space's
bytes (an earlier run's copy, raw or rewritten) is adopted. A catch-up's link rewrite of a copy
that fails is recorded in `in_item_rewrites` as not done and counted as not carried (pre-switch and
switch: `copy_failed`; post-switch: `pending`); every later catch-up retries it. A copy gone from the
new space (not found) while its rewrite isn't done is never retried for ever: before the switch it is
not counted (prepare doesn't stop on it either) and verify's size check creates it again with its
links rewritten; after the switch the rewrite is marked done and `gone` and noted
(`rewrite_dropped`). A link rewrite is never written unguarded: a copy with no revision is left not
done. Before the switch, an over-write onto a copy whose rewrite landed unconfirmed (`pending_write`
matches its bytes) takes that copy's revision as the guard instead of making a conflict copy. A guarded write onto
a copy (a link rewrite or a catch-up's over-write) that conflicts with someone else's same-moment save
that couldn't be put back is recorded in `other_saves_replaced` with the member line, as for pointers
and the handshake. Every mode starts by loading the progress record,
so a move started on one computer continues on another. Two computers at once collide on the guarded
progress write, and the loser stops with `concurrent_run`.

The estimate (`RATES` in `move.js`: copy 3 s, rewrite 4 s, pointer 5 s, permission read 2 s) is
provisional until measured on the test orgs. It counts the permission reads per plan pass: the full
inventory's and one `regrant-plan` pass's (each `items + 2`); every re-plan reads them all again. A
light inventory's summary states this in `estimate_assumes` (`null` after the full inventory).

## Tests

```
node --test lib/member-space-move/move.test.js
```

Move cases 1 to 84 of part B section 2.15 (test plan TP-G4), named by number, regression cases 85
to 106 for the code-review round 1 findings, 107 to 113 (and extensions of 62) for round 2, 114 to
119 for round 3, 120 to 125 for round 4, 126 to 132 for round 5, 133 to 139 for round 6, 140 to
142 for round 7, 143 to 148 (and an extension of 142) for round 8, 149 to 156 for round 9, 157 and
158 for round 10, 159 for round 11, 160 and 161 for round 12, and 162, 163 and 163b (and an
extension of 1) for round 13, plus a CLI smoke test. Cases 127, 127b, 133 and 134 run a slow fake (`budget_s` under a second) and check
that every `partial` made progress. The fake's `aifs_copy` makes a new file beside a same-named one on gdrive and is
refused onto an existing name on onedrive, as the real backends do. The fake's default permission
listings follow the real adapters (OneDrive: roles reader/writer with `backend_role`, inheritance via
`folder`; My Drive: `inherited: null`), and its `aifs_stat_batch` can fail single entries.
Most run `move.js` in-process against `test/fake-exec.js`; the CLI cases spawn `node move.js` with
`AIFS_SMOVE_TEST=1`, `exec_override` set to the fake and its state file in `AIFS_SMOVE_FAKE_STATE`.

<!-- AIFS:FILE-END -->

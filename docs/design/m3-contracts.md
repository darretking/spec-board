# Milestone 3 contract: spec view, proposals, Accept/Reject, changelog

Binding: `docs/brief.md` §2, §3 (Proposal, Accept/Reject), §9 (Proposal review, Spec view);
`architecture.md`; review decisions (D-n, R2-n). M1/M2 are done; build on them.

New dependency: `diff` (jsdiff) for server-side diffs.

## 1. Model additions

- `ProposalFrontmatter.base_commit?: string | null` — the base-branch commit the proposal was
  written against (set by `createProposal` from `git rev-parse <base>`; null outside git). Optional
  for backwards compatibility; parse/serialize after `origin_task`.
- `spec_refs` entries may carry a section fragment: `features/auth.md#rules`. The path part must
  pass `normalizeSpecPath`; the fragment is a heading slug (`[a-z0-9-]+`). validate checks both
  (missing heading → warning).
- Heading slug rule (shared by server and UI, `src/model/slug.ts`): lowercase, strip markdown
  inline syntax, replace runs of non-alphanumerics with `-`, trim `-`; duplicates get `-2`, `-3`.

## 2. ProjectService additions (all synchronous mutators, R2-7 compound rule)

- `createProposal(actor, {request, originTask?, summary, rationale, files}) -> ProposalDoc`
  (used by the planner in M5 and `propose_spec_change` in M7; tests call it directly):
  - Every file path through `normalizeSpecPath`; contents non-null unless deleting; at least one
    file; duplicate paths rejected; `index.md` and `changelog.md` may not be proposed (Specboard
    maintains them).
  - Planning proposal (`originTask` null): the request must be `clarifying` or `intake` (skipped);
    fires request `propose` (actor as given) in the same synchronous unit, sets `request.proposal`,
    raises needs-you `approve` on the request. Drift proposal: the origin task must belong to the
    request; raises needs-you `proposal` on the request; never changes request status.
  - Writes `spec/_proposals/PROP-nnn-<slug>.md`; committed by BoardCommitter (`board: …`).
- `acceptProposal(user, id, {force?}) -> {commit: string | null}`:
  1. Load proposal, request, draft tasks. Evaluate ALL transitions first (proposal `accept`;
     for planning proposals also request `accept_proposal` and each draft's `approve`). Any
     failure → `ServiceError` (409) and nothing is written.
  2. Checkout guard (`repo_not_on_base`). Refuse (`spec_dirty`, 409) if `git status --porcelain
     -- spec/` shows changes outside `spec/_proposals/`.
  3. Staleness: for each affected path, if `base_commit` is set and the file differs between
     `base_commit` and the base tip (`git diff --quiet <base_commit> <base> -- spec/<path>`),
     refuse with `proposal_stale` (409, lists paths) unless `force: true`.
  4. Flush BoardCommitter. Write files (create dirs; delete for `content: null`).
  5. `spec/index.md`: add `- [<path>](<path>) — <purpose>` for new files (purpose = first
     non-heading sentence of the file, max 100 chars, else the proposal summary); remove lines
     linking deleted files. Existing lines are never rewritten.
  6. `spec/changelog.md`: append
     `## <YYYY-MM-DD> — <PROP-id>: <summary>` + `Request: <REQ-id> <title>` + one bullet per file
     (`- added|changed|deleted spec/<path>`). Newest entries go directly under the file's H1.
  7. Proposal status `accepted`; planning proposal → request `active` + drafts `planned`.
  8. One git commit of `spec/` + `board/` paths only:
     `spec: <PROP-id> <summary> (<REQ-id>)` (summary truncated to 60 chars). Returns its sha.
  9. Clear needs-you `approve`/`proposal` for the request; emit `board_changed`.
  The git work runs inside `git.serial(root)`; the synchronous file writes happen inside it too,
  so no other git operation interleaves. On any failure after step 4, restore the previous file
  contents (kept in memory) before rethrowing.
- `rejectProposal(user, id, reason)`: proposal `reject` (reason stored as `rejection_reason`);
  planning proposal → request `reject_proposal` with the same reason (D-10 side effects: drafts
  deleted, confidence reset, "Rejected: …" logged). Drift proposal → the reason is appended to the
  origin task's conversation as a system message (delivered to its session in M7). Committed by
  BoardCommitter. Clears needs-you flags as above.
- `cancel` on a request supersedes its pending proposals (already implemented, R2-7).

## 3. Read APIs

| Method & path | Returns |
|---|---|
| GET /api/projects/:pid/spec/tree | `{files: SpecFileInfo[]}` — every `spec/**/*.md` except `_proposals/`, sorted with `index.md` first, then `overview`, `architecture`, `data-model`, `api`, `glossary`, then folders (`features/`, `decisions/`), then `changelog.md`. `SpecFileInfo = {path, title, pending: 'new'|'modified'|'deleted'|null, proposals: string[]}` (pending from pending proposals; files that exist only in a pending proposal are listed with `pending: 'new'`) |
| GET /api/projects/:pid/spec/file?path=… | `{path, content, exists, sections: {slug, heading, level}[], refs: {taskId, title, status, section: string|null}[]}` — `path` through `normalizeSpecPath` (400 on failure); content read from the user checkout (the accepted spec). `refs` = tasks whose `spec_refs` point to the file or one of its sections. |
| GET /api/projects/:pid/proposals?status=pending | `ProposalSummary[]` (`{id, request, requestTitle, originTask, status, summary, files, created, stale}`) |
| GET /api/projects/:pid/proposals/:id | `ProposalDetail = {frontmatter, summary, rationale, commitMessage, stale: string[], files: {path, change: 'new'|'modified'|'deleted', additions, deletions, hunks: Hunk[]}[]}`; `Hunk = {oldStart, newStart, lines: {kind: 'add'|'del'|'ctx', text}[]}` computed with jsdiff `structuredPatch` (context 3) between the current file in the checkout and the proposed content |
| POST /api/projects/:pid/proposals/:id/accept | `{force?: boolean}` → `{ok, commit}`; 409 codes: transition codes, `repo_not_on_base`, `spec_dirty`, `proposal_stale` (+`paths`) |
| POST /api/projects/:pid/proposals/:id/reject | `{reason}` (non-empty) → `{ok}` |
| GET /api/projects/:pid/changelog | `{entries: {date, title, body}[]}` parsed from `spec/changelog.md` (H2 blocks) |

All responses render agent/spec text as data; the UI renders markdown only through `Markdown`.

## 4. UI

- **Proposal review dock** (match the mockup exactly: tag `PROP-007 · pending` in Merin's Fire,
  "For REQ-013 User profile page · 3 spec files", H2 = summary, "Why: …" = rationale, file tabs
  `data-model.md · +4 −1` / `features/profile.md · new` / `api.md · +9`, diff box with file header,
  add/del/context rows in the palette colours, **Accept and commit** (Sauce Piquante) and
  **Reject with reason…** (Bacchic Burgundy outline), commit preview line in JetBrains Mono).
  Opening it highlights the request's lane (Sauce Piquante inset). A stale proposal shows a
  banner listing the changed files and changes the primary button to "Accept anyway…" (confirm).
  Reject opens an inline reason box; empty reasons are not sendable.
- The proposal dock opens from: the request card of a `proposed` request, the request detail,
  the Proposals view, the Spec view's pending badge, and `J` for `approve`/`proposal` flags.
- **Spec view**: left file tree (folders collapsible; pending badges "new"/"changed"/"deleted"
  in Merin's Fire), right rendered markdown (read-only) with each H2/H3 followed by small links to
  the tasks that reference that section (and file-level refs at the top). A file with a pending
  change shows "Pending in PROP-007 — review" linking to the proposal dock.
- **Proposals view**: tabs Pending / Accepted / Rejected / All; rows with ID, request, summary,
  files, date; click opens the proposal dock.
- **Changelog view**: entries newest first, rendered via `Markdown`.
- Sidebar Proposals count = pending proposals (already present).

## 5. Demo seed

PROP-007 stores `base_commit` = the seed's initial commit, so it is not stale. Its diffs reproduce
the mockup (`data-model.md · +4 −1`, `features/profile.md · new`, `api.md · +9`).

## 6. Tests

- `test/proposal-accept.test.ts`: accept writes files, index, changelog, one `spec:` commit
  touching only spec/ + board/; request active, drafts planned, flags cleared; compound failure
  (request cancelled meanwhile) writes nothing; `spec_dirty`; `proposal_stale` and `force`; a
  deletion; rollback on a forced git failure; user files outside spec/ untouched.
- `test/proposal-reject.test.ts`: planning reject → clarifying, drafts deleted, log entry,
  confidence reset; drift reject leaves request status and posts the reason to the task.
- `test/spec-api.test.ts`: tree ordering + pending flags, file endpoint path rejection (`..`,
  backslash, `_proposals`), section slugs, refs with fragments, proposal detail hunks match the
  seed (+4 −1 / new / +9), changelog parsing.
- E2E (extend `test/e2e`): seed → GET proposal → accept → board shows REQ-013 active with 5
  planned tasks; git log shows the spec commit.

## 7. Review decisions (R3-n) — binding, override §1–§6 where they differ

Independent review of this contract; all findings accepted.

- **R3-1 Accept is an async coordinator with one synchronous apply.**
  (a) sync pre-check (transitions + guard; fail fast); (b) `await committer.flush()` **outside**
  `git.serial` (the committer queues itself — flushing inside would deadlock); (c) one
  `git.serial(root)` that runs the async reads (status, staleness), then a single synchronous
  `applyAcceptedProposal(id)` which re-reads every document, re-runs the checkout guard and every
  transition, and writes spec files, index, changelog and board documents with no await in
  between, then `git add`/`git commit`. The pre-check is advisory; the in-apply check is
  authoritative. A per-project `acceptInFlight` latch makes other board mutators and a second
  accept fail with 409 `busy` until the commit settles. Test: reject/cancel between pre-check and
  apply → accept fails and writes nothing.
- **R3-2 Rollback.** Before writing, snapshot every path to be touched (spec and board; content
  or "absent") and the open needs-you flags. On any failure: `git reset -q -- spec/ board/`,
  restore the snapshot, remove directories the accept created, restore flags. Commit with
  `git commit --no-verify -q -m … -- <paths>`. The in-flight accept is recorded in the DB
  (`pending_ops` table: project, kind 'accept', proposal, snapshot JSON); startup recovery
  restores the snapshot if the commit is not in history.
- **R3-3 Caller identity and base.** `createProposal(caller: {actor, callerEntityId?, callerTaskId?},
  {request, originTask?, title, summary, rationale, files, baseCommit?})`. For agents the request
  and origin task are derived from the session (arguments that disagree are rejected); the request
  `propose` transition receives `callerEntityId`. `baseCommit` is resolved asynchronously by the
  caller (the planner passes its worktree HEAD); `createProposal` itself runs no git.
- **R3-4 Staleness by content.** Each proposed file stores `base: sha256-of-LF-normalized-content`
  or `absent` (from the content the agent saw; `read_spec` in M7 returns it). Accept compares with
  the current checkout content (LF-normalized): mismatch → `proposal_stale` unless `force`. No git
  needed; survives rewrites. `base_commit` is kept for display/diffs; any git error there is
  treated as stale. Every git call with spec paths uses `--literal-pathspecs`. Format: the file
  heading becomes ``### `path` `` followed by an HTML comment line `<!-- base: sha256:<hex> -->`
  or `<!-- base: absent -->` (parsed and preserved; missing = unknown → stale unless forced).
- **R3-5 Not routable.** `accept_proposal` / `reject_proposal` are never accepted on the request
  events route; `requestEvent` refuses them unless called internally by accept/reject.
- **R3-6 Index and changelog edits.** Use the init template's exact line format
  ``- [`<path>`](<path>) — <purpose>`` (link target wrapped in `<…>` when it contains spaces or
  parentheses); `features/…` lines go under `## Features`, `decisions/…` under `## Decisions`
  (created if missing), others after the last top-level list item. Remove only lines that exactly
  match the generated pattern for a deleted path (otherwise leave it and log a warning). No
  duplicate for an already-listed path. Changelog entries `## <YYYY-MM-DD> — <PROP-id>: <title>`
  are inserted before the first H2 (after any intro/comment); the init template comment is updated
  to this format. Summary/title/purpose are collapsed to one line with `#`/newlines removed.
  Existing line endings of index/changelog are preserved; dates use the server's local date.
- **R3-7 Line endings.** Diffs and hashes compare LF-normalized text; accepted files are written
  with LF; `read_spec` returns LF. Test with `core.autocrlf=true`.
- **R3-8 Path safety.** D-15 additionally rejects `* ? < > | "`; case-insensitive collisions with
  existing spec files or other entries of the same proposal are rejected (a proposal edits the
  existing file's exact path); `index.md`/`changelog.md` compared case-insensitively; writes and
  reads verify the realpath of the target's parent is inside the realpath of `spec/` and refuse
  symlinked targets.
- **R3-9 Per-proposal flags.** Needs-you flags for proposals carry the proposal id in `detail`
  (`PROP-007: <title>`); accept/reject clears only that proposal's flag; `J` on such a flag opens
  that proposal's dock.
- **R3-10 Mockup fidelity.** Lane highlight while the proposal dock is open: `#FFF3E3` + inset
  Merin's Fire (as the mockup), status line in Bacchic Burgundy. Proposals get a short `title`
  (≤ 50 chars, frontmatter field after `request`/`origin_task`) used for the commit subject via one
  shared `proposalCommitMessage()` (preview and commit). "Why:" = rationale, plus (planning
  proposals) "Accepting approves the plan and moves N tasks to Planned." File tab labels:
  `name · +a −d` (zero parts omitted), `name · new`, `name · deleted`.
- **R3-11 Non-pending detail.** Pending: diff checkout → proposed. Non-pending: diff
  `git show <base_commit>:spec/<path>` (or absent) → proposed; `stale` only for pending.
  `GET /proposals?status=pending|accepted|rejected|superseded|all`; the view gets a Superseded tab.
- **R3-12 Git details.** `git status --porcelain=v1 -z --untracked-files=all`; non-git projects
  skip steps 2/3/8 and return `commit: null`; with `board_autocommit: false` the spec commit
  includes `spec/` excluding `spec/_proposals/` only and leaves board/ to the user.
- **R3-13 Slugs and ordering.** Heading slugs follow the GitHub slugger algorithm (Unicode letters
  kept, from heading source text) on both sides; fragment regex accepts any slug it produces.
  Tree order: fixed list, other top-level files alphabetically, folders alphabetically,
  `changelog.md` last. Changelog parser sorts entries by date (newest first).

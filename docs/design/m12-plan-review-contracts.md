# M12 contract: independent review of every plan

User requirement (2026-12-03): plans that agents create are independently reviewed before they
reach the user. Two kinds of plan exist:

1. **Request plans** — the planner's acceptance criteria, plan, draft tasks and spec proposal
   (m5). Today they go straight to the user (`proposed`, needs-you `approve`).
2. **Task plans** — the implementer's read-only plan turn (plan-first). Today AI review of task
   plans exists (m6, `review_at: [plan]`) but is off by default.

Binding context: m5 (+R5), m6-m8 (+R6), m1 state machine, architecture.md. The final decision is
always the user's (brief §3.4): reviews never approve, accept or reject anything themselves.

## 0. "Independent" means another agent (binding, both plan kinds)

Every plan is reviewed by a **different agent** than the one that wrote it:
- a separate Claude Code session with its own role (`plan_reviewer` for request plans,
  `reviewer` for task plans), its own system prompt, and a **fresh context**: it never resumes or
  forks the author's session and never sees the author's conversation — only the plan artefacts
  (plan, tasks, proposal, diffs, spec) and the request;
- read-only: it cannot edit the plan, tasks, spec or code; it can only submit a verdict;
- the author never reviews its own work: the orchestrator refuses to start a review whose session
  would share a Claude session id (or a fork of one) with the author's;
- optional model diversity: settings `model_plan_reviewer` / `model_reviewer` let the reviewer
  run on a different model than the author (e.g. planner on `sonnet`, plan reviewer on `opus`).
  Default: same model, different agent.
Tests assert the reviewer session's id, role and resume/fork options differ from the author's.

## 1. Request plan review (new)

- Config (`board/config.yml`): `plan_review: {rounds: 1}` (0–3; default **1**; 0 disables).
- After a successful `finish_planning`, and before the request becomes `proposed`/needs-you
  `approve`, the orchestrator runs an **independent plan reviewer**: role `plan_reviewer`, a fresh
  session (never a resumed planner session), read-only policy, cwd = the request worktree, model
  setting `model_plan_reviewer` (falls back to `model_reviewer`, then `model`).
- Its prompt: the request (original text, clarification log, assumptions), the planner's
  acceptance criteria, plan, draft tasks (title, description, acceptance, depends_on, spec_refs)
  and the staged spec proposal (full proposed files + diffs vs the accepted spec), plus the spec
  index. It checks: coverage of every acceptance criterion by tasks; task size ("one focused
  session each") and order/dependencies (no cycles, nothing missing); consistency of the spec
  proposal with the plan and with the existing spec (conflicts, missing ADRs, files that should
  change but don't); risks the clarifier's assumptions hide; scope creep beyond the request.
- Tools: `spec_index`, `read_spec`, `submit_plan_review(verdict: 'approve'|'changes_requested',
  summary, findings: {severity, area: 'criteria'|'tasks'|'dependencies'|'spec'|'scope'|'risk',
  target?: TASK-id|path, text}[])`.
- State: the request stays `clarifying` while the review runs (the machine is unchanged:
  `propose` fires only when the review is done). Implementation: `finish_planning` stages
  "ready to propose"; the orchestrator fires `propose` (system) after the review completes.
- Outcome:
  - `approve` → `propose` → `proposed` + needs-you `approve`; the review is attached to the
    proposal and shown in the proposal dock ("Plan review: approved — summary, findings").
  - `changes_requested` with rounds left → the planner is resumed (same planning round, NOT a
    reset: drafts and staged proposal are kept) with the findings; it revises via its tools and
    calls `finish_planning` again → next review round.
  - `changes_requested` with no rounds left → `propose` anyway; the dock shows the open findings
    prominently ("The plan reviewer still requested changes") so the user decides with them in
    view.
  - Reviewer error / no verdict → needs-you `error` on the request with **Retry plan review**
    and **Skip plan review** (user).
- Storage: `reviews` rows gain `entity_kind 'request'` (or a `plan_reviews` table — choose one,
  keep the R6-1 transaction rule: verdict row inserted atomically).
- Planner prompt mentions that an independent reviewer will check the plan.

## 2. Task plan review on by default

- New projects (`specboard init` template) and the New request/task dialog default to
  `review_rounds: 1`, `review_at: [plan, changes]`. Existing projects keep their config; the
  Settings page and README explain the setting.
- No other change: m6 (R6-1/R6-2) already implements plan-stage review, revision and
  `awaiting_plan_confirm` after review.

## 3. UI

- Proposal dock: a "Plan review" section (verdict chip, round n/N, summary, findings grouped by
  area with their targets linked to the draft task or spec file).
- Request card while reviewing: "Reviewing the plan · round n" (live outline).
- Review tab on tasks already shows plan-stage rounds.

## 4. Tests

- Fake runner scripts: planner finishes → reviewer approves → proposed with the review attached;
  reviewer requests changes → planner revises (drafts kept, staged proposal updated) → second
  finish → approve; rounds exhausted → proposed with open findings flagged; reviewer error →
  retry/skip; `plan_review.rounds: 0` → proposed directly (old behaviour).
- Reviewer session is fresh (never resumes the planner session) and read-only.
- Init template and dialog defaults include plan review.
- Live (opt-in): a trivial request planned and plan-reviewed by real Claude.

## Review decisions (R12-n) — binding, override §0–§4 where they differ

Independent review against the code; all 12 findings accepted.

- **R12-1 Ready-to-propose state.** `finish_planning` no longer creates the proposal when plan
  review is on. It validates as today, records Spec impact and baseCommit, keeps the
  `planning_drafts` row, and sets `request_rounds.plan_state = 'reviewing'` (states:
  `planning | reviewing | revising | proposed`) and `finished_revision = revision`. On the final
  verdict (or Skip), the orchestrator calls `createProposal({actor:'system'}, …)` from the staged
  draft in the same synchronous unit that records the verdict; if it throws (e.g. `adr_conflict`)
  → needs-you `error` "The plan could not be proposed: <reason>" with **Retry planning**. ADR
  numbers are re-checked when each review starts.
- **R12-2 Request role from plan_state.** `requestRoleFor` returns `reviewer` while
  `plan_state ∈ {reviewing}` and `planner` while `planning|revising`. Planner exit with
  `plan_state = reviewing` → enqueue the review (no "planning failed" error). Recovery mirrors
  R6-1: verdict recorded → apply it; none → fresh reviewer; planner crashed after finishing →
  enqueue the reviewer. Retry and messages never call `resetPlanning` unless `plan_state =
  planning` and the user chose **Retry planning**.
- **R12-3 Revision gating.** `gatePlanner` gates on `finished_revision === revision` (not the
  round). `changes_requested` with reviews left bumps `revision` and sets `plan_state =
  revising`, reopening the planner tools (the 12-task cap and depends_on checks unchanged). A
  revision resumes the round's planner session; if it cannot be resumed → needs-you `error`
  (never `resetPlanning`). A revision turn that ends without `finish_planning` → needs-you
  `error` with **Propose last plan** / **Retry review**.
- **R12-4 Sequencing and messages.** The review is enqueued from `requestExit` (after the
  planner's turn ends). User messages during a review are held and prepended to the revision
  prompt; if the plan is proposed instead they are shown in the proposal dock, and delivered to
  the clarifier if the user rejects.
- **R12-5 Reuse role `reviewer` for request plans.** The plan reviewer is role `reviewer` with a
  REQ entity (inherits the read-only policy, disallowed tools, held-message logic). Tools:
  `spec_index`, `read_spec`, `read_staged_plan` (staged proposal files, draft tasks, criteria,
  plan — paged), `submit_plan_review` (REQ-only; gated on current session, request `clarifying`,
  `plan_state = reviewing`, one verdict per session). Model: `model_plan_reviewer` →
  `model_reviewer` → `model`. Prompt via `rolePrompt('reviewer', {entityKind:'request'})`. Queue
  kind `review` for REQ entities; `launchReviewer` branches on entity kind;
  `sessions.request_id = rid`.
- **R12-6 Storage.** `reviews` gains `entity_id` (REQ or TASK; task_id kept for compat),
  stage `request_plan`, `planning_round`, `revision`, and findings `{severity, area, target?,
  text}`. Used reviews = count for the current planning round (reject/Retry planning start a new
  count). Verdict inserted atomically. `proposals_reviews` link: `reviews.proposal_id` set at
  propose time.
- **R12-7 User actions during a review.** Cancel / activate_direct also clear `plan_state` and
  a queued reviewer launch re-checks state. `skip_clarification` is refused while `plan_state ≠
  planning`. **Stop** → needs-you `error` with **Retry plan review** / **Skip plan review**.
  PATCH on draft tasks stays allowed; the dock flags "Drafts edited after review". **Skip plan
  review** (user) makes the orchestrator fire a system `propose` (via `createProposal`) and logs
  an audit message "Plan review skipped by the user". Reject after a reviewed plan: the clarifier
  recap includes the last review's open findings.
- **R12-8 Rounds = maximum reviews; default 2.** `plan_review.rounds` (0–3, default **2**) is
  the maximum number of reviews per planning round, so by default one revision can happen. The
  reviewer prompt inlines a capped summary (≤ 20 KB) and uses `read_staged_plan` / `read_spec`
  for the rest. Zero-file proposals: the reviewer must check the "None — reason" claim; ADR
  numbers are checked against pending proposals.
- **R12-9 Defaults and existing projects.** The user wants every plan reviewed, so a missing
  `plan_review` key means **on** (rounds 2) for existing projects too; `plan_review.rounds: 0`
  opts out (documented in README and Settings). Task plans: `plan_review.tasks` (default
  **true**): at task creation, when true and the task plans first, `review_at` gets `plan` added
  and `review_rounds = max(review_rounds, 1)`; changes review is NOT added (stays per config).
  `DEFAULT_CONFIG` and the init template write the keys explicitly; the New request/task dialog
  prefills from the project config instead of hard-coded values.
- **R12-10 Queue priority.** REQ `review` entries are served before plain task `start` entries
  (like recovery), so plan reviews don't wait behind auto pickup. Usage rolls up to the request
  and shows review rounds.
- **R12-11 UI.** `RequestView` gets a derived `planState` (`reviewing n/N`, `revising`) used by
  the card ("Reviewing the plan · round n/N", live outline), chips and filters. Dedicated routes
  and buttons: Retry plan review, Skip plan review, Propose last plan. Conversation shows reviewer
  round boundaries. Dock finding targets fall back to plain text for deleted/renamed drafts.
  Settings exposes `plan_review.rounds`, `plan_review.tasks` (per project) and
  `model_plan_reviewer`.
- **R12-12 Tests (in addition to §4).** Restart during a review (with/without verdict); restart
  between finish_planning and reviewer launch; user messages during a review; Skip / Cancel /
  activate_direct / Stop / PATCH drafts during a review; propose-time `adr_conflict` after
  approval; reject then new round (counts restart); revision turn ending without
  finish_planning; policy test that the plan reviewer cannot Write/Edit/Bash; reviewer session
  id/role/resume options differ from the planner's (§0).

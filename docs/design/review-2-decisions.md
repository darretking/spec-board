# Design review 2: decisions

Independent review of the docs as revised by review 1. Verdict was "fix first: 1–7, 13". Every
finding was accepted; decisions below are binding (R2-n ids) and override anything older.

- **R2-1 Turn-end exit conditions.** The orchestrator fires an exit event only if the turn left no
  open `ask_user` question and, from `planning`, a `plan` event was received in that turn.
  Otherwise the status stays: open question → needs-you `question`; no plan → needs-you `error`
  ("The planning turn ended without a plan").
- **R2-2 Queue entry kinds.** `queue.kind`: `start` (created by a `start` event — the only kind
  that fires `slot_acquired`), `resume` (startup recovery), `answer` (ask_user answered after the
  slot was freed), `restart` (errored/interrupted session messaged, D-9), `request`
  (clarifier/planner). Non-start kinds take a slot with no transition. Starting a task that has a
  stored `claude_session_id` (e.g. after `stop`) resumes that session.
- **R2-3 Stopping on terminal moves and stale events.** `abandon`, `pr_merged` and request
  `cancel` call `orchestrator.stop` + dequeue. Each live session has an id; the orchestrator drops
  events from any session that is no longer the entity's current one, and drops an exit event
  when the task's status changed since the turn started.
- **R2-4 No stranded drafts.** `POST /tasks` by the user on a request that is not `active` is
  refused with `request_not_active` (the UI fires `activate_direct` first). `activate_direct`
  approves any existing draft tasks. `DELETE /tasks/:tid` deletes a `draft` task (user).
- **R2-5** `activate_direct` is legal from `intake` and `clarifying` (the caller ends the clarifier
  session). The M2 UI does not offer `start_clarifying` (M5 adds it with the clarifier).
- **R2-6 File-only checkout guard.** The synchronous guard reads files only: resolve the git dir
  (`.git` directory or `gitdir:` file), read `HEAD`, check for `MERGE_HEAD`, `rebase-merge`,
  `rebase-apply`, `CHERRY_PICK_HEAD`, `REVERT_HEAD`. The `.git/HEAD` watch only drives UI banner
  events. A non-git project passes the guard.
- **R2-7 Proposal lifecycle consistency.** The "newer planning proposal supersedes" clause is
  removed. Request `cancel` fires `supersede` on that request's pending proposals. Compound
  actions (accept = proposal `accept` + request `accept_proposal` + task `approve`s) evaluate every
  transition first and write nothing unless all pass (tested).
- **R2-8 Review rounds.** `TaskContext.reviewDue?: {plan, changes}`; the machine guards on
  `reviewDue(ctx, stage)` (config when absent). The orchestrator stores rounds used per stage
  (`review_rounds` table, M6) and resets the plan count on `revise_plan` and the changes count on
  `reply`. Exhausted rounds → `plan_ready` / `turn_finished` directly.
- **R2-9 Stale PR merges.** If a PR merged but the branch has newer commits, the task keeps its
  status and needs-you `error` is raised ("PR #n merged; N newer commits are not on <base>").
  When a lead's last subtask closes, a pending `pr_merged` for the lead is re-evaluated (M9).
- **R2-10 Commit before the exit event.** Per-turn commit runs in the GitService queue, records
  `commit_after`, then the exit event fires. A failed commit raises needs-you `error` and fires
  nothing.
- **R2-11 Messaging in every status.** `planned`/`queued`: stored as `queued`, delivered with the
  first prompt. `awaiting_plan_confirm`: resumes the plan-mode session as a question about the
  plan; no exit event (a new `plan` event updates the Plan). `reply` is not a routable event; it
  happens only through `POST …/messages` from `review`.
- **R2-12 Editing tasks.** `PATCH /tasks/:tid` (user) edits title, description, plan_first, lead,
  review_rounds, review_at, depends_on while `draft` or `planned` (cycle check; `todo` keeps
  plan_first). The UI flags tasks blocked by an abandoned dependency.
- **R2-13 Drafts on the board.** Draft tasks are not rendered as cards; the request card shows
  "Plan + N tasks drafted". The header summary counts open requests and non-draft tasks of open
  requests. The demo seed adds TASK-036…040 as REQ-013's drafts.
- **R2-14 CLI in M2.** `specboard request "<text>"`, `list [--json]` (JSON = `{requests:
  RequestView[], tasks: TaskView[]}`) and `doctor` (git, gh + auth, claude, Node ≥ 22.13, port,
  SPECBOARD_HOME writable, Git Bash on Windows) are delivered in M2.
- **R2-15** (a) the old validate rule-7 sentence is void; (b) D-7 amended: the user may also merge
  a subtask into its lead's branch; (c) `RequestContext.callerEntityId` — an agent may skip/propose
  only its own request; (d) `task_defaults.lead`/`start_now` apply only to tasks created directly
  from the New request/task dialog; planner tasks take `plan_first` and review settings only.

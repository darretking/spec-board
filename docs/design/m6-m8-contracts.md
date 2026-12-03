# Milestones 6–8 contract: AI review, needs-you completion, subtasks & Lead mode, auto pickup, schedules, usage

Binding: `docs/brief.md` §3 (task level 2–4), §4 (queue, auto pickup, schedules, usage), §5, §6
(remaining tools), §9 (Review/Usage/Schedules views); `architecture.md`; D-n, R2-n, R3-n, R4-n,
R5-n. M1–M5 are done (M5: in-process `specboard` toolset per session, request flow).

## Part A — M6: AI review loops and needs-you completion

### A1. Review rounds (R2-8)
- DB `review_rounds(project_id, task_id, stage 'plan'|'changes', used INT, PK(project,task,stage))`.
  Reset: plan count on `revise_plan`, changes count on `reply` (user) — R2-8.
- `TaskContext.reviewDue` = `{plan: used_plan < review_rounds && review_at∋plan, changes: …}` built
  by ProjectService from the table; passed into every `transitionTask`.
- At a plan/changes stop point, if `start_ai_review` succeeds the orchestrator runs **one review
  round**:
  1. Reviewer session (role `reviewer`, fresh each round, cwd = the task worktree, read-only
     policy, model setting `model_reviewer`), prompt = task description + acceptance criteria +
     (plan stage) the plan, or (changes stage) `git diff <merge-base>..HEAD` summary and the file
     list + the spec files referenced; tools: `spec_index`, `read_spec`, `submit_review`.
  2. `submit_review(verdict: 'approve'|'changes_requested', summary, findings: {severity:
     'high'|'medium'|'low', file?, line?, text}[])` stores a `reviews` row
     `(id, project, task, stage, round, verdict, summary, findings JSON, created)` and ends the
     reviewer turn. No call → needs-you `error` ("Reviewer ended without a verdict").
  3. `used += 1`. If `approve` or `used == review_rounds` → `ai_review_done` (system) → plan stage:
     `awaiting_plan_confirm` + needs-you `plan`; changes stage: `review` + needs-you `review`.
  4. Else (`changes_requested` and rounds left): the task's own session is resumed (kind `resume`,
     role implementer, mode plan for plan stage / edit for changes stage) with the findings as the
     user message ("An AI reviewer requested changes: …"). Its next stop point is evaluated with
     `reviewDue` again (still in `ai_review_*`: the turn-end rule for `ai_review_plan` requires a
     new `plan` event; for `ai_review_changes` a commit). Then the next round starts.
- The final decision is always the user's (brief §3.4): reviews never confirm, merge or reject.
- The orchestrator never maps a reviewer's turn end to task exits other than via
  `submit_review` handling above.

### A2. Review tab (UI)
Per round: stage, round n/N, verdict chip (approve = green on light green; changes requested =
Bacchic Burgundy outline), summary, findings list (severity, file:line, text). While a round runs:
"AI review round n of N…" with the reviewer's live status line. The New request / new task dialog
already sets rounds 0–5 and stages.

### A3. Needs-you completion (brief §5)
- Every flag source is covered: plan, question, approve/proposal (keyed), review, error. Opening
  the card clears unkeyed flags (R3-9 keeps keyed ones until the proposal dock).
- Header count, tab title `(n) Specboard`, favicon badge, `J` (oldest flag first across the
  current project; Shift+J = next project with flags), "Needs you" filter, and browser
  notifications naming the card and reason — verify all paths with UI-level tests where feasible
  (component tests with @testing-library/preact + happy-dom are allowed as dev dependencies).

## Part B — M7: subtasks, Lead mode, remaining tools

### B1. Tools (implementer sessions; scope checks server-side, D-7, R2-15)
| Tool | Behaviour |
|---|---|
| `create_subtask(title, description)` | Caller's task must be `lead: true` and `in_progress`. Creates a task `createdVia:'subtask'`, `parent_task` = caller, `plan_first: false`, same request, branch cut from the lead's branch tip (the lead's worktree HEAD is committed first via commitTurn-style snapshot commit "TASK-x: checkpoint for subtasks"). Starts it immediately (system `start`, enqueue `start`). Max 8 open subtasks per lead. Returns the id. |
| `wait_todo(id)` | Non-blocking (like ask_user): if the subtask is already `review`/`done`/`abandoned`, returns its completion summary + branch + diff stat; else records a wait (`waits(project, waiter_task, target_task)`) and returns "Waiting. End your turn; you will be resumed when TASK-x finishes." The lead's turn end with open waits → status unchanged, session idle, slot freed (stop point "waiting on subtasks"). When a target reaches `review` (subtasks have no AI review unless configured) the waiter is resumed (kind `resume`) with the summary. |
| `message_todo(id, text)` | Target must be the caller's own subtask; delivered via `orchestrator.sendMessage` as a `system`-attributed message ("From lead TASK-x: …"). |
| `merge_subtask(id)` | Target is the caller's subtask in `review`; merges the subtask branch into the lead's branch **in the lead's worktree** (`git merge --no-ff`), refusing if the subtask branch touches spec/ or board/ (merge-block) or the lead worktree is dirty; on conflict → returns the conflict file list and aborts (`merge --abort`). On success fires `merged` (actor agent, `callerTaskId` = lead, `into` = lead branch — D-7) and removes the subtask worktree. |
| `get_todo`/`list_todos` | (M5) also show subtasks. |
| `create_todo` | (M5) unchanged. |
- Subtasks themselves get `create_todo`, `ask_user`, `report_status`, `read_spec`,
  `propose_spec_change` but not `create_subtask`.
- A lead cannot reach `review` (turn_finished) while it has open subtasks or waits (guard in the
  orchestrator: the stop point becomes "waiting"). D-7 already prevents merging a lead into base
  with open subtasks.
- Lead mode prompt (role implementer + lead addendum): split the work into subtasks with
  `create_subtask`, wait for them, review each result, `merge_subtask`, integrate, then finish.

### B2. Board
Subtasks are nested under their lead card (already rendered); each nested card shows its own
status note; the lead's note shows "n of m subtasks done" / "waiting on TASK-x".

## Part C — M8: queue polish, auto pickup, schedules, usage

### C1. Auto pickup (brief §4)
- Per-project `auto_pickup` (DB, toggled from the header). When on, whenever a slot is free the
  orchestrator picks `planned` tasks of `active` requests: oldest request first (request
  `created`), then task `order`, skipping tasks whose dependencies are not `done`, skipping
  `createdVia:'todo'` tasks unless the user started them (they always plan first and wait for
  confirmation — brief §4), and skipping projects that are off base / busy. Picks fire `start`
  as `system`.
- The queue (manual + auto) remains FIFO; auto pickup only enqueues when a slot is actually free
  (it never fills the queue).

### C2. Schedules (D-38, brief §4)
- New task dialog "Repeat": never / every hour / every day / weekdays / every week, at a time
  (HH:MM, local), weekday for weekly. Creating a scheduled task stores a `schedules` row
  (template = createTask input incl. request; rule incl. tz = system tz) and does NOT create a
  task now unless "Start now".
- Firing: `schedule_runs(schedule_id, slot_at, task_id NULL, created_at, UNIQUE(schedule_id,
  slot_at))`. A 30-second ticker; for each enabled schedule with `next_run_at <= now`: in one DB
  transaction insert the run for the latest due slot and advance `next_run_at` past now (missed
  slots collapse to one run — brief: "run once when it starts again"); then create the task
  (`createdVia:'schedule'`, title suffixed with the slot date) under the template's request (which
  must be `active`; else the run is recorded with an error and the schedule is paused with a
  needs-you `error`) and start it. Startup completes runs with `task_id NULL`.
- DST: next_run_at computed in the rule's tz with wall-clock semantics (a skipped local time runs
  at the next valid minute; a repeated one runs once).
- Schedules view: list (rule text, next run, last run, enabled toggle, delete), and "Run now".

### C3. Usage (brief §4, §9)
- Per-turn tokens and cost are already recorded (turns). Roll-ups via SQL joins
  turns→sessions(project, entity, request_id): per task, per request, per project; time series
  per day (local) for the last 30 days.
- `GET /api/usage?project=&from=&to=` → `{totals, byRequest[], byTask[], byDay[], limits}`.
- Plan limits: `rate_limits` table holds the latest `rate_limit_event` payload per window/type
  (M4). `limits` = the latest info `{status, resetsAt, utilization, window?}` or
  `{available: false}` — never estimated (brief: show "not available").
- Usage view: totals, per-day bars (dataviz rules: one hue, labelled axes), tables by request and
  task (sortable), plan-limit card. Task detail Usage tab (exists) unchanged; request detail gets
  a usage line.
- Cost is labelled "est." (SDK estimate).

## Tests
- A: review loop with fake reviewer scripts: approve first round; changes requested → implementer
  revision → approve; rounds exhausted → review with last verdict; plan-stage loop ends in
  awaiting_plan_confirm; reset on revise/reply; reviewer without submit_review → error.
- B: lead creates 2 subtasks (fake runner `call_tool`), waits, subtasks finish, merge_subtask
  merges into the lead worktree (real git), lead finishes; scope violations (non-lead
  create_subtask, merging someone else's subtask, merge-block on spec/ change, dirty lead
  worktree) refused.
- C: auto pickup order/dependencies/todo exclusion/off-base skip; schedule catch-up fires once,
  exactly-once under concurrent ticks (unique slot), DST edge, paused on inactive request; usage
  roll-ups and day buckets; limits "not available" vs present.

## Review decisions (R6-n) — binding, override Parts A–C where they differ

Independent review against the code (machine, orchestrator, worktree, db); all 15 accepted.

- **R6-1 Reviewer sessions.** New queue kind `review` (takes a slot, fires no transition). Live
  sessions are tracked per (task, role) with at most one running per task. Every session lookup
  is role-filtered (R5-4), including undo. While a review round runs, user messages are held and
  prepended to the next revision prompt (or delivered after `ai_review_done` on approve). `used`
  = `COUNT(reviews WHERE stage)` since the last reset marker; the `reviews` row is inserted in the
  same transaction that records the verdict. Recovery in `ai_review_*` without a verdict for the
  current round re-runs a fresh reviewer.
- **R6-2 Revision turn-end table (`ai_review_*`).** Open question → needs-you `question` (round
  resumes after the answer); error → needs-you `error`, round paused; plan stage without a new
  `plan` → needs-you `error` (R2-1); changes stage without a commit → next round still runs, the
  reviewer gets the implementer's turn summary. Rounds exhausted on `changes_requested` → the
  transition to the user's stop point plus "Rounds used up — the last review still requested
  changes" in the Review tab and needs-you detail.
- **R6-3 Schedules survive done requests.** The scheduler may add a task to a `done` request
  (then fires `tasks_changed`, which derives `active`); only a `cancelled` request pauses the
  schedule. Test: run → merge → next run fires.
- **R6-4 Exactly-once firing.** The run row reserves the TASK id inside the transaction
  (`state 'pending'|'created'|'skipped'|'error'`); task creation is idempotent on that id; pending
  runs are retried on every tick and deferred while the checkout is off base / busy.
- **R6-5 Lead waits.** At a lead's turn end, all open subtasks are waited on automatically. Wake
  on subtask `review`, `done`, `abandoned`; an informational message (no wake) when a subtask
  raises needs-you `error`/`question`. Wake-ups for a live lead are delivered D-30 style at its
  turn end, de-duplicated. `wait_todo` refuses non-subtasks of the caller.
- **R6-6 Machine guard.** `turn_finished` and `start_ai_review` (from `in_progress`) require
  `subtasksClosed` (machine change + tests).
- **R6-7 Agent reply to a subtask.** Machine row: `reply` who = user, agent; agent only when
  `callerTaskId === task.parent_task`. An agent reply does NOT reset the subtask's changes-review
  count. `message_todo`: `planned`/`queued` → queued message; running → send; `review` → agent
  reply; `done`/`abandoned` → refused.
- **R6-8 merge_subtask.** Checkpoint-commit the lead worktree first (as create_subtask). On
  conflict, leave the merge in progress (MERGE_HEAD) and return the conflict files; the lead
  resolves with file edits; `commitTurn` concludes the merge at turn end and refuses to commit
  while unmerged paths or conflict markers remain (needs-you `error`). `merged` fires only after
  the server verifies the subtask tip is an ancestor of the lead HEAD. The subtask branch is kept
  (worktree removed).
- **R6-9 Undo vs subtask merges.** `subtask_merges(project, lead, subtask, merge_sha, turn_id)`;
  undoing a turn that contains a subtask merge (or a create_subtask checkpoint) is refused (409
  `turn_has_subtask_merge`).
- **R6-10 Subtask fork and diffs.** The subtask branch is created at the checkpoint sha
  immediately (inside `git.serial`), recorded as `fork_sha`. A subtask's Changes diff, reviewer
  diff and merge-block use `<lead-tip>...<subtask-tip>` (three-dot). The mid-turn checkpoint may
  capture partially written files — documented; the lead prompt says to call create_subtask only
  when its files are in a consistent state.
- **R6-11 Lead stop/abandon.** Abandoning a lead abandons its open subtasks after a confirmation
  listing them. Stopping a lead keeps its waits; wake-ups become queued messages delivered on
  restart. A subtask reaching `review` while its lead is open raises no user needs-you (card note
  "Waiting for lead TASK-x").
- **R6-12 Auto pickup.** Agent-filed (`todo`) tasks ARE picked up — they always plan first and
  wait for confirmation (brief §4, literal reading). Tasks the user stopped carry
  `stopped_by_user` (cleared on manual start) and are skipped; subtasks and tasks with an open
  needs-you `error` are skipped. Round-robin across projects, oldest request first within a
  project, then `order`. Free slots = `max_agents − running − queued entries`.
- **R6-13 Schedule semantics.** A run is skipped (recorded `skipped`) while the previous run's
  task is still open. Titles suffixed with local date and time. Hourly rules use the minute only.
  The UI shows the rule's tz and offers "switch to current tz". A paused schedule's needs-you flag
  is raised on the template's request. "Run now" records `slot_at = now`, `kind 'manual'`.
- **R6-14 Plan limits.** `rate_limits` gains a `window` column parsed from the payload's limit
  type field (name per the SDK d.ts — record in sdk-notes). API returns
  `limits: {windows: [{window, status, resetsAt, utilization?, observedAt}]} | {available:false}`;
  the UI always shows "as of <time>"; an entry past its `resetsAt` shows "reset — no current
  data". Never estimated.
- **R6-15 Usage rules.** Sum every ended turn regardless of status (interrupted/error turns may
  under-count — noted under "est."); running turns excluded; reviewer sessions roll up to their
  task; a lead shows own cost + subtasks (with breakdown); adopted/outside sessions in a separate
  bucket; days bucketed with `date(ended_at,'localtime')`, labelled server-local.

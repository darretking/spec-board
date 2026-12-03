# M14 contract: model tiering, escalation, the 90% bar, and request verification

User requirement (2026-12-03, from Darret's own session-prompt practice): pick the model per task
instead of one model for everything, move up a tier when an attempt fails, hold plans to a 90%
bar, and don't call a request Done until a final check on the base branch passes.

1. **Per-task model choice.** The planner gives every task a tier (Haiku, Sonnet or Opus) and a
   one-line reason. The plan reviewer checks the assignment, and the user can change it.
2. **Escalation.** After a failed attempt, or after N "changes requested" reviews, the next
   attempt runs one tier higher.
3. **The 90% bar.** The plan reviewer estimates how likely the plan is to succeed. Below the bar it
   must request changes. The plan reviewer runs on Opus by default.
4. **Request verification.** When every task is merged or done, a verifier runs the tests and
   checks the acceptance criteria on the base branch. The request becomes Done only on pass, or
   when the user overrides.
5. **Plan from spec.** Deferred (D14-24).

Binding context: brief §3–§5, architecture.md (single writer, synchronous mutators, actors,
containment, queue, recovery), m4 (runner, resume, cost deltas), m5 (planner tools), m6
(review loops, R6-1 atomic verdicts), m8 (usage, plan limits), m12 (+R12-n: plan review,
`plan_state`, independent reviewers), m13 (+R13-8 project removal deletes runtime rows). The final
decision is always the user's (brief §3.4). Agents never confirm plans, accept proposals, merge,
or mark requests Done.

## 0. Vocabulary

- **Tier**: one of `haiku < sonnet < opus` (`ModelTier`). Repo files and project config store only
  tiers, never model ids, because ids depend on the machine and account.
- **Model id**: the string passed to the SDK as `model` (`--model`). A global setting maps each tier
  to an id: `model_tiers`, default `{haiku: 'haiku', sonnet: 'sonnet', opus: 'opus'}`. These are
  Claude Code's aliases for the current model of each family.
- `tierOf(id)`: `/haiku/i → haiku`, `/sonnet/i → sonnet`, `/opus/i → opus`, else `null` (a
  custom id).
- **Author roles**: `implementer` (tasks) and `planner` (requests). These are the only roles that
  escalate. **Judge roles** never escalate: `reviewer`, plan reviewer, and `verifier`. `clarifier`
  does not escalate either (D14-9).

## 1. Model resolution (one resolver, owned by the orchestrator)

New module `src/agent/models.ts` exports a pure function:
`resolveModel({settings, config, role, planReview?, task?, escalation}) → {model: string|null,
tier: ModelTier|null, source, baseTier, level, clamped: boolean}`.
The orchestrator calls it at every launch and passes the result as `StartSessionOptions.model`.
`ClaudeAgentRunner` then uses `opts.model` exactly as given, and `null` means no `--model`.
`sessionModel()` stops reading settings, and its precedence (settings before option) is removed.
Today a per-task model would lose to `model_implementer`. This change fixes that (D14-2).

**Precedence. The first layer that is set wins:**

| # | Layer | Where | Applies to |
|---|---|---|---|
| 1 | Task tier `model` | task frontmatter | implementer of that task, only when `models.per_task` is true |
| 2 | Project role override `models.roles.<role>` (a tier) | `board/config.yml` | that role |
| 3 | Global role override `model_<role>` (a model id) | Settings | that role |
| 4 | Built-in role default (the Settings "Suggested" model; amended by W17): `clarifier → sonnet`, `planner → opus`, `plan_reviewer → opus`, `implementer → sonnet` (when the task has no tier), `reviewer → sonnet`, `verifier → sonnet`. Clamped by `max_tier`. Because every role has one, layers 5–7 apply only to sessions outside the role table | code | that role |
| 5 | Project default `models.default` (a tier) | `board/config.yml` | all roles |
| 6 | Global default `model` (a model id). Darret's install uses `sonnet` | Settings | all roles |
| 7 | Claude Code's own default (no `--model`) | — | — |

- Role keys are `clarifier, planner, implementer, reviewer, plan_reviewer, verifier`. A request
  plan review (`planReview: true`) resolves as the `plan_reviewer` role. The M12 fallback
  `model_plan_reviewer → model_reviewer` is removed, because layer 4 now supplies the default
  (D14-3).
- A tier from layer 1, 2, 4 or 5 maps to an id through `model_tiers`. Layers 3 and 6 are ids, and
  their tier is `tierOf(id)`.
- **Clamp.** `models.max_tier` (default `opus`) caps layers 1 and 4 and every escalated tier. It
  never caps an explicit user override (layers 2, 3, 5, 6). `clamped: true` is shown in the UI
  ("Opus requested, capped at Sonnet").
- **Escalation** is applied on top of the result (§3): `tier = min(baseTier + level, max_tier)`.
  `baseTier` is the resolved tier. A layer-7 result counts as `sonnet`. A custom id with
  `tierOf = null` is never escalated, and the conversation gets a note.
- `source ∈ task | project_role | global_role | builtin_role | project_default | global_default |
  cli_default`, plus `escalated: true` when `level > 0`. Every session row records the source.
- Subtasks (lead mode) inherit the lead's base tier (layer 1 from the lead's `model`), without the
  lead's escalation. `create_todo` tasks and schedule tasks have no tier (layer 1 unset).

## 2. Per-task assignment

### 2.1 Task file

`TaskFrontmatter` gains three optional fields. When they are absent they read as `null`, so old
files stay valid:
```yaml
model: sonnet            # haiku | sonnet | opus | null (null = inherit, §1 layers 2–7)
model_reason: "CRUD endpoint following the existing pattern"   # ≤ 200 chars, one line
model_set_by: planner    # planner | user | verifier | null
```
`serializeTask` writes the fields only when `model` is non-null, so existing files are not
rewritten. `validate` checks that the tier is valid, that the reason is a single line of at most
200 characters, and that `model_set_by` is valid. It warns (but does not error) when `model` is
set without a reason.

### 2.2 Planner

- `create_task` gains `model` and `model_reason` (schemas in §12). Both are **required** when
  `models.per_task` is true: the handler returns a ToolError naming the missing field. When
  `per_task` is false they are ignored. The handler sets `model_set_by: 'planner'`.
- New tool `set_task_model(task, model, model_reason)`, for the planner only. It is gated like
  `create_task` (`gatePlanner`, a draft of this request, the current revision), so a revision
  can fix a plan reviewer's `models` finding in place.
- Planner role text (`PLANNER_ROLE`) gains step 4b (literal text):
  > 4b. Give every task a model tier with a one-line reason: **haiku** for small, mechanical work
  > with an obvious approach (renames, config, copy, a test for existing behaviour, a
  > pattern-following change in one or two files); **sonnet** for normal feature work and bug
  > fixes; **opus** for design-heavy or risky work (new architecture, security, data migrations,
  > concurrency, cross-cutting refactors, anything whose failure is expensive to undo). If unsure
  > between two tiers, pick the higher one. The reviewer checks these choices.
- `plannerPrompt` lists the tier cap when `models.max_tier < opus` ("Opus is not available in this
  project; use sonnet at most").

### 2.3 Plan reviewer checks the assignment

- `PLAN_REVIEW_AREAS` gains `'models'`. `read_staged_plan` part `tasks` and the inlined summary
  show `model` and `model_reason` for each draft.
- `PLAN_REVIEWER_ROLE` step 2 gains this text: "each task's model tier fits its risk and size: an
  under-powered tier on risky work is a **high** finding, Opus on trivial work is a **low** finding
  (cost)." Model findings use `target: TASK-id`.

### 2.4 The user sees and changes it

- **Before accepting** (draft tasks in the proposal dock) and **before confirming** (a task in
  `awaiting_plan_confirm`), and at any other open status, the user can change the tier with
  `POST /tasks/:tid/model` (§13). The change sets `model_set_by: 'user'`, keeps the planner's
  reason as "planner suggested X: …", and resets escalation (§3.4). It takes effect at the next
  launch. A running session keeps its model (D14-8).
- Drafts edited after review are already flagged (R12-7). A model change counts as an edit there.
- User-created tasks (New task dialog, `POST /tasks`) take an optional `model` (default: none,
  meaning inherit).

## 3. Escalation

### 3.1 Triggers (author roles only)

| Trigger | Counts when | Default |
|---|---|---|
| **Failed attempt** | an author turn ends with `isError` and `errorKind: 'agent'`; or a plan-first turn ends without a plan; or a planner turn (first or revision, R12-3) ends without `finish_planning` | on (`escalation.on_error`) |
| **Changes requested** | the K-th `changes_requested` verdict on this entity since its last escalation event, with K = `escalation.after_changes_requested`. Task reviews count across both stages. Request plan reviews count within the current `plan_epoch` | 2 (0 disables this trigger) |

**Not a trigger (infrastructure, D14-6):** auth errors, rate or plan-limit rejections, API
overload, 5xx, network errors, `resume_failed`, worktree setup failure, a failed turn commit, a
user Stop, a server restart (`interrupted`), and launch failures. The runner sets
`turn_end.errorKind`:
- `'infra'` when the result text or the API error matches `401|403|429|529|5\d\d|overloaded|rate.?limit|usage limit|ECONN|ETIMEDOUT|ENOTFOUND|network`
  (an auth match uses the existing `isAuthError`), or when the turn produced **no** assistant
  message;
- `'agent'` otherwise, including `error_max_turns` and `error_during_execution` with output.

### 3.2 Effect

- Each trigger adds one `model_escalations` row (§7) with `level = previous + 1`, `from_tier`,
  `to_tier`, a reason and a detail. At `opus` (or `max_tier`), no step is added. A status message
  says instead "Already at Opus — not escalated".
- **Changes requested.** The step is `applied` at once, and the revision launch that
  `applyVerdict` or `R12-3` enqueues already uses the higher tier. The revision message gets the
  suffix "(now on Opus after 2 change requests)".
- **Failed attempt.** The step is recorded as `pending` and **nothing auto-retries** (D14-7). The
  existing needs-you `error` card says "Retry will run on Opus (escalated from Sonnet after a
  failed turn)". It offers **Retry** (the next launch consumes the step: `pending → applied`) and
  **Retry without escalating** (`pending → declined`; the level stays where it was).
- A conversation `status` message records every step:
  `{escalation: {from, to, reason, level}}`.

### 3.3 Resume

- Escalation never changes a **live** process. The model is fixed for each session row. A D-30
  continuation (queued messages delivered at turn end) keeps the model (D14-8). Each stop point
  (review verdict, error, plan confirm, answer) already releases the handle, and the next launch
  resumes with `resumeSessionId` and the new `model`. The Claude conversation continues. Only the
  model changes.
- The SDK `Query.setModel()` (sdk.d.ts 0.3.335) is **not** used.
- Cost: `priorCostUsd` already handles the SDK's cumulative `total_cost_usd` across resumes. The
  first escalated turn misses the prompt cache, because the cache is per model (§15).
- Undo turn (`resumeAt`), fork (`forkSession`), and recovery resumes all use the level that is
  current at launch.

### 3.4 De-escalation and reset

- **No automatic de-escalation** while the entity is open (D14-10): an approved review, a
  successful turn, a user reply, `revise_plan`, Stop/Start and undo all keep the level. The
  existing review-round counters still reset as R2-8 says, but the escalation level does not.
- **Reset to 0** only when the user (a) changes the task's tier (§2.4), (b) clicks **Reset model**
  (`POST /tasks/:tid/escalation/reset`), or (c) for a request planner, rejects the proposal or
  chooses Retry planning, which starts a new `plan_epoch`.
- The level stops mattering once the task is `done` or `abandoned`, or the request leaves
  planning. The rows stay for history and usage.

## 4. The 90% bar

- `submit_plan_review` gains a required `confidence` (an integer, 0–100) and
  `confidence_rationale`. Confidence is the reviewer's estimate that **executing this plan as
  written** (these tasks, in this order, on the assigned tiers) delivers every acceptance criterion
  without re-planning.
- **Enforced in the tool:** with `plan_review.min_confidence = B > 0` and `confidence < B`,
  `verdict: 'approve'` is refused with "Your confidence N is below the bar B: submit
  changes_requested with findings that would raise it." `changes_requested` at or above the bar
  is allowed.
- `reviews.confidence` and `reviews.below_bar` are stored. Below the bar, the reviewer must name
  what would raise the number, and that text goes back to the planner's revision prompt.
- **Rounds run out below the bar** (R12-8 `exhausted`). The plan is still proposed and reaches the
  user, flagged:
  - the proposal dock shows "Plan review: 78% — below the 90% bar";
  - the needs-you `approve` detail says "below the bar";
  - `proposals/:id/accept` returns 409 `below_bar_ack_required` unless the body has
    `acknowledgeBelowBar: true`. The UI asks for this with a checkbox in the confirm dialog.
- **Nothing is auto-confirmed** (D14-12). This is already true: `confirm_plan` and
  `accept_proposal` are user-only. M14 adds a machine test that pins it. With M14, Skip plan
  review (R12-7) also produces an "unreviewed" proposal that needs the same acknowledgement.
- **Task plans** use the same bar (D14-13). At stage `plan`, `submit_review` requires
  `confidence`. The same refusal applies. A plan that is still below the bar after its rounds
  reaches `awaiting_plan_confirm` flagged, and `confirm_plan` via `POST /tasks/:tid/events` then
  needs `acknowledgeBelowBar: true`. At stage `changes`, `confidence` is not accepted.
- The plan reviewer runs on Opus by default (§1 layer 4). `min_confidence: 0` turns the bar off.
  Confidence is then optional and only displayed.

## 5. Request verification

### 5.1 When it runs

- A new request status, `verifying`, sits between `active` and `done`. When a task change closes
  the last open task (all tasks are done or abandoned, and at least one is done),
  `deriveRequestStatusFromTasks` returns `verifying` instead of `done` if `RequestContext.verify`
  is true.
- `ProjectService` sets `verify = config.verify.enabled && repo is git && !allSchedule`.
  `allSchedule` is true when every done task has `created_via: 'schedule'`, because recurring jobs
  have no request criteria (D14-17).
- The transition fires the request hook. The orchestrator then enqueues a REQ entry with kind
  `verify` and role `verifier`. REQ `verify` entries go ahead of plain task `start` entries, like
  R12-10.
- **Base readiness.** If `svc.baseBehind()` lists any task of this request (merged on GitHub, not
  yet in the local base), the run waits in state `waiting_base`. The status line says "Waiting for
  you to pull main (TASK-004 merged on GitHub)". The run re-checks on the HEAD-watch and the PR
  poller hooks. Specboard never runs `git fetch` or `git pull` itself.

### 5.2 Steps of a run (`launchVerifier`)

1. **Worktree.** Inside `git.serial`, run `git worktree add --detach
   <home>/worktrees/<project>/<REQ-id>-verify <base tip sha>`. Remove any stale one first (R4-11
   retries). Record `base_commit`. Then run the task preparation (`WorktreeManager.prepare`: the
   copy set and the setup script from the base, m4/D-34). A setup failure gives needs-you `error`
   with **Retry verification** and **Mark done anyway…**.
2. **Tests (server-side, deterministic).** Resolve the commands:
   - use `verify.commands` when it is non-empty;
   - otherwise auto-detect from the worktree: `package.json` `scripts.test` → `npm test`;
     `pyproject.toml`, `pytest.ini` or `setup.cfg` `[tool:pytest]` → `pytest`; `Cargo.toml` →
     `cargo test`; `go.mod` → `go test ./...`;
   - otherwise there are none.

   Run each command in turn with `spawnTool` (no shell) in the worktree, with `sessionEnv()` plus
   `CI=1`. Each has a timeout of `verify.command_timeout_s`, and `killTree` stops it on timeout or
   Stop. Record `{cmd, source: config|detected, exit, timedOut, durationMs, outputTail (last 64
   KB)}`. A failing command does **not** stop the run: every command runs, and then the verifier
   runs.
3. **Verifier agent.** A fresh session: role `verifier`, cwd = the verification worktree, mode
   `edit` under the reviewer policy (read-only; Bash only for `reviewer_bash_allow` plus the
   resolved verify commands), and the model from §1.
   - Its prompt holds the request (original text, assumptions), the **Acceptance criteria**
     parsed into numbered items, the plan, each task (title, acceptance, completion summary,
     merge commit or PR), the command results (capped at 20 KB inline, with
     `read_verification(part)` for the rest), and `base_commit`.
   - It inspects the code and may re-run allowed commands.
   - It calls `submit_verification` exactly once (§12).
   - The verifier is independent, so §0 of M12 applies: it never resumes or forks an author
     session (`assertIndependentReview`).
4. **Verdict** (recorded atomically in the `verifications` row, as R6-1 does):
   - **pass**: the system event `verification_passed` (verifying → done). The request frontmatter
     gets `verification: {result: pass, run, base_commit, at}`. The worktree is removed. The
     status line says "Verified on main @abc1234".
   - **fail**: the request stays `verifying`, and a needs-you `verify` is raised ("Verification
     failed: 2 of 5 criteria not met, `npm test` failed"). The frontmatter gets
     `verification.result: fail`. The worktree is removed (its evidence is stored), and the
     follow-ups are stored as **proposals**. They are not created as tasks.
   - **error**, or no verdict: needs-you `error` with **Retry verification** and **Mark done
     anyway…**.
5. **Every run is recorded:** `verifications` rows (run n, attempt m), and the conversation of the
   REQ entity gets status messages at each step.

### 5.3 User actions while `verifying`

- **Create follow-up tasks**: the user selects some of the proposed follow-ups and may edit
  their title, description and tier. They become `planned` tasks with `created_via: 'verifier'`
  and `plan_first: true` (agent-filed, as D-3 requires for todos). They keep `model` and
  `model_reason` from the verifier (`model_set_by: 'verifier'`). `tasks_changed` moves the request
  back to `active`. When those tasks close, a new run starts (n+1).
- **Re-run verification**: a new run, for example after the user fixed something or pulled.
- **Mark done anyway…** (requires a reason): the user event `override_verification` (verifying →
  done). The frontmatter gets `verification: {result: overridden, reason}`, and an audit message
  is added.
- **Add task** (the existing AddTaskForm) is also allowed. It moves the request back to `active`.
  The current run is marked `superseded`, and its session is stopped.
- **Cancel** is allowed from `verifying`.
- **Stop** (`requests/:rid/stop`) stops the run and raises needs-you `error` with Retry or Mark
  done.

### 5.4 Boundaries

- The verifier never edits code, specs or board files. The policy denies writes, and the worktree
  is thrown away anyway. It never creates tasks or proposals itself: it only submits a verdict.
- Non-git projects, `verify.enabled: false`, all-schedule requests, and requests that were
  already `done` before M14 skip verification (done is direct, as today).

## 6. Plan from spec — deferred (D14-24)

Not in M14. A useful version needs a backlog planner that reads the whole spec, a diff against
existing requests (to avoid duplicates), a multi-request proposal UI, and a way to stage several
requests from one accept. The verification evidence from M14 (which criteria actually hold) makes
"what is missing from the spec" much more reliable, so it should follow M14.

The minimal shape is recorded for M15: a request with `kind: backlog` whose planner outputs up to
10 *draft requests* (title, original text, spec_refs). On accept, each becomes an `intake` request.
Nothing runs automatically.

## 7. Data model and migration 12

**Repo files:** task `model`, `model_reason`, `model_set_by` (§2.1). Request status `verifying`.
Request frontmatter
`verification?: {result: 'pass'|'fail'|'overridden', run: number, base_commit: string|null, at:
string, reason?: string}`, which is absent until the first verdict. `CreatedVia` gains
`'verifier'`.

**Migration 12** (`src/db/db.ts`; one SQL string, as migrations 9–11 are):
```sql
ALTER TABLE sessions ADD COLUMN model TEXT;            -- id passed to the SDK (null = Claude Code default)
ALTER TABLE sessions ADD COLUMN model_tier TEXT;       -- resolved tier after escalation (null = unknown/custom)
ALTER TABLE sessions ADD COLUMN model_source TEXT;     -- §1 source
ALTER TABLE sessions ADD COLUMN escalation_level INTEGER NOT NULL DEFAULT 0;
ALTER TABLE turns ADD COLUMN model TEXT;               -- model the SDK reported (init / result modelUsage)
ALTER TABLE reviews ADD COLUMN confidence INTEGER;     -- 0..100, plan stages only
ALTER TABLE reviews ADD COLUMN below_bar INTEGER NOT NULL DEFAULT 0;
CREATE TABLE model_escalations (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  project_id TEXT NOT NULL,
  entity_id TEXT NOT NULL,
  role TEXT NOT NULL,                 -- implementer | planner
  level INTEGER NOT NULL,             -- level after this row
  from_tier TEXT, to_tier TEXT,
  reason TEXT NOT NULL,               -- failed_turn | changes_requested | user_model_change | user_reset | new_epoch
  state TEXT NOT NULL DEFAULT 'applied', -- pending | applied | declined
  detail TEXT,
  session_id TEXT,
  plan_epoch INTEGER,                 -- planner rows
  created_at TEXT NOT NULL
);
CREATE INDEX model_escalations_entity ON model_escalations(project_id, entity_id, id);
CREATE TABLE verifications (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  project_id TEXT NOT NULL,
  request_id TEXT NOT NULL,
  run INTEGER NOT NULL,               -- 1.. per request
  attempt INTEGER NOT NULL DEFAULT 1, -- restarts of the same run (crash recovery)
  state TEXT NOT NULL,                -- waiting_base | queued | preparing | testing | reviewing |
                                      -- passed | failed | error | superseded | overridden
  base_commit TEXT,
  worktree TEXT,
  commands TEXT NOT NULL DEFAULT '[]',   -- [{cmd, source}]
  results TEXT,                          -- [{cmd, exit, timedOut, durationMs, outputTail}]
  verdict TEXT,                          -- pass | fail
  summary TEXT,
  criteria TEXT,                         -- [{index, text, status, evidence}]
  followups TEXT,                        -- [{title, description, acceptance, model, model_reason, created_task?}]
  session_id TEXT,
  decided_by TEXT,                       -- agent | user
  override_reason TEXT,
  error TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  UNIQUE (project_id, request_id, run)
);
```
- The **current level** of an entity and role is the `level` of its latest row whose state is
  `applied`. A `pending` row is applied at the next launch. A `user_reset` or `new_epoch` row has
  level 0.
- `NeedsYouReason` gains `'verify'`. `QueueKind` gains `'verify'`. `AgentRole` gains `'verifier'`.
- R13-8 (project removal) also deletes `model_escalations` and `verifications`. The project cleanup
  (m9) lists stale `<REQ>-verify` worktrees.
- A migration test (v11 → v12) checks that existing rows keep their values and that the new
  columns default as listed.

## 8. Project config (`board/config.yml`)

A missing key means its default (R12-9 style). `DEFAULT_CONFIG` and the init template write every
key explicitly. `parseConfig` validates as follows (each violation is a `ModelError` with the
path).

| Key | Default | Validation |
|---|---|---|
| `models.per_task` | `true` | boolean |
| `models.default` | `null` | `haiku\|sonnet\|opus\|null` |
| `models.max_tier` | `opus` | `haiku\|sonnet\|opus` |
| `models.roles.{clarifier,planner,implementer,reviewer,plan_reviewer,verifier}` | all `null` | tier or null. An unknown role key is an error |
| `escalation.on_error` | `true` | boolean |
| `escalation.after_changes_requested` | `2` | integer 0–5 (0 = off) |
| `plan_review.min_confidence` | `90` | integer 0–100 (0 = no bar). Existing `rounds` and `tasks` are unchanged |
| `verify.enabled` | `true` | boolean |
| `verify.commands` | `[]` (auto-detect) | array of at most 5 strings, each non-empty, ≤ 300 chars, no shell operators (`; \| & < > \` $(` or newlines; same rule as `reviewer_bash_allow`), split on whitespace into argv |
| `verify.command_timeout_s` | `900` | integer 30–7200 |

- `models.default` and `models.max_tier`: if `default > max_tier`, validation **errors**
  ("models.default is above models.max_tier").
- `verify.commands` come from the repository, so they have the same trust as `setup.sh` (they are
  read from the board config in the user's checkout, which only Specboard writes). README and
  Settings say so.
- `PATCH /api/projects/:pid` writes these keys through `ProjectService` (a board commit), as
  `planReview` does today.

## 9. Global settings (DB `settings`)

| Key | Default | Validation |
|---|---|---|
| `model_tiers` | `{haiku:'haiku', sonnet:'sonnet', opus:'opus'}` | object with exactly these three keys; each value matches the existing model-name regex and is non-empty |
| `model_verifier` | `null` | model name or null (added to `MODEL_ROLE_KEYS`) |

`model`, `model_clarifier`, `model_planner`, `model_implementer`, `model_reviewer` and
`model_plan_reviewer` are unchanged. They take their new positions in the §1 precedence (layers 3
and 6).

## 10. State machine (`src/state/machine.ts`)

**Request** (`REQUEST_STATUSES` gains `verifying` after `active`):

| Event | From | Who | To / guard |
|---|---|---|---|
| `tasks_changed` | active, verifying, done, cancelled | system | `deriveRequestStatusFromTasks(current, statuses, verify)` (below) |
| `verification_passed` *(new)* | verifying | system | done |
| `override_verification {reason}` *(new)* | verifying | user | done. The reason must be non-empty |
| `cancel` | + verifying | user | cancelled |

`deriveRequestStatusFromTasks(current, statuses, verify = false)`:
- if current is not active, verifying or done → current;
- if not every task is closed, or none is done → `active`;
- if current is `done` → `done` (an unrelated change does not re-verify);
- if current is `verifying` → `verifying`;
- otherwise (active) → `verify ? 'verifying' : 'done'`.

`RequestContext` gains `verify?: boolean`. Its default is false, so M1 behaviour and tests are
unchanged.
- `requestColumn('verifying') = 'review'`: the request card shows in its row's Review column.
- `allowedRequestEvents` probes the new events.
- Every caller that checks `request.status === 'done'` or `'active'` is reviewed as part of the
  build. These include `addTask` (allowed on `verifying`), auto pickup (no open tasks, so no
  effect), request worktree cleanup (on done, not on verifying), and validate (accepts the status).

**Task**: no new states.
- `confirm_plan` keeps `who: ['user']`. The below-bar acknowledgement is checked in
  `ProjectService.taskEvent`, not in the machine, because it is a UI contract and not a lifecycle
  rule.
- New invariant test: no request or task transition reachable by `system` or `agent` fires
  `confirm_plan`, `accept_proposal`, `override_verification` or `merged` (the base branch).

## 11. Orchestrator flow (summary of the changes)

- **Launch.** Every launch path (`launch`, `launchRequest`, `launchPlanReviewer`,
  `launchReviewer`, `launchVerifier`) calls `resolveModel`. It records `model`, `model_tier`,
  `model_source` and `escalation_level` on the new session row, marks a `pending` escalation as
  `applied`, and passes `model`.
- The runner reports the model the SDK actually used. It reads the `init` message's `model` into
  `turns.model`, and when `modelUsage` lists several models, the one with the most output tokens.
- **`onTurnEnd`.**
  - An author turn with `isError && errorKind === 'agent'` → `escalateOnFailure` (a pending row)
    before the existing error path. The error message gets a retry payload of
    `{retry, escalateTo}`.
  - Failed-attempt cases that are not errors (no plan; no `finish_planning`) do the same in their
    existing needs-you paths.
- **`applyVerdict` (tasks) and `applyPlanVerdict` (requests).** After recording a
  `changes_requested` verdict and before enqueueing the revision, call
  `escalateOnChangesRequested` (an applied row when the count reaches K).
  - A plan-stage verdict with `below_bar` that is `exhausted` → `completeRounds` adds the flag to
    the needs-you detail and the status line.
  - A request plan → `proposeFromStaged` records `below_bar` on the proposal link (in the
    `reviews` row) for the accept check.
- **Request hook.** `onRequestEvent` / `onTaskEvent` with the request now `verifying` →
  `startVerification(svc, rid)`: insert a run (`queued`, or `waiting_base`) and enqueue `verify`.
  A request leaving `verifying` for `active` or `cancelled` → mark the open run `superseded`, stop
  a live verifier (`interruptLive`), and remove the worktree.
- `launch()` sends a REQ entry to `launchVerifier` when `kind === 'verify'` (before the
  `review`/`reviewer` check).
- **Slots.** A verification holds one agent slot from `preparing` to its verdict, including the
  test commands, because they use the same machine. `runningCount()` counts a run in `testing`.
- **`requestRoleFor`** returns `'verifier'` while the request is `verifying` with an open run.
  Retry and Stop route by this.

## 12. Prompts and MCP tools (in-process `createSdkMcpServer`, Zod raw shapes)

**`create_task`** (planner) gains:
```ts
model: z.enum(['haiku', 'sonnet', 'opus']).optional()
  .describe('model tier for this task: haiku = small mechanical, sonnet = normal, opus = design-heavy or risky'),
model_reason: z.string().max(200).optional().describe('one line: why this tier'),
```
(Both are required at runtime when `models.per_task` is true. A tier above `max_tier` is clamped,
and the result text says so.)

**`set_task_model`** (planner; new):
```ts
{ task: z.string().regex(/^TASK-\d+$/), model: z.enum(['haiku','sonnet','opus']), model_reason: z.string().min(1).max(200) }
```

**`submit_plan_review`** (request plan reviewer) gains:
```ts
confidence: z.number().int().min(0).max(100)
  .describe('estimated % likelihood the plan succeeds as written, on the assigned models'),
confidence_rationale: z.string().min(1).max(1000),
// findings[].area enum gains 'models'
```
- When the bar is on, `confidence` is required at runtime. The bar refusal is in §4.
- The result text echoes the outcome: "below the bar → changes requested".

**`submit_review`** (task reviewer) gains `confidence: z.number().int().min(0).max(100).optional()`
and `confidence_rationale: z.string().max(1000).optional()`. Both are required at stage `plan`
when the bar is on, and refused at stage `changes`.

**`read_verification`** (verifier; new, read-only, paged):
```ts
{ part: z.enum(['overview', 'tasks', 'results', 'output']).default('overview'),
  command: z.number().int().min(1).optional(), page: z.number().int().min(1).default(1) }
```

**`submit_verification`** (verifier; new; one per session; gated to the current session, a
`verifying` request, and run state `reviewing`):
```ts
{
  verdict: z.enum(['pass', 'fail']),
  summary: z.string().min(1).max(4000),
  criteria: z.array(z.object({
    index: z.number().int().min(1),
    status: z.enum(['met', 'not_met', 'unverifiable']),
    evidence: z.string().min(1).max(2000),     // file:line, test name, command output excerpt
  })).min(1).max(30),
  followups: z.array(z.object({
    title: z.string().min(1).max(120),
    description: z.string().min(1).max(4000),
    acceptance: z.string().max(4000).default(''),
    model: z.enum(['haiku', 'sonnet', 'opus']),
    model_reason: z.string().min(1).max(200),
  })).max(6).default([]),
}
```
Server rules (each is a ToolError with the reason):
- the `criteria` indices are exactly 1..n, where n is the parsed criteria count (a section with no
  list items counts as one criterion);
- `pass` is refused if any command failed or timed out, or if any criterion is `not_met`;
- `fail` requires at least one `not_met` criterion or failed command, **and** at least one
  follow-up;
- `unverifiable` criteria are allowed with `pass`, and the UI lists them.

**Prompts.** `PLANNER_ROLE` step 4b (§2.2). `PLAN_REVIEWER_ROLE` gets the tiers check and the
confidence instruction:
> Estimate the likelihood (0–100) that executing this plan as written delivers every acceptance
> criterion without re-planning. Below {B} you must request changes, and your findings must say
> what would raise it.

The task reviewer's plan-stage text gets the same instruction.

New `VERIFIER_ROLE` (literal intent):
> Role: verifier. You independently check a finished request on the base branch. You cannot
> modify anything. For each numbered acceptance criterion, find evidence in the code and in the
> test results (file:line, test names, output). Judge `met` only with evidence. A failing test
> command means the verdict is fail. On fail, propose small follow-up tasks (with a tier and a
> reason) that would close the gaps. Call submit_verification once, then end your turn.

**Tool audience.** `set_task_model` is for the planner. `read_verification` and
`submit_verification` are for the verifier, which also gets `spec_index`, `read_spec` and
`report_status`, but never `ask_user`. A failed run goes to the user through needs-you instead
(D14-19).

## 13. API routes (user token, JSON, Origin rules as usual)

| Route | Body → response |
|---|---|
| `POST /api/projects/:pid/tasks/:tid/model` | `{tier: 'haiku'\|'sonnet'\|'opus'\|null}` → TaskView. Allowed in any non-terminal status; resets escalation (§3.4). 409 `not_editable` for done or abandoned |
| `POST /api/projects/:pid/tasks/:tid/escalation/reset` | `{}` → `{level: 0}` |
| `POST /api/projects/:pid/tasks/:tid/restart`, `.../requests/:rid/retry` | gain `{escalate?: boolean}` (default true). false declines the pending step |
| `POST /api/projects/:pid/tasks/:tid/events` | gains `acknowledgeBelowBar?: boolean`, checked for `confirm_plan` (409 `below_bar_ack_required`) |
| `POST /api/projects/:pid/proposals/:id/accept` | gains `acknowledgeBelowBar?: boolean` (409 `below_bar_ack_required`; this also applies to plans whose review was skipped) |
| `POST /api/projects/:pid/tasks` | gains optional `model` |
| `GET /api/projects/:pid/requests/:rid/verification` | → `{state, runs: VerificationView[]}` |
| `POST /api/projects/:pid/requests/:rid/verification/retry` | starts a new run (409 unless `verifying` and no run is open) |
| `POST /api/projects/:pid/requests/:rid/verification/override` | `{reason}` → user `override_verification` |
| `POST /api/projects/:pid/requests/:rid/verification/followups` | `{run, items: [{index, title?, description?, acceptance?, model?}]}` → `{created: TASK-id[]}`. This is idempotent per index: `followups[i].created_task` is recorded, and a second call for the same index returns the existing id |
| `PATCH /api/projects/:pid` | gains `models`, `escalation`, `verify`, `planReview.minConfidence` |
| `PATCH /api/settings` | gains `model_tiers` and `model_verifier` |
| `GET /api/usage` | the report gains `byModel: {model, tier, costUsd, tokens…}[]` |

**Snapshot (`TaskView`)** gains:
`model: {tier, reason, setBy} | null` and
`effectiveModel: {tier, id, source, level, pending: boolean, clamped: boolean}`. These are computed
with one query of the latest escalation rows per project.
**`RequestView`** gains `verification: {state, run, failedCriteria, commandsFailed} | null` and
`planConfidence: {value, bar, belowBar} | null`.

## 14. UI (designed against the current component structure; the restyle changes only styling)

- **`Dock.tsx` `RequestDetail`, draft task list.**
  - Each draft row gets a tier chip (Haiku, Sonnet or Opus) with the reason as tooltip and a
    small select to change it (`api.setTaskModel`).
  - A summary line above the list: "Models: 2 × Haiku · 3 × Sonnet · 1 × Opus".
  - A clamped tier shows "capped".
- **`Proposal.tsx` `PlanReviewSection`.**
  - A confidence meter, reusing the `ConfidenceMeter` from Dock.tsx, with the bar marked
    ("82% — bar 90%").
  - A below-bar banner: "The reviewer rates this plan below the bar".
  - Findings in area `models` are grouped like the other areas, with task targets linked.
  - Accept opens `askConfirmChoice` with a required checkbox ("I accept a plan rated 82%, below
    the 90% bar") when the plan is below the bar or unreviewed.
- **`Dock.tsx` `TaskDetail`.**
  - A header chip with the effective model ("Sonnet", or "Opus ↑2" after escalation, with the
    reason as tooltip) and a Reset model action when the level is above 0.
  - The **Plan** tab shows "Implements on: Sonnet — <reason>" with a Change select next to
    **Confirm**. A below-bar plan asks for the acknowledgement checkbox on Confirm.
  - The **Usage** tab (`UsageTable`) gets a Model column per turn.
  - Error messages (`Message` with `retry`) show "Retry on Opus" and "Retry without escalating".
- **`Review.tsx` `ReviewRounds`.** Each plan round shows its confidence. Escalation steps appear
  in the timeline.
- **`Dock.tsx` `RequestDetail`, new Verification section** (shown from `verifying` on, collapsed
  after done):
  - run n with its state;
  - base commit;
  - a command table (command, source, exit, duration, expandable output tail);
  - a criteria table (met, not met or unverifiable, with evidence);
  - the follow-up list with checkboxes and inline edit, plus **Create selected tasks**;
  - **Re-run verification** and **Mark done anyway…** (a reason dialog).
- **`Board.tsx`.**
  - `requestCard` notes: "Verifying on main…", "Waiting for you to pull main", "Verification
    failed — needs you" (amber rail through `cardRail`).
  - A task card shows a tier chip when the tier is not inherited, and an ↑ marker when escalated.
- **`needs-you.ts`.** The `verify` reason is labelled "Verification failed". `J` order is
  unchanged.
- **`App.tsx` `SettingsView` and `SettingsExtra.tsx` `PlanReviewSection`** become a "Models &
  quality" section:
  - global: the tier → id map and the per-role ids, with the verifier added, and placeholder
    text showing the effective layer (for example "Opus (built-in)" for the plan reviewer);
  - per project: per-task tiers on or off, default tier, max tier, escalation toggles and K, the
    bar, verification on or off, commands (one per line, "empty = auto-detect"), and the
    timeout.
- **`UsageView.tsx`.** A "By model" table, and the request usage line splits plan review and
  verification cost.
- **`App.tsx` `NewRequestDialog`** (task mode) and **`AddTaskForm`**: a Model select (Inherit,
  Haiku, Sonnet, Opus).
- **`api.ts`**: types and calls for every §13 route.

## 15. Cost and usage-limit implications

- **Direction.**
  - Haiku tasks cost less than today's all-Sonnet setup.
  - Opus tasks, the Opus plan reviewer and escalations cost more.
  - Verification adds one session per request, plus test runtime, which uses no tokens.
  - Cost is the SDK's `total_cost_usd`, as recorded today. Specboard never estimates prices.
- **Per request, compared with M13 (bounded).**
  - Plan review: at most `plan_review.rounds` (2) Opus sessions, which used to run on the
    default model.
  - Verification: at least one verifier session per run.
  - Escalation: at most two tier steps per task (Haiku → Opus). A step happens only after a real
    failure or K rejected revisions.
  - Every escalation is visible on the card, in the conversation, and in Usage by model.
- **Prompt cache.** A resumed session on a new model starts with a cold cache. The first
  escalated turn pays full input price for the whole transcript. This is accepted because
  escalation is rare. The Usage tab shows the cache-write spike.
- **Plan limits (M8).**
  - On subscription plans, Opus may drain a separate or faster weekly window.
  - Rate-limit and plan-limit rejections are `infra` errors. They never escalate, so they never
    chain into more Opus use.
  - The error card shows the window's reset time when the SDK reports it (`rate_limits`), plus
    Retry without escalating.
  - `models.max_tier: sonnet` is the project switch for "no Opus at all". It caps planner tiers,
    escalation, and the built-in Opus plan reviewer.
- **Slots.** Verification and plan review compete with tasks for `max_agents`. REQ `review` and
  `verify` entries go first (R12-10), so a request finishes before new tasks start.

## 16. Crash recovery (mid-verification and mid-escalation)

The `recover()` additions follow the R6-1 and R12-2 patterns:
- **Verifier session interrupted with a verdict recorded** → apply it (deferred if off base).
- **Run in state `reviewing` without a verdict**:
  - if the results are stored and the worktree exists at `base_commit` (HEAD check) → enqueue
    `verify` (recovery) with `attempt + 1`. A fresh verifier session runs with the **stored**
    results, and the message says "Specboard restarted during verification; the verifier starts
    again."
  - if the worktree is missing or at another commit → recreate it at `base_commit` (worktree add
    and prepare), keep the stored results, then go on as above.
- **Run in `queued`, `preparing` or `testing`** → remove the worktree (R4-11 retries; the test
  processes died with the server or are killed by `killTree` at shutdown), reset the state to
  `queued` with `attempt + 1`, and enqueue. Partial command results are discarded and all commands
  run again.
- **Run in `waiting_base`** → stays as it is, and is re-checked on the next HEAD or poll event.
- **Request no longer `verifying`** (changed while the server was down) → mark the run
  `superseded` and remove the worktree.
- **Request `verifying` with no open run and no open needs-you `error` or `verify`** (a crash
  between `tasks_changed` and the insert) → start run n+1.
- **Loop guard.** `attempt > 3` for one run → needs-you `error` "Verification keeps getting
  interrupted" with Retry or Mark done. There is no further automatic restart.
- **Worktree removal fails** (Windows locks from a surviving process) → needs-you `error` naming
  the path, with Retry.
- **Escalation.**
  - A `pending` row survives restarts, and the next launch applies it.
  - Recovery resumes (`kind: 'resume'`) re-resolve the model with the current level.
  - A changes-requested step is written in the same synchronous unit that records the verdict
    (R6-1). A crash between the verdict and the revision launch therefore keeps the step, and
    `resumeRound` launches the revision on the escalated tier.
- **Board writes** (`verifying → done`, frontmatter `verification`) are synchronous
  `ProjectService` mutators. Off base, they are deferred with `svc.defer`, as verdicts are today.

## 17. Tests

**Unit**
- `resolveModel`: a table test over all 7 layers, with role and plan-review variants; clamp only
  on layers 1, 4 and escalation; custom ids never escalate; a layer-7 base counts as sonnet;
  subtask inheritance.
- `tierOf`; `parseConfig` for every new key (defaults, missing key, invalid values,
  `default > max_tier`); `serializeConfig` round-trip; `validateSettingsPatch` for `model_tiers`.
- Task file round-trip with and without the `model` fields; `validate` warnings.
- Machine: `deriveRequestStatusFromTasks` with `verify` (active → verifying → done; done stays
  done; verifying → active on a new open task; cancel from verifying); `verification_passed`
  system-only; `override_verification` user-only with a reason; the invariant test from §10.
- Runner: `errorKind` classification (fixtures for auth, 429, 529, overloaded, network, a turn
  with no assistant message, `error_max_turns` with output); `opts.model` used as given (null =
  no `--model`); `turns.model` from `init` and `modelUsage`.
- Migration v11 → v12.

**Tool handlers**
- `create_task` requires the tier when `per_task` is on and ignores it when off; clamping; and
  `set_task_model` gating.
- `submit_plan_review`: an approval below the bar is refused; changes requested above the bar is
  allowed; the confidence is stored.
- `submit_review`: `confidence` at plan versus changes stage.
- `submit_verification`: index coverage; pass refused with a failed command or a `not_met`; fail
  requires a follow-up; one verdict per session; gating.

**Orchestrator (fake runner)**
- Planner tiers → the task files carry them → the implementer launch gets
  `model_tiers[tier]`.
- A user change resets escalation.
- Two changes-requested verdicts → the revision launches on the next tier. A third does not
  escalate past Opus.
- An agent-error turn → a pending step → Retry uses it; Retry without escalating declines it.
- An infra error does not escalate.
- Exhausted below-bar plan review → proposal flagged → accept without the acknowledgement 409,
  with it OK. Task plan below bar → confirm needs the acknowledgement.
- Verification:
  - the last task merged → verifying → commands run (a fake `spawnTool`) → verifier pass → done;
  - fail → needs-you `verify` → create follow-ups → active → those close → run 2 → pass;
  - override with a reason; re-run;
  - base behind → `waiting_base` → pull → runs;
  - add task during a run → superseded and the session stopped;
  - setup failure; verifier error; non-git, disabled and all-schedule requests skip.
- Recovery: each §16 case, including `attempt > 3` and a pending escalation across a restart.
- Independence: the verifier session never resumes or forks an author session. The verifier
  policy denies Write, Edit and non-allowlisted Bash.

**API and UI**
- §13 routes: validation, 409 codes, and follow-up idempotence.
- Component tests: tier chips and select in the draft list; the confidence meter and the
  below-bar acknowledgement; the effective-model chip and Reset; the Verification section
  (commands, criteria, follow-ups); the Settings "Models & quality" section; Usage by model; the
  `verifying` request card.

**Live tests against real Claude** (opt-in, `SPECBOARD_LIVE=1`, cheapest tiers where possible):
1. **Resume with a different model.** Start an implementer session on `haiku`, end the turn,
   resume the same Claude session with `model: sonnet`. Check that the conversation continues
   (the agent recalls an earlier fact), that `init` reports the new model, and that the per-turn
   cost delta stays non-negative. This is the key SDK assumption behind §3.3. If it fails, the
   fallback is a fresh session with a recap (`NOTE_FRESH`), and the contract must be updated.
2. **Planner tiers and the Opus plan reviewer with confidence.** Use a two-task request on a tiny
   repo. Assert that every draft has a tier and a reason, that the reviewer session ran on the
   opus id, that `confidence` was submitted, and that an approval below the bar is refused when
   forced (`min_confidence: 100`).
3. **Verifier pass.** Use the demo repo with REQ-001-like criteria and `npm test` → pass with
   evidence per criterion.
4. **Verifier fail.** Add a criterion that the code does not meet → fail, `not_met` with evidence,
   and at least one follow-up with a tier. No file in the worktree or the checkout changes.

Live runs 1, 3 and 4 use Haiku and Sonnet. Run 2 needs Opus once.

## 18. Docs

- README and the manual get the following:
  - "Models & escalation": tiers, the precedence table, reset, cost;
  - "The 90% bar";
  - "Verification": what runs, the commands and their trust level, override, follow-ups.
- The Settings help text points there. HANDOVER is updated at the end of the milestone.

## Decisions (D14-n) — binding for M14; to be followed by an independent review (R14-n)

- **D14-1 Tiers in repo files, ids in global settings.** Task files and config store
  `haiku|sonnet|opus`. The machine maps tiers to ids with `model_tiers`. This keeps repos portable
  and follows Claude Code's aliases by default.
- **D14-2 One resolver in the orchestrator.** `resolveModel` decides. The runner obeys
  `opts.model`. The old "settings beat the start option" order in `sessionModel` is removed.
- **D14-3 Precedence (§1), most specific first.** Task tier > project role > global role >
  built-in role default > project default > global default > Claude Code default. The built-in
  Opus plan reviewer sits above the general defaults, so Darret's global `sonnet` does not
  silently downgrade it. The M12 `model_reviewer` fallback for plan reviews is dropped.
- **D14-4 `max_tier` caps only what Specboard chose** (planner tiers, built-in defaults,
  escalation), never an explicit user override.
- **D14-5 Only author roles escalate** (implementer, planner). Reviewers, plan reviewers and the
  verifier keep a stable model, so judgements stay comparable across rounds.
- **D14-6 Infrastructure failures never escalate.** This covers auth, limits, overload, network,
  resume, setup, commit, stop and restart. The runner classifies them with `errorKind`. A turn
  with no assistant output counts as infrastructure.
- **D14-7 No automatic retry on failure.** A failed attempt records a pending step, and the user's
  Retry applies it, with "Retry without escalating" as the alternative. Revisions after changes
  requested are already automatic, so their step applies at once.
- **D14-8 The model changes only at launch.** A live process keeps its model (no `setModel`), and
  each session row has exactly one model. Escalation and user changes apply at the next launch,
  through the existing release-and-resume stop points.
- **D14-9 The clarifier does not escalate**, and has no per-request tier. Its work is
  conversational and cheap. A project or global role override covers it.
- **D14-10 No automatic de-escalation.** Only the user resets: a tier change, Reset model, or a
  new plan epoch. This avoids flapping and keeps one tier for the context of a session.
- **D14-11 Counting changes requested.** The K-th `changes_requested` since the last escalation
  event escalates (default K = 2). It counts across both task stages, and per plan epoch for
  requests. An approval does not reset the count.
- **D14-12 Below the bar reaches the user flagged and needs an explicit acknowledgement.** Accept
  or Confirm need `acknowledgeBelowBar`. The same applies to plans whose review was skipped.
  Nothing is auto-confirmed, and a machine test pins it.
- **D14-13 The bar also applies to task plan reviews** (stage plan, same `min_confidence`), so
  "every plan is held to 90%" means the same thing at both levels. The changes stage has no
  confidence score.
- **D14-14 The bar is enforced in the tool.** An approval below the bar is refused at submission
  time, so a verdict that breaks the rule is never stored.
- **D14-15 A new request status `verifying`** (between active and done, shown in the Review
  column), not a hidden DB flag, so the repo record says the request is not done yet.
- **D14-16 Tests run server-side, and the agent judges.** Specboard runs the commands
  deterministically and stores exit codes and output. The verifier cannot pass over a failed
  command or a `not_met` criterion.
- **D14-17 Verification skips** non-git projects, `verify.enabled: false`, requests whose done
  tasks are all schedule runs, and requests already done before M14.
- **D14-18 A fresh detached worktree at the base tip for each run**, prepared like a task
  worktree (copy set and setup script), and removed after the verdict (the evidence is stored).
  When a GitHub-merged task is missing from the local base, the run waits for the user's pull.
  Specboard never fetches.
- **D14-19 The verifier only proposes.** Follow-ups are stored suggestions. The user creates them
  (as plan-first `created_via: verifier` tasks with the suggested tier) or overrides with a reason.
  The verifier has no `ask_user`.
- **D14-20 Auto-detect test commands when `verify.commands` is empty** (npm, pytest, cargo, go),
  marked "detected" in the evidence. With none found, the verifier judges the criteria alone, and
  the UI flags "no tests ran".
- **D14-21 Verification holds an agent slot through its test phase** and goes before task starts
  (like R12-10).
- **D14-22 Planner revision tool `set_task_model`** is narrow on purpose (model fields only). A
  general `update_task` is out of scope.
- **D14-23 Live test 1 (resume with another model) gates the build of §3.3.** If the SDK cannot
  resume across models, escalation falls back to a fresh session with a recap, and this contract
  gets an R14 amendment before implementation continues.
- **D14-24 Plan from spec is deferred to M15** (reasons and the minimal shape are in §6).
- **D14-25 Defaults are on for existing projects** (a missing key means on): per-task tiers,
  escalation (K = 2), the 90% bar, and verification. This matches the M12 R12-9 choice that the
  user wants every plan held to these rules. `max_tier: sonnet` or `verify.enabled: false` opts
  out per project.

---

## Independent review decisions (binding; these override the sections above)

- **R14-1 Escalation counting.** K counts only changes-requested verdicts that are followed by a revision launch. The default is K=1. The planner escalates only on changes requested within an epoch, never on a failed attempt. When the configured rounds can never reach K, Settings shows escalation as "inactive".
- **R14-2 Resume with a model.** A resume always passes an explicit model id, never null: the resolved tier, else the previous session row's model, else `model_tiers.sonnet`. Live test 1 asserts that `init.model` equals the requested model. It also records what happens when a resume omits the model after an Opus session, with a history that includes tool use and a denied ExitPlanMode. Fallback: call `Query.setModel()` before the first prompt, not a fresh session.
- **R14-3 Test runner.** Use the `spawnLogged` pattern: piped output, `killTree` on timeout, and a per-worktree PID registry that `removeWorktree`, `killSetup` and `shutdown()` kill. Never kill a PID that was stored before a restart. Each attempt gets its own path, `<REQ>-verify-<run>-<attempt>`. Recovery never reuses or force-removes an old path; stale paths are listed by the m9 cleanup. The verify worktree has its own key and never overwrites the request's `worktrees` row or its setup state.
- **R14-4 Test commands.** Only `verify.commands` are binding. A failed auto-detected command is evidence, flagged "may be environment"; it neither blocks a pass nor forces a fail. Skip detection when the dependency folder is missing after prepare, and show a note.
- **R14-5 Error classification.** Infra errors come from the SDK's structured fields: error codes such as rate_limit, overloaded, server_error, authentication_failed, billing_error, model_not_found and invalid_request; a rejected `rate_limit_event`; `resume_failed`; or a turn with no assistant message, checked per turn. A regex is only a fallback, and only over `result.errors[]`. `model_not_found` or `invalid_request` on an Opus launch raises needs-you: "Opus unavailable on this account — set max_tier: sonnet". Drop `error_max_turns`.
- **R14-6 Precedence.** A task tier set by the user (`model_set_by: user`) stays at layer 1. A tier set by the planner or the verifier sits below the user's global role settings.
- **R14-7 Verification trigger.** Verification starts from `onTaskEvent` plus the recovery sweep. It runs only when a non-schedule task closed as done after the request was last done, so scheduled runs never re-verify. Update every caller that checks request status for `verifying`: project-service addTask (~1105), scheduler.ts:362, app.ts:361, tools.ts:512, Dock.tsx:869, Outside.tsx:72, App.tsx:477.
- **R14-8 Verifier is read-only.** Add `verifier` to READ_ONLY, to disallowedTools and to the shell branch in policy.ts. Its Bash allowlist is exactly the resolved verify commands plus read-only git. Add a policy test per tool. The docs state that test commands run repo code, contained by the throwaway worktree.
- **R14-9 The bar and the acknowledgement.**
  - Task plans: the review tool still refuses an approval below the bar and the plan is flagged, but there is no 409 and no acknowledgement. Their reviewer keeps the `reviewer` role's model.
  - Request plans: the acknowledgement is needed only for a review below the bar, or for a skipped review that was due.
  - `rounds: 0` or `min_confidence: 0` means no flag and no acknowledgement.
  - With `rounds: 1`, Settings warns that the bar can't trigger a revision.
- **R14-10 Model per turn.** `turns.model` comes from the init message. Usage by model uses per-model deltas with per-model baselines, the same way as `costBaseline`.
- **R14-11 Cost.** The built-in verifier default is Sonnet. A plan-limit error on an Opus session offers "Retry on Sonnet", which declines the step. Settings states that Opus uses the weekly window faster.
- **R14-12 User actions.** "Mark done anyway" while a run is open stops the verifier and marks the run overridden. Recovering a reviewing run whose worktree is missing recreates it on a new path.
- **R14-13 Scope cuts.**
  - Cut `read_verification`: up to 20 KB of output tails go in the prompt.
  - Cut project role overrides (`models.roles.*`).
  - Cut inline editing of follow-ups: create them as proposed and edit them normally.
  - Cut planner failed-attempt escalation.
- **R14-14 Tests.**
  - A Windows test: a held file plus a timeout, and the verify worktree is still removed.
  - Recovery with a locked old path.
  - Classifier fixtures from structured SDK errors, and agent prose containing "403" or "529".
  - A scheduled run on a done request does not verify.
  - A policy test for the verifier role.

## Addendum A — usage-limit pause and automatic resume (binding)

Added at the user's request: work must continue by itself when the Claude usage window resets.

- **A-1 Detection.** A `rate_limit_event` with status `rejected`, or a turn classified as infra `rate_limit` (R14-5), creates one global **limit pause**. Store it in a DB row: window, `resetsAt` (from the event; if missing, now + 30 min, re-probed), `createdAt`. A newer event updates the pause; it never shortens it unless the server says the window has reset.
- **A-2 While paused.** The orchestrator launches nothing: no queue pump, Auto pickup, schedules, reviews or verifications. Explicit user actions are still allowed, after a confirm that says the limit is in effect. The interrupted turn is not an error: the session is marked `waiting_limit`, with status line "Paused — usage limit; resumes at 15:00". No needs-you error is raised, no escalation (R14-5 already says infra never escalates), and no failure count.
- **A-3 Resume.** At `resetsAt` + 2 min, the waiting sessions are re-enqueued in their original order as `resume` with "The usage limit has reset — continue where you left off." They resume the same session id and model. Then the normal queue continues. A timer plus the recovery sweep on server start handle a pause that expired while the server was down or the machine slept. Respect max agents.
- **A-4 Probe.** If the first resumed turn is rejected again, the pause is extended (new `resetsAt`, or +30 min) and only that one session was spent. Never resume all waiting sessions until one turn has succeeded.
- **A-5 Weekly / Opus window.** If the rejected window is the weekly Opus window (or `model_not_found`/billing per R14-5), the pause applies only to Opus launches. With "Retry on Sonnet" (R14-11), waiting Opus sessions can be moved down by the user. Never downgrade automatically.
- **A-6 Setting.** `limits.auto_resume` (global, default true). When false, a limit still pauses launching, but sessions wait for the user ("Resume now").
- **A-7 UI.**
  - A board banner (Warning, amber): "Claude usage limit reached — Specboard paused. Work resumes automatically at 15:00 (in 2h 14m)." It has two actions: **Resume now** and **Don't auto-resume**.
  - Affected cards show "Paused · resumes 15:00".
  - The Usage view shows the pause.
  - A browser notification fires when work resumes (if notifications are on).
- **A-8 Tests.**
  - A pause stops pump, pickup and schedules.
  - The resume fires at `resetsAt` with fake timers.
  - A pause that expired while the server was down resumes on start.
  - A re-rejected probe extends the pause and resumes only one session.
  - A weekly Opus window pauses only Opus launches.
  - `auto_resume: false` waits for the user.
  - Interrupted sessions are not errors and do not escalate.

## Addendum B — Auto confirms reviewed task plans (binding)

The user's request: with Auto on, a task's plan should not wait for the user.

- **B-1 Rule.** When the project's Auto toggle is on and `auto.confirm_plans` is true (default **true**), Specboard confirms a task plan by itself as soon as the task's plan review returns **approved**, at or above `min_confidence` (M14 §bar). The event is `confirm_plan`, with actor `auto`. Implementation continues in the same session, exactly as after a user confirm (orchestrator path at "After a successful confirm_plan").
- **B-2 Still waits for the user** (normal needs-you):
  - the plan review requested changes or was flagged below the bar;
  - no plan review ran (`plan_review.tasks: false` or `rounds: 0`), unless `auto.confirm_unreviewed_plans: true` (default false);
  - the planner asked the user a question;
  - the task was created from the terminal or MCP (`created_via` terminal; terminal todos always plan first and wait);
  - Auto was switched off before the review finished;
  - a usage-limit pause is in effect (Addendum A): confirm after the resume.
- **B-3 Unchanged.** Accepting a request's plan and spec proposal, Merge and Open PR stay manual. Auto never accepts proposals or merges.
- **B-4 State machine.** `confirm_plan` gains actor `auto`: `who: ['user','auto']`. It is allowed only through the orchestrator's guarded path (B-1/B-2 checks inside the project's serial unit). The HTTP API still accepts it only from the user.
- **B-5 Visibility.**
  - Add a conversation and timeline row: "Plan confirmed automatically — Auto is on and the plan review approved it (confidence 94%)."
  - The task keeps its Plan tab.
  - The Auto toggle tooltip reads: "Auto starts planned tasks and confirms task plans the AI plan review approved. You still accept requests and merge."
  - Settings → Board gets the `auto.confirm_plans` switch (and the unreviewed switch), with a short explanation.
- **B-6 Tests.**
  - Auto on plus an approved review: the task proceeds to in_progress without user input, and the row is written.
  - Changes requested, below the bar, no review, a terminal-created task, or Auto turned off mid-review: each waits for the user.
  - The HTTP API rejects `confirm_plan` with actor auto.
  - `auto.confirm_plans: false` keeps today's behaviour.


## Addendum C — withdrawn

Auto-accepting request plans and spec proposals was proposed and withdrawn by the user. B-3 stands: accepting a request's plan and spec proposal, Merge and Open PR always stay with the user.

## Addendum D — readable agent activity in the Conversation tab (binding)

User feedback: the raw tool log (Glob/Read paths, `mcp__specboard__…` names, `node_modules` search results) is noise.

- **D-1 Group exploration.** Consecutive read-only tool calls (Glob, Grep, Read, LS, WebFetch and similar) between two agent messages render as ONE collapsed row with a 16px icon, e.g. "Looked at 4 files · 3 searches (1 failed)". It is a native `<details>`; expanding it shows one line per call: the tool, its target shortened relative to the repo root, and ok or failed. Result bodies are shown only on a second expand, at most 20 lines. Failed calls in the group show an amber "1 failed" in the summary.
- **D-2 Specboard's own tools as sentences.** Calls to the in-process Specboard MCP tools render as plain timeline rows, not tool calls. Examples:
  - record_clarification: "Round 1: 60% sure (needs 90%) — asking more questions"
  - ask_user: "Asked you 3 questions"
  - submit / record plan: "Plan submitted for review"
  - plan review verdicts: "Plan review: changes requested (round 1/2)"
  - task completion: "Finished: <first line of summary>"
  Unknown Specboard tools fall back to a humanised name ("record clarification"), never `mcp__specboard__…`.
- **D-3 Edits and commands stay visible.** Write, Edit and Bash calls stay as individual rows: "Edited src/a.ts (+12 −3)", "Ran npm test — passed / failed". Their output stays collapsed by default.
- **D-4 Paths.** Show paths relative to the repo or worktree root. Never show the absolute home or worktree path when a relative one exists.
- **D-5 Search hygiene in prompts.** The clarifier, planner, plan reviewer, reviewer and verifier prompts (src/agent/roles.ts) gain one rule: do not search or read dependency, build or VCS folders (node_modules, dist, build, .next, .git, vendor, coverage, .venv, target) unless the request is about them; prefer targeted globs such as `src/**/*.ts` over whole-repo patterns. No tool-level blocking.
- **D-6 Raw view.** A small "Show raw activity" toggle on the Conversation tab restores today's full log, for debugging. It is per browser, stored in localStorage with try/catch.
- **D-7 Tests.**
  - A run of Glob/Read calls renders as one summary row with the correct counts and failure count.
  - record_clarification and ask_user render as sentences.
  - No `mcp__specboard__` text in the default view.
  - Absolute paths are relativised.
  - The raw toggle shows the full log.
  - The role prompts contain the search-hygiene rule.

## Addendum E — "Your next step" first, activity hidden by default (binding; amends D)

User feedback: the user has to search through the log to find what they must do next.

- **E-1 Next-step card.** Every request and task detail panel shows a "Your next step" card at the very top, under the title and above the tabs, whenever the item needs the user. It holds the action itself, not a link to it:
  - clarifier questions: the answer form, all questions, with a Send button;
  - plan to confirm: a 3–5 line plan summary, plus Confirm plan / Revise / Open full plan;
  - proposal to accept: the summary, plan review verdict and confidence, plus Accept / Reject / Open proposal;
  - ready for review: the completion summary and change counts, plus Merge (or Mark done) / Open PR / View changes;
  - error or limit pause: what happened in one sentence, plus Retry / Retry on Sonnet / Resume now;
  - verification failed: the failed criteria, plus Create follow-ups / Mark done anyway.

  It uses the amber needs-you surface, so the "needs you" state is never colour-only. When nothing needs the user, the card shows one muted status line instead, e.g. "Agent is working — planning (2m)" or "Waiting for TASK-002".
- **E-2 J / Shift+J land on the card.** Opening an item from needs-you focuses the card's first control.
- **E-3 Conversation shows the dialogue only, by default.** The default view shows agent messages, your messages, questions and answers, and the D-2 milestone sentences. All tool activity is hidden, D-1 groups included. A "Show agent activity (23)" toggle at the top of the tab (count in tabular mono) reveals the D-1/D-3 rows; "Show raw activity" (D-6) sits inside that mode. The choice is remembered per browser.
- **E-4 Board card hint.** A card that needs the user shows its next step in one line, replacing the status line: "Answer 3 questions", "Confirm plan", "Accept plan", "Review & merge", "Fix: usage limit".
- **E-5 Tests.**
  - The next-step card renders for each needs-you kind with working actions, and is the first focusable control.
  - The muted status line shows when nothing is needed.
  - Tool activity is hidden by default and its count is correct.
  - The toggle persists.
  - The board card hint text appears for each kind.
- **E-6 Collapsible sections.** Every section of the request and task detail panels below the next-step card is a native `<details>`/`<summary>` with a chevron icon and a one-line summary when closed: the fields table (Plan first, AI review, Depends on, Spec, Created via, model/tier), the plan, the completion summary and the other request sections, the imported-demo and other info banners, the usage block, earlier review rounds, and long agent messages (over about 12 lines: the first lines plus "Show more").
  - Defaults: collapsed — the fields table, info banners, usage, earlier review rounds; open — the next-step card (never collapsible), the newest agent message, and the current plan while it awaits confirmation.
  - The open or closed state is remembered per browser by section kind, not per item (localStorage, wrapped in try/catch).
  - Tests: the defaults, toggling, persistence, and the next-step card always open.

## Addendum F — concise agent messages (binding)

User request: "set Claude's output mode to concise for the app".

- **F-1 Setting.** Global `agent_style`: `concise` (default) or `normal`. Settings → Models has a two-button control: "Concise: short messages and summaries; the work itself is unchanged."
- **F-2 Prompt block.** When concise, every role's system prompt (clarifier, planner, plan reviewer, implementer, reviewer, verifier) gets one shared block: lead with the outcome; no preamble, restating or narration; bullets over paragraphs; completion summaries at most 5 bullets; clarifier questions one sentence with short options; no pleasantries.
- **F-3 Scope.** Prose messages only. Plans, acceptance criteria, review findings, spec proposals and tool arguments stay complete.
- **F-4 When.** Read at every launch, so new sessions and resumes both follow the current setting.
- **F-5 Tests.** The block is present for each role when concise and absent when normal; the default is concise; the setting validates.

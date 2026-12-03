# Design review 1: decisions

Independent review of `architecture.md`, `m1-contracts.md`, `m2-contracts.md` and `types.ts`
(4 lens reviewers + one skeptic per finding; 53 confirmed, 5 low unverified, 0 refuted).
Each decision below is now binding and reflected in the docs it names. "D-n" ids are referenced
from code comments where useful.

## State model (types.ts, m1-contracts.md)

- **D-1 Draft tasks.** New first task status `draft` (column: clarifying). Planner tasks are born
  `draft`. When the planning proposal is accepted, the system fires `approve` (draft → planned) on
  each. On reject or cancel, ProjectService deletes draft task files and their `request.tasks`
  entries (not a transition). `start` is legal only from `planned`. validate: a non-draft task
  under a request in intake/clarifying/proposed is an error.
- **D-2 Direct tasks.** Request event `activate_direct` (user only): intake → active, recording
  `proposal_skipped: true` + `skip_reason`. Used by the "new task" path and manual tasks.
- **D-3 Provenance.** `created_via: 'user' | 'planner' | 'todo' | 'subtask' | 'schedule'` on tasks
  (replaces the plan-first rule keyed on `created_by`). Only `todo` forces `plan_first: true`.
  `subtask` may have `plan_first: false`; its `parent_task` must be a `lead` task of the same request
  and is set by the server from the caller's session, never from tool arguments.
  `RequestFrontmatter.created_by?: Actor` marks agent-filed requests.
- **D-4 Split AI review.** `ai_review` → `ai_review_plan` and `ai_review_changes`; `ai_review_done` has
  no payload. Guards make exits exclusive: `plan_ready` only if `!needsReview('plan')`,
  `turn_finished` only if `!needsReview('changes')`, where
  `needsReview(stage) = review_rounds > 0 && review_at.includes(stage)`. Round counting lives in the
  orchestrator (DB), not the machine.
- **D-5 System-only runtime events.** `slot_acquired`, `plan_ready`, `turn_finished`,
  `start_ai_review`, `ai_review_done`, `clarified`, `approve`, `pr_merged`, `tasks_changed` are
  system-only. Agents may fire only: request `propose` (planner) and `skip_clarification`
  (clarifier); task `merged` only as a lead merging its own subtask (D-7).
- **D-6 Plan confirmation survives stop.** `plan_confirmed_at: string | null` on tasks, set by
  `confirm_plan`. `slot_acquired` → `planning` iff `plan_first && !plan_confirmed_at`. `stop`
  interrupts, keeps branch/worktree/session for resume.
- **D-7 Merging.** `merged` (into = server-computed target):
  user from `review` for top-level tasks (Merge route only); agent from `review` only when
  `task.parent_task !== null && ctx.callerTaskId === task.parent_task`. Lead `merged` requires every
  subtask done/abandoned (`ctx.subtaskStatuses`). New `pr_merged {into, prNumber, headSha}` (system)
  from any non-terminal status; orchestrator stops any session first and moves to `review` with a
  warning instead when the branch has commits after `headSha` (it simply doesn't fire the event).
- **D-8 Parent request gate.** `TaskContext.requestStatus`; `start` and `slot_acquired` require
  `active`. Request `cancel` cascades in ProjectService: stop sessions, dequeue, abandon open tasks
  (user actor), delete drafts. `cancelled` + `tasks_changed` is a no-op edge.
- **D-9 Errors are runtime state, not a status.** Errored turns don't fire exit events; the task
  keeps its status with a needs-you `error` flag. Messaging a task is an orchestrator action, not a
  transition, in planning / in_progress / ai_review_* (resumes or restarts the turn). `reply`
  remains the only transition for messaging from `review`.
- **D-10 Request flow fixes.** `skip_clarification` legal from intake and clarifying (user, agent,
  system). On `reject_proposal` the caller resets `confidence: null`,
  `clarification_skipped: false` and logs "Rejected: <reason>" in the Clarification log.
- **D-11 Proposal lifecycle.** `transitionProposal`: pending → accepted (`accept`, user),
  pending → rejected (`reject`, user, reason), pending → superseded (`supersede`, system).
  `ProposalFrontmatter.origin_task: EntityId | null` — null = the request's planning proposal
  (`request.proposal`), else a spec-drift proposal from that task. Accepting the planning proposal
  also fires request `accept_proposal` (user) and task `approve` (system); rejecting it fires
  `reject_proposal`. Drift proposals never change request status; their reject reason goes to the
  origin task's session. A newer planning proposal supersedes a pending older one.
- **D-12 create_todo.** No parent → new request in `intake` (`created_by: agent`). Parent request
  or task → task with `created_via: 'todo'` under that request.
- **D-13 Dialog options.** `RequestFrontmatter.task_defaults?` stores the New-request options.
- **D-14 Dependencies.** Satisfied only by `done`. validate warns on a dependency that is abandoned.
- **D-15 Spec paths.** One helper `normalizeSpecPath` (`src/model/specpath.ts`) used by proposals,
  validate, accept (M3) and `read_spec` (M7): rejects empty, backslash, `:`, control chars, leading
  `/`, empty/`.`/`..` segments, case-insensitive `_proposals` first segment, Windows reserved names,
  segments ending in `.` or space; requires `.md`.

## Architecture (architecture.md, m2-contracts.md)

- **D-20 Threat model.** Agents run as the same OS user; nothing they do in a shell is truly
  contained. Guardrails are defence in depth; the server re-verifies everything that matters
  (merge-block diff, branch tips, paths) server-side before acting.
- **D-21 Isolation.** No agent session ever runs with cwd = the user's checkout. Clarifier/planner
  run in a per-request detached worktree of the base branch; implementer/reviewer in the task
  worktree. Commit-per-turn is done by the server's GitService after `turn_end`, not by the agent.
- **D-22 Role tool policy** (enforced by ClaudeAgentRunner via `disallowedTools`, `canUseTool` and a
  PreToolUse hook): clarifier/planner/reviewer read-only (Read, Grep, Glob, read-only Bash allowlist
  for the reviewer, Specboard MCP tools); implementer full tools but writes only inside its worktree
  and never under `spec/` or `board/`, and git ref/config-changing commands are denied.
- **D-23 Plan mode.** `mode: 'plan'` = SDK `permissionMode: 'plan'`; the runner intercepts
  `ExitPlanMode`, emits `{type:'plan'}` and denies it ("submitted for user review; end your turn").
  Only `setMode('edit')` after `confirm_plan` leaves plan mode. Never `bypassPermissions`.
- **D-24 Credentials.** User token in `SPECBOARD_HOME/secret/token`, accepted only on `/api/*`.
  Per-session MCP tokens minted by the server, mapped to `{project, sessionId, entityId, role}`,
  accepted only on `/mcp`, revoked on session close. Terminal MCP tokens map to
  `{kind:'terminal'}` with a limited tool set. Identity is always derived from the token. Agent env
  is scrubbed of Specboard secrets; reads of `secret/` and the DB are denied by the hook.
- **D-25 HTTP hardening.** Canonical origin `http://127.0.0.1:<port>` (localhost → redirect);
  `CSP: default-src 'self'; frame-ancestors 'none'`, `X-Frame-Options: DENY`; state-changing
  requests are never GET, require JSON and either Bearer or an `Origin` equal to the canonical
  origin; cookie `sb_<port>`. Task-events route accepts only user-routable events; Merge and Undo
  get dedicated routes that do the git work and compute `into` server-side.
- **D-26 Single instance & discovery.** `SPECBOARD_HOME/server.json` created exclusively with
  `{pid, port, instanceId, startedAt, version}`; liveness = `/api/health` returning the same
  instanceId. Fixed port (setting, default 4317); busy port with no Specboard → clear error, no
  silent fallback. CLI mutations go through the API when a server is live; otherwise they take the
  lock briefly and run ProjectService in-process.
- **D-27 Checkout guard.** Board writes and commits happen only while the user's checkout is on the
  base branch with no merge/rebase in progress; otherwise mutations fail with `repo_not_on_base`
  (409) and the UI shows a banner. BoardCommitter manages `board/` and `spec/_proposals/`.
- **D-28 Serialization.** ProjectService mutators are synchronous read-modify-write (no await
  inside). GitService runs one promise queue per repo root for every git write.
- **D-29 ask_user is non-blocking.** The tool records the question and returns "posted — end your
  turn"; the session goes idle, the slot frees, needs-you `question` is raised; the answer is sent
  as the next user message (resuming the session if needed).
- **D-30 Turn end with queued messages.** If messages are still queued at `turn_end`, deliver them
  and stay in the current status; exit events fire only when the queue is empty.
- **D-31 Startup recovery.** Mark running sessions/turns interrupted, rebuild queue, resume
  interrupted sessions first (counting against max_agents).
- **D-32 Usage.** `turn_end.usage/costUsd` are per-turn deltas (runner converts cumulative SDK
  numbers). `sessions.request_id` for roll-ups; index on `turns(ended_at)`.
- **D-33 Identity of rows.** Project id = slug with numeric suffix on collision, fixed at
  registration. `root_path` canonicalized (realpath, forward slashes, case-folded on win32).
  `sessions.entity_id` nullable + `origin ('board','adopted')`. Queue is entity-generic: request
  sessions count against `max_agents`.
- **D-34 Windows.** Node ≥ 22.13. All user-configured / npm-shim commands launch through
  `spawnTool` (resolves `.cmd` shims, runs via `cmd.exe /d /s /c` with escaping). Editor/terminal
  settings are argv arrays with a `{path}` element. Setup hook precedence: `setup.ps1` (pwsh, then
  powershell.exe) on Windows if present, else `setup.sh` via Git Bash (never WSL's
  `System32\bash.exe`); setup scripts and `.worktreeinclude` are read from the base branch.
- **D-35 Worktree prep safety.** Copy set from `git ls-files --others --ignored --exclude-standard`
  filtered by `.env*` + `.worktreeinclude`; symlinks never dereferenced; copied paths recorded and
  force-unstaged from per-turn commits.
- **D-36 Untrusted rendering.** All agent/repo text renders as text; the only HTML path is one
  `Markdown` component (raw HTML disabled + DOMPurify, safe link schemes). Fonts bundled locally
  (`@fontsource/*`); the SPA makes no external requests.
- **D-37 Live updates.** SSE events carry incrementing ids; UI refetches on (re)connect;
  `needs_you` events carry `{entityId, reason, detail, count}`.
- **D-38 Schedules.** `rule = {kind, time:'HH:MM', weekday?, tz}`; template includes the request.
  M8 adds `schedule_runs` with `UNIQUE(schedule_id, slot_at)` for exactly-once firing.

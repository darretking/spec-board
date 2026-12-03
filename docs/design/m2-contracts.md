# Milestone 2 contract: server, SQLite runtime state, board UI, fake agent runner

Read first: `docs/design/architecture.md` (binding), `docs/brief.md` §1, §4 (queue), §5, §9.
Mockup to replicate faithfully: `docs/design/mockup/Hybrid.dc.html` (inline styles carry exact
colors, sizes, radii, spacing). M1 modules (`src/model`, `src/state`, `src/init`, `src/validate`)
are done and tested; build on them, do not rewrite them.

Also binding: `docs/design/review-2-decisions.md` (R2-n, overrides older text) and `docs/design/review-1-decisions.md` (the M1 state model was revised per D-1…D-15
before M2 starts).

New dependencies: `fastify`, `@fastify/static`, `preact`, `vite`, `@preact/preset-vite`,
`marked`, `dompurify`, `@fontsource/inter`, `@fontsource/jetbrains-mono`. Use Node's built-in
`node:sqlite` (`DatabaseSync`, Node ≥ 22.13) for the DB.

## 1. Config & paths — `src/config/paths.ts`

`specboardHome()` = `process.env.SPECBOARD_HOME ?? path.join(os.homedir(), '.specboard')`.
`ensureHome()`, `dbPath()`, `tokenPath()`, `worktreesDir(projectSlug)`, `loadOrCreateToken()`.

## 2. DB — `src/db/`

`openDb(file | ':memory:') -> Db` runs migrations (a `schema_version` table; migrations are an
ordered array of SQL strings). Typed accessor functions per table; no ORM. All timestamps ISO
strings. JSON columns stored as TEXT.

Tables (M2 creates all of them; later milestones fill some in):

| table | columns |
|---|---|
| projects | id TEXT PK (slug of the name at registration; `-2`, `-3`… on collision; never recomputed), name (display, refreshed from config), root_path, root_key UNIQUE (canonical path, case-folded on win32 — D-33), auto_pickup INT, created_at |
| settings | scope TEXT ('global' or project id), key TEXT, value TEXT (JSON), PK(scope,key) |
| sessions | id TEXT PK (uuid), project_id, entity_id NULL (TASK-/REQ- id; NULL for adopted outside sessions), request_id NULL, origin ('board','adopted'), role, claude_session_id NULL, status ('starting','running','idle','interrupted','ended','error'), cwd, mode ('plan','edit'), mcp_token NULL, created_at, updated_at |
| turns | id INTEGER PK, session_id, claude_session_id NULL, idx INT, status ('running','done','error','interrupted','undone'), started_at, ended_at NULL, summary NULL, commit_before NULL, commit_after NULL, last_message_id NULL, input_tokens, output_tokens, cache_read_tokens, cache_write_tokens, cost_usd REAL NULL; INDEX(ended_at) |
| messages | id INTEGER PK, project_id, entity_id, session_id NULL, turn_id NULL, role ('user','assistant','tool','system'), kind ('text','tool','tool_result','plan','status','error','setup_log','question','answer'), content TEXT (JSON), delivery NULL ('queued','delivered'), created_at |
| queue | entity_id, project_id, role, kind ('start','resume','answer','restart','request'), enqueued_at, recovery INT default 0, PK(project_id, entity_id) |
| needs_you | id INTEGER PK, project_id, entity_id, reason ('approve','plan','question','proposal','review','error'), detail, raised_at, cleared_at NULL |
| questions | id INTEGER PK, project_id, entity_id, session_id NULL, turn_id NULL, question, options TEXT (JSON array) NULL, status ('open','answered','cancelled'), answer NULL, created_at, answered_at NULL |
| status_lines | entity_id, project_id, text, updated_at, PK(project_id, entity_id) |
| schedules | id INTEGER PK, project_id, template TEXT (JSON: createTask input incl. `request`), rule TEXT (JSON: `{kind:'hourly'|'daily'|'weekdays'|'weekly', time:'HH:MM', weekday?:0-6, tz: IANA}`), next_run_at (UTC ISO, computed in rule.tz), last_run_at NULL, enabled INT |

Settings defaults (global): `port: 4317`, `max_agents: 3`,
`editor_command: ["code","{path}"]`, `terminal_command`: platform default argv (win32
`["wt","-d","{path}"]`, macOS `["open","-a","Terminal","{path}"]`, Linux
`["x-terminal-emulator","--working-directory={path}"]`), `notifications: true`.
Command settings are argv string arrays containing a `{path}` element; PATCH rejects anything else.
They are global DB settings only, never read from repo files.

## 3. Core — `src/core/`

- `EventBus` (`src/server/events.ts` exports the event types; bus in `src/core/bus.ts`): typed
  `emit(event)` / `subscribe(fn) -> unsubscribe`. Events:
  `{type:'board_changed', projectId, entityIds: string[]}`,
  `{type:'message', projectId, entityId, message: MessageView}`,
  `{type:'needs_you', projectId, entityId, reason, detail, count}` (also emitted on clear with
  `reason: null`),
  `{type:'repo_state', projectId, state: 'ok'|'off_base'|'mid_op', branch}`,
  `{type:'agents', running, max}`,
  `{type:'status_line', projectId, entityId, text}`,
  `{type:'projects_changed'}`.
- `ProjectService` (one per registered project; `ProjectRegistry` creates/holds them):
  - `snapshot(): BoardSnapshot` (see API).
  - All mutators are synchronous (D-28) and first check the checkout guard (architecture.md):
    off base → throw `RepoStateError` (`code: 'repo_not_on_base'`), which routes map to 409.
  - `createRequest(actor, {text, title?, taskDefaults?}) -> RequestDoc` — title defaults to the
    first line of text, max 80 chars. Status `intake`. `created_by` = actor when not 'user'.
  - `createTask(actor, {request, title, description, createdVia, plan_first?, lead?, review_rounds?, review_at?, depends_on?, parent_task?}) -> TaskDoc` —
    defaults from the request's `task_defaults`, then project config. Initial status: `draft` if
    the request is intake/clarifying/proposed, `planned` if `active`; refused (`code:
    'request_closed'`) if done/cancelled. `createdVia:'todo'` forces `plan_first:true`. Appends to
    `request.tasks`. In M2 the UI's "Add task" on an intake request first fires
    `activate_direct` (D-2).
  - `taskEvent(actor, taskId, event: TaskEvent, extra?) -> TransitionResult` — builds `TaskContext`
    (dependency, request and subtask statuses; merge target = lead branch or base), calls
    `transitionTask`, on success writes the new status, `updated` and event side-fields
    (`plan_confirmed_at` on confirm_plan), emits `board_changed`, then fires
    `requestEvent(system, parent, tasks_changed)` when the task moved to/from `done`/`abandoned`.
    On failure returns the failure (nothing written).
  - `requestEvent(actor, requestId, event)` — same pattern with `transitionRequest`, plus side
    effects: `reject_proposal` resets confidence/skip fields and logs the reason (D-10);
    `accept_proposal` fires `approve` on draft tasks (D-1); `reject_proposal` and `cancel` delete
    draft tasks; `cancel` stops/dequeues/abandons open tasks via the orchestrator hook (D-8).
  - `appendMessage(...)`, `setStatusLine(entityId, text)`, `raiseNeedsYou(entityId, reason, detail)`,
    `clearNeedsYou(entityId)` (clears all open flags for that entity), `needsYouCount()`.
  - All writes to `board/` go through `BoardRepo` and then `BoardCommitter.touch(paths, summary)`.
- `BoardCommitter` — exactly as in architecture.md "Checkout guard and board commits" (manages
  `board/` and `spec/_proposals/`; injectable `delayMs`, tests use 0 and `flush()`), via
  `GitService`'s per-repo queue.
- `GitService` (`src/git/git.ts`) — `run(root, args)` via `execFile('git', args, {cwd})` queued per
  repo root; helpers `currentBranch`, `repoState(root, base)` (`ok | off_base | mid_op`), `isRepo`.

## 4. Agent runner & orchestrator — `src/agent/`, `src/orchestrator/`

- `src/agent/types.ts` — the `AgentRunner` interface exactly as in architecture.md.
- `src/agent/fake.ts` — `FakeAgentRunner({stepDelayMs = 400, script?})`. A session emits:
  `session` → 2–4 `text`/`tool` events (e.g. "Reading spec/features/auth.md", tool `Read`) →
  in `plan` mode a `plan` event with a short markdown plan → `turn_end` with fake usage
  (e.g. 1200 in / 350 out, costUsd 0.02). `send(text)` while running returns `'delivered'` and
  emits `user_delivered`, and the fake echoes "Noted: <text>" in the next text event. `send`
  when idle starts a new turn. `script` lets tests control exactly what is emitted.
- `src/orchestrator/orchestrator.ts` — `Orchestrator({registry, db, runner, bus, workdir})`,
  following architecture.md "Orchestrator rules":
  - `enqueue(projectId, entityId, role)` after a successful `start` event (the HTTP route calls
    `taskEvent(user,'start')` then `orchestrator.enqueue`). Entity-generic, FIFO by
    `enqueued_at`, recovery entries first, global cap `max_agents` across all projects.
  - When a slot frees: `taskEvent(system, slot_acquired)`; start a session in `plan` mode if the
    task is now `planning`, else `edit`. `cwd`: M2 uses `workdir(projectId, entityId)`, which in M2
    returns a per-entity scratch directory under `SPECBOARD_HOME/worktrees/<project>/<id>` (created
    empty) — never the user's checkout (D-21). M4 replaces it with real worktrees.
  - Pipe `AgentEvent`s → `messages` rows + `message` bus events. `turn_end` handling per the
    architecture "Turn end" rule: queued messages first; `isError` → needs_you 'error', no
    transition; else exit event as `system`: `plan_ready` (needs_you 'plan'), `turn_finished`
    (needs_you 'review') or `start_ai_review` (M6: in M2, with review_rounds > 0 the fake reviewer
    immediately fires `ai_review_done`).
  - `confirm_plan` (user) → `setMode('edit')` and send "Plan confirmed. Implement it." on the
    same session. `revise_plan` → send the feedback in plan mode. `reply` → send text.
  - `sendMessage(projectId, entityId, text)` (R2-11) → session running: `handle.send`, store with
    the returned `delivery`; `review`: `taskEvent(user, reply)` then send; `planned`/`queued`:
    store `queued`, deliver with the first prompt; `awaiting_plan_confirm`: resume in plan mode as
    a question about the plan (no exit event; a new `plan` updates the Plan section);
    planning/in_progress/ai_review_* with no live session: enqueue kind `restart` and send on
    start (no transition, D-9).
  - `stop(entityId)` → interrupt + close, turn `interrupted`; `queuePosition(entityId)`;
    `running()`.
  - Startup recovery exactly as architecture.md (D-31).
  - Emits `agents` events whenever the running count changes.

## 5. HTTP API — `src/server/`

`createServer({home, port?, runner, openBrowser?}) -> {app, url, token, close()}` (Fastify).
JSON everywhere. Errors: `{error: string, code?: string}` with 400/404/409.

| Method & path | Body | Returns |
|---|---|---|
| GET /api/health | | `{ok:true, version, instanceId}` |
| GET /api/projects | | `ProjectSummary[]` = `{id, name, root, autoPickup, needsYou, running}` |
| POST /api/projects | `{path, init?: boolean}` | ProjectSummary (409 if not a Specboard repo and init false; `init:true` runs `initProject`) |
| DELETE /api/projects/:pid | | 204 (unregisters; files untouched) |
| PATCH /api/projects/:pid | `{autoPickup?}` | ProjectSummary |
| GET /api/projects/:pid/board | | `BoardSnapshot` |
| POST /api/projects/:pid/requests | `{text, title?, taskDefaults?: {planFirst, lead, reviewRounds, reviewAt, startNow}}` | RequestView |
| POST /api/projects/:pid/requests/:rid/events | `{event}` — user-routable only: `activate_direct`, `cancel` in M2 (`start_clarifying`/`skip_clarification` added with the clarifier in M5; accept/reject arrive with proposals in M3) | `{ok:true, request}` or 409 `{error, code}`; other types → 400 `event_not_routable` |
| POST /api/projects/:pid/tasks | `{request, title, description, planFirst?, lead?, reviewRounds?, reviewAt?, dependsOn?, startNow?}` | TaskView (`createdVia:'user'`); 409 `request_not_active` unless the request is `active` (R2-4) |
| PATCH /api/projects/:pid/tasks/:tid | `{title?, description?, planFirst?, lead?, reviewRounds?, reviewAt?, dependsOn?}` | TaskView; only while `draft`/`planned` (R2-12) |
| DELETE /api/projects/:pid/tasks/:tid | | 204; only `draft` tasks (R2-4) |
| POST /api/projects/:pid/tasks/:tid/events | `{event}` — user-routable only: `start`, `stop`, `abandon`, `confirm_plan`, `revise_plan` (`reply` happens only via the messages route, R2-11) | `{ok:true, task}` or 409; other types → 400 `event_not_routable` |
| POST /api/projects/:pid/tasks/:tid/messages | `{text}` | `{delivery:'queued'|'delivered'}` |
| GET /api/projects/:pid/entities/:eid/messages | | `MessageView[]` |
| POST /api/projects/:pid/needs-you/:eid/clear | | `{count}` |
| GET /api/settings, PATCH /api/settings | partial settings | settings |
| GET /api/events | | SSE stream (`text/event-stream`), each bus event as `id: <seq>\ndata: <json>\n\n`, heartbeat comment every 15 s |

`BoardSnapshot = {project: ProjectSummary, config: ProjectConfig, requests: RequestView[], tasks: TaskView[], proposals: ProposalSummary[], needsYou: NeedsYouItem[], agents: {running, max}, generatedAt}`

`RequestView = RequestFrontmatter & {sections: Section[], progress: {done, total}, statusLine: string|null, needsYou: reason|null}`

`TaskView = TaskFrontmatter & {sections: Section[], column: Column, statusLine: string|null, queuePosition: number|null, running: boolean, needsYou: reason|null}`

`MessageView = {id, entityId, role, kind, content, delivery, createdAt}`

`NeedsYouItem = {entityId, reason, detail, raisedAt}` (open flags, oldest first — the `J` order).

Task-event route note: `start` → orchestrator.enqueue (kind `start`); `stop` and `abandon` →
orchestrator.stop + dequeue (R2-3); `confirm_plan`/`revise_plan` → orchestrator hooks above. The
actor is derived from the credential (always 'user' on `/api/*`).

`BoardSnapshot` also carries `repoState: {state, branch}` for the off-base banner.

Static: serve `dist/web` at `/` with SPA fallback to `index.html`. Auth and hardening exactly per
architecture.md "Auth and HTTP hardening" (canonical origin, cookie `sb_<port>`, CSP, Origin check
on state-changing requests, JSON only, bearer for CLI).

CLI (R2-14): `specboard request "<text>"` (via the API when a server is live, else in-process
under the lock), `specboard list [--json]` (JSON `{requests: RequestView[], tasks: TaskView[]}`),
`specboard doctor` (git, gh + auth status, claude on PATH + version, Node ≥ 22.13, port free or
owned by Specboard, SPECBOARD_HOME writable, Git Bash found on Windows; exit 1 on any failure).

`specboard start [--port <n>] [--no-open] [--fake]` — single instance and port rules per
architecture.md (D-26: `server.json`, health check with instanceId, no silent port fallback);
registers the cwd as a project if it is a Specboard repo and not yet registered; prints the URL
with token; opens the browser through `spawnTool` (`cmd.exe /d /s /c start "" <url>` on win32,
`open` on macOS, `xdg-open` on Linux) unless `--no-open`. `--fake` uses FakeAgentRunner (the only
runner in M2).

## 6. Web UI — `web/`

Preact + Vite, TypeScript, no CSS framework: plain CSS with variables for the palette
(brief §9). Fonts bundled via `@fontsource/inter` (400/500/600/700) and
`@fontsource/jetbrains-mono` (400/500/600); no external requests (D-36). All agent/repo text is
rendered as text; the single `Markdown` component (marked with HTML disabled + DOMPurify) is the
only HTML path. Build: `vite build` → `dist/web`. `web/tsconfig.json` separate from the server.
Off-base banner when `repoState.state !== 'ok'` ("Your checkout is on <branch>; the board is
read-only until you switch back to <base>").

Visual target: `docs/design/mockup-screenshot.png` (the mockup rendered at 1680×1040 with demo
data). The M2 demo seed (`specboard demo-seed <dir>`, hidden command) recreates that exact data —
REQ-011…015, TASK-028…035, REQ-013's drafts TASK-036…040, PROP-007 with its three spec files — as real repo files in a
"Dream App" git repo, so the first board matches the screenshot.

Layout (match the mockup):
- Left sidebar: logo block, project switcher (select of registered projects + "Add project…"
  dialog taking a path with an "Initialise if needed" checkbox), nav: Board, Spec, Proposals
  (count badge), Requests, Usage, Schedules, Changelog, Settings (non-Board views show a
  "Coming in milestone N" placeholder in M2, except Settings which edits max agents), bottom repo
  status "main · 2 of 3 agents running".
- Header: "Board", summary line ("5 open requests · 11 tasks · updated 2 min ago"), Needs-you
  count pill (Merin's Fire), Auto toggle, filter (All / Needs you / per request), Group selector
  (Request only in M2), **+ New request** (Sauce Piquante).
- Draft tasks are not cards: the request card shows "Plan + N tasks drafted" (R2-13). Header
  summary = open requests · non-draft tasks of open requests · updated <relative time>.
- Swimlanes exactly like the mockup: grid `190px repeat(6, minmax(0,1fr))`, one row per request
  (ID, title, progress bar, status line), request card placement by `requestColumn`, task cards
  by `column`, subtasks nested under their lead card, lane highlight (`#FFF3E3` + inset
  `#FF9408` ring) when the request needs you. Card states: running = Sauce Piquante border +
  note color; needs you = Merin's Fire border, note in Bacchic Burgundy; branch name in a
  `title` tooltip; queue position "Queued #2".
- Drag & drop: only the two drags `canDragTask` allows (import `src/state/machine.ts` into the web
  bundle — it is pure). Dropping sends the mapped event.
- Right dock (closable): Task detail with tabs Conversation (live messages, reply box that works
  while running, "queued"/"delivered" chips), Plan (rendered plan text + Confirm / Revise…),
  Changes / Review / Usage (placeholders until M6/M9 except Usage which shows the task's turn
  usage if the API exposes it — optional in M2). Header actions: Start, Stop, Abandon
  (confirm dialog). Request detail: sections rendered as markdown-ish preformatted text plus
  "Add task" (title/description/options) for manual planning until M5.
- New request dialog: textarea + options (Plan first on, Lead, AI review off/1–5 rounds at
  plan/changes, Repeat placeholder disabled "milestone 8", Start now / Leave in Planned). M2
  creates the request (options are stored for M5).
- Needs-you: count in header, document title `(3) Specboard`, favicon badge (canvas-drawn dot
  with count), `J` opens the next item, browser Notification when hidden (permission asked once,
  on first user click), filter "Needs you". Opening a card clears its flag (POST clear).
- Live: one `EventSource('/api/events')`; on `open` (connect and every reconnect) refetch the
  board and the open conversation; on `board_changed` refetch the board (debounced 150 ms); on
  `message` append to the open conversation; on `needs_you` with a reason, notify (names the card
  and the reason).
- Accessibility: 4.5:1 contrast, keyboard reachable (cards are buttons; Enter opens; arrow keys
  not required), focus rings visible, touch targets ≥ 40px.

## 7. Tests

- `test/db.test.ts`: migrations idempotent, accessors.
- `test/project-service.test.ts`: temp git repo + `initProject`; create request/task; events go
  through the state machine (agent can't confirm plan → 409-equivalent failure, nothing written);
  board commits contain only `board/` paths and leave an unrelated modified file uncommitted.
- `test/orchestrator.test.ts`: with FakeAgentRunner (stepDelayMs 0): cap of 2 with 3 started
  tasks → third queued with position 1 → completes after a slot frees; plan-first goes
  planning → awaiting_plan_confirm (needs_you 'plan') → confirm → in_progress → review;
  mid-run message delivered.
- `test/server.test.ts`: Fastify `inject`: 401 without token; token query sets cookie + redirect;
  foreign Origin rejected; board snapshot shape; task event 409 on invalid transition; SSE route
  emits an event (test with a real listen on port 0 and `fetch` reading the first chunk).
- `test/server.test.ts` also: CSP/X-Frame-Options headers present; cookie-auth POST without a
  matching Origin rejected; `localhost` Host redirected; MCP-style tokens rejected on `/api/*`;
  non-routable events → 400; second `start` with a live `server.json` reuses the instance.
- `test/project-service.test.ts` also: mutators are synchronous; off-base checkout → `repo_not_on_base`.
- `test/orchestrator.test.ts` also: message queued at turn end keeps the task in in_progress with
  no needs-you flicker; errored turn raises needs_you 'error' without a transition; startup
  recovery marks running sessions interrupted and resumes them first.
- `test/e2e/fake-flow.test.ts`: request → `activate_direct` → task created (planned) → start →
  plan → confirm → review — entirely through the HTTP API, with the fake runner.

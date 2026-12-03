# Specboard architecture

Binding design for all milestones. Brief: `docs/brief.md`. Decisions from design reviews:
`docs/design/review-1-decisions.md` (D-n) and `review-2-decisions.md` (R2-n, which override older text). Per-milestone contracts: `docs/design/mN-contracts.md`.

## Process model

One Node process (`specboard start`) hosts:

```
 browser (Preact SPA) ─ HTTP /api/* (user token) ─┐
                     ◄─ SSE  /api/events ─────────┤
 agent sessions ───── MCP  /mcp (session tokens) ─┤   (M7)
 terminal claude ──── MCP  /mcp (terminal token) ─┤   (M10)
                                                  ▼
            ProjectService (per project) ──► EventBus ──► SSE
              • BoardRepo (board/, spec/)       ▲
              • state machine (src/state)       │
              • GitService (per-repo queue)     │
            Orchestrator (queue, sessions, recovery, scheduler)
              • AgentRunner (fake | claude)
            Db (node:sqlite at SPECBOARD_HOME/specboard.db)
```

### Single writer and serialization (D-28)
- Only `ProjectService` writes `board/` and `spec/` in the user's checkout, and every status change
  goes through `src/state/machine.ts`. HTTP routes, the CLI, MCP tools and the orchestrator call
  `ProjectService`; none of them write those files or change statuses directly.
- `ProjectService` mutators are **synchronous** read-modify-write sequences (`BoardRepo` uses sync
  fs). Async work (git, runner, gh) happens before the read or after the write, never in between.
  A unit test asserts mutators do not return Promises.
- `GitService` runs every git command that writes to a repository (user checkout or worktree)
  through one promise queue per repository root.

### Actors and identity (D-5, D-24)
- Every mutating `ProjectService` method takes an `actor: Actor` ('user' | 'agent' | 'system').
- The actor is **derived from the credential**, never from a route: the user token → 'user';
  a per-session MCP token → 'agent' with a fixed `{projectId, sessionId, entityId, role}`; the
  orchestrator and scheduler call in-process as 'system'. The state machine enforces who may do what.

### Event bus and live updates (D-37)
Typed events (`src/server/events.ts`) carry an incrementing `seq`. SSE sends `id: <seq>`. The UI
refetches the board snapshot (and any open conversation) on every (re)connect.

## Directories

```
src/
  model/        repo file model (M1)            state/   state machine (M1)
  init/         scaffold (M1)                   validate/ validation (M1)
  cli/          commander CLI                   config/  paths, settings defaults, server.json
  db/           node:sqlite schema + accessors  core/    ProjectService, BoardCommitter, registry
  git/          GitService (execFile git, no shell)
  agent/        AgentRunner interface, FakeAgentRunner, ClaudeAgentRunner (M4), roles/prompts
  orchestrator/ queue, sessions, recovery, auto pickup, schedules
  mcp/          MCP server (M7)                 server/  Fastify app, routes, SSE, auth
  util/         spawnTool, paths
web/            Preact SPA (Vite) → dist/web
test/           vitest unit tests; test/e2e end-to-end with the fake runner
```

## Runtime home

`SPECBOARD_HOME` (default `~/.specboard`; tests always use a temp dir):

| Path | Purpose |
|---|---|
| `specboard.db` | runtime state |
| `secret/token` | user API token (32-byte hex). Agents are denied reads of `secret/` and the DB. |
| `server.json` | single-instance lock + discovery (D-26) |
| `worktrees/<project>/<TASK-id>/` | task worktrees |
| `worktrees/<project>/<REQ-id>/` | read-only detached worktrees for clarifier/planner (D-21) |
| `logs/` | server logs |

## Single instance and discovery (D-26)

- On start, create `server.json` exclusively (`wx`) with `{pid, port, instanceId, startedAt,
  version}`; delete on clean shutdown. If it exists, call `GET /api/health` on its port: if it answers
  with the same `instanceId`, the instance is live — register the cwd project via the API, open the
  browser and exit 0. Otherwise the lock is stale: replace it.
- Port: setting `port` (default 4317) or `--port`. If busy and no Specboard answers: exit with a clear
  error. No silent fallback (`--port 0` picks a free port explicitly).
- CLI mutations (`request`, …) use the API with the user token when a server is live; otherwise they
  take the lock, run `ProjectService` in-process, and release it.

## Auth and HTTP hardening (D-25)

- Bind `127.0.0.1`. Canonical origin is `http://127.0.0.1:<port>`; a `localhost:<port>` Host gets a
  302 to the canonical origin; any other Host → 421/400.
- The browser opens `/?token=<token>`; the server sets `sb_<port>` (`HttpOnly; SameSite=Strict;
  Path=/`) and redirects to `/`.
- `/api/*` needs the cookie or `Authorization: Bearer <user token>`. MCP tokens are rejected on
  `/api/*`; the user token is rejected on `/mcp`.
- State-changing requests are never GET, must be `application/json`, and when cookie-authenticated
  must carry `Origin` equal to the canonical origin (or `Sec-Fetch-Site: same-origin`).
- Every response: `Content-Security-Policy: default-src 'self'; img-src 'self' data:;
  style-src 'self' 'unsafe-inline'; frame-ancestors 'none'`, `X-Frame-Options: DENY`,
  `Referrer-Policy: no-referrer`.
- Routes accept only user-routable events; git-backed actions (Merge, Undo turn, Open PR) have
  dedicated routes that do the git work and compute targets server-side.

## Rendering untrusted text (D-36)

All agent-, repo- and spec-derived text is untrusted. Render via Preact text interpolation only.
`dangerouslySetInnerHTML` is banned except inside one `Markdown` component (raw HTML disabled,
output sanitized with DOMPurify, links limited to http(s), relative and `#` with
`rel="noopener noreferrer"`). Fonts are bundled (`@fontsource/inter`, `@fontsource/jetbrains-mono`);
the SPA makes no external requests.

## Checkout guard and board commits (D-27)

- "On base" = `HEAD` is `refs/heads/<base_branch>` and no merge/rebase/cherry-pick/revert is in
  progress. Checked synchronously before every board write by reading files only (R2-6); a
  `.git/HEAD` watch drives the UI banner. Non-git projects pass.
- Off base: board mutations fail with code `repo_not_on_base` (409); the UI shows a banner; reads
  still work. On return to base, `git status --porcelain -- board/ spec/` reconciles leftovers.
- `BoardCommitter` manages `board/` and `spec/_proposals/`: debounced (2 s; tests 0 + `flush()`),
  `git add -A -- board/ spec/_proposals/` then `git commit -m "board: …" -- board/ spec/_proposals/`
  so the user's other staged or unstaged work is untouched. Flushed immediately on HEAD change and
  before any spec-accept commit. No-op if not a git repo or `board_autocommit: false`.

## Agent containment (D-20 … D-23, D-35)

**Threat model.** Agents run as the same OS user as Specboard. Anything an agent does through a
shell is not truly contained; the guardrails below are defence in depth, and the server
re-verifies whatever matters (merge-block diff, branch tips, paths) before acting on it.

- **Isolation.** No session ever runs with cwd = the user's checkout. Clarifier/planner: a detached
  worktree of the base branch per request (refreshed to the base tip before each turn).
  Implementer/reviewer: the task worktree.
- **Server-owned git.** Commit per turn is done by `GitService` after `turn_end`
  (`TASK-012: <summary>`), not by the agent.
- **Role tool policy** (ClaudeAgentRunner: `disallowedTools` + `canUseTool` + PreToolUse hook):

  | Role | Policy |
  |---|---|
  | clarifier, planner | Read, Grep, Glob, Specboard MCP tools. No Write/Edit/NotebookEdit/Bash. |
  | reviewer | Read, Grep, Glob, read-only Bash allowlist (tests, linters, `git diff/log/show`), MCP tools. |
  | implementer | All tools; file writes only inside its worktree and never under `spec/` or `board/`; Bash commands that change git refs/config/remotes (`git commit/push/reset/checkout/switch/branch/update-ref/worktree/config/remote/tag/merge/rebase`) are denied; reads of `SPECBOARD_HOME/secret` and the DB are denied. |

- **Plan mode.** `mode:'plan'` = SDK `permissionMode:'plan'`. The runner intercepts `ExitPlanMode`,
  emits `{type:'plan'}` and denies the tool ("Plan submitted for user review. End your turn.").
  Only `setMode('edit')` after `confirm_plan` leaves plan mode. Edit mode = `permissionMode:'default'`
  with every decision made by `canUseTool`. Never `bypassPermissions` or `acceptEdits`.
- **Environment.** Session env is the user's env minus Specboard secrets; no user token is passed.
  The SDK loads the project's settings (`settingSources: ['project']`) so the repo's CLAUDE.md applies.
- **Worktree prep.** Copy set = `git ls-files --others --ignored --exclude-standard -z` filtered by
  `.env*` + `.worktreeinclude` patterns (repo-relative only); symlinks never dereferenced; copied
  paths recorded and force-unstaged from per-turn commits. `setup.ps1` / `setup.sh` and
  `.worktreeinclude` are read from the **base branch** (`git show <base>:<path>`), never from a task
  branch.
- **Setup hook (D-34).** Windows: `setup.ps1` via `pwsh` (else `powershell.exe -ExecutionPolicy
  Bypass -File`) if present, else `setup.sh` via Git for Windows bash (never
  `C:\Windows\System32\bash.exe`). macOS/Linux: `setup.sh` via `bash`. `SPECBOARD_SOURCE` = user
  checkout path. Output → `setup_log` messages; failure → error card.
- **Merge-block.** Merge is refused if `git diff --name-only --no-renames <base>...<branch>` touches
  `spec/` or `board/` (case-insensitive prefix match).

## AgentRunner

```ts
type AgentRole = 'clarifier' | 'planner' | 'implementer' | 'reviewer';
interface StartSessionOptions {
  role: AgentRole;
  cwd: string;                    // worktree (never the user's checkout)
  projectRoot: string;            // user's checkout — the runner denies writes there
  prompt: string;                 // first user message
  appendSystemPrompt: string;     // role instructions
  mode: 'plan' | 'edit';
  model?: string;
  resumeSessionId?: string;       // Claude Code session id to resume
  resumeAtMessageId?: string;     // undo (M4; verified against the SDK)
  mcp?: { url: string; token: string }; // per-session MCP token; identity derived server-side
  env?: Record<string, string>;
}
interface AgentRunner { start(opts: StartSessionOptions): AgentSessionHandle; }
interface AgentSessionHandle {
  readonly events: AsyncIterable<AgentEvent>;
  send(text: string): Promise<'delivered' | 'queued'>;
  setMode(mode: 'plan' | 'edit'): Promise<void>;
  interrupt(): Promise<void>;
  close(): Promise<void>;
}
type AgentEvent =
  | { type: 'session'; sessionId: string }
  | { type: 'text'; text: string; messageId?: string }
  | { type: 'tool'; name: string; input: unknown; messageId?: string }
  | { type: 'tool_result'; name: string; ok: boolean; summary?: string }
  | { type: 'plan'; plan: string }
  | { type: 'user_delivered'; text: string }
  | { type: 'turn_end'; summary: string; usage: Usage; costUsd: number | null; isError: boolean; lastMessageId?: string }
  | { type: 'rate_limit'; info: unknown }
  | { type: 'error'; message: string }
  | { type: 'exit' };
interface Usage { inputTokens: number; outputTokens: number; cacheReadTokens: number; cacheWriteTokens: number }
```

`turn_end.usage` and `costUsd` are **per-turn deltas** (D-32); the runner converts cumulative SDK
figures and resets its baseline on every new process/resume. `costUsd` is null when unknown.

## Orchestrator rules (all milestones)

- **Queue (D-33, R2-2).** Entity-generic (`TASK-` and `REQ-` sessions); global cap `max_agents`
  across projects; FIFO by `enqueued_at`; recovered sessions first. Entry `kind`: `start` (only
  kind that fires `slot_acquired`), `resume`, `answer`, `restart`, `request`.
- **Turn end (D-9, D-30, R2-1, R2-10).** On `turn_end`: if user messages are still queued, deliver
  them and stay. Else if `isError` → mark turn/session error, needs-you `error`, no transition.
  Else if an `ask_user` question is open → needs-you `question`, no transition. Else if in
  `planning` and no `plan` event arrived → needs-you `error`, no transition. Else commit the turn
  (implementer; GitService queue; failure → needs-you `error`, no transition), then fire the exit
  event as `system` (`plan_ready` / `turn_finished` / `start_ai_review` per `reviewDue`). Events
  from a session that is no longer current, or exit events whose task status changed since the
  turn started, are dropped (R2-3).
- **ask_user (D-29).** Non-blocking: record the question, return "posted — end your turn", session
  idle, slot freed, needs-you `question`. The answer is sent as the next user message (resuming the
  session if it was closed).
- **Startup recovery (D-31).** Before serving: running/starting sessions → `interrupted`; running
  turns → `interrupted`; rebuild the queue; resume interrupted sessions (with
  `resumeSessionId`) ahead of the FIFO queue.

## Windows (D-34)

Node ≥ 22.13 (`node:sqlite` unflagged). Paths stored in files or reported to users use forward
slashes; files are written with LF. User-configured and npm-shim commands (editor, terminal,
`claude` if spawned directly) launch via `spawnTool(argv, {cwd})`: settings hold argv arrays with a
`{path}` element; on win32 `.cmd/.bat` shims run through `cmd.exe /d /s /c` with proper escaping;
`git` and `gh` use plain `execFile`. Project root paths are canonicalized (realpath, forward slashes,
case-folded on win32 for comparisons).

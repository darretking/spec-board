# Milestone 4 contract: the real AgentRunner, worktrees, commit per turn, resume, undo

Binding: `docs/brief.md` §4, §8 (worktrees), §13; `architecture.md` ("Agent containment",
"AgentRunner", "Orchestrator rules"); D-n, R2-n, R3-n. M1–M3 are done; the orchestrator, queue
kinds, stop points, recovery and fake runner exist (src/orchestrator, src/agent/fake.ts).

**Verify, don't assume.** Before implementing, read the installed SDK's type definitions
(`node_modules/@anthropic-ai/claude-agent-sdk/*.d.ts`) and record every deviation from the API
names below in `docs/design/m4-sdk-notes.md` (what exists, exact names, what doesn't). Where the
SDK lacks something, implement the stated fallback.

## 1. ClaudeAgentRunner — `src/agent/claude.ts`

- Package `@anthropic-ai/claude-agent-sdk`; `query({prompt: AsyncIterable<SDKUserMessage>, options})`
  in streaming-input mode, one `query` per `AgentSessionHandle`.
- Options per session:
  - `cwd` = `opts.cwd` (a worktree; assert it is not inside `opts.projectRoot`).
  - `systemPrompt: {type: 'preset', preset: 'claude_code', append: opts.appendSystemPrompt}`.
  - `settingSources: ['project']` (repo CLAUDE.md and project settings apply; user settings do not
    leak permissive allow-rules in).
  - `permissionMode`: `'plan'` for mode plan, `'default'` for edit. Never `bypassPermissions` or
    `acceptEdits` (D-23).
  - `canUseTool` + a `PreToolUse` hook (both, D-22) implementing the role policy in §2.
  - `disallowedTools` per role (§2).
  - `resume` = `opts.resumeSessionId`; `resumeSessionAt` = `opts.resumeAtMessageId` (verify; see §6).
  - `mcpServers` from `opts.mcp` (M7; ignore when absent).
  - `model` from settings (`model` global, optional per role `model_<role>`); omit when unset.
  - `pathToClaudeCodeExecutable`: setting `claude_path` if set, else the SDK's bundled binary,
    else `which('claude')`.
  - `env`: `process.env` minus every `SPECBOARD_*` variable, plus `opts.env`. Do not add or remove
    Anthropic auth variables (the user's own login is used; D-24, decision "personal use").
  - `abortController` owned by the handle.
- Event mapping (SDK message → `AgentEvent`):
  - system/init → `session` (session id). Also update the id when a resumed/forked session reports
    a new one.
  - assistant message content blocks: `text` → `text` (with the message uuid as `messageId`);
    `tool_use` → `tool` (name, input).
  - user message `tool_result` blocks → `tool_result` (ok = !is_error; summary = first 200 chars).
  - result → `turn_end` (`isError` = subtype !== 'success' or `is_error`; `summary` = result text
    first paragraph or the error subtype; `usage` per-turn delta; `costUsd` = delta of cumulative
    `total_cost_usd` since the previous result of this process; `lastMessageId` = uuid of the last
    assistant message of the turn).
  - rate-limit / usage-limit events (whatever the SDK names them) → `rate_limit` with the raw
    payload; also persist the latest payload (M8 shows it).
  - Anything thrown by the iterator → `error` then `exit`.
- `send(text)`: push an `SDKUserMessage` into the input channel. While a turn is running return
  `'delivered'` (the SDK delivers it after the current tool calls); when idle, the push starts a
  new turn — return `'delivered'`. Emit `user_delivered` when the SDK echoes it (or immediately
  after pushing if no echo exists — note which in sdk-notes).
- `setMode(m)`: `query.setPermissionMode(m === 'plan' ? 'plan' : 'default')`.
- `interrupt()`: `query.interrupt()`; `close()`: end the input channel, abort, await the iterator.
- The plan event: in plan mode the runner intercepts the `ExitPlanMode` tool call (PreToolUse hook
  / canUseTool), emits `{type:'plan', plan: input.plan}`, and denies it with
  "Plan submitted for user review. Stop here and end your turn." (D-23).

## 2. Role tool policy (D-22) — `src/agent/policy.ts` (pure, unit-tested)

`decide(role, mode, toolName, input, ctx: {cwd, projectRoot, secretDir, dbPath}) →
{allow: true} | {allow: false, message}`. Used by both `canUseTool` and the PreToolUse hook.

- Paths are resolved against `cwd`, normalized (realpath of the parent when it exists),
  compared case-insensitively on win32.
- Write tools (`Write`, `Edit`, `MultiEdit`, `NotebookEdit`): implementer only; target must be
  inside `cwd`; never under `cwd/spec/` or `cwd/board/`; never inside `projectRoot` (when cwd is
  not inside it). Other roles: denied.
- Read tools (`Read`, `Grep`, `Glob`, `LS`): denied inside `secretDir` and for `dbPath`;
  otherwise allowed.
- `Bash`: clarifier/planner denied (disallowedTools). Reviewer: allowlist of read-only commands
  (`git status|diff|log|show`, `ls`, `cat`, test/lint runners named in setting `reviewer_bash_allow`,
  default `["npm test", "npm run test", "npm run lint", "pnpm test", "yarn test", "pytest",
  "cargo test", "go test"]`). Implementer: allowed except commands matching the git-write deny
  list (`git commit|push|reset|checkout|switch|branch|update-ref|worktree|config|remote|tag|merge|
  rebase|cherry-pick|revert|stash|clean -f`), anything referencing `secretDir`, `dbPath`, or
  `projectRoot` (string match on the normalized path, both slash styles). Documented as
  best-effort (D-20).
- `WebFetch`/`WebSearch`: allowed (Claude Code's own network use).
- `ExitPlanMode`: handled by the runner (§1), never by the policy.
- MCP tools `mcp__specboard__*`: allowed for every role (M7 scopes them server-side).
- Anything else: allowed for implementer, denied for read-only roles.

## 3. Worktrees — `src/git/worktree.ts`

- Task worktree: `SPECBOARD_HOME/worktrees/<project-id>/<TASK-id>` on branch
  `specboard/<TASK-id>-<slug>` (slug ≤ 30 chars), created with
  `git -c core.longpaths=true worktree add -b <branch> <path> <start>` where `<start>` = base branch
  (top-level) or the lead's branch tip (subtask, D-3). If the branch already exists (resume after
  stop), `worktree add <path> <branch>`; if the path exists and is a valid worktree for that branch,
  reuse it. ProjectService records `branch` on the task (`setTaskBranch`).
- Request worktree (clarifier/planner, D-21): `.../<REQ-id>`, `git worktree add --detach <path>
  <base>`; before each launch `git -C <path> checkout -q --detach <base>`; no prep, no setup.
- Prep (D-35), task worktrees only, once on creation:
  1. Copy set = `git ls-files --others --ignored --exclude-standard -z` in the user checkout,
     filtered to `.env*` (any depth) plus patterns from the base branch's `.worktreeinclude`
     (`git show <base>:.worktreeinclude`, gitignore syntax, evaluated with
     `git ls-files --others --ignored --exclude-from=<tmpfile> -z`). Directories allowed
     (`node_modules/`). Copy preserving relative paths; symlinks copied as symlinks only if their
     target stays inside the repo, else skipped; record copied paths in DB table
     `worktree_copies(project_id, task_id, path)`.
  2. Setup hook from the base branch (`git show <base>:.specboard/setup.ps1|setup.sh`) written to
     a temp file outside the worktree and run with cwd = worktree, env `SPECBOARD_SOURCE=<checkout>`,
     `SPECBOARD_TASK=<id>`, timeout setting `setup_timeout_s` (default 600). Interpreter per D-34
     (Windows: `pwsh` → `powershell.exe -NoProfile -ExecutionPolicy Bypass -File`; else Git for
     Windows bash found at `C:\Program Files\Git\bin\bash.exe` or `git --exec-path`/../../bin/bash.exe;
     never `System32\bash.exe`). Output streamed into `setup_log` messages (batched per 500 ms).
     Non-zero exit or timeout → needs-you `error` with the tail of the log; the session does not
     start; the queue entry is dropped and the task stays in its status; "Retry setup" (POST
     /tasks/:tid/retry-setup) re-runs prep and re-enqueues.
- The orchestrator's `workdir(svc, entityId)` (M2 seam) is implemented by this module.
- Cleanup (used by M9; implement the function now): `removeWorktree(task, {deleteBranch})` =
  `git worktree remove --force <path>` + optional `git branch -D`, then `git worktree prune`.

## 4. Commit per turn (R2-10) — orchestrator `commitTurn` seam

In the task worktree, inside `git.serial(worktree)`:
`git add -A`, then `git reset -q -- <copied paths>` (any staged copied path is unstaged and
reported as a warning message), then if anything is staged:
`git -c commit.gpgsign=false commit --no-verify -q -m "<TASK-id>: <summary>"` where summary is the
turn summary's first line (≤ 72 chars) or "turn <n>". Record `commit_before` (HEAD at turn start,
captured when the turn starts) and `commit_after`. Nothing staged → `commit_after = commit_before`.
Changes under `spec/` or `board/` are committed (so the user can see them) but raise a warning
message ("Merge will be blocked: this branch changes spec/…"); the merge-block in M9 enforces.

## 5. Messaging, plan, resume (wiring of existing M2 seams)

- `start` uses `ClaudeAgentRunner` by default; `--fake` keeps the fake runner (tests, demos).
- Restart recovery (D-31) resumes with `resumeSessionId` and the prompt "Specboard restarted
  while you were working. Continue where you left off." (or the queued user messages).
- A session the SDK reports as not resumable (error on resume) → start a fresh session with a
  recap prompt built from the task file (description, plan, last completion summary) and a system
  message in the conversation ("Previous session could not be resumed; started a new one").
- Not logged in / binary missing → the turn ends with `isError` and the message is shown as an
  error card with the fix ("Run `claude` once in a terminal and log in").

## 6. Undo turn — `POST /api/projects/:pid/tasks/:tid/undo-turn`

Only from `review` (state machine `undo_turn`, user). Steps (in `git.serial(worktree)`):
1. Last turn with status `done` and a `commit_before`: `git reset -q --hard <commit_before>` in the
   worktree (copied files are untracked/ignored and survive).
2. Mark that turn `undone`; its messages stay visible but are styled as undone.
3. Conversation rewind for the next turn: if the SDK supports `resumeSessionAt`, store
   `resume_at = <last_message_id of the previous turn>` on the session so the next launch passes
   it; else if `forkSession` is supported, resume with fork at that point; else start a fresh
   session with a recap prompt plus "The last turn was undone; its changes were removed." Record
   which path was used in sdk-notes.
4. The UI confirm dialog warns: "Anything the agent did outside its worktree (installed packages,
   files elsewhere, network calls) is not undone."
Undo is refused while a session is running (409 `busy`).

## 7. UI

- Conversation tab: setup log collapsed by default ("Setup output (n lines)"), undone turns
  dimmed with an "undone" chip, error cards with a Retry action where applicable
  (retry setup / restart session).
- Task actions: **Undo turn** (Bacchic Burgundy outline, confirm with the warning), **Open in
  editor / Open in terminal** are M9 (leave disabled with tooltip).
- Settings: `claude_path`, `model`, `setup_timeout_s`, `reviewer_bash_allow`.

## 8. Doctor

Adds: SDK importable; Claude Code executable resolved (path + `--version`); a 10-second
non-interactive auth probe is NOT run automatically (it costs tokens) — `specboard doctor
--probe` runs one tiny headless turn and reports success/the error text.

## 9. Tests

- `test/policy.test.ts`: the full decision table (roles × tools × path cases incl. win32 case
  folding, `..` traversal, spec/ and board/, projectRoot, secretDir, git-write commands with both
  slash styles).
- `test/worktree.test.ts`: create/reuse/subtask-from-lead/request-detached; prep copy set incl.
  `.env` at depth, `.worktreeinclude` from base only (a task-branch edit is ignored), symlink
  outside repo skipped; setup script success/failure/timeout (use `setup.sh` on POSIX CI and
  `setup.ps1` on Windows; skip the other); copied paths never committed.
- `test/commit-turn.test.ts`: commit message, commit_before/after, nothing-staged case, warning on
  spec/ changes.
- `test/undo.test.ts`: reset to commit_before, turn marked undone, next launch gets the rewind
  option (fake runner records StartSessionOptions), refused while running.
- `test/claude-runner.test.ts`: event mapping and per-turn cost deltas using a mocked `query`
  (inject the SDK `query` function into the runner).
- An opt-in live test (`SPECBOARD_LIVE=1`) that runs one tiny real session in a temp repo and
  checks a plan event, a commit and a resume; skipped by default.

## 10. Review decisions (R4-n) — binding, override §1–§9 where they differ

Independent review against the current SDK docs (typescript.md, permissions.md, sessions.md,
user-input.md); all 15 findings accepted.

- **R4-1 Plans come from a plan file.** `ExitPlanModeInput` has no `plan` field. Sessions in plan
  mode get `settings: {plansDirectory: <SPECBOARD_HOME>/plans/<session-row-id>}`; the policy allows
  Write/Edit to exactly that directory in plan mode (all roles). At ExitPlanMode the runner uses
  `input.plan` if present, else the newest `.md` in that directory; an empty plan is treated as
  "no plan" (R2-1). The live test asserts a non-empty plan.
- **R4-2 The PreToolUse hook is the enforcement point.** `canUseTool` is skipped for auto-approved
  calls, so the hook is authoritative: it returns `permissionDecision: 'deny'` (with message) or no
  decision — never `'allow'`. `canUseTool` uses the same `decide()` for what reaches it.
  ExitPlanMode is intercepted only in the hook; plan events are de-duplicated per turn.
  `settings.useAutoModeDuringPlan: false` (if the SDK accepts it; note in sdk-notes).
- **R4-3 Tool table.** `PowerShell` is treated exactly like `Bash`. The policy is built from the
  init message's `tools` list; known tools get explicit decisions: `Agent`/`Task` (sub-agents —
  allowed, they inherit the hook), `TodoWrite`, `ToolSearch`, `Skill`, `Monitor` allowed for all
  roles; unknown tools allowed for implementer, denied for read-only roles with a clear message.
- **R4-4 Questions go through Specboard.** `AskUserQuestion` is in `disallowedTools` for every
  role (ask_user over MCP is the channel; until M7 the agent states questions in text and ends the
  turn). In edit mode `EnterPlanMode` is disallowed and `ExitPlanMode` denied.
- **R4-5 Plan mode is read-only for everyone.** In plan mode all write tools are denied except the
  plan directory (R4-1); Bash/PowerShell use the reviewer allowlist.
- **R4-6 send() between result and release.** After a `result`, until the next push, the runner
  returns `'queued'` without pushing (the orchestrator's D-30 path delivers it). Every pushed
  `SDKUserMessage` carries a `uuid` (the DB message id mapped to a uuid) and `priority: 'next'`;
  `user_delivered` is driven by the uuids the SDK reports (`user_message_uuid(s)` /
  `result.user_message_uuids`), falling back to text match (note in sdk-notes).
- **R4-7 Commit at every turn end; undo refuses dirty trees.** In a task worktree every turn end is
  committed — success, error, interrupted, stopped — with a suffix (" (interrupted)", " (error)").
  `commit_before` = `git rev-parse HEAD` captured by the orchestrator before `runner.start` and
  before each D-30 continuation turn, passed to `store.startTurn`. Commits use
  `-c user.name=Specboard -c user.email=specboard@localhost` only when no identity is configured.
  Undo refuses (409 `dirty_worktree`) when `git status --porcelain` is non-empty.
- **R4-8 Undo rewind wiring.** Sessions carry `resume_at` and `drop_turn_uuid`; `launch()` copies
  them from the latest session row, passes them as `resumeSessionAt` / `resumeDropsTurn` (if
  present in the SDK) and clears them on the `session` event. Undo applies only to the last `done`
  implementer turn of the current Claude session (first turn or a different Claude session id →
  recap path). Repeated undos walk back one turn each. The warning also says Specboard side effects
  (proposals, todos, plan text, status) are not undone. `rewindFiles()` is not used (git is the
  source of truth).
- **R4-9 Branch and worktree identity.** Always reuse `task.branch` once set; never recompute.
  Subtasks refuse to start (409 `lead_has_no_branch`) until the lead has a branch. Run
  `git worktree prune` before add; "already checked out at <path>" → needs-you `error` naming the
  path; an existing non-worktree directory at the target is renamed to `<path>.stale-<ts>` before
  re-adding. `worktree add/remove/prune` and `branch -D` run on the project root's git queue;
  automated commits pass `-c gc.auto=0`.
- **R4-10 Prep state and stranded tasks.** `worktrees(project_id, entity_id, path, branch,
  prepared_at, setup_status 'ok'|'failed'|'pending')` table; a worktree that exists but is not
  prepared is prepared before launch. Prep/setup failure re-enqueues nothing and leaves needs-you
  `error`; "Retry setup" enqueues kind `restart`. `recover()` also flags open running-status tasks
  with no session and no queue row (needs-you `error`, "Session lost — restart").
- **R4-11 Windows mechanics.** `-c core.longpaths=true` on every git call in a worktree. On win32,
  `close()`, setup timeouts and worktree removal kill the whole process tree
  (`taskkill /T /F /PID`). Removal retries with backoff (5×, 500 ms→8 s), then `rm -r` + prune.
- **R4-12 Prep copy set and setup script.** Use `git ls-files --others --ignored
  --exclude-standard --directory -z`; record directories; unstage via `--pathspec-from-file`.
  Symlinks: try symlink, then junction (directories), else skip with a warning. Setup script from
  `git show`: strip CR for `.sh`; write `.ps1` with a UTF-8 BOM; run `pwsh -NoProfile
  -NonInteractive -ExecutionPolicy Bypass -File` (same for powershell.exe); the script runs from a
  temp file — documented (`$PSScriptRoot` is the temp dir; use `$env:SPECBOARD_WORKTREE`, also
  set). Setup log lines matching common secret patterns (`token|secret|password|key=…`, bearer
  headers, npm auth) are redacted; at most 2000 lines kept.
- **R4-13 Protected paths.** Writes (and Bash/PowerShell commands naming them) to `.git`,
  `.claude`, `.mcp.json`, `.husky`, `.vscode/settings.json`, `.gitattributes` hooks dirs are denied
  case-insensitively. Read-only roles use `settingSources: []` plus the repo's CLAUDE.md appended
  to the system prompt; the implementer keeps `['project']`.
- **R4-14 Path and command matching.** Path fields: `file_path` (Read/Write/Edit/MultiEdit),
  `notebook_path` (NotebookEdit), `path` (Grep/Glob/LS) and absolute `Glob.pattern`. Resolve to the
  nearest existing ancestor with `fs.realpathSync.native` on both sides; accept Git-Bash `/d/...`
  and `\\?\` forms; deny `dbPath`, `-wal`, `-shm`. Reviewer allowlist is token-exact and rejects
  `; && || | > < $( `` ` `` and newlines and `--output=`. The git denylist targets write forms only
  (`checkout <branch>` but not `checkout -- <file>`; `branch -d/-D/-m/<new>` but not
  `--show-current`/`--list`; `stash` except `stash list|show`; `config` except `--get*`/`--list`).
- **R4-15 SDK facts.** Usage: take `result.usage` as-is per turn; only `total_cost_usd` is
  cumulative (delta). Error results use `errors: string[]` for the summary. Rate limits:
  `rate_limit_event.rate_limit_info {status, resetsAt?, utilization?, errorCode?}` — `rejected` →
  error card with the reset time; persisted for M8's plan-limit display. Missing binary / not
  logged in surface as an iterator throw (no result) or an assistant `error:
  'authentication_failed'` → `error` + `turn_end{isError}` synthesized by the runner. `env` strips
  `SPECBOARD_*`, `CLAUDECODE` and `CLAUDE_CODE_*` entrypoint variables. On Windows
  `pathToClaudeCodeExecutable` accepts only a native `claude.exe` or a JS entry (never a `.cmd`
  shim); doctor shows which binary (bundled vs installed) and both versions.

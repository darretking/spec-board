# M9/M10 notes: terminal MCP endpoint, SDK session APIs, `gh`, and test seams

Verified against the installed packages on 2026-12-03: `@modelcontextprotocol/server` **2.4.0**,
`@modelcontextprotocol/fastify` **2.0.1** (both pinned exactly in package.json, R9-15),
`@anthropic-ai/claude-agent-sdk` 0.3.335 (`sdk.d.ts`), and — for the interop test only — the
transitively installed v1 client `@modelcontextprotocol/sdk` 1.32.2.

## Terminal MCP endpoint `/mcp` (R5-8, R9-13, R9-15)

| Item | Exact API used (`src/mcp/http.ts`) |
|---|---|
| per-request server | `new McpServer({name: 'specboard', version}, {instructions})` built by a factory for every HTTP request (stateless) |
| tools | `server.registerTool(name, {description, inputSchema: z.object(shape)}, cb)` — v2 takes a Standard Schema; zod 4.6 implements `~standard.jsonSchema` (the raw-shape overload is deprecated, not used). Callback result `{content: [{type: 'text', text}], isError}` |
| handler | `createMcpHandler(factory, {legacy: 'stateless', onerror})` → `{fetch(request, {parsedBody, authInfo}), close, notify, bus}` (web-standard). 2025-era clients (Claude Code, the v1 SDK client) are served by the stateless legacy leg: each request gets a fresh instance; GET/DELETE are 405 |
| identity | the token is verified by Specboard **before** the handler; the identity is passed as `authInfo.extra = {tokenId, label, projectId}` and read in the factory (`McpRequestContext.authInfo`). The SDK never derives identity from headers |
| mounting | `@modelcontextprotocol/fastify` 2.0.1 exports only `createMcpFastifyApp`, `hostHeaderValidation`, `localhostHostValidation`, `originValidation`, `localhostOriginValidation` (onRequest hooks) — there is no route adapter. Specboard already has a Fastify app with stricter D-25 rules (exact `127.0.0.1:<port>` Host, 302 for `localhost`, 421 otherwise), so `/mcp` is a normal Fastify route that converts the request to a web `Request` (`parsedBody` = Fastify's parsed JSON) and copies the web `Response` back. The fastify package's `localhostHostValidation()` and `localhostOriginValidation()` are mounted as route-level `onRequest` hooks on `/mcp` as defence in depth (they are port-agnostic, so the app-level D-25 hook stays the authoritative check) |
| response shape | legacy stateless answers may be `text/event-stream` (`event: message` / `data: {...}`) even for one result; the body is buffered and sent as is. `responseMode` only affects modern (2026-07-28) exchanges, and `'json'` logs a warning per request, so the default (`auto`) is kept |

Order of checks on `POST /mcp` (app.ts `onRequest`, before the static handler): Host (421) →
method (405 for anything but POST) → `Origin` present and not the canonical origin (403) →
bearer: the user token is refused (401, "not accepted on /mcp"), unknown or revoked terminal
tokens 401 → `Content-Type: application/json` (415) → per-token rate limit 30 calls/min (429,
`Retry-After: 60`). Terminal tokens are refused on `/api/*` (only the user token is accepted there).

Interop: `test/m10-terminal.test.ts` connects the v1 `Client` + `StreamableHTTPClientTransport`
over real HTTP with `Authorization: Bearer <token>`, lists tools and calls `create_request`.

### Tokens (R9-13)
- `sbt_` + 32 random bytes hex; only `sha256(token)` is stored (`terminal_tokens.hash`), compared in
  constant time; shown once in the create response; revocable (`DELETE /api/terminal-tokens/:id`).
- Project-bound by default (`projectId`); a user-scope token (`scope: "user"`, `project_id NULL`)
  is an explicit opt-in and must name the project in every tool call.
- Rate limits per token, in memory: 30 calls/min (HTTP), 10 creates/hour (`create_request`,
  `create_todo`).
- Generated command (Claude Code docs, `mcp.md`: options before name and URL):
  `claude mcp add --transport http --scope local specboard http://127.0.0.1:<port>/mcp --header "Authorization: Bearer <token>"`,
  to be run in the project's folder (`cwd` in the response). User-scope tokens get `--scope user`.
  The UI warns that the command (with the token) lands in shell history and in Claude Code's config.
- The agent policy denies reads of `~/.claude.json` (and `.claude.json.*` backups), the
  `CLAUDE_CONFIG_DIR` tree (and its `.claude.json`), and shell commands naming them — that is where
  the token ends up.

### Tools (`src/mcp/terminal.ts`)
`list_projects`, `create_request(project?, text)`, `create_todo(project?, title, description,
parent?)`, `list_todos(project?, status?, request?)`, `get_todo(project?, id)`, `wait_todo(project?,
id)`, `message_todo(project?, id, text)`.
- Terminal-created requests are `intake`, `created_by: agent`, `created_via: terminal`,
  `terminal_label: <token label>`; `auto_clarify` skips them (it applies to user-created requests
  only). With a parent, `create_todo` files a `created_via: todo` task (always plans first) under an
  active request (D-12 rules).
- `wait_todo` / `message_todo` accept only items the same token created (`terminal_items`).
- `wait_todo` returns as soon as the item has no live/starting/queued session or raises a needs-you
  flag; otherwise it long-polls up to `min(50 s, MCP_TOOL_TIMEOUT − 5 s)` (`MCP_TOOL_TIMEOUT` from the
  server's environment when set — the client's own timeout is not visible to the server, so users
  with a short `MCP_TOOL_TIMEOUT` should export the same value for `specboard start`) and then answers
  "Still running … call wait_todo again".
- `message_todo` goes through `orchestrator.sendMessage` as "From terminal (<label>): …" (the token
  was minted by the user, so it may reply to its own items).

## Outside sessions (B2, R9-1, R9-14) — SDK session APIs

Verified in `sdk.d.ts` 0.3.335 (no JSONL parsing in Specboard):

| Item | Exact API |
|---|---|
| list | `listSessions({dir, limit, offset?, includeWorktrees?, includeProgrammatic?}) → SDKSessionInfo[]` with `{sessionId, summary, lastModified (ms), fileSize?, customTitle?, firstPrompt?, gitBranch?, cwd?, tag?, createdAt?, archived?}` |
| messages | `getSessionMessages(sessionId, {dir, limit?, offset?, includeSystemMessages?}) → SessionMessage[]` with `{type: 'user'|'assistant'|'system', uuid, session_id, message: unknown, parent_tool_use_id, parent_agent_id}` |
| other | `getSessionInfo`, `forkSession(sessionId, {dir, upToMessageId, title})`, `renameSession`, `tagSession`, `deleteSession` exist; not used |
| resume/fork | `Options.resume` + `Options.forkSession: boolean` ("resumed sessions will fork to a new session ID") |

- Specboard calls `listSessions({dir: <project root>, includeWorktrees: true, includeProgrammatic: false, limit: 200})`
  (R9-14: `dir` always passed) and excludes: every Claude session id it knows for the project
  (`sessions.claude_session_id`, `turns.claude_session_id`, adopted-task sources), sessions whose
  `cwd` is under `SPECBOARD_HOME/worktrees`, and anything older than 7 days; max 20, newest first.
  `includeProgrammatic: false` additionally drops SDK-started sessions (Specboard's own).
- "What it is doing" = the last assistant text or tool call; usage = sum of
  `message.usage.{input_tokens, output_tokens, cache_read_input_tokens, cache_creation_input_tokens}`
  over assistant messages deduped by `message.id`. Cached in memory by `(sessionId, lastModified,
  fileSize)`; transcript text is never persisted and is rendered as untrusted text.
- **Continue** (R9-1): only when `lastModified` is more than 2 minutes ago, else `fork: true` is
  required after the UI warning (409 `session_active`). Creates `sessions` rows `origin: 'adopted'`,
  entity `OUT-<uuid8>` (queue, messages and `max_agents` work as for board entities), and resumes
  with the **clarifier policy** (read-only: Read/Grep/Glob, no Bash, no writes, no Specboard tools,
  `settingSources: []`) in the session's own folder. The runner allows a cwd inside the checkout only
  for this case (`StartSessionOptions.readOnlyInPlace`, never for the implementer). Adopted sessions
  are not resumed after a server restart (recovery handles `origin: 'board'` only); the user replies
  again.
- **Continue as task** (R9-1): a task `created_via: 'adopted'` (plan_first off) under a request the
  user picks or a new directly-activated one; `adopted_tasks` records the source id; the task's first
  launch resumes it with `forkSession: true` and cwd = the task worktree, prompt = a short "now
  continues as Specboard task …, work in this worktree" note plus the user's text. Later launches
  resume the forked session like any task. Risk: Claude Code locates transcripts per project folder;
  a fork resumed from a different cwd relies on the CLI finding the session by id (the fake runner
  cannot prove this; the live test is not run here).

## `gh` and git (A3, R9-8 … R9-12)

- `gh` is the argv prefix in the setting `gh_command` (default `["gh"]`), launched through
  `resolveSpawn` (no shell; `.cmd`/`.bat` shims via `cmd.exe /d /s /c` with escaping on Windows).
  **Test seam (chosen over a PATH-injected script):** tests set
  `gh_command = [process.execPath, test/fixtures/fake-gh.mjs, <state.json>]` — no `.cmd` wrapper, no
  PATH changes, identical on Windows and POSIX. The fake keeps PRs, bodies and a call log in the state
  file.
- Fake remote: a bare repo reached through `git config url.<bare>.pushInsteadOf
  https://github.com/acme/app.git`, so `git remote get-url origin` still reports a GitHub URL (host and
  owner/repo are parsed from it) while pushes land in the bare repo. No real remote is ever contacted.
- Env for push/gh (R9-8): `GIT_TERMINAL_PROMPT=0`, `GCM_INTERACTIVE=never`, `GIT_SSH_COMMAND="ssh -o
  BatchMode=yes"`, `GH_PROMPT_DISABLED=1`, `GH_HOST=<host from the remote>`, stdin closed, timeout
  `push_timeout_s` (default 600) for pushes.
- Availability: `gh --version` and `gh auth status --hostname <host>` cached 60 s per host.
- Repo resolution once per remote: `gh repo view <owner>/<repo> --json nameWithOwner,isFork,parent`;
  a fork opens the PR in the parent with `--head <forkOwner>:<branch>`; `--repo` is passed
  everywhere (`host/owner/repo` for non-github.com hosts).
- Poller: `gh pr list --repo R --state all --limit 200 --json number,state,mergedAt,mergeCommit,headRefOid,baseRefName`
  once per repository per poll (every 60 s while a PR is open, on start, and when a task dock opens).

## Review fixes (independent M9–M10 review)

- **#1 Checked aborts.** `git reset --merge` (squash) and `git merge --abort` are checked. On failure
  nothing else is attempted (a hook's edits are never destroyed), SQUASH_MSG and the `pending_ops`
  row stay (the board is read-only: mid-op), and the route answers 409 `abort_failed` naming the
  command to run (`git stash` first to keep edits). Startup reconciliation (#8) retries a checked
  `reset --merge` when HEAD still equals `headBefore` and SQUASH_MSG exists; if that fails the task
  gets a needs-you error with the same instructions.
- **#2 Forks never resume the source.** `forkSession(sessionId, {dir?, upToMessageId?, title?}) →
  {sessionId}` exists in sdk.d.ts 0.3.335 (verified). `AgentRunner.fork?(id, dir)` (ClaudeAgentRunner:
  the SDK function with `dir` = the source session's cwd) pre-forks before the launch; the new id is
  stored on the session row and resumed (no `forkSession` option). A runner without `fork` falls back
  to `sessions.fork_source`: every launch passes `forkSession: true` with the source id until a
  `session` event reports a different id. Applies to Continue as task and "Continue as a fork".
  Opt-in live test: `test/live/fork-live.test.ts` (SPECBOARD_LIVE=1).
- **#3 Op lock.** Queue entries of a locked task stay queued (`pump` skips them; releasing a lock
  re-pumps); `sendMessage` (user, lead `message_todo`, terminal `message_todo`), `restartSession` and
  `retrySetup` get 409 `busy`.
- **#4 Clean up.** Every stale item lists what removing it would lose (`dirty`: uncommitted/untracked
  paths, or "not a git worktree"); such items are removed only with a per-item `force`. A folder git
  did not remove is never `rm -rf`ed without that force.
- **#5 Poller fallback.** A tracked PR missing from the batched `gh pr list` is read with
  `gh pr view <n> --repo … --json state,mergedAt,mergeCommit,headRefOid,baseRefName`.
- **#6 Rebase** re-resolves the target tip and merge base inside the serialized unit (after the
  board flush).
- **#7 Processes.** `runCommand` kills the whole tree on timeout (`taskkill /T /F` on win32) and
  resolves on `exit` or after a 2 s grace period. Pushes use their own per-repository lock, not the
  root git queue.
- **#9 SSH.** `core.sshCommand`, when configured, is passed as `-c core.sshCommand=<value> -o
  BatchMode=yes`; `GIT_SSH_COMMAND="ssh -o BatchMode=yes"` is set only when neither the environment nor
  the repository configures SSH (a user's own `GIT_SSH_COMMAND` wins, as in git).
- **#10 Revert patches** keep the raw `index <a>..<b>` line, so `git apply --reverse --3way` can find
  the base blobs (tested with a hunk whose trailing context changed since).
- **#11** "What was asked" is neutralized like the agent text. **#12** The reconciliation grep is
  anchored: `-E --grep=^Specboard-Task: TASK-x$`. **#13** Continue / Continue as task hold an in-memory
  guard per session id around find + create (a concurrent second call gets 409 `busy`).

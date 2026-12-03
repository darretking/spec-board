# M5 MCP notes

Verified against the installed `@anthropic-ai/claude-agent-sdk` 0.3.335 (`sdk.d.ts`) and the
transitively installed `@modelcontextprotocol/sdk` 1.32.2.

## Transport choice (R5-7)

- Board sessions do **not** use HTTP or tokens. Each session gets an in-process toolset:
  `createToolset(deps, caller)` in `src/mcp/tools.ts` returns `SpecboardTool[]`
  (`{name, description, inputSchema: ZodRawShape, handler}`) with the caller identity in a closure.
- `ClaudeAgentRunner` wraps it: `createSdkMcpServer({name: 'specboard', alwaysLoad: true, tools: tools.map(t => tool(t.name, t.description, t.inputSchema, …))})`
  as `mcpServers.specboard`, plus `allowedTools: ['mcp__specboard__*']` (R5-9). The fake runner's
  `call_tool` step calls the same handlers directly. Handlers validate their arguments with the same
  Zod shape (`z.object(shape).safeParse`) on both paths, so unknown keys (e.g. a `request` the
  model invents) are dropped and the caller's own entity is always used.
- `sessions.mcp_token` stays unused; the HTTP `/mcp` endpoint with sha256-stored terminal tokens
  is M7/M10 (R5-7, R5-8). `@modelcontextprotocol/sdk` is currently only a transitive dependency
  (1.32.2, v1.x); M7 pins it per R5-8.
- Caller type: `McpCaller = SessionCaller | TerminalCaller` (`src/mcp/types.ts`); the per-kind
  registry is `toolNamesFor(caller)` (terminal: spec_index, read_spec, list_todos, get_todo,
  create_todo).

## Exact SDK API used

| Item | SDK (exact) |
|---|---|
| server | `createSdkMcpServer(options: {name, version?, instructions?, tools?, alwaysLoad?, timeout?}) → McpSdkServerConfigWithInstance` (`{type: 'sdk', name, timeout?, instance}`) |
| tool | `tool(name, description, inputSchema: AnyZodRawShape, handler: (args, extra) => Promise<CallToolResult>, extras?)` — a Zod raw shape (zod 4 is installed), not JSON Schema |
| always loaded | `alwaysLoad: true` on the server (applied as `_meta['anthropic/alwaysLoad']` per tool) |
| result | `{content: [{type: 'text', text}], isError}` |
| health | init message `mcp_servers[].status`; `failed` / `needs-auth` for `specboard` → runner `error` + synthesized `turn_end {isError}` (unchanged from M4) |

## Timeouts (R5-9)

- `MCP_TOOL_TIMEOUT` (env) / `timeout` (per server, ms, values < 1000 ignored): hard wall-clock limit
  per tool call; progress notifications do not extend it. For SDK (in-process) servers the d.ts says
  the default is "effectively unbounded". Specboard sets neither: every tool is a synchronous board
  write except `finish_planning`, which awaits one `git rev-parse HEAD` in the request worktree.
- `MCP_TIMEOUT` (env) is the server start/connect timeout of Claude Code; it does not apply to an
  in-process SDK server in practice (no process to start). Not set.
- The session env scrub (`src/util/env.ts`) does not touch `MCP_*`, so a user's own
  `MCP_TOOL_TIMEOUT` / `MCP_TIMEOUT` still reaches the CLI.

## Decisions recorded for M5

- **§4 no spec impact**: implemented as a zero-file planning proposal (R5-6). `createProposal`
  accepts `files: []` only when `originTask` is null; accepting it writes no spec/index/changelog,
  commits `board/` + `spec/_proposals/` only as `board: PROP-nnn <title> (REQ-nnn) — plan approved,
  no spec changes` (no commit when board autocommit is off or outside git). No `approve-plan` route.
- **R5-14 at accept**: a new ADR whose number is now used by an existing spec file fails with
  `409 adr_conflict` (not forceable); the user rejects the plan so it is redone with a free number.
- **Question flags**: opening a card no longer clears `question` flags (they clear when answered or
  when the questions are closed, R5-11); `approve`/`proposal` flags stay keyed by proposal (R3-9).

## Review fixes (independent M5 review)

- Task titles from any caller are one line (`oneLine`, no `#`), ≤ 120 characters; descriptions and
  acceptance criteria go through `normalizeEmbeddedMarkdown`, which now also closes an unclosed code
  fence, on create and on PATCH.
- `create_todo` with a parent requires an `active` request (request sessions use `create_task`).
- A clarifier cannot `ask_user` once confidence is reached or clarification was skipped. A queued
  request launch whose role no longer fits is re-routed to the role needed now (queued messages are
  folded into that launch); when no role can run, pending messages raise needs-you `error`.
- Tools refuse callers whose session is not `running`/`starting` or is no longer the orchestrator's
  live handle.
- A task's open questions are closed on stop, abandon, done, the cancel cascade, and when a reply-box
  message is sent to it.
- Answers go to `requestRoleFor(request)` for REQ entities and to the role of the asking session for
  tasks.
- `propose_spec_change(files: [])` clears the staged planning proposal; `finish_planning` requires
  staged files ⇔ a Spec impact that does not start with "None".
- `create_task.order` is bounded by the drafts and renumbers them; `spec_index` ignores the caller
  request's own staged ADRs; `resetPlanning` deletes planner-created drafts only.
- `skip_clarification` is refused (409) when already skipped, when confidence is reached, or while a
  planner runs or is queued.
- **Startup auto-clarify:** after `recover()`, `startServer` calls `orchestrator.autoClarifyPending()`:
  every user-created (`created_by` absent), not-skipped `intake` request with no session at all starts
  clarifying (kind `request`) when the project's `auto_clarify` is on — covering requests filed by the
  CLI while no server ran.

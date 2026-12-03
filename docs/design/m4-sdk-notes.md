# M4 SDK notes: `@anthropic-ai/claude-agent-sdk` 0.3.335 (Claude Code 2.1.335)

Verified against the installed type definitions (`node_modules/@anthropic-ai/claude-agent-sdk/sdk.d.ts`,
`sdk-tools.d.ts`) and, where types are silent, the bundled `sdk.mjs`. Every item the M4 contract
(§1–§10, R4-n) relies on is listed with the exact API used in `src/agent/claude.ts`, and whether a
fallback was needed.

## Query and streaming input

| Contract | SDK (exact) | Status |
|---|---|---|
| `query({prompt: AsyncIterable<SDKUserMessage>, options})` | `query(_params: {prompt: string \| AsyncIterable<SDKUserMessage>; options?: Options}): Query` | exists |
| one query per handle | `Query extends AsyncGenerator<SDKMessage, void>` | used as-is |
| input channel | our `EventChannel<SDKUserMessage>` passed as `prompt`; ended in `close()` | — |
| pushed message | `SDKUserMessage {type:'user', message: MessageParam, parent_tool_use_id: null, uuid?: UUID, priority?: 'now'\|'next'\|'later'}` | exists; we send `uuid` = `messageUuid(dbId)` (a fixed-prefix v4-shaped uuid encoding the DB message id) and `priority: 'next'` |
| injectable for tests | `ClaudeRunnerOptions.query?: QueryFn` | the default is a lazy `import('@anthropic-ai/claude-agent-sdk').query` |

## Options used

| Contract | Option (exact) | Notes |
|---|---|---|
| cwd | `cwd` | the runner refuses a cwd inside `projectRoot` |
| system prompt | `systemPrompt: {type:'preset', preset:'claude_code', append}` | exists (also `snapshot`, unused) |
| settings sources | `settingSources: SettingSource[]` (`'user'\|'project'\|'local'`) | implementer `['project']`; read-only roles `[]` + repo `CLAUDE.md` appended (R4-13) |
| permission mode | `permissionMode: 'default'\|'acceptEdits'\|'bypassPermissions'\|'plan'\|'dontAsk'\|'auto'` | we use only `'plan'` and `'default'`. Note: when omitted the CLI may pick `'auto'`, so it is always set explicitly |
| canUseTool | `canUseTool: (toolName, input, {signal, toolUseID, suggestions?, blockedPath?, decisionReason?, …}) => Promise<PermissionResult>`; `PermissionResult = {behavior:'allow', updatedInput?} \| {behavior:'deny', message, interrupt?}` | exists |
| PreToolUse hook | `hooks: {PreToolUse: [{matcher?, hooks: HookCallback[]}]}`; `HookCallback = (input: HookInput, toolUseID, {signal}) => Promise<HookJSONOutput>`; `PreToolUseHookInput {hook_event_name:'PreToolUse', tool_name, tool_input, tool_use_id}`; deny output `{hookSpecificOutput: {hookEventName:'PreToolUse', permissionDecision:'deny', permissionDecisionReason}}` | exists. We return `{}` (no decision) or deny — never `'allow'` (R4-2) |
| disallowed tools | `disallowedTools: string[]` | exists |
| resume | `resume: string` | exists |
| rewind | `resumeSessionAt: string` ("resume messages up to and including the message with this UUID"; any chain uuid, typically the assistant uuid) | **exists** → undo uses the `resume_at` path (§6 step 3, first option) |
| rewind guard | `resumeDropsTurn: string` (prompt uuid of the discarded turn; refusal = `error_during_execution` whose message starts `Resume rejected by --resume-drops-turn:`) | exists. We pass the turn's first user-message uuid (`turns.first_user_uuid`) when known. A refusal is mapped to the recovery path (plain resume + "The last turn was undone…" note), never retried |
| fork | `forkSession: boolean` | exists; **not used** (resumeSessionAt is preferred per §6) |
| MCP | `mcpServers: Record<string, McpServerConfig>` | see "Specboard tools" below |
| model | `model: string` | setting `model_<role>` → `model` → none |
| executable | `pathToClaudeCodeExecutable: string` | see "Binary resolution" |
| env | `env: Record<string, string\|undefined>` — **replaces** the child env entirely (not merged) | we pass `process.env` minus `SPECBOARD_*`, `CLAUDECODE`, `CLAUDE_CODE_ENTRYPOINT`, `CLAUDE_AGENT_SDK_VERSION`, `CLAUDE_CODE_SSE_PORT`, plus `opts.env`. Auth variables are untouched. The SDK itself then sets `CLAUDE_CODE_ENTRYPOINT=sdk-ts` and `CLAUDE_AGENT_SDK_VERSION` |
| abort | `abortController: AbortController` | owned by the handle |
| plans dir (R4-1) | `settings: Settings \| string` (flag-settings layer); `Settings.plansDirectory?: string` ("relative to project root; default ~/.claude/plans/") | exists. We pass the absolute `<SPECBOARD_HOME>/plans/<session-row-id>`. **Fallback** in case the CLI resolves it differently: the runner also remembers the content of any plan-mode `Write` of a `.md` file (even one the policy denied) and uses it when the directory is empty |
| R4-2 | `Settings.useAutoModeDuringPlan?: boolean` | exists; set to `false` |
| process control | `spawnClaudeCodeProcess: (SpawnOptions {command, args, cwd, env, signal}) => SpawnedProcess` | used (real runs only) to own the child pid so `close()` can `taskkill /T /F` the tree on win32 (R4-11). stderr is captured for error messages via our own pipe and the `stderr` option |

## ExitPlanMode

- `ExitPlanModeInput` (sdk-tools.d.ts) has **no `plan` field**: `{allowedPrompts?: …; [k: string]: unknown}`.
  `ExitPlanModeOutput` has `plan: string | null` and `filePath?` — but we deny the call, so there is no
  output. Hence R4-1: plan text = `input.plan` if a string (future-proof), else the newest non-empty
  `.md` in the session's plans directory, else the remembered plan-mode `.md` write (fallback above).
  Empty → "no plan" (R2-1): denied with "No plan found… write your plan … then call ExitPlanMode again".
- Intercepted only in the PreToolUse hook; `canUseTool` denies it too (no event). Plan events are
  de-duplicated per turn by content.
- `EnterPlanMode` exists as a tool (`EnterPlanModeInput {}`) → disallowed in edit mode.

## Messages (SDKMessage union) and mapping

| Contract | SDK | Mapping |
|---|---|---|
| system/init | `SDKSystemMessage {type:'system', subtype:'init', session_id, tools: string[], mcp_servers: {name, status, source?}[], model, permissionMode, …}` | `session` (every message carries `session_id`; a change → a new `session` event, covering resume/fork) |
| assistant | `SDKAssistantMessage {type:'assistant', uuid, session_id, parent_tool_use_id, message: BetaMessage, error?: SDKAssistantMessageError, user_message_uuid?, user_message_uuids?}` | `text` / `tool` with `messageId = uuid`; sub-agent frames (`parent_tool_use_id` set) are not shown |
| auth error | `SDKAssistantMessageError = 'authentication_failed' \| 'oauth_org_not_allowed' \| 'billing_error' \| 'rate_limit' \| …` | `error` event with the login hint |
| tool results | `SDKUserMessage` with `tool_result` content blocks (`tool_use_id`, `content`, `is_error`) | `tool_result {name (from the tool_use id), ok: !is_error, summary: first 200 chars}` |
| result | `SDKResultSuccess {subtype:'success', is_error, result, usage, total_cost_usd, user_message_uuid(s)?, queued_turn_count?, uuid}` / `SDKResultError {subtype:'error_during_execution'\|'error_max_turns'\|'error_max_budget_usd'\|'error_max_structured_output_retries', errors: string[], …}` | `turn_end`: `isError = subtype !== 'success' \|\| is_error`; summary = first paragraph of `result`, or `errors.join('; ')`; usage = `result.usage` as-is (per turn in streaming input, R4-15); `costUsd` = delta of cumulative `total_cost_usd`; `lastMessageId` = last main-thread assistant uuid |
| rate limits | `SDKRateLimitEvent {type:'rate_limit_event', rate_limit_info: {status:'allowed'\|'allowed_warning'\|'rejected', resetsAt?, rateLimitType?, utilization?, errorCode?, …}}` | `rate_limit {info}` (orchestrator persists it in `rate_limits`); `rejected` → also an `error` with the reset time |

**Cost baseline on resume:** the d.ts says a resumed/forked session "continues from the total its
transcript saved", so the first result of a resumed process already includes earlier turns. The
runner therefore takes `StartSessionOptions.priorCostUsd` (the orchestrator sums `turns.cost_usd`
for that Claude session id) as the baseline; if the reported total is below it, the total is used.

## Plan-limit windows (M8, R6-14)

Verified in `sdk.d.ts` (0.3.335): `SDKRateLimitEvent {type: 'rate_limit_event', rate_limit_info: SDKRateLimitInfo, uuid, session_id}` with
`SDKRateLimitInfo {status: 'allowed' | 'allowed_warning' | 'rejected'; resetsAt?: number; rateLimitType?: 'five_hour' | 'seven_day' |
'seven_day_opus' | 'seven_day_sonnet' | 'seven_day_overage_included' | 'overage'; utilization?: number; overageStatus?; overageResetsAt?;
isUsingOverage?; surpassedThreshold?; errorCode?: 'credits_required'; …}`.

- The **window** is `rateLimitType` (exact field name). `Store.addRateLimit` stores it in `rate_limits.window` (NULL when absent,
  shown as "Plan limit"); `GET /api/usage` returns the latest payload per window.
- `resetsAt` is epoch **seconds** (values below 1e12 are multiplied by 1000); `utilization` is a fraction 0–1 and is often absent.
- Nothing is estimated: no payload → `limits: {available: false}`; a window whose `resetsAt` has passed is shown as
  "reset — no current data"; every window shows "as of <observedAt>".

## user_delivered (R4-6)

- Exists: `user_message_uuid` / `user_message_uuids` on assistant frames and results (client uuids
  of user messages a turn consumed). The runner emits `user_delivered {text, messageId}` for each
  pushed uuid it sees there, or when the SDK echoes a user message with that `uuid`.
- Fallbacks: a user echo with string content is matched by text; and at a `result` with no
  `queued_turn_count > 0`, every message pushed before it is considered delivered.
- `send()` returns `'queued'` between a `result` and the next push without pushing; the
  orchestrator's D-30 path re-sends with `{continueTurn: true}` (an added `SendOptions` flag), which
  pushes and starts the next turn. `holdsQueued: false` tells the orchestrator the runner does not
  keep such messages.

## Control

| Contract | SDK | Notes |
|---|---|---|
| setMode | `Query.setPermissionMode(mode): Promise<{mode?} \| undefined>` | `'plan'` / `'default'` |
| interrupt | `Query.interrupt(): Promise<SDKControlInterruptResponse \| undefined>` | errors ignored when idle |
| close | `Query.close(): void` ("terminate the underlying process") | plus input end, abort, and on win32 `taskkill /T /F /PID` of the child we spawned |
| rewindFiles | `Query.rewindFiles(userMessageId)` (needs `enableFileCheckpointing`) | exists; **not used** (R4-8: git is the source of truth) |

## Specboard tools (M5 interface, R5-7/R5-9)

- `createSdkMcpServer({name, version?, instructions?, tools?: SdkMcpToolDefinition[], alwaysLoad?: boolean}) → McpSdkServerConfigWithInstance` (`{type:'sdk', name, instance}`).
- `tool(name, description, inputSchema: AnyZodRawShape, handler: (args, extra) => Promise<CallToolResult>, extras?: {annotations?, searchHint?, alwaysLoad?})`.
  **The input schema must be a Zod raw shape** (Zod 3 or 4; `zod@4` is installed as the SDK's peer),
  e.g. `{ text: z.string() }` — not a JSON Schema object. `SpecboardTool.inputSchema` is therefore a
  Zod raw shape; the handler result `{text, isError}` is wrapped as `{content:[{type:'text', text}], isError}`.
- The runner passes `mcpServers: {specboard: createSdkMcpServer({name:'specboard', alwaysLoad: true, tools})}`.
  `alwaysLoad` exists (server-level and per tool).
- **No `allowedTools` entry (M12).** Until M12 the runner also passed `allowedTools: ['mcp__specboard__*']`.
  The SDK (0.3.335, `sdk.mjs`) then emits `process.emitWarning(..., {code: 'CLAUDE_SDK_CAN_USE_TOOL_SHADOWED'})`
  — "canUseTool will not be invoked for: mcp__specboard__*. Bare allowedTools entries auto-approve the
  whole tool before the callback is consulted … or remove the bare names from allowedTools so they fall
  through to canUseTool" — on every session start. Choice: **remove the entry** (not a warning filter).
  Without it the Specboard tools fall through to `canUseTool`, and `decide()` (policy.ts) allows every
  `mcp__specboard__*` call for every role and mode, so they still run without a prompt; the per-tool
  scope checks stay server side in the toolset (R5-7), and the PreToolUse hook stays the enforcement
  point for everything else (R4-2: it returns deny or nothing). `sdk.d.ts`: `allowedTools` only
  "auto-allowed without prompting"; `canUseTool` is "called before each tool execution". Test:
  claude-runner.test.ts (no bare entry; canUseTool allows `mcp__specboard__report_status`); live smoke test
  test/live/sdk-tools-live.test.ts (plan-mode report_status, read-only reviewer read_spec; opt-in).
- init `mcp_servers[].status` for `specboard` = `failed` or `needs-auth` → `error` + synthesized
  `turn_end {isError}`.

## Binary resolution and auth

- The SDK resolves its native binary with `require.resolve('@anthropic-ai/claude-agent-sdk-<platform>-<arch>/claude[.exe]')`
  (linux tries `-musl` variants). Here: `node_modules/@anthropic-ai/claude-agent-sdk-win32-x64/claude.exe`.
  The runner reproduces this lookup (`bundledClaudePath()`) so doctor can show it, and always passes
  `pathToClaudeCodeExecutable`: setting `claude_path` → bundled → installed (`claude.exe` on PATH, or
  the npm package's `cli.js` next to a `.cmd` shim; never the shim itself, R4-15).
- Missing binary: the SDK throws `Native CLI binary for <platform>-<arch> not found…` /
  `Claude Code executable not found at <path>…` from the iterator.
- Not logged in: no dedicated message type — it surfaces as an assistant frame with
  `error: 'authentication_failed'` and/or an error result, or as an iterator throw (process exit).
  Both paths end the turn with `isError` and the hint "Run `claude` once in a terminal and log in".
- Non-resumable session: no typed error; detected as an iterator throw or error result before any
  assistant frame whose text matches "No conversation found…"/"Resume rejected…" → `resume_failed`
  (a new `AgentEvent` variant). The orchestrator then starts fresh with a recap prompt and the system
  message "Previous session could not be resumed; started a new one" (§5).

## Review follow-ups (M4 review #1, #6, #7, #14)

- **#1 Continuation turns.** `SDKResultSuccess/Error.queued_turn_count?: number` — ">0 means at least one
  more user turn (and result) follows without further input". Such a result is mapped to
  `turn_end {continues: true}`: the orchestrator closes the turn row (commit, usage) and opens the
  next one with `commit_before`, with no exit event and no release; the runner stays in the
  "running" phase (send() answers `'delivered'`).
- **#6 Background tasks.** `CLAUDE_CODE_DISABLE_BACKGROUND_TASKS` exists (named in the d.ts on
  `Query.backgroundTasks()`: "throws when background tasks are disabled for the session
  (`CLAUDE_CODE_DISABLE_BACKGROUND_TASKS`)") and in the bundle. Every session env sets it to `1`, so a
  turn cannot leave Bash commands or sub-agents running after its result.
- **#7 Env scrub** (`src/util/env.ts`, used for sessions and setup scripts): removes `SPECBOARD_*`,
  `CLAUDECODE`, `CLAUDE_PID`, `CLAUDE_EFFORT`, `CLAUDE_AGENT_SDK_*` and every `CLAUDE_CODE_*` except an
  allowlist of auth / provider / network names found in the bundle: `CLAUDE_CODE_OAUTH_TOKEN`,
  `_OAUTH_REFRESH_TOKEN`, `_OAUTH_SCOPES`, `_OAUTH_CLIENT_ID`, `_USE_BEDROCK`, `_USE_VERTEX`,
  `_USE_FOUNDRY`, `_USE_ANTHROPIC_AWS`, `_USE_ANTHROPIC_GOOGLE_CLOUD`, `_USE_GATEWAY`, `_USE_MANTLE`,
  `_SKIP_{BEDROCK,VERTEX,FOUNDRY,ANTHROPIC_AWS,ANTHROPIC_GOOGLE_CLOUD,MANTLE}_AUTH`,
  `_API_KEY_HELPER_TTL_MS`, `_CLIENT_CERT`, `_CLIENT_KEY`, `_CLIENT_KEY_PASSPHRASE`, `_CERT_STORE`,
  `_PROXY_AUTH_HELPER_TTL_MS`, `_PROXY_RESOLVES_HOSTS`, plus `CLAUDE_CODE_GIT_BASH_PATH` (Windows
  machine configuration Claude Code needs to find Git Bash). `ANTHROPIC_*` and `CLAUDE_CONFIG_DIR`
  are not touched.
- **#14 Plans directory — verified live.** The d.ts documents `plansDirectory` as "relative to project
  root". In a live run an **absolute** value was ignored: the CLI told the model to write
  `~/.claude/plans/<slug>.md`, which the policy denies (`.claude` is protected). The model then gave up
  without calling ExitPlanMode, so the turn had no plan. The fix:
  - In a git worktree, the plans directory is `<cwd>/.specboard-plans`. It is stable per task across
    relaunches and git-ignored through the repository's `info/exclude`, so plan files are never
    committed. The runner passes it as the **relative** `plansDirectory: '.specboard-plans'`.
    Scratch (non-git) sessions keep `<SPECBOARD_HOME>/plans/<project>/<entity>` and pass it absolute.
  - A plan-mode write outside the directory is denied with a message that names the directory.
  - With these changes the next live run produced a plan (637 chars) through ExitPlanMode.
  Plan text is read in this order: `input.plan` → the plan-mode `.md` file the model last wrote or
  edited (read back from disk at ExitPlanMode) → the newest `.md` in the plans directory → the
  content of a denied plan-mode Write.

## Contract items that do not exist as written

- `ExitPlanModeInput.plan` — does not exist (handled per R4-1 above).
- A dedicated auth-error message type — does not exist (see above).
- A typed "resume failed" signal — does not exist (text match, above).
- `user_delivered` echo — exists via `user_message_uuid(s)`; text-match and result-time fallbacks kept.

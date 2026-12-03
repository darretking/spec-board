# Milestone 5 contract: MCP server core, clarifier and planner (request flow end to end)

Binding: `docs/brief.md` §3 (request level), §4 (agent instructions), §6 (MCP tools); 
`architecture.md` (actors/identity D-24, containment); D-n, R2-n, R3-n, R4-n; m3 (`createProposal`),
m4 (runner, policy, request worktrees). M1–M4 are done.

**Sequencing note.** The brief puts the MCP server in milestone 7, but the clarifier and planner
cannot work without `ask_user`, `propose_spec_change` and task creation. M5 therefore delivers the
MCP server and the tools these roles need; M7 adds subtasks, Lead mode, `wait_todo`,
`message_todo`, `merge_subtask` and terminal (outside) clients.

## 1. MCP server — `src/mcp/`

- Transport: Streamable HTTP at `POST/GET /mcp` on the Specboard server, using
  `@modelcontextprotocol/sdk` (`McpServer` + `StreamableHTTPServerTransport`, stateless per
  request or per session — record the choice). Verify the current package API first and note it in
  `docs/design/m5-mcp-notes.md`.
- Auth (D-24): `Authorization: Bearer <session token>`. The server mints a random 32-byte token
  per agent session when the session starts (`sessions.mcp_token`), passes it to the runner as
  `opts.mcp = {url, token}` → SDK `mcpServers: {specboard: {type:'http', url, headers}}`, and
  revokes it (`mcp_token = NULL`) when the session row leaves `running`/`idle`. The user token is
  rejected on `/mcp`; session tokens are rejected on `/api/*`. The caller record =
  `{projectId, sessionId, entityId, role, taskId|null, requestId}` from the sessions row.
- Tool names are `mcp__specboard__<tool>` inside Claude Code; the policy (m4 §2) allows them;
  each tool checks scope server-side.
- Every tool result is short text (plus structured JSON where useful). Errors are tool errors with
  a human-readable message (never stack traces).

## 2. Tools in M5

| Tool | Roles | Behaviour |
|---|---|---|
| `spec_index()` | all | Returns spec/index.md plus the file list (path, title) of the accepted spec (user checkout, LF). |
| `read_spec(path?)` | all | `normalizeSpecPath` + safe target; returns `{path, content (LF), base: "sha256:<hex>" or "absent"}` — the `base` the agent must pass back in `propose_spec_change` (R3-4). Without `path` = `spec_index()`. |
| `report_status(text)` | all | `setStatusLine(entity, text)` (≤140 chars). |
| `ask_user(question, options?)` | all | D-29 non-blocking: records a `questions` row (session, turn), appends a `question` message, raises needs-you `question`, returns "Question posted. End your turn now; the answer will arrive as the next message." At most 4 questions open per entity; `options` ≤ 6 strings. |
| `propose_spec_change(files: {path, content|null, base}[], title, summary, rationale)` | planner (planning proposal), implementer (drift) | Calls `createProposal(caller, …)`; request/origin derived from the caller (R3-3). Planner: allowed once per planning round (a second call before accept/reject supersedes the first: proposal `supersede` then new). Implementer: drift proposal for its own task. Returns the proposal id. |
| `record_clarification(confidence, round_summary, assumptions[])` | clarifier | Writes the request's `confidence` and appends to "Clarification log" (`- Round n (date): <summary>`) and "Assumptions" sections; when `confidence ≥ threshold` fires request `clarified` (system) and returns "Confidence reached; end your turn — the planner takes over." |
| `skip_clarification(reason)` | clarifier | Request `skip_clarification` (agent, callerEntityId = request). |
| `set_acceptance_criteria(markdown)` / `set_plan(markdown)` | planner | Write the request's "Acceptance criteria" / "Plan" sections (normalizeEmbeddedMarkdown). |
| `create_task(title, description, acceptance, spec_refs[], depends_on[], order?)` | planner | `createTask(caller agent, createdVia:'planner')` under the caller's request → `draft`; `depends_on` may reference other tasks of the same request (by id returned earlier); validated, no cycles. Takes plan_first/review settings from the request's `task_defaults` (R2-15d). Max 12 tasks per planning round. |
| `finish_planning()` | planner | Requires ≥ 1 draft task and a pending planning proposal (or `spec impact: none` — see §4); fires request `propose`; raises needs-you `approve` (detail `PROP-nnn: <title>`); returns "Done. End your turn." |
| `create_todo(title, description, parent?)` | all | D-12: no parent → new request (`created_by: agent`, intake); parent = a request/task id in the same project → task `createdVia:'todo'` (plan_first forced). Returns the id. |
| `list_todos(filter?)` / `get_todo(id)` | all | Read the board (filter: `status`, `request`); compact text. |

## 3. Clarifier (request worktree, read-only policy)

- Trigger: user clicks **Start clarifying** on an intake request (request event `start_clarifying`
  becomes routable now), or automatically when a request is created and the project setting
  `auto_clarify` (default true) is on. Enqueue kind `request` (role clarifier) — counts against
  `max_agents` (D-33).
- Prompt: the request text, the request file's current sections, the threshold, and the brief's
  rules: read the relevant spec via `spec_index`/`read_spec`; ask in batches of ≤ 4 via
  `ask_user`; after each batch of answers call `record_clarification`; check conflicts with the
  existing spec and mention them as questions; trivial request → `skip_clarification(reason)`.
- Answers: the UI's question card (brief §9) shows open questions with option buttons or a
  free-text field; answering all open questions of a round posts one user message
  ("Answers:\n1. …") and enqueues kind `answer`. Unanswered questions keep needs-you `question`.
- Exit: when the request is `clarifying` and `confidence ≥ threshold` (or skipped), the
  orchestrator ends the clarifier session and enqueues the planner (kind `request`, role planner)
  automatically.
- After a rejected proposal the clarifier is restarted with the rejection reason in its prompt
  (D-10 log entry).

## 4. Planner (request worktree, read-only policy + its MCP tools)

- Prompt: the clarified request (all sections), the spec index, the task defaults, and the rules:
  write acceptance criteria and a plan; create small tasks (one focused session each) with
  `create_task`; write ONE spec proposal covering every implied spec change, including new ADRs
  (`decisions/ADR-nnn-<slug>.md`, using the next free ADR number from `spec_index`), via
  `propose_spec_change`; then `finish_planning`.
- A request with no spec impact: the planner calls `finish_planning` after writing "Spec impact:
  none — <reason>" to the request; the request still goes to `proposed` and the user approves the
  plan with an empty proposal (UI shows "No spec changes" and Accept approves the plan only;
  accept creates no `spec:` commit, only the board transition). Implement as a proposal with zero
  files only if `createProposal` allows it; otherwise as a request-level approve route
  `POST /requests/:rid/approve-plan` (user) — choose and record.
- Reject → D-10 path → clarifier restarted with the reason (above).

## 5. Request UI

- Request detail: status, confidence meter, Clarification log, Assumptions, Acceptance
  criteria, Plan, Spec impact (Markdown component), draft tasks (editable via PATCH while draft,
  deletable), and the proposal (opens the proposal dock).
- Question cards (dock): question, option buttons, free-text answer, "Send answers" when all
  questions of the round are answered; needs-you clears when answered.
- Request card texts per state (already in M2/M3) now use live data: clarifying "Clarifying ·
  N% sure" / "N questions waiting for you · Round r"; proposed "Plan + N tasks drafted".
- New request dialog: unchanged; on create, clarification starts automatically if `auto_clarify`.

## 6. Tests

- MCP: token mint/revoke, wrong-token rejection on both surfaces, scope checks per tool (a planner
  token cannot `create_task` for another request; an implementer cannot `finish_planning`),
  `read_spec` base hash round-trips into `propose_spec_change`.
- Fake runner scripts that call MCP tools (extend FakeAgentRunner with a `tool` step that
  performs an HTTP MCP call using the session's token) to drive: intake → clarifying → questions →
  answers → confidence 92 → planner → tasks + proposal → proposed → accept → active with planned
  tasks; and the reject path back to clarifying with the reason in the clarifier prompt.
- E2E through HTTP with the fake runner.
- Live (SPECBOARD_LIVE=1): one real clarifier turn that calls `ask_user` and one planner run on a
  trivial request, cheap model.

## 7. Review decisions (R5-n) — binding, override §1–§6 where they differ

Independent review (incl. the Agent SDK MCP docs and the MCP TypeScript SDK README); all 15
findings accepted.

- **R5-1 Staged planning, one proposal.** The planner's `propose_spec_change` only stages files
  in DB table `planning_drafts(project_id, request_id, round, title, summary, rationale, files JSON)`
  (overwritten per call; base markers checked at staging). `finish_planning(spec_impact)` checks
  ≥ 1 draft task, non-empty Plan and Acceptance criteria, writes "Spec impact", then calls
  `createProposal` once in one synchronous unit (which fires `propose` and raises `approve`). No
  supersede-by-newer-planning-proposal. Implementer drift proposals keep the direct path.
- **R5-2 Planner mutators are gated.** `create_task`, `set_plan`, `set_acceptance_criteria`,
  `propose_spec_change` (planning) and `finish_planning` require request status `clarifying` (or
  `intake` with clarification skipped), no successful `finish_planning` in this round, and the
  calling session to be the entity's current session. `createTask` refuses
  `actor:'agent', createdVia:'planner'` unless the request is pre-proposal.
- **R5-3 Request sessions in the orchestrator.** Launch, turn end, recovery and messaging support
  `REQ-` entities: prompt from request sections (+ answers / rejection reason), `requestId = REQ`,
  mode `edit` with the read-only policy (never `plan`). Stop points: isError → needs-you `error`;
  open question → needs-you `question`, idle; clarifier and request clarified/skipped → release +
  enqueue planner (kind `request`); clarifier with no question and below threshold → needs-you
  `error` ("Clarifier ended without a question or a decision"), never auto re-enqueued; planner
  and request `proposed` → done; planner without a successful finish_planning → needs-you `error`
  with **Retry planning**. Recovery resumes REQ sessions while the request is `clarifying`.
- **R5-4 No cross-role resume.** Sessions store `role` and `round` (bumped on reject). Resume only
  the latest session with the same role and round. Planner always starts fresh; a clarifier after
  reject starts fresh with a recap (request sections + "Rejected: <reason>").
- **R5-5 Batched questions.** `ask_user(questions: {text, options?}[1..4])` — one call per round;
  `questions.round` stored; "Send answers" is enabled when every question of the round is answered
  and the session is idle.
- **R5-6 No spec impact = zero-file planning proposal.** `createProposal` allows `files: []` only
  for planning proposals; accept skips spec/index/changelog writes and commits `board/` only (no
  commit when board autocommit is off); parser and validate accept an empty `## Files`; the dock
  shows "No spec changes" and "Accept approves the plan and moves N tasks to Planned".
  `finish_planning(spec_impact)` carries the Spec impact text.
- **R5-7 In-process MCP for board sessions (no tokens).** Board sessions get an in-process
  `createSdkMcpServer` built per handle; the caller identity lives in a closure. The
  `AgentRunner` contract changes: `StartSessionOptions.mcp` is replaced by
  `tools?: SpecboardToolset` (a transport-neutral list of `{name, description, inputSchema,
  handler}` bound to the caller); ClaudeAgentRunner wraps it with `createSdkMcpServer` (server name
  `specboard`), the fake runner invokes handlers directly. HTTP `/mcp` + bearer tokens are only for
  terminal clients (M7/M10); tokens stored as sha256, compared in constant time.
- **R5-8 Terminal MCP transport (M7/M10).** Pin `@modelcontextprotocol/sdk` v1.x if v2's
  `@modelcontextprotocol/fastify` is not yet released on npm; otherwise v2 + fastify middleware.
  Stateless mode, GET `/mcp` → 405, D-25 Host/Origin rules, routed before the static handler.
- **R5-9 SDK MCP configuration.** `alwaysLoad: true` on the specboard server (if supported),
  `allowedTools: ['mcp__specboard__*']`, init-message `mcp_servers` status `failed`/`needs-auth` →
  runner `error` + `turn_end{isError}`; record `MCP_TOOL_TIMEOUT`/`MCP_TIMEOUT` behaviour in
  m5-mcp-notes.
- **R5-10 Clarification data.** `requestEvent` takes `callerEntityId`; `confidence_threshold` in
  config.yml (default 90) is passed into every `RequestContext`. `record_clarification(confidence:
  int 0–100, round_summary, assumptions[], conflicts[])` logs "Round n (date): <summary> —
  confidence N%" every call, dedupes assumptions by text, writes conflicts to the log, and refuses
  ≥ threshold while questions are open.
- **R5-11 Skips and question cleanup.** `skip_clarification` is user-routable (reason required);
  any skip enqueues the planner. Cancel, activate_direct, skip, handoff and reject close open
  questions (`cancelled`) and clear `question` flags.
- **R5-12 Planner idempotence.** Each fresh planner launch (new round or Retry planning) deletes
  the round's drafts and staged proposal. The cap (12) counts current drafts. `create_task`
  validates `depends_on` (same request, existing, acyclic) and restricts `order` to the request's
  drafts.
- **R5-13 create_todo limits.** A parent request is allowed only when it is `active` or the
  caller's own request. `auto_clarify` applies only to user-created requests. At most 5
  `create_todo` calls per session (more → tool error).
- **R5-14 ADR numbers.** Staging/accept validates that a new `decisions/ADR-nnn-*` number is not
  used by an existing file or another pending proposal (else stale with a clear message).
- **R5-15 UI and seams.** Request detail gets a Conversation tab (shared component with task
  detail), reply box, Stop, and Retry (clarifier/planner); round boundaries in the log; a
  "Planning failed" state. `J` and needs-you clearing cover REQ question/approve flags. The MCP
  caller type is a union `{kind:'session', …} | {kind:'terminal', projectId}` with a per-kind tool
  registry.

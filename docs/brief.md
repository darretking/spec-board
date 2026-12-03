# Build prompt: Specboard — a spec-driven Kanban board that runs Claude Code agents

> Paste everything below this line into Claude Code, in a new, empty repo for the tool itself.
> "Specboard" is a working name; rename it freely.

---

## What you are building

Build **Specboard**, a local web app that runs complex coding projects end to end with Claude Code as the coding agent. It does four jobs:

1. **Intake and clarification.** Every new request (feature, change, bug) is captured, and an agent questions me until it is at least 90% sure it understands what I want.
2. **Planning.** Each clarified request becomes a plan made of small tasks, plus a proposed change to the project spec. I approve both together.
3. **Running the work.** Each task is a Claude Code session working in its own git worktree and branch. The board tracks every session, tells me when one needs me, and lets me review, merge, or open a PR.
4. **One living specification.** A single, always-current spec for each project replaces scattered notes and docs. Agents propose spec changes, and nothing in the spec changes until I accept.

Scope:
- One board and one spec per project repo. Specboard can have several projects registered and switch between them.
- **Claude Code is the only supported agent.**
- It runs as a **local web app**: a background server on `127.0.0.1`, opened in my browser. There is no desktop wrapper.

## Before you write code

Ask me clarifying questions until you are at least 90% confident you understand this brief. Ask in batches of at most 4 questions, and state your confidence after each batch. Then give me a short build plan (milestones in §12) and wait for my go-ahead.

**Verify, don't assume.** This brief relies on Claude Code capabilities that may have changed: the Claude Agent SDK and headless CLI, session resume, plan mode, sending messages into a running turn, MCP server registration, where local session transcripts live, and how usage or plan limits can be read. Check the current official docs (docs.claude.com) for each one before designing around it. Tell me about anything that isn't possible and propose the closest alternative.

---

## 1. Stack and constraints

- Node.js + TypeScript throughout, published as an npm package: `npx specboard start` launches the server and opens the browser.
- **Agent runtime:** drive Claude Code through the Claude Agent SDK, or through the `claude` CLI in headless/streaming mode if that fits better. Put all of this behind a single `AgentRunner` module, even though Claude Code is the only agent.
- **UI:** a single-page app served by the local server. A light framework (for example Preact or Svelte) is fine. Updates are pushed live over server-sent events or a WebSocket.
- **Storage is split:**
  - **In the repo (git):** the spec, requests, and tasks, as markdown files (§2).
  - **Outside the repo:** runtime state in SQLite at `~/.specboard/specboard.db`, covering sessions, turns, the message queue, usage, schedules, settings, and registered projects.
- **Git and GitHub:** use the system `git`. Use the GitHub CLI `gh` for pull requests. If `gh` is missing or not logged in, disable the PR buttons with an explanation.
- Local only: bind to `127.0.0.1`, protect with a random session token in the URL/cookie, and make no network calls except Claude Code's own and `gh`.
- macOS and Linux first, with paths kept Windows-safe.
- Include tests: unit tests (file model, state machine, queue, scheduler) and an end-to-end test that uses a fake `AgentRunner` to take a request from Intake to Merged.

## 2. Files in each project repo

Created by `specboard init` (also available from the UI when adding a project). Init is idempotent and never overwrites existing files.

```
board/
  config.yml                 # project name, base branch, defaults (plan-first, review rounds…)
  requests/REQ-001-<slug>.md
  tasks/TASK-001-<slug>.md
spec/
  index.md                   # map of the spec: every file + one-line purpose
  overview.md  architecture.md  data-model.md  api.md  glossary.md
  features/<feature>.md
  decisions/ADR-001-<slug>.md
  changelog.md               # dated log of every accepted spec change
  _proposals/PROP-001-<slug>.md
.specboard/setup.sh          # optional: runs in each new worktree
.worktreeinclude             # optional: gitignore-style patterns of ignored files to copy into worktrees
```

- **Request file.** Frontmatter: `id`, `title`, `status`, `confidence`, `tasks`, `proposal`, timestamps. Body sections: Original request, Clarification log, Assumptions, Acceptance criteria, Plan, Spec impact.
- **Task file.** Frontmatter: `id`, `parent`, `title`, `status`, `order`, `branch`, `spec_refs`, `parent_task` (for subtasks), timestamps. Body sections: Description, Acceptance criteria, Plan (from its plan turn), Completion summary.
- **Proposal file.** Frontmatter: `id`, `request`, `status` (pending/accepted/rejected), `rejection_reason`, timestamps. Body: a summary, the rationale, and the **full proposed content** of each affected spec file. The UI computes the diffs.

**Ownership rules:**
- The Specboard server is the only writer of `board/` and `spec/` in my main checkout.
- Agents never edit those files. They work through Specboard's MCP tools (§6).
- `board/` changes are committed to the base branch as small batched `board: …` commits, touching only those paths (configurable, default on).
- Spec changes are committed when I accept a proposal.
- If a task branch modifies `spec/` or `board/`, Merge is blocked and the reason is shown.

## 3. Lifecycle

### Request level

1. **Intake.** A new request is captured from the UI, from a Claude Code terminal through MCP, or by an agent through `create_todo`.
2. **Clarifying.** A *clarifier* agent session reads the request and the relevant spec, then asks me questions in batches of at most 4. It shows each batch as an `ask_user` card I answer in the UI, and checks for conflicts with the existing spec. It continues until it is **≥90% confident**, and records the confidence after each round. It records its assumptions explicitly. Trivial requests may skip clarification, with a stated reason.
3. **Proposal.** A *planner* session writes the acceptance criteria and the plan, creates the task files (small tasks, one focused session each), and writes **one spec proposal** covering every implied spec change, including new ADRs. The request is marked **Needs you: approve**.
4. **Accept or reject in the UI.**
   - **Accept** applies the spec change, appends to the changelog, commits, and moves the tasks to **Planned**.
   - **Reject** asks for a reason, then sends the request back to Clarifying with that reason in context.

### Task level

Every task is a conversation: one Claude Code session that I can reply to at any point.

1. **Planned (To Do).** Tasks wait here. They can be started manually, or picked up automatically (§5).
2. **Plan first** (default on, toggle per task). The first turn is read-only (plan mode). The plan waits for me to **Confirm** or **Revise** it before any code changes.
3. **In Progress.** The agent implements the task in its worktree. Each turn ends in a commit.
4. **AI review** (optional, at the plan stage and/or on finished changes). A separate *reviewer* session reviews the work, and the task's agent revises it. The loop runs until the reviewer approves or the chosen number of rounds runs out. The final decision is always mine.
5. **Review.** The finished work waits for me. I can read the Changes tab, reply with more requests (which starts another turn), Undo the last turn, Revert individual changes, Open a PR, or Merge.
6. **Done.** The task becomes Done when its branch is merged into the base branch, by Merge or by a merged PR (detect this with `gh`). Only I trigger this. The request becomes Done when all of its tasks are Done.

**Spec drift.** If an agent finds that the spec is wrong or incomplete while working, it calls `propose_spec_change`, which creates a new proposal linked to its request. The task continues unless the agent judges the drift to be blocking. In that case it calls `ask_user`.

## 4. Agent runtime

- **Branch per task.** Each task runs in its own git worktree under `~/.specboard/worktrees/<project>/<task-id>`, on the branch `specboard/<id>-<slug>`, created from the base branch. Agents never touch my checkout or each other's files.
- **Ready to run.** When a worktree is created:
  1. Copy in the ignored files git leaves behind: `.env*` by default, plus whatever `.worktreeinclude` names (gitignore patterns, `node_modules/` allowed).
  2. Run `.specboard/setup.sh` if it exists, with `SPECBOARD_SOURCE` set to my checkout path. Show its output in the task's log, and show a failure as an error card.
- **Agent instructions.** The server injects role instructions into every session (clarifier, planner, implementer, reviewer). These cover: read the spec through MCP before work, never edit `spec/` or `board/`, use `report_status` while working, use `ask_user` rather than guessing when blocked, stay within the task's scope, and use `create_todo` for anything outside that scope.
- **Commit per turn.** At the end of each turn, commit everything in the worktree with a message of the form `TASK-012: <summary of turn>`.
- **Talk while it works.** I can type into a running task. If Claude Code supports injecting a message into the current turn, deliver it at the agent's next step. Otherwise, queue it and deliver it when the turn ends. Either way, show the message as "queued" or "delivered".
- **Survives a restart.** If the server stops in the middle of a turn, then on the next start it resumes each interrupted session's conversation where it stopped, using Claude Code's session resume.
- **Undo turn.** Resets the task's branch to the commit before the last turn and removes that turn from the conversation (by resuming from the previous point, or the closest equivalent the SDK allows). Warn that anything the agent did outside the worktree is not undone.
- **Queue.** A setting caps how many agents run at once (default 3). Everything else waits in the queue, with its position shown on the card.
- **Auto pickup.** An "Auto" toggle per project. When it is on, free agent slots take Planned tasks first come, first served, respecting `order` and dependencies. Tasks that agents filed themselves always plan first and wait for my confirmation, even with Auto on.
- **Schedules.** A "Repeat" option on a new task (every hour, every day, weekdays, or every week, at a time I choose). Each run is a new task on its own branch. If runs were missed while the server was off, run once when it starts again (not once per missed slot).
- **Usage.** Record tokens and cost per turn, then roll them up per task, per request, and per project. If Claude Code exposes plan-limit information (the 5-hour and weekly windows, and when they reset), show it. If it doesn't, show "not available" rather than estimating.

## 5. Needs-you signals

A task or request is flagged **Needs you** when it stops at a plan, a question (`ask_user`), a spec proposal, finished work, or an error. The flag clears when I open it.

- A count in the header and in the browser tab title (for example `(3) Specboard`), plus a badge on the favicon.
- Browser notifications while the tab is in the background (ask for permission once). Each notification names the card and why it needs me.
- A keyboard shortcut (`J`) opens the next card that needs me, in the order the flags were raised.
- A "Needs you" filter on the board.

## 6. MCP server

The server exposes an MCP server that every agent session is connected to automatically. It can also be added to any Claude Code terminal (§7).

| Tool | Purpose |
|---|---|
| `read_spec(path?)` / `spec_index()` | Read the current accepted spec from the base checkout, so agents always see the latest |
| `propose_spec_change(request, files, rationale)` | Create a spec proposal |
| `ask_user(question, options?)` | Show a question card; the turn waits for my answer |
| `report_status(text)` | Short live status shown on the task card |
| `create_todo(title, description, parent?)` | File a follow-up task (it always plans first) |
| `list_todos(filter?)` / `get_todo(id)` | Read the board |
| `create_subtask(title, description)` | Start a subtask: its own agent, on a branch made from the caller's branch, with no plan step to confirm |
| `wait_todo(id)` | Wait for a subtask to finish and get its summary |
| `message_todo(id, text)` | Message a running subtask or ask it for more |
| `merge_subtask(id)` | Merge a finished subtask's branch into the caller's branch |

**Lead mode.** A "Lead" checkbox on a new task. The lead agent is instructed to split the work into subtasks with the tools above and merge their results. Subtasks are shown nested under their lead on the board.

## 7. Terminal integration

- **Use from your terminal.** A button copies a ready-made `claude mcp add …` command (verify the current syntax). After running it, Claude Code in any terminal can file requests and tasks on the board, wait for them, and message them.
- **Sessions outside the board.** Discover Claude Code sessions I run myself in a registered project's folder (using whatever local session data Claude Code provides). Show them read-only on the board, with what they are doing and their token usage where it's recorded.
- **Take over.** "Continue" on an outside session resumes that session under Specboard, in its folder, so my replies continue it from the board.

## 8. Git and pull requests

- **Changes tab.** A diff of the task's branch against the base branch, file by file. Hovering a change offers **Revert**, which removes just that change from the branch in a new commit.
- **Merge** brings the task's branch into the base branch in my checkout. If my checkout has uncommitted changes that would conflict, refuse and explain why. On a merge conflict, offer to start an agent turn to resolve it on the task branch.
- **Open PR** pushes the branch and opens a pull request with `gh`. The description includes what I asked for, the plan, what the agent did, and links to the relevant spec files. After more turns, **Update PR** pushes again and appends a short update to the description.
- **Open in editor** and **Open in terminal** buttons open the task's worktree. The editor command is configurable, with `code` as the default.
- Merged or abandoned tasks clean up their worktree, with confirmation before deleting an unmerged branch.

## 9. Web UI

The layout and visual style follow the chosen mockup, "Light Swimlanes + Review Panel" (attached separately, or described here).

### Palette

| Name | Hex | Used for |
|---|---|---|
| Chef's Hat | `#F3F4F5` | page background (cards are white) |
| Drifting Cloud | `#DBE0E1` | borders and grid lines |
| Smoky Black | `#100C08` | text, logo block, selected tab |
| Sauce Piquante | `#CA3F16` | primary actions (New request, Accept, Confirm plan, Merge), progress bars, the card that's actively running |
| Merin's Fire | `#FF9408` | everything waiting on me: the Needs-you count, pending proposals, outlines on cards that need me (with Smoky Black text on it) |
| Bacchic Burgundy | `#95122C` | Reject, Undo, destructive actions, deleted diff lines, active navigation, "needs your OK" notes |
| Warm grey | `#5C5651` | secondary text |
| Green | `#1F6F3C` on `#E7F4EC` | added lines in diffs only |

- Fonts: Inter for the UI, JetBrains Mono for IDs, branches, and diffs.
- All text meets 4.5:1 contrast, every control is reachable by keyboard, and touch targets are at least 40px.

### Layout

- **Left sidebar.** Project switcher, then Board, Spec, Proposals (with count), Requests, Usage, Schedules, Changelog, Settings. At the bottom: repo status (base branch, running agents, for example "2 of 3 agents running").
- **Header.** Board title, summary line, Needs-you count, an **Auto** toggle, a filter (All / Needs you / per request), a Group selector, and **+ New request**.
- **Board: swimlanes.**
  - One row per request: ID, title, progress bar, and status line.
  - Six columns: **Intake · Clarifying · Planned · In Progress · Review · Done**.
  - Task cards sit in their column within the row. Subtasks are nested under their lead card.
  - Cards show: ID, title, a short `report_status` or note, branch name on hover, queue position, a running indicator (Sauce Piquante outline), and a Needs-you state (Merin's Fire outline).
  - Cards can be dragged between columns only where the state machine allows it.
  - Outside sessions appear in a separate "Outside the board" row.
- **Right dock panel** (opens beside the board and can be closed). It shows one of:
  - **Proposal review.** File tabs, a diff per file, **Accept and commit** / **Reject with reason…**, and the commit message preview. The related request row is highlighted on the board.
  - **Task detail**, with tabs:
    - *Conversation*: the full session, a reply box that works while the agent runs, and messages marked queued or delivered.
    - *Plan*: with **Confirm** / **Revise**.
    - *Changes*: the diff, with per-change Revert.
    - *Review*: the AI review rounds.
    - *Usage*: tokens and cost.
    - Task actions: **Merge**, **Open PR / Update PR**, **Undo turn**, Open in editor/terminal, Stop.
  - **Question card** (`ask_user`). The question and option buttons, or a free-text answer.
- **New request / new task dialog.** Text, then options: Plan first (on), Lead, AI review (off, or 1–5 rounds, at plan and/or changes), Repeat (schedule), and start now or leave in Planned.
- **Spec view.** A file tree on the left and rendered markdown, read-only. Changed and new files are flagged while a proposal is pending, and each section links to the tasks that reference it.
- **Usage view.** Tokens and cost per task, request, and project over time, and plan-limit windows if available.
- **Settings.** Max concurrent agents, Auto pickup default, default review rounds, plan-first default, base branch, editor/terminal commands, board auto-commit, and the "Use from your terminal" command.

## 10. CLI

- `specboard start [--port]`: run the server and open the browser.
- `specboard init`: scaffold a project (§2), idempotent.
- `specboard request "<text>"`: file a request.
- `specboard list [--json]`: print the board.
- `specboard validate`: check the repo files and report problems with their file paths.
- `specboard doctor`: check `git`, `gh`, Claude Code, Node version, and port availability.

## 11. State machine

Implement request and task states as an explicit, tested state machine, used by the UI, the CLI, MCP tools, and auto pickup alike. It must enforce at least these rules:
- Nothing reaches Done without a merge.
- A plan-first task can't write code before its plan is confirmed.
- Agents can't confirm their own plans, accept proposals, or merge to the base branch.
- Subtasks merge only into their lead's branch.

## 12. Build milestones

1. Repo file model, the state machine, `init`, `validate`, and tests.
2. The server, SQLite runtime state, and the board UI (swimlanes, palette, live updates), using a fake agent runner.
3. Spec view and proposals (diff, Accept/Reject, changelog, commits).
4. The real `AgentRunner`: worktrees, setup, sessions, commit per turn, conversation tab, messaging during a run, resume after restart, undo turn.
5. Clarifier and planner roles: the request-level flow end to end.
6. Plan first, AI review loops, and Needs-you signals (counts, title, favicon, notifications, `J`).
7. The MCP server (all tools), Lead mode, and subtasks.
8. Queue, Auto pickup, schedules, and usage.
9. Git and PR actions: the Changes tab with Revert, Merge, Open/Update PR, open in editor/terminal, worktree cleanup.
10. Terminal integration: the `claude mcp add` command, outside sessions, Continue.
11. The README and a full dry run in a sample "Dream App" repo:
    - Request "add user login".
    - Clarify, then accept the proposal.
    - Auto picks up the tasks, plans them, and I confirm.
    - AI review, then Merge one task and Open a PR for another.
    - Restart the server mid-turn and see the session resume.

At the end of each milestone, show me what works and how to try it before moving on.

## 13. Definition of done for Specboard itself

- A request can go from Intake to Done entirely from the web UI, with Claude Code doing the clarifying, planning, coding, and review.
- No path lets an agent change `spec/` or `board/` directly, confirm its own plan, accept a proposal, or merge into the base branch.
- Agents never modify my checkout. All of their work happens in worktrees.
- Killing the server mid-turn and restarting it resumes every interrupted session.
- Every card that needs me is counted, notified, and reachable with `J`.
- `specboard doctor` passes on a clean machine, all tests pass, and the README is enough to use the tool without reading the code.

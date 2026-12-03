# Specboard

Specboard is a local, spec-driven Kanban board that runs your coding work with **Claude Code** as
the agent. You describe what you want; Specboard clarifies it with you, plans it into small tasks
with an independent AI review of the plan, runs each task as its own Claude Code session in its own
git worktree, and keeps one living specification per repository. It is for developers who already
use Claude Code and want larger changes planned, reviewed and merged step by step, with every
decision left to them.

![The Specboard board: one row per request, columns from Intake to Done, cards that need you and a running task](docs/images/board-light.png)

Everything runs on your machine: a server on `127.0.0.1`, opened in your browser.

## What you can do

- **File a request** and answer the clarifier's questions (up to 4 at a time) until it is at least
  90% sure what you want.
- **Approve a plan**: acceptance criteria, small tasks and **one** spec proposal, checked first by
  an independent plan reviewer. You accept or reject plan and spec together.
- **Run tasks** in their own worktree and branch: a read-only plan you confirm, the implementation,
  an optional AI review of the changes, then **Merge** or **Open PR**. Only you merge.
- **Keep one living spec**: `spec/` in your repo is the source of truth; agents propose changes and
  nothing changes until you accept.
- **See what needs you**: a count in the header, the tab title and the favicon, browser
  notifications, and **J** / **Shift+J** to jump to the next card or project.
- **Let it run**: **Auto** picks up planned tasks when agent slots are free and confirms task plans
  the AI plan review approved; **schedules** repeat a task hourly, daily, on weekdays or weekly; a
  usage-limit pause resumes by itself when your Claude window resets.
- **Right model for each job**: the planner picks Haiku, Sonnet or Opus per task; failures can
  escalate one tier; you can always override.
- **Know it's really done**: a request is verified (tests run, every acceptance criterion
  checked) before it counts as Done.
- **Find your next step fast**: every request and task opens with a *Your next step* card; the
  agents' file reading and searching stays hidden until you ask for it.
- **Review and undo**: per-file diffs with **Revert** for a hunk or a file, and **Undo turn**.
- **Watch the cost**: tokens and estimated cost per task, request and project, plus your Claude
  plan-limit windows when Claude Code reports them.
- **Work from your terminal**: connect the Claude Code in your terminal to the board over MCP, and
  pick up your own Claude Code sessions with **Continue** or **Continue as task**.
- **Try it safely**: a bundled demo project, safe project removal, light and dark themes.

## How it works

```
 You                    Agents                                  Your repo
 ───                    ──────                                  ─────────
 New request ─────────► Clarifier asks questions (≤4 a round)
 Answer        ◄──────┘ until it is ≥ 90% sure
                        Planner: criteria, plan, tasks,
                        one spec proposal
                        Plan reviewer (separate session)
                        checks it; the planner revises
 Accept and commit ◄─── Proposal with the review attached ────► spec/ commit
 Start / Auto ────────► Each task: own worktree and branch
 Confirm plan  ◄─────── Read-only plan (AI plan review)
                        Implementation, AI review of the changes
 Merge / Open PR ◄───── Ready for review ─────────────────────► merge or GitHub PR
```

A task is **Done** when its branch is merged, by **Merge** or by a pull request that GitHub
reports as merged. A request is Done when all its tasks are.

**Structured plans.** Every plan has a header (goal, architecture, tech stack, spec, global
constraints and a short review focus), a file map of every file it touches with the owning task,
and per task its **Files**, **Interfaces** (exact signatures it consumes and produces) and
**Steps**, test first: failing test, run (Expected: FAIL), implement, run (Expected: PASS). Docs-only
tasks use a "no tests" reason instead. Specboard checks the contract (interfaces match, no two tasks
create one file, every review-focus item has a test) before the plan reviewer sees it, and shows
overlaps, placeholders and oversized plans as warnings. Turn it off with `plans.structured: false`.

## Screenshots

<table>
<tr>
<td width="50%"><img src="docs/images/board-dark.png" alt="The board in the dark theme"><br>The board in the dark theme. Amber cards need you.</td>
<td width="50%"><img src="docs/images/project-menu.png" alt="The project menu open in the sidebar"><br>The project menu: switch projects, add one, or remove the current one.</td>
</tr>
<tr>
<td><img src="docs/images/request-questions.png" alt="A request panel with three clarifier questions and answer options"><br>A request being clarified: pick an option or type your own answer.</td>
<td><img src="docs/images/task-plan.png" alt="A task panel on the Plan tab with Confirm plan and Revise buttons"><br>A task's read-only plan, already approved by the AI plan review, waiting for you.</td>
</tr>
<tr>
<td><img src="docs/images/proposal-plan-review.png" alt="The Proposals view with a proposal open, showing its plan review findings"><br>A proposal with its independent plan review: verdict, round and findings by area.</td>
<td><img src="docs/images/task-review.png" alt="The Review tab of a task with an approved review and two low-severity findings"><br>The AI review of a task's plan and changes, with findings by file and line.</td>
</tr>
<tr>
<td><img src="docs/images/spec.png" alt="The Spec view with a file tree, changed and new badges, and a rendered spec page"><br>The spec: files a pending proposal would change are flagged; each page lists its tasks.</td>
<td><img src="docs/images/usage.png" alt="The Usage view with totals, plan-limit windows and tokens per day"><br>Usage: tokens and estimated cost, plan-limit windows, per request and per task.</td>
</tr>
<tr>
<td><img src="docs/images/settings-appearance.png" alt="The Settings page with the Appearance section at the top"><br>Settings, with Appearance (theme and density) at the top.</td>
<td></td>
</tr>
</table>

The full guide with more screenshots is [docs/manual.html](docs/manual.html) (download it and open
it in a browser; it is self-contained).

## Quick start

### Requirements

| Tool | Why | Check |
|---|---|---|
| Node.js ≥ 22.13 | runs Specboard (uses the built-in `node:sqlite`) | `node --version` |
| git | worktrees, branches, commits | `git --version` |
| Claude Code login | the agents. Specboard uses the Agent SDK's bundled Claude Code and **your own login**: log in once with the `claude` CLI or the Claude desktop app | `specboard doctor` |
| GitHub CLI `gh` (optional) | Open PR / Update PR. Without it the PR buttons are disabled with a reason | `gh auth status` |
| Git for Windows bash (Windows, optional) | only if your repo uses `.specboard/setup.sh` (`setup.ps1` works without it) | `specboard doctor` |

macOS, Linux and Windows 11 are supported.

### Install

```sh
git clone https://github.com/darretking/spec-board.git specboard && cd specboard
npm install
npm run build
npm link            # puts `specboard` on your PATH (or use: node dist/cli/index.js …)
specboard doctor    # checks node, git, gh, Claude Code, the port and the runtime folder
```

`specboard doctor --probe` also runs one tiny real Claude Code turn to prove your login works (it
costs a few cents).

On Windows you can also double-click **`start-specboard.bat`** (installs and builds on the first
run, then starts the server) and **`rebuild-specboard.bat`** (after pulling new code; add `start`
to start it afterwards).

### Try the demo project

Run `specboard start`, then click **Try the demo project** on the welcome screen (or run
`specboard demo`). It installs "Dream App", a small app whose request REQ-001 already went through
the whole flow: clarified, planned, two tasks merged and one ready to start. The demo ships inside
Specboard as a pinned git bundle, so nothing is downloaded, and nothing starts by itself. Remove it
any time in **Settings → Remove this project** (with its folder, when nothing of yours is in it).

### Use it on your own repository

```sh
cd path/to/your-project        # a git repository
specboard init                 # creates board/ and spec/ (idempotent, never overwrites)
git add board spec && git commit -m "Add Specboard"
specboard start                # starts the server and opens the board in your browser
```

You can also add a repository from the project menu: **Add project…**.

Then in the browser: **+ New request** → describe what you want → answer the clarifier's
questions → review the proposal (**Accept and commit** or **Reject with reason…**) → start the
planned tasks (or turn on **Auto**) → confirm each plan → review the work → **Merge** or
**Open PR**.

`specboard start --fake` runs everything with a simulated agent instead of Claude.
`specboard demo-seed <empty-folder>` creates an older sample board with requests in every state.

Removing a project only unregisters it: Specboard never deletes your repository, worktrees or
branches. Only the demo's folder can be deleted, after safety checks.

## The board

- **Sidebar**: the project menu (switch, **Add project…**, **Try the demo project**,
  **Remove this project…**), then the views grouped as Work (Board, Requests, Proposals, Spec),
  Activity (Usage, Schedules, Changelog) and Settings. The footer shows the base branch and how
  many agents are running. **Collapse** shrinks it to icons; on a narrow window it is a drawer.
- **Swimlanes**: one row per request; columns Intake · Clarifying · Planned · In Progress ·
  Review · Done. Subtasks are nested under their lead card. Your own Claude Code sessions in the
  project appear in an **Outside the board** row.
- **Cards**: the colour says the state, and an icon in the card's note says it again.
  **Amber** (hand icon) means the card **needs you**: a plan to confirm, a question, a proposal or
  finished work. **Blue** (spinning loader, the card gently pulses) means an agent is running it,
  and the note shows what it is doing. **Grey and faded** (check icon) means done. **Red** (alert
  icon) means it failed or is blocked. Idle cards stay neutral; green is only for buttons.
- **Needs you**: the count is in the header, in the tab title (`(3) Specboard`) and on the
  favicon; you get browser notifications while the tab is in the background. Press **J** to open
  the next card that needs you (oldest first), **Shift+J** for the next project. The header filter
  shows All, Needs you, Plan reviews or one request.
- **Drag** a Planned card to In Progress to start it, or back to Planned to stop it.
- **Right panel**: task detail (Conversation · Plan · Changes · Review · Usage), request detail
  (questions, clarification log, plan, drafts), or the proposal review with per-file diffs.
- **Themes**: light and dark, following your system by default. Change the theme and the density
  (Comfortable or Compact) in **Settings → Appearance**; the choice is stored in your browser.

### Task actions

| Action | What it does |
|---|---|
| Start / Stop | queue the task (Planned → In Progress) or stop its session |
| Confirm plan / Revise… | approve the read-only plan, or send it back with feedback |
| Reply box | talk to the agent at any time: while it works ("delivered") or between turns ("queued") |
| Undo turn | resets the branch to before the last turn and rewinds the conversation. Anything the agent did outside its worktree is not undone |
| Changes → Revert | removes one hunk (or a whole file) from the branch in a new commit |
| Merge | merges the branch into your base branch (squash by default; see `merge_strategy`). Refused if the branch touches `spec/` or `board/`, or if your checkout has conflicting uncommitted changes. On a conflict you can let an agent resolve it on the task branch |
| Open PR / Update PR | pushes the branch and opens/updates a pull request with `gh` |
| Open in editor / terminal | opens the task's worktree |
| Abandon | stops the task and moves it to Done as abandoned (asks before deleting an unmerged branch) |

## What lives where

In **your repo** (committed, reviewable):

```
board/config.yml                 project settings (below)
board/requests/REQ-001-<slug>.md requests: original text, clarification log, assumptions, criteria, plan, spec impact
board/tasks/TASK-001-<slug>.md   tasks: description, criteria, plan, completion summary
spec/index.md                    map of the spec
spec/overview.md architecture.md data-model.md api.md glossary.md
spec/features/<feature>.md
spec/decisions/ADR-001-<slug>.md
spec/changelog.md                dated log of every accepted spec change
spec/_proposals/PROP-001-<slug>.md  proposals (full proposed content of each file)
.specboard/setup.sh | setup.ps1  optional: runs in every new worktree
.worktreeinclude                 optional: ignored files to copy into worktrees (gitignore syntax)
```

Specboard is the only writer of `board/` and `spec/` in your checkout. Board changes are
committed to your base branch as small `board: …` commits (only those paths); accepted proposals
are committed as `spec: PROP-007 <title> (REQ-013)`. If you switch your checkout to another
branch, the board becomes read-only until you switch back.

**Outside the repo** (`~/.specboard`, override with `SPECBOARD_HOME`): `specboard.db` (sessions,
turns, messages, queue, usage, schedules, settings), `secret/token`, `server.json` (the running
instance), and `worktrees/<project>/<TASK-id>/` (one worktree per task, branch
`specboard/<TASK-id>-<slug>`).

## Configuration

`board/config.yml` (per project, committed):

```yaml
name: Dream App
base_branch: main
defaults:
  plan_first: true        # first turn is read-only; you confirm the plan
  review_rounds: 0        # AI review rounds (0–5)
  review_at: [changes]    # plan and/or changes
  auto_pickup: false      # free agent slots take Planned tasks
merge_strategy: squash    # squash | merge | rebase
board_autocommit: true
confidence_threshold: 90  # clarifier stops asking at this confidence
auto_clarify: true        # start clarifying new requests automatically
plan_review:
  rounds: 2               # independent reviews of a request plan (0–3; 0 = off)
  tasks: true             # task plans get an AI plan review
```

### Independent plan review

Every plan an agent writes is checked by a **different agent** before it reaches you: a separate
Claude Code session with its own role, read-only, that never resumes or forks the author's session
and never sees its conversation, only the request, the plan, the draft tasks, the staged spec
proposal and the spec. It records a verdict (approve / changes requested, with findings); it never
approves anything for you.

- **Request plans**: after the planner finishes, the card shows *Reviewing the plan · round n/N*.
  Changes requested with reviews left → the planner revises in the same round and submits again.
  The proposal panel then shows a **Plan review** section (verdict, round, findings grouped by
  area, open findings flagged when the reviews ran out). **Retry plan review**, **Skip plan
  review** and **Propose last plan** appear when a review or revision stops. `plan_review.rounds`
  is the maximum number of reviews per plan (default 2, so one revision can happen); `0` turns it
  off. A project without the key reviews plans (it is on by default); change it on the Settings
  page.
- **Task plans**: with `plan_review.tasks` on, a task that plans first gets an AI plan review
  (`review_at` gains `plan`, at least one round); the changes review stays as configured.
- **The 90% bar**: the plan reviewer also rates how likely the plan is to succeed as written
  (0–100). Below `plan_review.min_confidence` (default 90) it must ask for changes; a request plan
  still below the bar when the reviews run out reaches you flagged, and accepting it needs an
  explicit acknowledgement.

### Models, escalation and verification

- **Model per task**: the planner gives every task a tier (Haiku, Sonnet or Opus) with a reason;
  the plan reviewer checks it and you can change it before you confirm. **Settings → Models**
  shows each role with a **Suggested** model and why (clarifier, implementer, reviewer and
  verifier on Sonnet; planner and plan reviewer on Opus), the model each role will actually run
  on, a tier → model map and **Use suggested settings**. A tier you choose always beats the AI's.
  A project's max tier (e.g. Sonnet) turns Opus off for it.
- **Escalation**: after an agent error, or after a review asks for changes that lead to a
  revision, the next attempt can move up one tier (Retry on Opus / Retry without escalating).
  Login, network and usage-limit errors never escalate.
- **Request verification**: when all of a request's tasks are done, a read-only verifier runs the
  project's test commands (`verify.commands`) in a fresh worktree and checks every acceptance
  criterion with evidence. The request is **Done** only on a pass, or when you mark it done anyway
  with a reason; on a fail it suggests follow-up tasks (it never edits code).
- **Usage limits**: when Claude reports your usage limit, Specboard pauses (nothing new launches),
  marks interrupted work *Paused · resumes 15:00* instead of failing it, and when the window
  resets resumes one session first, then the rest, in the same conversation. A banner offers
  **Resume now** and **Don't auto-resume**; a weekly Opus limit pauses only Opus work.
- **Auto confirms reviewed task plans**: with **Auto** on, a task plan that the AI plan review
  approved at or above the bar is confirmed automatically and implementation continues (recorded
  in the conversation). It still waits for you when the review asked for changes, no review ran,
  the agent asked a question, or the task came from your terminal. Accepting a request's plan and
  spec changes, Merge and Open PR always stay with you. Switch it off in Settings.
- **Concise agents**: by default agents write short, outcome-first messages (Settings: Concise /
  Normal); plans, findings and proposals stay complete.

### Settings

The **Settings** page applies to all projects: Appearance (theme and density, stored in this
browser), max concurrent agents (default 3), port (4317), editor and terminal commands (JSON argv
arrays containing `{path}`), **Models** (above), agent style, Auto plan confirmation, per-project
independent plan review and confidence bar, setup timeout, reviewer's allowed test commands,
notifications, `gh` command, terminal tokens, and a **Clean up** list of stale worktrees.

### Worktree setup

When a task's worktree is created, Specboard copies ignored files git leaves behind (`.env*` by
default plus anything matched by `.worktreeinclude`, e.g. `node_modules/`) and then runs
`.specboard/setup.ps1` (Windows, PowerShell) or `.specboard/setup.sh` (bash) from your **base
branch** with `SPECBOARD_SOURCE` (your checkout), `SPECBOARD_WORKTREE` and `SPECBOARD_TASK` set.
Its output appears in the task's conversation; a failure shows an error card with **Retry setup**.

### Schedules

The New request / task dialog has **Repeat** (hourly, daily, weekdays, weekly at a time you
choose). Each run is a new task on its own branch. Runs missed while the server was off fire once
when it starts again. Manage them in **Schedules**.

### Usage

**Usage** shows tokens and estimated cost per task, request and project over time, plus your
Claude plan-limit windows when Claude Code reports them (otherwise "not available", never an
estimate).

## Use from your terminal

Settings → **Use from your terminal** creates a project-bound token and shows a command like:

```sh
claude mcp add --transport http --scope local specboard http://127.0.0.1:4317/mcp \
  --header "Authorization: Bearer <token>"
```

Run it in the project folder. Claude Code in that terminal can then file requests and tasks on
the board, list them, wait for them and message them. It cannot confirm plans, accept proposals,
merge or change settings; those stay on the board. The command contains the token, so it will be
in your shell history; revoke tokens in Settings.

**Outside sessions**: Claude Code sessions you run yourself in a registered project appear in
the "Outside the board" row. **Continue** talks to such a session read-only from the board;
**Continue as task** forks it into a new task with its own worktree, where it can make changes.

## CLI

| Command | |
|---|---|
| `specboard start [--port n] [--no-open] [--fake]` | run the server (single instance) and open the browser; `--fake` uses a simulated agent |
| `specboard init [dir] [--name] [--base-branch]` | scaffold `board/` and `spec/` (idempotent) |
| `specboard request "<text>"` | file a request on the current folder's board |
| `specboard list [--json]` | print the board |
| `specboard demo [dir]` | install the bundled demo project (default `~/specboard-demo`) |
| `specboard validate [dir]` | check the repo files; prints `path: severity: message` |
| `specboard doctor [--probe]` | check git, gh, Claude Code, Node, the port and the runtime folder |
| `specboard demo-seed <dir>` | create the sample Dream App repo |

## Safety and privacy

- The server listens on `127.0.0.1` only, protected by a random token (cookie for the browser,
  bearer for the CLI), with Host/Origin checks and a strict Content-Security-Policy.
- Agents never run in your checkout: every session works in its own worktree. Clarifier, planner
  and reviewers are read-only. A tool policy (enforced in a Claude Code PreToolUse hook) blocks
  writes outside the worktree, edits to `spec/`, `board/`, `.git`, `.claude` and similar, git
  commands that move branches or refs, and reads of Specboard's own secrets.
- Agents cannot confirm their own plans, accept proposals, or merge into your base branch; those
  are yours. Merge is blocked if a branch changes `spec/` or `board/`.
- Agents run as your OS user, so these rules are defence in depth, not a sandbox: Specboard
  re-checks everything that matters (diffs, branch tips, paths) before acting on it.
- Specboard makes no network calls of its own other than Claude Code's and `gh`'s. The demo project
  is bundled (a pinned git bundle in `assets/demo/`), not downloaded.
- Runtime data (conversations, usage, settings, tokens) stays in `~/.specboard` on your machine;
  the appearance choice is kept in your browser's local storage.
- Specboard's own bookkeeping commits don't run your git hooks; merges do. Board commits,
  accepted proposals, the init and scaffold commits, reverted hunks and the commit after each agent
  turn run with `core.hooksPath` pointed at an empty folder in `~/.specboard`, so a post-commit
  hook (a deploy, say) never fires for them. **Merge** of a task into your base branch keeps your
  hooks: that is your code landing at your click.
- Adding a project with init commits the new `board/` and `spec/` files once
  ("specboard: add board/ and spec/"), and nothing else you have staged.

## Restarting

Stop the server with Ctrl+C. When you start it again, interrupted agent sessions resume where
they stopped (their in-progress work is committed first), queued tasks stay queued, missed
scheduled runs fire once, and a usage-limit pause that expired meanwhile resumes its work.

## Development

```sh
npm run typecheck   # server + web
npm test            # unit, component and end-to-end tests (fake agent runner)
SPECBOARD_LIVE=1 npx vitest run test/live   # opt-in tests against real Claude Code (costs a little)
npm run build
npm run demo:bundle -- <commit>   # maintainers: rebuild assets/demo from the public demo repo
```

The demo project's source is https://github.com/darretking/spec-board-demoproject. `npm run
demo:bundle -- <sha>` clones it into a temp folder, checks that `<sha>` is the tip of `main`, writes
`assets/demo/spec-board-demoproject.bundle` and updates `assets/demo/demo.json` (repo, commit,
bytes, sha256). Commit both files; installs verify them. `SPECBOARD_DEMO_BUNDLE=<absolute path>`
points an install at another bundle file (tests).

Design documents: `docs/brief.md` (requirements), `docs/design/architecture.md`, the per-milestone
contracts `docs/design/m*-contracts.md`, and every design-review decision recorded at the end of
those files. The user manual is `docs/manual.html`; its screenshots are embedded, and the source
images are in `docs/manual-img/`.

## Credits

Plan structure adapted from the writing-plans skill in [obra/superpowers](https://github.com/obra/superpowers) (MIT License).

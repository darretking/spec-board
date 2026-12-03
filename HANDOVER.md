# Specboard — handover

_Last updated: 2026-12-03 (M13 committed). Owner: Darret (GitHub `darretking`), working
on his son's Windows machine._

## 1. Where things are

| What | Where |
|---|---|
| Specboard source | `D:\30_DEV\SpecBoard` → **public** repo https://github.com/darretking/spec-board (`main`) |
| Demo project (source of the bundled demo) | **public** repo https://github.com/darretking/spec-board-demoproject (`main` @ `451c96b`) |
| Dry-run sample app | `D:\30_DEV\DreamApp` → **private** repo https://github.com/darretking/dream-app |
| Runtime data (DB, token, worktrees) | `C:\Users\Christopher\.specboard\` (`specboard.db`, `secret\token`, `worktrees\`) |
| DB backup taken before the Dream App history rewrite | `C:\Users\Christopher\.specboard\specboard.db.bak-before-rewrite` (can be deleted) |
| Design docs | `docs/brief.md` (requirements), `docs/design/architecture.md`, `docs/design/m*-contracts.md` (each ends with its independent-review decisions) |
| User manual | `docs/manual.html` (self-contained, screenshots embedded) · `README.md` |

Git identity for all commits (repo-local, already configured in SpecBoard, DreamApp and the demo
repo): `Darret <2070465+darretking@users.noreply.github.com>`. Never use the son's name/email.

## 2. What is done (committed and pushed)

All milestones from the brief, M1–M11, plus follow-ups (M12, M13 below) — **673 tests passing**,
live tests against real Claude Code passing:

- M1 file model + state machine · M2 server, SQLite, board UI · M3 spec view + proposals ·
  M4 real Claude Code runner (Agent SDK), tool policy, worktrees, commit per turn, resume, undo ·
  M5 clarifier + planner, in-process MCP tools · M6–M8 AI review loops, needs-you, subtasks/Lead
  mode, auto pickup, schedules, usage + plan limits · M9–M10 Changes/Revert, Merge, PRs via gh,
  terminal MCP, outside sessions · M11 README + full dry run (Dream App: "Add user login" →
  clarified, planned, accepted, 2 tasks merged incl. a real GitHub PR, restart mid-turn resumed).
- Dry-run fixes (stale base after GitHub merges, in-app confirm dialogs, 402→2 requests per agent
  turn, etc.).
- **M12 independent plan review** — every plan is reviewed by a separate agent before it reaches
  the user (on by default; `plan_review.rounds: 0` disables).
- Windows 8.3 short-path worktree fix; HTML manual with screenshots.

Every milestone followed: contract → independent design review → build (subagent) → independent
code review → fixes with regression tests → gates (typecheck, full suite ×2, build) → live check.

## 3. M13 demo project + safe project removal — done (committed and pushed)

- **Try the demo project** (welcome screen, project menu, or `specboard demo [dir]`) installs the
  Dream App demo from a pinned git bundle in `assets/demo/` (no network), with REQ-001's full
  spec/proposal/tasks trail. **Remove this project…** unregisters any project; for the demo it
  can also delete the folder after safety checks (links/junctions, protected paths, marker,
  dirty files, ignored files, stashes, extra branches). Dirty worktrees are kept unless you
  separately confirm discarding them.
- Design: `docs/design/m13-demo-project-contracts.md` (R13-1…R13-10). Refresh the bundle with
  `npm run demo:bundle -- <sha>`.
- Independent code review found 2 medium + 3 low + 1 minor issue; all fixed with regression
  tests. Also fixed a real `.git/index.lock` race (all git spawns use `GIT_OPTIONAL_LOCKS=0`,
  board commits retry on a held lock). **673 tests passing.**
- Manual: new sections "Try the demo project", "Removing a project", and "Using Claude Code in
  your terminal with the board" (6 worked examples).
- `docs/prompt.txt` is an untracked file not created by Claude — left uncommitted.

## 3a. Done since — restyle, README, M14

- **UI restyle** (commit 4fcbc13): IBM Plex, Lucide icons, colour tokens, light/dark themes,
  density, project switcher menu, toasts, banners. Spec `docs/ui-restyle-prompt.md`, binding
  decisions `docs/design/ui-restyle-decisions.md`. Also: a board whose base branch doesn't exist
  adopts `main`/`master` automatically.
- **README + manual screenshots** (commit bc925a3).
- **M14** (`docs/design/m14-model-tiering-contracts.md`, R14-1…R14-14 + Addenda A, B, D, E, F;
  C withdrawn): per-task model tiers and Settings → Models with suggestions, escalation, 90%
  plan bar, request verification (`verifying` status), usage-limit pause + auto-resume, Auto
  confirms reviewed TASK plans (never request plans/merges), "Your next step" card, quiet
  Conversation tab, collapsible sections, icon rail by default, concise agent style, empty-branch
  "Mark done". 788 tests.
- `start-specboard.bat` / `rebuild-specboard.bat` in the repo root.
- Canterbury (`D:\30_DEV\Canterbury`, branch master) is registered; git needed
  `safe.directory` because the folder is owned by Darret's Windows account.

## 4. Next

- **Plan from spec** (deferred from M14 to M15): a request type that turns the whole spec into a
  proposed backlog. Sketch in the M14 contract.
- Retake README/manual screenshots for the M14 screens (next-step card, Models, rail).

### Previously proposed (now built in M14)

From Darret's session prompt (orchestrator / model tiering), the gaps worth building:

1. **Per-task model choice** — planner assigns Haiku / Sonnet / Opus per task with a reason;
   plan reviewer checks it; user can change it before accepting.
2. **Escalation** — after an errored turn or two "changes requested" reviews, the next attempt
   moves up one model tier.
3. **90% bar** — plan reviewer gives an estimated success likelihood; below the threshold
   (default 90) it must request changes; plan reviewer defaults to Opus.
4. **Request-level verification** — after all tasks merge, a final agent runs the full suite and
   checks the request's acceptance criteria before the request is Done.
5. *(optional)* **Plan from spec** — a request type that turns the whole spec into a backlog.

Same process as every milestone (design → independent review → build → code review → live check).

## 5. After the reboot — getting Specboard running again

```powershell
cd D:\30_DEV\SpecBoard
node dist\cli\index.js doctor
node dist\cli\index.js start
```

`start` opens the board in the browser (URL contains the token from
`C:\Users\Christopher\.specboard\secret\token`). The Dream App project is registered and intact
(REQ-001: TASK-001/002 done, TASK-003 planned). If `dist\` is stale after M13 work, run
`npm run build` first (the M13 database migration 11 runs automatically on start). A crash-restart is safe: interrupted sessions resume automatically.

Settings currently in use: model `sonnet` for agents (Settings page), max 3 agents.

## 6. Working preferences (for whoever continues)

- Do **not** use the Workflow tool; use single subagents. Never use the Fable model; builders and
  reviewers run on Opus.
- Every spec/design/contract document gets an **independent review** by an agent that didn't write
  it before it is built; every plan Specboard creates is independently reviewed (product rule).
- The user has granted approval for decisions and normal actions; still confirm before
  destructive/outward actions not already requested (e.g. force-pushes, deleting data).
- Commit as Darret (noreply). The repo is public — never commit secrets, tokens or personal data.

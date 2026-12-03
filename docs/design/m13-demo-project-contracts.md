# M13 contract: the demo project for new installations

User requirement (2026-12-03): a new installation gets a demo project so people can see how
Specboard works, and can delete it when they start using the platform. The demo lives in the
public repo **github.com/darretking/spec-board-demoproject**: a small Node app ("Dream App")
plus a board and living spec after one request (REQ-001 "Add user login") went through the
whole flow — clarified, planned (PROP-001 accepted incl. ADR-002), TASK-001/002 done and merged,
TASK-003 planned.

Binding: architecture.md (single writer, network policy, spawnTool), m2 (registry, projects
routes, welcome screen), m4 (worktrees), m9 (cleanup), D-n/R-n decisions, brief §1 ("make no
network calls except Claude Code's own and gh") — see §4.

## 1. Getting the demo

- Source URL: constant `DEMO_REPO_URL = 'https://github.com/darretking/spec-board-demoproject.git'`,
  overridable with env `SPECBOARD_DEMO_REPO` (tests point it at a local bare repo).
- Default folder: `<home dir>/specboard-demo`; if it exists and is not empty, use
  `specboard-demo-2`, `-3`… (never reuse or overwrite a folder).
- Steps (`DemoService.install({dir?})`):
  1. `git clone --quiet --depth 1 <url> <dir>` (non-interactive env as in R9-8, timeout 120 s).
     On failure (offline, blocked): fall back to the bundled demo (`seedDemo`, the mockup data)
     and say so in the result (`source: 'bundled'`, `reason`).
  2. Remove the `origin` remote (the user can't push to the demo repo; Open PR then explains
     "no origin remote"), and set a repo-local identity only if git has none
     (`Specboard Demo <demo@specboard.invalid>`), so board commits work on a fresh machine.
  3. Run `validateProject`; refuse to register if it reports errors (and delete the clone).
  4. Register it (`registry.add`) and mark it as a demo: DB `projects.is_demo = 1`.
  5. Return `{projectId, dir, source}`.
- One demo at a time: if a project with `is_demo = 1` is registered, install returns it
  (`existing: true`) instead of cloning again.

## 2. Entry points

- **Welcome screen** (no projects registered): primary button **Try the demo project** next to
  **Add project…**, with one line: "Clones a small sample app with one request already through
  the whole flow. Remove it any time."
- **Project menu**: "Try the demo project" item (hidden while a demo is registered).
- **CLI**: `specboard demo [dir]` — works with or without a running server (API if live, else
  in-process under the lock, like `request`), prints the folder and next steps.
- **First run hint**: `specboard start` with no projects registered prints
  "No projects yet — open the board and click Try the demo project, or run `specboard demo`."
- Route: `POST /api/projects/demo` `{dir?}` → `{projectId, dir, source, existing}` (user-only,
  JSON, Origin rules as usual). Long-running (clone): returns when done; the UI shows progress.

## 3. Removing a project (demo or not)

- **Settings → Remove this project** (and the project menu): a confirm dialog listing what
  happens:
  1. Running/queued sessions of the project are stopped (existing `stopProject` hook).
  2. Its Specboard worktrees are removed (`removeWorktree`, R4-11 retries) and its
     `specboard/*` branches deleted **only when the project is a demo**; for normal projects
     worktrees are removed but branches are kept (they may hold unmerged work).
  3. The project is unregistered (DB rows for its sessions/messages/usage stay for history? No —
     for a demo, delete its runtime rows; for normal projects keep them, they don't show).
  4. Optional checkbox **Also delete the folder** — offered only for demo projects (`is_demo`),
     default ticked. Deletes the clone folder with retries (Windows locks). Never offered for
     normal projects (Specboard never deletes a user's repository).
- Route: `DELETE /api/projects/:pid` gains `{deleteFolder?: boolean}`; `deleteFolder` is refused
  (400) unless `is_demo`.
- After removal, if no projects remain, the welcome screen shows again.

## 4. Network policy

The brief allows network calls only by Claude Code and gh. Cloning the demo is a **user-initiated
git clone** of a public repo, made only when the user clicks *Try the demo project* or runs
`specboard demo`. Document this in README and the manual ("the only network call Specboard makes
itself, and only when you ask for the demo"); the offline fallback keeps the feature usable
without network. Nothing is fetched automatically on install or start.

## 5. Docs

README "Quick start" and the manual's "Install & first run" describe the demo first; the manual
gets a short "Try the demo project" section (with the welcome-screen screenshot) and "Removing a
project".

## 6. Tests

- Install from a local bare repo (env override): clone, origin removed, identity set only when
  missing, validated, registered with `is_demo`, folder naming (`-2` when the default exists).
- Second install returns the existing demo.
- Clone failure → bundled fallback (`source: 'bundled'`).
- Validation failure → nothing registered, clone deleted.
- Remove demo with deleteFolder: sessions stopped, worktrees + specboard branches removed, rows
  deleted, folder gone; remove normal project: branches and folder kept; `deleteFolder` on a
  normal project → 400.
- CLI `specboard demo` with and without a live server; welcome screen button (component test).

## Review decisions (R13-n) — binding, override §1–§6 where they differ

Independent review; all 10 findings accepted.

- **R13-1 Bundled and pinned, no network (replaces §1 clone and §4).** The demo ships inside
  Specboard as `assets/demo/spec-board-demoproject.bundle` (a `git bundle` of the public repo's
  `main` plus all refs) with `assets/demo/demo.json` = `{repo, commit, bytes, sha256}`. Install
  clones **from the bundle file** (local path, `-c protocol.allow=never -c protocol.file.allow=always`),
  verifies the bundle's sha256 and that `HEAD` equals the pinned `commit`, then removes the
  bundle remote. Specboard therefore makes **no network call** for the demo — brief §1 holds.
  `npm run demo:bundle` (maintainer script) rebuilds the bundle from the public repo at a given
  commit and updates demo.json. `SPECBOARD_DEMO_BUNDLE` (a local file path only) overrides the
  bundle for tests. There is no other fallback: if the bundle is missing or fails verification,
  the UI shows an error with the reason.
- **R13-2 Clone hardening.** `--no-recurse-submodules`, `GIT_LFS_SKIP_SMUDGE=1`,
  `-c core.symlinks=false`, `-c core.autocrlf=false` (also set locally afterwards),
  `-c core.hooksPath=<empty dir>`; size cap 20 MB; full history (no `--depth`).
- **R13-3 Never auto-start.** The demo is registered with `autoPickup = false` regardless of its
  config, and no request/clarifier is auto-started for it.
- **R13-4 Install record + marker.** DB table `demo_installs(project_id, install_id, path_created,
  commit, created_by_specboard, created_at)` set in the same transaction as `insertProject`
  (with `is_demo`), and the clone gets `.git/specboard-demo-id` containing install_id.
- **R13-5 Safe folder deletion.** "Also delete the folder" is offered only for demo projects and
  is ticked by default **only if all checks pass**: marker matches the record; `.git` is a real
  directory; `lstat(root)` is not a symlink/junction/reparse point and its realpath equals
  `path_created`; root is not the home dir, a drive root, SPECBOARD_HOME, nor an ancestor or
  descendant of another registered root; `git status --porcelain` is clean; no local branches
  besides the base and `specboard/*`; every commit after the pinned commit is a `board:`/`spec:`
  commit or carries a Specboard trailer. If any check fails, the box is unticked, the reasons are
  listed, and deleting requires an explicit second confirmation. Deletion renames the folder to
  `<name>.deleting-<n>` first, then removes it with a walker that never follows links/junctions
  (with Windows retries); a leftover path is reported, not hidden.
- **R13-6 Normal projects keep their worktrees.** Removing a normal project unregisters it and
  deletes its runtime rows (R13-8) but keeps its worktrees and branches on disk (listed in the
  dialog, with a link to Settings → Clean up). For the demo, worktrees are removed only when
  their status is clean; dirty ones are listed and kept unless confirmed.
- **R13-7 Quiesce before removing.** `stopProject` becomes async and awaits interrupt, close and
  commit-after-stop; the committer's in-flight flush is awaited and pending batches dropped;
  worktree setup processes are killed; the project's PR poller entries are dropped; the root's
  `git.serial` queue is drained; only then are worktrees/folders touched. The route awaits the
  whole removal and returns a summary (removed, kept, leftovers).
- **R13-8 Project-scoped runtime rows are always deleted on remove** (sessions, turns, messages,
  queue, needs-you, questions, status lines, schedules + runs, reviews, waits, PRs, merge records,
  worktrees rows, task flags, adopted tasks, planning drafts, request rounds, terminal tokens
  bound to it, demo_installs). Project ids may then be reused safely.
- **R13-9 Concurrency.** `DemoService` keeps one in-flight install promise (a second call awaits
  it). The target folder is reserved atomically (`mkdir` without recursive on the final
  segment; on EEXIST try `-2`, `-3`…), the clone goes to `<dir>.partial` and is renamed into
  place. Progress is emitted as `demo_progress` SSE events (verifying, cloning, validating,
  registering). The CLI resolves `dir` to an absolute path before calling the API; the offline
  CLI path holds the lock only for the (fast, local) clone.
- **R13-10 Identity, line endings, and the demo's story.**
  - Board commits and the accept commit get the same `-c user.name/-c user.email` fallback as
    merges when no identity is configured; nothing is written into the demo's `.git/config`.
  - The demo repo ships `.gitattributes` (`* text=auto eol=lf`).
  - A proposal whose `base_commit` is not in the repository shows "Diff unavailable" (not every
    file as "new") — fix in spec-reads.
  - Done tasks whose `branch` does not exist in this checkout show "Branch not in this checkout"
    and offer no branch actions (Changes tab shows the merged commit instead when the
    `Specboard-Task` trailer is found on base, else a notice).
  - The demo's Conversation/Review/Usage tabs for its pre-made history show a one-line notice
    ("This demo was imported — its agent conversations aren't included"); runtime history starts
    when the user starts TASK-003 or files a request.
- **Tests** (in addition to §6): junction/symlink root; marker mismatch; user-work detection
  blocks default deletion; auto_pickup forced off; bundle sha/commit mismatch; removal while a
  session is live (quiesce); reinstall after remove (id reuse, no stale rows); double-click
  install race; removing a normal project with a dirty worktree keeps it; proposal diff with a
  missing base_commit; branch-missing done task UI.

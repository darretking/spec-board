# Milestones 9–10 contract: git & PR actions; terminal integration and outside sessions

Binding: `docs/brief.md` §7, §8, §9 (Changes tab, task actions), §13; `architecture.md` (merge-block,
spawnTool, HTTP hardening); D-n, R2–R6. M1–M8 are done.

## Part A — M9: Changes, Revert, Merge, PRs, editor/terminal, cleanup

### A1. Changes tab
- `GET /api/projects/:pid/tasks/:tid/changes` → `{base, head, mergeBase, files: [{path, oldPath?,
  change: 'added'|'modified'|'deleted'|'renamed', additions, deletions, binary, hunks: Hunk[]}]}`
  computed in the task worktree (or from the branch if the worktree is gone) as
  `git diff --no-color --find-renames <mergeBase>..<head>` where `mergeBase = merge-base(target,
  branch)` and target = base branch (top-level) or the lead branch (subtask, R6-10 three-dot).
  LF-normalized for display; binary files listed without hunks; large diffs (> 5,000 changed lines
  per file) collapsed with "Show anyway".
- UI: file list with +/− counts and a per-file diff in the mockup's diff styling; files under
  `spec/` or `board/` flagged ("Merge blocked").
- **Revert one change** (brief §8): hovering a hunk shows **Revert**; `POST …/changes/revert
  {path, hunkIndex, headSha}` creates a new commit on the task branch (in the worktree, via the git
  queue) that reverses exactly that hunk: build the reverse patch for the hunk and
  `git apply --reverse --index` (fallback `--3way`); commit `TASK-x: revert <path> hunk n`.
  Refused (409) if the task is running, the worktree is dirty, or `headSha` is stale (the diff
  changed). Whole-file revert = all hunks of a file in one commit.

### A2. Merge (brief §8)
- `POST …/tasks/:tid/merge` (user; task in `review`):
  1. Merge-block: `git diff --name-only --no-renames <mergeBase>...<branch>` touching `spec/` or
     `board/` (case-insensitive) → 409 `merge_blocked` with the paths.
  2. Checkout guard (base checked out, no op in progress) and dirty-checkout rule: refuse
     (409 `checkout_conflict`) if the user's checkout has uncommitted changes to any path the merge
     would touch (`git diff --name-only` ∩ changed paths, plus untracked files that the merge would
     create); unrelated dirty files are allowed (git preserves them).
  3. Strategy from `merge_strategy` (default squash): squash = `git merge --squash <branch>` +
     commit `<TASK-id>: <title>` with body = completion summary + `Specboard-Task: TASK-x`;
     merge = `git merge --no-ff`; rebase = rebase the task branch onto base in the worktree, then
     `git merge --ff-only` in the checkout. All with `--no-verify`, gpgsign off, literal pathspecs,
     via the root git queue, flushing BoardCommitter first.
  4. Conflict → `git merge --abort` (or `rebase --abort`) leaving the checkout as it was; 409
     `merge_conflict` with the files; the UI offers **Resolve with agent**: starts an implementer
     turn on the task branch with "Merge <base> into this branch and resolve the conflicts in …"
     — the server first runs `git merge <base>` in the worktree leaving conflicts (R6-8 mechanics:
     `commitTurn` concludes the merge and refuses while unmerged paths/markers remain).
  5. Success → task `merged` (user, into = target) → done; request `tasks_changed`; worktree
     cleanup (A5); board commit.
- Subtasks: the user may also merge a subtask into its lead branch (R2-15b) via the same route
  (target = lead branch, executed in the lead worktree).

### A3. Pull requests (brief §8)
- `gh` availability: `gh --version` and `gh auth status --hostname github.com` (cached 60 s);
  missing/not logged in → PR buttons disabled with the reason.
- **Open PR**: merge-block check; `git push -u origin <branch>` from the worktree (via the root
  queue; no force); `gh pr create --head <branch> --base <base> --title "<TASK-id>: <title>"
  --body-file <tmp>`; body = what was asked (request original text, excerpt), the plan, what the
  agent did (completion summary + commit list), links to referenced spec files (`spec/<path>`
  relative links on the branch), and a `Specboard-Task: TASK-x` marker. Store `pr_number`,
  `pr_url`, `pr_head_sha` in DB `prs(project, task, number, url, head_sha, state, updated)`.
- **Update PR**: push again; append a dated "Update" section (new commits since the last
  update + latest summary) with `gh pr edit --body-file`.
- **PR merged detection**: a poller every 60 s (only while some PR is open; also on server start
  and when the task dock opens) runs `gh pr view <n> --json state,mergedAt,mergeCommit,headRefOid`;
  merged → `pr_merged` (system) with `headSha`; if the task branch has commits after the merged
  head → R2-9 (keep status, needs-you `error`). Closed without merge → card note, no transition.
- Remote: the push uses the checkout's `origin`; missing remote → PR buttons disabled with reason.

### A4. Open in editor / terminal
`POST …/tasks/:tid/open {what: 'editor'|'terminal'}` → `spawnTool(settings.editor_command |
terminal_command with {path} = worktree)` (D-34). Worktree missing → 409.

### A5. Worktree cleanup (brief §8)
- After merge/PR-merged: remove the worktree (R4-11 removal with retries); delete the branch only
  when it is merged into the target (`git branch -d`); keep it otherwise.
- Abandon: the UI asks "Delete the unmerged branch <name> too?" (default keep); `POST
  …/tasks/:tid/cleanup {deleteBranch}`.
- A "Clean up" action in Settings lists stale worktrees (task done/abandoned or missing) with sizes.

## Part B — M10: terminal integration and outside sessions

### B1. Use from your terminal (brief §7)
- HTTP MCP endpoint `/mcp` (R5-8: stateless Streamable HTTP; pin the MCP SDK version that is
  actually published — record in m10-mcp-notes.md). Terminal tokens: `POST /api/terminal-tokens
  {label}` (user) mints a token (stored as sha256, shown once), revocable from Settings.
- Caller `{kind:'terminal', projectId|null}`; tools: `list_projects`, `create_request(project,
  text)`, `create_todo(project, title, description, parent?)` (D-12 rules; terminal-created items
  are `created_by: 'user'`? No — `created_by: 'agent'`, `created_via: 'todo'`, so they plan first),
  `list_todos`, `get_todo`, `wait_todo(id)` (long-poll up to 50 s then "still running"; terminal
  callers may call repeatedly), `message_todo(id, text)` (only items this token created).
- Settings shows the ready-made command (verify current `claude mcp add` syntax):
  `claude mcp add --transport http --scope user specboard http://127.0.0.1:<port>/mcp
  --header "Authorization: Bearer <token>"` with a Copy button.

### B2. Outside sessions (brief §7)
- Discover Claude Code sessions run by the user in a registered project's folder using the SDK's
  session listing APIs (`listSessions`/`getSessionMessages` or equivalents — verify; never parse
  `~/.claude/projects` JSONL directly unless the SDK offers no API, and then only read-only and
  tolerant). Exclude Specboard's own sessions (by session id from the sessions table and by cwd
  under SPECBOARD_HOME/worktrees).
- Board row "Outside the board": one read-only card per recent session (last 7 days, max 20):
  title/first prompt, last activity, what it is doing (last assistant text / tool), token usage if
  recorded. Refreshed every 30 s while the board is open.
- **Continue**: adopts the session: creates a `sessions` row `origin: 'adopted'`, `entity_id NULL`,
  cwd = the session's folder (the user's checkout or another folder in the project), and resumes it
  under Specboard with the user's reply; shown in a dock with the shared Conversation component.
  Policy for adopted sessions: role `implementer` but **no worktree** — writes are allowed only
  inside that folder (the user chose to continue their own session); the git-write denylist still
  applies; spec/ and board/ remain protected. Clearly labelled "Runs in your checkout".

## Tests
- Changes: diff shape incl. rename/binary; revert hunk creates a reversing commit; stale headSha
  and dirty refusal.
- Merge: squash/merge/rebase; merge-block; dirty-overlap refusal vs unrelated dirty allowed;
  conflict aborts cleanly; resolve-with-agent flow with fake runner; subtask merge into lead.
- PR: fake `gh` (PATH-injected script) for create/edit/view; merged detection → pr_merged; stale
  head → error flag; gh missing/not logged in disables.
- Open editor/terminal via spawnTool argv (mock spawn).
- Terminal MCP: token mint/revoke/hash; tools scope (only own items for message/wait); HTTP
  hardening on /mcp.
- Outside sessions: fake session source; exclusion of own sessions; Continue creates an adopted
  session and resumes it (fake runner records resumeSessionId).

## Review decisions (R9-n) — binding, override Parts A–B where they differ

Independent review (gh manual, Claude Code mcp.md, Agent SDK sessions/typescript docs, npm); all
15 findings accepted.

- **R9-1 Continue never writes in the user's checkout (brief §13 wins over §7's "in its
  folder" for writes).** Continue resumes the outside session in its folder with the **read-only**
  policy (conversation only). **Continue as task** creates a task (`created_via: 'adopted'`, under
  a request the user picks or a new one) with a worktree, then resumes with `forkSession: true` and
  cwd = the worktree. Adopted sessions get a synthetic entity id `OUT-<uuid8>` so messages/queue
  work and count against `max_agents`.
- **R9-2 Squash safety.** Refuse if the checkout index ≠ HEAD (`git diff --cached --quiet`).
  Flush → squash → commit-or-abort run as one `git.serial(root)` unit; abort a squash with
  `git reset --merge`; `.git/SQUASH_MSG` counts as mid-op in the guard. Merges in the user's
  checkout use the user's identity, signing config and hooks (no `--no-verify`, no gpgsign
  override); R4-7 fallbacks apply only when no identity exists. Worktree commits keep their flags.
- **R9-3 Merge atomicity.** Pre-evaluate the transition and re-check status, subtasks,
  live/starting sessions, branch tip == the sha the merge was computed on, and merge-block; hold a
  per-task op lock (start/reply/undo/revert/PR/merge → 409 `busy`); write a `pending_ops` row
  before git; startup reconciles via the `Specboard-Task: TASK-x` trailer on base.
- **R9-4 Rebase never rewrites the task branch.** Rebase a detached copy in a temp worktree
  (`rebase --onto <base> <mergeBase>`), then `merge --ff-only` that sha into the checkout. On
  conflict offer merge/squash instead (with the reason). Refuse rebase if the branch contains
  merge commits.
- **R9-5 Dirty-checkout rule.** `git update-index -q --refresh`, then `git status --porcelain=v1
  -z --untracked-files=all --ignored=matching`; refuse when any changed path (`--no-renames`, both
  sides) matches a modified, untracked or ignored file; case-insensitive when `core.ignorecase`;
  the 409 lists each path and why.
- **R9-6 Hunk revert.** Reverse patches are built from raw `git diff` bytes with pinned flags
  (`--no-ext-diff --no-textconv --src-prefix=a/ --dst-prefix=b/`, `-c core.quotepath=false
  -c diff.noprefix=false -c diff.mnemonicPrefix=false`); renamed files use `a/<new> b/<new>`
  headers; binary/mode/symlink/submodule changes support whole-file revert only
  (`git checkout <mergeBase> -- <path>` or `git rm`); a failed `--3way` is cleaned with
  `git reset --hard HEAD` and 409; revert refuses when the worktree is gone. Reverts are recorded
  as turns (`kind 'revert'`, commit_before/after) so Undo turn sees them; Undo refuses when HEAD ≠
  the last turn's commit_after.
- **R9-7 Merge-block everywhere.** Paths are `<prefix>spec/` and `<prefix>board/` (project
  subfolder prefix); checked on merge, every PR push, and subtask merges. A detected `pr_merged`
  whose merged range touches them → needs-you `error` instead of Done.
- **R9-8 Non-interactive git/gh.** Push/gh env: `GIT_TERMINAL_PROMPT=0`, `GCM_INTERACTIVE=never`,
  `GIT_SSH_COMMAND="ssh -o BatchMode=yes"`, `GH_PROMPT_DISABLED=1`; push timeout setting
  `push_timeout_s` (default 600); gh host derived from the remote URL (Enterprise-safe).
- **R9-9 Pushes after undo.** `--force-with-lease=refs/heads/<b>:<pr_head_sha>`; if the remote
  moved, refuse and explain; `pr_head_sha` updated only after a successful push.
- **R9-10 Repos.** Resolve the target repo once (`gh repo view --json nameWithOwner` on the
  checkout remote) and store `prs.repo`; pass `--repo` everywhere; forks use
  `--head <owner>:<branch>`; `pr_merged` fires only if `baseRefName` == the merge target; polling
  batched per repo (`gh pr list --state all --json number,state,mergedAt,mergeCommit,headRefOid,
  baseRefName`).
- **R9-11 Cleanup.** Delete branches with `-D` only when the tip equals the recorded merged sha
  (local merge record or the PR's `headRefOid`) with no newer commits; never in the R2-9 case;
  `worktree remove` requires a clean status (except copied files); the Settings list excludes
  `.stale-*` dirs and other projects' rows; after a GitHub merge show "base is behind origin"
  (no auto-pull).
- **R9-12 PR body.** Capped at 60,000 chars (old updates truncated, board link kept); spec links
  are absolute blob URLs pinned to the base sha; agent-derived text has `@mentions` and closing
  keywords neutralized (`@​name`, "closes" → "closes​").
- **R9-13 Terminal tokens.** Project-bound by default; the generated command uses
  `--scope local` run in that project's folder (user-scope tokens are an explicit opt-in);
  `~/.claude.json` and `CLAUDE_CONFIG_DIR` contents are on the policy's read/command deny list;
  per-token rate limit (30 calls/min, 10 creates/hour); terminal-created requests are `intake`,
  `created_by: 'agent'`, `created_via: 'terminal'` (+ token label), no auto-clarify; the UI warns
  the command will be in shell history.
- **R9-14 Outside sessions.** Continue only on idle sessions (`lastModified` > 2 min ago) or with
  `forkSession: true` after a warning; usage summed from `SessionMessage.message.usage` deduped by
  message id; reads cached by (sessionId, lastModified, size); always pass `dir`; exclude adopted
  ids; transcript text is never persisted and is rendered as untrusted.
- **R9-15 MCP SDK.** Use `@modelcontextprotocol/server` v2 + `@modelcontextprotocol/fastify`
  (published); `wait_todo` long-poll = min(50 s, MCP tool timeout − 5 s), documented.

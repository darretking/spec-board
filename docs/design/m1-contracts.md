# Milestone 1 contract: repo file model, state machine, init, validate

The full product brief is `docs/brief.md` (read §2, §3, §10, §11). Shared types live in
`src/model/types.ts`; **import from it, do not redefine those types**. If you need a new shared
type, add it to `types.ts` in a clearly marked block at the end.

## Ground rules

- Node ≥ 22.13, ESM (`"type": "module"`), TypeScript strict, `moduleResolution: NodeNext`.
  Relative imports **must** use the `.js` extension (`import { x } from './ids.js'`).
- Dependencies available: `yaml` (YAML parse/stringify), `commander` (CLI), `vitest` (tests),
  `tsx`. Do not add other dependencies.
- **Windows-safe:** build paths with `node:path` (`path.join`), but anything stored in files or
  reported to the user (validation paths, spec_refs, proposal file paths) uses forward slashes.
  Read files tolerating CRLF; always write LF. Write files with UTF-8, no BOM.
- Pure functions where possible; filesystem access isolated in a few functions that take
  `root: string` (the project repo root) so tests can use temp dirs (`fs.mkdtempSync(os.tmpdir())`).
- Timestamps: ISO 8601 with offset. Functions that stamp time take an optional `now: () => Date`
  parameter for tests; format with `toISOString()` (UTC "Z" is fine).
- Tests go in `test/` as `*.test.ts`, mirroring module names. Vitest globals are **not** enabled:
  `import { describe, it, expect } from 'vitest'`.

## Module map and owners

| Module | Files | Exports (minimum) |
|---|---|---|
| IDs & slugs | `src/model/ids.ts` | `formatId(kind, n)`, `parseId(id) -> {kind, n} \| null`, `slugify(title, maxLen=40)`, `nextId(kind, existingIds)`, `fileNameFor(id, title)` → `"REQ-001-add-user-login.md"` |
| Frontmatter & sections | `src/model/markdown.ts` | `parseMarkdownDoc(text) -> {data: unknown, preamble, sections}`, `serializeMarkdownDoc(data, preamble, sections) -> string`, `getSection(sections, heading)`, `setSection(sections, heading, content, canonicalOrder?)` |
| Entities | `src/model/request.ts`, `task.ts`, `proposal.ts` | `parseRequest(text, path?) -> RequestDoc` (throws `ModelError` with path on bad data), `serializeRequest(doc)`, `newRequest({id,title,text,now})`; same trio for tasks; `parseProposal`/`serializeProposal`/`newProposal` |
| Config | `src/model/config.ts` | `DEFAULT_CONFIG(name)`, `parseConfig(text) -> ProjectConfig` (fills defaults), `serializeConfig(cfg)` |
| Repo access | `src/model/repo.ts` | `class BoardRepo(root)` with `paths` (board/spec dirs), `listRequests()`, `listTasks()`, `listProposals()`, `readRequest(id)`, `writeRequest(doc)`, same for task/proposal, `readConfig()`, `nextId(kind)`; writing a doc whose title changed keeps the same file (look up file by ID prefix, never create a duplicate) |
| Errors | `src/model/errors.ts` | `class ModelError extends Error { path?: string }` |
| State machine | `src/state/machine.ts` | `transitionTask(ctx: TaskContext, event: TaskEvent): TransitionResult<TaskStatus>`, `transitionRequest(ctx: RequestContext, event: RequestEvent): TransitionResult<RequestStatus>`, `allowedTaskEvents(ctx)`, `taskColumn(status)`, `requestColumn(status)`, `canDragTask(ctx, toColumn)`, `deriveRequestStatusFromTasks(...)` |
| Init | `src/init/init.ts`, `src/init/templates.ts` | `initProject(root, {name?, baseBranch?}) -> {created: string[], skipped: string[]}` |
| Validate | `src/validate/validate.ts` | `validateProject(root) -> ValidationIssue[]` |
| CLI | `src/cli/index.ts` | commander program `specboard` with `init`, `validate`; stubs for `start`, `request`, `list`, `doctor` that print "not implemented yet (milestone N)" and exit 2 |

## File formats

### Frontmatter documents (requests, tasks, proposals)

```
---
<YAML frontmatter>
---

# <Title>            (preamble, optional)

## Original request
...
```

- Frontmatter delimited by `---` lines at the very top. Missing frontmatter → `ModelError`.
- Body split on lines matching `^## (.+)$` **outside fenced code blocks** (``` or ~~~).
  Unknown sections are preserved in order on round-trip. `setSection` on a missing canonical
  heading inserts it at its canonical position relative to other canonical headings.
- Round-trip property: `serialize(parse(serialize(doc)))` equals `serialize(doc)`.
- YAML: dates are strings (quote them; do not let YAML turn them into Date objects — parse with
  the `yaml` package's default core schema, which keeps ISO strings as strings, and verify in a test).
- Frontmatter key order on write follows the interface order in `types.ts`.

### Proposal file `spec/_proposals/PROP-001-<slug>.md`

```
---
id: PROP-001
request: REQ-001
status: pending
rejection_reason: null
created: ...
updated: ...
---

## Summary
<text>

## Rationale
<text>

## Files

### `features/profile.md`
````markdown
<full proposed content of spec/features/profile.md>
````

### `old/thing.md` (delete)
```

- Each file block: a `### \`<path>\`` heading followed by a fenced block whose fence is long
  enough not to collide with fences inside the content (use 4+ backticks; pick
  `max(4, longest backtick run in content + 1)`). `(delete)` suffix and no fence = deletion.
- Paths must pass `normalizeSpecPath` (see "Spec paths" below): relative to `spec/`, forward
  slashes, `.md`, no traversal, not under `_proposals/`.
- Round-trip must preserve content byte-for-byte (including trailing newline presence). Content whose
  line breaks are all CRLF is stored as LF with a `crlf` info-string flag and restored on parse; any
  other CR is normalized to LF (by `newProposal` too, so the in-memory doc matches the file). A
  proposal's preamble and unknown sections are preserved like other documents'.

### `board/config.yml`

```yaml
name: Dream App
base_branch: main
defaults:
  plan_first: true
  review_rounds: 0
  review_at: [changes]
  auto_pickup: false
merge_strategy: squash
board_autocommit: true
```

## Init (`specboard init`)

Creates (only if missing; **never overwrites**, idempotent, returns created/skipped lists with
forward-slash repo-relative paths):

```
board/config.yml            (name defaults to the folder name; base_branch defaults to current git branch if detectable via `git rev-parse --abbrev-ref HEAD`, else "main")
board/requests/.gitkeep
board/tasks/.gitkeep
spec/index.md               (lists every spec file with a one-line purpose)
spec/overview.md  spec/architecture.md  spec/data-model.md  spec/api.md  spec/glossary.md
spec/features/.gitkeep
spec/decisions/ADR-001-use-specboard.md
spec/changelog.md
spec/_proposals/.gitkeep
.specboard/setup.sh.example (commented example; also note setup.ps1 is supported on Windows)
.worktreeinclude.example
```

Templates are short, helpful placeholders (headings + one-line guidance comments), not lorem ipsum.
Init must work in a non-git folder too (just skips branch detection). `git` must be invoked with
`child_process.execFileSync('git', [...], {cwd})` (no shell), errors swallowed.

## Validate (`specboard validate`)

Returns issues (CLI prints `path: severity: message` and exits 1 if any errors). Check at least:

1. `board/config.yml` exists and parses; unknown `merge_strategy` → error.
2. Every file in `board/requests`, `board/tasks`, `spec/_proposals` parses; file name ID prefix
   matches frontmatter `id`; status is a known value; required fields present with right types.
3. Duplicate IDs → error (both paths reported).
4. Referential integrity: task.parent exists; request.tasks entries exist and point back;
   task.parent_task exists and is a lead with the same parent; depends_on exist; no dependency
   cycles; request.proposal exists and proposal.request points back.
5. spec/index.md lists every `spec/**/*.md` file (except `_proposals/` and index itself) → warning
   for missing entries, error for entries pointing to files that don't exist.
6. Proposal file paths are safe (see rules above).
7. Status consistency: request `done` but a task not done/abandoned → error; task `done` without
   a `branch` → warning. (The old agent-created/plan_first rule is void — see "Validate additions".)

## State machine rules (`src/state/machine.ts`) — revised per design review 1

Decision ids (D-n) refer to `docs/design/review-1-decisions.md`. Runtime events (`slot_acquired`,
`plan_ready`, `turn_finished`, `start_ai_review`, `ai_review_done`, `clarified`, `approve`,
`pr_merged`, `tasks_changed`) are **system-only**: the orchestrator fires them from runner events.

### Request
| From | Event | To | Who | Guard |
|---|---|---|---|---|
| intake | start_clarifying | clarifying | user, system | |
| intake, clarifying | skip_clarification | (unchanged) | user, agent, system | reason non-empty |
| clarifying | clarified | clarifying | system | confidence ≥ threshold (default 90) |
| intake | propose | proposed | agent, system | `clarification_skipped` is true |
| clarifying | propose | proposed | agent, system | confidence ≥ threshold or `clarification_skipped` |
| intake, clarifying | activate_direct | active | user | reason non-empty (caller records `proposal_skipped`, `skip_reason`) |
| proposed | accept_proposal | active | user | |
| proposed | reject_proposal | clarifying | user | reason non-empty |
| active, done, cancelled | tasks_changed | derived | system | active/done: `done` iff every task done/abandoned and ≥ 1 done, else `active`; cancelled stays cancelled |
| intake, clarifying, proposed, active, cancelled | cancel | cancelled | user | |

Caller side effects (ProjectService, not the machine): `skip_clarification` records
`clarification_skipped: true` + `skip_reason`; `reject_proposal` resets `confidence: null`,
`clarification_skipped: false`, logs "Rejected: <reason>" in the Clarification log, deletes draft
tasks; `accept_proposal` fires task `approve` on every draft task; `cancel` stops/dequeues and
abandons open tasks (user actor) and deletes draft tasks.

Request column: intake → intake; clarifying, proposed → clarifying; active → none (its tasks show
in their own columns); done, cancelled → done.

### Task
| From | Event | To | Who | Guard |
|---|---|---|---|---|
| draft | approve | planned | system | |
| planned | start | queued | user, system | request `active`; every depends_on is `done` |
| queued | slot_acquired | planning if `needsPlanTurn` else in_progress | system | request `active` |
| planning | plan_ready | awaiting_plan_confirm | system | `!reviewDue('plan')` |
| planning | start_ai_review | ai_review_plan | system | `reviewDue('plan')` |
| ai_review_plan | ai_review_done | awaiting_plan_confirm | system | |
| awaiting_plan_confirm | confirm_plan | in_progress | user | (caller sets `plan_confirmed_at`) |
| awaiting_plan_confirm | revise_plan | planning | user | feedback non-empty |
| in_progress | turn_finished | review | system | `!reviewDue('changes')`; all subtasks done/abandoned (R6-6) |
| in_progress | start_ai_review | ai_review_changes | system | `reviewDue('changes')`; all subtasks done/abandoned (R6-6) |
| ai_review_changes | ai_review_done | review | system | |
| review | reply | in_progress | user, agent | agent only if `task.parent_task !== null && callerTaskId === task.parent_task` (R6-7: the lead replying to its subtask) |
| review | undo_turn | review | user | |
| review | merged | done | user, agent | `into === mergeTarget`; all subtasks done/abandoned; agent only if `task.parent_task !== null && callerTaskId === task.parent_task` |
| any open (planned … review) | pr_merged | done | system | `into === mergeTarget`; all subtasks done/abandoned |
| queued, planning, awaiting_plan_confirm, in_progress, ai_review_plan, ai_review_changes | stop | planned | user | |
| any open (planned … review) | abandon | abandoned | user | |

- `needsReview(task, stage) = review_rounds > 0 && review_at.includes(stage)`;
  `reviewDue(ctx, stage) = needsReview && (ctx.reviewDue?.[stage] ?? true)` (R2-8).
- Agent `skip_clarification`/`propose` require `ctx.callerEntityId === request.id` (R2-15c).
- User `merged` is allowed for top-level tasks (into base) and subtasks (into the lead branch).
- `needsPlanTurn(task) = (plan_first || created_via === 'todo') && !plan_confirmed_at` (D-6).
- Draft tasks are never startable, draggable or abandonable; they are deleted, not abandoned.
- Messaging a task in planning / in_progress / ai_review_* is an orchestrator action, not a
  transition (D-9). Errored turns don't fire exit events.

### Proposal (D-11)
| From | Event | To | Who | Guard |
|---|---|---|---|---|
| pending | accept | accepted | user | |
| pending | reject | rejected | user | reason non-empty (caller stores `rejection_reason`) |
| pending | supersede | superseded | system | |

`origin_task: null` = the request's planning proposal (`request.proposal`); accepting it also fires
request `accept_proposal`, rejecting it fires `reject_proposal`; request `cancel` supersedes
pending proposals (R2-7). A drift proposal
(`origin_task` = a task) never changes request status.

### Enforced invariants (each has a dedicated test)
- Nothing reaches `done` except via `merged` (from review) or `pr_merged` (system), both with a
  matching merge target and no open subtasks.
- A task with `needsPlanTurn` can never reach `in_progress` without `confirm_plan`; exhaustive
  reachability over all events and actors proves it (including through AI review).
- Agents can never fire: approve, start, slot_acquired, plan_ready, turn_finished,
  start_ai_review, ai_review_done, confirm_plan, revise_plan, undo_turn, pr_merged, stop,
  abandon; request clarified, activate_direct, accept_proposal, reject_proposal, tasks_changed,
  cancel, start_clarifying; any proposal event. Agents may fire `merged` only as the lead merging
  its own subtask, never into the base branch, and `reply` only as the lead of that subtask (R6-7).
- R6-6: a task with open subtasks never reaches review (or ai_review_changes) from in_progress.
- No task leaves `draft` except via system `approve`; `start`/`slot_acquired` require an active
  request.
- Error results carry a human-readable `reason` and a `code`.

### Columns and drags
Columns: draft → clarifying; planned → planned; queued, planning, awaiting_plan_confirm,
in_progress, ai_review_plan, ai_review_changes → in_progress (queued cards show their queue
position); review → review; done, abandoned → done.

`dragEvent(ctx, toColumn)` / `canDragTask` (user only). Exactly two drags, each must also pass
`transitionTask`: Planned → In Progress = `start`; In Progress → Planned = `stop`. Everything else
(including anything in the Clarifying column, and any drag into Done) returns null/false.

### Other M1 rules changed by review 1
- **Task fields:** `plan_confirmed_at: string | null` and `created_via` are required; `review_stage`
  is removed (replaced by the split statuses). `newTask` defaults `created_via: 'user'`,
  `plan_confirmed_at: null`, and forces `plan_first: true` when `created_via === 'todo'`.
- **Request fields:** optional `proposal_skipped`, `created_by`, `task_defaults`
  (`review_rounds` integer 0–5; `review_at` a non-empty subset of plan/changes when rounds > 0).
- **Proposal fields:** `origin_task: EntityId | null` (required, after `request`).
- **Spec paths (D-15):** `src/model/specpath.ts` exports `normalizeSpecPath(p): string` (throws
  `ModelError`) and `specPathProblem(p): string | null`; used by proposal parsing and validate
  (later by accept and `read_spec`). Rejects: empty; backslash; `:`; NUL/control characters;
  leading `/`; empty, `.` or `..` segments; first segment `_proposals` (case-insensitive); Windows
  reserved names (CON, PRN, AUX, NUL, COM1–9, LPT1–9, with or without extension); segments ending in
  `.` or space; non-`.md` files.
- **Validate additions:** rule 7 becomes: `created_via: 'todo'` with `plan_first: false` → error;
  `created_via: 'subtask'` requires `parent_task` to exist, be `lead: true` and share the request
  (else error); a task outside `draft` whose request is intake/clarifying/proposed → error; a
  `draft` task under an active/done/cancelled request → error; a dependency that is `abandoned`
  → warning; `task_defaults` shape errors; `origin_task` must exist and belong to the same
  request; `request.proposal` must point to a proposal with `origin_task: null`.

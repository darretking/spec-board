# Milestone 1 contract: repo file model, state machine, init, validate

The full product brief is `docs/brief.md` (read §2, §3, §10, §11). Shared types live in
`src/model/types.ts`; **import from it, do not redefine those types**. If you need a new shared
type, add it to `types.ts` in a clearly marked block at the end.

## Ground rules

- Node ≥ 22, ESM (`"type": "module"`), TypeScript strict, `moduleResolution: NodeNext`.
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
- Paths are relative to `spec/`, forward slashes, must not contain `..`, must not start with `/`
  or a drive letter, must not target `_proposals/`.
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
   a `branch` → warning; agent-created task with `plan_first: false` → error.

## State machine rules (`src/state/machine.ts`)

### Request
| From | Event | To | Who | Guard |
|---|---|---|---|---|
| intake | start_clarifying | clarifying | user, system | |
| intake | skip_clarification | intake | user, agent, system | reason non-empty (see note) |
| clarifying | clarified | clarifying | agent, system | confidence ≥ threshold (default 90); no status change, signals planner may run |
| intake, clarifying | propose | proposed | agent, system | from `intake` only if `clarification_skipped` is true; from `clarifying` only if confidence ≥ threshold or clarification_skipped |
| proposed | accept_proposal | active | **user only** | |
| proposed | reject_proposal | clarifying | **user only** | reason non-empty |
| active | tasks_changed | done | system | all tasks done or abandoned, at least one done |
| active, done | tasks_changed | active | system | otherwise (stays/returns active) |
| any but done | cancel | cancelled | user only | |

Note: `skip_clarification` is allowed from `intake` by agent/system/user, keeps status `intake`,
and requires a non-empty reason (the caller records `clarification_skipped` and `skip_reason`).

Request column: intake→intake; clarifying, proposed→clarifying; active→ derived from tasks
(the request lane itself isn't a card); done→done; cancelled→done.

### Task
| From | Event | To | Who | Guard |
|---|---|---|---|---|
| planned | start | queued | user, system (auto pickup) | all depends_on are `done`; agent-created tasks: only `user` or `system` may start |
| queued | slot_acquired | planning if plan_first (or created_by is agent) else in_progress | system | |
| planning | plan_ready | awaiting_plan_confirm | agent, system | |
| awaiting_plan_confirm | confirm_plan | in_progress | **user only** | |
| awaiting_plan_confirm | revise_plan | planning | **user only** | feedback non-empty |
| planning | start_ai_review | ai_review | system | review_rounds > 0 and review_at includes "plan" |
| in_progress | start_ai_review | ai_review | system | review_rounds > 0 and review_at includes "changes" |
| ai_review | ai_review_done{stage:'plan'} | awaiting_plan_confirm | system | task.review_stage === 'plan' |
| ai_review | ai_review_done{stage:'changes'} | review | system | task.review_stage === 'changes' |
| in_progress | turn_finished | review | agent, system | |
| review | reply | in_progress | user | |
| review | undo_turn | review | **user only** | |
| review | merged | done | **user**, or system (merged PR detected) | `into` === ctx.mergeTarget (subtasks merge only into lead's branch, top-level only into base) |
| queued, planning, awaiting_plan_confirm, in_progress, ai_review | stop | planned | user only | |
| any except done, abandoned | abandon | abandoned | user only | |

Enforced invariants (each needs a dedicated test):
- Nothing reaches `done` except via `merged` with a matching merge target.
- A plan-first task can never reach `in_progress` without `confirm_plan` (i.e. `slot_acquired`
  from queued goes to `planning`; the only edge planning→in_progress path is via
  awaiting_plan_confirm + confirm_plan).
- Agents can never: confirm_plan, revise_plan, accept_proposal, reject_proposal, merged, undo_turn,
  stop, abandon, cancel.
- Agent-created tasks always have plan_first (validate rule, and `newTask` forces it).
- Error results carry a human-readable `reason` and a `code`.

Columns: planned → planned; queued, planning, awaiting_plan_confirm, in_progress, ai_review →
in_progress (queued cards show their queue position there); review → review; done, abandoned → done.

`canDragTask(ctx, toColumn)` with `ctx.actor === 'user'`. Exactly two drags exist, each mapped to
an event that must also pass `transitionTask`:
- Planned → In Progress = `start` (guards apply, e.g. unmet dependencies block the drag).
- In Progress → Planned = `stop` (from queued, planning, awaiting_plan_confirm, in_progress, ai_review).
Everything else returns false: Merge, Reply, Abandon and Confirm are buttons, never drags; nothing
can be dragged into Done. Export `dragEvent(ctx, toColumn): TaskEvent | null` too, and test the
full from-status × to-column matrix.

Review follow-ups (enforced and tested): `task.review_stage` (optional frontmatter, `plan` | `changes`)
records where the current AI review started (`reviewStageFor(status)`; the caller sets it when
`start_ai_review` succeeds). Validate also reports: a task in `ai_review` without `review_stage`;
unclosed code fences in board documents; misnamed board files that still start with an ID;
duplicate IDs among files that fail to parse; `spec_refs` that use backslashes, are absolute or
contain `..` (errors) or match no spec file (warning).

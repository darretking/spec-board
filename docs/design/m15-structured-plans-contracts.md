# M15 contract: structured plans (header, file map, test-first tasks)

User requirement (2026-12-03): Specboard's plans follow the structure of the "writing-plans" skill
from obra/superpowers (MIT License). Specboard adopts the **structure** and describes it in its own
words. No skill text is copied, and the README and the manual carry a credit line (§9).

1. **Request plans** (planner) get a plan header, a file-structure map, smaller tasks, and per-task
   Files, Interfaces, test-first Steps and review-focus tests.
2. **Task plans** (implementer, plan first) use the same task template.
3. **Reviewers** check the plan against a self-review list. Specboard computes the mechanical part
   of that list itself: interface matches, file overlaps, placeholders and proportion.

Not adopted, because Specboard is the executor: the skill's save path, its choice of how to hand
off execution, and its per-step git commits (Specboard commits after every turn).

Binding context: m5 (planner tools, R5-1), m6 (task plan review), m12 (+R12-n: plan review,
`plan_state`, `checks`, the 20 KB prompt cap), m14 (+R14-n: tiers, the 90% bar, Addenda E and F).
The final decision is always the user's (brief §3.4).

## 0. Vocabulary

- **Plan header**: Goal (one sentence), Architecture (2–3 sentences), Tech stack (one line), Spec
  (spec paths with links), Global constraints (the project-wide requirements from the spec and the
  request, one line each), and Review focus.
- **Review focus**: up to 6 likely failure modes or input classes that no task's tests would
  otherwise catch, most likely first. Each one names its **owning task**, and that task gets a test
  step that covers it.
- **File map**: every file the plan creates, modifies, tests or deletes, with its single
  responsibility and the owning task. The map is derived from the tasks' Files, so it is never
  written twice.
- **Test cycle**: write a failing test → run it (exact command, Expected: FAIL) → implement the
  minimum → run it (Expected: PASS).
- **Task granularity**: the smallest unit that carries its own test cycle. Setup, config and docs
  fold into the task that needs them. Each task ends with a deliverable that can be tested on its
  own.

## 1. Request plan (planner)

### 1.1 Where each part lives

| Part | Where | Why |
|---|---|---|
| Goal, Architecture, Tech stack, Spec, Global constraints, Approach | the request's `## Plan` section, rendered by Specboard from `set_plan` arguments under fixed `###` headings | prose; humans read it in the file |
| Review focus | request frontmatter `review_focus: [{text, task}]` | checked mechanically (owner and covering test) |
| Task Files | task frontmatter `files: [{path, action, role}]` | file map, overlap check, UI table |
| Task Interfaces | task frontmatter `interfaces: {consumes: [{name, signature, from}], produces: [{name, signature}]}` | produces/consumes check, the executor's contract |
| Task Steps | the task's `## Steps` section, rendered by Specboard from `create_task` `steps` | prose checklist; humans read it |
| No-tests escape | task frontmatter `no_tests: "<reason>"` | validation and UI chip |
| Description, Acceptance criteria | unchanged task sections | — |

Structured arguments go where the reviewer, the checks or the UI need them. Prose stays markdown.
The `## Steps` markdown is generated from the structured arguments, so it always has one canonical
form. The UI renders Steps from the section and never needs a parser for it beyond line splitting
(§6).

### 1.2 Tools (Zod raw shapes; limits are ToolErrors)

**`set_plan`** (replaces the `markdown` shape):
```ts
{
  goal: z.string().min(1).max(300),
  architecture: z.string().min(1).max(1200),        // 2–3 sentences
  tech_stack: z.string().min(1).max(300),
  spec: z.array(z.string()).max(20).default([]),    // "path" or "path#slug"; empty = union of task spec_refs
  global_constraints: z.array(z.string().min(1).max(200)).max(12).default([]),
  review_focus: z.array(z.object({ text: z.string().min(1).max(300), task: z.string().regex(/^TASK-\d+$/).optional() })).max(6).default([]),
  approach: z.string().max(4000).default(''),       // optional short markdown: order and reasoning
}
```
It replaces the whole header, and the result text says so. `task` may be left out on the first call,
because `set_plan` usually runs before `create_task`. `finish_planning` requires it (§4).

**`create_task`** gains:
```ts
files: z.array(z.object({
  path: z.string().min(1).max(300),                // repo-relative, forward slashes
  action: z.enum(['create', 'modify', 'test', 'delete']),
  role: z.string().min(1).max(200),                // its single responsibility
})).max(25).default([]),
interfaces: z.object({
  consumes: z.array(z.object({ name: z.string().min(1).max(120), signature: z.string().min(1).max(500), from: z.string().regex(/^(TASK-\d+|existing)$/) })).max(12).default([]),
  produces: z.array(z.object({ name: z.string().min(1).max(120), signature: z.string().min(1).max(500) })).max(12).default([]),
}).default({ consumes: [], produces: [] }),
steps: z.array(z.object({
  kind: z.enum(['test', 'run', 'implement', 'other']),
  text: z.string().min(1).max(600),                // one checkable action
  command: z.string().max(300).optional(),         // required for kind "run"
  expect: z.enum(['fail', 'pass']).optional(),     // required for kind "run"
  focus: z.array(z.number().int().min(1).max(6)).max(6).optional(), // review_focus indices this test covers
  code: z.string().max(4000).optional(),           // only exact copy or an undetermined algorithm
})).max(20).default([]),
no_tests: z.string().max(300).optional(),          // "no tests: <reason>" escape (§4)
```
**New `update_task`** (planner, gated like `set_task_model`): it takes the same optional fields
plus `title`, `description`, `acceptance`, `spec_refs` and `depends_on`, so a revision can fix a
reviewer's finding in place instead of deleting and recreating the task. It cannot change model
fields (use `set_task_model`) and cannot touch a task the user edited after the review (R12-7):
that edit wins, and the result tells the planner so.

### 1.3 Planner role text

`PLANNER_ROLE` steps 3–4 become (literal intent):
> 3. set_plan: the plan header. Goal in one sentence; Architecture in 2–3 sentences; Tech stack;
>    the spec files it relies on; Global constraints (the project-wide requirements from the spec
>    and the request, one line each); Review focus: up to 6 likely failure modes or input classes
>    that no task would test otherwise, most likely first, each owned by one task.
> 4. create_task for each task. A task is the smallest unit that carries its own test cycle.
>    Fold setup, config and docs into the task that needs them. Each task ends with something
>    testable on its own. Give it: Files (every file it creates, modifies or tests, exact path,
>    one responsibility each); Interfaces (what it consumes from earlier tasks or existing code,
>    and what it produces for later tasks, as exact signatures, because each task's agent sees
>    only its own task); Steps, test first: write the failing test, run it with the exact command
>    (expect fail), implement the minimum, run it (expect pass). A step is done when the
>    implementer can write exactly one reasonable thing from it. Add code only where the spec
>    fixes exact text or the algorithm is otherwise undetermined. Tag the test step that covers a
>    review-focus item with its number. Twelve tasks at most.
> 4c. Before finish_planning, review your own plan: every acceptance criterion is covered (list
>    any gap in the Approach); no "TBD", "handle edge cases" or undefined types; names and
>    signatures match across tasks; every review-focus item has a covering test; the plan is not
>    many times longer than the request and its spec changes.

The step-4 cap of 12 tasks is unchanged (D15-3).

## 2. Executors see their contract

`taskPrompt` (orchestrator) adds the following sections, both for plan mode and for implement mode:
- `## Request context`: Goal, Architecture and Global constraints from the parent request's Plan
  (≤ 2 KB);
- `## Files`, `## Interfaces` (Consumes / Produces with `from`), `## Steps` and the `no_tests`
  reason;
- in implement mode with a confirmed task plan, the confirmed plan as today.

Subtasks (lead mode) and user-created tasks have no structured fields, so these sections are
absent.

## 3. Task plan (implementer, plan first)

- The implementer role gains a plan-mode template (literal intent), which is added only when
  `mode === 'plan'`:
  > Your plan uses these headings: ### Files (exact paths: create / modify / test), ###
  > Interfaces (Consumes / Produces, exact signatures), ### Steps (single checkable actions, test
  > first: the failing test, `Run: <exact command>` with "Expected: FAIL", the minimal
  > implementation, `Run: <command>` with "Expected: PASS"), ### Review focus (optional: risks
  > this task's tests cover). Verify every path and command against the code. If the task already
  > lists Files, Interfaces or Steps, refine them against the real code; keep every Produces
  > signature unless you say why it must change. When the task has no tests, write "No tests:
  > <reason>" under Steps.
- The plan stays markdown in the task's `## Plan` section (ExitPlanMode → `setTaskPlan`,
  unchanged).
- **Lint at ExitPlanMode** (`ClaudeAgentRunner.preToolUse`, structured plans on): the plan must
  have a Files and a Steps heading, and Steps must contain both "Expected: FAIL" and "Expected:
  PASS", or a "No tests:" line. When it doesn't, the call is denied with a message listing what
  is missing. After the **second** denial in a session, the plan is accepted as is. The `plan`
  message then gets `lint: string[]`, the Plan tab shows "Plan template incomplete: …", and the
  task reviewer receives the lint as checks (D15-6).

## 4. Validation (what the tools reject)

Active when `plans.structured` is true (the default, and a missing key means true; D15-9). When
it is false, every new field is optional and nothing below is enforced.

`create_task` / `update_task` reject:
- `files` empty;
- a path that is absolute, contains `..` or `\`, or lies under `spec/` or `board/` (spec changes
  go through the proposal);
- `steps` empty;
- a `run` step without `command` or `expect`;
- `interfaces.consumes[].from` naming a TASK that is not a draft of this request;
- a step text matching the placeholder list: `\bTBD\b`, `\bTODO\b`, "handle (all )?edge cases",
  "add (appropriate|proper) error handling", "similar to (task|step)" (case-insensitive). The error
  names the step.
- **Without `no_tests`**, the steps must contain the test cycle as an ordered subsequence: `test` →
  `run expect:fail` → `implement` → `run expect:pass`, and `files` must have at least one entry
  with action `test`.
- **With `no_tests`**, the reason must have at least 10 characters. The cycle is not required.
  This covers docs-only, config-only and non-code repos. A `no_tests` task that creates or
  modifies files with a code extension raises a warning check (§5), not an error.

`finish_planning` (structured on) runs `planChecks` (new pure module `src/core/plan-checks.ts`)
and **rejects error-level checks**, listed one per line:
- a review-focus item without an owning `task`, or one owned by a task that isn't a draft;
- a review-focus item with no `test` step (in its owning task) tagged with its number;
- a consumed name with `from: TASK-x` that TASK-x does not produce;
- a consumer that does not (transitively) depend on its producer;
- one name produced by two tasks;
- the same path with action `create` in two tasks;
- the Plan header missing (no `set_plan` since M15; an old prose Plan counts as missing).

Warnings never block. They go to the reviewer as `checks` (m12) and to the UI:
- the same path modified by two tasks with no depends_on path between them (a parallel merge
  conflict risk);
- a consumed signature that differs from the produced one (text compare after whitespace
  normalisation);
- `no_tests` on a task that touches code files;
- proportion: plan size (Plan section, draft task bodies, steps, code) is more than
  `plans.max_ratio` (default **6**) times the size of the source (Original request, Clarification
  log, Assumptions, Acceptance criteria and the staged proposal's changed text);
- `code` on more than a third of all steps.

## 5. Reviewers

### 5.1 Request plan reviewer

- `PLAN_REVIEW_AREAS` gains `interfaces`, `files`, `tests`, `placeholders` and `proportion`.
  The existing areas stay (`criteria` carries spec coverage; `tasks` carries granularity). Old
  findings keep their areas, because the enum lives only in code.
- `PLAN_REVIEWER_ROLE` step 2 becomes the self-review list. The reviewer checks:
  - coverage of every acceptance criterion, with the gaps listed (`criteria`);
  - no placeholders or undefined types (`placeholders`);
  - consistent names and types across tasks, consumes matching produces (`interfaces`);
  - no conflicting file overlaps, and every file with one responsibility (`files`);
  - each task's test cycle, the "no tests" reasons, and a covering test for every review-focus
    item (`tests`);
  - granularity, meaning the smallest unit with its own test cycle and setup folded in (`tasks`);
  - proportion (`proportion`).
  It keeps the model-tier check, ordering and dependencies, spec consistency, risk and scope. Each
  Specboard warning check must be either accepted in the summary or turned into a finding.
- `planReviewerPrompt` and `read_staged_plan` part `tasks` show each draft's Files, Interfaces,
  Steps and `no_tests`, and the header with Review focus. A new part `files` returns the file map
  and every check. Inside the 20 KB cap (R12-8), the inline summary drops Steps first, and the
  reviewer reads them with `read_staged_plan`.
- **The 90% bar is unchanged** (§4 of m14). The confidence estimate already covers "executing as
  written". The prompt adds: "an interface mismatch, a task without a test cycle and without a
  valid no-tests reason, or an uncovered review-focus item is a **high** finding."
  **New rule (D15-7): `submit_plan_review` refuses `approve` while the submission itself contains
  a `high` finding**, with the error "Request changes: you reported a high finding." So a high
  finding always produces `changes_requested`, whatever the confidence. Rounds that run out still
  propose the plan flagged (R12-8, R14-9).

### 5.2 Task plan reviewer (`submit_review`, stage plan)

`reviewerPrompt` at stage `plan` adds the task's structured fields, the ExitPlanMode lint and the
same checklist, scoped to one task:
- paths exist, or are created;
- the commands are exact;
- the test-first order is followed;
- the Produces signatures match the task's frontmatter contract;
- there are no placeholders, and the plan is in proportion.

It also gets the same high-finding refusal as §5.1. `submit_review` findings have no area, so this
changes nothing there.

## 6. UI (E-6 collapsible sections; read-only structured fields in M15)

- **Proposal dock and `RequestDetail`, Plan section** (`Section kind="plan_header"`, open while
  the proposal is pending):
  - Goal as a lead line;
  - Architecture as a paragraph;
  - Tech stack as a mono line;
  - Spec as links to the spec view;
  - Global constraints as a list;
  - Review focus as a numbered list. Each item has a chip for its owning task, and a check or an
    amber "no test" marker.
  - An old prose Plan (with no `### Goal`) renders as markdown, exactly as today.
- **File map** (`Section kind="file_map"`, collapsed; summary "14 files · 3 tasks share files"):
  a table of path (mono), action chip, responsibility and task chip(s). Overlap rows are flagged
  amber with the warning text, and paths are relative (D-4).
- **Plan checks** (`Section kind="plan_checks"`, open when there are warnings): one line per
  warning, so it is never colour-only.
- **Draft task rows** expand (`<details>`, kind `task_structure`, collapsed) to show:
  - Files;
  - Interfaces: Consumes (with "from TASK-n" links) and Produces, signatures in mono;
  - Steps as a checklist: kind label, text, command in mono, and an "Expected: FAIL/PASS" chip;
  - a "No tests: <reason>" chip in place of the cycle.
- **Task Dock, Plan tab**: the task contract first (Files, Interfaces, Steps from the planner;
  kind `task_structure`, open while `awaiting_plan_confirm`), then the implementer's plan markdown
  as today, plus the lint banner (§3) when present.
- **Checkable lists.** Step checkboxes are real checkboxes. Ticks are this viewer's own, kept per
  browser by entity id and step index (localStorage, try/catch), and are labelled "Your ticks —
  not saved to the board". Agent-reported progress is deferred (D15-8).
- **Next-step card** (E-1) keeps a short summary:
  - proposal: "Goal: <goal> · 6 tasks · 14 files · 5 review-focus items", plus the verdict and
    confidence as today;
  - task plan to confirm: "<first Steps lines> · Files 4 · Steps 7 · test-first" (or "no tests:
    <reason>").
  - The card never shows the full map.
- **Snapshot**: `TaskView` gains `files`, `interfaces`, `noTests` and `steps` (parsed from
  `## Steps`: one line per step). `RequestView` gains `reviewFocus` and `planChecks`, which are
  computed by `planChecks` for requests in `clarifying` or `proposed` only.

## 7. Concise style (Addendum F)

`CONCISE_STYLE` gains one line: "Plans always follow the full plan template: never shorten the
header, Files, Interfaces, Steps, commands or expected results." The proportion warning (§4) is
the only limit on plan length, and the concise setting never changes it (D15-10).

## 8. Storage and migration

- **No migration.** New task frontmatter keys (`files`, `interfaces`, `no_tests`) and the request
  key `review_focus` are optional. `serializeTask` and `serializeRequest` write them only when
  they are set, so existing files are not rewritten. `validate` checks their shapes and limits
  (§1.2). The `## Steps` section is a new canonical task section after Acceptance criteria. Older
  files simply lack it, and unknown sections are already preserved. No DB change: finding areas
  and plan checks need no columns.
- The "drafts edited after review" hash (R12-7) includes the new fields and the Steps section.
- Config (`board/config.yml`): `plans: {structured: true, max_ratio: 6}`. `DEFAULT_CONFIG` and the
  init template write it. Settings → Models & quality gets a "Structured plans" switch.

## 9. Docs and credit

- README, under "How it works" (or a short "Credits" section at the end): "Plan structure adapted
  from the writing-plans skill in obra/superpowers by Jesse Vincent (MIT License)."
- `docs/manual.html`, "Requests: clarify & plan": the same line, plus a short description of the
  header, the file map, test-first steps and the no-tests escape.
- Only structure is adapted, in Specboard's own words. If any text is ever copied, the MIT notice
  must be included with it.

## 10. Tests

- Tool validation:
  - `create_task`: each rejection in §4, each with its error text;
  - the `no_tests` escape (a short reason rejected, a docs-only task accepted);
  - `plans.structured: false` accepts the M14 shape;
  - `update_task`: it can't change model fields, and it can't change a task the user edited.
- `planChecks` unit tests: every error and warning kind, a transitive depends_on, whitespace-only
  signature differences, the proportion boundary, and fixtures for a clean plan and a plan with
  overlaps.
- `finish_planning` rejects error checks and passes warnings into the reviewer's `checks`.
- Rendering: `set_plan` renders the header under fixed headings, and `create_task` renders
  `## Steps` canonically. Both round-trip through `serializeTask`, and old files are byte-identical
  after a read and a write.
- Prompts:
  - planner steps 3–4c;
  - the implementer template only in plan mode;
  - `taskPrompt` contains Request context, Files, Interfaces and Steps;
  - the reviewer checklist;
  - the CONCISE_STYLE plan line.
- ExitPlanMode lint: denied twice with the missing parts, accepted the third time with `lint`
  recorded; a valid template is accepted at once; a "No tests:" plan is accepted.
- `submit_plan_review` / `submit_review` refuse `approve` with a high finding, and accept
  `changes_requested`. The bar refusal is unchanged.
- UI:
  - the header, file map, checks and task structure render;
  - an old prose Plan falls back to markdown;
  - the E-6 defaults and their persistence;
  - step ticks persist per browser and survive a localStorage failure;
  - the next-step summaries.
- Fake runner end to end: planner with structured tasks → reviewer finds an interface mismatch →
  revision through `update_task` → approve → accept → the implementer prompt contains the
  contract.
- **Live (opt-in):**
  1. the demo project plans a small request with real Claude, and the plan has a header, a file
     map, test-first steps and no error checks;
  2. a plan-first task produces a template-conformant plan within the two lint attempts;
  3. a docs-only request uses the no-tests escape and is not rejected.

## Decisions (D15-n) — binding for M15; to be followed by an independent review (R15-n)

- **D15-1 Structure, not text.** Specboard adopts the writing-plans structure in its own words and
  credits it once in the README and the manual.
- **D15-2 Structured where machines read, markdown where people read.** Files, Interfaces,
  `no_tests` and Review focus live in frontmatter. The header prose and Steps live in markdown that
  Specboard renders from tool arguments.
- **D15-3 Granularity changes, the cap doesn't.** "The smallest unit with its own test cycle"
  replaces "one focused session". The 12-task cap stays, so very large requests must be split into
  more requests.
- **D15-4 Errors block in the tool, warnings go to the reviewer.** Mechanical contract errors are
  cheaper to fix before a review round, so `finish_planning` refuses them. Judgement calls
  (overlaps, proportion, no-tests on code) stay with the reviewer.
- **D15-5 Executors get the contract.** Every task prompt carries the request's Goal,
  Architecture and Global constraints, plus the task's own Files, Interfaces and Steps.
- **D15-6 Task plans stay markdown with a lenient lint.** At most two denials, then the plan is
  accepted and flagged, so a non-code task never deadlocks.
- **D15-7 A high finding means changes requested.** This holds for request and task plan reviews.
  The 90% bar is otherwise unchanged.
- **D15-8 Ticks are per viewer.** Agent-reported step progress is deferred, and the structured
  fields are read-only in the UI (the user edits through Revise or by rejecting the plan).
- **D15-9 On by default, with an escape.** `plans.structured` defaults to true, including for
  existing projects. `no_tests: <reason>` keeps docs-only and non-code work valid.
- **D15-10 Concise never shortens plans.** Only the proportion warning limits plan length.
- **D15-11 No migration.** Every addition is an optional frontmatter key, a new section or a
  code-only enum value.

---

## Independent review decisions (binding; these override the sections above)

- **R15-1 Credit.** Use only this line, in both the README and the manual: "Plan structure adapted from the writing-plans skill in [obra/superpowers](https://github.com/obra/superpowers) (MIT License)." No author name.
- **R15-2 Steps.** Frontmatter `steps` is the source of truth. `## Steps` is regenerated on every write and never parsed. The code fence must be longer than any backtick run inside `code`.
- **R15-3 Lint at ExitPlanMode.** ExitPlanMode is always denied (PLAN_DENY_MESSAGE is how a plan is handed in).
  - A lint denial must not emit the plan event.
  - The runner keeps the last lint-denied plan. If the turn ends with no plan emitted, it emits that plan with `lint`: no "planning turn without a plan" error, no escalation.
  - The denial counter lives on the runner instance, per launch. A `planLint` start option enables the lint, and FakeRunner honours it.
  - Lead tasks skip the lint.
  - A plan with lint never auto-confirms, even with `confirm_unreviewed_plans`.
- **R15-4 Lenient reading.** New frontmatter keys are read leniently: an invalid value is dropped from the typed view, kept as an extra, and reported by `validate` as a warning. Limits are enforced only in the tools. An old file stays byte-identical after a read and a write.
- **R15-5 Validation.**
  - Placeholder matches are warnings.
  - A name produced by two tasks is a warning.
  - Drop the "files needs a test entry" rule; an existing test file is listed as modify.
  - Normalise `\` to `/`, then check `spec/` and `board/` case-insensitively.
  - Reject absolute paths (drive and UNC) and any path containing `..`.
  - `plan_review.rounds = 0` still runs the checks.
- **R15-6 Review-focus owner.** Drop `review_focus[].task`. The owner is the task whose test step tags the item. The `set_plan` result lists the item numbers and warns that renumbering needs re-tagging.
- **R15-7 `update_task`.** Drop the user-edit clause; `gatePlanner` is the gate. `update_task` never changes model fields. `planHash` includes `files`, `interfaces`, `no_tests`, `steps` and `review_focus`.
- **R15-8 Plan reviewer prompt.**
  - Put the checks and the previous review before the drafts.
  - Show each draft's Files and Interfaces in compact form. Steps are read only through `read_staged_plan`.
  - Build the prompt to a byte budget, with a test.
  - Add `files` to the `read_staged_plan` part enum, and the new areas to the `submit_plan_review` description.
- **R15-9 Granularity.** The role text says: "one focused session that carries its own test cycle". The 12-task cap stays. Drop the `plans.max_ratio` setting. Warn on proportion only when the plan is more than 6× the source and more than 15 KB.
- **R15-10 Schemas.**
  - `code` is at most 2000 characters.
  - Reject `create_task`/`update_task` arguments over 16 KB serialized.
  - `tech_stack` is optional.
  - Header fields are always required. `structured: false` only turns off the §4 checks and the lint.
- **R15-11 UI location.** Proposal.tsx shows neither the plan nor the drafts. Build the header, file map, checks and task rows in Dock.tsx RequestDetail. The proposal dock gets a one-line summary that links there. Next-step counts come from the planner's contract; otherwise show the first lines of the plan. Drop per-viewer step ticks.
- **R15-12 Executor context.** `taskPrompt` receives the parent request. An old prose Plan with no `### Goal` goes in as the first 2 KB of request context. The demo bundle (REQ-001 active, TASK-003 planned with plan-first) must load, validate and run with `structured` on.
- **R15-13 D15-7 scope.** Apply it to `submit_review` at the plan stage only. Document that every changes_requested also escalates the model one step (`escalateOnChangesRequested`), so more rejections mean more escalations and fewer auto-confirms.
- **R15-14 A draft deleted after finish_planning.** Error-level checks on proposed requests show as warnings. Checks never block Accept.
- **Tests to add:**
  - the lint at turn end without a retry, and with no escalation;
  - the lenient reader with bad new keys;
  - the demo bundle with `structured` on;
  - backslash and drive-letter paths;
  - a TODO-app step accepted;
  - the prompt cap keeps the checks and the previous findings;
  - `planHash` changes when the new fields change;
  - an M14 round still in progress at upgrade asks for `set_plan`;
  - `rounds = 0`;
  - a draft deleted after finishing doesn't block Accept.

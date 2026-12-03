import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { specIndexEntries, validateProject } from '../src/validate/validate.js';
import type { ValidationIssue } from '../src/model/types.js';

const TS = '"2026-03-04T05:06:07.000Z"';
const dirs: string[] = [];

afterEach(() => {
  for (const d of dirs.splice(0)) fs.rmSync(d, { recursive: true, force: true });
});

function write(root: string, rel: string, text: string): void {
  const abs = path.join(root, ...rel.split('/'));
  fs.mkdirSync(path.dirname(abs), { recursive: true });
  fs.writeFileSync(abs, text, 'utf8');
}

function remove(root: string, rel: string): void {
  fs.rmSync(path.join(root, ...rel.split('/')), { force: true });
}

const CONFIG = `name: Dream App
base_branch: main
defaults:
  plan_first: true
  review_rounds: 0
  review_at: [changes]
  auto_pickup: false
merge_strategy: squash
board_autocommit: true
`;

function requestMd(o: {
  id?: string;
  title?: string;
  status?: string;
  tasks?: string[];
  proposal?: string | null;
  extra?: string;
} = {}): string {
  const tasks = o.tasks ?? ['TASK-001', 'TASK-002'];
  return `---
id: ${o.id ?? 'REQ-001'}
title: ${o.title ?? 'Add user login'}
status: ${o.status ?? 'active'}
confidence: 95
tasks: [${tasks.join(', ')}]
proposal: ${o.proposal === undefined ? 'PROP-001' : (o.proposal ?? 'null')}
${o.extra ?? ''}created: ${TS}
updated: ${TS}
---

# Add user login

## Original request

Let users log in.
`;
}

function taskMd(o: {
  id: string;
  parent?: string;
  status?: string;
  branch?: string | null;
  parent_task?: string | null;
  depends_on?: string[];
  plan_first?: boolean;
  lead?: boolean;
  created_by?: string;
  created_via?: string;
  plan_confirmed_at?: string | null;
  spec_refs?: string[];
}): string {
  return `---
id: ${o.id}
parent: ${o.parent ?? 'REQ-001'}
title: Task ${o.id}
status: ${o.status ?? 'planned'}
order: 1
branch: ${o.branch === undefined || o.branch === null ? 'null' : o.branch}
spec_refs: [${(o.spec_refs ?? ['features/auth.md']).join(', ')}]
parent_task: ${o.parent_task ?? 'null'}
depends_on: [${(o.depends_on ?? []).join(', ')}]
plan_first: ${o.plan_first ?? true}
lead: ${o.lead ?? false}
review_rounds: 0
review_at: [changes]
plan_confirmed_at: ${o.plan_confirmed_at ? JSON.stringify(o.plan_confirmed_at) : 'null'}
created_by: ${o.created_by ?? 'user'}
created_via: ${o.created_via ?? 'user'}
created: ${TS}
updated: ${TS}
---

## Description

Do ${o.id}.
`;
}

function proposalMd(o: { id?: string; request?: string; origin_task?: string | null; filePath?: string } = {}): string {
  return `---
id: ${o.id ?? 'PROP-001'}
request: ${o.request ?? 'REQ-001'}
origin_task: ${o.origin_task ?? 'null'}
status: accepted
rejection_reason: null
created: ${TS}
updated: ${TS}
---

## Summary

Add auth.

## Rationale

Needed.

## Files

### \`${o.filePath ?? 'features/auth.md'}\`
\`\`\`\`markdown
# Auth
\`\`\`\`
`;
}

const INDEX = `# Spec index

- [Overview](overview.md): what the app is
- [Auth](features/auth.md): login
- \`decisions/ADR-001-use-specboard.md\`: why Specboard
`;

/** A complete, consistent project. */
function cleanProject(): string {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'specboard-validate-'));
  dirs.push(root);
  write(root, 'board/config.yml', CONFIG);
  write(root, 'board/requests/.gitkeep', '');
  write(root, 'board/tasks/.gitkeep', '');
  write(root, 'board/requests/REQ-001-add-user-login.md', requestMd());
  write(root, 'board/tasks/TASK-001-lead.md', taskMd({ id: 'TASK-001', lead: true, status: 'done', branch: 'specboard/TASK-001-lead' }));
  write(
    root,
    'board/tasks/TASK-002-sub.md',
    taskMd({ id: 'TASK-002', parent_task: 'TASK-001', depends_on: ['TASK-001'], created_by: 'agent', created_via: 'subtask' }),
  );
  write(root, 'spec/_proposals/.gitkeep', '');
  write(root, 'spec/_proposals/PROP-001-add-auth.md', proposalMd());
  write(root, 'spec/index.md', INDEX);
  write(root, 'spec/overview.md', '# Overview\n');
  write(root, 'spec/features/auth.md', '# Auth\n');
  write(root, 'spec/decisions/ADR-001-use-specboard.md', '# ADR-001\n');
  return root;
}

function only(issues: ValidationIssue[]): ValidationIssue {
  expect(issues).toHaveLength(1);
  return issues[0]!;
}

describe('validateProject', () => {
  it('clean project has zero issues', () => {
    expect(validateProject(cleanProject())).toEqual([]);
  });

  it('tolerates CRLF files', () => {
    const root = cleanProject();
    const p = path.join(root, 'board', 'requests', 'REQ-001-add-user-login.md');
    fs.writeFileSync(p, fs.readFileSync(p, 'utf8').replace(/\n/g, '\r\n'));
    expect(validateProject(root)).toEqual([]);
  });

  // ---- Rule 1 ----
  it('rule 1: missing board/config.yml is an error', () => {
    const root = cleanProject();
    remove(root, 'board/config.yml');
    const i = only(validateProject(root));
    expect(i).toMatchObject({ path: 'board/config.yml', severity: 'error' });
  });

  it('rule 1: unparseable config is an error', () => {
    const root = cleanProject();
    write(root, 'board/config.yml', 'name: [unclosed\n');
    const i = only(validateProject(root));
    expect(i).toMatchObject({ path: 'board/config.yml', severity: 'error' });
  });

  it('rule 1: unknown merge_strategy is an error', () => {
    const root = cleanProject();
    write(root, 'board/config.yml', CONFIG.replace('squash', 'octopus'));
    const i = only(validateProject(root));
    expect(i).toMatchObject({ path: 'board/config.yml', severity: 'error' });
    expect(i.message).toMatch(/merge_strategy/);
  });

  // ---- Rule 2 ----
  it('rule 2: a malformed file becomes an error with its path (no throw)', () => {
    const root = cleanProject();
    write(root, 'board/tasks/TASK-002-sub.md', 'no frontmatter here\n');
    const issues = validateProject(root);
    // TASK-002 still "exists" (by file name), so the request's tasks list does not cascade.
    const i = only(issues);
    expect(i).toMatchObject({ path: 'board/tasks/TASK-002-sub.md', severity: 'error' });
    expect(i.message).toMatch(/frontmatter/);
  });

  it('rule 2: bad YAML in a proposal is an error with its path', () => {
    const root = cleanProject();
    write(root, 'spec/_proposals/PROP-001-add-auth.md', '---\nid: [oops\n---\n');
    const issues = validateProject(root);
    expect(issues).toContainEqual(
      expect.objectContaining({ path: 'spec/_proposals/PROP-001-add-auth.md', severity: 'error' }),
    );
    expect(issues.every((i) => i.path === 'spec/_proposals/PROP-001-add-auth.md')).toBe(true);
  });

  it('rule 2: file name ID prefix must match frontmatter id', () => {
    const root = cleanProject();
    remove(root, 'board/requests/REQ-001-add-user-login.md');
    write(root, 'board/requests/REQ-007-add-user-login.md', requestMd());
    const i = only(validateProject(root));
    expect(i).toMatchObject({ path: 'board/requests/REQ-007-add-user-login.md', severity: 'error' });
    expect(i.message).toMatch(/REQ-001.*REQ-007/);
  });

  it('rule 2: unknown status is an error', () => {
    const root = cleanProject();
    write(root, 'board/requests/REQ-001-add-user-login.md', requestMd({ status: 'wip' }));
    const i = only(validateProject(root));
    expect(i).toMatchObject({ path: 'board/requests/REQ-001-add-user-login.md', severity: 'error' });
    expect(i.message).toMatch(/status/);
  });

  it('rule 2: missing / wrongly typed required field is an error', () => {
    const root = cleanProject();
    const text = taskMd({ id: 'TASK-002', parent_task: 'TASK-001', depends_on: ['TASK-001'] }).replace(
      'order: 1',
      'order: first',
    );
    write(root, 'board/tasks/TASK-002-sub.md', text);
    const i = only(validateProject(root));
    expect(i).toMatchObject({ path: 'board/tasks/TASK-002-sub.md', severity: 'error' });
    expect(i.message).toMatch(/order/);
  });

  it('rule 2: a file without an ID prefix is a warning', () => {
    const root = cleanProject();
    write(root, 'board/tasks/notes.md', 'hello\n');
    const i = only(validateProject(root));
    expect(i).toMatchObject({ path: 'board/tasks/notes.md', severity: 'warning' });
  });

  // ---- Rule 3 ----
  it('rule 3: duplicate IDs are errors on both paths', () => {
    const root = cleanProject();
    write(root, 'board/requests/REQ-001-copy.md', requestMd());
    const issues = validateProject(root);
    expect(issues).toHaveLength(2);
    expect(issues.map((i) => [i.path, i.severity])).toEqual([
      ['board/requests/REQ-001-add-user-login.md', 'error'],
      ['board/requests/REQ-001-copy.md', 'error'],
    ]);
    expect(issues[0]!.message).toMatch(/duplicate id REQ-001/);
  });

  // ---- Rule 4 ----
  it('rule 4: task.parent must exist', () => {
    const root = cleanProject();
    write(root, 'board/tasks/TASK-003-orphan.md', taskMd({ id: 'TASK-003', parent: 'REQ-009' }));
    const i = only(validateProject(root));
    expect(i).toMatchObject({ path: 'board/tasks/TASK-003-orphan.md', severity: 'error' });
    expect(i.message).toMatch(/REQ-009/);
  });

  it('rule 4: request.tasks entries must exist', () => {
    const root = cleanProject();
    write(root, 'board/requests/REQ-001-add-user-login.md', requestMd({ tasks: ['TASK-001', 'TASK-002', 'TASK-099'] }));
    const i = only(validateProject(root));
    expect(i).toMatchObject({ path: 'board/requests/REQ-001-add-user-login.md', severity: 'error' });
    expect(i.message).toMatch(/TASK-099/);
  });

  it('rule 4: request.tasks entries must point back', () => {
    const root = cleanProject();
    write(root, 'board/requests/REQ-002-other.md', requestMd({ id: 'REQ-002', tasks: ['TASK-001'], proposal: null }));
    const issues = validateProject(root);
    const i = only(issues);
    expect(i).toMatchObject({ path: 'board/requests/REQ-002-other.md', severity: 'error' });
    expect(i.message).toMatch(/TASK-001 has parent REQ-001/);
  });

  it('rule 4: task not listed by its parent request is a warning', () => {
    const root = cleanProject();
    write(root, 'board/requests/REQ-001-add-user-login.md', requestMd({ tasks: ['TASK-001'] }));
    const i = only(validateProject(root));
    expect(i).toMatchObject({ path: 'board/tasks/TASK-002-sub.md', severity: 'warning' });
  });

  it('rule 4: parent_task must exist', () => {
    const root = cleanProject();
    write(root, 'board/tasks/TASK-002-sub.md', taskMd({ id: 'TASK-002', parent_task: 'TASK-050' }));
    const i = only(validateProject(root));
    expect(i).toMatchObject({ path: 'board/tasks/TASK-002-sub.md', severity: 'error' });
    expect(i.message).toMatch(/TASK-050/);
  });

  it('rule 4: parent_task must be a lead', () => {
    const root = cleanProject();
    write(
      root,
      'board/tasks/TASK-001-lead.md',
      taskMd({ id: 'TASK-001', lead: false, status: 'done', branch: 'specboard/TASK-001-lead' }),
    );
    const i = only(validateProject(root));
    expect(i).toMatchObject({ path: 'board/tasks/TASK-002-sub.md', severity: 'error' });
    expect(i.message).toMatch(/not a lead/);
  });

  it('rule 4: parent_task must have the same parent request', () => {
    const root = cleanProject();
    write(root, 'board/requests/REQ-002-other.md', requestMd({ id: 'REQ-002', tasks: ['TASK-003'], proposal: null }));
    write(root, 'board/tasks/TASK-003-x.md', taskMd({ id: 'TASK-003', parent: 'REQ-002', parent_task: 'TASK-001' }));
    const i = only(validateProject(root));
    expect(i).toMatchObject({ path: 'board/tasks/TASK-003-x.md', severity: 'error' });
    expect(i.message).toMatch(/belongs to REQ-001/);
  });

  it('rule 4: depends_on entries must exist', () => {
    const root = cleanProject();
    write(
      root,
      'board/tasks/TASK-002-sub.md',
      taskMd({ id: 'TASK-002', parent_task: 'TASK-001', depends_on: ['TASK-001', 'TASK-404'] }),
    );
    const i = only(validateProject(root));
    expect(i).toMatchObject({ path: 'board/tasks/TASK-002-sub.md', severity: 'error' });
    expect(i.message).toMatch(/TASK-404/);
  });

  it('rule 4: dependency cycles are errors on every task in the cycle', () => {
    const root = cleanProject();
    write(
      root,
      'board/tasks/TASK-001-lead.md',
      taskMd({ id: 'TASK-001', lead: true, status: 'done', branch: 'b', depends_on: ['TASK-002'] }),
    );
    const issues = validateProject(root);
    expect(issues.map((i) => [i.path, i.severity])).toEqual([
      ['board/tasks/TASK-001-lead.md', 'error'],
      ['board/tasks/TASK-002-sub.md', 'error'],
    ]);
    expect(issues[0]!.message).toBe('dependency cycle: TASK-001 -> TASK-002 -> TASK-001');
  });

  it('rule 4: self-dependency is a cycle', () => {
    const root = cleanProject();
    write(
      root,
      'board/tasks/TASK-002-sub.md',
      taskMd({ id: 'TASK-002', parent_task: 'TASK-001', depends_on: ['TASK-002'] }),
    );
    const i = only(validateProject(root));
    expect(i).toMatchObject({ path: 'board/tasks/TASK-002-sub.md', severity: 'error' });
    expect(i.message).toMatch(/cycle/);
  });

  it('rule 4: request.proposal must exist', () => {
    const root = cleanProject();
    write(root, 'board/requests/REQ-001-add-user-login.md', requestMd({ proposal: 'PROP-002' }));
    const i = only(validateProject(root));
    expect(i).toMatchObject({ path: 'board/requests/REQ-001-add-user-login.md', severity: 'error' });
    expect(i.message).toMatch(/PROP-002/);
  });

  it('rule 4: proposal.request must point back', () => {
    const root = cleanProject();
    write(root, 'board/requests/REQ-002-other.md', requestMd({ id: 'REQ-002', tasks: [], proposal: null }));
    write(root, 'spec/_proposals/PROP-001-add-auth.md', proposalMd({ request: 'REQ-002' }));
    const i = only(validateProject(root));
    expect(i).toMatchObject({ path: 'board/requests/REQ-001-add-user-login.md', severity: 'error' });
    expect(i.message).toMatch(/belongs to REQ-002/);
  });

  it('rule 4: proposal.request must exist', () => {
    const root = cleanProject();
    write(root, 'spec/_proposals/PROP-002-x.md', proposalMd({ id: 'PROP-002', request: 'REQ-404' }));
    const i = only(validateProject(root));
    expect(i).toMatchObject({ path: 'spec/_proposals/PROP-002-x.md', severity: 'error' });
  });

  // ---- Rule 5 ----
  it('rule 5: spec file missing from the index is a warning', () => {
    const root = cleanProject();
    write(root, 'spec/glossary.md', '# Glossary\n');
    write(root, 'spec/_proposals/notes.md', 'ignored'); // _proposals is excluded from the index check
    const issues = validateProject(root);
    const glossary = issues.filter((i) => i.path === 'spec/index.md');
    expect(only(glossary)).toEqual({
      path: 'spec/index.md',
      severity: 'warning',
      message: 'spec/glossary.md is not listed in the index',
    });
  });

  it('rule 5: index entry pointing to a missing file is an error', () => {
    const root = cleanProject();
    write(root, 'spec/index.md', INDEX + '- [API](api.md): endpoints\n');
    const i = only(validateProject(root));
    expect(i).toMatchObject({ path: 'spec/index.md', severity: 'error' });
    expect(i.message).toMatch(/api\.md/);
  });

  it('rule 5: entries are read from links and inline code, not fenced blocks', () => {
    expect(
      specIndexEntries('- [A](./a.md#top)\n- `b/c.md` x\n```\n[z](z.md)\n```\n- [web](https://x.io/y.md)\n'),
    ).toEqual(['a.md', 'b/c.md']);
  });

  // ---- Rule 6 ----
  it('rule 6: unsafe proposal file paths are errors', () => {
    for (const bad of ['../board/config.yml', '/etc/passwd', 'C:/x.md', '_proposals/PROP-009.md', 'features/CON.md', 'notes.txt', 'features /x.md', 'features./x.md']) {
      const root = cleanProject();
      write(root, 'spec/_proposals/PROP-001-add-auth.md', proposalMd({ filePath: bad }));
      const i = only(validateProject(root));
      expect(i).toMatchObject({ path: 'spec/_proposals/PROP-001-add-auth.md', severity: 'error' });
      expect(i.message).toMatch(/unsafe proposal file path/);
    }
  });

  // ---- Rule 7 ----
  it('rule 7: request done with an unfinished task is an error', () => {
    const root = cleanProject();
    write(root, 'board/requests/REQ-001-add-user-login.md', requestMd({ status: 'done' }));
    const i = only(validateProject(root));
    expect(i).toEqual({
      path: 'board/requests/REQ-001-add-user-login.md',
      severity: 'error',
      message: 'request is done but TASK-002 is planned',
    });
  });

  it('rule 7: task done without a branch is a warning', () => {
    const root = cleanProject();
    write(root, 'board/tasks/TASK-001-lead.md', taskMd({ id: 'TASK-001', lead: true, status: 'done', branch: null }));
    const i = only(validateProject(root));
    expect(i).toMatchObject({ path: 'board/tasks/TASK-001-lead.md', severity: 'warning' });
  });

  const TASK2 = 'board/tasks/TASK-002-sub.md';
  const TASK1 = 'board/tasks/TASK-001-lead.md';
  const REQ1 = 'board/requests/REQ-001-add-user-login.md';
  const sub = (o: Partial<Parameters<typeof taskMd>[0]> = {}) =>
    taskMd({ id: 'TASK-002', parent_task: 'TASK-001', depends_on: ['TASK-001'], created_via: 'subtask', ...o });

  it("rule 7: created_via 'todo' with plan_first false is an error; other origins may skip planning", () => {
    const root = cleanProject();
    write(root, TASK2, sub({ created_via: 'todo', plan_first: false }));
    expect(validateProject(root)).toEqual([
      { path: TASK2, severity: 'error', message: "task created via 'todo' must have plan_first: true" },
    ]);
    for (const via of ['user', 'planner', 'subtask', 'schedule']) {
      write(root, TASK2, sub({ created_via: via, plan_first: false, created_by: 'agent' }));
      expect(validateProject(root), via).toEqual([]);
    }
    write(root, TASK2, sub({ created_via: 'todo', plan_first: true, created_by: 'agent' }));
    expect(validateProject(root)).toEqual([]);
  });

  it("rule 7: created_via 'subtask' needs a parent_task that is a lead of the same request", () => {
    const root = cleanProject();
    write(root, TASK2, sub({ parent_task: null }));
    expect(validateProject(root)).toEqual([
      {
        path: TASK2,
        severity: 'error',
        message: "task created via 'subtask' must have a parent_task (a lead task of the same request)",
      },
    ]);
    write(root, TASK2, sub({ parent_task: 'TASK-009' }));
    expect(validateProject(root)).toEqual([{ path: TASK2, severity: 'error', message: 'parent_task TASK-009 does not exist' }]);
    write(root, TASK1, taskMd({ id: 'TASK-001', lead: false, status: 'done', branch: 'specboard/TASK-001-lead' }));
    write(root, TASK2, sub());
    expect(validateProject(root)).toEqual([{ path: TASK2, severity: 'error', message: 'parent_task TASK-001 is not a lead task' }]);
  });

  it("rule 7: created_via 'subtask' lead in another request is an error", () => {
    const root = cleanProject();
    write(root, REQ1, requestMd({ tasks: ['TASK-002'] }));
    write(root, 'board/requests/REQ-002-other.md', requestMd({ id: 'REQ-002', tasks: ['TASK-001'], proposal: null }));
    write(root, TASK1, taskMd({ id: 'TASK-001', parent: 'REQ-002', lead: true, status: 'done', branch: 'b' }));
    expect(validateProject(root)).toEqual([
      { path: TASK2, severity: 'error', message: 'parent_task TASK-001 belongs to REQ-002, not REQ-001' },
    ]);
  });

  it('rule 7: a non-draft task under an intake/clarifying/proposed request is an error', () => {
    for (const status of ['intake', 'clarifying', 'proposed']) {
      const root = cleanProject();
      write(root, REQ1, requestMd({ status }));
      write(root, TASK1, taskMd({ id: 'TASK-001', lead: true, status: 'draft' }));
      expect(validateProject(root), status).toEqual([
        {
          path: TASK2,
          severity: 'error',
          message: `task is planned but its request REQ-001 is ${status} (only draft tasks are allowed before the request is active)`,
        },
      ]);
      write(root, TASK2, sub({ status: 'draft' }));
      expect(validateProject(root), status).toEqual([]);
    }
  });

  it('rule 7: a draft task under an active/done/cancelled request is an error', () => {
    for (const status of ['active', 'done', 'cancelled']) {
      const root = cleanProject();
      write(root, REQ1, requestMd({ status }));
      write(root, TASK2, sub({ status: 'draft' }));
      const issues = validateProject(root);
      expect(issues, status).toContainEqual({
        path: TASK2,
        severity: 'error',
        message: `task is draft but its request REQ-001 is ${status} (draft tasks must be approved or deleted)`,
      });
      // A done request with a draft task is also "done but TASK-002 is draft" (rule 7, request side).
      expect(issues, status).toHaveLength(status === 'done' ? 2 : 1);
    }
  });

  it('rule 7: a dependency that is abandoned is a warning', () => {
    const root = cleanProject();
    write(root, TASK1, taskMd({ id: 'TASK-001', lead: true, status: 'abandoned' }));
    expect(validateProject(root)).toEqual([
      { path: TASK2, severity: 'warning', message: 'depends_on entry TASK-001 is abandoned, so this task can never start' },
    ]);
  });

  it('task_defaults with a bad shape is an error; a good one is clean', () => {
    const good = 'task_defaults:\n  plan_first: true\n  lead: false\n  review_rounds: 2\n  review_at: [plan, changes]\n  start_now: false\n';
    const root = cleanProject();
    write(root, REQ1, requestMd({ extra: good }));
    expect(validateProject(root)).toEqual([]);
    const cases: [string, string][] = [
      [good.replace('review_rounds: 2', 'review_rounds: 6'), '"review_rounds" must be an integer from 0 to 5'],
      [good.replace('review_rounds: 2', 'review_rounds: 1.5'), '"review_rounds" must be an integer from 0 to 5'],
      [good.replace('review_rounds: 2', 'review_rounds: -1'), '"review_rounds" must be an integer from 0 to 5'],
      [good.replace('[plan, changes]', '[]'), '"review_at" must name at least one stage when review_rounds > 0'],
      [good.replace('[plan, changes]', '[later]'), '"review_at" must be a list of plan/changes'],
      [good.replace('[plan, changes]', '[plan, plan]'), '"review_at" must not repeat a stage'],
      [good.replace('lead: false', 'lead: "no"'), '"lead" must be true or false'],
      [good.replace('  start_now: false\n', ''), '"start_now" must be true or false'],
      [good + '  colour: red\n', 'has unknown key "colour"'],
      ['task_defaults: [1]\n', 'must be a mapping'],
    ];
    for (const [extra, msg] of cases) {
      write(root, REQ1, requestMd({ extra }));
      expect(validateProject(root), msg).toEqual([
        { path: REQ1, severity: 'error', message: `invalid request: field "task_defaults" ${msg}` },
      ]);
    }
    // review_rounds 0 with an empty review_at is fine.
    write(root, REQ1, requestMd({ extra: good.replace('review_rounds: 2', 'review_rounds: 0').replace('[plan, changes]', '[]') }));
    expect(validateProject(root)).toEqual([]);
  });

  it('origin_task must exist and belong to the same request', () => {
    const root = cleanProject();
    const PROP2 = 'spec/_proposals/PROP-002-drift.md';
    write(root, PROP2, proposalMd({ id: 'PROP-002', origin_task: 'TASK-002' }));
    expect(validateProject(root)).toEqual([]);
    write(root, PROP2, proposalMd({ id: 'PROP-002', origin_task: 'TASK-009' }));
    expect(validateProject(root)).toEqual([{ path: PROP2, severity: 'error', message: 'origin_task TASK-009 does not exist' }]);
    write(root, 'board/requests/REQ-002-other.md', requestMd({ id: 'REQ-002', status: 'intake', tasks: ['TASK-003'], proposal: null }));
    write(root, 'board/tasks/TASK-003-other.md', taskMd({ id: 'TASK-003', parent: 'REQ-002', status: 'draft' }));
    write(root, PROP2, proposalMd({ id: 'PROP-002', origin_task: 'TASK-003' }));
    expect(validateProject(root)).toEqual([
      { path: PROP2, severity: 'error', message: 'origin_task TASK-003 belongs to REQ-002, not REQ-001' },
    ]);
  });

  it('request.proposal must point to a planning proposal (origin_task null)', () => {
    const root = cleanProject();
    write(root, 'spec/_proposals/PROP-001-add-auth.md', proposalMd({ origin_task: 'TASK-002' }));
    expect(validateProject(root)).toEqual([
      {
        path: REQ1,
        severity: 'error',
        message:
          "proposal PROP-001 is a drift proposal from TASK-002, not the request's planning proposal (origin_task must be null)",
      },
    ]);
  });

  // ---- Review follow-ups ----
  const DUP_FIXTURES = [
    {
      kind: 'request',
      a: 'board/requests/REQ-001-add-user-login.md',
      b: 'board/requests/REQ-001-dup.md',
      text: () => requestMd(),
      id: 'REQ-001',
    },
    {
      kind: 'task',
      a: 'board/tasks/TASK-001-lead.md',
      b: 'board/tasks/TASK-001-dup.md',
      text: () => taskMd({ id: 'TASK-001', lead: true, status: 'done', branch: 'specboard/TASK-001-lead' }),
      id: 'TASK-001',
    },
    {
      kind: 'proposal',
      a: 'spec/_proposals/PROP-001-add-auth.md',
      b: 'spec/_proposals/PROP-001-dup.md',
      text: () => proposalMd(),
      id: 'PROP-001',
    },
  ];

  it.each(DUP_FIXTURES)('rule 3: duplicate $kind ids are errors on both paths', ({ a, b, text, id }) => {
    const root = cleanProject();
    write(root, b, text());
    const issues = validateProject(root);
    expect(issues.map((i) => [i.path, i.severity, i.message.startsWith(`duplicate id ${id}`)])).toEqual(
      [a, b].sort().map((p) => [p, 'error', true]),
    );
  });

  it.each(DUP_FIXTURES)('rule 3: a duplicate $kind that fails to parse is still reported', ({ a, b, text, id }) => {
    const root = cleanProject();
    write(root, b, text().replace(/^title: .*$/m, 'title: 5').replace(/^status: .*$/m, 'status: bogus'));
    const issues = validateProject(root);
    expect(issues).toContainEqual(expect.objectContaining({ path: a, severity: 'error', message: expect.stringMatching(`duplicate id ${id}`) }));
    expect(issues).toContainEqual(expect.objectContaining({ path: b, severity: 'error', message: expect.stringMatching(`duplicate id ${id}`) }));
    expect(issues).toContainEqual(expect.objectContaining({ path: b, severity: 'error', message: expect.stringMatching(/^invalid /) }));
  });

  it.each(DUP_FIXTURES)('rule 2: unknown $kind status is an error', ({ a, text }) => {
    const root = cleanProject();
    write(root, a, text().replace(/^status: .*$/m, 'status: bogus'));
    const issues = validateProject(root);
    expect(issues).toContainEqual(expect.objectContaining({ path: a, severity: 'error', message: expect.stringMatching(/status/) }));
    expect(issues.filter((i) => i.path === a)).toHaveLength(1);
  });

  it('rule 2: a proposal missing a required field is an error', () => {
    const root = cleanProject();
    write(root, 'spec/_proposals/PROP-001-add-auth.md', proposalMd().replace('rejection_reason: null\n', ''));
    const i = only(validateProject(root));
    expect(i).toMatchObject({ path: 'spec/_proposals/PROP-001-add-auth.md', severity: 'error' });
    expect(i.message).toMatch(/rejection_reason/);
  });

  it('rule 2: a misnamed file that still starts with an id is an error (its id would be reused)', () => {
    for (const name of ['REQ-002_bad.md', 'REQ-002-x.MD']) {
      const root = cleanProject();
      write(root, `board/requests/${name}`, requestMd({ id: 'REQ-002', tasks: [], proposal: null }));
      const i = only(validateProject(root));
      expect(i).toMatchObject({ path: `board/requests/${name}`, severity: 'error' });
    }
  });

  it('rule 6: an unclosed fence cannot hide unsafe proposal paths', () => {
    const root = cleanProject();
    const text = proposalMd({ filePath: '../../evil.md' }).replace('Add auth.', 'See:\n~~~\nexample');
    write(root, 'spec/_proposals/PROP-001-add-auth.md', text);
    const issues = validateProject(root);
    expect(issues).toContainEqual(
      expect.objectContaining({ path: 'spec/_proposals/PROP-001-add-auth.md', severity: 'error', message: expect.stringMatching(/unsafe proposal file path/) }),
    );
  });

  it('unclosed code fences in board documents are errors', () => {
    const root = cleanProject();
    write(root, 'board/requests/REQ-001-add-user-login.md', requestMd() + '\n```js\nconst x = 1;\n');
    const i = only(validateProject(root));
    expect(i).toMatchObject({ path: 'board/requests/REQ-001-add-user-login.md', severity: 'error' });
    expect(i.message).toMatch(/unclosed code fence/);
  });

  it('spec_refs must be valid spec paths and point at spec files', () => {
    const root = cleanProject();
    const base = sub({ created_by: 'agent' });
    const cases: [string, 'error' | 'warning', string][] = [
      [String.raw`features\auth.md`, 'error', 'path must use forward slashes, not backslashes'],
      ['../board/config.yml', 'error', 'path must not contain a ".." segment'],
      ['/features/auth.md', 'error', 'path must be relative to spec/ (starts with /)'],
      ['C:/x.md', 'error', 'path must not contain ":" (drive letters and streams are not allowed)'],
      ['_proposals/PROP-001-add-auth.md', 'error', 'path must not target _proposals/'],
      ['features/aux.md', 'error', 'path segment "aux.md" is a reserved Windows device name'],
      ['features/auth.txt', 'error', 'path must name a .md file'],
      ['features/missing.md', 'warning', ''],
    ];
    for (const [ref, severity, problem] of cases) {
      write(root, TASK2, base.replace('spec_refs: [features/auth.md]', `spec_refs: ["${ref.replace(/\\/g, '\\\\')}"]`));
      const message =
        severity === 'warning'
          ? `spec_refs entry "${ref}" does not match a file in spec/`
          : `spec_refs entry "${ref}" is not a valid spec path: ${problem}`;
      expect(validateProject(root), ref).toEqual([{ path: TASK2, severity, message }]);
    }
  });

  it('rule 5: spec files with spaces can be listed with <...> links or code spans', () => {
    const root = cleanProject();
    write(root, 'spec/features/user profile.md', '# P\n');
    write(root, 'spec/features/other file.md', '# O\n');
    write(root, 'spec/features/third one.md', '# T\n');
    write(
      root,
      'spec/index.md',
      INDEX + '- [Profile](<features/user profile.md> "title")\n- `features/other file.md`\n\n[3]: <features/third one.md>\n',
    );
    expect(validateProject(root)).toEqual([]);
  });

  it('rule 5: reference definitions, spec/-prefixed entries and ".." entries', () => {
    expect(specIndexEntries('[glossary]: glossary.md\n[x]: <a b.md> "t"\n')).toEqual(['glossary.md', 'a b.md']);
    const root = cleanProject();
    write(root, 'spec/glossary.md', '# G\n');
    write(root, 'spec/index.md', INDEX + '[glossary]: glossary.md\n- [Overview again](spec/overview.md)\n');
    expect(validateProject(root)).toEqual([]);
    write(root, 'spec/index.md', INDEX + '[glossary]: glossary.md\n- [Up](../board/config.yml.md)\n- [Up2](../spec/overview.md)\n');
    const issues = validateProject(root);
    expect(issues).toHaveLength(2);
    for (const i of issues) {
      expect(i).toMatchObject({ path: 'spec/index.md', severity: 'error' });
      expect(i.message).toMatch(/does not exist/);
    }
  });

  it('rule 5: an entry differing only in case gives one clear warning', () => {
    const root = cleanProject();
    write(root, 'spec/Glossary.md', '# G\n');
    write(root, 'spec/index.md', INDEX + '- [Glossary](glossary.md)\n');
    const i = only(validateProject(root));
    expect(i).toMatchObject({ path: 'spec/index.md', severity: 'warning' });
    expect(i.message).toMatch(/case of spec\/Glossary\.md/);
  });

  // ---- General ----
  it('sorts by path then message and never throws on a nonexistent root', () => {
    const root = cleanProject();
    write(root, 'board/config.yml', 'merge_strategy: nope\n');
    write(root, 'board/requests/REQ-001-add-user-login.md', requestMd({ status: 'done', proposal: 'PROP-009' }));
    const issues = validateProject(root);
    const keys = issues.map((i) => `${i.path}\0${i.message}`);
    expect(keys).toEqual([...keys].sort());
    expect(issues[0]!.path).toBe('board/config.yml');

    const missing = path.join(os.tmpdir(), 'specboard-does-not-exist-' + Date.now());
    expect(() => validateProject(missing)).not.toThrow();
    expect(validateProject(missing)).toContainEqual(
      expect.objectContaining({ path: 'board/config.yml', severity: 'error' }),
    );
  });
});

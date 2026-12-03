// The card's status line while a tool runs reads as plain words, never a raw tool id.
import { describe, it, expect } from 'vitest';
import { toolLine } from '../src/orchestrator/orchestrator.js';

describe('toolLine', () => {
  it("says Specboard's own tools in words", () => {
    expect(toolLine('mcp__specboard__set_plan', {})).toBe('Writing the plan');
    expect(toolLine('mcp__specboard__ask_user', { questions: [] })).toBe('Asking you questions');
    expect(toolLine('mcp__specboard__some_new_tool', {})).toBe('Some new tool');
    expect(toolLine('mcp__other__fetch_page', {})).toBe('Fetch page');
    for (const n of ['mcp__specboard__set_plan', 'mcp__specboard__create_task', 'mcp__x__y_z']) expect(toolLine(n, {})).not.toMatch(/mcp__/);
  });

  it('shortens paths and commands', () => {
    expect(toolLine('Read', { file_path: 'C:\\Users\\me\\.specboard\\worktrees\\p\\TASK-1\\src\\app.ts' })).toBe('Reading …/src/app.ts');
    expect(toolLine('Edit', { file_path: 'src/a.ts' })).toBe('Editing src/a.ts');
    expect(toolLine('Glob', { pattern: '**/*' })).toBe('Searching the code');
    expect(toolLine('Bash', { command: 'npm   test' })).toBe('Running npm test');
    expect(toolLine('Bash', { command: 'x'.repeat(80) })).toBe(`Running ${'x'.repeat(60)}…`);
    expect(toolLine('ExitPlanMode', {})).toBe('Handing in the plan');
    expect(toolLine('SomethingElse', {})).toBe('SomethingElse');
  });
});

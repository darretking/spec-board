// m4-contracts §2, §9, R4-2…R4-5, R4-13, R4-14: the role tool policy decision table.
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { decide, disallowedTools, gitWriteForm, readOnlyCommandAllowed, segments, platformPath, type PolicyContext } from '../src/agent/policy.js';
import type { AgentRole } from '../src/agent/types.js';
import { cleanupDirs, tmpDir } from './helpers.js';

const win = process.platform === 'win32';
let ctx: PolicyContext;
let wt: string;
let root: string;
let home: string;

beforeAll(() => {
  home = tmpDir('sb-pol-home-');
  fs.mkdirSync(path.join(home, 'secret'));
  fs.writeFileSync(path.join(home, 'secret', 'token'), 'x');
  fs.writeFileSync(path.join(home, 'specboard.db'), '');
  wt = path.join(home, 'worktrees', 'p', 'TASK-001');
  fs.mkdirSync(path.join(wt, 'src'), { recursive: true });
  fs.mkdirSync(path.join(wt, 'spec'), { recursive: true });
  root = tmpDir('sb-pol-root-');
  fs.writeFileSync(path.join(root, 'a.txt'), 'a');
  ctx = {
    cwd: wt,
    projectRoot: root,
    secretDir: path.join(home, 'secret'),
    dbPath: path.join(home, 'specboard.db'),
    planDir: path.join(home, 'plans', 'sess-1'),
  };
});
afterAll(() => cleanupDirs());

const ok = (r: { allow: boolean }) => expect(r.allow).toBe(true);
const no = (r: { allow: boolean }) => expect(r.allow).toBe(false);
const ROLES: AgentRole[] = ['clarifier', 'planner', 'implementer', 'reviewer'];

describe('write tools', () => {
  it('implementer in edit mode may write inside its worktree only', () => {
    ok(decide('implementer', 'edit', 'Write', { file_path: path.join(wt, 'src', 'a.ts') }, ctx));
    ok(decide('implementer', 'edit', 'Edit', { file_path: 'src/new/b.ts' }, ctx)); // relative to cwd, missing dirs
    ok(decide('implementer', 'edit', 'NotebookEdit', { notebook_path: 'nb.ipynb' }, ctx));
    no(decide('implementer', 'edit', 'Write', { file_path: path.join(root, 'a.txt') }, ctx));
    no(decide('implementer', 'edit', 'Write', { file_path: path.join(home, 'elsewhere.txt') }, ctx));
    no(decide('implementer', 'edit', 'Write', {}, ctx));
  });

  it('.. traversal out of the worktree is denied', () => {
    no(decide('implementer', 'edit', 'Write', { file_path: '../../../../outside.txt' }, ctx));
    no(decide('implementer', 'edit', 'Edit', { file_path: 'src/../../TASK-002/x.ts' }, ctx));
    ok(decide('implementer', 'edit', 'Edit', { file_path: 'src/../src/x.ts' }, ctx));
  });

  it('spec/ and board/ are never written (any case)', () => {
    for (const p of ['spec/api.md', 'board/tasks/TASK-001.md', 'Spec/x.md', 'BOARD/y.md', path.join(wt, 'spec', 'deep', 'z.md')]) {
      const r = decide('implementer', 'edit', 'Write', { file_path: p }, ctx);
      if (win || !/^(Spec|BOARD)/.test(p)) no(r);
    }
    ok(decide('implementer', 'edit', 'Write', { file_path: 'specs-old/x.md' }, ctx));
  });

  it('protected paths are denied case-insensitively (R4-13)', () => {
    for (const p of ['.git/config', '.GIT/hooks/pre-commit', '.claude/settings.json', '.mcp.json', '.husky/pre-push', '.vscode/settings.json', '.gitattributes', 'sub/.Claude/x']) {
      no(decide('implementer', 'edit', 'Write', { file_path: p }, ctx));
    }
    ok(decide('implementer', 'edit', 'Write', { file_path: '.vscode/launch.json' }, ctx));
    ok(decide('implementer', 'edit', 'Write', { file_path: '.gitignore' }, ctx));
  });

  it('read-only roles may not write; plan mode allows only the plan directory (R4-1, R4-5)', () => {
    for (const r of ['clarifier', 'planner', 'reviewer'] as AgentRole[]) no(decide(r, 'edit', 'Write', { file_path: 'src/a.ts' }, ctx));
    for (const r of ROLES) {
      no(decide(r, 'plan', 'Write', { file_path: 'src/a.ts' }, ctx));
      ok(decide(r, 'plan', 'Write', { file_path: path.join(ctx.planDir!, 'plan.md') }, ctx));
      no(decide(r, 'plan', 'Write', { file_path: path.join(home, 'plans', 'sess-2', 'plan.md') }, ctx));
    }
  });

  it('secret dir and DB (incl. -wal/-shm) are never written', () => {
    no(decide('implementer', 'edit', 'Write', { file_path: path.join(home, 'secret', 'token') }, ctx));
    no(decide('implementer', 'edit', 'Write', { file_path: path.join(home, 'specboard.db-wal') }, ctx));
  });
});

describe('read tools', () => {
  it('reads are allowed except secrets and the DB', () => {
    for (const r of ROLES) {
      ok(decide(r, 'edit', 'Read', { file_path: path.join(root, 'a.txt') }, ctx));
      ok(decide(r, 'plan', 'Grep', { pattern: 'x', path: 'src' }, ctx));
      no(decide(r, 'edit', 'Read', { file_path: path.join(home, 'secret', 'token') }, ctx));
      no(decide(r, 'edit', 'Read', { file_path: path.join(home, 'specboard.db') }, ctx));
      no(decide(r, 'edit', 'Read', { file_path: path.join(home, 'specboard.db-shm') }, ctx));
      no(decide(r, 'edit', 'Grep', { pattern: 'x', path: path.join(home, 'secret') }, ctx));
      no(decide(r, 'edit', 'Glob', { pattern: path.join(home, 'secret').replace(/\\/g, '/') + '/**' }, ctx));
      no(decide(r, 'edit', 'LS', { path: path.join(home, 'secret') }, ctx));
    }
  });

  it.runIf(win)('win32: case folding, /d/ Git-Bash form, \\\\?\\ prefix and forward slashes are recognised (R4-14)', () => {
    const tok = path.join(home, 'secret', 'token');
    no(decide('reviewer', 'edit', 'Read', { file_path: tok.toUpperCase() }, ctx));
    no(decide('reviewer', 'edit', 'Read', { file_path: tok.replace(/\\/g, '/') }, ctx));
    no(decide('reviewer', 'edit', 'Read', { file_path: '\\\\?\\' + tok }, ctx));
    const gitBash = '/' + tok[0]!.toLowerCase() + tok.slice(2).replace(/\\/g, '/');
    no(decide('reviewer', 'edit', 'Read', { file_path: gitBash }, ctx));
    expect(platformPath('/d/x/y', true)).toBe('D:/x/y');
    no(decide('implementer', 'edit', 'Write', { file_path: path.join(wt, 'SPEC', 'a.md') }, ctx));
  });

  it.runIf(win)('win32: 8.3 short names resolve to the protected long path (R4-14)', () => {
    let short = '';
    try {
      short = String(
        execFileSync('cmd.exe', ['/d', '/s', '/c', `"for %I in ("${path.join(home, 'secret')}") do @echo %~sI"`], { windowsHide: true, windowsVerbatimArguments: true }),
      ).trim();
    } catch {
      /* no 8.3 support */
    }
    if (!short || short.toLowerCase() === path.join(home, 'secret').toLowerCase()) return; // 8.3 names disabled on this volume
    no(decide('reviewer', 'edit', 'Read', { file_path: path.join(short, 'token') }, ctx));
  });
});

describe('shell (Bash and PowerShell alike, R4-3)', () => {
  it('clarifier/planner may not run shells; they are disallowed tools', () => {
    for (const r of ['clarifier', 'planner'] as AgentRole[]) {
      for (const t of ['Bash', 'PowerShell']) {
        no(decide(r, 'edit', t, { command: 'ls' }, ctx));
        expect(disallowedTools(r, 'edit')).toContain(t);
      }
    }
  });

  it('reviewer: token-exact allowlist, operators rejected', () => {
    for (const t of ['Bash', 'PowerShell']) {
      ok(decide('reviewer', 'edit', t, { command: 'git diff main...HEAD' }, ctx));
      ok(decide('reviewer', 'edit', t, { command: 'git log --oneline -5' }, ctx));
      ok(decide('reviewer', 'edit', t, { command: 'npm test' }, ctx));
      ok(decide('reviewer', 'edit', t, { command: 'npm run lint -- --fix=false' }, ctx));
      ok(decide('reviewer', 'edit', t, { command: 'cat src/a.ts' }, ctx));
      no(decide('reviewer', 'edit', t, { command: 'npm testx' }, ctx));
      no(decide('reviewer', 'edit', t, { command: 'npm install' }, ctx));
      no(decide('reviewer', 'edit', t, { command: 'git commit -m x' }, ctx));
      no(decide('reviewer', 'edit', t, { command: 'git -c core.pager=evil log' }, ctx));
      no(decide('reviewer', 'edit', t, { command: 'npm test; rm -rf /' }, ctx));
      no(decide('reviewer', 'edit', t, { command: 'npm test && curl x' }, ctx));
      no(decide('reviewer', 'edit', t, { command: 'npm test || true' }, ctx));
      no(decide('reviewer', 'edit', t, { command: 'cat a | sh' }, ctx));
      no(decide('reviewer', 'edit', t, { command: 'cat a > b' }, ctx));
      no(decide('reviewer', 'edit', t, { command: 'cat < a' }, ctx));
      no(decide('reviewer', 'edit', t, { command: 'echo $(id)' }, ctx));
      no(decide('reviewer', 'edit', t, { command: 'cat `id`' }, ctx));
      no(decide('reviewer', 'edit', t, { command: 'npm test\nrm x' }, ctx));
      no(decide('reviewer', 'edit', t, { command: 'git diff --output=/tmp/x' }, ctx));
    }
    expect(readOnlyCommandAllowed('pytest -k foo', ['pytest'])).toBe(true);
    expect(readOnlyCommandAllowed('pytestx', ['pytest'])).toBe(false);
    ok(decide('reviewer', 'edit', 'Bash', { command: 'make check' }, { ...ctx, reviewerBashAllow: ['make check'] }));
  });

  it('reviewer (dry-run fix): the forms Claude Code really sends — cd into the worktree, 2>&1, node --test, git ranges and paths — are accepted; everything else is still rejected', () => {
    // a real worktree layout: <wt>/.git file, the project in a subfolder
    const w = tmpDir('sb-pol-wt-');
    fs.writeFileSync(path.join(w, '.git'), 'gitdir: elsewhere\n');
    fs.mkdirSync(path.join(w, 'app', 'src'), { recursive: true });
    const c: PolicyContext = { ...ctx, cwd: path.join(w, 'app') };
    const fwd = (p: string) => p.replace(/\\/g, '/');
    for (const t of ['Bash', 'PowerShell']) {
      ok(decide('reviewer', 'edit', t, { command: 'npm test 2>&1' }, c));
      ok(decide('reviewer', 'edit', t, { command: 'npm run test -- --run 2>&1' }, c));
      ok(decide('reviewer', 'edit', t, { command: 'node --test' }, c));
      ok(decide('reviewer', 'edit', t, { command: 'node --test test/a.test.js 2>&1' }, c));
      ok(decide('reviewer', 'edit', t, { command: 'git diff main...HEAD' }, c));
      ok(decide('reviewer', 'edit', t, { command: 'git diff origin/main...HEAD -- src/a.ts spec/x.md' }, c));
      ok(decide('reviewer', 'edit', t, { command: 'git diff main..HEAD --stat' }, c));
      ok(decide('reviewer', 'edit', t, { command: 'git log main...HEAD --oneline -- src/' }, c));
      ok(decide('reviewer', 'edit', t, { command: 'git show HEAD~1 -- src/a.ts' }, c));
      ok(decide('reviewer', 'edit', t, { command: 'git diff HEAD^ 2>&1' }, c));
      ok(decide('reviewer', 'edit', t, { command: `cd ${fwd(path.join(w, 'app'))} && npm test` }, c));
      ok(decide('reviewer', 'edit', t, { command: `cd "${fwd(w)}" && npm test 2>&1` }, c));
      ok(decide('reviewer', 'edit', t, { command: `cd ${path.join(w, 'app', 'src')} && git diff main...HEAD` }, c));
      ok(decide('reviewer', 'edit', t, { command: 'cd src && node --test' }, c));
      // still rejected
      no(decide('reviewer', 'edit', t, { command: `cd ${fwd(root)} && npm test` }, c)); // outside the worktree (the user's checkout)
      no(decide('reviewer', 'edit', t, { command: `cd ${fwd(home)} && ls` }, c));
      no(decide('reviewer', 'edit', t, { command: 'cd .. && cd .. && ls' }, c));
      no(decide('reviewer', 'edit', t, { command: 'cd $HOME && ls' }, c));
      no(decide('reviewer', 'edit', t, { command: 'cd src && npm install' }, c));
      no(decide('reviewer', 'edit', t, { command: 'cd src && npm test && curl x' }, c));
      no(decide('reviewer', 'edit', t, { command: 'cd src; npm test' }, c));
      no(decide('reviewer', 'edit', t, { command: 'npm test 2>&1 | tee out.txt' }, c));
      no(decide('reviewer', 'edit', t, { command: 'npm test > out.txt 2>&1' }, c));
      no(decide('reviewer', 'edit', t, { command: 'npm test 2>out.txt' }, c));
      no(decide('reviewer', 'edit', t, { command: 'npm test 2>&1 && rm -rf x' }, c));
      no(decide('reviewer', 'edit', t, { command: 'node --eval "x"' }, c));
      no(decide('reviewer', 'edit', t, { command: 'node script.js' }, c));
      no(decide('reviewer', 'edit', t, { command: 'git diff main...HEAD --output=x' }, c));
      no(decide('reviewer', 'edit', t, { command: 'git diff @{u}' }, c));
      no(decide('reviewer', 'edit', t, { command: 'git checkout main~1' }, c));
      no(decide('reviewer', 'edit', t, { command: 'cat ~/.ssh/id_rsa' }, c));
    }
  });

  it('plan mode: every role uses the read-only allowlist (R4-5)', () => {
    ok(decide('implementer', 'plan', 'Bash', { command: 'git status' }, ctx));
    no(decide('implementer', 'plan', 'Bash', { command: 'npm install' }, ctx));
    no(decide('implementer', 'plan', 'PowerShell', { command: 'Remove-Item x' }, ctx));
  });

  it('implementer: allowed except git write forms (R4-14)', () => {
    for (const t of ['Bash', 'PowerShell']) {
      for (const c of [
        'npm install',
        'npm test',
        'git status',
        'git diff HEAD',
        'git log -3',
        'git checkout -- src/a.ts',
        'git checkout HEAD -- src/a.ts',
        'git branch --show-current',
        'git branch --list',
        'git branch',
        'git stash list',
        'git stash show -p',
        'git config --get user.name',
        'git config --list',
        'git clean -n',
        'git tag',
        'git restore src/a.ts',
        'cat .gitignore',
      ])
        ok(decide('implementer', 'edit', t, { command: c }, ctx));
      for (const c of [
        'git commit -m x',
        'git push',
        'git reset --hard HEAD~1',
        'git checkout main',
        'git checkout -b feature',
        'git switch main',
        'git branch -D x',
        'git branch -m new',
        'git branch newbranch',
        'git update-ref refs/heads/x HEAD',
        'git worktree add ../x',
        'git config user.name evil',
        'git remote add o url',
        'git tag v1',
        'git merge x',
        'git rebase main',
        'git cherry-pick abc',
        'git revert abc',
        'git stash',
        'git stash pop',
        'git clean -fd',
        'git clean -xdf',
        'npm test && git commit -am x',
        'echo hi; git push',
        'GIT_DIR=x git commit -m y',
        'git -C . commit -m x',
        '"git" commit -m x',
        '"C:/Program Files/Git/bin/git.exe" push',
      ])
        no(decide('implementer', 'edit', t, { command: c }, ctx));
    }
  });

  it('commands naming the secret dir, DB, project root or protected paths are denied (both slash styles)', () => {
    const sec = path.join(home, 'secret');
    for (const c of [
      `cat ${sec}/token`,
      `cat ${sec.replace(/\\/g, '/')}/token`,
      `cat ${sec.replace(/\//g, '\\')}\\token`,
      `sqlite3 ${path.join(home, 'specboard.db')}`,
      `ls ${root}`,
      `ls ${root.replace(/\\/g, '/')}`,
      'rm -rf .claude',
      'echo x >> .git/config',
      'Set-Content -Path .git/hooks/pre-commit -Value x',
      'echo x > .mcp.json',
      'cp x .vscode/settings.json',
      'rm .husky/pre-commit',
    ]) {
      no(decide('implementer', 'edit', 'Bash', { command: c }, ctx));
      no(decide('implementer', 'edit', 'PowerShell', { command: c }, ctx));
    }
    if (win) {
      no(decide('implementer', 'edit', 'Bash', { command: `cat ${sec.toUpperCase()}\\token` }, ctx));
      const gitBash = '/' + sec[0]!.toLowerCase() + sec.slice(2).replace(/\\/g, '/');
      no(decide('implementer', 'edit', 'Bash', { command: `cat ${gitBash}/token` }, ctx));
    }
  });

  it('segments and gitWriteForm parse compound commands', () => {
    expect(segments('a b; c "d e" && f | g $(h)')).toEqual([['a', 'b'], ['c', 'd e'], ['f'], ['g'], ['h']]);
    expect(gitWriteForm(['git', 'status'])).toBeNull();
    expect(gitWriteForm(['git', '--no-pager', 'push'])).toBe('git push');
    expect(gitWriteForm(['ls'])).toBeNull();
  });
});

describe('other tools (R4-3, R4-4)', () => {
  it('sub-agents, todos, tool search, skills, monitor and web tools are allowed for all roles', () => {
    for (const r of ROLES) for (const t of ['Agent', 'Task', 'TodoWrite', 'ToolSearch', 'Skill', 'Monitor', 'WebFetch', 'WebSearch']) ok(decide(r, 'edit', t, {}, ctx));
  });

  it('specboard MCP tools are allowed for every role; other MCP / unknown tools are denied for every role, naming the tool (review #3)', () => {
    for (const r of ROLES) ok(decide(r, 'plan', 'mcp__specboard__ask_user', {}, ctx));
    for (const r of ROLES) {
      no(decide(r, 'edit', 'mcp__github__create_issue', {}, ctx));
      const d = decide(r, 'edit', 'SomeNewTool', {}, ctx);
      expect(d).toMatchObject({ allow: false });
      expect((d as { message: string }).message).toMatch(/SomeNewTool/);
    }
  });

  it('AskUserQuestion is disallowed for every role; EnterPlanMode disallowed and ExitPlanMode denied in edit mode', () => {
    for (const r of ROLES) {
      expect(disallowedTools(r, 'edit')).toContain('AskUserQuestion');
      expect(disallowedTools(r, 'plan')).toContain('AskUserQuestion');
      expect(disallowedTools(r, 'edit')).toContain('EnterPlanMode');
      no(decide(r, 'edit', 'AskUserQuestion', {}, ctx));
      no(decide(r, 'edit', 'ExitPlanMode', {}, ctx));
      no(decide(r, 'edit', 'EnterPlanMode', {}, ctx));
    }
  });
});

describe('M4 review regressions (probe cases)', () => {
  // ctx.cwd = <home>/worktrees/p/TASK-001, so ../../../ reaches SPECBOARD_HOME
  it('#2 shell path tokens are canonicalized against cwd: relative, ~ and $HOME forms into secret/ or the DB are denied', () => {
    const h = { ...ctx, homeDir: path.dirname(home) };
    const fakeHome = tmpDir('sb-pol-userhome-');
    fs.mkdirSync(path.join(fakeHome, '.specboard', 'secret'), { recursive: true });
    const u = { ...ctx, homeDir: fakeHome };
    for (const t of ['Bash', 'PowerShell']) {
      no(decide('implementer', 'edit', t, { command: 'cat ../../../secret/token' }, ctx));
      no(decide('implementer', 'edit', t, { command: 'cp ../../../specboard.db /tmp/x.db' }, ctx));
      no(decide('implementer', 'edit', t, { command: 'cp ../../../specboard.db-wal x' }, ctx));
      no(decide('implementer', 'edit', t, { command: 'cat ~/.specboard/secret/token' }, u));
      no(decide('implementer', 'edit', t, { command: 'cat $HOME/.specboard/secret/token' }, u));
      no(decide('implementer', 'edit', t, { command: 'Get-Content $env:USERPROFILE/.specboard/secret/token' }, u));
      no(decide('implementer', 'edit', t, { command: 'type %USERPROFILE%\\.specboard\\specboard.db' }, u));
      no(decide('implementer', 'edit', t, { command: `cat ~/${path.basename(home)}/secret/token` }, h));
      no(decide('implementer', 'edit', t, { command: 'node -e x --input=../../../secret/token' }, ctx));
      no(decide('reviewer', 'edit', t, { command: 'cat ../../../secret/token' }, ctx));
      no(decide('implementer', 'plan', t, { command: 'cat ../../../specboard.db' }, ctx));
      no(decide('implementer', 'edit', t, { command: 'bash -c "cat ../../../secret/token"' }, ctx));
    }
  });

  it('#2 Glob patterns and Grep globs that climb into secret/ are denied', () => {
    no(decide('implementer', 'edit', 'Glob', { pattern: '../../../secret/*' }, ctx));
    no(decide('implementer', 'edit', 'Grep', { pattern: '.', glob: '../../../secret/*' }, ctx));
    ok(decide('implementer', 'edit', 'Glob', { pattern: 'src/**/*.ts' }, ctx));
    ok(decide('implementer', 'edit', 'Grep', { pattern: 'x', glob: '*.ts' }, ctx));
  });

  it('#3 worktree, scheduling, remote and notification tools are denied for every role; Agent isolation is denied', () => {
    for (const r of ROLES) {
      for (const t of ['EnterWorktree', 'ExitWorktree', 'CronCreate', 'CronDelete', 'ScheduleWakeup', 'RemoteTrigger', 'PushNotification', 'Workflow']) {
        no(decide(r, 'edit', t, { path: root }, ctx));
        expect(disallowedTools(r, 'edit')).toContain(t);
      }
      no(decide(r, 'edit', 'Agent', { description: 'x', prompt: 'y', isolation: 'worktree' }, ctx));
      no(decide(r, 'edit', 'Task', { description: 'x', prompt: 'y', isolation: 'remote' }, ctx));
      ok(decide(r, 'edit', 'Agent', { description: 'x', prompt: 'y' }, ctx));
      for (const t of ['SendFeedback', 'Artifact', 'ReadNotifications', 'mcp__other__tool']) {
        const d = decide(r, 'edit', t, {}, ctx);
        expect(d.allow).toBe(false);
        expect((d as { message: string }).message).toContain(t);
      }
    }
  });

  it('#4 the read-only allowlist rejects grouping, @, $, backticks and PowerShell escapes', () => {
    for (const c of [
      'ls (Remove-Item -Recurse -Force src)',
      'cat (Set-Content -Path a.ts -Value x)',
      'cat {x}',
      'cat @(1)',
      'cat $x',
      'cat a`;b',
      'git log --format=%h',
      'cat "a;b"',
      'cat "$(id)"',
      "cat 'a$b'",
      'cat a* ',
      'ls ~',
    ]) {
      no(decide('reviewer', 'edit', 'PowerShell', { command: c }, ctx));
      no(decide('implementer', 'plan', 'Bash', { command: c }, ctx));
    }
    for (const c of ['npm test', 'git diff main...HEAD -- src/a.ts', 'cat "src/a file.ts"', "git log -n 5 --oneline", 'ls -la src', 'pytest tests/test_a.py::test_x -q']) {
      ok(decide('reviewer', 'edit', 'Bash', { command: c }, { ...ctx, reviewerBashAllow: ['npm test', 'pytest'] }));
      ok(decide('implementer', 'plan', 'Bash', { command: c }, { ...ctx, reviewerBashAllow: ['npm test', 'pytest'] }));
    }
  });

  it('#5 git write forms inside bash -c / powershell -c / cmd /c / env / xargs / npx / sudo are denied', () => {
    for (const c of [
      'bash -c "git branch -f main HEAD~3"',
      "sh -c 'git push'",
      'env git push origin HEAD:main',
      'env -u X FOO=1 git commit -m x',
      'powershell -c "git reset --hard HEAD~1"',
      'pwsh -NoProfile -Command git checkout main',
      `powershell -EncodedCommand ${Buffer.from('git push', 'utf16le').toString('base64')}`,
      'cmd /c git commit -m x',
      'cmd.exe /d /s /c "git push"',
      'echo main | xargs git checkout',
      'xargs -n 1 git branch -D < branches.txt',
      'npx git push',
      'sudo git push',
      'iex "git push"',
      'nohup git push &',
    ]) {
      no(decide('implementer', 'edit', 'Bash', { command: c }, ctx));
      no(decide('implementer', 'edit', 'PowerShell', { command: c }, ctx));
    }
  });

  it('#5 reviewer false denials are allowed: .git exclusions, pathspec checkout, index-only reset, reading .git', () => {
    for (const c of [
      "find . -path ./.git -prune -o -name '*.ts' -print",
      'grep -rn foo . --exclude-dir=.git',
      'rg foo --glob !.git',
      'git checkout .',
      'git checkout src/a.ts',
      'git checkout -- .',
      'git reset HEAD src/a.ts',
      'git reset -q HEAD -- src/a.ts',
      'git reset src/a.ts',
      'git reset',
      'git reset HEAD',
      'cat .git/HEAD',
      'ls .claude',
      'bash -c "npm test"',
      'env NODE_ENV=test npm test',
    ]) {
      ok(decide('implementer', 'edit', 'Bash', { command: c }, ctx));
    }
    for (const c of ['git checkout main', 'git checkout v1', 'git reset HEAD~1', 'git reset abc1234', 'git reset --hard', 'git checkout -b x -- .', 'rm -rf .git', 'echo x > .git/HEAD', 'tee .claude/settings.json', "sed -i 's/a/b/' .git/config"]) {
      no(decide('implementer', 'edit', 'Bash', { command: c }, ctx));
    }
  });

  it('probe: plan-dir writes only in plan mode and only into this session\'s plan dir', () => {
    no(decide('implementer', 'edit', 'Write', { file_path: path.join(home, 'plans', 'sess-1', 'p.md'), content: 'x' }, ctx));
    ok(decide('implementer', 'plan', 'Write', { file_path: path.join(home, 'plans', 'sess-1', 'p.md'), content: 'x' }, ctx));
    no(decide('implementer', 'plan', 'Edit', { file_path: path.join(home, 'plans', 's0', 'p.md'), old_string: 'a', new_string: 'b' }, ctx));
    ok(decide('implementer', 'plan', 'Bash', { command: 'npm test' }, ctx));
  });
});
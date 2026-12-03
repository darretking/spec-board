import { describe, it, expect, afterEach } from 'vitest';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { detectGitBranch, initProject } from '../src/init/init.js';
import { initTemplates, SPEC_INDEX_ENTRIES } from '../src/init/templates.js';
import { parseConfig } from '../src/model/config.js';

const EXPECTED = [
  'board/config.yml',
  'board/requests/.gitkeep',
  'board/tasks/.gitkeep',
  'spec/index.md',
  'spec/overview.md',
  'spec/architecture.md',
  'spec/data-model.md',
  'spec/api.md',
  'spec/glossary.md',
  'spec/features/.gitkeep',
  'spec/decisions/ADR-001-use-specboard.md',
  'spec/changelog.md',
  'spec/_proposals/.gitkeep',
  '.specboard/setup.sh.example',
  '.worktreeinclude.example',
];

const dirs: string[] = [];
function tmp(prefix = 'sb-init-'): string {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  dirs.push(d);
  return d;
}
afterEach(() => {
  for (const d of dirs.splice(0)) fs.rmSync(d, { recursive: true, force: true });
});

function gitAvailable(): boolean {
  try {
    execFileSync('git', ['--version'], { stdio: 'ignore' });
    return true;
  } catch {
    return false;
  }
}

const read = (root: string, rel: string) => fs.readFileSync(path.join(root, ...rel.split('/')), 'utf8');
const fixedNow = () => new Date('2026-03-04T10:00:00Z');

describe('initProject', () => {
  it('creates every file in a non-git folder, with forward-slash paths', () => {
    const root = tmp();
    const res = initProject(root, { now: fixedNow });
    expect(res.created.sort()).toEqual([...EXPECTED].sort());
    expect(res.skipped).toEqual([]);
    for (const p of EXPECTED) expect(fs.existsSync(path.join(root, ...p.split('/')))).toBe(true);
    for (const p of res.created) expect(p).not.toContain('\\');
  });

  it('defaults name to the folder name and base_branch to "main" outside git', () => {
    const root = tmp();
    initProject(root);
    const cfg = parseConfig(read(root, 'board/config.yml'));
    expect(cfg.name).toBe(path.basename(root));
    expect(cfg.base_branch).toBe('main');
    expect(cfg.merge_strategy).toBe('squash');
    expect(detectGitBranch(root)).toBeNull();
  });

  it('honours --name and --base-branch', () => {
    const root = tmp();
    initProject(root, { name: 'Dream App', baseBranch: 'develop' });
    expect(read(root, 'board/config.yml')).toBe(
      'name: Dream App\nbase_branch: develop\ndefaults:\n  plan_first: true\n  review_rounds: 0\n  review_at: [changes]\n  auto_pickup: false\nmerge_strategy: squash\nboard_autocommit: true\nconfidence_threshold: 90\nauto_clarify: true\nplan_review:\n  rounds: 2\n  tasks: true\n  min_confidence: 90\nmodels:\n  per_task: true\n  default: null\n  max_tier: opus\nescalation:\n  on_error: true\n  after_changes_requested: 1\nverify:\n  enabled: true\n  commands: []\n  command_timeout_s: 900\nauto:\n  confirm_plans: true\n  confirm_unreviewed_plans: false\nplans:\n  structured: true\n',
    );
    // M12 (§4, R12-9): the init template writes plan review explicitly (on)
    expect(read(root, 'board/config.yml')).toContain('plan_review:\n  rounds: 2\n  tasks: true\n');
  });

  it('is idempotent: a second run creates nothing', () => {
    const root = tmp();
    initProject(root);
    const snapshot = EXPECTED.map((p) => read(root, p));
    const res = initProject(root, { name: 'Other', baseBranch: 'x' });
    expect(res.created).toEqual([]);
    expect(res.skipped.sort()).toEqual([...EXPECTED].sort());
    expect(EXPECTED.map((p) => read(root, p))).toEqual(snapshot);
  });

  it('never overwrites a modified file, and recreates only missing ones', () => {
    const root = tmp();
    initProject(root);
    fs.writeFileSync(path.join(root, 'spec', 'overview.md'), 'my own overview\n');
    fs.writeFileSync(path.join(root, 'board', 'config.yml'), 'name: Mine\n');
    fs.rmSync(path.join(root, 'spec', 'glossary.md'));
    const res = initProject(root);
    expect(res.created).toEqual(['spec/glossary.md']);
    expect(read(root, 'spec/overview.md')).toBe('my own overview\n');
    expect(read(root, 'board/config.yml')).toBe('name: Mine\n');
  });

  it('keeps pre-existing files in a populated folder', () => {
    const root = tmp();
    fs.mkdirSync(path.join(root, 'spec'));
    fs.writeFileSync(path.join(root, 'spec', 'index.md'), '# existing\n');
    const res = initProject(root);
    expect(res.skipped).toEqual(['spec/index.md']);
    expect(read(root, 'spec/index.md')).toBe('# existing\n');
  });

  it.skipIf(!gitAvailable())('picks up the current branch in a git folder', () => {
    const root = tmp();
    execFileSync('git', ['init', '-q'], { cwd: root });
    execFileSync('git', ['checkout', '-q', '-b', 'trunk-xyz'], { cwd: root });
    expect(detectGitBranch(root)).toBe('trunk-xyz');
    initProject(root);
    expect(parseConfig(read(root, 'board/config.yml')).base_branch).toBe('trunk-xyz');
  });

  it('writes LF only, no BOM', () => {
    const root = tmp();
    initProject(root);
    for (const p of EXPECTED) {
      const buf = fs.readFileSync(path.join(root, ...p.split('/')));
      expect(buf.includes(Buffer.from('\r'))).toBe(false);
      expect(buf.subarray(0, 3).equals(Buffer.from([0xef, 0xbb, 0xbf]))).toBe(false);
    }
  });
});

describe('templates', () => {
  const files = initTemplates({ name: 'Demo', baseBranch: 'main', date: '2026-03-04' });

  it('spec/index.md lists every generated spec markdown file except itself', () => {
    const index = files.find((f) => f.path === 'spec/index.md')!.content;
    const specMd = files
      .map((f) => f.path)
      .filter((p) => p.startsWith('spec/') && p.endsWith('.md') && p !== 'spec/index.md' && !p.startsWith('spec/_proposals/'))
      .map((p) => p.slice('spec/'.length));
    expect(specMd.sort()).toEqual(SPEC_INDEX_ENTRIES.map((e) => e.path).sort());
    for (const p of specMd) expect(index).toContain(`](${p})`);
  });

  it('setup example mentions setup.ps1 for Windows', () => {
    expect(files.find((f) => f.path === '.specboard/setup.sh.example')!.content).toContain('setup.ps1');
  });

  it('stamps the ADR and changelog with the given date', () => {
    expect(files.find((f) => f.path === 'spec/decisions/ADR-001-use-specboard.md')!.content).toContain('2026-03-04');
    expect(files.find((f) => f.path === 'spec/changelog.md')!.content).toContain('2026-03-04');
  });
});

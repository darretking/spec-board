import { describe, it, expect, afterEach } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { CommanderError } from 'commander';
import { buildProgram, runCli } from '../src/cli/index.js';

const dirs: string[] = [];
function tmp(): string {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), 'sb-cli-'));
  dirs.push(d);
  return d;
}
afterEach(() => {
  for (const d of dirs.splice(0)) fs.rmSync(d, { recursive: true, force: true });
});

async function run(args: string[], cwd = tmp()) {
  let out = '';
  let err = '';
  const code = await runCli(args, { out: (t) => (out += t), err: (t) => (err += t), cwd });
  return { code, out, err, cwd };
}

describe('buildProgram', () => {
  it('defines every brief §10 command', () => {
    const names = buildProgram({ out: () => {}, err: () => {} }).commands.map((c) => c.name());
    expect(names).toEqual(['init', 'validate', 'start', 'request', 'list', 'doctor', 'demo', 'demo-seed']);
  });

  it('uses exitOverride (throws instead of exiting)', async () => {
    let err = '';
    const p = buildProgram({ out: () => {}, err: (t) => (err += t) });
    await expect(p.parseAsync(['nope'], { from: 'user' })).rejects.toBeInstanceOf(CommanderError);
    expect(err).toMatch(/unknown command/i);
  });
});

describe('specboard init', () => {
  it('prints created files, then skipped files on a second run', async () => {
    const dir = tmp();
    const first = await run(['init', dir, '--name', 'Dream App', '--base-branch', 'develop']);
    expect(first.code).toBe(0);
    expect(first.out).toContain('created  board/config.yml');
    expect(first.out).toContain('created  spec/index.md');
    expect(fs.readFileSync(path.join(dir, 'board', 'config.yml'), 'utf8')).toMatch(/^name: Dream App\nbase_branch: develop\n/);

    const second = await run(['init', dir]);
    expect(second.code).toBe(0);
    expect(second.out).not.toContain('created ');
    expect(second.out).toContain('skipped  board/config.yml (already exists)');
    expect(second.out).toMatch(/0 created, 15 skipped/);
  });

  it('defaults to the cwd when no dir is given', async () => {
    const cwd = tmp();
    const r = await run(['init'], cwd);
    expect(r.code).toBe(0);
    expect(fs.existsSync(path.join(cwd, 'board', 'config.yml'))).toBe(true);
  });
});

describe('specboard validate', () => {
  it('prints OK after a fresh init', async () => {
    const dir = tmp();
    await run(['init', dir]);
    const r = await run(['validate', dir]);
    expect(r.out).toContain('OK — no problems found');
    expect(r.code).toBe(0);
  });

  it('prints "path: severity: message" and exits 1 on errors', async () => {
    const dir = tmp();
    await run(['init', dir]);
    fs.writeFileSync(path.join(dir, 'board', 'config.yml'), 'name: X\nmerge_strategy: yolo\n');
    const r = await run(['validate', dir]);
    expect(r.code).toBe(1);
    expect(r.out).toMatch(/^board\/config\.yml: error: .+$/m);
    expect(r.out).not.toContain('OK');
  });

  it('exits 0 when there are only warnings', async () => {
    const dir = tmp();
    await run(['init', dir]);
    fs.writeFileSync(path.join(dir, 'spec', 'foo.md'), '# Foo\n');
    const r = await run(['validate', dir]);
    expect(r.code).toBe(0);
    expect(r.out).toMatch(/^spec\/index\.md: warning: spec\/foo\.md is not listed in the index$/m);
    expect(r.out).toContain('OK — no errors, 1 warning(s)');
  });
});

describe('request and list (no server running)', () => {
  it('files a request in-process and lists it as JSON', async () => {
    const home = tmp();
    const prev = process.env.SPECBOARD_HOME;
    process.env.SPECBOARD_HOME = home;
    try {
      const proj = tmp();
      expect((await run(['init'], proj)).code).toBe(0);
      const r = await run(['request', 'add user login'], proj);
      expect(r.code).toBe(0);
      expect(r.out).toMatch(/^REQ-001 add user login/);
      expect(fs.existsSync(path.join(home, 'server.json'))).toBe(false); // lock released
      const l = await run(['list', '--json'], proj);
      expect(l.code).toBe(0);
      const data = JSON.parse(l.out) as { requests: { id: string; status: string }[]; tasks: unknown[] };
      expect(data.requests.map((x) => [x.id, x.status])).toEqual([['REQ-001', 'intake']]);
      expect(data.tasks).toEqual([]);
    } finally {
      if (prev === undefined) delete process.env.SPECBOARD_HOME;
      else process.env.SPECBOARD_HOME = prev;
    }
  });

  it('request refuses a folder that is not a Specboard repo', async () => {
    const home = tmp();
    const prev = process.env.SPECBOARD_HOME;
    process.env.SPECBOARD_HOME = home;
    try {
      const r = await run(['request', 'x']);
      expect(r.code).toBe(1);
      expect(r.err).toMatch(/not a Specboard repo/);
    } finally {
      if (prev === undefined) delete process.env.SPECBOARD_HOME;
      else process.env.SPECBOARD_HOME = prev;
    }
  });
});

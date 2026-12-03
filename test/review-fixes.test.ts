// Regression tests for M2 review findings that live outside the server/orchestrator suites.
import { describe, it, expect, afterEach } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { quoteCmdArg, which } from '../src/util/spawn.js';
import { isSafeHref } from '../web/src/links.js';
import { runCli } from '../src/cli/index.js';
import { serverJsonPath } from '../src/config/paths.js';
import { cleanupDirs, makeGitRepo, tmpDir, tmpHome } from './helpers.js';

afterEach(() => cleanupDirs());

describe('#5 which()', () => {
  it('prefers PATHEXT extensions over an extensionless file on Windows', () => {
    const dir = tmpDir('sb-which-');
    fs.writeFileSync(path.join(dir, 'foo'), '#!/bin/sh\n');
    fs.writeFileSync(path.join(dir, 'foo.cmd'), '@echo off\n');
    const env = { PATH: dir, PATHEXT: '.COM;.EXE;.BAT;.CMD' };
    const found = which('foo', env)!;
    if (process.platform === 'win32') {
      expect(path.basename(found).toLowerCase()).toBe('foo.cmd');
      expect(path.basename(which('foo.cmd', env)!).toLowerCase()).toBe('foo.cmd');
      fs.rmSync(path.join(dir, 'foo.cmd'));
      expect(which('foo', env)).toBeNull(); // a bare extensionless file is not runnable on Windows
    } else {
      expect(path.basename(found)).toBe('foo');
    }
    expect(which('nope-not-here', env)).toBeNull();
  });
});

describe('#18 quoteCmdArg (BatBadBut-safe)', () => {
  it('passes plain arguments and quotes everything else', () => {
    expect(quoteCmdArg('C:\\work\\repo')).toBe('C:\\work\\repo');
    expect(quoteCmdArg('--goto')).toBe('--goto');
    expect(quoteCmdArg('')).toBe('""');
    expect(quoteCmdArg('a b')).toBe('"a b"');
    expect(quoteCmdArg('a&calc')).toBe('"a&calc"');
  });

  it('doubles quotes, neutralises % and protects trailing backslashes', () => {
    expect(quoteCmdArg('say "hi" & calc')).toBe('"say ""hi"" & calc"');
    expect(quoteCmdArg('%PATH%')).toBe('"%%cd:~,%PATH%%cd:~,%"');
    expect(quoteCmdArg('C:\\dir with space\\')).toBe('"C:\\dir with space\\\\"');
  });

  it('refuses line breaks and NUL', () => {
    expect(() => quoteCmdArg('a\nb')).toThrow();
    expect(() => quoteCmdArg('a\r\nb')).toThrow();
    expect(() => quoteCmdArg('a\0b')).toThrow();
  });

  it.runIf(process.platform === 'win32')('round-trips hostile arguments through a real .cmd shim', () => {
    const dir = tmpDir('sb-bat-');
    const shim = path.join(dir, 'echoargs.cmd');
    fs.writeFileSync(shim, `@"${process.execPath}" -e "console.log(JSON.stringify(process.argv.slice(1)))" -- %*\r\n`);
    const args = ['plain', 'with space', 'q"uote', '%PATH%', 'a&b|c<d>e^f', 'trail\\'];
    const line = [quoteCmdArg(shim), ...args.map(quoteCmdArg)].join(' ');
    const r = spawnSync(process.env.ComSpec ?? 'cmd.exe', ['/d', '/s', '/c', `"${line}"`], { windowsVerbatimArguments: true, encoding: 'utf8' });
    const out = JSON.parse(r.stdout.trim()) as string[];
    expect(out).toEqual(args);
  });
});

describe('#19 markdown link filter', () => {
  it('rejects protocol-relative and backslash hrefs', () => {
    for (const bad of ['//evil.example/x', '\\\\evil\\share', '/\\evil.example', ' //evil', 'javascript:alert(1)', 'data:text/html,x', 'file:///c:/x'])
      expect(isSafeHref(bad), bad).toBe(false);
    for (const ok of ['https://example.com', 'http://x', '#top', '/spec/api.md', './a.md', '../b.md', 'features/auth.md'])
      expect(isSafeHref(ok), ok).toBe(true);
  });
});

describe('#3 CLI lock handling', () => {
  async function run(args: string[], cwd: string) {
    let out = '';
    let err = '';
    const code = await runCli(args, { out: (t) => (out += t), err: (t) => (err += t), cwd });
    return { code, out, err };
  }

  it('replaces a stale server.json left by a dead process', async () => {
    const home = tmpHome();
    const root = makeGitRepo({ init: true });
    const dead = spawnSync(process.execPath, ['-e', '']).pid!;
    fs.writeFileSync(serverJsonPath(home), JSON.stringify({ pid: dead, port: 1, instanceId: 'x', startedAt: '' }));
    const r = await run(['request', 'From the CLI'], root);
    expect(r.err).toBe('');
    expect(r.code).toBe(0);
    expect(r.out).toMatch(/REQ-001 From the CLI/);
    expect(fs.existsSync(serverJsonPath(home))).toBe(false);
  });

  it('refuses with a clear error when the lock owner is alive but not answering', async () => {
    const home = tmpHome();
    const root = makeGitRepo({ init: true });
    fs.writeFileSync(serverJsonPath(home), JSON.stringify({ pid: process.pid, port: 1, instanceId: 'x', startedAt: '' }));
    const r = await run(['request', 'blocked'], root);
    expect(r.code).toBe(1);
    expect(r.err).toMatch(/does not answer/);
    expect(fs.existsSync(serverJsonPath(home))).toBe(true);
  });
});

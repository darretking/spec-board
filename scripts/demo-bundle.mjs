#!/usr/bin/env node
// Maintainer script (M13, R13-1): rebuild the bundled demo project from the public repo.
//
//   npm run demo:bundle -- <commit>
//
// Clones https://github.com/darretking/spec-board-demoproject into a temp dir, checks out and
// verifies <commit> (it must be the tip of main), writes assets/demo/spec-board-demoproject.bundle
// (`git bundle create --all`) and updates assets/demo/demo.json {repo, commit, bytes, sha256}.
// Specboard itself never makes this network call: installs clone from the bundled file.
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const REPO = process.env.SPECBOARD_DEMO_REPO || 'https://github.com/darretking/spec-board-demoproject.git';
const here = path.dirname(fileURLToPath(import.meta.url));
const outDir = path.resolve(here, '..', 'assets', 'demo');
const bundle = path.join(outDir, 'spec-board-demoproject.bundle');
const meta = path.join(outDir, 'demo.json');

const commit = (process.argv[2] || '').trim().toLowerCase();
if (!/^[0-9a-f]{40}$/.test(commit)) {
  process.stderr.write('usage: npm run demo:bundle -- <full 40-character commit sha>\n');
  process.exit(2);
}

const git = (cwd, ...args) =>
  String(execFileSync('git', args, { cwd, stdio: ['ignore', 'pipe', 'inherit'], windowsHide: true, env: { ...process.env, GIT_TERMINAL_PROMPT: '0' } })).trim();

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'sb-demo-bundle-'));
const clone = path.join(tmp, 'repo');
try {
  process.stdout.write(`Cloning ${REPO} …\n`);
  git(tmp, '-c', 'core.autocrlf=false', 'clone', '--quiet', '--no-recurse-submodules', REPO, clone);
  git(clone, 'checkout', '--quiet', commit);
  const head = git(clone, 'rev-parse', 'HEAD');
  if (head !== commit) throw new Error(`checked out ${head}, expected ${commit}`);
  const main = git(clone, 'rev-parse', 'refs/remotes/origin/main');
  if (main !== commit) throw new Error(`origin/main is ${main}, not ${commit}: bundle the tip of main (push first, or pass the tip's sha)`);
  // the bundle's HEAD and main must both be the pinned commit
  git(clone, 'checkout', '--quiet', '-B', 'main', commit);
  fs.mkdirSync(outDir, { recursive: true });
  const tmpBundle = path.join(tmp, 'demo.bundle');
  git(clone, 'bundle', 'create', tmpBundle, '--all');
  git(clone, 'bundle', 'verify', tmpBundle);
  const heads = git(clone, 'bundle', 'list-heads', tmpBundle);
  if (!heads.split(/\r?\n/).some((l) => l === `${commit} refs/heads/main`)) throw new Error(`bundle main is not ${commit}:\n${heads}`);
  fs.copyFileSync(tmpBundle, bundle);
  const buf = fs.readFileSync(bundle);
  const info = { repo: REPO, commit, bytes: buf.length, sha256: createHash('sha256').update(buf).digest('hex') };
  fs.writeFileSync(meta, JSON.stringify(info, null, 2) + '\n');
  process.stdout.write(`Wrote ${path.relative(process.cwd(), bundle)} (${info.bytes} bytes) and demo.json\n${JSON.stringify(info, null, 2)}\n`);
} catch (e) {
  process.stderr.write(`demo:bundle failed: ${e instanceof Error ? e.message : String(e)}\n`);
  process.exitCode = 1;
} finally {
  fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
}

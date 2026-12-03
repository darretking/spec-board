// Regression: worktree paths given in Windows 8.3 short form must match git's long-form output,
// or an existing worktree is mistaken for a stray folder and renamed (EBUSY while in use).
import { describe, it, expect } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { norm } from '../src/git/worktree.js';


describe('worktree path normalisation', () => {
  it('treats a short (8.3) path and its long form as the same, also for paths that do not exist yet', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sb-long-directory-name-'));
    try {
      const long = fs.realpathSync.native(dir);
      const short = dir; // os.tmpdir() is the 8.3 form on machines like this one (C:\Users\NAME~1\…)
      if (!/~d/.test(short) || short.toLowerCase() === long.toLowerCase()) return; // no short form here
      expect(norm(short)).toBe(norm(long));
      expect(norm(path.join(short, 'worktrees', 'REQ-001'))).toBe(norm(path.join(long, 'worktrees', 'REQ-001')));
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('is stable for plain paths', () => {
    const p = path.join(os.tmpdir(), 'does-not-exist-xyz', 'a');
    expect(norm(p)).toBe(norm(p + path.sep));
  });
});

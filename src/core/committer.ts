// BoardCommitter (architecture.md "Checkout guard and board commits", D-27).
// Batches board writes into `board: …` commits on the base branch that touch only managed paths.
import { git, bookkeepingArgs, type GitResult } from '../git/git.js';

export const MANAGED_PATHS = ['board/', 'spec/_proposals/'] as const;

export interface CommitterOptions {
  root: string;
  /** cached git dir of the checkout (see ProjectService.gitDir) */
  gitDir?: string | null;
  baseBranch: () => string;
  enabled: () => boolean;
  delayMs?: number;
  onError?: (e: unknown) => void;
}

export class BoardCommitter {
  private pending: string[] = [];
  private timer: NodeJS.Timeout | null = null;
  private inflight: Promise<void> = Promise.resolve();

  constructor(private readonly opts: CommitterOptions) {}

  private disposed = false;

  /**
   * R13-7: the project is being removed — drop pending batches, accept no new ones, and resolve
   * when the in-flight commit (if any) has finished.
   */
  async dispose(): Promise<void> {
    this.disposed = true;
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
    this.pending = [];
    await this.inflight.catch(() => undefined);
  }

  /** Record that managed files changed; a commit follows after the debounce. */
  touch(summary: string): void {
    if (this.disposed || !this.opts.enabled()) return;
    this.pending.push(summary);
    const delay = this.opts.delayMs ?? 2000;
    if (this.timer) clearTimeout(this.timer);
    this.timer = setTimeout(() => void this.flush(), delay);
  }

  /** Commit pending changes now. Safe to call repeatedly. */
  flush(): Promise<void> {
    if (this.disposed) return this.inflight;
    if (this.timer) {
      clearTimeout(this.timer);
      this.timer = null;
    }
    const summaries = this.pending.splice(0);
    this.inflight = this.inflight
      .then(() => this.commit(summaries))
      .catch((e) => {
        // Keep the summaries so the next flush retries the commit with the right message.
        this.pending.unshift(...summaries);
        this.opts.onError?.(e);
      });
    return this.inflight;
  }

  private async commit(summaries: string[]): Promise<void> {
    const { root } = this.opts;
    if (!this.opts.enabled() || (this.opts.gitDir === undefined ? !git.isRepoSync(root) : !this.opts.gitDir)) return;
    const st = git.repoStateSync(root, this.opts.baseBranch(), this.opts.gitDir);
    if (st.state !== 'ok') {
      // Keep the summaries so a later flush (back on base) still describes them.
      this.pending.unshift(...summaries);
      return;
    }
    // R13-10: same identity fallback as merges — looked up before the unit, so the add → commit
    // window (where another git process could take index.lock) stays as short as before
    // M15: bookkeeping commits run without the repo's hooks (a post-commit deploy hook must not fire)
    const ident = await bookkeepingArgs(root);
    await git.serial(root, async () => {
      const status = await git.read(root, ['status', '--porcelain', '--', ...MANAGED_PATHS]);
      if (!status.stdout.trim()) return;
      // Re-check right before writing: HEAD may have moved while we waited in the queue.
      if (git.repoStateSync(root, this.opts.baseBranch(), this.opts.gitDir).state !== 'ok') {
        this.pending.unshift(...summaries);
        return;
      }
      const add = await withLockRetry(() => git.read(root, ['add', '-A', '--', ...MANAGED_PATHS]));
      if (add.code !== 0) throw new Error(add.stderr);
      const msg = summarize(summaries);
      const c = await withLockRetry(() => git.read(root, [...ident, '-c', 'commit.gpgsign=false', 'commit', '--no-verify', '-q', '-m', msg, '--', ...MANAGED_PATHS]));
      if (c.code !== 0 && !/nothing to commit|no changes added/i.test(c.stdout + c.stderr)) throw new Error(c.stderr || c.stdout);
    });
  }
}

/**
 * Another git process (the user's editor, a git GUI, a concurrent read in another program) may
 * briefly hold .git/index.lock: retry a few times before reporting the commit as failed.
 */
async function withLockRetry(run: () => Promise<GitResult>): Promise<GitResult> {
  let r = await run();
  for (let i = 0, delay = 100; i < 5 && r.code !== 0 && /index\.lock/.test(r.stderr); i++, delay *= 2) {
    await new Promise((res) => setTimeout(res, delay));
    r = await run();
  }
  return r;
}

function summarize(summaries: string[]): string {
  const uniq = [...new Set(summaries.filter(Boolean))];
  if (uniq.length === 0) return 'board: update';
  if (uniq.length === 1) return `board: ${uniq[0]}`;
  return `board: ${uniq[0]} (+${uniq.length - 1} more)\n\n${uniq.map((s) => `- ${s}`).join('\n')}`;
}

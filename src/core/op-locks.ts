// R9-3: a per-task operation lock. Git-backed user actions (start, reply, undo, revert, PR,
// merge, cleanup) on one task never overlap; a second one gets 409 `busy`.
import { ServiceError } from './project-service.js';

export class OpLocks {
  private held = new Map<string, string>();

  /** review #3: called after a lock is released (the orchestrator re-pumps queue entries it held back) */
  constructor(private readonly onRelease: () => void = () => undefined) {}

  private key(projectId: string, entityId: string): string {
    return `${projectId}\u0000${entityId}`;
  }

  /** The operation holding the lock, or null. */
  holder(projectId: string, entityId: string): string | null {
    return this.held.get(this.key(projectId, entityId)) ?? null;
  }

  /** Throw 409 busy when an operation holds the task. */
  assertFree(projectId: string, entityId: string): void {
    const h = this.holder(projectId, entityId);
    if (h) throw new ServiceError(`${entityId} is busy (${h} in progress); try again when it finishes.`, 'busy', 409, { op: h });
  }

  /** Run `fn` holding the lock of the task. */
  async run<T>(projectId: string, entityId: string, what: string, fn: () => Promise<T>): Promise<T> {
    this.assertFree(projectId, entityId);
    const k = this.key(projectId, entityId);
    this.held.set(k, what);
    try {
      return await fn();
    } finally {
      this.held.delete(k);
      try {
        this.onRelease();
      } catch {
        /* ignore */
      }
    }
  }
}

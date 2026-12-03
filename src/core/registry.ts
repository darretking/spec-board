// ProjectRegistry: registered projects (DB) ↔ ProjectService instances.
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { canonicalRoot } from '../config/paths.js';
import type { Store, ProjectRow } from '../db/store.js';
import { initProject } from '../init/init.js';
import { commitInitScaffold } from '../init/scaffold.js';
import { slugify } from '../model/ids.js';
import type { EventBus } from './bus.js';
import { ProjectService, ServiceError, type RuntimeHooks } from './project-service.js';

export function isSpecboardRepo(root: string): boolean {
  return fs.existsSync(path.join(root, 'board', 'config.yml'));
}

/**
 * Git refuses to work in a repo owned by another OS user ("dubious ownership") unless the folder
 * is listed in safe.directory. Every merge, worktree and board commit would fail later with a
 * confusing error, so say so up front, with the exact command. Specboard never changes the
 * user's git config itself.
 */
export function assertGitTrusted(root: string): void {
  if (!fs.existsSync(path.join(root, '.git'))) return;
  const r = spawnSync('git', ['rev-parse', '--git-dir'], { cwd: root, encoding: 'utf8', windowsHide: true, timeout: 10_000 });
  if (r.status !== 0 && /dubious ownership/i.test(r.stderr ?? '')) {
    const p = root.replace(/\\/g, '/');
    throw new ServiceError(
      `Git won't work in ${root} because the folder belongs to another user account. If this is your repo, run: git config --global --add safe.directory ${p} — then add the project again.`,
      'git_untrusted',
      400,
    );
  }
}

export class ProjectRegistry {
  private services = new Map<string, ProjectService>();
  private hooks: RuntimeHooks | null = null;

  constructor(
    private readonly store: Store,
    private readonly bus: EventBus,
    private readonly opts: { commitDelayMs?: number; watch?: boolean } = {},
  ) {}

  setHooks(h: RuntimeHooks): void {
    this.hooks = h;
    for (const s of this.services.values()) s.hooks = h;
  }

  list(): ProjectRow[] {
    return this.store.listProjects();
  }

  get(id: string): ProjectService {
    let s = this.services.get(id);
    if (s) return s;
    const row = this.store.getProject(id);
    if (!row) throw new ServiceError(`Project ${id} is not registered.`, 'not_found', 404);
    s = new ProjectService(row.id, row.rootPath, this.store, this.bus, this.opts);
    if (this.hooks) s.hooks = this.hooks;
    this.services.set(id, s);
    if (this.opts.watch !== false) s.watch();
    return s;
  }

  all(): ProjectService[] {
    return this.list().map((p) => this.get(p.id));
  }

  /** Register a repo (optionally initialising it). Idempotent for the same canonical path. */
  add(rootInput: string, opts: { init?: boolean } = {}): ProjectRow {
    const { path: root, key } = canonicalRoot(rootInput);
    if (!fs.existsSync(root) || !fs.statSync(root).isDirectory()) {
      throw new ServiceError(`Folder not found: ${root}`, 'not_found', 404);
    }
    const existing = this.store.getProjectByKey(key);
    if (existing) return existing;
    assertGitTrusted(root);
    if (!isSpecboardRepo(root)) {
      if (!opts.init) throw new ServiceError(`${root} is not a Specboard repo (no board/config.yml). Initialise it first.`, 'not_initialised');
      const res = initProject(root);
      // the scaffold is committed once (board/ and spec/; the committer manages only board/)
      commitInitScaffold(root, res.created, new ProjectService('tmp', root, this.store, this.bus).config().base_branch);
    }
    const svc = new ProjectService('tmp', root, this.store, this.bus);
    const name = svc.config().name || path.basename(root);
    // M8: the Auto toggle starts from board/config.yml defaults.auto_pickup
    const row = this.store.insertProject(slugify(name, 40), name, root, key, svc.config().defaults.auto_pickup === true);
    this.bus.emit({ type: 'projects_changed' });
    return row;
  }

  /**
   * M13 (R13-3, R13-4): register the freshly cloned demo — is_demo, auto pickup forced off, the
   * install record, all in one transaction. Never auto-starts anything.
   */
  addDemo(rootInput: string, install: { installId: string; commit: string }): ProjectRow {
    const { path: root, key } = canonicalRoot(rootInput);
    if (this.store.getProjectByKey(key)) throw new ServiceError(`${root} is already registered.`, 'exists', 409);
    if (!isSpecboardRepo(root)) throw new ServiceError(`${root} is not a Specboard repo (no board/config.yml).`, 'not_initialised');
    const svc = new ProjectService('tmp', root, this.store, this.bus);
    const name = svc.config().name || path.basename(root);
    const row = this.store.insertDemoProject(slugify(name, 40), name, root, key, { installId: install.installId, pathCreated: root, commit: install.commit });
    this.bus.emit({ type: 'projects_changed' });
    return row;
  }

  /**
   * R13-7: stop everything of a project before it is removed — sessions stopped (interrupt, close,
   * commit-after-stop awaited), the board committer's in-flight commit awaited and pending batches
   * dropped, the file watcher stopped.
   */
  async quiesce(id: string): Promise<void> {
    await this.hooks?.stopProject?.(id);
    const s = this.services.get(id);
    if (s) {
      s.unwatch();
      await s.committer.dispose();
    }
  }

  /** Stop all watchers (server shutdown). */
  close(): void {
    for (const s of this.services.values()) s.unwatch();
  }

  /**
   * Unregister a project: quiesce it (R13-7), then delete the project row and every
   * project-scoped runtime row (R13-8). Files on disk are not touched here (see ProjectRemover).
   */
  async remove(id: string): Promise<void> {
    try {
      await this.quiesce(id);
      this.unregister(id);
    } finally {
      this.hooks?.releaseProject?.(id);
    }
  }

  /** The last step of a removal (after quiesce): forget the service and delete the rows. */
  unregister(id: string): void {
    this.services.get(id)?.unwatch();
    this.services.delete(id);
    this.store.deleteProject(id);
    this.bus.emit({ type: 'projects_changed' });
  }

  /**
   * A removal failed after quiesce: drop the quiesced service (disposed committer, no watcher) so
   * the next `get()` builds a working one — board commits must not be dropped silently.
   */
  forget(id: string): void {
    this.services.get(id)?.unwatch();
    this.services.delete(id);
  }

  /** R13-7: the removal is over (done or failed): the id may launch again. */
  release(id: string): void {
    this.hooks?.releaseProject?.(id);
  }
}

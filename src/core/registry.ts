// ProjectRegistry: registered projects (DB) ↔ ProjectService instances.
import fs from 'node:fs';
import path from 'node:path';
import { canonicalRoot } from '../config/paths.js';
import type { Store, ProjectRow } from '../db/store.js';
import { initProject } from '../init/init.js';
import { slugify } from '../model/ids.js';
import type { EventBus } from './bus.js';
import { ProjectService, ServiceError, type RuntimeHooks } from './project-service.js';

export function isSpecboardRepo(root: string): boolean {
  return fs.existsSync(path.join(root, 'board', 'config.yml'));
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
    if (!isSpecboardRepo(root)) {
      if (!opts.init) throw new ServiceError(`${root} is not a Specboard repo (no board/config.yml). Initialise it first.`, 'not_initialised');
      initProject(root);
    }
    const svc = new ProjectService('tmp', root, this.store, this.bus);
    const name = svc.config().name || path.basename(root);
    // M8: the Auto toggle starts from board/config.yml defaults.auto_pickup
    const row = this.store.insertProject(slugify(name, 40), name, root, key, svc.config().defaults.auto_pickup === true);
    this.bus.emit({ type: 'projects_changed' });
    return row;
  }

  /** Stop all watchers (server shutdown). */
  close(): void {
    for (const s of this.services.values()) s.unwatch();
  }

  remove(id: string): void {
    // Stop live/starting/queued sessions first so nothing runs against an unregistered project.
    this.hooks?.stopProject?.(id);
    this.services.get(id)?.unwatch();
    this.services.delete(id);
    this.store.deleteProject(id);
    this.bus.emit({ type: 'projects_changed' });
  }
}

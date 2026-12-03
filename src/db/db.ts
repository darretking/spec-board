// SQLite runtime state (m2-contracts §2). node:sqlite DatabaseSync; no ORM.
import { DatabaseSync } from 'node:sqlite';

export const MIGRATIONS: string[] = [
  // 1: initial schema
  `
  CREATE TABLE projects (
    id TEXT PRIMARY KEY,
    name TEXT NOT NULL,
    root_path TEXT NOT NULL,
    root_key TEXT NOT NULL UNIQUE,
    auto_pickup INTEGER NOT NULL DEFAULT 0,
    created_at TEXT NOT NULL
  );
  CREATE TABLE settings (
    scope TEXT NOT NULL,
    key TEXT NOT NULL,
    value TEXT NOT NULL,
    PRIMARY KEY (scope, key)
  );
  CREATE TABLE sessions (
    id TEXT PRIMARY KEY,
    project_id TEXT NOT NULL,
    entity_id TEXT,
    request_id TEXT,
    origin TEXT NOT NULL DEFAULT 'board',
    role TEXT NOT NULL,
    claude_session_id TEXT,
    status TEXT NOT NULL,
    cwd TEXT NOT NULL,
    mode TEXT NOT NULL,
    mcp_token TEXT,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
  );
  CREATE INDEX sessions_entity ON sessions(project_id, entity_id);
  CREATE TABLE turns (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    session_id TEXT NOT NULL,
    claude_session_id TEXT,
    idx INTEGER NOT NULL,
    status TEXT NOT NULL,
    started_at TEXT NOT NULL,
    ended_at TEXT,
    summary TEXT,
    commit_before TEXT,
    commit_after TEXT,
    last_message_id TEXT,
    input_tokens INTEGER NOT NULL DEFAULT 0,
    output_tokens INTEGER NOT NULL DEFAULT 0,
    cache_read_tokens INTEGER NOT NULL DEFAULT 0,
    cache_write_tokens INTEGER NOT NULL DEFAULT 0,
    cost_usd REAL
  );
  CREATE INDEX turns_session ON turns(session_id);
  CREATE INDEX turns_ended ON turns(ended_at);
  CREATE TABLE messages (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    project_id TEXT NOT NULL,
    entity_id TEXT NOT NULL,
    session_id TEXT,
    turn_id INTEGER,
    role TEXT NOT NULL,
    kind TEXT NOT NULL,
    content TEXT NOT NULL,
    delivery TEXT,
    created_at TEXT NOT NULL
  );
  CREATE INDEX messages_entity ON messages(project_id, entity_id, id);
  CREATE TABLE queue (
    project_id TEXT NOT NULL,
    entity_id TEXT NOT NULL,
    role TEXT NOT NULL,
    kind TEXT NOT NULL DEFAULT 'start',
    enqueued_at TEXT NOT NULL,
    recovery INTEGER NOT NULL DEFAULT 0,
    PRIMARY KEY (project_id, entity_id)
  );
  CREATE TABLE needs_you (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    project_id TEXT NOT NULL,
    entity_id TEXT NOT NULL,
    reason TEXT NOT NULL,
    detail TEXT NOT NULL DEFAULT '',
    raised_at TEXT NOT NULL,
    cleared_at TEXT
  );
  CREATE INDEX needs_you_open ON needs_you(project_id, cleared_at);
  CREATE TABLE questions (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    project_id TEXT NOT NULL,
    entity_id TEXT NOT NULL,
    session_id TEXT,
    turn_id INTEGER,
    question TEXT NOT NULL,
    options TEXT,
    status TEXT NOT NULL DEFAULT 'open',
    answer TEXT,
    created_at TEXT NOT NULL,
    answered_at TEXT
  );
  CREATE TABLE status_lines (
    project_id TEXT NOT NULL,
    entity_id TEXT NOT NULL,
    text TEXT NOT NULL,
    updated_at TEXT NOT NULL,
    PRIMARY KEY (project_id, entity_id)
  );
  CREATE TABLE schedules (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    project_id TEXT NOT NULL,
    template TEXT NOT NULL,
    rule TEXT NOT NULL,
    next_run_at TEXT NOT NULL,
    last_run_at TEXT,
    enabled INTEGER NOT NULL DEFAULT 1
  );
  `,
  // 2: in-flight proposal accepts (R3-2): the pre-write snapshot, for startup recovery
  `
  CREATE TABLE pending_ops (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    project_id TEXT NOT NULL,
    kind TEXT NOT NULL,
    proposal TEXT NOT NULL,
    snapshot TEXT NOT NULL,
    created_at TEXT NOT NULL
  );
  `,
  // 3: M4 worktrees (R4-10), prep copies (D-35), undo rewind (R4-8), rate limits (R4-15)
  `
  CREATE TABLE worktrees (
    project_id TEXT NOT NULL,
    entity_id TEXT NOT NULL,
    path TEXT NOT NULL,
    branch TEXT,
    prepared_at TEXT,
    setup_status TEXT NOT NULL DEFAULT 'pending',
    PRIMARY KEY (project_id, entity_id)
  );
  CREATE TABLE worktree_copies (
    project_id TEXT NOT NULL,
    task_id TEXT NOT NULL,
    path TEXT NOT NULL,
    PRIMARY KEY (project_id, task_id, path)
  );
  ALTER TABLE sessions ADD COLUMN resume_at TEXT;
  ALTER TABLE sessions ADD COLUMN drop_turn_uuid TEXT;
  ALTER TABLE sessions ADD COLUMN rewind_note TEXT;
  ALTER TABLE turns ADD COLUMN first_user_uuid TEXT;
  CREATE TABLE rate_limits (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    project_id TEXT,
    entity_id TEXT,
    info TEXT NOT NULL,
    created_at TEXT NOT NULL
  );
  `,
  // 4: M5 request sessions (R5-4 role+round), batched questions (R5-5), staged planning (R5-1),
  //    request rounds (R5-2/R5-4), create_todo limit (R5-13)
  `
  ALTER TABLE sessions ADD COLUMN round INTEGER NOT NULL DEFAULT 0;
  ALTER TABLE sessions ADD COLUMN todo_count INTEGER NOT NULL DEFAULT 0;
  ALTER TABLE questions ADD COLUMN round INTEGER NOT NULL DEFAULT 1;
  ALTER TABLE questions ADD COLUMN idx INTEGER NOT NULL DEFAULT 0;
  CREATE INDEX questions_open ON questions(project_id, entity_id, status);
  CREATE TABLE planning_drafts (
    project_id TEXT NOT NULL,
    request_id TEXT NOT NULL,
    round INTEGER NOT NULL,
    title TEXT NOT NULL,
    summary TEXT NOT NULL,
    rationale TEXT NOT NULL,
    files TEXT NOT NULL,
    updated_at TEXT NOT NULL,
    PRIMARY KEY (project_id, request_id, round)
  );
  CREATE TABLE request_rounds (
    project_id TEXT NOT NULL,
    request_id TEXT NOT NULL,
    round INTEGER NOT NULL DEFAULT 0,
    finished_round INTEGER,
    PRIMARY KEY (project_id, request_id)
  );
  `,
  // 5: M6 reviews (R2-8, R6-1), M7 waits / subtask merges / task runtime flags (R6-5, R6-9,
  //    R6-10, R6-12), M8 schedule runs (R6-4, R6-13) and plan-limit windows (R6-14)
  `
  CREATE TABLE reviews (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    project_id TEXT NOT NULL,
    task_id TEXT NOT NULL,
    stage TEXT NOT NULL,
    round INTEGER NOT NULL,
    verdict TEXT NOT NULL,
    summary TEXT NOT NULL,
    findings TEXT NOT NULL,
    session_id TEXT,
    created_at TEXT NOT NULL
  );
  CREATE INDEX reviews_task ON reviews(project_id, task_id, stage, id);
  CREATE TABLE review_rounds (
    project_id TEXT NOT NULL,
    task_id TEXT NOT NULL,
    stage TEXT NOT NULL,
    reset_after INTEGER NOT NULL DEFAULT 0,
    PRIMARY KEY (project_id, task_id, stage)
  );
  CREATE TABLE waits (
    project_id TEXT NOT NULL,
    waiter_task TEXT NOT NULL,
    target_task TEXT NOT NULL,
    created_at TEXT NOT NULL,
    PRIMARY KEY (project_id, waiter_task, target_task)
  );
  CREATE TABLE subtask_merges (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    project_id TEXT NOT NULL,
    lead_task TEXT NOT NULL,
    subtask TEXT NOT NULL,
    kind TEXT NOT NULL,
    merge_sha TEXT,
    turn_id INTEGER,
    created_at TEXT NOT NULL
  );
  CREATE INDEX subtask_merges_lead ON subtask_merges(project_id, lead_task);
  CREATE TABLE task_flags (
    project_id TEXT NOT NULL,
    task_id TEXT NOT NULL,
    fork_sha TEXT,
    stopped_by_user INTEGER NOT NULL DEFAULT 0,
    PRIMARY KEY (project_id, task_id)
  );
  CREATE TABLE schedule_runs (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    schedule_id INTEGER NOT NULL,
    project_id TEXT NOT NULL,
    slot_at TEXT NOT NULL,
    kind TEXT NOT NULL DEFAULT 'slot',
    task_id TEXT,
    state TEXT NOT NULL DEFAULT 'pending',
    error TEXT,
    created_at TEXT NOT NULL,
    UNIQUE (schedule_id, slot_at)
  );
  ALTER TABLE schedules ADD COLUMN created_at TEXT;
  ALTER TABLE rate_limits ADD COLUMN window TEXT;
  `,
  // 6: review fixes — the paths a subtask merge conflicted on (checked at conclusion, whatever the index says)
  `
  ALTER TABLE subtask_merges ADD COLUMN conflict_paths TEXT;
  `,
  // 7: M9 pull requests (A3, R9-9, R9-10), merge records (R9-11), revert turns (R9-6);
  //    M10 terminal tokens (B1, R9-13), adopted tasks (R9-1)
  `
  CREATE TABLE prs (
    project_id TEXT NOT NULL,
    task_id TEXT NOT NULL,
    number INTEGER NOT NULL,
    url TEXT NOT NULL,
    repo TEXT NOT NULL,
    host TEXT NOT NULL,
    head_ref TEXT NOT NULL,
    base TEXT NOT NULL,
    head_sha TEXT,
    state TEXT NOT NULL DEFAULT 'open',
    body TEXT NOT NULL DEFAULT '',
    note TEXT,
    merged_sha TEXT,
    created_at TEXT NOT NULL,
    updated TEXT NOT NULL,
    PRIMARY KEY (project_id, task_id)
  );
  CREATE TABLE merge_records (
    project_id TEXT NOT NULL,
    task_id TEXT NOT NULL,
    strategy TEXT NOT NULL,
    merged_sha TEXT NOT NULL,
    result_sha TEXT,
    target TEXT NOT NULL,
    created_at TEXT NOT NULL,
    PRIMARY KEY (project_id, task_id)
  );
  ALTER TABLE turns ADD COLUMN kind TEXT NOT NULL DEFAULT 'agent';
  CREATE TABLE terminal_tokens (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    label TEXT NOT NULL,
    hash TEXT NOT NULL UNIQUE,
    project_id TEXT,
    created_at TEXT NOT NULL,
    last_used_at TEXT,
    revoked_at TEXT
  );
  CREATE TABLE terminal_items (
    token_id INTEGER NOT NULL,
    project_id TEXT NOT NULL,
    entity_id TEXT NOT NULL,
    created_at TEXT NOT NULL,
    PRIMARY KEY (token_id, project_id, entity_id)
  );
  CREATE TABLE adopted_tasks (
    project_id TEXT NOT NULL,
    task_id TEXT NOT NULL,
    source_session_id TEXT NOT NULL,
    source_cwd TEXT,
    created_at TEXT NOT NULL,
    PRIMARY KEY (project_id, task_id)
  );
  ALTER TABLE sessions ADD COLUMN title TEXT;
  ALTER TABLE sessions ADD COLUMN fork INTEGER NOT NULL DEFAULT 0;
  `,
  // 8: M10 review — a fork that has not produced a new session id yet (never resume the source)
  `ALTER TABLE sessions ADD COLUMN fork_source TEXT;`,
  // 9: M12 plan review (R12-1, R12-3, R12-6): reviews of request plans (entity_id REQ or TASK;
  //    task_id kept for compat), the plan_state machine of a planning round, revision gating
  `
  ALTER TABLE reviews ADD COLUMN entity_id TEXT;
  ALTER TABLE reviews ADD COLUMN planning_round INTEGER;
  ALTER TABLE reviews ADD COLUMN revision INTEGER;
  ALTER TABLE reviews ADD COLUMN proposal_id TEXT;
  UPDATE reviews SET entity_id = task_id;
  CREATE INDEX reviews_entity ON reviews(project_id, entity_id, stage, id);
  ALTER TABLE request_rounds ADD COLUMN plan_state TEXT NOT NULL DEFAULT 'planning';
  ALTER TABLE request_rounds ADD COLUMN revision INTEGER NOT NULL DEFAULT 0;
  ALTER TABLE request_rounds ADD COLUMN finished_revision INTEGER;
  ALTER TABLE request_rounds ADD COLUMN base_commit TEXT;
  `,
  // 10: M12 review fixes — plan epochs (every fresh planner / Retry planning / new round starts a
  //     new review count), the plan snapshot a reviewer saw
  `
  ALTER TABLE request_rounds ADD COLUMN plan_epoch INTEGER NOT NULL DEFAULT 0;
  ALTER TABLE reviews ADD COLUMN plan_epoch INTEGER;
  ALTER TABLE reviews ADD COLUMN plan_hash TEXT;
  ALTER TABLE sessions ADD COLUMN plan_hash TEXT;
  `,
  // 11: M13 demo project (R13-4): the demo flag and its install record
  `
  ALTER TABLE projects ADD COLUMN is_demo INTEGER NOT NULL DEFAULT 0;
  CREATE TABLE demo_installs (
    project_id TEXT PRIMARY KEY,
    install_id TEXT NOT NULL,
    path_created TEXT NOT NULL,
    commit_sha TEXT NOT NULL,
    created_by_specboard INTEGER NOT NULL DEFAULT 1,
    created_at TEXT NOT NULL
  );
  `,
  // 12: M14 model tiers (§1, §7), escalation, the plan confidence bar (§4), request verification (§5).
  //     turns.model_usage (R14-10): the turn's per-model usage deltas, JSON.
  `
  ALTER TABLE sessions ADD COLUMN model TEXT;
  ALTER TABLE sessions ADD COLUMN model_tier TEXT;
  ALTER TABLE sessions ADD COLUMN model_source TEXT;
  ALTER TABLE sessions ADD COLUMN escalation_level INTEGER NOT NULL DEFAULT 0;
  ALTER TABLE turns ADD COLUMN model TEXT;
  ALTER TABLE turns ADD COLUMN model_usage TEXT;
  ALTER TABLE reviews ADD COLUMN confidence INTEGER;
  ALTER TABLE reviews ADD COLUMN below_bar INTEGER NOT NULL DEFAULT 0;
  CREATE TABLE model_escalations (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    project_id TEXT NOT NULL,
    entity_id TEXT NOT NULL,
    role TEXT NOT NULL,
    level INTEGER NOT NULL,
    from_tier TEXT,
    to_tier TEXT,
    reason TEXT NOT NULL,
    state TEXT NOT NULL DEFAULT 'applied',
    detail TEXT,
    session_id TEXT,
    plan_epoch INTEGER,
    created_at TEXT NOT NULL
  );
  CREATE INDEX model_escalations_entity ON model_escalations(project_id, entity_id, id);
  CREATE TABLE verifications (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    project_id TEXT NOT NULL,
    request_id TEXT NOT NULL,
    run INTEGER NOT NULL,
    attempt INTEGER NOT NULL DEFAULT 1,
    state TEXT NOT NULL,
    base_commit TEXT,
    worktree TEXT,
    commands TEXT NOT NULL DEFAULT '[]',
    results TEXT,
    verdict TEXT,
    summary TEXT,
    criteria TEXT,
    followups TEXT,
    session_id TEXT,
    decided_by TEXT,
    override_reason TEXT,
    error TEXT,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL,
    UNIQUE (project_id, request_id, run)
  );
  CREATE TABLE limit_pause (
    id INTEGER PRIMARY KEY CHECK (id = 1),
    window TEXT,
    opus_only INTEGER NOT NULL DEFAULT 0,
    resets_at TEXT NOT NULL,
    estimated INTEGER NOT NULL DEFAULT 0,
    probe_session TEXT,
    hold INTEGER NOT NULL DEFAULT 0,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
  );
  ALTER TABLE sessions ADD COLUMN limit_wait_at TEXT;
  `,
];

export type Row = Record<string, unknown>;

export class Db {
  readonly raw: DatabaseSync;
  constructor(file: string) {
    this.raw = new DatabaseSync(file);
    this.raw.exec('PRAGMA journal_mode = WAL; PRAGMA foreign_keys = ON; PRAGMA busy_timeout = 5000;');
    this.migrate();
  }

  private migrate(): void {
    this.raw.exec('CREATE TABLE IF NOT EXISTS schema_version (version INTEGER NOT NULL)');
    const row = this.raw.prepare('SELECT version FROM schema_version').get() as { version: number } | undefined;
    let v = row?.version ?? 0;
    if (!row) this.raw.prepare('INSERT INTO schema_version (version) VALUES (0)').run();
    while (v < MIGRATIONS.length) {
      this.tx(() => {
        this.raw.exec(MIGRATIONS[v]!);
        this.raw.prepare('UPDATE schema_version SET version = ?').run(v + 1);
      });
      v++;
    }
  }

  get schemaVersion(): number {
    return (this.raw.prepare('SELECT version FROM schema_version').get() as { version: number }).version;
  }

  tx<T>(fn: () => T): T {
    this.raw.exec('BEGIN IMMEDIATE');
    try {
      const r = fn();
      this.raw.exec('COMMIT');
      return r;
    } catch (e) {
      this.raw.exec('ROLLBACK');
      throw e;
    }
  }

  all<T = Row>(sql: string, ...params: unknown[]): T[] {
    return this.raw.prepare(sql).all(...(params as never[])) as T[];
  }
  get<T = Row>(sql: string, ...params: unknown[]): T | undefined {
    return this.raw.prepare(sql).get(...(params as never[])) as T | undefined;
  }
  run(sql: string, ...params: unknown[]): { changes: number; lastInsertRowid: number } {
    const r = this.raw.prepare(sql).run(...(params as never[]));
    return { changes: Number(r.changes), lastInsertRowid: Number(r.lastInsertRowid) };
  }

  close(): void {
    this.raw.close();
  }
}

export function openDb(file: string): Db {
  return new Db(file);
}

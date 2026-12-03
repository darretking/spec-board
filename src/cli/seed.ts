// Demo seed: the "Dream App" repo from docs/design/mockup-screenshot.png (m2-contracts §6, R2-13).
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { initProject } from '../init/init.js';
import { serializeConfig } from '../model/config.js';
import { BoardRepo } from '../model/repo.js';
import { newRequest } from '../model/request.js';
import { newTask } from '../model/task.js';
import { newProposal } from '../model/proposal.js';
import { setSection } from '../model/markdown.js';
import type { RequestDoc, RequestStatus, TaskDoc, TaskStatus } from '../model/types.js';
import { REQUEST_SECTIONS } from '../model/types.js';
import { addIndexEntry, contentHash, insertChangelogEntry } from '../core/spec-files.js';

const DATA_MODEL = `# Data model

## User
| field        | type      |
|--------------|-----------|
| id           | uuid      |
| name         | text      |
| email        | unique    |

## Session
| field        | type      |
|--------------|-----------|
| id           | uuid      |
| user_id      | uuid      |
| expires_at   | timestamp |
`;

const DATA_MODEL_NEW = `# Data model

## User
| field        | type      |
|--------------|-----------|
| id           | uuid      |
| display_name | text 1–50 |
| avatar_url   | text, opt |
| time_zone    | IANA, UTC |
| updated_at   | timestamp |
| email        | unique    |

## Session
| field        | type      |
|--------------|-----------|
| id           | uuid      |
| user_id      | uuid      |
| expires_at   | timestamp |
`;

const API = `# API

## Auth
- \`POST /auth/login\` — email + password → session token.
- \`POST /auth/refresh\` — refresh a session token.
- \`POST /auth/logout\` — end the session.
`;

const API_NEW = `${API}
## Profile
- \`GET /me/profile\` — the signed-in user's profile.
- \`PATCH /me/profile\` — update display_name, avatar_url, time_zone.
  - display_name: 1–50 characters.
  - avatar_url: optional; https only.
  - time_zone: an IANA zone name; defaults to UTC.
- \`DELETE /me/profile/avatar\` — remove the avatar.
- Users can edit only their own profile (403 otherwise).
`;

const AUTH = `# Feature: authentication

Email + password login with session tokens and refresh.

## Rules
- Passwords are hashed with argon2id.
- Session tokens expire after 30 days; refresh extends them.
- Password reset sends a single-use link valid for 1 hour.
- Login attempts are rate-limited per account and per IP.
`;

const PROFILE = `# Feature: user profile

Users edit their own display name, avatar and time zone.

## Rules
- Only the signed-in user can edit their profile.
- Display name: 1–50 characters, required.
- Avatar: optional image URL.
- Time zone drives reminder times; defaults to UTC.
`;

function at(date: string): () => Date {
  return () => new Date(date);
}

export interface SeedResult {
  root: string;
  needsYou: { entityId: string; reason: 'plan' | 'question' | 'proposal' | 'review' | 'approve' | 'error'; detail: string; key?: string }[];
  /** M5: the open ask_user batch behind REQ-014's question flag (round 2) */
  questions: { entityId: string; round: number; text: string; options: string[] | null }[];
  statusLines: { entityId: string; text: string }[];
}

export function seedDemo(root: string): SeedResult {
  if (fs.existsSync(root) && fs.readdirSync(root).length > 0) throw new Error(`${root} is not empty.`);
  fs.mkdirSync(root, { recursive: true });
  const git = (...args: string[]) => execFileSync('git', args, { cwd: root, stdio: 'ignore', windowsHide: true });
  git('init', '-q', '-b', 'main');
  git('config', 'user.name', 'Specboard Demo');
  git('config', 'user.email', 'demo@specboard.invalid');
  // Commits get fixed CRLF-free content regardless of the user's global core.autocrlf.
  git('config', 'core.autocrlf', 'false');
  fs.writeFileSync(path.join(root, 'README.md'), '# Dream App\n\nA sample app for trying Specboard.\n');
  initProject(root, { name: 'Dream App', baseBranch: 'main', now: at('2026-11-20T09:00:00Z') });
  // The demo board must start as seeded: no clarifier on the seeded intake request (REQ-015).
  {
    const repo = new BoardRepo(root);
    fs.writeFileSync(path.join(root, 'board', 'config.yml'), serializeConfig({ ...repo.readConfig(), auto_clarify: false }));
  }
  fs.writeFileSync(path.join(root, 'spec', 'data-model.md'), DATA_MODEL);
  fs.writeFileSync(path.join(root, 'spec', 'api.md'), API);
  fs.writeFileSync(path.join(root, 'spec', 'features', 'auth.md'), AUTH);
  // R3-6 formats, as if PROP-006 (REQ-012 User login) had been accepted through Specboard.
  const idx = path.join(root, 'spec', 'index.md');
  fs.writeFileSync(idx, addIndexEntry(fs.readFileSync(idx, 'utf8'), 'features/auth.md', 'Email + password login, sessions, reset, rate limits.'));
  const log = path.join(root, 'spec', 'changelog.md');
  fs.writeFileSync(
    log,
    insertChangelogEntry(fs.readFileSync(log, 'utf8'), {
      date: '2026-11-27',
      proposalId: 'PROP-006',
      title: 'add user login',
      requestId: 'REQ-012',
      requestTitle: 'User login',
      files: [
        { path: 'features/auth.md', change: 'added' },
        { path: 'api.md', change: 'changed' },
      ],
    }),
  );

  const repo = new BoardRepo(root);
  const req = (id: string, title: string, text: string, status: RequestStatus, created: string, extra: Partial<RequestDoc['frontmatter']> = {}) => {
    const d = newRequest({ id, title, text, now: at(created) });
    Object.assign(d.frontmatter, { status }, extra);
    return d;
  };
  const task = (
    id: string,
    parent: string,
    title: string,
    status: TaskStatus,
    order: number,
    created: string,
    o: { spec?: string[]; updated?: string; desc?: string; createdVia?: 'user' | 'planner' } = {},
  ): TaskDoc => {
    const t = newTask({
      id,
      parent,
      title,
      description: o.desc ?? title,
      order,
      created_via: o.createdVia ?? 'planner',
      created_by: o.createdVia === 'user' ? 'user' : 'agent',
      spec_refs: o.spec ?? [],
      now: at(created),
    });
    t.frontmatter.status = status;
    if (status !== 'planned' && status !== 'draft') t.frontmatter.branch = `specboard/${id}-${title.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 30)}`;
    if (['in_progress', 'review', 'done'].includes(status)) t.frontmatter.plan_confirmed_at = created;
    if (o.updated) t.frontmatter.updated = o.updated;
    return t;
  };

  // REQ-011 Onboarding flow — 2 of 3 done, 1 in review
  const r11 = req('REQ-011', 'Onboarding flow', 'New users should get a short onboarding flow they can skip and resume.', 'active', '2026-11-25T09:00:00Z', {
    confidence: 94,
    tasks: ['TASK-028', 'TASK-029', 'TASK-030'],
  });
  // REQ-012 User login — 2 of 5 done
  const r12 = req('REQ-012', 'User login', 'Add user login with email and password, sessions, password reset and rate limiting.', 'active', '2026-11-27T09:00:00Z', {
    confidence: 92,
    tasks: ['TASK-031', 'TASK-032', 'TASK-033', 'TASK-034', 'TASK-035'],
  });
  // REQ-013 User profile page — proposed with PROP-007 and 5 drafts
  const r13 = req('REQ-013', 'User profile page', 'Users should be able to edit their profile: display name, avatar and time zone.', 'proposed', '2026-12-01T10:00:00Z', {
    confidence: 93,
    tasks: ['TASK-036', 'TASK-037', 'TASK-038', 'TASK-039', 'TASK-040'],
    proposal: 'PROP-007',
  });
  r13.sections = setSection(
    r13.sections,
    'Clarification log',
    '- Round 1: Who can edit a profile? → Only the user themselves.\n- Round 1: Are avatars required? → No, optional.\n- Round 2: What does the time zone drive? → Reminder times.',
    REQUEST_SECTIONS,
  );
  r13.sections = setSection(r13.sections, 'Assumptions', '- Avatars are stored as URLs; uploading is out of scope.\n- Existing `name` is migrated to `display_name`.', REQUEST_SECTIONS);
  r13.sections = setSection(
    r13.sections,
    'Acceptance criteria',
    '- A signed-in user can edit display name (1–50 chars), avatar URL and time zone.\n- Other users cannot edit someone else’s profile.\n- Reminder times use the user’s time zone.',
    REQUEST_SECTIONS,
  );
  // REQ-014 Push notifications — clarifying at 72%
  const r14 = req('REQ-014', 'Push notifications', 'Send push notifications for reminders and mentions.', 'clarifying', '2026-12-01T15:00:00Z', { confidence: 72 });
  r14.sections = setSection(
    r14.sections,
    'Clarification log',
    '- Round 1: Which platforms? → iOS and Android first.\n- Round 2 (waiting): 3 questions about quiet hours, opt-in and grouping.',
    REQUEST_SECTIONS,
  );
  // REQ-015 Dark mode — new
  const r15 = req('REQ-015', 'Dark mode', 'Dark mode across the app.', 'intake', '2026-12-02T08:00:00Z');
  for (const r of [r11, r12, r13, r14, r15]) repo.writeRequest(r);

  const tasks = [
    task('TASK-028', 'REQ-011', 'Skip / resume logic', 'done', 1, '2026-11-26T09:00:00Z', { updated: '2026-11-28T16:00:00Z' }),
    task('TASK-029', 'REQ-011', 'Progress state', 'done', 2, '2026-11-26T09:05:00Z', { updated: '2026-11-29T16:00:00Z' }),
    task('TASK-030', 'REQ-011', 'Welcome screens', 'review', 3, '2026-11-26T09:10:00Z'),
    task('TASK-031', 'REQ-012', 'Login form UI', 'done', 1, '2026-11-27T10:00:00Z', { spec: ['features/auth.md'], updated: '2026-11-30T16:00:00Z' }),
    task('TASK-032', 'REQ-012', 'Auth API endpoint', 'done', 2, '2026-11-27T10:05:00Z', { spec: ['features/auth.md', 'api.md'], updated: '2026-12-01T16:00:00Z' }),
    // planned, not in_progress: an in_progress task without a session is stranded on server start (R4-10)
    task('TASK-033', 'REQ-012', 'Session tokens and refresh', 'planned', 3, '2026-11-27T10:10:00Z', { spec: ['features/auth.md'] }),
    task('TASK-034', 'REQ-012', 'Password reset email flow', 'planned', 4, '2026-11-27T10:15:00Z', { spec: ['features/auth.md'] }),
    task('TASK-035', 'REQ-012', 'Rate-limit login attempts', 'planned', 5, '2026-11-27T10:20:00Z', { spec: ['features/auth.md'] }),
    task('TASK-036', 'REQ-013', 'Profile data model migration', 'draft', 1, '2026-12-01T11:00:00Z', { spec: ['data-model.md'] }),
    task('TASK-037', 'REQ-013', 'Profile API endpoints', 'draft', 2, '2026-12-01T11:01:00Z', { spec: ['api.md'] }),
    task('TASK-038', 'REQ-013', 'Profile edit page', 'draft', 3, '2026-12-01T11:02:00Z', { spec: ['features/profile.md'] }),
    task('TASK-039', 'REQ-013', 'Avatar display and removal', 'draft', 4, '2026-12-01T11:03:00Z', { spec: ['features/profile.md'] }),
    task('TASK-040', 'REQ-013', 'Time-zone aware reminders', 'draft', 5, '2026-12-01T11:04:00Z', { spec: ['features/profile.md'] }),
  ];
  tasks.find((t) => t.frontmatter.id === 'TASK-035')!.frontmatter.depends_on = ['TASK-032'];
  for (const t of tasks) repo.writeTask(t);

  // The seed's initial commit: PROP-007 was written against it (base_commit), so it is not stale.
  git('add', '-A');
  git('commit', '-q', '-m', 'Dream App: initial spec and board (Specboard demo)');
  const baseCommit = String(execFileSync('git', ['rev-parse', 'HEAD'], { cwd: root, windowsHide: true })).trim();

  const prop = newProposal({
    id: 'PROP-007',
    request: 'REQ-013',
    title: 'add profile page',
    baseCommit,
    summary: 'Add the profile page: editable display name, avatar and time zone',
    // The dock adds "Accepting approves the plan and moves 5 tasks to Planned." (R3-10).
    rationale: 'you confirmed users edit only their own profile, avatars are optional, and time zone drives reminder times.',
    // R3-4: what the planner saw — the committed spec, so the proposal is not stale.
    files: [
      { path: 'data-model.md', content: DATA_MODEL_NEW, base: contentHash(DATA_MODEL) },
      { path: 'features/profile.md', content: PROFILE, base: 'absent' },
      { path: 'api.md', content: API_NEW, base: contentHash(API) },
    ],
    now: at('2026-12-01T11:05:00Z'),
  });
  repo.writeProposal(prop);

  git('add', '-A');
  git('commit', '-q', '-m', 'board: PROP-007 add profile page (REQ-013 drafted)');

  return {
    root,
    needsYou: [
      { entityId: 'TASK-030', reason: 'review', detail: 'Finished work is ready for your review.' },
      // R3-9: proposal flags carry the proposal id.
      { entityId: 'REQ-013', reason: 'approve', detail: 'PROP-007: add profile page', key: 'PROP-007' },
      { entityId: 'REQ-014', reason: 'question', detail: '3 questions waiting for you (round 2).' },
    ],
    questions: [
      { entityId: 'REQ-014', round: 2, text: 'Should quiet hours silence every notification?', options: ['Yes, all of them', 'All except security alerts'] },
      { entityId: 'REQ-014', round: 2, text: 'Is notification opt-in or opt-out by default?', options: ['Opt-in', 'Opt-out'] },
      { entityId: 'REQ-014', round: 2, text: 'How should several notifications in a row be grouped?', options: null },
    ],
    statusLines: [
      { entityId: 'TASK-033', text: 'Next up — start it to run its agent' },
      { entityId: 'TASK-030', text: 'Needs your OK' },
      { entityId: 'REQ-014', text: 'Clarifying · 72% sure' },
      { entityId: 'REQ-013', text: 'Reviewing PROP-007 →' },
    ],
  };
}

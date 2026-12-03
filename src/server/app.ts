// HTTP server (m2-contracts §5; architecture "Auth and HTTP hardening", D-25).
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { randomUUID, timingSafeEqual } from 'node:crypto';
import Fastify, { type FastifyInstance, type FastifyReply, type FastifyRequest } from 'fastify';
import fastifyStatic from '@fastify/static';
import type { Store } from '../db/store.js';
import type { EventBus } from '../core/bus.js';
import type { ProjectRegistry } from '../core/registry.js';
import { RepoStateError, ServiceError, type ProjectService } from '../core/project-service.js';
import type { Orchestrator } from '../orchestrator/orchestrator.js';
import type { RequestEvent, TaskDefaults, TaskEvent, ReviewStage } from '../model/types.js';
import { ModelError } from '../model/errors.js';
import { changelog, listProposals, proposalDetail, specFile, specTree } from '../core/spec-reads.js';
import { Scheduler, normalizeRule } from '../orchestrator/scheduler.js';
import { usageReport } from '../core/usage.js';
import type { ScheduleTemplate } from '../db/store.js';

export const VERSION = '0.1.0';

export interface AppDeps {
  store: Store;
  bus: EventBus;
  registry: ProjectRegistry;
  orchestrator: Orchestrator;
  token: string;
  /** the port the server is (or will be) bound to; used for canonical origin checks */
  port: () => number;
  webRoot?: string;
  instanceId?: string;
  /** M8: schedules (start.ts starts its ticker; tests may pass none) */
  scheduler?: Scheduler;
}

const USER_TASK_EVENTS = new Set(['start', 'stop', 'abandon', 'confirm_plan', 'revise_plan']);
// M5: start_clarifying and skip_clarification (reason required) are user-routable (§3, R5-11).
const USER_REQUEST_EVENTS = new Set(['activate_direct', 'cancel', 'start_clarifying', 'skip_clarification']);

function safeEqual(a: string, b: string): boolean {
  const ab = Buffer.from(a);
  const bb = Buffer.from(b);
  return ab.length === bb.length && timingSafeEqual(ab, bb);
}

function parseCookies(h: string | undefined): Record<string, string> {
  const out: Record<string, string> = {};
  for (const part of (h ?? '').split(';')) {
    const i = part.indexOf('=');
    if (i > 0) out[part.slice(0, i).trim()] = decodeURIComponent(part.slice(i + 1).trim());
  }
  return out;
}

export function defaultWebRoot(): string {
  const here = path.dirname(fileURLToPath(import.meta.url));
  // dist/server/app.js -> dist/web ; src/server/app.ts (tsx) -> dist/web
  const candidates = [path.resolve(here, '../web'), path.resolve(here, '../../dist/web')];
  return candidates.find((c) => fs.existsSync(path.join(c, 'index.html'))) ?? candidates[1]!;
}

export async function buildApp(deps: AppDeps): Promise<FastifyInstance> {
  const { store, bus, registry, orchestrator, token } = deps;
  const scheduler = deps.scheduler ?? new Scheduler({ store, registry, orchestrator, bus });
  const instanceId = deps.instanceId ?? randomUUID();
  const app = Fastify({ logger: false, bodyLimit: 2 * 1024 * 1024 });
  const cookieName = () => `sb_${deps.port()}`;
  const canonical = () => `http://127.0.0.1:${deps.port()}`;

  // ---------------------------------------------------------------- hardening
  app.addHook('onRequest', async (req, reply) => {
    reply.header(
      'Content-Security-Policy',
      "default-src 'self'; img-src 'self' data:; style-src 'self' 'unsafe-inline'; font-src 'self'; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'self'",
    );
    reply.header('X-Frame-Options', 'DENY');
    reply.header('Referrer-Policy', 'no-referrer');
    reply.header('X-Content-Type-Options', 'nosniff');

    const host = (req.headers.host ?? '').toLowerCase();
    const port = deps.port();
    if (host === `localhost:${port}`) {
      return reply.redirect(`${canonical()}${req.url}`, 302);
    }
    if (host !== `127.0.0.1:${port}`) {
      return reply.code(421).send({ error: 'Misdirected request: unexpected Host header.', code: 'bad_host' });
    }

    const url = req.url;
    if (!url.startsWith('/api/')) {
      // Token bootstrap: /?token=… sets the cookie and redirects to /.
      const q = url.indexOf('?');
      if (q >= 0) {
        const t = new URLSearchParams(url.slice(q + 1)).get('token');
        if (t !== null) {
          if (!safeEqual(t, token)) return reply.code(401).type('text/plain').send('Invalid token.');
          reply.header('Set-Cookie', `${cookieName()}=${token}; HttpOnly; SameSite=Strict; Path=/`);
          return reply.redirect('/', 302);
        }
      }
      return;
    }

    // /api/* auth: bearer (CLI) or cookie (browser).
    const auth = req.headers.authorization ?? '';
    const bearer = auth.startsWith('Bearer ') ? auth.slice(7).trim() : null;
    const cookie = parseCookies(req.headers.cookie)[cookieName()] ?? null;
    let via: 'bearer' | 'cookie' | null = null;
    if (bearer !== null) via = safeEqual(bearer, token) ? 'bearer' : null;
    else if (cookie !== null) via = safeEqual(cookie, token) ? 'cookie' : null;
    if (!via) return reply.code(401).send({ error: 'Not authorised.', code: 'unauthorised' });

    if (req.method !== 'GET' && req.method !== 'HEAD') {
      if (via === 'cookie') {
        const origin = req.headers.origin;
        const fetchSite = req.headers['sec-fetch-site'];
        if (!(origin === canonical() || (!origin && fetchSite === 'same-origin'))) {
          return reply.code(403).send({ error: 'Cross-origin request refused.', code: 'bad_origin' });
        }
      }
      const ct = (req.headers['content-type'] ?? '').toLowerCase();
      const hasBody = req.method !== 'DELETE' || (req.headers['content-length'] ?? '0') !== '0';
      if (hasBody && !ct.startsWith('application/json')) {
        return reply.code(415).send({ error: 'Requests must be application/json.', code: 'bad_content_type' });
      }
    }
  });

  app.setErrorHandler((err, _req, reply) => {
    if (err instanceof RepoStateError) return reply.code(409).send({ error: err.message, code: err.code });
    if (err instanceof ServiceError) return reply.code(err.status).send({ ...(err.extra ?? {}), error: err.message, code: err.code });
    if (err instanceof ModelError) return reply.code(422).send({ error: err.message, code: 'model_error' });
    const e = err as { statusCode?: number; message?: string };
    if (e.statusCode && e.statusCode < 500) return reply.code(e.statusCode).send({ error: e.message, code: 'bad_request' });
    return reply.code(500).send({ error: e.message ?? 'Internal error', code: 'internal' });
  });

  const svc = (pid: string): ProjectService => registry.get(pid);
  const summary = (p: ProjectService) => {
    const s = p.summary();
    s.running = p.snapshot().tasks.filter((t) => t.running).length;
    return s;
  };
  type P = { pid: string };
  type PT = { pid: string; tid: string };
  type PR = { pid: string; rid: string };

  // ---------------------------------------------------------------- routes
  app.get('/api/health', async () => ({ ok: true, version: VERSION, instanceId }));

  app.get('/api/projects', async () => registry.all().map(summary));

  app.post<{ Body: { path?: string; init?: boolean } }>('/api/projects', async (req) => {
    const p = req.body?.path;
    if (typeof p !== 'string' || !p.trim()) throw new ServiceError('path is required', 'invalid', 400);
    const row = registry.add(p.trim(), { init: req.body?.init === true });
    return summary(registry.get(row.id));
  });

  app.delete<{ Params: P }>('/api/projects/:pid', async (req, reply) => {
    registry.get(req.params.pid);
    registry.remove(req.params.pid);
    return reply.code(204).send();
  });

  app.patch<{ Params: P; Body: { autoPickup?: boolean } }>('/api/projects/:pid', async (req) => {
    const p = svc(req.params.pid);
    if (typeof req.body?.autoPickup === 'boolean') store.updateProject(p.id, { autoPickup: req.body.autoPickup });
    bus.emit({ type: 'projects_changed' });
    void orchestrator.pump(); // C1: auto pickup may start work now
    return summary(p);
  });

  app.get<{ Params: P }>('/api/projects/:pid/board', async (req) => svc(req.params.pid).snapshot());

  app.post<{ Params: P; Body: { text?: string; title?: string; taskDefaults?: Record<string, unknown> } }>(
    '/api/projects/:pid/requests',
    async (req) => {
      const p = svc(req.params.pid);
      const b = (req.body ?? {}) as { text?: string; title?: string; taskDefaults?: Record<string, unknown>; repeat?: unknown };
      if (typeof b.text !== 'string') throw new ServiceError('text is required', 'invalid', 400);
      if (b.repeat !== undefined && b.repeat !== null) {
        // M8 (C2): "Repeat" in the New request / task dialog — a direct request whose task is
        // created by the schedule (never clarified; R2-4: activated before its tasks exist)
        const td = toTaskDefaults(b.taskDefaults);
        normalizeRule(b.repeat); // validate before anything is written
        const doc = p.createRequest('user', { text: b.text, title: b.title, taskDefaults: td });
        const rid = doc.frontmatter.id;
        const act = p.requestEvent('user', rid, { type: 'activate_direct', reason: 'Scheduled task' });
        if (!act.ok) throw new ServiceError(act.reason, act.code);
        const text = b.text.trim();
        const title = (b.title?.trim() || text.split(/\r?\n/)[0]!.trim()).slice(0, 80);
        const sched = scheduler.create(
          p.id,
          { request: rid, title, description: text, plan_first: td?.plan_first, lead: td?.lead, review_rounds: td?.review_rounds, review_at: td?.review_at },
          b.repeat,
          { startNow: td?.start_now === true },
        );
        return { ...p.snapshot().requests.find((r) => r.id === rid), schedule: scheduler.list(p.id).find((x) => x.id === sched.id) };
      }
      const doc = p.createRequest('user', { text: b.text, title: b.title, taskDefaults: toTaskDefaults(b.taskDefaults) });
      // §3 / R5-13: clarification starts automatically for user-created requests (auto_clarify)
      orchestrator.requestCreated(p.id, doc.frontmatter.id);
      return p.snapshot().requests.find((r) => r.id === doc.frontmatter.id);
    },
  );

  app.post<{ Params: PR; Body: { event?: RequestEvent } }>('/api/projects/:pid/requests/:rid/events', async (req, reply) => {
    const ev = req.body?.event;
    if (!ev || typeof ev.type !== 'string' || !USER_REQUEST_EVENTS.has(ev.type)) {
      return reply.code(400).send({ error: `Event "${ev?.type}" can't be sent from the UI.`, code: 'event_not_routable' });
    }
    const p = svc(req.params.pid);
    const r = p.requestEvent('user', req.params.rid, ev);
    if (!r.ok) return reply.code(409).send({ error: r.reason, code: r.code });
    p.clearNeedsYouUnkeyed(req.params.rid);
    return { ok: true, request: p.snapshot().requests.find((x) => x.id === req.params.rid) };
  });

  // M5 (R5-15): request sessions — reply box, Stop, Retry (clarifier resume / fresh planner)
  app.post<{ Params: PR; Body: { text?: string } }>('/api/projects/:pid/requests/:rid/messages', async (req) => {
    const text = req.body?.text;
    if (typeof text !== 'string') throw new ServiceError('text is required', 'invalid', 400);
    svc(req.params.pid).getRequest(req.params.rid);
    const delivery = await orchestrator.sendMessage(req.params.pid, req.params.rid, text);
    return { delivery };
  });
  app.post<{ Params: PR }>('/api/projects/:pid/requests/:rid/stop', async (req) => {
    svc(req.params.pid).getRequest(req.params.rid);
    await orchestrator.stop(req.params.pid, req.params.rid);
    return { ok: true };
  });
  app.post<{ Params: PR }>('/api/projects/:pid/requests/:rid/retry', async (req) => {
    svc(req.params.pid).getRequest(req.params.rid);
    const role = orchestrator.retryRequest(req.params.pid, req.params.rid);
    return { ok: true, role };
  });

  // M5 (R5-5): answer every open question of the current round at once
  app.post<{ Params: { pid: string; eid: string }; Body: { answers?: unknown } }>('/api/projects/:pid/entities/:eid/answers', async (req) => {
    const p = svc(req.params.pid);
    const eid = req.params.eid;
    if (eid.startsWith('REQ-')) p.getRequest(eid);
    else p.getTask(eid);
    const answers = req.body?.answers;
    if (!Array.isArray(answers)) throw new ServiceError('answers must be a list of {id, answer}.', 'invalid', 400);
    const r = orchestrator.submitAnswers(p.id, eid, answers as { id: number; answer: string }[]);
    return { ok: true, round: r.round };
  });

  app.post<{
    Params: P;
    Body: {
      request?: string;
      title?: string;
      description?: string;
      planFirst?: boolean;
      lead?: boolean;
      reviewRounds?: number;
      reviewAt?: ReviewStage[];
      dependsOn?: string[];
      startNow?: boolean;
      /** M8 (C2): a repeat rule {kind, time, weekday?, tz?} — stores a schedule instead of a task */
      repeat?: unknown;
    };
  }>('/api/projects/:pid/tasks', async (req) => {
    const p = svc(req.params.pid);
    const b = req.body ?? {};
    if (typeof b.request !== 'string' || typeof b.title !== 'string') throw new ServiceError('request and title are required', 'invalid', 400);
    if (b.repeat !== undefined && b.repeat !== null) {
      // C2: a scheduled task stores a schedule row; a task is created now only with "Start now"
      const r = p.getRequest(b.request).frontmatter.status;
      if (r !== 'active' && r !== 'done') throw new ServiceError(`Request ${b.request} is ${r}; activate it before scheduling tasks.`, 'request_not_active');
      const template: ScheduleTemplate = {
        request: b.request,
        title: b.title,
        description: b.description ?? '',
        plan_first: b.planFirst,
        lead: b.lead,
        review_rounds: b.reviewRounds,
        review_at: b.reviewAt,
      };
      const sched = scheduler.create(p.id, template, b.repeat, { startNow: b.startNow === true });
      return { schedule: scheduler.list(p.id).find((x) => x.id === sched.id) };
    }
    const doc = p.createTask('user', {
      request: b.request,
      title: b.title,
      description: b.description ?? '',
      createdVia: 'user',
      plan_first: b.planFirst,
      lead: b.lead,
      review_rounds: b.reviewRounds,
      review_at: b.reviewAt,
      depends_on: b.dependsOn,
    });
    const id = doc.frontmatter.id;
    if (b.startNow) {
      const r = p.taskEvent('user', id, { type: 'start' });
      if (r.ok) orchestrator.enqueue(p.id, id, 'implementer', 'start');
    }
    return p.snapshot().tasks.find((t) => t.id === id);
  });

  app.patch<{ Params: PT; Body: Record<string, unknown> }>('/api/projects/:pid/tasks/:tid', async (req) => {
    const p = svc(req.params.pid);
    const b = req.body ?? {};
    p.patchTask(req.params.tid, {
      title: b.title as string | undefined,
      description: b.description as string | undefined,
      plan_first: b.planFirst as boolean | undefined,
      lead: b.lead as boolean | undefined,
      review_rounds: b.reviewRounds as number | undefined,
      review_at: b.reviewAt as ReviewStage[] | undefined,
      depends_on: b.dependsOn as string[] | undefined,
    });
    return p.snapshot().tasks.find((t) => t.id === req.params.tid);
  });

  app.delete<{ Params: PT }>('/api/projects/:pid/tasks/:tid', async (req, reply) => {
    svc(req.params.pid).deleteDraftTask(req.params.tid);
    return reply.code(204).send();
  });

  app.post<{ Params: PT; Body: { event?: TaskEvent; confirmSubtasks?: unknown } }>('/api/projects/:pid/tasks/:tid/events', async (req, reply) => {
    const ev = req.body?.event;
    if (!ev || typeof ev.type !== 'string' || !USER_TASK_EVENTS.has(ev.type)) {
      return reply.code(400).send({ error: `Event "${ev?.type}" can't be sent from the UI.`, code: 'event_not_routable' });
    }
    const p = svc(req.params.pid);
    const tid = req.params.tid;
    if (ev.type === 'abandon') {
      // R6-11: abandoning a lead abandons its open subtasks after the user confirmed the list
      // review fix #5: confirmSubtasks = the subtask ids the user was shown
      const c = req.body?.confirmSubtasks;
      if (c !== undefined && !(Array.isArray(c) && c.every((x) => typeof x === 'string'))) throw new ServiceError('confirmSubtasks must be the list of subtask ids you confirmed.', 'invalid', 400);
      const r = await orchestrator.abandonTask(p.id, tid, { confirmSubtasks: c as string[] | undefined });
      return { ok: true, abandoned: r.abandoned, task: p.snapshot().tasks.find((t) => t.id === tid) };
    }
    if (ev.type === 'start') {
      // R4-9: a subtask starts from its lead's branch, so the lead needs one first.
      const t = p.getTask(tid).frontmatter;
      if (t.parent_task && !p.repo.readTask(t.parent_task)?.frontmatter.branch && p.repoState().state !== 'not_repo') {
        return reply.code(409).send({ error: `${t.parent_task} has no branch yet; start the lead task first.`, code: 'lead_has_no_branch' });
      }
    }
    const r = p.taskEvent('user', tid, ev);
    if (!r.ok) return reply.code(409).send({ error: r.reason, code: r.code });
    switch (ev.type) {
      case 'start':
        orchestrator.enqueue(p.id, tid, 'implementer', 'start');
        break;
      case 'stop':
        await orchestrator.stop(p.id, tid);
        p.clearNeedsYou(tid);
        break;
      case 'confirm_plan':
        await orchestrator.afterConfirmPlan(p.id, tid);
        break;
      case 'revise_plan':
        await orchestrator.afterRevisePlan(p.id, tid, (ev as { feedback: string }).feedback);
        break;
    }
    return { ok: true, task: p.snapshot().tasks.find((t) => t.id === tid) };
  });

  app.post<{ Params: PT; Body: { text?: string } }>('/api/projects/:pid/tasks/:tid/messages', async (req) => {
    const text = req.body?.text;
    if (typeof text !== 'string') throw new ServiceError('text is required', 'invalid', 400);
    const delivery = await orchestrator.sendMessage(req.params.pid, req.params.tid, text);
    return { delivery };
  });

  // §6: undo the last finished turn (review only; 409 busy / dirty_worktree / nothing_to_undo)
  app.post<{ Params: PT }>('/api/projects/:pid/tasks/:tid/undo-turn', async (req) => {
    svc(req.params.pid);
    const r = await orchestrator.undoTurn(req.params.pid, req.params.tid);
    return { ok: true, ...r };
  });

  // §3 / R4-10: re-run worktree prep + setup and restart the session
  app.post<{ Params: PT }>('/api/projects/:pid/tasks/:tid/retry-setup', async (req) => {
    svc(req.params.pid);
    orchestrator.retrySetup(req.params.pid, req.params.tid);
    return { ok: true };
  });

  // error card "Restart session"
  app.post<{ Params: PT }>('/api/projects/:pid/tasks/:tid/restart', async (req) => {
    svc(req.params.pid);
    orchestrator.restartSession(req.params.pid, req.params.tid);
    return { ok: true };
  });

  // M6 (A2): the Review tab — rounds, verdicts, findings, the round running now
  app.get<{ Params: PT }>('/api/projects/:pid/tasks/:tid/reviews', async (req) => {
    svc(req.params.pid).getTask(req.params.tid);
    return orchestrator.reviewState(req.params.pid, req.params.tid);
  });

  // M8 (C2, R6-13): schedules
  app.get<{ Params: P }>('/api/projects/:pid/schedules', async (req) => {
    svc(req.params.pid);
    return { schedules: scheduler.list(req.params.pid) };
  });
  app.patch<{ Params: { pid: string; sid: string }; Body: { enabled?: unknown; tz?: unknown } }>('/api/projects/:pid/schedules/:sid', async (req) => {
    svc(req.params.pid);
    const id = Number(req.params.sid);
    const own = store.getSchedule(id);
    if (!own || own.projectId !== req.params.pid) throw new ServiceError(`Schedule ${req.params.sid} not found.`, 'not_found', 404);
    const b = req.body ?? {};
    if (b.enabled !== undefined && typeof b.enabled !== 'boolean') throw new ServiceError('enabled must be a boolean', 'invalid', 400);
    if (b.tz !== undefined && typeof b.tz !== 'string') throw new ServiceError('tz must be a time zone name', 'invalid', 400);
    scheduler.update(id, { enabled: b.enabled as boolean | undefined, tz: b.tz as string | undefined });
    return scheduler.list(req.params.pid).find((x) => x.id === id);
  });
  app.delete<{ Params: { pid: string; sid: string } }>('/api/projects/:pid/schedules/:sid', async (req, reply) => {
    svc(req.params.pid);
    const id = Number(req.params.sid);
    const own = store.getSchedule(id);
    if (!own || own.projectId !== req.params.pid) throw new ServiceError(`Schedule ${req.params.sid} not found.`, 'not_found', 404);
    scheduler.remove(id);
    return reply.code(204).send();
  });
  app.post<{ Params: { pid: string; sid: string } }>('/api/projects/:pid/schedules/:sid/run', async (req) => {
    svc(req.params.pid);
    const id = Number(req.params.sid);
    const own = store.getSchedule(id);
    if (!own || own.projectId !== req.params.pid) throw new ServiceError(`Schedule ${req.params.sid} not found.`, 'not_found', 404);
    const run = scheduler.runNow(id);
    return { ok: true, run };
  });

  // M8 (C3, R6-14, R6-15): usage roll-ups and plan-limit windows
  app.get<{ Querystring: { project?: string; from?: string; to?: string } }>('/api/usage', async (req) => {
    const q = req.query ?? {};
    if (q.project) svc(q.project);
    for (const k of ['from', 'to'] as const) {
      if (q[k] !== undefined && Number.isNaN(new Date(q[k]!).getTime())) throw new ServiceError(`${k} must be a date`, 'invalid', 400);
    }
    return usageReport(store, registry, { projectId: q.project || undefined, from: q.from || undefined, to: q.to || undefined });
  });

  app.get<{ Params: { pid: string; eid: string } }>('/api/projects/:pid/entities/:eid/messages', async (req) => {
    svc(req.params.pid);
    return store.messagesFor(req.params.pid, req.params.eid);
  });

  app.get<{ Params: { pid: string; eid: string } }>('/api/projects/:pid/entities/:eid/turns', async (req) => {
    svc(req.params.pid);
    return store.turnsForEntity(req.params.pid, req.params.eid);
  });

  app.post<{ Params: { pid: string; eid: string }; Body: { key?: string } }>('/api/projects/:pid/needs-you/:eid/clear', async (req) => {
    const p = svc(req.params.pid);
    const key = req.body?.key;
    // R3-9: opening one proposal clears only that proposal's flag.
    if (typeof key === 'string' && /^PROP-\d{3,}$/.test(key)) return { count: p.clearNeedsYouKeyed(req.params.eid, key) };
    // R11: opening a card never clears proposal flags; only the proposal dock (keyed) does.
    return { count: p.clearNeedsYouUnkeyed(req.params.eid) };
  });

  // ---------------------------------------------------------------- spec + proposals (M3)
  type PP = { pid: string; id: string };
  app.get<{ Params: P }>('/api/projects/:pid/spec/tree', async (req) => specTree(svc(req.params.pid)));
  app.get<{ Params: P; Querystring: { path?: string } }>('/api/projects/:pid/spec/file', async (req) => specFile(svc(req.params.pid), req.query?.path));
  app.get<{ Params: P; Querystring: { status?: string } }>('/api/projects/:pid/proposals', async (req) =>
    listProposals(svc(req.params.pid), req.query?.status ?? 'pending'),
  );
  app.get<{ Params: PP }>('/api/projects/:pid/proposals/:id', async (req) => proposalDetail(svc(req.params.pid), req.params.id));
  app.post<{ Params: PP; Body: { force?: unknown } }>('/api/projects/:pid/proposals/:id/accept', async (req) => {
    // R7: force = the stale paths the user was shown and confirmed
    const f = req.body?.force;
    if (f !== undefined && !(Array.isArray(f) && f.every((x) => typeof x === 'string'))) {
      throw new ServiceError('force must be a list of spec paths.', 'invalid', 400);
    }
    const r = await svc(req.params.pid).acceptProposal('user', req.params.id, { force: (f as string[] | undefined) ?? [] });
    return { ok: true, commit: r.commit };
  });
  app.post<{ Params: PP; Body: { reason?: string } }>('/api/projects/:pid/proposals/:id/reject', async (req) => {
    const reason = req.body?.reason;
    if (typeof reason !== 'string' || !reason.trim()) throw new ServiceError('A reason is required.', 'invalid', 400);
    svc(req.params.pid).rejectProposal('user', req.params.id, reason);
    return { ok: true };
  });
  app.get<{ Params: P }>('/api/projects/:pid/changelog', async (req) => changelog(svc(req.params.pid)));

  app.get('/api/settings', async () => store.getSettings());
  app.patch<{ Body: Record<string, unknown> }>('/api/settings', async (req, reply) => {
    try {
      const s = store.patchSettings(req.body ?? {});
      bus.emit({ type: 'agents', running: orchestrator.runningCount(), max: s.max_agents });
      void orchestrator.pump();
      return s;
    } catch (e) {
      return reply.code(400).send({ error: (e as Error).message, code: 'invalid' });
    }
  });

  // ---------------------------------------------------------------- SSE
  // Hijacked SSE responses are invisible to Fastify; end them on close or app.close() never resolves.
  const sseClients = new Set<() => void>();
  app.addHook('preClose', (done) => {
    for (const end of [...sseClients]) end();
    done();
  });
  app.get('/api/events', (req: FastifyRequest, reply: FastifyReply) => {
    reply.hijack();
    const res = reply.raw;
    res.writeHead(200, {
      'Content-Type': 'text/event-stream; charset=utf-8',
      'Cache-Control': 'no-cache, no-transform',
      Connection: 'keep-alive',
      'X-Accel-Buffering': 'no',
      'Content-Security-Policy': "default-src 'none'; frame-ancestors 'none'",
      'X-Frame-Options': 'DENY',
    });
    res.write(`retry: 2000\n: connected\n\n`);
    const unsub = bus.subscribe((e) => {
      res.write(`id: ${e.seq}\ndata: ${JSON.stringify(e)}\n\n`);
    });
    const hb = setInterval(() => res.write(`: hb\n\n`), 15_000);
    const end = () => {
      if (!sseClients.delete(end)) return;
      clearInterval(hb);
      unsub();
      if (!res.writableEnded) res.end();
      req.raw.socket?.destroy();
    };
    sseClients.add(end);
    req.raw.on('close', end);
  });

  // ---------------------------------------------------------------- static SPA
  const webRoot = deps.webRoot ?? defaultWebRoot();
  if (fs.existsSync(path.join(webRoot, 'index.html'))) {
    await app.register(fastifyStatic, { root: webRoot, prefix: '/', index: ['index.html'] });
    app.setNotFoundHandler((req, reply) => {
      if (req.url.startsWith('/api/')) return reply.code(404).send({ error: 'Not found', code: 'not_found' });
      return reply.type('text/html').sendFile('index.html');
    });
  } else {
    app.get('/', async (_req, reply) =>
      reply.type('text/html').send('<!doctype html><title>Specboard</title><p>The web UI is not built. Run <code>npm run build:web</code>.</p>'),
    );
  }

  return app;
}

function toTaskDefaults(v: Record<string, unknown> | undefined): TaskDefaults | undefined {
  if (!v) return undefined;
  const rounds = Number(v.reviewRounds ?? 0);
  if (!Number.isInteger(rounds) || rounds < 0 || rounds > 5) throw new ServiceError('reviewRounds must be 0–5', 'invalid', 400);
  const at = Array.isArray(v.reviewAt) ? (v.reviewAt as string[]).filter((s): s is ReviewStage => s === 'plan' || s === 'changes') : [];
  return {
    plan_first: v.planFirst !== false,
    lead: v.lead === true,
    review_rounds: rounds,
    review_at: rounds > 0 && at.length === 0 ? ['changes'] : at,
    start_now: v.startNow === true,
  };
}

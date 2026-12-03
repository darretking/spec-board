// Read APIs for the spec and proposals (m3-contracts §3, R3-11, R3-13). Pure reads: no writes,
// no state changes. Every path goes through normalizeSpecPath and the realpath/symlink checks.
import { structuredPatch } from 'diff';
import { ModelError } from '../model/errors.js';
import { headings, splitSpecRef } from '../model/slug.js';
import { normalizeSpecPath } from '../model/specpath.js';
import { asCommitId, COMMIT_ID_RE, planOnlyCommitMessage, proposalCommitMessage } from '../model/proposal.js';
import type { ProposalDoc, ProposalFrontmatter, ProposalStatus, TaskStatus } from '../model/types.js';
import { PROPOSAL_STATUSES } from '../model/types.js';
import { git } from '../git/git.js';
import { PROPOSAL_TRAILER, ProjectService, ServiceError, type ProposalPlanReview } from './project-service.js';
import { compareSpecPaths, listSpecPaths, parseChangelog, readSpecFile, SpecPathError, specTitle, toLf, type ChangelogEntry } from './spec-files.js';

export type PendingChange = 'new' | 'modified' | 'deleted';

export interface SpecFileInfo {
  path: string;
  title: string;
  pending: PendingChange | null;
  proposals: string[];
}

export interface SpecFileView {
  path: string;
  content: string;
  exists: boolean;
  sections: { slug: string; heading: string; level: number }[];
  refs: { taskId: string; title: string; status: TaskStatus; section: string | null }[];
  /** pending proposals that change this file */
  pending: { proposal: string; change: PendingChange }[];
}

export interface ProposalSummary {
  id: string;
  request: string;
  requestTitle: string;
  originTask: string | null;
  title: string;
  status: ProposalStatus;
  summary: string;
  files: string[];
  created: string;
  updated: string;
  stale: boolean;
}

export interface HunkLine {
  kind: 'add' | 'del' | 'ctx';
  text: string;
}
export interface Hunk {
  oldStart: number;
  newStart: number;
  lines: HunkLine[];
}
export interface ProposalFileDiff {
  path: string;
  /** 'unknown' when the diff of a non-pending proposal can't be computed (R12) */
  change: PendingChange | 'unknown';
  additions: number;
  deletions: number;
  hunks: Hunk[];
  /** M15 addition (formatted markdown view): the full old and new text, LF (null = absent) */
  oldText?: string | null;
  newText?: string | null;
}
export interface ProposalDetail {
  frontmatter: ProposalFrontmatter;
  requestTitle: string;
  summary: string;
  rationale: string;
  commitMessage: string;
  /** pending only: files that changed since the proposal was written (R3-4, R3-11) */
  stale: string[];
  /** planning proposals: draft tasks that move to Planned on accept */
  draftTasks: number;
  /** R12: non-pending proposal with no recorded base and no accept commit found */
  diffUnavailable: boolean;
  files: ProposalFileDiff[];
  /** M12 (R12-11): the independent plan review of a planning proposal (null: none / drift) */
  planReview: ProposalPlanReview | null;
}

function specPathOr400(raw: unknown): string {
  if (typeof raw !== 'string') throw new ServiceError('path is required', 'invalid_path', 400);
  try {
    return normalizeSpecPath(raw);
  } catch (e) {
    throw new ServiceError(e instanceof ModelError ? e.message : String(e), 'invalid_path', 400);
  }
}

function readOrNull(svc: ProjectService, rel: string): string | null {
  try {
    return readSpecFile(svc.repo.paths.spec, rel);
  } catch (e) {
    if (e instanceof SpecPathError) return null;
    throw e;
  }
}

function pendingProposals(svc: ProjectService): ProposalDoc[] {
  return svc.repo.listProposals().filter((p) => p.frontmatter.status === 'pending');
}

/** GET …/spec/tree */
export function specTree(svc: ProjectService): { files: SpecFileInfo[] } {
  const spec = svc.repo.paths.spec;
  const onDisk = listSpecPaths(spec);
  const byPath = new Map<string, SpecFileInfo>();
  for (const p of onDisk) byPath.set(p, { path: p, title: specTitle(p, readOrNull(svc, p)), pending: null, proposals: [] });
  for (const prop of pendingProposals(svc)) {
    for (const f of prop.files) {
      let info = byPath.get(f.path);
      if (!info) {
        info = { path: f.path, title: specTitle(f.path, f.content), pending: null, proposals: [] };
        byPath.set(f.path, info);
      }
      const exists = onDisk.includes(f.path);
      const change: PendingChange = f.content === null ? 'deleted' : exists ? 'modified' : 'new';
      info.proposals.push(prop.frontmatter.id);
      if (info.pending === null) info.pending = change;
    }
  }
  return { files: [...byPath.values()].sort((a, b) => compareSpecPaths(a.path, b.path)) };
}

/** GET …/spec/file?path=… (the accepted spec in the user checkout). */
export function specFile(svc: ProjectService, rawPath: unknown): SpecFileView {
  const rel = specPathOr400(rawPath);
  let content: string | null;
  try {
    content = readSpecFile(svc.repo.paths.spec, rel);
  } catch (e) {
    if (e instanceof SpecPathError) throw new ServiceError(e.message, 'invalid_path', 400);
    throw e;
  }
  const text = content === null ? '' : toLf(content);
  const sections = headings(text).map(({ slug, heading, level }) => ({ slug, heading, level }));
  const refs: SpecFileView['refs'] = [];
  for (const t of svc.repo.listTasks()) {
    for (const r of t.frontmatter.spec_refs) {
      const { path, fragment } = splitSpecRef(r);
      if (path !== rel) continue;
      refs.push({ taskId: t.frontmatter.id, title: t.frontmatter.title, status: t.frontmatter.status, section: fragment });
    }
  }
  const pending: SpecFileView['pending'] = [];
  for (const p of pendingProposals(svc)) {
    const f = p.files.find((x) => x.path === rel);
    if (f) pending.push({ proposal: p.frontmatter.id, change: f.content === null ? 'deleted' : content === null ? 'new' : 'modified' });
  }
  return { path: rel, content: text, exists: content !== null, sections, refs, pending };
}

/** GET …/proposals?status=pending|accepted|rejected|superseded|all (R3-11) */
export function listProposals(svc: ProjectService, status: unknown = 'pending'): ProposalSummary[] {
  const want = typeof status === 'string' && status ? status : 'pending';
  if (want !== 'all' && !(PROPOSAL_STATUSES as readonly string[]).includes(want)) {
    throw new ServiceError(`Unknown status "${want}".`, 'invalid', 400);
  }
  const titles = new Map(svc.repo.listRequests().map((r) => [r.frontmatter.id, r.frontmatter.title]));
  return svc.repo
    .listProposals()
    .filter((p) => want === 'all' || p.frontmatter.status === want)
    .sort((a, b) => (a.frontmatter.created < b.frontmatter.created ? 1 : a.frontmatter.created > b.frontmatter.created ? -1 : b.frontmatter.id.localeCompare(a.frontmatter.id)))
    .map((p) => ({
      id: p.frontmatter.id,
      request: p.frontmatter.request,
      requestTitle: titles.get(p.frontmatter.request) ?? '',
      originTask: p.frontmatter.origin_task,
      title: p.frontmatter.title,
      status: p.frontmatter.status,
      summary: p.summary,
      files: p.files.map((f) => f.path),
      created: p.frontmatter.created,
      updated: p.frontmatter.updated,
      stale: p.frontmatter.status === 'pending' && svc.staleFiles(p).length > 0,
    }));
}

/** Diff two texts (LF-normalized) into the API's hunk shape (jsdiff structuredPatch, context 3). */
export function diffFile(path: string, oldText: string | null, newText: string | null): ProposalFileDiff {
  const a = oldText === null ? '' : toLf(oldText);
  const b = newText === null ? '' : toLf(newText);
  const patch = structuredPatch(`a/${path}`, `b/${path}`, a, b, undefined, undefined, { context: 3 });
  let additions = 0;
  let deletions = 0;
  const hunks: Hunk[] = patch.hunks.map((h) => ({
    oldStart: h.oldStart,
    newStart: h.newStart,
    lines: h.lines
      .filter((l) => !l.startsWith('\\'))
      .map((l): HunkLine => {
        const kind = l[0] === '+' ? 'add' : l[0] === '-' ? 'del' : 'ctx';
        if (kind === 'add') additions++;
        if (kind === 'del') deletions++;
        return { kind, text: l.slice(1) };
      }),
  }));
  const change: PendingChange = newText === null ? 'deleted' : oldText === null ? 'new' : 'modified';
  return { path, change, additions, deletions, hunks, oldText: oldText === null ? null : a, newText: newText === null ? null : b };
}

/** Content of spec/<rel> at `rev` (a validated commit id, optionally with "^"); null when absent. */
async function specAt(svc: ProjectService, rev: string, rel: string): Promise<string | null> {
  const r = await git.read(svc.root, ['show', '--end-of-options', `${rev}:./spec/${rel}`]);
  return r.code === 0 ? r.stdout : null;
}

/** The commit that accepted `id` (found by its `Specboard-Proposal:` trailer, R10), or null. */
async function acceptCommit(svc: ProjectService, id: string): Promise<string | null> {
  const r = await git.read(svc.root, ['log', '-n', '1', '--format=%H', '--fixed-strings', `--grep=${PROPOSAL_TRAILER}: ${id}`, 'HEAD']);
  const sha = r.code === 0 ? r.stdout.trim() : '';
  return COMMIT_ID_RE.test(sha) ? sha : null;
}

/**
 * GET …/proposals/:id. Pending: checkout → proposed. Non-pending: base_commit → proposed
 * (R3-11); `stale` only for pending proposals.
 */
export async function proposalDetail(svc: ProjectService, id: string): Promise<ProposalDetail> {
  const p = svc.getProposal(id);
  const pending = p.frontmatter.status === 'pending';
  const req = svc.repo.readRequest(p.frontmatter.request);
  const files: ProposalFileDiff[] = [];
  // R3-11 / R12: non-pending proposals diff against base_commit; without one, against the parent
  // of the commit that accepted them; without either the diff is unavailable.
  let baseRev: string | null = null;
  if (!pending && svc.gitDir) {
    const bc = asCommitId(p.frontmatter.base_commit);
    // R13-10: a base_commit this repository does not have (e.g. an imported board) is not a base —
    // diffing against it would show every file as new
    const present = bc ? (await git.read(svc.root, ['cat-file', '-e', `${bc}^{commit}`])).code === 0 : false;
    if (bc && present) baseRev = bc;
    else if (p.frontmatter.status === 'accepted') {
      const c = await acceptCommit(svc, p.frontmatter.id);
      if (c) baseRev = `${c}^`;
    }
  }
  const diffUnavailable = !pending && baseRev === null;
  for (const f of p.files) {
    if (diffUnavailable) {
      files.push({ path: f.path, change: 'unknown', additions: 0, deletions: 0, hunks: [] });
      continue;
    }
    const old = pending ? readOrNull(svc, f.path) : await specAt(svc, baseRev!, f.path);
    files.push(diffFile(f.path, old, f.content));
  }
  const draftTasks =
    p.frontmatter.origin_task === null && req
      ? req.frontmatter.tasks.filter((t) => svc.repo.readTask(t)?.frontmatter.status === 'draft').length
      : 0;
  return {
    frontmatter: p.frontmatter,
    requestTitle: req?.frontmatter.title ?? '',
    summary: p.summary,
    rationale: p.rationale,
    commitMessage: p.files.length ? proposalCommitMessage(p.frontmatter) : planOnlyCommitMessage(p.frontmatter),
    stale: pending ? svc.staleFiles(p) : [],
    draftTasks,
    diffUnavailable,
    files,
    planReview: svc.proposalPlanReview(p),
  };
}

/** GET …/changelog */
export function changelog(svc: ProjectService): { entries: ChangelogEntry[] } {
  const text = readOrNull(svc, 'changelog.md');
  return { entries: text === null ? [] : parseChangelog(text) };
}

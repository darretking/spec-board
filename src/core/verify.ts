// M14 request verification helpers (m14 contract §5, §12; R14-4, R14-13): criteria parsing, test
// command resolution, the verifier prompt and the submit_verification rules. Pure functions.
import fs from 'node:fs';
import path from 'node:path';
import type { ProjectConfig, RequestDoc, TaskDoc } from '../model/types.js';
import { getSection } from '../model/markdown.js';
import type { VerifyCommand, VerifyCriterion, VerifyFollowup, VerifyResult } from '../db/store.js';

/**
 * §12: the request's Acceptance criteria as numbered items — top-level list items (`-`, `*`, `1.`);
 * a section with no list items counts as one criterion.
 */
export function parseCriteria(md: string | null | undefined): string[] {
  const text = (md ?? '').replace(/\r\n/g, '\n').trim();
  if (!text) return ['(no acceptance criteria recorded) The request does what its original text asks.'];
  const items: string[] = [];
  let cur: string | null = null;
  for (const line of text.split('\n')) {
    const m = /^(?:[-*+]|\d+[.)])\s+(?:\[[ xX]\]\s+)?(.*)$/.exec(line);
    if (m) {
      if (cur !== null) items.push(cur.trim());
      cur = m[1]!;
    } else if (cur !== null && /^\s+\S/.test(line)) cur += ` ${line.trim()}`;
  }
  if (cur !== null) items.push(cur.trim());
  return items.length ? items : [text];
}

/** §8: a verify command line → argv (whitespace split; validation already refused shell operators). */
export function commandArgv(cmd: string): string[] {
  return cmd.trim().split(/\s+/).filter(Boolean);
}

/**
 * §5.2 step 2 / R14-4: the commands of a run — `verify.commands` (binding) when set, else
 * auto-detected ones (evidence only). npm detection is skipped when node_modules is missing after
 * prepare (a note says so).
 */
export function resolveVerifyCommands(cfg: Pick<ProjectConfig, 'verify'>, dir: string): { commands: VerifyCommand[]; notes: string[] } {
  if (cfg.verify.commands.length) return { commands: cfg.verify.commands.map((cmd) => ({ cmd, source: 'config' as const })), notes: [] };
  const notes: string[] = [];
  const out: VerifyCommand[] = [];
  const has = (f: string) => fs.existsSync(path.join(dir, f));
  try {
    if (has('package.json')) {
      const pkg = JSON.parse(fs.readFileSync(path.join(dir, 'package.json'), 'utf8')) as { scripts?: Record<string, string> };
      if (pkg.scripts?.test && !/no test specified/.test(pkg.scripts.test)) {
        if (has('node_modules')) out.push({ cmd: 'npm test', source: 'detected' });
        else notes.push('npm test was not run: node_modules is missing in the verification worktree (add a .specboard/setup script that installs dependencies, or set verify.commands).');
      }
    }
  } catch {
    notes.push('package.json could not be read; npm test was not detected.');
  }
  const setupCfgPytest = () => {
    try {
      return /\[tool:pytest\]/.test(fs.readFileSync(path.join(dir, 'setup.cfg'), 'utf8'));
    } catch {
      return false;
    }
  };
  if (has('pyproject.toml') || has('pytest.ini') || setupCfgPytest()) out.push({ cmd: 'pytest', source: 'detected' });
  if (has('Cargo.toml')) out.push({ cmd: 'cargo test', source: 'detected' });
  if (has('go.mod')) out.push({ cmd: 'go test ./...', source: 'detected' });
  if (!out.length && !notes.length) notes.push('No test command was found (verify.commands is empty and none was detected): the verifier judges the criteria alone.');
  return { commands: out, notes };
}

/** R14-4: a result that blocks a pass — a binding (configured) command that failed or timed out. */
export function bindingFailed(r: VerifyResult): boolean {
  return r.binding && (r.timedOut || r.exit !== 0);
}
export function anyFailed(r: VerifyResult): boolean {
  return r.timedOut || r.exit !== 0;
}

/** R14-13: up to 20 KB of output tails inline in the prompt. */
export const VERIFY_PROMPT_OUTPUT_CAP = 20 * 1024;

export function verifierPrompt(o: {
  req: RequestDoc;
  criteria: string[];
  tasks: TaskDoc[];
  merges: Map<string, string>;
  results: VerifyResult[];
  notes: string[];
  baseCommit: string | null;
  baseBranch: string;
  run: number;
}): string {
  const f = o.req.frontmatter;
  const sec = (h: string) => getSection(o.req.sections, h)?.trim() ?? '';
  const parts: string[] = [`# Verify ${f.id}: ${f.title}`, `Run ${o.run} · ${o.baseBranch} @ ${o.baseCommit ? o.baseCommit.slice(0, 10) : 'unknown'} (this worktree).`];
  if (sec('Original request')) parts.push(`## Original request\n${sec('Original request')}`);
  if (sec('Assumptions')) parts.push(`## Assumptions\n${sec('Assumptions')}`);
  parts.push(`## Acceptance criteria (${o.criteria.length} numbered acceptance criteria)\n${o.criteria.map((c, i) => `${i + 1}. ${c}`).join('\n')}`);
  if (sec('Plan')) parts.push(`## Plan\n${sec('Plan')}`);
  parts.push(
    `## Tasks\n${o.tasks
      .map((t) => {
        const tf = t.frontmatter;
        const acc = getSection(t.sections, 'Acceptance criteria')?.trim();
        const sum = getSection(t.sections, 'Completion summary')?.trim();
        return `### ${tf.id} [${tf.status}] ${tf.title}${o.merges.get(tf.id) ? ` — merged as ${o.merges.get(tf.id)}` : ''}${acc ? `\nAcceptance:\n${acc}` : ''}${sum ? `\nCompletion summary:\n${sum}` : ''}`;
      })
      .join('\n\n')}`,
  );
  let budget = VERIFY_PROMPT_OUTPUT_CAP;
  const rows = o.results.map((r, i) => {
    const status = r.timedOut ? 'TIMED OUT' : r.exit === 0 ? 'passed (exit 0)' : `FAILED (exit ${r.exit})`;
    const tail = r.outputTail.slice(-Math.max(0, Math.min(budget, 8 * 1024)));
    budget -= tail.length;
    return `### ${i + 1}. \`${r.cmd}\` (${r.source}${r.binding ? ', binding' : ', evidence only: a failure may be the environment'}) — ${status}, ${Math.round(r.durationMs / 1000)} s\n\`\`\`\n${tail || '(no output)'}\n\`\`\``;
  });
  parts.push(`## Test commands Specboard ran\n${rows.length ? rows.join('\n\n') : 'none'}${o.notes.length ? `\n\nNotes:\n${o.notes.map((n) => `- ${n}`).join('\n')}` : ''}`);
  parts.push(`Check every numbered criterion now and call submit_verification once (criteria indices 1..${o.criteria.length}), then end your turn.`);
  return parts.join('\n\n');
}

export interface VerificationSubmission {
  verdict: 'pass' | 'fail';
  summary: string;
  criteria: { index: number; status: VerifyCriterion['status']; evidence: string }[];
  followups: Omit<VerifyFollowup, 'created_task'>[];
}

/** §12 server rules (R14-4: only binding command failures force a fail). Returns a refusal or null. */
export function verificationProblem(s: VerificationSubmission, n: number, results: VerifyResult[]): string | null {
  const idx = s.criteria.map((c) => c.index).sort((a, b) => a - b);
  const want = Array.from({ length: n }, (_, i) => i + 1);
  if (idx.length !== n || idx.some((x, i) => x !== want[i])) return `criteria must cover exactly the indices 1..${n}, once each.`;
  const notMet = s.criteria.filter((c) => c.status === 'not_met').length;
  const failed = results.filter(bindingFailed);
  if (s.verdict === 'pass') {
    if (failed.length) return `pass is refused: ${failed.map((r) => r.cmd).join(', ')} failed. Submit fail with follow-ups.`;
    if (notMet) return `pass is refused: ${notMet} criterion${notMet === 1 ? ' is' : 'a are'} not_met.`;
  } else {
    if (!notMet && !failed.length) return 'fail needs at least one not_met criterion or a failed binding command.';
    if (!s.followups.length) return 'fail needs at least one follow-up task that would close the gap.';
  }
  return null;
}

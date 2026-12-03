// A fake GitHub CLI for the M9 PR tests. Invoked through the `gh_command` setting as
// [process.execPath, this file, <state.json>]; the remaining argv are gh's own arguments.
// The state file holds auth/version switches, the repository view, PRs and a call log.
import fs from 'node:fs';

const [, , stateFile, ...args] = process.argv;
const load = () => JSON.parse(fs.readFileSync(stateFile, 'utf8'));
const save = (s) => fs.writeFileSync(stateFile, JSON.stringify(s, null, 2));
const s = load();
s.calls = s.calls ?? [];
s.calls.push({ args, env: { GH_HOST: process.env.GH_HOST ?? null, GH_PROMPT_DISABLED: process.env.GH_PROMPT_DISABLED ?? null, GIT_TERMINAL_PROMPT: process.env.GIT_TERMINAL_PROMPT ?? null } });
const opt = (name) => {
  const i = args.indexOf(name);
  return i >= 0 ? args[i + 1] : undefined;
};
const done = (code, out = '', err = '') => {
  save(s);
  if (out) process.stdout.write(out);
  if (err) process.stderr.write(err);
  process.exit(code);
};

if (args[0] === '--version') {
  if (s.version === false) done(1, '', 'gh: not found');
  done(0, 'gh version 2.99.0 (fake)\n');
}
if (args[0] === 'auth' && args[1] === 'status') {
  if (s.auth === false) done(1, '', `You are not logged into any GitHub hosts. To log in, run: gh auth login\n`);
  done(0, '', `${opt('--hostname')}\n  ✓ Logged in\n`);
}
if (args[0] === 'repo' && args[1] === 'view') done(0, JSON.stringify(s.repo ?? { nameWithOwner: 'acme/app', isFork: false, parent: null }));
if (args[0] === 'pr' && args[1] === 'create') {
  if (s.failCreate) done(1, '', 'GraphQL: something went wrong');
  const n = (s.prs ?? []).length + 1;
  const repo = opt('--repo');
  s.prs = [...(s.prs ?? []), { number: n, state: 'OPEN', mergedAt: null, mergeCommit: null, headRefOid: null, baseRefName: opt('--base'), head: opt('--head'), title: opt('--title'), body: fs.readFileSync(opt('--body-file'), 'utf8'), repo }];
  done(0, `Creating pull request\nhttps://github.com/${repo.replace(/^[^/]+\/(?=[^/]+\/[^/]+$)/, '')}/pull/${n}\n`);
}
if (args[0] === 'pr' && args[1] === 'edit') {
  const pr = (s.prs ?? []).find((p) => p.number === Number(args[2]));
  if (!pr) done(1, '', 'no such PR');
  pr.body = fs.readFileSync(opt('--body-file'), 'utf8');
  pr.edits = (pr.edits ?? 0) + 1;
  done(0, `${pr.number}\n`);
}
if (args[0] === 'pr' && args[1] === 'view') {
  const pr = (s.prs ?? []).find((p) => p.number === Number(args[2]));
  if (!pr) done(1, '', 'no pull requests found');
  const { number, state, mergedAt, mergeCommit, headRefOid, baseRefName } = pr;
  done(0, JSON.stringify({ number, state, mergedAt, mergeCommit, headRefOid, baseRefName }));
}
if (args[0] === 'pr' && args[1] === 'list') {
  // listOmit: PR numbers the batched listing leaves out (e.g. older than its --limit)
  done(0, JSON.stringify((s.prs ?? []).filter((p) => !(s.listOmit ?? []).includes(p.number)).map(({ number, state, mergedAt, mergeCommit, headRefOid, baseRefName }) => ({ number, state, mergedAt, mergeCommit, headRefOid, baseRefName }))));
}
done(2, '', `fake gh: unsupported ${args.join(' ')}`);

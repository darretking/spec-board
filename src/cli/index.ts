#!/usr/bin/env node
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { Command, CommanderError } from 'commander';
import { initProject } from '../init/init.js';
import { validateProject } from '../validate/validate.js';

export interface CliIO {
  /** stdout writer */
  out: (text: string) => void;
  /** stderr writer */
  err: (text: string) => void;
  /** directory used when [dir] is omitted */
  cwd: string;
}

const defaultIO = (): CliIO => ({
  out: (t) => process.stdout.write(t),
  err: (t) => process.stderr.write(t),
  cwd: process.cwd(),
});

/** Thrown by actions to finish with a non-zero exit code (message already printed). */
function exitWith(code: number, reason: string): never {
  throw new CommanderError(code, `specboard.${reason}`, '');
}

/**
 * Build the `specboard` commander program. The program uses exitOverride, so nothing calls
 * process.exit: failures surface as CommanderError with `exitCode`. Use `runCli` for an exit code.
 */
export function buildProgram(io: Partial<CliIO> = {}): Command {
  const { out, err, cwd } = { ...defaultIO(), ...io };
  const line = (s: string) => out(`${s}\n`);
  const eline = (s: string) => err(`${s}\n`);
  const resolveDir = (dir?: string) => path.resolve(cwd, dir ?? '.');

  const program = new Command('specboard')
    .description('A spec-driven Kanban board that runs Claude Code agents')
    .version('0.1.0')
    .exitOverride()
    .configureOutput({ writeOut: out, writeErr: err });

  program
    .command('init')
    .description('scaffold board/ and spec/ in a project folder (idempotent, never overwrites)')
    .argument('[dir]', 'project folder (default: current folder)')
    .option('--name <name>', 'project name (default: folder name)')
    .option('--base-branch <branch>', 'base branch (default: current git branch, else "main")')
    .action((dir: string | undefined, opts: { name?: string; baseBranch?: string }) => {
      const root = resolveDir(dir);
      const res = initProject(root, { name: opts.name, baseBranch: opts.baseBranch });
      for (const p of res.created) line(`created  ${p}`);
      for (const p of res.skipped) line(`skipped  ${p} (already exists)`);
      line(`${res.created.length} created, ${res.skipped.length} skipped in ${root}`);
    });

  program
    .command('validate')
    .description('check board/ and spec/ files and report problems with their paths')
    .argument('[dir]', 'project folder (default: current folder)')
    .action((dir: string | undefined) => {
      const issues = validateProject(resolveDir(dir));
      for (const i of issues) line(`${i.path}: ${i.severity}: ${i.message}`);
      const errors = issues.filter((i) => i.severity === 'error').length;
      const warnings = issues.length - errors;
      if (errors > 0) {
        eline(`${errors} error(s), ${warnings} warning(s)`);
        exitWith(1, 'validate');
      }
      line(issues.length === 0 ? 'OK — no problems found' : `OK — no errors, ${warnings} warning(s)`);
    });

  const stub = (name: string, description: string, milestone: number) =>
    program
      .command(name)
      .description(`${description} (not implemented yet)`)
      .allowUnknownOption()
      .allowExcessArguments()
      .action(() => {
        eline(`specboard ${name}: not implemented yet (milestone ${milestone})`);
        exitWith(2, 'not_implemented');
      });

  stub('start', 'run the server and open the browser', 2);
  stub('request', 'file a request', 2);
  stub('list', 'print the board', 2);
  stub('doctor', 'check git, gh, Claude Code, Node version and port availability', 4);

  return program;
}

/** Run the CLI in-process with user args (no "node script" prefix). Returns the exit code. */
export async function runCli(args: string[], io: Partial<CliIO> = {}): Promise<number> {
  const program = buildProgram(io);
  try {
    await program.parseAsync(args, { from: 'user' });
    return 0;
  } catch (e) {
    if (e instanceof CommanderError) return e.exitCode;
    const err = io.err ?? defaultIO().err;
    err(`specboard: ${(e as Error).message}\n`);
    return 1;
  }
}

function isEntryPoint(): boolean {
  const argv1 = process.argv[1];
  if (!argv1) return false;
  try {
    return fs.realpathSync(argv1) === fs.realpathSync(fileURLToPath(import.meta.url));
  } catch {
    return false;
  }
}

if (isEntryPoint()) {
  runCli(process.argv.slice(2)).then((code) => {
    process.exitCode = code;
  });
}

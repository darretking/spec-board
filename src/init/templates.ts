// File templates written by `specboard init`. Pure: no filesystem access here.
import { DEFAULT_CONFIG, serializeConfig } from '../model/config.js';

export interface TemplateContext {
  /** project name for board/config.yml and headings */
  name: string;
  /** base branch for board/config.yml */
  baseBranch: string;
  /** date stamp (YYYY-MM-DD) used in the ADR and changelog */
  date: string;
}

export interface TemplateFile {
  /** repo-relative path, forward slashes */
  path: string;
  content: string;
}

/** Spec files listed in spec/index.md, with their one-line purpose (paths relative to spec/). */
export const SPEC_INDEX_ENTRIES: readonly { path: string; purpose: string }[] = [
  { path: 'overview.md', purpose: 'What the product is, who it is for, and the problems it solves.' },
  { path: 'architecture.md', purpose: 'Main components, how they talk to each other, and where they run.' },
  { path: 'data-model.md', purpose: 'Entities, their fields, and the relationships between them.' },
  { path: 'api.md', purpose: 'External and internal interfaces: endpoints, commands, events.' },
  { path: 'glossary.md', purpose: 'Domain terms and what they mean in this project.' },
  { path: 'changelog.md', purpose: 'Dated log of every accepted spec change.' },
  { path: 'decisions/ADR-001-use-specboard.md', purpose: 'Decision record: manage this project with Specboard.' },
];

function specIndex(name: string): string {
  const lines = SPEC_INDEX_ENTRIES.map((e) => `- [\`${e.path}\`](${e.path}) — ${e.purpose}`);
  return `# ${name} — spec index

<!-- Map of the spec. Every spec file is listed here with a one-line purpose.
     Feature specs go in features/<feature>.md and decisions in decisions/ADR-NNN-<slug>.md;
     add a line here for each new file. -->

${lines.join('\n')}

## Features

<!-- One line per feature file, as a link like the ones above, with its one-line purpose. -->
`;
}

function simpleDoc(title: string, guidance: string, sections: [string, string][]): string {
  const body = sections.map(([h, g]) => `## ${h}\n\n<!-- ${g} -->\n`).join('\n');
  return `# ${title}\n\n<!-- ${guidance} -->\n\n${body}`;
}

export function initTemplates(ctx: TemplateContext): TemplateFile[] {
  const cfg = DEFAULT_CONFIG(ctx.name);
  cfg.base_branch = ctx.baseBranch;

  return [
    { path: 'board/config.yml', content: serializeConfig(cfg) },
    { path: 'board/requests/.gitkeep', content: '' },
    { path: 'board/tasks/.gitkeep', content: '' },
    { path: 'spec/index.md', content: specIndex(ctx.name) },
    {
      path: 'spec/overview.md',
      content: simpleDoc(`${ctx.name} — overview`, 'A short description a new team member could read in two minutes.', [
        ['Purpose', 'One paragraph: what the product does and why it exists.'],
        ['Users', 'Who uses it and what they are trying to get done.'],
        ['Goals', 'The outcomes that matter, as a short list.'],
        ['Non-goals', 'What this product deliberately does not do.'],
      ]),
    },
    {
      path: 'spec/architecture.md',
      content: simpleDoc('Architecture', 'How the system is put together. Keep it at the level of components, not code.', [
        ['Components', 'List each component with one line on its responsibility.'],
        ['Data flow', 'How a typical request moves through the components.'],
        ['Deployment', 'Where each component runs and how it is configured.'],
      ]),
    },
    {
      path: 'spec/data-model.md',
      content: simpleDoc('Data model', 'The entities the product stores and how they relate.', [
        ['Entities', 'One subsection per entity: fields, types, constraints.'],
        ['Relationships', 'How the entities reference each other.'],
      ]),
    },
    {
      path: 'spec/api.md',
      content: simpleDoc('API', 'Interfaces other code or people rely on. Describe behaviour, not implementation.', [
        ['Endpoints', 'Method, path, request, response and errors for each endpoint.'],
        ['Events', 'Messages or events the system emits or consumes, if any.'],
      ]),
    },
    {
      path: 'spec/glossary.md',
      content: `# Glossary

<!-- Domain terms in alphabetical order. One line each: **Term** — meaning in this project. -->
`,
    },
    { path: 'spec/features/.gitkeep', content: '' },
    {
      path: 'spec/decisions/ADR-001-use-specboard.md',
      content: `# ADR-001: Use Specboard to manage this project

- Status: accepted
- Date: ${ctx.date}

## Context

<!-- Why a decision was needed. -->
Work on ${ctx.name} is planned from requests, and the spec in \`spec/\` should stay the source of truth.

## Decision

Requests, tasks and spec changes are managed with Specboard. Spec changes are made only through
proposals that a person accepts; agents never edit \`spec/\` or \`board/\` directly.

## Consequences

<!-- What becomes easier or harder because of this decision. -->
Every accepted spec change is recorded in \`spec/changelog.md\`.
`,
    },
    {
      path: 'spec/changelog.md',
      content: `# Spec changelog

<!-- Dated log of every accepted spec change, newest first. Specboard adds one entry per
     accepted proposal, directly below this comment:
     ## YYYY-MM-DD — PROP-NNN: <title>
     Request: REQ-NNN <request title>
     - added|changed|deleted spec/<path> -->

## ${ctx.date} — Initial spec

- Created the spec skeleton with \`specboard init\`.
`,
    },
    { path: 'spec/_proposals/.gitkeep', content: '' },
    {
      path: '.specboard/setup.sh.example',
      content: `#!/usr/bin/env sh
# Example worktree setup script. Rename to .specboard/setup.sh to enable it.
# Specboard runs it inside each new task worktree, with SPECBOARD_SOURCE set to the
# path of your main checkout. Output appears in the task's log; a non-zero exit is
# shown as an error card.
#
# On Windows, .specboard/setup.ps1 is supported as well (run with PowerShell).
#
# set -e
# npm ci
# cp "$SPECBOARD_SOURCE/.env" .env
`,
    },
    {
      path: '.worktreeinclude.example',
      content: `# Example .worktreeinclude. Rename to .worktreeinclude to enable it.
# Gitignore-style patterns of ignored files to copy from your checkout into each
# new task worktree. .env* files are copied by default.
#
# .env.local
# config/secrets.json
# node_modules/
`,
    },
  ];
}

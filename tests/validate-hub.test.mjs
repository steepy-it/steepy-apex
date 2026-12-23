import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { dirname, join, relative } from 'node:path';
import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdtempSync,
  mkdirSync,
  readFileSync,
  renameSync,
  rmSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { collectViolations, main } from '../scripts/validate-hub.mjs';
import { scaffold } from '../scripts/new-surface.mjs';
import { applyProjectScaffold, planProjectScaffold } from '../scripts/project-scaffold.mjs';

const here = dirname(fileURLToPath(import.meta.url));
const fx = (n) => join(here, 'fixtures', n);
const templates = join(here, '..', 'templates');
const validator = join(here, '..', 'scripts', 'validate-hub.mjs');
const stopHook = join(here, '..', 'scripts', 'stop-hook.mjs');
const newSurfaceScript = join(here, '..', 'scripts', 'new-surface.mjs');

function runValidator(hub, timeout = 2_000, cwd) {
  return spawnSync(process.execPath, [validator, hub], { encoding: 'utf8', timeout, cwd });
}

function makeFifo(path) {
  const result = spawnSync('mkfifo', [path], { encoding: 'utf8' });
  assert.equal(result.status, 0, result.stderr);
}

function storageAliasesCase(directory) {
  const lower = join(directory, 'steepy-case-probe');
  mkdirSync(lower);
  try {
    const canonical = lstatSync(lower, { bigint: true });
    const alias = lstatSync(join(directory, 'STEEPY-CASE-PROBE'), { bigint: true });
    return canonical.dev === alias.dev && canonical.ino === alias.ino;
  } catch {
    return false;
  }
}

// Run main() while capturing what it writes to stdout/stderr, so we can assert on
// the user-facing message (not just the exit code) without spawning a subprocess.
function captureMain(argv) {
  const out = [];
  const err = [];
  const origLog = console.log;
  const origErr = console.error;
  const origWarn = console.warn;
  console.log = (...a) => out.push(a.join(' '));
  console.error = (...a) => err.push(a.join(' '));
  console.warn = (...a) => err.push(a.join(' '));
  let code;
  try {
    code = main(argv);
  } finally {
    console.log = origLog;
    console.error = origErr;
    console.warn = origWarn;
  }
  return { code, out: out.join('\n'), err: err.join('\n') };
}

function codeAnchorStandardHub(suffix, standardText, opts = {}) {
  const hub = mkdtempSync(join(tmpdir(), `steepy-anchor-${suffix}-`));
  mkdirSync(join(hub, '.apex', 'standards'), { recursive: true });
  writeFileSync(
    join(hub, '.apex', '_INDEX.md'),
    opts.indexText ?? '# Index\n\n- [Web](standards/web.md)\n',
  );
  writeFileSync(join(hub, '.apex', 'standards', 'web.md'), standardText);
  if (opts.packageText !== undefined) {
    writeFileSync(join(hub, 'package.json'), opts.packageText);
  }
  return hub;
}

function putPortable(hub, path, content) {
  mkdirSync(dirname(join(hub, path)), { recursive: true });
  writeFileSync(join(hub, path), content);
}

// Literal v1.0.0-v1.0.6 adapter renderings for the portable-demo triad that
// portableHub() writes, keyed by path: literals copied from the released v1.0.0
// templates, rendered once with `model: 'inherit'`.
const V1_0_PORTABLE_DEMO_ADAPTERS = {
  '.claude/agents/web-agent.md': [
    '---',
    'name: web-agent',
    'description: >-',
    '  Portable demo project.',
    'model: inherit',
    '---',
    '<!-- steepy:generated:web-agent-claude:v1 -->',
    '',
    '# web-agent',
    '',
    'You are the specialist agent for the `web` surface at `apps/web`.',
    '',
    'Run the `portable-demo-bootstrap` skill, then read `.apex/standards/web.md` before working on this surface. Follow that standard without copying its rules into this adapter.',
    '',
  ].join('\n'),
  '.codex/agents/web-agent.toml': [
    '# steepy:generated:web-agent-codex:v1',
    '# Project description: Portable demo project.',
    '# Surface path: apps/web',
    'name = "web-agent"',
    'description = "Specialist agent for web work."',
    'developer_instructions = """',
    'You are the web-agent specialist for the web surface.',
    '',
    'Run the `portable-demo-bootstrap` skill, then read `.apex/standards/web.md` before working on this surface. Follow that standard without copying its rules into this adapter.',
    '"""',
    '',
  ].join('\n'),
  '.opencode/agents/web-agent.md': [
    '---',
    'description: >-',
    '  Portable demo project.',
    'mode: subagent',
    'model: inherit',
    '---',
    '<!-- steepy:generated:web-agent-opencode:v1 -->',
    '',
    '# web-agent',
    '',
    'You are the specialist agent for the `web` surface at `apps/web`.',
    '',
    'Run the `portable-demo-bootstrap` skill, then read `.apex/standards/web.md` before working on this surface. Follow that standard without copying its rules into this adapter.',
    '',
  ].join('\n'),
};

// Literal v1.0.0-v1.0.6 adapter renderings for the unbound preparatory triad
// (projectName `project`, empty description), keyed by path: literals copied from
// the released v1.0.0 templates, rendered once with `model: 'inherit'`.
const V1_0_PREPARATORY_ADAPTERS = {
  '.claude/agents/web-agent.md': [
    '---',
    'name: web-agent',
    'description: >-',
    '  ',
    'model: inherit',
    '---',
    '<!-- steepy:generated:web-agent-claude:v1 -->',
    '',
    '# web-agent',
    '',
    'You are the specialist agent for the `web` surface at `apps/web`.',
    '',
    'Run the `project-bootstrap` skill, then read `.apex/standards/web.md` before working on this surface. Follow that standard without copying its rules into this adapter.',
    '',
  ].join('\n'),
  '.codex/agents/web-agent.toml': [
    '# steepy:generated:web-agent-codex:v1',
    '# Project description: ',
    '# Surface path: apps/web',
    'name = "web-agent"',
    'description = "Specialist agent for web work."',
    'developer_instructions = """',
    'You are the web-agent specialist for the web surface.',
    '',
    'Run the `project-bootstrap` skill, then read `.apex/standards/web.md` before working on this surface. Follow that standard without copying its rules into this adapter.',
    '"""',
    '',
  ].join('\n'),
  '.opencode/agents/web-agent.md': [
    '---',
    'description: >-',
    '  ',
    'mode: subagent',
    'model: inherit',
    '---',
    '<!-- steepy:generated:web-agent-opencode:v1 -->',
    '',
    '# web-agent',
    '',
    'You are the specialist agent for the `web` surface at `apps/web`.',
    '',
    'Run the `project-bootstrap` skill, then read `.apex/standards/web.md` before working on this surface. Follow that standard without copying its rules into this adapter.',
    '',
  ].join('\n'),
};

// Literal current adapter renderings for the portable-demo triad that portableHub()
// writes, keyed by path. Written out on purpose instead of rendered, so a template
// change shows up here as a customized adapter rather than passing silently.
const PORTABLE_DEMO_ADAPTERS = {
  '.claude/agents/web-agent.md': [
    '---',
    'name: web-agent',
    'description: >-',
    '  Specialist for the web surface. Use it for changes under apps/web.',
    'model: inherit',
    '---',
    '<!-- steepy:generated:web-agent-claude:v1 -->',
    '',
    '# web-agent',
    '',
    'You are the specialist agent for the `web` surface at `apps/web`.',
    '',
    'Run the `portable-demo-bootstrap` skill, then read the standard linked in the `web` row of the routing table in `.apex/_INDEX.md` before working on this surface. Follow that standard without copying its rules into this adapter.',
    '',
  ].join('\n'),
  '.codex/agents/web-agent.toml': [
    '# steepy:generated:web-agent-codex:v1',
    '# Project description: Portable demo project.',
    '# Surface path: apps/web',
    'name = "web-agent"',
    'description = "Specialist agent for web work."',
    'developer_instructions = """',
    'You are the web-agent specialist for the web surface.',
    '',
    'Run the `portable-demo-bootstrap` skill, then read the standard linked in the `web` row of the routing table in `.apex/_INDEX.md` before working on this surface. Follow that standard without copying its rules into this adapter.',
    '"""',
    '',
  ].join('\n'),
  '.opencode/agents/web-agent.md': [
    '---',
    'description: >-',
    '  Specialist for the web surface. Use it for changes under apps/web.',
    'mode: subagent',
    'model: inherit',
    '---',
    '<!-- steepy:generated:web-agent-opencode:v1 -->',
    '',
    '# web-agent',
    '',
    'You are the specialist agent for the `web` surface at `apps/web`.',
    '',
    'Run the `portable-demo-bootstrap` skill, then read the standard linked in the `web` row of the routing table in `.apex/_INDEX.md` before working on this surface. Follow that standard without copying its rules into this adapter.',
    '',
  ].join('\n'),
};

function portableHub() {
  const hub = mkdtempSync(join(tmpdir(), 'steepy-portable-v1-'));
  putPortable(hub, '.apex/_INDEX.md', [
    '# Index',
    '- [Web](standards/web.md)',
    '',
    '| Surface | Min docs | Specialist agent | Applicable skill |',
    '|---|---|---|---|',
    '| `web` | [standards/web.md](standards/web.md) | `web-agent` | — |',
    '',
  ].join('\n'));
  putPortable(hub, '.apex/standards/web.md', '# web — Technical Standard\n');
  putPortable(hub, 'AGENTS.md', [
    '<!-- steepy:managed:project-instructions:v1:start -->',
    '# portable-demo',
    '',
    'Portable demo project.',
    '',
    '## Development commands',
    '',
    '- `npm test`',
    '',
    '## Confirmed surfaces',
    '',
    '- `web` (`apps/web`) — `web-agent`',
    '',
    '## Project navigation',
    '',
    'For every task, use the `portable-demo-bootstrap` skill first. If that skill is unavailable, read `.apex/_INDEX.md` before making changes.',
    '<!-- steepy:managed:project-instructions:v1:end -->',
    '',
  ].join('\n'));
  putPortable(hub, 'CLAUDE.md', [
    '<!-- steepy:managed:claude-import:v1:start -->',
    '@AGENTS.md',
    '<!-- steepy:managed:claude-import:v1:end -->',
    '',
  ].join('\n'));
  putPortable(hub, '.agents/skills/portable-demo-bootstrap/SKILL.md', [
    '---',
    'name: portable-demo-bootstrap',
    'description: Project entry point for portable-demo. Loads the root instructions and routes work through the governed hub.',
    'user-invocable: true',
    '---',
    '<!-- steepy:generated:portable-demo-bootstrap:v1 -->',
    '',
    '# portable-demo bootstrap',
    '',
    'Use this skill before working on the project.',
    '',
    '## Procedure',
    '',
    '1. Read `AGENTS.md` in full for the project overview, development commands, and confirmed surfaces.',
    '2. Read `.apex/_INDEX.md` in full for the routing table and semantic knowledge map.',
    '3. Match the task to the owning surface and read only the minimum documents named by its routing row.',
    '4. State the owning surface and specialist agent before changing files.',
    '5. When a Steepy workflow is needed, invoke it by its semantic skill name as listed in `.apex/_INDEX.md`.',
    '6. Run the owning surface\'s test command and the hub coherence gate before reporting completion.',
    '',
    '## Work-artifact boundary',
    '',
    'Do not ordinarily enumerate, search, or read under `.apex/work/**`.',
    '',
    'A workflow phase may consume only the exact work inputs named by an accepted handoff. A pathless workflow invocation may perform only bounded workflow-header recovery discovery. Exact paths or a broader work-area scope are permitted only when the user explicitly delimits them. This applies transitively to child agents: only the phase orchestrator interprets a handoff.',
    '',
  ].join('\n'));
  putPortable(hub, '.claude/skills/portable-demo-bootstrap/SKILL.md', [
    '---',
    'name: portable-demo-bootstrap',
    'description: Claude adapter for the canonical portable-demo project bootstrap.',
    'user-invocable: true',
    '---',
    '<!-- steepy:generated:portable-demo-bootstrap-stub:v1 -->',
    '',
    'Read `.agents/skills/portable-demo-bootstrap/SKILL.md` in full and execute that canonical bootstrap exactly.',
    '',
  ].join('\n'));
  for (const [path, content] of Object.entries(PORTABLE_DEMO_ADAPTERS)) {
    putPortable(hub, path, content);
  }
  return hub;
}

function preparatoryHub() {
  const hub = mkdtempSync(join(tmpdir(), 'steepy-portable-preparatory-'));
  mkdirSync(join(hub, '.apex'), { recursive: true });
  mkdirSync(join(hub, 'apps', 'web'), { recursive: true });
  const { row } = scaffold({
    name: 'web',
    surfacePath: 'apps/web',
    agent: 'web-agent',
    hubRoot: hub,
    templatesDir: templates,
    testCmd: 'npm test',
  });
  putPortable(hub, '.apex/_INDEX.md', [
    '<!-- steepy-hub-version: 1 -->',
    '# Index',
    '- [Web](standards/web.md)',
    '',
    '| Surface | Min docs | Specialist agent | Applicable skill |',
    '|---|---|---|---|',
    row,
    '',
  ].join('\n'));
  return hub;
}

function modularPreparatoryHub() {
  const hub = mkdtempSync(join(tmpdir(), 'steepy-portable-modular-preparatory-'));
  mkdirSync(join(hub, 'apps', 'web'), { recursive: true });
  const corePath = '.apex/standards/web/web-core.md';
  putPortable(hub, corePath, [
    '# web — Surface Core',
    '',
    '> Owning path: `apps/web`. Read this before editing `apps/web`.',
    '',
    '## Scope',
    '- Owns: web.',
    '',
  ].join('\n'));
  const repaired = scaffold({
    name: 'web',
    surfacePath: 'apps/web',
    agent: 'web-agent',
    hubRoot: hub,
    templatesDir: templates,
    testCmd: 'npm test',
    repair: true,
  });
  assert.equal(repaired.standardPath, join(hub, corePath));
  assert.ok(repaired.preserved.includes('standard'));
  putPortable(hub, '.apex/_INDEX.md', [
    '<!-- steepy-hub-version: 1 -->',
    '# Index',
    '- [Web core](standards/web/web-core.md)',
    '',
    '| Surface | Min docs | Specialist agent | Applicable skill |',
    '|---|---|---|---|',
    '| `web` | [standards/web/web-core.md](standards/web/web-core.md) | `web-agent` | — |',
    '',
  ].join('\n'));
  return hub;
}

function portableErrors(hub) {
  return collectViolations(hub).filter((item) => item.level === 'error');
}

// Replaces the first `from` with `to`, and throws when `from` is absent, so an
// adapter mutation can never silently leave the bytes unchanged.
function mustReplace(text, from, to) {
  if (!text.includes(from)) throw new Error(`mustReplace: ${JSON.stringify(from)} is absent`);
  return text.replace(from, to);
}

test('good hub: zero error-level violations', () => {
  const v = collectViolations(fx('good-hub')).filter((x) => x.level === 'error');
  assert.deepEqual(v, []);
});

test('portable v1: a complete canonical hub is valid', () => {
  const violations = collectViolations(portableHub());
  assert.deepEqual(violations.filter((item) => item.level === 'error'), [], JSON.stringify(violations));
  assert.equal(violations.some((item) => /portable-v1: unmarked/i.test(item.msg)), false);
});

test('portable v1: an exact complete new-surface preparatory triad remains compatible before project binding', () => {
  const hub = preparatoryHub();
  assert.deepEqual(portableErrors(hub), []);
  assert.equal(captureMain([hub]).code, 0);
});

test('portable v1: one exact preparatory triad cannot mask a wholly absent routed triad', () => {
  const hub = preparatoryHub();
  putPortable(hub, '.apex/standards/api.md', [
    '# api — Technical Standard',
    '',
    '> Owning surface: `apps/api`.',
    '',
  ].join('\n'));
  putPortable(hub, '.apex/_INDEX.md',
    readFileSync(join(hub, '.apex/_INDEX.md'), 'utf8')
      .replace('- [Web](standards/web.md)', [
        '- [Web](standards/web.md)',
        '- [API](standards/api.md)',
      ].join('\n'))
      .replace('| `web` | [standards/web.md](standards/web.md) | `web-agent` | — |', [
        '| `web` | [standards/web.md](standards/web.md) | `web-agent` | — |',
        '| `api` | [standards/api.md](standards/api.md) | `api-agent` | — |',
      ].join('\n')));

  const messages = portableErrors(hub).map(({ msg }) => msg).join('\n');
  assert.match(messages, /portable-v1:.*api-agent.*claude.*missing/i);
  assert.match(messages, /portable-v1:.*api-agent.*codex.*missing/i);
  assert.match(messages, /portable-v1:.*api-agent.*opencode.*missing/i);
  assert.equal(captureMain(['--quiet', hub]).code, 1);
});

test('portable v1: one-member and two-member preparatory placeholder sets fail closed', () => {
  for (const [label, remove] of [
    ['one-member', ['.codex/agents/web-agent.toml', '.opencode/agents/web-agent.md']],
    ['two-member', ['.opencode/agents/web-agent.md']],
  ]) {
    const hub = preparatoryHub();
    for (const path of remove) unlinkSync(join(hub, path));
    const errors = portableErrors(hub);
    assert.ok(errors.length > 0, `${label}: ${JSON.stringify(errors)}`);
    assert.match(errors.map(({ msg }) => msg).join('\n'), /portable-v1:.*missing/i, label);
    const quiet = captureMain(['--quiet', hub]);
    assert.equal(quiet.code, 1, label);
    assert.match(quiet.err, /violation/i, label);
  }
});

test('portable v1: invalid preparatory versions, markers, bodies, targets, identities, and mixed triads fail', () => {
  const cases = [
    ['unknown-version', (hub) => putPortable(
      hub,
      '.codex/agents/web-agent.toml',
      mustReplace(readFileSync(join(hub, '.codex/agents/web-agent.toml'), 'utf8'), ':v1', ':v2'),
    )],
    ['malformed-marker', (hub) => putPortable(
      hub,
      '.claude/agents/web-agent.md',
      `${readFileSync(join(hub, '.claude/agents/web-agent.md'), 'utf8')}<!-- steepy:generated:web-agent-claude:v1 -->\n`,
    )],
    ['customized-body', (hub) => putPortable(
      hub,
      '.opencode/agents/web-agent.md',
      mustReplace(readFileSync(join(hub, '.opencode/agents/web-agent.md'), 'utf8'), 'mode: subagent', 'mode: primary'),
    )],
    ['wrong-target', (hub) => renameSync(
      join(hub, '.codex/agents/web-agent.toml'),
      join(hub, '.codex/agents/relocated.toml'),
    )],
    ['identity-mismatch', (hub) => putPortable(
      hub,
      '.codex/agents/web-agent.toml',
      mustReplace(readFileSync(join(hub, '.codex/agents/web-agent.toml'), 'utf8'),
        'web-agent-codex:v1', 'api-agent-codex:v1'),
    )],
    ['wrong-route', (hub) => putPortable(
      hub,
      '.claude/agents/web-agent.md',
      mustReplace(readFileSync(join(hub, '.claude/agents/web-agent.md'), 'utf8'),
        'the `web` row', 'the `api` row'),
    )],
    ['mixed-project-bound', (hub) => putPortable(
      hub,
      '.opencode/agents/web-agent.md',
      mustReplace(readFileSync(join(hub, '.opencode/agents/web-agent.md'), 'utf8'),
        '`project-bootstrap`', '`portable-demo-bootstrap`'),
    )],
  ];

  for (const [label, mutate] of cases) {
    const hub = preparatoryHub();
    mutate(hub);
    const errors = portableErrors(hub);
    assert.ok(errors.length > 0, `${label} fell through to exit 0`);
    assert.equal(captureMain([hub]).code, 1, label);
    assert.equal(collectViolations(hub).some((item) => /portable-v1: unmarked/i.test(item.msg)), false, label);
  }
});

test('portable v1: a copied adapter outside agents exposes duplicate and wrong-target provenance', () => {
  const hub = preparatoryHub();
  const canonical = '.codex/agents/web-agent.toml';
  const relocated = '.codex/relocated/web-agent.toml';
  putPortable(hub, relocated, readFileSync(join(hub, canonical), 'utf8'));

  const messages = portableErrors(hub).map(({ msg }) => msg).join('\n');
  assert.match(messages, /portable-v1:.*web-agent-codex.*duplicate provenance/i);
  assert.match(messages, /portable-v1:.*web-agent-codex.*wrong target.*\.codex\/relocated\/web-agent\.toml/i);
  assert.equal(captureMain(['--quiet', hub]).code, 1);
});

test('portable v1: an adapter moved outside agents stays missing at canonical and wrong at relocated target', () => {
  const hub = preparatoryHub();
  const canonical = '.codex/agents/web-agent.toml';
  const relocated = '.codex/relocated/web-agent.toml';
  mkdirSync(dirname(join(hub, relocated)), { recursive: true });
  renameSync(join(hub, canonical), join(hub, relocated));

  const messages = portableErrors(hub).map(({ msg }) => msg).join('\n');
  assert.match(messages, /portable-v1:.*web-agent codex adapter is missing.*\.codex\/agents\/web-agent\.toml/i);
  assert.match(messages, /portable-v1:.*web-agent-codex.*wrong target.*\.codex\/relocated\/web-agent\.toml/i);
  assert.equal(captureMain(['--quiet', hub]).code, 1);
});

test('portable v1: a canonical project artifact closes validation over unresolved preparatory adapters', () => {
  const hub = preparatoryHub();
  const canonical = portableHub();
  putPortable(hub, 'AGENTS.md', readFileSync(join(canonical, 'AGENTS.md'), 'utf8'));

  const messages = portableErrors(hub).map(({ msg }) => msg).join('\n');
  assert.match(messages, /portable-v1:.*web-agent.*claude.*customized/i);
  assert.match(messages, /portable-v1:.*web-agent.*codex.*customized/i);
  assert.match(messages, /portable-v1:.*web-agent.*opencode.*customized/i);
  assert.equal(captureMain([hub]).code, 1);
});

test('portable v1: Task 5 modular-core repair triads are exact only while complete and unbound', () => {
  const exact = modularPreparatoryHub();
  assert.deepEqual(portableErrors(exact), []);
  assert.equal(captureMain([exact]).code, 0);

  for (const adapter of ['claude', 'codex', 'opencode']) {
    const extension = adapter === 'codex' ? 'toml' : 'md';
    const path = `.${adapter}/agents/web-agent.${extension}`;

    const removed = modularPreparatoryHub();
    unlinkSync(join(removed, path));
    assert.ok(portableErrors(removed).length > 0, `${adapter} removal fell through`);
    assert.equal(captureMain([removed]).code, 1, `${adapter} removal`);

    const mutated = modularPreparatoryHub();
    const original = readFileSync(join(mutated, path), 'utf8');
    const mutation = adapter === 'codex'
      ? original.replace('description = "Specialist', 'description = "Changed')
      : original.replace('model', 'changed-model');
    assert.notEqual(mutation, original, `${adapter} fixture mutation must change bytes`);
    putPortable(
      mutated,
      path,
      mutation,
    );
    assert.ok(portableErrors(mutated).length > 0, `${adapter} mutation fell through`);
    assert.equal(captureMain([mutated]).code, 1, `${adapter} mutation`);
  }

  const activated = modularPreparatoryHub();
  const canonical = portableHub();
  putPortable(activated, 'AGENTS.md', readFileSync(join(canonical, 'AGENTS.md'), 'utf8'));
  const messages = portableErrors(activated).map(({ msg }) => msg).join('\n');
  assert.match(messages, /portable-v1:.*web-agent.*claude.*customized/i);
  assert.match(messages, /portable-v1:.*web-agent.*codex.*customized/i);
  assert.match(messages, /portable-v1:.*web-agent.*opencode.*customized/i);
  assert.equal(captureMain([activated]).code, 1);
});

test('portable v1: a full project still fails a modular route even though adapters name only the routing row', () => {
  const hub = mkdtempSync(join(tmpdir(), 'steepy-portable-active-modular-'));
  putPortable(hub, '.apex/standards/web/web-core.md', [
    '# web — Surface Core',
    '',
    '> Owning path: `apps/web`. Read this before editing `apps/web`.',
    '',
    '## Scope',
    '- Owns: web.',
    '',
  ].join('\n'));
  putPortable(hub, '.apex/_INDEX.md', [
    '<!-- steepy-hub-version: 1 -->',
    '# Index',
    '- [Web core](standards/web/web-core.md)',
    '',
    '| Surface | Min docs | Specialist agent | Applicable skill |',
    '|---|---|---|---|',
    '| `web` | [standards/web/web-core.md](standards/web/web-core.md) | `web-agent` | — |',
    '',
  ].join('\n'));
  const plan = planProjectScaffold({
    hubRoot: hub,
    templatesDir: templates,
    model: {
      projectName: 'portable-demo',
      description: 'Portable demo project.',
      devCommands: ['npm test'],
      surfaces: [{ name: 'web', path: 'apps/web', agent: 'web-agent', testCmd: 'npm test' }],
      resolutions: {},
    },
  });
  applyProjectScaffold({ hubRoot: hub, plan });

  assert.equal(existsSync(join(hub, '.apex/standards/web.md')), false);
  const claudeAdapter = readFileSync(join(hub, '.claude/agents/web-agent.md'), 'utf8');
  assert.doesNotMatch(claudeAdapter, /\.apex\/standards\//);
  assert.match(
    claudeAdapter,
    /read the standard linked in the `web` row of the routing table in `\.apex\/_INDEX\.md`/,
  );
  const messages = portableErrors(hub).map(({ msg }) => msg).join('\n');
  assert.match(messages, /portable-v1: standard\/producer mismatch for surface 'web'/);
  assert.equal(captureMain(['--quiet', hub]).code, 1);
});

// Error text for one untouched v1.0.0-v1.0.6 web-agent adapter in a bound hub.
function customizedError(adapter, path) {
  return { level: 'error', msg: `portable-v1: web-agent ${adapter} adapter at ${path} is customized` };
}

const WEB_AGENT_CUSTOMIZED_ERRORS = [
  customizedError('claude', '.claude/agents/web-agent.md'),
  customizedError('codex', '.codex/agents/web-agent.toml'),
  customizedError('opencode', '.opencode/agents/web-agent.md'),
];

function portableEntries(violations) {
  return violations.filter(({ msg }) => msg.startsWith('portable-v1:'));
}

function putAdapters(hub, adapters) {
  for (const [path, content] of Object.entries(adapters)) putPortable(hub, path, content);
}

test('portable v1: untouched v1.0 adapters in a bound hub are a customized error', () => {
  const hub = portableHub();
  try {
    // GC12: write the v1.0 literals explicitly instead of relying on portableHub().
    putAdapters(hub, V1_0_PORTABLE_DEMO_ADAPTERS);
    assert.deepEqual(portableEntries(collectViolations(hub)), WEB_AGENT_CUSTOMIZED_ERRORS);
  } finally {
    rmSync(hub, { recursive: true, force: true });
  }
});

test('portable v1: any byte beyond a bound v1.0 adapter stays customized', () => {
  const path = '.claude/agents/web-agent.md';
  const rendering = V1_0_PORTABLE_DEMO_ADAPTERS[path];
  const cases = [
    ['one extra trailing newline', `${rendering}\n`],
    ['one doubled inner space', rendering.replace('You are the specialist', 'You are  the specialist')],
    ['CRLF line endings', rendering.replaceAll('\n', '\r\n')],
  ];
  const hub = portableHub();
  try {
    putAdapters(hub, V1_0_PORTABLE_DEMO_ADAPTERS);
    for (const [name, observed] of cases) {
      assert.notEqual(observed, rendering, name);
      putPortable(hub, path, observed);
      assert.deepEqual(portableEntries(collectViolations(hub)), [
        {
          level: 'error',
          msg: 'portable-v1: web-agent claude adapter at .claude/agents/web-agent.md is customized',
        },
        ...WEB_AGENT_CUSTOMIZED_ERRORS.slice(1),
      ], name);
    }
  } finally {
    rmSync(hub, { recursive: true, force: true });
  }
});

test('portable v1: an untouched v1.0 preparatory triad closes validation', () => {
  const hub = preparatoryHub();
  try {
    putAdapters(hub, V1_0_PREPARATORY_ADAPTERS);
    const violations = collectViolations(hub);
    assert.ok(
      violations.some(({ level, msg }) => level === 'error' && msg === 'portable-v1: project instructions at AGENTS.md are missing'),
      JSON.stringify(violations),
    );
    assert.equal(violations.some(({ level }) => level === 'warn'), false, JSON.stringify(violations));
  } finally {
    rmSync(hub, { recursive: true, force: true });
  }
});

test('portable v1: a drifted v1.0 preparatory adapter closes validation', () => {
  const path = '.claude/agents/web-agent.md';
  const drifted = V1_0_PREPARATORY_ADAPTERS[path].replace('You are the specialist', 'You are  the specialist');
  assert.notEqual(drifted, V1_0_PREPARATORY_ADAPTERS[path]);
  const hub = preparatoryHub();
  try {
    putAdapters(hub, V1_0_PREPARATORY_ADAPTERS);
    putPortable(hub, path, drifted);
    const errors = collectViolations(hub).filter((item) => item.level === 'error');
    assert.ok(errors.length > 0, 'a drifted preparatory adapter fell through');
    assert.ok(
      errors.some(({ msg }) => msg === 'portable-v1: project instructions at AGENTS.md are missing'),
      JSON.stringify(errors),
    );
  } finally {
    rmSync(hub, { recursive: true, force: true });
  }
});

// Reverse direction against the real engine and the packaged templates (no seam):
// an untouched v1.0.0-v1.0.6 adapter is customized, so the hub fails and the Stop hook blocks.
test('portable v1: untouched v1.0 adapters error under the real templates, fail quiet, and block the Stop hook', () => {
  const hub = portableHub();
  try {
    putAdapters(hub, V1_0_PORTABLE_DEMO_ADAPTERS);
    mkdirSync(join(hub, 'apps', 'web'), { recursive: true });
    const violations = collectViolations(hub);
    assert.deepEqual(violations.filter((item) => item.level === 'error'), WEB_AGENT_CUSTOMIZED_ERRORS);
    assert.deepEqual(violations.filter((item) => item.level === 'warn'), []);

    assert.equal(captureMain([hub]).code, 1);
    assert.equal(captureMain([hub, '--quiet']).code, 1);

    const hook = spawnSync(process.execPath, [stopHook, hub], { encoding: 'utf8', input: '{}' });
    assert.equal(hook.status, 0, hook.stderr);
    assert.equal(JSON.parse(hook.stdout).decision, 'block');
  } finally {
    rmSync(hub, { recursive: true, force: true });
  }
});

test('portable v1: a drifted bound v1.0 adapter errors under the real templates, fails quiet, and blocks the Stop hook', () => {
  const path = '.claude/agents/web-agent.md';
  const rendering = V1_0_PORTABLE_DEMO_ADAPTERS[path];
  const cases = [
    ['one extra trailing newline', `${rendering}\n`],
    ['one doubled inner space', mustReplace(rendering, 'You are the specialist', 'You are  the specialist')],
    ['CRLF line endings', rendering.replaceAll('\n', '\r\n')],
  ];
  for (const [name, observed] of cases) {
    const hub = portableHub();
    try {
      putAdapters(hub, V1_0_PORTABLE_DEMO_ADAPTERS);
      assert.notEqual(observed, rendering, name);
      putPortable(hub, path, observed);
      const errors = portableErrors(hub).map(({ msg }) => msg);
      assert.ok(
        errors.includes('portable-v1: web-agent claude adapter at .claude/agents/web-agent.md is customized'),
        `${name}: ${JSON.stringify(errors)}`,
      );
      assert.equal(captureMain([hub, '--quiet']).code, 1, name);
      const hook = spawnSync(process.execPath, [stopHook, hub], { encoding: 'utf8', input: '{}' });
      assert.equal(hook.status, 0, name);
      assert.equal(JSON.parse(hook.stdout).decision, 'block', name);
    } finally {
      rmSync(hub, { recursive: true, force: true });
    }
  }
});

test('portable v1: an untouched v1.0 preparatory triad exits 1 under the real templates', () => {
  const hub = preparatoryHub();
  try {
    putAdapters(hub, V1_0_PREPARATORY_ADAPTERS);
    const result = runValidator(hub);
    assert.equal(result.status, 1, result.stderr);
    assert.match(result.stderr, /portable-v1: project instructions at AGENTS\.md are missing/);
    assert.doesNotMatch(result.stderr, /warn:/);
  } finally {
    rmSync(hub, { recursive: true, force: true });
  }
});

test('portable v1: new-surface --repair stops on the customized conflict for an untouched v1.0 preparatory triad', () => {
  const library = preparatoryHub();
  const cli = preparatoryHub();
  const surface = { name: 'web', surfacePath: 'apps/web', agent: 'web-agent', templatesDir: templates, testCmd: 'npm test' };
  try {
    putAdapters(library, V1_0_PREPARATORY_ADAPTERS);
    assert.throws(
      () => scaffold({ ...surface, hubRoot: library, repair: true }),
      /specialist scaffold conflicts: v1:web-agent-claude:customized/,
    );

    putAdapters(cli, V1_0_PREPARATORY_ADAPTERS);
    const indexBefore = readFileSync(join(cli, '.apex', '_INDEX.md'), 'utf8');
    const run = spawnSync(process.execPath, [
      newSurfaceScript, '--name', 'web', '--path', 'apps/web', '--agent', 'web-agent',
      '--test', 'npm test', '--hub', cli, '--repair',
    ], { encoding: 'utf8' });
    assert.equal(run.status, 1, run.stderr);
    assert.match(run.stderr, /specialist scaffold conflicts: .*v1:web-agent-claude:customized.*choices: replace, abort/);
    assert.equal(run.stdout, '');
    for (const [path, content] of Object.entries(V1_0_PREPARATORY_ADAPTERS)) {
      assert.equal(readFileSync(join(cli, path), 'utf8'), content, path);
    }
    assert.equal(readFileSync(join(cli, '.apex', '_INDEX.md'), 'utf8'), indexBefore);
  } finally {
    rmSync(library, { recursive: true, force: true });
    rmSync(cli, { recursive: true, force: true });
  }
});

test('portable v1: managed root blocks require producer placement and accept producer-preserved content', () => {
  const preserved = portableHub();
  putPortable(preserved, 'AGENTS.md', '# User-owned AGENTS instructions\n');
  putPortable(preserved, 'CLAUDE.md', '# User-owned Claude instructions\n');
  applyProjectScaffold({
    hubRoot: preserved,
    plan: planProjectScaffold({
      hubRoot: preserved,
      templatesDir: templates,
      model: {
        projectName: 'portable-demo',
        description: 'Portable demo project.',
        devCommands: ['npm test'],
        surfaces: [{ name: 'web', path: 'apps/web', agent: 'web-agent', testCmd: 'npm test' }],
        resolutions: {},
      },
    }),
  });
  assert.match(
    readFileSync(join(preserved, 'AGENTS.md'), 'utf8'),
    /^# User-owned AGENTS instructions\n\n<!-- steepy:managed:project-instructions:v1:start -->/u,
  );
  assert.match(
    readFileSync(join(preserved, 'CLAUDE.md'), 'utf8'),
    /^# User-owned Claude instructions\n\n<!-- steepy:managed:claude-import:v1:start -->/u,
  );
  assert.deepEqual(portableErrors(preserved), []);

  for (const [path, label] of [
    ['AGENTS.md', 'project instructions'],
    ['CLAUDE.md', 'CLAUDE.md managed import'],
  ]) {
    for (const [position, relocate] of [
      ['before', (content) => `# Misplaced user content\n${content}`],
      ['after', (content) => `${content}# Misplaced user content\n`],
    ]) {
      const hub = portableHub();
      putPortable(hub, path, relocate(readFileSync(join(hub, path), 'utf8')));
      const messages = portableErrors(hub).map(({ msg }) => msg).join('\n');
      assert.match(messages, new RegExp(`portable-v1:.*${label}.*position`, 'i'), `${path} ${position}`);
      assert.equal(captureMain(['--quiet', hub]).code, 1, `${path} ${position}`);
    }
  }
});

test('portable v1: a stamped Claude-only hub is rejected by both normal and quiet validation', () => {
  const hub = mkdtempSync(join(tmpdir(), 'steepy-portable-unmarked-'));
  putPortable(hub, '.apex/_INDEX.md', [
    '<!-- steepy-hub-version: 1 -->',
    '# Index',
    '- [Web](standards/web.md)',
    '| Surface | Docs | Agent | Skill |',
    '|---|---|---|---|',
    '| `web` | [standards/web.md](standards/web.md) | `web-agent` | — |',
  ].join('\n'));
  putPortable(hub, '.apex/standards/web.md', '# web\n');
  putPortable(hub, '.claude/agents/web-agent.md', '# unmarked web agent\n');

  const violations = collectViolations(hub);
  assert.ok(violations.some((item) => item.level === 'error' && /unsupported project artifacts/i.test(item.msg)));
  assert.equal(captureMain([hub]).code, 1);
  assert.equal(captureMain(['--quiet', hub]).code, 1);
});

test('portable v1: any v1 fragment closes validation and missing canonicals cannot fall back to unmarked', () => {
  const hub = mkdtempSync(join(tmpdir(), 'steepy-portable-partial-'));
  putPortable(hub, '.apex/_INDEX.md', [
    '# Index',
    '- [Web](standards/web.md)',
    '| Surface | Docs | Agent | Skill |',
    '|---|---|---|---|',
    '| `web` | [standards/web.md](standards/web.md) | `web-agent` | — |',
  ].join('\n'));
  putPortable(hub, '.apex/standards/web.md', '# web\n');
  putPortable(hub, '.claude/agents/web-agent.md', '# unmarked web agent\n');
  putPortable(hub, 'AGENTS.md', [
    '<!-- steepy:managed:project-instructions:v1:start -->',
    '# incomplete',
    '<!-- steepy:managed:project-instructions:v1:end -->',
  ].join('\n'));

  const messages = collectViolations(hub).filter((item) => item.level === 'error').map((item) => item.msg).join('\n');
  assert.match(messages, /portable-v1:.*project instructions.*customized/i);
  assert.match(messages, /portable-v1:.*CLAUDE\.md.*missing/i);
  assert.match(messages, /portable-v1:.*canonical bootstrap.*missing/i);
  assert.match(messages, /portable-v1:.*web-agent.*codex.*missing/i);
  assert.match(messages, /portable-v1:.*web-agent.*opencode.*missing/i);
  assert.match(messages, /portable-v1:.*web-agent.*claude.*customized/i);
  assert.equal(captureMain([hub]).code, 1);
});

test('portable v1: routing, standard, and adapter identities are a coherent bijection', () => {
  const mismatch = portableHub();
  putPortable(mismatch, '.codex/agents/web-agent.toml',
    mustReplace(readFileSync(join(mismatch, '.codex/agents/web-agent.toml'), 'utf8'),
      'web-agent-codex:v1', 'api-agent-codex:v1'));
  putPortable(mismatch, '.opencode/agents/web-agent.md',
    mustReplace(readFileSync(join(mismatch, '.opencode/agents/web-agent.md'), 'utf8'),
      'the `web` row', 'the `api` row'));
  const mismatchMessages = collectViolations(mismatch).map((item) => item.msg).join('\n');
  assert.match(mismatchMessages, /portable-v1:.*codex.*surface-mismatch/i);
  assert.match(mismatchMessages, /portable-v1:.*opencode.*customized|portable-v1:.*standard.*mismatch/i);

  const collision = portableHub();
  putPortable(collision, '.apex/_INDEX.md',
    readFileSync(join(collision, '.apex/_INDEX.md'), 'utf8')
      .replace('| `web` | [standards/web.md](standards/web.md) | `web-agent` | — |', [
        '| `web` | [standards/web.md](standards/web.md) | `web-agent` | — |',
        '| `api` | [standards/web.md](standards/web.md) | `web-agent` | — |',
      ].join('\n')));
  const collisionMessages = collectViolations(collision).map((item) => item.msg).join('\n');
  assert.match(collisionMessages, /portable-v1:.*collision/i);
});

test('portable v1: malformed, unknown-version, duplicate, orphan, and customized artifacts are errors', () => {
  const hub = portableHub();
  putPortable(hub, 'AGENTS.md',
    `${readFileSync(join(hub, 'AGENTS.md'), 'utf8')}<!-- steepy:managed:project-instructions:v1:start -->\n`);
  putPortable(hub, '.codex/agents/web-agent.toml',
    mustReplace(readFileSync(join(hub, '.codex/agents/web-agent.toml'), 'utf8'), ':v1', ':v2'));
  putPortable(hub, '.claude/agents/web-agent.md',
    mustReplace(readFileSync(join(hub, '.claude/agents/web-agent.md'), 'utf8'),
      'Use it for changes under apps/web.', 'Customized description.'));
  putPortable(hub, '.opencode/agents/ghost-agent.md', '<!-- steepy:generated:ghost-agent-opencode:v1 -->\n');

  const messages = collectViolations(hub).filter((item) => item.level === 'error').map((item) => item.msg).join('\n');
  assert.match(messages, /portable-v1:.*project instructions.*duplicate/i);
  assert.match(messages, /portable-v1:.*codex.*unknown-version/i);
  assert.match(messages, /portable-v1:.*claude.*customized/i);
  assert.match(messages, /portable-v1:.*ghost-agent.*orphan/i);
});

test('uninitialized repo (no .apex/ hub): zero violations, hook stays silent', () => {
  // A repo that never ran init has no .apex/ directory at all. The Stop hook
  // runs validate-hub on every Stop in every project, so an absent hub must be a
  // no-op (exit 0), NOT a "missing _INDEX.md" error. An empty .apex/ that exists but
  // lacks _INDEX.md is still a genuine error (the repo opted into steepy).
  const repo = mkdtempSync(join(tmpdir(), 'steepy-uninit-'));
  assert.deepEqual(collectViolations(repo), []);

  const optedIn = mkdtempSync(join(tmpdir(), 'steepy-broken-'));
  mkdirSync(join(optedIn, '.apex'), { recursive: true });
  const broken = collectViolations(optedIn);
  assert.equal(broken.length, 1);
  assert.match(broken[0].msg, /missing _INDEX\.md/);
});

test('stable reads reject an external root-index symlink without consuming its sentinel bytes', () => {
  const hub = mkdtempSync(join(tmpdir(), 'steepy-index-symlink-'));
  const external = mkdtempSync(join(tmpdir(), 'steepy-index-external-'));
  mkdirSync(join(hub, '.apex'));
  const sentinel = 'EXTERNAL_INDEX_SENTINEL_MUST_NOT_BE_READ';
  writeFileSync(join(external, '_INDEX.md'), `# ${sentinel}\n`);
  symlinkSync(join(external, '_INDEX.md'), join(hub, '.apex', '_INDEX.md'));

  const result = runValidator(hub);
  assert.equal(result.status, 1, result.stderr);
  assert.doesNotMatch(`${result.stdout}\n${result.stderr}`, new RegExp(sentinel));
  assert.match(result.stderr, /stable-read: \.apex\/_INDEX\.md is symlink/i);
});

test('external .apex mount preserves portable validation and repository-relative links', () => {
  for (const relativeLink of [false, true]) {
    const hub = portableHub();
    const external = mkdtempSync(join(tmpdir(), 'steepy-external-apex-'));
    try {
      const baseline = collectViolations(hub);
      renameSync(join(hub, '.apex'), join(external, 'hub'));
      symlinkSync(relativeLink ? relative(hub, join(external, 'hub')) : join(external, 'hub'), join(hub, '.apex'), 'dir');
      assert.deepEqual(collectViolations(hub), baseline);
      assert.equal(runValidator(hub).status, 0);
      writeFileSync(join(external, 'hub', 'extra.md'), '# Extra\n- [Root](../AGENTS.md)\n');
      const index = join(external, 'hub', '_INDEX.md');
      writeFileSync(index, readFileSync(index, 'utf8') + '\n- [Extra](extra.md)\n');
      mkdirSync(join(external, 'hub', 'work'), { recursive: true });
      writeFileSync(join(external, 'hub', 'work', 'ignored.md'), '[Missing](missing.md)\n');
      assert.deepEqual(collectViolations(hub), baseline);
      writeFileSync(join(external, 'hub', 'orphan.md'), '# Orphan\n');
      assert.match(collectViolations(hub).map(v => v.msg).join('\n'), /anti-orphan: .apex\/orphan.md/);
      writeFileSync(index, readFileSync(index, 'utf8') + '\n- [Work](work/ignored.md)\n');
      assert.match(collectViolations(hub).map(v => v.msg).join('\n'), /stable docs must not link into .apex\/work/);
      symlinkSync(join(external, 'hub', 'work'), join(external, 'hub', 'alias'), 'dir');
      assert.match(collectViolations(hub).map(v => v.msg).join('\n'), /stable-read: .apex\/alias is symlink/);
      symlinkSync(join(hub, 'AGENTS.md'), join(external, 'hub', 'nested.md'));
      assert.match(collectViolations(hub).map(v => v.msg).join('\n'), /stable-read: .apex\/nested.md is symlink/);
    } finally {
      rmSync(hub, { recursive: true, force: true });
      rmSync(external, { recursive: true, force: true });
    }
  }
});

test('invalid .apex mounts are errors rather than absent hubs', () => {
  for (const kind of ['dangling', 'file', 'loop']) {
    const hub = mkdtempSync(join(tmpdir(), 'steepy-invalid-apex-'));
    try {
      const target = join(hub, 'target');
      if (kind === 'file') writeFileSync(target, '# Not a directory\n');
      symlinkSync(kind === 'loop' ? '.apex' : target, join(hub, '.apex'));
      const result = runValidator(hub);
      assert.equal(result.status, 1, result.stderr);
      assert.match(result.stderr, /stable-read: .apex/);
    } finally {
      rmSync(hub, { recursive: true, force: true });
    }
  }
});

test('hub-root admission refuses a direct root symlink before external index bytes are consumed', () => {
  const parent = mkdtempSync(join(tmpdir(), 'steepy-root-direct-link-'));
  const external = mkdtempSync(join(tmpdir(), 'steepy-root-direct-external-'));
  mkdirSync(join(external, '.apex'));
  const sentinel = 'DIRECT_ROOT_LINK_SENTINEL_MUST_NOT_BE_READ.md';
  writeFileSync(join(external, '.apex', '_INDEX.md'), `# Index\n- [sentinel](${sentinel})\n`);
  const alias = join(parent, 'root-alias');
  symlinkSync(external, alias, 'dir');

  const result = runValidator(alias);
  assert.equal(result.status, 1, result.stderr);
  assert.match(result.stderr, /stable-read: hub root is symlink/i);
  assert.doesNotMatch(`${result.stdout}\n${result.stderr}`, new RegExp(sentinel));
});

test('hub-root admission rejects parent traversal before alias and file components are normalized away', () => {
  for (const kind of ['symlink', 'file']) {
    const fixture = mkdtempSync(join(tmpdir(), `steepy-root-parent-${kind}-`));
    const lexical = join(fixture, 'lexical');
    const physical = join(fixture, 'physical');
    mkdirSync(join(lexical, 'project', '.apex'), { recursive: true });
    mkdirSync(join(physical, 'child'), { recursive: true });
    mkdirSync(join(physical, 'project', '.apex'), { recursive: true });
    const lexicalSentinel = `LEXICAL_${kind.toUpperCase()}_NAMESAKE_MUST_NOT_BE_READ.md`;
    const physicalSentinel = `PHYSICAL_${kind.toUpperCase()}_NAMESAKE_MUST_NOT_BE_READ.md`;
    writeFileSync(join(lexical, 'project', '.apex', '_INDEX.md'), `# Index\n- [sentinel](${lexicalSentinel})\n`);
    writeFileSync(join(physical, 'project', '.apex', '_INDEX.md'), `# Index\n- [sentinel](${physicalSentinel})\n`);
    const component = join(lexical, kind === 'symlink' ? 'alias' : 'file');
    if (kind === 'symlink') symlinkSync(join(physical, 'child'), component, 'dir');
    else writeFileSync(component, 'ordinary blocker\n');
    const supplied = `${component}${process.platform === 'win32' ? '\\' : '/'}..${process.platform === 'win32' ? '\\' : '/'}project`;

    const result = runValidator(supplied);
    assert.equal(result.status, 1, `${kind}: ${result.stderr}`);
    assert.match(result.stderr, /stable-read: hub root contains unsupported parent traversal/i);
    assert.doesNotMatch(`${result.stdout}\n${result.stderr}`, new RegExp(lexicalSentinel));
    assert.doesNotMatch(`${result.stdout}\n${result.stderr}`, new RegExp(physicalSentinel));
  }
});

test('hub-root admission preserves ordinary relative coherent and no-hub roots', () => {
  const coherent = runValidator('.', 2_000, fx('good-hub'));
  assert.equal(coherent.status, 0, coherent.stderr);
  assert.match(coherent.stdout, /OK — doc graph is coherent/);

  const noHub = mkdtempSync(join(tmpdir(), 'steepy-relative-no-hub-'));
  const absent = runValidator('.', 2_000, noHub);
  assert.equal(absent.status, 0, absent.stderr);
  assert.match(absent.stdout, /no \.apex hub found/i);
});

test('stable reads reject a root-index FIFO within the subprocess bound', {
  skip: !['darwin', 'linux'].includes(process.platform),
}, () => {
  const hub = mkdtempSync(join(tmpdir(), 'steepy-index-fifo-'));
  mkdirSync(join(hub, '.apex'));
  makeFifo(join(hub, '.apex', '_INDEX.md'));

  const result = runValidator(hub);
  assert.notEqual(result.error?.code, 'ETIMEDOUT');
  assert.equal(result.status, 1, result.stderr);
  assert.match(result.stderr, /stable-read: \.apex\/_INDEX\.md is non-file/i);
});

test('BFS refuses a symlink into work and never lets work sentinel links establish reachability', () => {
  const hub = mkdtempSync(join(tmpdir(), 'steepy-bfs-work-symlink-'));
  mkdirSync(join(hub, '.apex', 'decisions'), { recursive: true });
  mkdirSync(join(hub, '.apex', 'work'), { recursive: true });
  writeFileSync(join(hub, '.apex', '_INDEX.md'), '# Index\n- [Decisions](decisions/_INDEX.md)\n');
  writeFileSync(join(hub, '.apex', 'leaf.md'), '# Stable leaf\n');
  writeFileSync(
    join(hub, '.apex', 'work', 'sentinel.md'),
    '# WORK_SENTINEL_MUST_NOT_BE_READ\n- [Leaf](../leaf.md)\n',
  );
  symlinkSync(join(hub, '.apex', 'work', 'sentinel.md'), join(hub, '.apex', 'decisions', '_INDEX.md'));

  const messages = collectViolations(hub).map((item) => item.msg).join('\n');
  assert.match(messages, /stable-read: \.apex\/decisions\/_INDEX\.md is symlink/i);
  assert.match(messages, /anti-orphan: \.apex\/leaf\.md/);
  assert.doesNotMatch(messages, /WORK_SENTINEL_MUST_NOT_BE_READ/);
});

test('BFS refuses an external symlink and preserves native backslash filename identity', {
  skip: process.platform === 'win32',
}, () => {
  const hub = mkdtempSync(join(tmpdir(), 'steepy-bfs-external-symlink-'));
  const external = mkdtempSync(join(tmpdir(), 'steepy-bfs-external-target-'));
  mkdirSync(join(hub, '.apex', 'notes'), { recursive: true });
  writeFileSync(join(hub, '.apex', '_INDEX.md'), [
    '# Index',
    '- [External](notes/external.md)',
    '- [Literal backslash](notes\\literal.md)',
    '',
  ].join('\n'));
  writeFileSync(join(external, 'sentinel.md'), '# EXTERNAL_BFS_SENTINEL_MUST_NOT_BE_READ\n');
  symlinkSync(join(external, 'sentinel.md'), join(hub, '.apex', 'notes', 'external.md'));
  writeFileSync(join(hub, '.apex', 'notes\\literal.md'), '# Legal POSIX filename\n');

  const messages = collectViolations(hub).map((item) => item.msg).join('\n');
  assert.match(messages, /stable-read: \.apex\/notes\/external\.md is symlink/i);
  assert.doesNotMatch(messages, /EXTERNAL_BFS_SENTINEL_MUST_NOT_BE_READ/);
  assert.doesNotMatch(messages, /notes\\literal\.md.*broken link/i);
});

test('bad hub: flags orphan, unrouted agent, and broken link', () => {
  const msgs = collectViolations(fx('bad-hub')).map((x) => x.msg).join('\n');
  assert.match(msgs, /orphan/i);
  assert.match(msgs, /ghost-agent/);
  assert.match(msgs, /nope\.md/);
});

test('single-CLAUDE rule is opt-in (off by default)', () => {
  const off = collectViolations(fx('good-hub')).filter((x) => /single-CLAUDE/i.test(x.msg));
  assert.equal(off.length, 0);
});

test('routing-table missing standard produces exactly two violations when also in prose', () => {
  // Build a temp hub where _INDEX.md routing table references a standards/missing.md
  // that does not exist. The same link also appears in prose (below the table).
  // The linter must report exactly TWO violations mentioning 'missing.md':
  //   - one routing: (check 3, from the routing-table row)
  //   - one broken link: (check 4, from the prose line — distinct fault, not a duplicate)
  // This locks in the non-overlapping design: check 3 owns routing-table standards/ links;
  // check 4 owns all other occurrences (prose, non-standards table rows).
  const hub = mkdtempSync(join(tmpdir(), 'steepy-dedup-'));
  mkdirSync(join(hub, '.apex', 'standards'), { recursive: true });
  mkdirSync(join(hub, '.claude', 'agents'), { recursive: true });
  writeFileSync(join(hub, '.apex', 'standards', 'web.md'), '# web\n');
  // Agent that IS referenced in _INDEX.md
  writeFileSync(join(hub, '.claude', 'agents', 'web-agent.md'), '# web-agent\n');
  // _INDEX.md: routing table has TWO rows linking standards/missing.md (duplicated target) —
  // those two rows must collapse to ONE routing: violation (check 3 dedupes).
  // Prose also links standards/missing.md — that yields ONE broken link: violation (check 4).
  // Total: exactly 2 violations mentioning missing.md.
  writeFileSync(join(hub, '.apex', '_INDEX.md'), [
    '# Index',
    '- [Web](standards/web.md)',
    '- [Missing](standards/missing.md)',
    '',
    '| Surface | Docs | Agent | Skill |',
    '|---|---|---|---|',
    '| `web` | [standards/web.md](standards/web.md) | `web-agent` | — |',
    '| `missing` | [standards/missing.md](standards/missing.md) | `web-agent` | — |',
    '| `missing2` | [standards/missing.md](standards/missing.md) | `web-agent` | — |',
  ].join('\n'));

  const violations = collectViolations(hub).filter((v) => v.msg.includes('missing.md'));
  assert.equal(violations.length, 2, `expected 2 violations mentioning missing.md, got: ${JSON.stringify(violations)}`);
  const routingViolation = violations.find((v) => /routing:/.test(v.msg));
  const brokenLinkViolation = violations.find((v) => /broken link:/.test(v.msg));
  assert.ok(routingViolation, 'expected a routing: violation for missing.md');
  assert.ok(brokenLinkViolation, 'expected a broken link: violation for missing.md in prose');
});

test('non-standards broken link in routing-table row is flagged by check 4', () => {
  // Regression test for the coverage gap: a broken link in a routing-table row that
  // does NOT contain 'standards/' was previously checked by neither check 3 nor check 4.
  // After the fix, check 4 must report it exactly once.
  const hub = mkdtempSync(join(tmpdir(), 'steepy-nonstd-'));
  mkdirSync(join(hub, '.apex', 'standards'), { recursive: true });
  mkdirSync(join(hub, '.claude', 'agents'), { recursive: true });
  writeFileSync(join(hub, '.apex', 'standards', 'web.md'), '# web\n');
  writeFileSync(join(hub, '.claude', 'agents', 'web-agent.md'), '# web-agent\n');
  // _INDEX.md: routing table row links skills/ghost.md which does NOT exist.
  // This is a non-standards path so check 3 ignores it; check 4 must catch it.
  writeFileSync(join(hub, '.apex', '_INDEX.md'), [
    '# Index',
    '- [Web](standards/web.md)',
    '',
    '| Surface | Docs | Agent | Skill |',
    '|---|---|---|---|',
    '| `web` | [standards/web.md](standards/web.md) | `web-agent` | [ghost](skills/ghost.md) |',
  ].join('\n'));

  const violations = collectViolations(hub).filter((v) => v.msg.includes('skills/ghost.md'));
  assert.equal(violations.length, 1, `expected 1 violation for skills/ghost.md, got: ${JSON.stringify(violations)}`);
  assert.match(violations[0].msg, /broken link:/);
});

test('routing check: an agent named only in prose (not a table row) is still unrouted', () => {
  // Check 2 must require the agent to appear as a backtick token in a ROUTING-TABLE
  // ROW (a line starting with '|'), not merely anywhere in _INDEX.md. A prose mention
  // like "the `web-agent` handles the web surface" must NOT satisfy routing — otherwise
  // the linter green-lights an agent that has no actual routing entry.
  const hub = mkdtempSync(join(tmpdir(), 'steepy-prose-agent-'));
  mkdirSync(join(hub, '.apex', 'standards'), { recursive: true });
  mkdirSync(join(hub, '.claude', 'agents'), { recursive: true });
  writeFileSync(join(hub, '.apex', 'standards', 'web.md'), '# web\n');
  writeFileSync(join(hub, '.claude', 'agents', 'web-agent.md'), '# web-agent\n');
  // `web-agent` appears ONLY in prose, never in a routing-table row.
  writeFileSync(join(hub, '.apex', '_INDEX.md'), [
    '# Index',
    '- [Web](standards/web.md)',
    '',
    'The `web-agent` handles the web surface.',
    '',
    '| Surface | Docs | Agent | Skill |',
    '|---|---|---|---|',
    '| `web` | [standards/web.md](standards/web.md) | — | — |',
  ].join('\n'));
  const v = collectViolations(hub).filter((x) => /routing:.*web-agent/.test(x.msg));
  assert.equal(v.length, 1, `expected web-agent to be flagged as unrouted, got: ${JSON.stringify(v)}`);
});

test('routing check: an agent in a routing-table row is routed (regression)', () => {
  // The positive case the prose test contrasts with: the same agent placed in the
  // Specialist-agent column of a table row must satisfy routing (no violation).
  const hub = mkdtempSync(join(tmpdir(), 'steepy-row-agent-'));
  mkdirSync(join(hub, '.apex', 'standards'), { recursive: true });
  mkdirSync(join(hub, '.claude', 'agents'), { recursive: true });
  writeFileSync(join(hub, '.apex', 'standards', 'web.md'), '# web\n');
  writeFileSync(join(hub, '.claude', 'agents', 'web-agent.md'), '# web-agent\n');
  writeFileSync(join(hub, '.apex', '_INDEX.md'), [
    '# Index',
    '- [Web](standards/web.md)',
    '',
    '| Surface | Docs | Agent | Skill |',
    '|---|---|---|---|',
    '| `web` | [standards/web.md](standards/web.md) | `web-agent` | — |',
  ].join('\n'));
  const v = collectViolations(hub).filter((x) => /routing:.*web-agent/.test(x.msg));
  assert.deepEqual(v, [], JSON.stringify(v));
});

test('CLAUDE.md with a valid relative link: no broken-link violation', () => {
  const v = collectViolations(fx('good-hub')).filter((x) => /CLAUDE\.md broken link/.test(x.msg));
  assert.deepEqual(v, []);
});

test('CLAUDE.md with a broken relative link is flagged', () => {
  const hub = mkdtempSync(join(tmpdir(), 'steepy-claudemd-'));
  mkdirSync(join(hub, '.apex'), { recursive: true });
  writeFileSync(join(hub, '.apex', '_INDEX.md'), '# Index\n');
  writeFileSync(
    join(hub, 'CLAUDE.md'),
    '# proj\n\nSee [hub](.apex/_INDEX.md) and [gone](.apex/missing.md).\n'
  );
  const v = collectViolations(hub).filter((x) => /CLAUDE\.md broken link/.test(x.msg));
  assert.equal(v.length, 1, JSON.stringify(v));
  assert.match(v[0].msg, /\.apex\/missing\.md/);
  assert.equal(v[0].level, 'error');
});

test('CLAUDE.md absent: no violation (existence not required)', () => {
  const hub = mkdtempSync(join(tmpdir(), 'steepy-noclaude-'));
  mkdirSync(join(hub, '.apex'), { recursive: true });
  writeFileSync(join(hub, '.apex', '_INDEX.md'), '# Index\n');
  const v = collectViolations(hub).filter((x) => /CLAUDE\.md broken link/.test(x.msg));
  assert.deepEqual(v, []);
});

test('CLAUDE.md http and anchor links are ignored', () => {
  const hub = mkdtempSync(join(tmpdir(), 'steepy-claudeurl-'));
  mkdirSync(join(hub, '.apex'), { recursive: true });
  writeFileSync(join(hub, '.apex', '_INDEX.md'), '# Index\n');
  writeFileSync(
    join(hub, 'CLAUDE.md'),
    '# proj\n\n[site](https://example.com) [top](#intro)\n'
  );
  const v = collectViolations(hub).filter((x) => /CLAUDE\.md broken link/.test(x.msg));
  assert.deepEqual(v, []);
});

test('AGENTS.md with a broken relative link is flagged', () => {
  const hub = mkdtempSync(join(tmpdir(), 'steepy-agentsmd-'));
  mkdirSync(join(hub, '.apex'), { recursive: true });
  writeFileSync(join(hub, '.apex', '_INDEX.md'), '# Index\n');
  writeFileSync(
    join(hub, 'AGENTS.md'),
    '# proj\n\nSee [hub](.apex/_INDEX.md) and [gone](.apex/missing.md).\n'
  );
  const v = collectViolations(hub).filter((x) => /AGENTS\.md broken link/.test(x.msg));
  assert.equal(v.length, 1, JSON.stringify(v));
  assert.match(v[0].msg, /\.apex\/missing\.md/);
  assert.equal(v[0].level, 'error');
});

test('AGENTS.md with a valid relative link: no broken-link violation', () => {
  const hub = mkdtempSync(join(tmpdir(), 'steepy-agentsok-'));
  mkdirSync(join(hub, '.apex'), { recursive: true });
  writeFileSync(join(hub, '.apex', '_INDEX.md'), '# Index\n');
  writeFileSync(join(hub, 'AGENTS.md'), '# proj\n\nSee [hub](.apex/_INDEX.md).\n');
  const v = collectViolations(hub).filter((x) => /AGENTS\.md broken link/.test(x.msg));
  assert.deepEqual(v, []);
});

test('AGENTS.md absent: no violation (existence not required)', () => {
  const hub = mkdtempSync(join(tmpdir(), 'steepy-noagents-'));
  mkdirSync(join(hub, '.apex'), { recursive: true });
  writeFileSync(join(hub, '.apex', '_INDEX.md'), '# Index\n');
  const v = collectViolations(hub).filter((x) => /AGENTS\.md broken link/.test(x.msg));
  assert.deepEqual(v, []);
});

test('root AGENTS.md and CLAUDE.md non-files produce controlled stable-read violations', () => {
  const hub = mkdtempSync(join(tmpdir(), 'steepy-root-doc-directories-'));
  mkdirSync(join(hub, '.apex'), { recursive: true });
  mkdirSync(join(hub, 'AGENTS.md'));
  mkdirSync(join(hub, 'CLAUDE.md'));
  writeFileSync(join(hub, '.apex', '_INDEX.md'), '# Index\n');

  let all;
  assert.doesNotThrow(() => {
    all = collectViolations(hub);
  });
  const rootDocChecks = all.filter((item) => /^stable-read: (?:AGENTS|CLAUDE)\.md/u.test(item.msg));
  assert.equal(rootDocChecks.length, 2, JSON.stringify(all));
  assert.ok(rootDocChecks.every((item) => item.level === 'error'));
  assert.equal(captureMain(['--quiet', hub]).code, 1);
});

test('root instructions mounts are read and their logical links are validated', () => {
  const hub = mkdtempSync(join(tmpdir(), 'steepy-root-doc-symlink-'));
  const external = mkdtempSync(join(tmpdir(), 'steepy-root-doc-external-'));
  mkdirSync(join(hub, '.apex'));
  writeFileSync(join(hub, '.apex', '_INDEX.md'), '# Index\n');
  writeFileSync(join(external, 'AGENTS.md'), '# Instructions\n[Missing](missing-root-doc.md)\n');
  symlinkSync(join(external, 'AGENTS.md'), join(hub, 'AGENTS.md'));

  const messages = collectViolations(hub).map((item) => item.msg).join('\n');
  assert.doesNotMatch(messages, /stable-read: AGENTS\.md/);
  assert.match(messages, /AGENTS.md broken link: AGENTS.md -> missing-root-doc.md/);
});

test('a stub CLAUDE.md importing @AGENTS.md errors when AGENTS.md is missing', () => {
  const hub = mkdtempSync(join(tmpdir(), 'steepy-stubclaude-'));
  mkdirSync(join(hub, '.apex'), { recursive: true });
  writeFileSync(join(hub, '.apex', '_INDEX.md'), '# Index\n');
  // The steepy managed claude-import stub shape (templates/claude-import.md).
  writeFileSync(
    join(hub, 'CLAUDE.md'),
    '<!-- steepy:managed:claude-import:v1:start -->\n@AGENTS.md\n<!-- steepy:managed:claude-import:v1:end -->\n'
  );
  const v = collectViolations(hub).filter((x) => /imports @AGENTS\.md but AGENTS\.md is missing/.test(x.msg));
  assert.equal(v.length, 1, JSON.stringify(v));
  assert.equal(v[0].level, 'error');
});

test('a stub CLAUDE.md whose AGENTS.md is present stays silent', () => {
  const hub = mkdtempSync(join(tmpdir(), 'steepy-stubpair-'));
  mkdirSync(join(hub, '.apex'), { recursive: true });
  writeFileSync(join(hub, '.apex', '_INDEX.md'), '# Index\n');
  writeFileSync(
    join(hub, 'CLAUDE.md'),
    '<!-- steepy:managed:claude-import:v1:start -->\n@AGENTS.md\n<!-- steepy:managed:claude-import:v1:end -->\n'
  );
  writeFileSync(join(hub, 'AGENTS.md'), '# proj\n');
  const v = collectViolations(hub).filter((x) => /imports @AGENTS\.md but AGENTS\.md is missing/.test(x.msg));
  assert.deepEqual(v, []);
});

test('transitive anti-orphan: a stable doc reachable via a sub-index is NOT an orphan', () => {
  const hub = mkdtempSync(join(tmpdir(), 'steepy-reach-'));
  mkdirSync(join(hub, '.apex', 'decisions'), { recursive: true });
  // root -> decisions/_INDEX.md -> decisions/feature.md  (two hops)
  writeFileSync(join(hub, '.apex', '_INDEX.md'), '# Index\n- [Decisions](decisions/_INDEX.md)\n');
  writeFileSync(join(hub, '.apex', 'decisions', '_INDEX.md'), '# Decisions\n- [Feature](feature.md)\n');
  writeFileSync(join(hub, '.apex', 'decisions', 'feature.md'), '# Feature\n');
  const v = collectViolations(hub).filter((x) => /anti-orphan/.test(x.msg));
  assert.deepEqual(v, [], JSON.stringify(v));
});

test('transitive anti-orphan: a stable doc linked from nowhere IS an orphan', () => {
  const hub = mkdtempSync(join(tmpdir(), 'steepy-orphan-'));
  mkdirSync(join(hub, '.apex', 'decisions'), { recursive: true });
  writeFileSync(join(hub, '.apex', '_INDEX.md'), '# Index\n- [Decisions](decisions/_INDEX.md)\n');
  writeFileSync(join(hub, '.apex', 'decisions', '_INDEX.md'), '# Decisions\n'); // does NOT link feature.md
  writeFileSync(join(hub, '.apex', 'decisions', 'feature.md'), '# Feature\n');
  const v = collectViolations(hub).filter((x) => /anti-orphan/.test(x.msg));
  assert.equal(v.length, 1, JSON.stringify(v));
  assert.match(v[0].msg, /decisions\/feature\.md/);
});

test('transitive anti-orphan: a cycle in the link graph terminates and stays green', () => {
  const hub = mkdtempSync(join(tmpdir(), 'steepy-cycle-'));
  mkdirSync(join(hub, '.apex'), { recursive: true });
  // root <-> a.md form a cycle; both must be reachable, no infinite loop.
  writeFileSync(join(hub, '.apex', '_INDEX.md'), '# Index\n- [A](a.md)\n');
  writeFileSync(join(hub, '.apex', 'a.md'), '# A\n- [Back](_INDEX.md)\n');
  const v = collectViolations(hub).filter((x) => /anti-orphan/.test(x.msg));
  assert.deepEqual(v, [], JSON.stringify(v));
});

test('valid parent-relative links stay green after physical component admission', () => {
  const hub = mkdtempSync(join(tmpdir(), 'steepy-parent-link-'));
  mkdirSync(join(hub, '.apex', 'notes'), { recursive: true });
  writeFileSync(join(hub, '.apex', '_INDEX.md'), '# Index\n- [Note](notes/note.md)\n');
  writeFileSync(join(hub, '.apex', 'conventions.md'), '# Conventions\n');
  writeFileSync(join(hub, '.apex', 'notes', 'note.md'), '# Note\n- [Conventions](../conventions.md)\n');

  const errors = collectViolations(hub).filter((item) => item.level === 'error');
  assert.deepEqual(errors, [], JSON.stringify(errors));
});

test('a symlink component traversed before parent navigation is rejected before normalization', () => {
  const hub = mkdtempSync(join(tmpdir(), 'steepy-pre-normalize-link-'));
  const external = mkdtempSync(join(tmpdir(), 'steepy-pre-normalize-external-'));
  mkdirSync(join(hub, '.apex', 'notes'), { recursive: true });
  writeFileSync(join(hub, '.apex', '_INDEX.md'), '# Index\n- [Note](notes/note.md)\n');
  writeFileSync(join(hub, '.apex', 'conventions.md'), '# Conventions\n');
  symlinkSync(external, join(hub, '.apex', 'notes', 'alias'));
  writeFileSync(
    join(hub, '.apex', 'notes', 'note.md'),
    '# Note\n- [Unsafe](alias/../conventions.md)\n',
  );

  const messages = collectViolations(hub).map((item) => item.msg).join('\n');
  assert.match(messages, /stable-read: \.apex\/notes\/alias\/\.\.\/conventions\.md has symlinked component/i);
});

test('non-quiet main on a repo with no .apex hub: points to init, not "coherent"', () => {
  // A repo that never opted into steepy has no .apex/ hub. Running the linter directly
  // (non-quiet) must not claim the doc graph is "coherent" — there is nothing to
  // validate. It should tell the user how to opt in. Exit code stays 0 (no-op).
  const repo = mkdtempSync(join(tmpdir(), 'steepy-uninit-main-'));
  const { code, out } = captureMain([repo]);
  assert.equal(code, 0);
  assert.match(out, /no \.apex hub found/i);
  assert.match(out, /init/);
  assert.doesNotMatch(out, /coherent/i);
});

test('quiet main on a repo with no .apex hub: stays completely silent (Stop-hook no-op)', () => {
  // The Stop hook runs `validate-hub --quiet` on every Stop in every project. A repo
  // without a hub must produce ZERO output on stdout and stderr, or the hook would
  // spam unrelated projects. Exit code 0.
  const repo = mkdtempSync(join(tmpdir(), 'steepy-uninit-quiet-'));
  const { code, out, err } = captureMain(['--quiet', repo]);
  assert.equal(code, 0);
  assert.equal(out, '');
  assert.equal(err, '');
});

test('non-quiet main on a coherent hub still reports OK (regression)', () => {
  const { code, out } = captureMain([fx('good-hub')]);
  assert.equal(code, 0);
  assert.match(out, /OK — doc graph is coherent/);
});

test('transitive anti-orphan: links escaping .apex/ are not followed for reachability', () => {
  const hub = mkdtempSync(join(tmpdir(), 'steepy-escape-'));
  mkdirSync(join(hub, '.apex', 'decisions'), { recursive: true });
  // root links OUT of .apex/ (../README.md); that must not make decisions/feature.md reachable.
  writeFileSync(join(hub, '.apex', '_INDEX.md'), '# Index\n- [Readme](../README.md)\n');
  writeFileSync(join(hub, 'README.md'), '# proj\n- [Feature](.apex/decisions/feature.md)\n');
  writeFileSync(join(hub, '.apex', 'decisions', 'feature.md'), '# Feature\n');
  const v = collectViolations(hub).filter((x) => /anti-orphan/.test(x.msg));
  assert.equal(v.length, 1, JSON.stringify(v));
  assert.match(v[0].msg, /decisions\/feature\.md/);
});

test('work artifacts under .apex/work are ignored by stable hub scans', () => {
  const hub = mkdtempSync(join(tmpdir(), 'steepy-work-ignored-'));
  mkdirSync(join(hub, '.apex', 'work', 'specs'), { recursive: true });
  writeFileSync(join(hub, '.apex', '_INDEX.md'), '# Index\n');
  writeFileSync(join(hub, '.apex', 'work', 'specs', 'draft.md'), '# Draft\n[Broken](missing.md)\n');

  const v = collectViolations(hub).filter((x) => x.level === 'error');
  assert.deepEqual(v, [], JSON.stringify(v));
});

test('stable hub docs must not link into gitignored .apex/work artifacts', () => {
  const hub = mkdtempSync(join(tmpdir(), 'steepy-work-link-'));
  mkdirSync(join(hub, '.apex', 'work', 'specs'), { recursive: true });
  writeFileSync(join(hub, '.apex', 'work', 'specs', 'draft.md'), '# Draft\n');
  writeFileSync(join(hub, '.apex', '_INDEX.md'), '# Index\n- [Draft](work/specs/draft.md)\n');

  const v = collectViolations(hub).filter((x) => x.msg.includes('.apex/work'));
  assert.equal(v.length, 1, JSON.stringify(v));
  assert.match(v[0].msg, /stable docs must not link into \.apex\/work/);
  assert.equal(v[0].level, 'error');
});

test('case aliases into reserved work are refused before BFS consumes hidden bytes', (t) => {
  const capability = mkdtempSync(join(tmpdir(), 'steepy-work-case-capability-'));
  if (!storageAliasesCase(capability)) {
    t.skip('temporary storage keeps case-distinct directory identities');
    return;
  }

  for (const alias of ['WORK', 'WoRk']) {
    const hub = mkdtempSync(join(tmpdir(), `steepy-work-case-link-${alias}-`));
    mkdirSync(join(hub, '.apex', 'work'), { recursive: true });
    writeFileSync(join(hub, '.apex', '_INDEX.md'), [
      '# Index',
      `- [Hidden](${alias}/sentinel.md)`,
      `- [Traversal](${alias}/../leaf.md)`,
      '',
    ].join('\n'));
    writeFileSync(join(hub, '.apex', 'work', 'sentinel.md'), [
      '# Hidden',
      '[Sentinel](SYNTHETIC_WORK_BYTE_SENTINEL.md)',
      '[Leaf](../leaf.md)',
      '',
    ].join('\n'));
    writeFileSync(join(hub, '.apex', 'leaf.md'), '# Leaf\n');

    const messages = collectViolations(hub).map(({ msg }) => msg).join('\n');
    assert.match(messages, /enters excluded \.apex\/work|stable docs must not link into \.apex\/work/i, alias);
    assert.match(messages, /anti-orphan: \.apex\/leaf\.md/i, alias);
    assert.doesNotMatch(messages, /SYNTHETIC_WORK_BYTE_SENTINEL/u, alias);
    const cli = runValidator(hub);
    assert.equal(cli.status, 1, `${alias}: ${cli.stderr}`);
    assert.doesNotMatch(`${cli.stdout}\n${cli.stderr}`, /SYNTHETIC_WORK_BYTE_SENTINEL/u, alias);
  }
});

test('nested parent-relative work aliases are refused before hidden BFS reads', (t) => {
  const hub = mkdtempSync(join(tmpdir(), 'steepy-work-case-nested-'));
  if (!storageAliasesCase(hub)) {
    t.skip('temporary storage keeps case-distinct directory identities');
    return;
  }
  mkdirSync(join(hub, '.apex', 'docs'), { recursive: true });
  mkdirSync(join(hub, '.apex', 'work'), { recursive: true });
  writeFileSync(join(hub, '.apex', '_INDEX.md'), '# Index\n- [Start](docs/start.md)\n');
  writeFileSync(join(hub, '.apex', 'docs', 'start.md'), [
    '# Start',
    '- [Hidden](../WoRk/sentinel.md)',
    '- [Traversal](../WORK/../leaf.md)',
    '',
  ].join('\n'));
  writeFileSync(join(hub, '.apex', 'work', 'sentinel.md'), [
    '# Hidden',
    '[Sentinel](NESTED_WORK_BYTE_SENTINEL.md)',
    '[Leaf](../leaf.md)',
    '',
  ].join('\n'));
  writeFileSync(join(hub, '.apex', 'leaf.md'), '# Leaf\n');

  const messages = collectViolations(hub).map(({ msg }) => msg).join('\n');
  assert.match(messages, /enters excluded \.apex\/work/i);
  assert.match(messages, /anti-orphan: \.apex\/leaf\.md/i);
  assert.doesNotMatch(messages, /NESTED_WORK_BYTE_SENTINEL/u);
});

test('root instruction aliases for both apex and work are controlled refusals', (t) => {
  const hub = mkdtempSync(join(tmpdir(), 'steepy-work-case-root-link-'));
  if (!storageAliasesCase(hub)) {
    t.skip('temporary storage keeps case-distinct directory identities');
    return;
  }
  mkdirSync(join(hub, '.apex', 'work'), { recursive: true });
  writeFileSync(join(hub, '.apex', '_INDEX.md'), '# Index\n');
  writeFileSync(join(hub, '.apex', 'work', 'sentinel.md'), '# ROOT_WORK_BYTE_SENTINEL\n');
  writeFileSync(join(hub, 'AGENTS.md'), [
    '# Instructions',
    '- [Hidden](.APEX/WORK/sentinel.md)',
    '- [Traversal](.APEX/WoRk/../_INDEX.md)',
    '',
  ].join('\n'));

  const result = runValidator(hub);
  assert.equal(result.status, 1, result.stderr);
  assert.match(result.stderr, /enters excluded \.apex\/work/i);
  assert.doesNotMatch(`${result.stdout}\n${result.stderr}`, /ROOT_WORK_BYTE_SENTINEL/u);
});

test('a noncanonical stored work-case alias is silently excluded from incidental scans', (t) => {
  const hub = mkdtempSync(join(tmpdir(), 'steepy-work-case-stored-'));
  mkdirSync(join(hub, '.apex', 'WORK'), { recursive: true });
  if (!storageAliasesCase(hub) || !existsSync(join(hub, '.apex', 'work'))) {
    t.skip('temporary storage keeps case-distinct directory identities');
    return;
  }
  writeFileSync(join(hub, '.apex', '_INDEX.md'), '# Index\n');
  writeFileSync(
    join(hub, '.apex', 'WORK', 'sentinel.md'),
    '# Hidden\n[Sentinel](STORED_WORK_BYTE_SENTINEL.md)\n',
  );
  writeFileSync(join(hub, '.apex', 'WORK', 'oversized.md'), 'x'.repeat(1024 * 1024 + 1));
  symlinkSync(join(hub, '.apex', '_INDEX.md'), join(hub, '.apex', 'WORK', 'refused.md'));

  assert.deepEqual(collectViolations(hub), []);
  const quiet = captureMain(['--quiet', hub]);
  assert.equal(quiet.code, 0, quiet.err);
  assert.equal(quiet.err, '');
  assert.doesNotMatch(quiet.out, /STORED_WORK_BYTE_SENTINEL/u);
});

test('a physically distinct uppercase WORK directory remains stable content', (t) => {
  const hub = mkdtempSync(join(tmpdir(), 'steepy-work-case-distinct-'));
  if (storageAliasesCase(hub)) {
    t.skip('temporary storage aliases case spellings');
    return;
  }
  mkdirSync(join(hub, '.apex', 'WORK'), { recursive: true });
  writeFileSync(join(hub, '.apex', '_INDEX.md'), '# Index\n');
  writeFileSync(
    join(hub, '.apex', 'WORK', 'visible.md'),
    '# Visible\n[Sentinel](CASE_DISTINCT_VISIBLE_SENTINEL.md)\n',
  );

  const messages = collectViolations(hub).map(({ msg }) => msg).join('\n');
  assert.match(messages, /\.apex\/WORK\/visible\.md/u);
  assert.match(messages, /CASE_DISTINCT_VISIBLE_SENTINEL/u);
  assert.doesNotMatch(messages, /enters excluded \.apex\/work/i);
});

test('warn: a standard over 150 lines is flagged, with no error violations', () => {
  const hub = mkdtempSync(join(tmpdir(), 'steepy-long-standard-'));
  mkdirSync(join(hub, '.apex', 'standards'), { recursive: true });
  writeFileSync(join(hub, '.apex', 'standards', 'long.md'), Array(151).fill('x').join('\n'));
  writeFileSync(join(hub, '.apex', '_INDEX.md'), [
    '# Index',
    '',
    '| Surface | Docs | Agent | Skill |',
    '|---|---|---|---|',
    '| `web` | [standards/long.md](standards/long.md) | — | — |',
  ].join('\n'));

  const all = collectViolations(hub);
  const warns = all.filter((v) => v.level === 'warn');
  const errors = all.filter((v) => v.level === 'error');
  assert.equal(errors.length, 0, JSON.stringify(errors));
  assert.equal(warns.length, 1, JSON.stringify(warns));
  assert.match(warns[0].msg, /consider the modular folder form/);
  assert.equal(captureMain([hub]).code, 0);
});

test('warn boundary: exactly 150 lines with a trailing newline stays silent; 151 warns with the true count', () => {
  const hub = mkdtempSync(join(tmpdir(), 'steepy-boundary-standard-'));
  mkdirSync(join(hub, '.apex', 'standards'), { recursive: true });
  // A trailing newline terminates the 150th line — it must not count as a 151st.
  writeFileSync(join(hub, '.apex', 'standards', 'edge.md'), Array(150).fill('x').join('\n') + '\n');
  writeFileSync(join(hub, '.apex', 'standards', 'long.md'), Array(151).fill('x').join('\n') + '\n');
  writeFileSync(join(hub, '.apex', '_INDEX.md'), [
    '# Index',
    '',
    '| Surface | Docs | Agent | Skill |',
    '|---|---|---|---|',
    '| `edge` | [standards/edge.md](standards/edge.md) | — | — |',
    '| `long` | [standards/long.md](standards/long.md) | — | — |',
  ].join('\n'));

  const warns = collectViolations(hub).filter((v) => v.level === 'warn');
  assert.equal(warns.length, 1, JSON.stringify(warns));
  assert.match(warns[0].msg, /\(151 lines\)/);
  assert.match(warns[0].msg, /long\.md/);
});

test('warn: --quiet never prints warns (Stop hook stays a no-op)', () => {
  const hub = mkdtempSync(join(tmpdir(), 'steepy-long-standard-quiet-'));
  mkdirSync(join(hub, '.apex', 'standards'), { recursive: true });
  writeFileSync(join(hub, '.apex', 'standards', 'long.md'), Array(151).fill('x').join('\n'));
  writeFileSync(join(hub, '.apex', '_INDEX.md'), [
    '# Index',
    '',
    '| Surface | Docs | Agent | Skill |',
    '|---|---|---|---|',
    '| `web` | [standards/long.md](standards/long.md) | — | — |',
  ].join('\n'));

  const { code, out, err } = captureMain(['--quiet', hub]);
  assert.equal(code, 0);
  assert.equal(out, '');
  assert.equal(err, '');
});

test('warn: good-hub standards are all under the threshold', () => {
  const warns = collectViolations(fx('good-hub'))
    .filter((x) => x.level === 'warn' && /standard is long/.test(x.msg));
  assert.deepEqual(warns, []);
});

test('warn: an error and a warn together still fail the build, error still on stderr', () => {
  const hub = mkdtempSync(join(tmpdir(), 'steepy-long-standard-and-error-'));
  mkdirSync(join(hub, '.apex', 'standards'), { recursive: true });
  writeFileSync(join(hub, '.apex', 'standards', 'long.md'), Array(151).fill('x').join('\n'));
  // Orphaned doc (not linked from _INDEX.md) is a genuine error.
  writeFileSync(join(hub, '.apex', 'orphan.md'), '# Orphan\n');
  writeFileSync(join(hub, '.apex', '_INDEX.md'), [
    '# Index',
    '',
    '| Surface | Docs | Agent | Skill |',
    '|---|---|---|---|',
    '| `web` | [standards/long.md](standards/long.md) | — | — |',
  ].join('\n'));

  const { code, err } = captureMain([hub]);
  assert.equal(code, 1);
  assert.match(err, /anti-orphan/);
});

test('modular-hub fixture: zero errors (modular folder form is supported)', () => {
  // Proves the existing engine (no new linter code) already supports a standard
  // shipped as a folder: _INDEX.md routes to the folder's core doc, and the core
  // doc's own mini-routing table links the leaf. The anti-orphan BFS reaches the
  // leaf transitively through the core; check 3 accepts the subfolder target because
  // it still contains 'standards/'.
  // Guard against the false-green trap: an ABSENT hub also yields zero violations
  // (the uninitialized-repo short-circuit in check 0), so the fixture's existence
  // must be asserted directly, not inferred from an empty violations array.
  assert.ok(existsSync(join(fx('modular-hub'), '.apex', 'standards', 'web', 'web-auth.md')),
    'modular-hub fixture leaf standards/web/web-auth.md must exist');
  const all = collectViolations(fx('modular-hub')).filter((item) => item.level === 'error');
  assert.deepEqual(all, [], JSON.stringify(all));
  // No warn either: the route-aware adapters cite no standard path, so the modular
  // form leaves no dead code-anchor citation behind.
  const violations = collectViolations(fx('modular-hub'));
  assert.deepEqual(violations, [], JSON.stringify(violations));
});

test('modular-hub regression: a leaf not linked from its folder core is an anti-orphan', () => {
  // Mutated copy of the modular-hub fixture: web-core.md's mini-routing table no
  // longer links web-auth.md. The leaf becomes unreachable from _INDEX.md, so it
  // must be flagged as exactly one anti-orphan error naming the leaf. No new linter
  // code is exercised here — this is the same BFS check 1 already runs.
  const hub = mkdtempSync(join(tmpdir(), 'steepy-modular-orphan-'));
  mkdirSync(join(hub, '.apex', 'standards', 'web'), { recursive: true });
  writeFileSync(join(hub, '.apex', '_INDEX.md'), [
    '# Index',
    '- [Standards: web](standards/web/web-core.md)',
    '',
    '| Surface | Docs | Agent | Skill |',
    '|---|---|---|---|',
    '| `web` | [standards/web/web-core.md](standards/web/web-core.md) | `web-agent` | — |',
  ].join('\n'));
  // web-core.md has NO link to web-auth.md (the mutation under test).
  writeFileSync(join(hub, '.apex', 'standards', 'web', 'web-core.md'), [
    '# web core',
    '',
    'Mini-routing table for the web standard\'s sub-areas.',
    '',
    '| Sub-area | When to read it (path/topic) | Doc |',
    '|---|---|---|',
  ].join('\n'));
  writeFileSync(join(hub, '.apex', 'standards', 'web', 'web-auth.md'), '# web auth\n');

  const v = collectViolations(hub).filter((x) => x.level === 'error');
  assert.equal(v.length, 1, JSON.stringify(v));
  assert.match(v[0].msg, /anti-orphan/);
  assert.match(v[0].msg, /web-auth\.md/);
});

test('code-anchor: a dead backtick path citation in .apex/ prose warns once per (file, token)', () => {
  const hub = mkdtempSync(join(tmpdir(), 'steepy-anchor-dead-'));
  mkdirSync(join(hub, '.apex'), { recursive: true });
  // The same dead token is cited twice — check 9 must dedupe to ONE warn.
  writeFileSync(join(hub, '.apex', '_INDEX.md'), [
    '# Index',
    '',
    'See `docs/missing-guide.md` and again `docs/missing-guide.md`.',
  ].join('\n'));

  const all = collectViolations(hub);
  const warns = all.filter((v) => v.level === 'warn' && /code-anchor:/.test(v.msg));
  assert.equal(warns.length, 1, JSON.stringify(all));
  assert.match(warns[0].msg, /^code-anchor: \.apex\/_INDEX\.md cites missing path: docs\/missing-guide\.md$/);
});

test('code-anchor: citations resolving via each root individually stay silent', () => {
  // Repo root only: docs/guide.md exists at the hub root, nowhere else.
  const byRepoRoot = mkdtempSync(join(tmpdir(), 'steepy-anchor-repo-root-'));
  mkdirSync(join(byRepoRoot, '.apex'), { recursive: true });
  mkdirSync(join(byRepoRoot, 'docs'), { recursive: true });
  writeFileSync(join(byRepoRoot, 'docs', 'guide.md'), '# Guide\n');
  writeFileSync(join(byRepoRoot, '.apex', '_INDEX.md'), '# Index\n\nSee `docs/guide.md`.\n');

  // Citing doc's own directory only: .apex/notes/n.md cites peer/guide.md,
  // which exists only under .apex/notes/.
  const byDocDir = mkdtempSync(join(tmpdir(), 'steepy-anchor-doc-dir-'));
  mkdirSync(join(byDocDir, '.apex', 'notes', 'peer'), { recursive: true });
  writeFileSync(join(byDocDir, '.apex', '_INDEX.md'), '# Index\n- [Notes](notes/n.md)\n');
  writeFileSync(join(byDocDir, '.apex', 'notes', 'n.md'), '# Notes\n\nSee `peer/guide.md`.\n');
  writeFileSync(join(byDocDir, '.apex', 'notes', 'peer', 'guide.md'), '# Guide\n');

  // .apex root only: .apex/notes/n.md cites standards/web.md, which exists
  // only under .apex/ — neither the repo root nor .apex/notes/ has it.
  const byApexRoot = mkdtempSync(join(tmpdir(), 'steepy-anchor-apex-root-'));
  mkdirSync(join(byApexRoot, '.apex', 'standards'), { recursive: true });
  mkdirSync(join(byApexRoot, '.apex', 'notes'), { recursive: true });
  writeFileSync(join(byApexRoot, '.apex', '_INDEX.md'), '# Index\n- [Web](standards/web.md)\n- [Notes](notes/n.md)\n');
  writeFileSync(join(byApexRoot, '.apex', 'notes', 'n.md'), '# Notes\n\nSee `standards/web.md`.\n');
  writeFileSync(join(byApexRoot, '.apex', 'standards', 'web.md'), '# web\n');

  for (const [label, hub] of [['repo root', byRepoRoot], ['doc dir', byDocDir], ['.apex root', byApexRoot]]) {
    const v = collectViolations(hub).filter((x) => /code-anchor:/.test(x.msg));
    assert.deepEqual(v, [], `${label}: ${JSON.stringify(v)}`);
  }
});

test('code-anchor: glob, placeholder, template, whitespace, ellipsis, URL, flag, absolute, and backslash tokens are never reported', () => {
  const hub = mkdtempSync(join(tmpdir(), 'steepy-anchor-shapes-'));
  mkdirSync(join(hub, '.apex'), { recursive: true });
  writeFileSync(join(hub, '.apex', '_INDEX.md'), [
    '# Index',
    '',
    '- `standards/**/*.md` glob',
    '- `tests/fixtures/<name>/` placeholder',
    '- `{{hub}}/standards/web.md` template',
    '- `node scripts/validate-hub.mjs .` command',
    '- `docs/…/guide.md` ellipsis',
    '- `https://example.com/docs/guide.md` url',
    '- `--config/settings.yml` flag',
    '- `/usr/local/share/proj.conf` absolute',
    '- `lib\\internal\\util.mjs` backslash',
  ].join('\n'));

  const v = collectViolations(hub).filter((x) => /code-anchor:/.test(x.msg));
  assert.deepEqual(v, [], JSON.stringify(v));
});

test('code-anchor: dead citations in root AGENTS.md, root CLAUDE.md, and .claude/agents/*.md warn', () => {
  const hub = mkdtempSync(join(tmpdir(), 'steepy-anchor-locations-'));
  mkdirSync(join(hub, '.apex'), { recursive: true });
  mkdirSync(join(hub, '.claude', 'agents'), { recursive: true });
  writeFileSync(join(hub, '.apex', '_INDEX.md'), '# Index\n');
  writeFileSync(join(hub, 'AGENTS.md'), '# proj\n\nRead `docs/gone.md` first.\n');
  writeFileSync(join(hub, 'CLAUDE.md'), '# proj\n\nSee `docs/also-gone.md`.\n');
  writeFileSync(join(hub, '.claude', 'agents', 'web-agent.md'), '# web-agent\n\nCites `tools/missing.sh`.\n');

  const msgs = collectViolations(hub)
    .filter((v) => v.level === 'warn' && /code-anchor:/.test(v.msg))
    .map((v) => v.msg);
  assert.deepEqual(msgs.sort(), [
    'code-anchor: AGENTS.md cites missing path: docs/gone.md',
    'code-anchor: CLAUDE.md cites missing path: docs/also-gone.md',
    'code-anchor: .claude/agents/web-agent.md cites missing path: tools/missing.sh',
  ].sort(), JSON.stringify(msgs));
});

test('code-anchor: a warn-only hub exits 0, prints the warn, and stays silent under --quiet', () => {
  const hub = mkdtempSync(join(tmpdir(), 'steepy-anchor-exit-'));
  mkdirSync(join(hub, '.apex'), { recursive: true });
  writeFileSync(join(hub, '.apex', '_INDEX.md'), '# Index\n\nSee `docs/gone.md`.\n');

  const all = collectViolations(hub);
  assert.equal(all.filter((v) => v.level === 'error').length, 0, JSON.stringify(all));
  assert.equal(all.filter((v) => v.level === 'warn' && /code-anchor:/.test(v.msg)).length, 1);

  const loud = captureMain([hub]);
  assert.equal(loud.code, 0);
  assert.match(loud.out, /OK — doc graph is coherent/);
  assert.match(loud.err, /code-anchor: \.apex\/_INDEX\.md cites missing path: docs\/gone\.md/);

  assert.deepEqual(captureMain(['--quiet', hub]), { code: 0, out: '', err: '' });
});

test('code-anchor: a single-file standard whose owning header cites a missing directory errors', () => {
  const hub = mkdtempSync(join(tmpdir(), 'steepy-owner-dir-missing-'));
  mkdirSync(join(hub, '.apex', 'standards'), { recursive: true });
  writeFileSync(join(hub, '.apex', '_INDEX.md'), '# Index\n- [Web](standards/web.md)\n');
  writeFileSync(join(hub, '.apex', 'standards', 'web.md'), [
    '# web — Technical Standard',
    '',
    '> Owning surface: `apps/ghost`. Read this before editing `apps/ghost`.',
    '',
    '## Scope',
    '- Owns: web.',
    '',
  ].join('\n'));

  const all = collectViolations(hub);
  const v = all.filter((x) => /owning-surface directory does not exist/.test(x.msg));
  assert.equal(v.length, 1, JSON.stringify(all));
  assert.equal(v[0].level, 'error');
  assert.match(
    v[0].msg,
    /^code-anchor: \.apex\/standards\/web\.md owning-surface directory does not exist: apps\/ghost$/,
  );
  // Error level is exit-affecting: exits stay 0/1, never 2.
  assert.equal(captureMain([hub]).code, 1);
});

test('code-anchor: an owning header citing an existing file (not a directory) errors', () => {
  const hub = mkdtempSync(join(tmpdir(), 'steepy-owner-dir-file-'));
  mkdirSync(join(hub, '.apex', 'standards'), { recursive: true });
  writeFileSync(join(hub, 'apps-web.txt'), 'a file, not a directory\n');
  writeFileSync(join(hub, '.apex', '_INDEX.md'), '# Index\n- [Web](standards/web.md)\n');
  writeFileSync(join(hub, '.apex', 'standards', 'web.md'), '# web\n\n> Owning surface: `apps-web.txt`.\n');

  const v = collectViolations(hub).filter((x) => /owning-surface directory does not exist/.test(x.msg));
  assert.equal(v.length, 1, JSON.stringify(v));
  assert.match(v[0].msg, /owning-surface directory does not exist: apps-web\.txt$/);
});

test('code-anchor: owning headers citing an existing directory, absent headers, and nonconforming headers stay silent', () => {
  const hub = mkdtempSync(join(tmpdir(), 'steepy-owner-dir-silent-'));
  mkdirSync(join(hub, '.apex', 'standards'), { recursive: true });
  mkdirSync(join(hub, 'apps', 'web'), { recursive: true });
  writeFileSync(join(hub, '.apex', '_INDEX.md'), [
    '# Index',
    '- [Web](standards/web.md)',
    '- [Api](standards/api.md)',
    '- [Ops](standards/ops.md)',
    '- [Abs](standards/abs.md)',
    '- [Esc](standards/esc.md)',
    '',
  ].join('\n'));
  // Conforming header citing an existing directory — silent.
  writeFileSync(join(hub, '.apex', 'standards', 'web.md'), '# web\n\n> Owning surface: `apps/web`. Read this before editing `apps/web`.\n');
  // Absent header — skip-if-absent, never a violation.
  writeFileSync(join(hub, '.apex', 'standards', 'api.md'), '# api\n\nNo owning header at all.\n');
  // Nonconforming header shapes — no backticked value / wrong label.
  writeFileSync(join(hub, '.apex', 'standards', 'ops.md'), '# ops\n\n> Owning surface: apps/web (no backticks).\n');
  // Absolute value — nonconforming, silent skip.
  writeFileSync(join(hub, '.apex', 'standards', 'abs.md'), '# abs\n\n> Owning surface: `/usr/local/src`.\n');
  // Value escaping the repo root — nonconforming, silent skip.
  writeFileSync(join(hub, '.apex', 'standards', 'esc.md'), '# esc\n\n> Owning surface: `../outside`.\n');

  const v = collectViolations(hub).filter((x) => /owning-surface directory does not exist/.test(x.msg));
  assert.deepEqual(v, [], JSON.stringify(collectViolations(hub)));
});

test('code-anchor: the Owning path core form is checked identically and modular leaves are not scanned', () => {
  const hub = mkdtempSync(join(tmpdir(), 'steepy-owner-dir-core-'));
  mkdirSync(join(hub, '.apex', 'standards', 'web'), { recursive: true });
  mkdirSync(join(hub, '.apex', 'standards', 'api'), { recursive: true });
  mkdirSync(join(hub, 'services', 'api'), { recursive: true });
  writeFileSync(join(hub, '.apex', '_INDEX.md'), [
    '# Index',
    '- [Web core](standards/web/web-core.md)',
    '- [Web auth](standards/web/web-auth.md)',
    '- [Api core](standards/api/api-core.md)',
    '',
  ].join('\n'));
  // Core citing a missing directory — error, same message shape as the single-file form.
  writeFileSync(join(hub, '.apex', 'standards', 'web', 'web-core.md'),
    '# web core\n\n> Owning path: `apps/ghost`. Read this before editing `apps/ghost`.\n');
  // Modular leaf (nested, not *-core.md) citing a missing directory — never scanned.
  writeFileSync(join(hub, '.apex', 'standards', 'web', 'web-auth.md'),
    '# web auth\n\n> Owning path: `apps/also-ghost`.\n');
  // Core citing an existing directory — silent.
  writeFileSync(join(hub, '.apex', 'standards', 'api', 'api-core.md'),
    '# api core\n\n> Owning path: `services/api`.\n');

  const all = collectViolations(hub);
  const v = all.filter((x) => /owning-surface directory does not exist/.test(x.msg));
  assert.equal(v.length, 1, JSON.stringify(all));
  assert.match(
    v[0].msg,
    /^code-anchor: \.apex\/standards\/web\/web-core\.md owning-surface directory does not exist: apps\/ghost$/,
  );
  assert.equal(captureMain([hub]).code, 1);
});

test('code-anchor: unrouted top-level standards are selected by shape for checks 10 and 11', () => {
  const hub = codeAnchorStandardHub('unrouted-standard', [
    '# web — Technical Standard',
    '',
    '> Owning surface: `missing/dir`.',
    '',
    '## Testing',
    '',
    '```sh',
    'node --test tests/missing.test.mjs',
    '```',
    '',
  ].join('\n'), {
    // This is an ordinary prose link, not a routing-table row. It keeps the
    // standard reachable while proving routing membership is irrelevant.
    indexText: '# Index\n\n- [Web reference](standards/web.md)\n',
  });

  const errors = collectViolations(hub)
    .filter((item) => item.level === 'error' && /^code-anchor:/u.test(item.msg))
    .map((item) => item.msg)
    .sort();
  assert.deepEqual(errors, [
    'code-anchor: .apex/standards/web.md Testing command cites missing path: tests/missing.test.mjs',
    'code-anchor: .apex/standards/web.md owning-surface directory does not exist: missing/dir',
  ].sort());
});

test('code-anchor: a Testing sh block citing a missing path-shaped file errors', () => {
  const hub = mkdtempSync(join(tmpdir(), 'steepy-testing-path-'));
  mkdirSync(join(hub, '.apex', 'standards'), { recursive: true });
  writeFileSync(join(hub, '.apex', '_INDEX.md'), '# Index\n- [Web](standards/web.md)\n');
  writeFileSync(join(hub, '.apex', 'standards', 'web.md'), [
    '# web — Technical Standard',
    '',
    '## Testing',
    '',
    '```sh',
    'node --test tests/web.test.mjs',
    '```',
    '',
  ].join('\n'));

  const all = collectViolations(hub);
  const v = all.filter((x) => /Testing command cites missing path/.test(x.msg));
  assert.equal(v.length, 1, JSON.stringify(all));
  assert.equal(v[0].level, 'error');
  assert.match(
    v[0].msg,
    /^code-anchor: \.apex\/standards\/web\.md Testing command cites missing path: tests\/web\.test\.mjs$/,
  );
  assert.equal(captureMain([hub]).code, 1);
});

test("code-anchor: npm test in a Testing block without scripts.test errors", () => {
  const hub = mkdtempSync(join(tmpdir(), 'steepy-testing-npm-test-'));
  mkdirSync(join(hub, '.apex', 'standards'), { recursive: true });
  writeFileSync(join(hub, 'package.json'), JSON.stringify({ name: 'demo', scripts: { lint: 'eslint .' } }));
  writeFileSync(join(hub, '.apex', '_INDEX.md'), '# Index\n- [Web](standards/web.md)\n');
  writeFileSync(join(hub, '.apex', 'standards', 'web.md'), [
    '# web — Technical Standard',
    '',
    '## Testing',
    '',
    '```sh',
    'npm test',
    '```',
    '',
  ].join('\n'));

  const all = collectViolations(hub);
  const v = all.filter((x) => /Testing command references missing npm script/.test(x.msg));
  assert.equal(v.length, 1, JSON.stringify(all));
  assert.equal(v[0].level, 'error');
  assert.match(
    v[0].msg,
    /^code-anchor: \.apex\/standards\/web\.md Testing command references missing npm script 'test'$/,
  );
  assert.equal(captureMain([hub]).code, 1);
});

test('code-anchor: npm run naming a missing script errors', () => {
  const hub = mkdtempSync(join(tmpdir(), 'steepy-testing-npm-run-'));
  mkdirSync(join(hub, '.apex', 'standards'), { recursive: true });
  writeFileSync(join(hub, 'package.json'), JSON.stringify({ name: 'demo', scripts: { test: 'node --test' } }));
  writeFileSync(join(hub, '.apex', '_INDEX.md'), '# Index\n- [Web](standards/web.md)\n');
  writeFileSync(join(hub, '.apex', 'standards', 'web.md'), [
    '# web — Technical Standard',
    '',
    '## Testing',
    '',
    '```sh',
    'npm run lint',
    '```',
    '',
  ].join('\n'));

  const all = collectViolations(hub);
  const v = all.filter((x) => /Testing command references missing npm script/.test(x.msg));
  assert.equal(v.length, 1, JSON.stringify(all));
  assert.match(
    v[0].msg,
    /^code-anchor: \.apex\/standards\/web\.md Testing command references missing npm script 'lint'$/,
  );
  assert.equal(captureMain([hub]).code, 1);
});

test('code-anchor: a hub with no package.json skips the npm half but still errors on dead paths', () => {
  const hub = mkdtempSync(join(tmpdir(), 'steepy-testing-no-pkg-'));
  mkdirSync(join(hub, '.apex', 'standards'), { recursive: true });
  writeFileSync(join(hub, '.apex', '_INDEX.md'), '# Index\n- [Web](standards/web.md)\n');
  writeFileSync(join(hub, '.apex', 'standards', 'web.md'), [
    '# web — Technical Standard',
    '',
    '## Testing',
    '',
    '```sh',
    'npm test',
    'npm run lint',
    'node --test tests/web.test.mjs',
    '```',
    '',
  ].join('\n'));

  const all = collectViolations(hub);
  const v = all.filter((x) => /Testing command/.test(x.msg));
  assert.equal(v.length, 1, JSON.stringify(all));
  assert.match(v[0].msg, /cites missing path: tests\/web\.test\.mjs$/);
  assert.equal(v.filter((x) => /npm script/.test(x.msg)).length, 0);
  assert.equal(captureMain([hub]).code, 1);
});

test('code-anchor: a heading inside a Testing sh fence does not truncate the section', () => {
  const hub = codeAnchorStandardHub('testing-fenced-heading', [
    '# web — Technical Standard',
    '',
    '## Testing',
    '',
    '```sh',
    '## This heading is command text inside the fence',
    'node --test tests/after-heading.test.mjs',
    '```',
    '',
    '## Conventions',
    '',
  ].join('\n'));

  const errors = collectViolations(hub).filter((item) => /Testing command/u.test(item.msg));
  assert.equal(errors.length, 1, JSON.stringify(errors));
  assert.equal(errors[0].level, 'error');
  assert.match(errors[0].msg, /cites missing path: tests\/after-heading\.test\.mjs$/u);
});

test('code-anchor: npm word boundaries reject npm tests and mynpm test', () => {
  const hub = codeAnchorStandardHub('testing-npm-word-boundaries', [
    '# web — Technical Standard',
    '',
    '## Testing',
    '',
    '```sh',
    'npm tests',
    'mynpm test',
    '```',
    '',
  ].join('\n'), {
    packageText: JSON.stringify({ scripts: {} }),
  });

  const errors = collectViolations(hub).filter((item) => /Testing command/u.test(item.msg));
  assert.deepEqual(errors, [], JSON.stringify(errors));
});

test('code-anchor: unparseable package.json skips npm checks but still enforces Testing paths', () => {
  const hub = codeAnchorStandardHub('testing-unparseable-package', [
    '# web — Technical Standard',
    '',
    '## Testing',
    '',
    '```sh',
    'npm test',
    'npm run lint',
    'node --test tests/missing.test.mjs',
    '```',
    '',
  ].join('\n'), {
    packageText: '{ this is not JSON',
  });

  const errors = collectViolations(hub).filter((item) => /Testing command/u.test(item.msg));
  assert.equal(errors.length, 1, JSON.stringify(errors));
  assert.match(errors[0].msg, /cites missing path: tests\/missing\.test\.mjs$/u);
  assert.doesNotMatch(errors[0].msg, /npm script/u);
});

test('code-anchor: parseable package.json with non-object scripts treats npm references as missing', () => {
  const hub = codeAnchorStandardHub('testing-non-object-scripts', [
    '# web — Technical Standard',
    '',
    '## Testing',
    '',
    '```sh',
    'npm test',
    'npm run lint',
    '```',
    '',
  ].join('\n'), {
    packageText: JSON.stringify({ scripts: 'not-an-object' }),
  });

  const errors = collectViolations(hub)
    .filter((item) => /Testing command references missing npm script/u.test(item.msg))
    .map((item) => item.msg)
    .sort();
  assert.deepEqual(errors, [
    "code-anchor: .apex/standards/web.md Testing command references missing npm script 'lint'",
    "code-anchor: .apex/standards/web.md Testing command references missing npm script 'test'",
  ].sort());
});

test('code-anchor: sh blocks outside the Testing section and Testing-less standards stay silent', () => {
  const hub = mkdtempSync(join(tmpdir(), 'steepy-testing-scope-'));
  mkdirSync(join(hub, '.apex', 'standards'), { recursive: true });
  writeFileSync(
    join(hub, '.apex', '_INDEX.md'),
    '# Index\n- [Web](standards/web.md)\n- [Api](standards/api.md)\n',
  );
  // web.md: a dead path and an npm invocation inside ## Conventions (NOT Testing)
  // — check 11 reads only ## Testing sections, so none of this is scanned.
  writeFileSync(join(hub, '.apex', 'standards', 'web.md'), [
    '# web — Technical Standard',
    '',
    '## Conventions',
    '',
    '```sh',
    'node --test tests/ghost.test.mjs',
    'npm test',
    '```',
    '',
  ].join('\n'));
  // api.md: the only Testing block under test — its dead token is the sole error.
  writeFileSync(join(hub, '.apex', 'standards', 'api.md'), [
    '# api — Technical Standard',
    '',
    '## Testing',
    '',
    '```sh',
    'node --test tests/api.test.mjs',
    '```',
    '',
  ].join('\n'));

  const all = collectViolations(hub);
  const v = all.filter((x) => /Testing command/.test(x.msg));
  assert.equal(v.length, 1, JSON.stringify(all));
  assert.match(
    v[0].msg,
    /^code-anchor: \.apex\/standards\/api\.md Testing command cites missing path: tests\/api\.test\.mjs$/,
  );
  assert.equal(v.filter((x) => /web\.md/.test(x.msg)).length, 0);
  assert.equal(captureMain([hub]).code, 1);
});

test('code-anchor: placeholder tokens are never reported and real commands stay green', () => {
  const hub = mkdtempSync(join(tmpdir(), 'steepy-testing-placeholder-'));
  mkdirSync(join(hub, '.apex', 'standards'), { recursive: true });
  mkdirSync(join(hub, 'tests'), { recursive: true });
  writeFileSync(join(hub, 'package.json'), JSON.stringify({ scripts: { test: 'node --test tests/web.test.mjs' } }));
  writeFileSync(join(hub, 'tests', 'web.test.mjs'), "import { test } from 'node:test';\n");
  writeFileSync(join(hub, '.apex', '_INDEX.md'), '# Index\n- [Web](standards/web.md)\n');
  // Placeholders are shape-rejected; the only real token is dead — exactly one error.
  writeFileSync(join(hub, '.apex', 'standards', 'web.md'), [
    '# web — Technical Standard',
    '',
    '## Testing',
    '',
    '```sh',
    'node --test tests/<suite>.test.mjs',
    'node --test {{pkg}}/tests/web.test.mjs',
    'node --test tests/gone.test.mjs',
    '```',
    '',
  ].join('\n'));

  const all = collectViolations(hub);
  const v = all.filter((x) => /Testing command cites missing path/.test(x.msg));
  assert.equal(v.length, 1, JSON.stringify(all));
  assert.match(v[0].msg, /cites missing path: tests\/gone\.test\.mjs$/);

  // A fully real command (existing scripts, existing path, comments/blanks skipped) stays green.
  const green = mkdtempSync(join(tmpdir(), 'steepy-testing-green-'));
  mkdirSync(join(green, '.apex', 'standards'), { recursive: true });
  mkdirSync(join(green, 'tests'), { recursive: true });
  writeFileSync(
    join(green, 'package.json'),
    JSON.stringify({ scripts: { test: 'node --test tests/web.test.mjs', lint: 'eslint .' } }),
  );
  writeFileSync(join(green, 'tests', 'web.test.mjs'), "import { test } from 'node:test';\n");
  writeFileSync(join(green, '.apex', '_INDEX.md'), '# Index\n- [Web](standards/web.md)\n');
  writeFileSync(join(green, '.apex', 'standards', 'web.md'), [
    '# web — Technical Standard',
    '',
    '## Testing',
    '',
    '```sh',
    '# a comment line, then a blank line below',
    '',
    'npm test',
    'npm run lint',
    'node --test tests/web.test.mjs',
    '```',
    '',
  ].join('\n'));
  const greenAll = collectViolations(green);
  assert.deepEqual(greenAll.filter((x) => x.level === 'error'), [], JSON.stringify(greenAll));
  assert.equal(captureMain([green]).code, 0);
});

test('code-anchor: the modular core form is scanned and a token dead in two sh blocks errors once', () => {
  const hub = mkdtempSync(join(tmpdir(), 'steepy-testing-core-'));
  mkdirSync(join(hub, '.apex', 'standards', 'web'), { recursive: true });
  writeFileSync(join(hub, '.apex', '_INDEX.md'), '# Index\n- [Web core](standards/web/web-core.md)\n');
  writeFileSync(join(hub, '.apex', 'standards', 'web', 'web-core.md'), [
    '# web core',
    '',
    '## Testing',
    '',
    '```sh',
    'node --test tests/web.test.mjs',
    '```',
    '',
    'Also from the fixture suite:',
    '',
    '```sh',
    'node --test tests/web.test.mjs',
    '```',
    '',
  ].join('\n'));

  const all = collectViolations(hub);
  const v = all.filter((x) => /Testing command cites missing path/.test(x.msg));
  assert.equal(v.length, 1, JSON.stringify(all));
  assert.match(
    v[0].msg,
    /^code-anchor: \.apex\/standards\/web\/web-core\.md Testing command cites missing path: tests\/web\.test\.mjs$/,
  );
  assert.equal(captureMain([hub]).code, 1);
});

test('routing-table standards links into .apex/work are rejected', () => {
  const hub = mkdtempSync(join(tmpdir(), 'steepy-routing-work-link-'));
  mkdirSync(join(hub, '.apex', 'work', 'standards'), { recursive: true });
  mkdirSync(join(hub, '.claude', 'agents'), { recursive: true });
  writeFileSync(join(hub, '.apex', 'work', 'standards', 'draft.md'), '# Draft\n');
  writeFileSync(join(hub, '.claude', 'agents', 'web-agent.md'), '# web-agent\n');
  writeFileSync(join(hub, '.apex', '_INDEX.md'), [
    '# Index',
    '',
    '| Surface | Docs | Agent | Skill |',
    '|---|---|---|---|',
    '| `web` | [Draft](work/standards/draft.md) | `web-agent` | — |',
  ].join('\n'));

  const v = collectViolations(hub).filter((x) => x.msg.includes('.apex/work'));
  assert.equal(v.length, 1, JSON.stringify(v));
  assert.match(v[0].msg, /stable docs must not link into \.apex\/work/);
  assert.equal(v[0].level, 'error');
});

test('standards and unmarked-agent FIFOs are rejected without blocking', {
  skip: !['darwin', 'linux'].includes(process.platform),
}, () => {
  const hub = mkdtempSync(join(tmpdir(), 'steepy-stable-fifos-'));
  mkdirSync(join(hub, '.apex', 'standards'), { recursive: true });
  mkdirSync(join(hub, '.claude', 'agents'), { recursive: true });
  writeFileSync(join(hub, '.apex', '_INDEX.md'), [
    '# Index',
    '- [Web](standards/web.md)',
    '',
    '| Surface | Docs | Agent | Skill |',
    '|---|---|---|---|',
    '| `web` | [standards/web.md](standards/web.md) | `web-agent` | — |',
    '',
  ].join('\n'));
  makeFifo(join(hub, '.apex', 'standards', 'web.md'));
  makeFifo(join(hub, '.claude', 'agents', 'web-agent.md'));

  const result = runValidator(hub);
  assert.notEqual(result.error?.code, 'ETIMEDOUT');
  assert.equal(result.status, 1, result.stderr);
  assert.match(result.stderr, /stable-read: \.apex\/standards\/web\.md is non-file/i);
  assert.match(result.stderr, /stable-read: \.claude\/agents\/web-agent\.md is non-file/i);
});

test('unmarked reverse routing requires canonical top-level agent identity and diagnoses nested namesakes', () => {
  const hub = mkdtempSync(join(tmpdir(), 'steepy-unmarked-agent-namesake-'));
  mkdirSync(join(hub, '.apex', 'standards'), { recursive: true });
  mkdirSync(join(hub, '.claude', 'agents', 'nested'), { recursive: true });
  writeFileSync(join(hub, '.apex', 'standards', 'web.md'), '# web\n');
  writeFileSync(join(hub, '.claude', 'agents', 'nested', 'web-agent.md'), '# web-agent\n');
  writeFileSync(join(hub, '.apex', '_INDEX.md'), [
    '# Index',
    '- [Web](standards/web.md)',
    '',
    '| Surface | Docs | Agent | Skill |',
    '|---|---|---|---|',
    '| `web` | [standards/web.md](standards/web.md) | `web-agent` | — |',
    '',
  ].join('\n'));

  const messages = collectViolations(hub).map((item) => item.msg).join('\n');
  assert.match(
    messages,
    /routing: agent 'web-agent' must use canonical top-level path \.claude\/agents\/web-agent\.md; found nested namesake at \.claude\/agents\/nested\/web-agent\.md/i,
  );
});

test('an oversized portable candidate is a controlled error, never absent provenance', () => {
  const hub = mkdtempSync(join(tmpdir(), 'steepy-portable-oversized-candidate-'));
  mkdirSync(join(hub, '.apex'));
  mkdirSync(join(hub, '.agents', 'skills', 'demo'), { recursive: true });
  writeFileSync(join(hub, '.apex', '_INDEX.md'), '# Index\n');
  const secret = 'REFUSED_GENERATED_MARKER_MUST_NOT_LEAK';
  writeFileSync(
    join(hub, '.agents', 'skills', 'demo', 'SKILL.md'),
    `<!-- steepy:generated:${secret}:v1 -->\n${'x'.repeat(1024 * 1024)}`,
  );

  const result = runValidator(hub);
  assert.equal(result.status, 1, result.stderr);
  assert.match(result.stderr, /stable-read: \.agents\/skills\/demo\/SKILL\.md exceeds 1048576 bytes/i);
  assert.doesNotMatch(result.stderr, new RegExp(secret));
});

const OVERSIZE_BYTES = 1024 * 1024 + 1;
const skippedOversizeWarn = (path) => (
  `stable-read: ${path} exceeds 1048576 bytes; skipped (not a steepy-apex contract file)`
);

test('an oversize third-party file at a non-contract provider path is a skipped warn, not an error', () => {
  const hub = mkdtempSync(join(tmpdir(), 'steepy-oversize-noncontract-'));
  putPortable(hub, '.apex/_INDEX.md', '# Index\n');
  const path = '.claude/skills/thirdparty/scripts/data/font-index.json';
  const secret = 'SKIPPED_OVERSIZE_MARKER_MUST_NOT_BE_READ';
  putPortable(hub, path, `<!-- steepy:generated:${secret}:v1 -->\n${'x'.repeat(OVERSIZE_BYTES)}`);

  assert.deepEqual(collectViolations(hub), [{ level: 'warn', msg: skippedOversizeWarn(path) }]);
  const cli = runValidator(hub);
  assert.equal(cli.status, 0, cli.stderr);
  assert.match(cli.stdout, /steepy validate-hub: OK/u);
  assert.ok(cli.stderr.includes(`warn: ${skippedOversizeWarn(path)}`), cli.stderr);
  assert.doesNotMatch(`${cli.stdout}\n${cli.stderr}`, new RegExp(secret, 'u'));
  const quiet = captureMain(['--quiet', hub]);
  assert.equal(quiet.code, 0, quiet.err);
  assert.equal(`${quiet.out}${quiet.err}`, '');
});

test('oversize binary files at non-contract paths in every provider namespace are skipped warns', () => {
  const hub = mkdtempSync(join(tmpdir(), 'steepy-oversize-noncontract-binary-'));
  putPortable(hub, '.apex/_INDEX.md', '# Index\n');
  const paths = [
    '.agents/skills/thirdparty/data/index.json',
    '.claude/skills/thirdparty/references/guide.md',
    '.codex/vendor/thirdparty/model',
    '.opencode/plugins/thirdparty/font.woff2',
  ];
  for (const path of paths) putPortable(hub, path, Buffer.alloc(OVERSIZE_BYTES, 0xff));

  const violations = collectViolations(hub);
  assert.deepEqual(violations.filter(({ level }) => level === 'error'), []);
  assert.deepEqual(violations.map(({ msg }) => msg).sort(), paths.map(skippedOversizeWarn).sort());
  assert.equal(runValidator(hub).status, 0);
});

test('an oversize file at every contract provider path stays a stable-read error', () => {
  for (const path of [
    '.claude/agents/web-agent.md',
    '.claude/agents/team/helper.md',
    '.codex/agents/web-agent.toml',
    '.opencode/agents/web-agent.md',
    '.claude/skills/thirdparty/SKILL.md',
    '.claude/skills/thirdparty/nested/SKILL.md',
    '.agents/skills/demo-bootstrap/SKILL.md',
    '.agents/skills/thirdparty/nested/SKILL.md',
  ]) {
    const hub = mkdtempSync(join(tmpdir(), 'steepy-oversize-contract-'));
    putPortable(hub, '.apex/_INDEX.md', '# Index\n');
    putPortable(hub, path, 'x'.repeat(OVERSIZE_BYTES));

    const violations = collectViolations(hub);
    assert.ok(
      violations.some(({ level, msg }) => level === 'error' && msg === `stable-read: ${path} exceeds 1048576 bytes`),
      `${path}: ${JSON.stringify(violations)}`,
    );
    assert.ok(!violations.some(({ msg }) => msg.includes('skipped')), path);
    const cli = runValidator(hub);
    assert.equal(cli.status, 1, path);
    assert.ok(cli.stderr.includes(`stable-read: ${path} exceeds 1048576 bytes`), cli.stderr);
  }
});

test('an active portable project errors on an oversize contract file and only warns on a third-party one', () => {
  const thirdParty = portableHub();
  putPortable(thirdParty, '.claude/skills/thirdparty/SKILL.md', '# Third-party skill\n');
  const data = '.claude/skills/thirdparty/scripts/data/font-index.json';
  putPortable(thirdParty, data, 'x'.repeat(OVERSIZE_BYTES));
  const violations = collectViolations(thirdParty);
  assert.deepEqual(violations.filter(({ level }) => level === 'error'), []);
  assert.ok(violations.some(({ level, msg }) => level === 'warn' && msg === skippedOversizeWarn(data)));
  assert.equal(runValidator(thirdParty).status, 0);

  for (const path of [
    '.claude/agents/web-agent.md',
    '.codex/agents/web-agent.toml',
    '.opencode/agents/web-agent.md',
    '.agents/skills/portable-demo-bootstrap/SKILL.md',
    '.claude/skills/portable-demo-bootstrap/SKILL.md',
  ]) {
    const hub = portableHub();
    putPortable(hub, path, 'x'.repeat(OVERSIZE_BYTES));
    const cli = runValidator(hub);
    assert.equal(cli.status, 1, path);
    assert.ok(cli.stderr.includes(`stable-read: ${path} exceeds 1048576 bytes`), `${path}: ${cli.stderr}`);
    assert.doesNotMatch(cli.stderr, /skipped/u, path);
  }
});

test('permission-denied portable candidates and nested namespaces return controlled errors', {
  skip: process.platform === 'win32' || process.getuid?.() === 0,
}, () => {
  const candidateHub = mkdtempSync(join(tmpdir(), 'steepy-portable-unreadable-candidate-'));
  mkdirSync(join(candidateHub, '.apex'));
  mkdirSync(join(candidateHub, '.codex'));
  writeFileSync(join(candidateHub, '.apex', '_INDEX.md'), '# Index\n');
  const candidate = join(candidateHub, '.codex', 'relocated.toml');
  writeFileSync(candidate, '# steepy:generated:REFUSED_PERMISSION_MARKER:v1\n');
  chmodSync(candidate, 0o000);
  try {
    let candidateViolations;
    assert.doesNotThrow(() => { candidateViolations = collectViolations(candidateHub); });
    assert.match(
      candidateViolations.map((item) => item.msg).join('\n'),
      /stable-read: \.codex\/relocated\.toml could not be opened safely/i,
    );
    const cli = runValidator(candidateHub);
    assert.equal(cli.status, 1, cli.stderr);
    assert.doesNotMatch(cli.stderr, /REFUSED_PERMISSION_MARKER|at .*validate-hub\.mjs/i);
  } finally {
    chmodSync(candidate, 0o600);
  }

  const namespaceHub = mkdtempSync(join(tmpdir(), 'steepy-portable-unreadable-namespace-'));
  mkdirSync(join(namespaceHub, '.apex'));
  mkdirSync(join(namespaceHub, '.opencode', 'nested'), { recursive: true });
  writeFileSync(join(namespaceHub, '.apex', '_INDEX.md'), '# Index\n');
  const nested = join(namespaceHub, '.opencode', 'nested');
  chmodSync(nested, 0o000);
  try {
    let namespaceViolations;
    assert.doesNotThrow(() => { namespaceViolations = collectViolations(namespaceHub); });
    assert.match(
      namespaceViolations.map((item) => item.msg).join('\n'),
      /stable-read: \.opencode\/nested is unreadable/i,
    );
    const cli = runValidator(namespaceHub);
    assert.equal(cli.status, 1, cli.stderr);
    assert.doesNotMatch(cli.stderr, /at .*validate-hub\.mjs/i);
  } finally {
    chmodSync(nested, 0o700);
  }
});

test('terminal slash and dot require a directory without rejecting actual directories', () => {
  const hub = mkdtempSync(join(tmpdir(), 'steepy-terminal-directory-semantics-'));
  mkdirSync(join(hub, '.apex'));
  mkdirSync(join(hub, 'ordinary-dir'));
  writeFileSync(join(hub, 'ordinary.txt'), 'ordinary file\n');
  writeFileSync(join(hub, '.apex', '_INDEX.md'), [
    '# Index',
    '- [file slash](../ordinary.txt/)',
    '- [file dot](../ordinary.txt/.)',
    '- [directory slash](../ordinary-dir/)',
    '- [directory dot](../ordinary-dir/.)',
    '',
  ].join('\n'));

  const physicalErrors = collectViolations(hub).filter((item) => item.msg.startsWith('stable-read:'));
  assert.equal(physicalErrors.length, 2, JSON.stringify(physicalErrors));
  assert.match(physicalErrors[0].msg, /\.apex\/\.\.\/ordinary\.txt\/.*non-directory component/i);
  assert.match(physicalErrors[1].msg, /\.apex\/\.\.\/ordinary\.txt\/\..*non-directory component/i);
  assert.ok(physicalErrors.every((item) => !item.msg.includes('ordinary-dir')));
});

test('portable provenance discovers unconventional ordinary filenames in every provider namespace', () => {
  const cases = [
    ['agents', '.agents/skills/demo/RENAMED.md'],
    ['claude', '.claude/agents/renamed.txt'],
    ['codex', '.codex/nested/renamed.txt'],
    ['opencode', '.opencode/agents/renamed'],
  ];
  for (const [artifact, path] of cases) {
    const hub = mkdtempSync(join(tmpdir(), `steepy-portable-unconventional-${artifact}-`));
    putPortable(hub, '.apex/_INDEX.md', '# Index\n');
    putPortable(hub, path, `<!-- steepy:generated:orphan-${artifact}:v1 -->\n`);

    const messages = portableErrors(hub).map(({ msg }) => msg).join('\n');
    assert.match(messages, new RegExp(`portable-v1:.*orphan-${artifact}.*${path.replaceAll('.', '\\.')}`), path);
    assert.equal(runValidator(hub).status, 1, path);
  }
});

test('portable provenance excludes only exact node_modules directory subtrees', () => {
  const excluded = mkdtempSync(join(tmpdir(), 'steepy-portable-excluded-node-modules-'));
  putPortable(excluded, '.apex/_INDEX.md', '# Index\n');
  for (const provider of ['.agents', '.claude', '.codex', '.opencode']) {
    putPortable(
      excluded,
      `${provider}/node_modules/nested/renamed.any`,
      `<!-- steepy:generated:excluded-${provider.slice(1)}:v1 -->\n`,
    );
  }
  assert.deepEqual(collectViolations(excluded), []);
  assert.equal(runValidator(excluded).status, 0);

  for (const [artifact, path] of [
    ['dash', '.agents/node_modules-copy/renamed.any'],
    ['suffix', '.claude/node_modulesx/renamed.any'],
    ['singular', '.codex/node_module/renamed.any'],
    ['case', '.opencode/Node_Modules/renamed.any'],
    ['file', '.codex/node_modules'],
  ]) {
    const hub = mkdtempSync(join(tmpdir(), `steepy-portable-node-modules-near-${artifact}-`));
    putPortable(hub, '.apex/_INDEX.md', '# Index\n');
    putPortable(hub, path, `<!-- steepy:generated:near-${artifact}:v1 -->\n`);
    const messages = portableErrors(hub).map(({ msg }) => msg).join('\n');
    assert.match(messages, new RegExp(`portable-v1:.*near-${artifact}.*${path.replaceAll('.', '\\.')}`), path);
    assert.equal(runValidator(hub).status, 1, path);
  }
});

test('unmarked presence, agent routing, and skill scans exclude node_modules at every depth', () => {
  const cases = [
    [
      'agent-unmarked',
      '.claude/agents/node_modules/pkg/agent.md',
      '# dependency agent\n',
    ],
    [
      'agent-generated-deep',
      '.claude/agents/team/node_modules/pkg/generated.md',
      '<!-- steepy:generated:excluded-agent:v1 -->\n',
    ],
    [
      'skill-unmarked',
      '.claude/skills/demo/node_modules/pkg/SKILL.md',
      '# Dependency\n[standard](standards/DEPENDENCY_SENTINEL.md)\n',
    ],
    [
      'skill-generated-deep',
      '.claude/skills/demo/nested/node_modules/pkg/SKILL.md',
      '<!-- steepy:generated:excluded-skill:v1 -->\n[standard](standards/GENERATED_SENTINEL.md)\n',
    ],
  ];

  for (const [name, path, content] of cases) {
    const hub = mkdtempSync(join(tmpdir(), `steepy-unmarked-node-modules-${name}-`));
    putPortable(hub, '.apex/_INDEX.md', '# Index\n');
    putPortable(hub, path, content);

    assert.deepEqual(collectViolations(hub), [], path);
    const quiet = captureMain(['--quiet', hub]);
    assert.equal(quiet.code, 0, `${path}: ${quiet.err}`);
    assert.equal(quiet.err, '', path);
    assert.doesNotMatch(quiet.out, /DEPENDENCY_SENTINEL|GENERATED_SENTINEL/u, path);
  }
});

test('oversized files and descendant symlinks inside excluded node_modules are never visited', () => {
  const hub = mkdtempSync(join(tmpdir(), 'steepy-unmarked-node-modules-unvisited-'));
  const external = mkdtempSync(join(tmpdir(), 'steepy-unmarked-node-modules-external-'));
  putPortable(hub, '.apex/_INDEX.md', '# Index\n');
  putPortable(
    hub,
    '.claude/agents/team/node_modules/pkg/generated.md',
    `<!-- steepy:generated:OVERSIZED_DEPENDENCY_SENTINEL:v1 -->\n${'x'.repeat(1024 * 1024)}`,
  );
  const linkedSkill = join(hub, '.claude', 'skills', 'demo', 'node_modules', 'pkg', 'SKILL.md');
  mkdirSync(dirname(linkedSkill), { recursive: true });
  putPortable(external, 'skill.md', '# Dependency\n[standard](standards/LINK_TARGET_SENTINEL.md)\n');
  symlinkSync(join(external, 'skill.md'), linkedSkill);

  let violations;
  assert.doesNotThrow(() => { violations = collectViolations(hub); });
  assert.deepEqual(violations, []);
  const quiet = captureMain(['--quiet', hub]);
  assert.equal(quiet.code, 0, quiet.err);
  assert.equal(quiet.err, '');
  assert.doesNotMatch(
    `${quiet.out}\n${quiet.err}`,
    /OVERSIZED_DEPENDENCY_SENTINEL|LINK_TARGET_SENTINEL/u,
  );
});

test('unreadable ordinary descendants inside excluded node_modules are never visited', {
  skip: process.platform === 'win32' || process.getuid?.() === 0,
}, () => {
  const hub = mkdtempSync(join(tmpdir(), 'steepy-unmarked-node-modules-unreadable-'));
  putPortable(hub, '.apex/_INDEX.md', '# Index\n');
  const unreadable = join(hub, '.claude', 'agents', 'deep', 'node_modules', 'pkg', 'unreadable.md');
  putPortable(hub, '.claude/agents/deep/node_modules/pkg/unreadable.md', '# dependency agent\n');
  chmodSync(unreadable, 0o000);
  try {
    let violations;
    assert.doesNotThrow(() => { violations = collectViolations(hub); });
    assert.deepEqual(violations, []);
    const quiet = captureMain(['--quiet', hub]);
    assert.equal(quiet.code, 0, quiet.err);
    assert.equal(quiet.err, '');
  } finally {
    chmodSync(unreadable, 0o600);
  }
});

test('a symlink named node_modules is refused without traversing its synthetic target', () => {
  const hub = mkdtempSync(join(tmpdir(), 'steepy-portable-node-modules-link-'));
  const external = mkdtempSync(join(tmpdir(), 'steepy-portable-node-modules-link-target-'));
  putPortable(hub, '.apex/_INDEX.md', '# Index\n');
  mkdirSync(join(hub, '.codex'));
  const secret = 'NODE_MODULES_LINK_TARGET_MUST_NOT_BE_READ';
  putPortable(external, 'nested/renamed.any', `<!-- steepy:generated:${secret}:v1 -->\n`);
  symlinkSync(external, join(hub, '.codex', 'node_modules'), 'dir');

  const result = runValidator(hub);
  assert.equal(result.status, 1, result.stderr);
  assert.match(result.stderr, /stable-read: \.codex\/node_modules is symlink/i);
  assert.doesNotMatch(`${result.stdout}\n${result.stderr}`, new RegExp(secret));
});

test('a node_modules symlink at an unmarked scan boundary remains a controlled refusal', () => {
  const hub = mkdtempSync(join(tmpdir(), 'steepy-unmarked-node-modules-boundary-link-'));
  const external = mkdtempSync(join(tmpdir(), 'steepy-unmarked-node-modules-boundary-target-'));
  putPortable(hub, '.apex/_INDEX.md', '# Index\n');
  mkdirSync(join(hub, '.claude', 'agents'), { recursive: true });
  const secret = 'DEPENDENCY_BOUNDARY_TARGET_MUST_NOT_BE_READ';
  putPortable(external, 'pkg/agent.md', `# ${secret}\n`);
  symlinkSync(external, join(hub, '.claude', 'agents', 'node_modules'), 'dir');

  const result = runValidator(hub);
  assert.equal(result.status, 1, result.stderr);
  assert.match(result.stderr, /stable-read: \.claude\/agents\/node_modules is symlink/i);
  assert.doesNotMatch(`${result.stdout}\n${result.stderr}`, new RegExp(secret));
});

test('a real linked worktree inside the repository is not scanned', () => {
  const hub = portableHub();
  const git = (...args) => {
    const result = spawnSync('git', args, { cwd: hub, encoding: 'utf8' });
    assert.equal(result.status, 0, result.stderr);
  };
  putPortable(hub, 'apps/web/index.js', '');
  git('init', '-q');
  git('add', '-A');
  git('-c', 'user.name=Test', '-c', 'user.email=test@example.com', 'commit', '-q', '-m', 'baseline');
  git('worktree', 'add', '-q', '--detach', '.claude/worktrees/feature');
  git('worktree', 'add', '-q', '--detach', '.worktrees/feature');

  assert.deepEqual(collectViolations(hub), []);
  assert.equal(runValidator(hub).status, 0);

  // A worktree's own run still lints that checkout; its root `.git` is a pointer too.
  const nested = join(hub, '.claude', 'worktrees', 'feature');
  assert.deepEqual(collectViolations(nested), []);
  putPortable(nested, '.apex/orphan.md', '# Orphan\n');
  assert.match(
    collectViolations(nested).map(({ msg }) => msg).join('\n'),
    /anti-orphan: \.apex\/orphan\.md/u,
  );
  assert.deepEqual(collectViolations(hub), []);
});

test('every stable walker skips a linked worktree subtree without visiting it', () => {
  const external = mkdtempSync(join(tmpdir(), 'steepy-linked-worktree-external-'));
  putPortable(external, 'skill.md', '# LINK_TARGET_SENTINEL\n');
  for (const [label, pointer] of [
    ['absolute', 'gitdir: /elsewhere/repo/.git/worktrees/feature\n'],
    ['relative', 'gitdir: ../../../.git/worktrees/feature\n'],
    ['crlf', 'gitdir: C:/repo/.git/worktrees/feature\r\n'],
    ['backslash', 'gitdir: C:\\repo\\.git\\worktrees\\feature\n'],
    ['no-newline', 'gitdir: /elsewhere/repo/.git/worktrees/feature'],
    ['of-a-submodule', 'gitdir: ../../../.git/modules/pack/worktrees/feature\n'],
  ]) {
    const hub = mkdtempSync(join(tmpdir(), `steepy-linked-worktree-${label}-`));
    putPortable(hub, '.apex/_INDEX.md', '# Index\n');
    for (const root of [
      '.agents/feature',
      '.claude/worktrees/feature',
      '.claude/agents/feature',
      '.claude/skills/feature',
      '.codex/nested/feature',
      '.opencode/feature',
      '.apex/feature',
      'apps/feature',
      'libs/feature',
    ]) {
      putPortable(hub, `${root}/.git`, pointer);
      putPortable(hub, `${root}/agent.md`, '# HIDDEN_SENTINEL\n');
      putPortable(hub, `${root}/SKILL.md`, '[standard](standards/HIDDEN_SENTINEL.md)\n');
      putPortable(hub, `${root}/CLAUDE.md`, '# HIDDEN_SENTINEL\n');
      putPortable(hub, `${root}/renamed.any`, '<!-- steepy:generated:HIDDEN_SENTINEL:v1 -->\n');
      putPortable(
        hub,
        `${root}/oversized.any`,
        `<!-- steepy:generated:HIDDEN_SENTINEL:v1 -->\n${'x'.repeat(1024 * 1024)}`,
      );
      symlinkSync(join(external, 'skill.md'), join(hub, root, 'linked.md'));
    }

    assert.deepEqual(collectViolations(hub, { enforceSingleClaudeMd: true }), [], label);
    const quiet = captureMain(['--quiet', '--single-claude', hub]);
    assert.equal(quiet.code, 0, `${label}: ${quiet.err}`);
    assert.doesNotMatch(`${quiet.out}\n${quiet.err}`, /HIDDEN_SENTINEL|LINK_TARGET_SENTINEL/u, label);
  }
});

test('only a linked-worktree pointer hides a directory: submodules and near-names stay scanned', () => {
  const pointerFile = (content) => (hub, directory) => putPortable(hub, `${directory}/.git`, content);
  for (const [label, arrange] of [
    ['submodule', pointerFile('gitdir: ../../../.git/modules/pack\n')],
    ['submodule-in-worktree', pointerFile('gitdir: /repo/.git/worktrees/feature/modules/pack\n')],
    ['near-name-parent', pointerFile('gitdir: /repo/.git/worktrees-old/feature\n')],
    ['bare-worktrees-dir', pointerFile('gitdir: /repo/.git/worktrees\n')],
    ['no-parent', pointerFile('gitdir: worktrees/feature\n')],
    ['no-prefix', pointerFile('/repo/.git/worktrees/feature\n')],
    ['extra-line', pointerFile('gitdir: /repo/.git/worktrees/feature\nextra\n')],
    ['empty-file', pointerFile('')],
    ['git-directory', (hub, directory) => putPortable(hub, `${directory}/.git/HEAD`, 'ref: refs/heads/main\n')],
    ['git-symlink', (hub, directory) => {
      const target = mkdtempSync(join(tmpdir(), 'steepy-linked-worktree-pointer-'));
      putPortable(target, 'pointer', 'gitdir: /repo/.git/worktrees/feature\n');
      symlinkSync(join(target, 'pointer'), join(hub, directory, '.git'));
    }],
    ['git-fifo', (hub, directory) => makeFifo(join(hub, directory, '.git'))],
    ['no-git', () => {}],
  ]) {
    const hub = mkdtempSync(join(tmpdir(), `steepy-linked-worktree-near-${label}-`));
    putPortable(hub, '.apex/_INDEX.md', '# Index\n');
    const directory = '.claude/worktrees/feature';
    putPortable(hub, `${directory}/renamed.any`, `<!-- steepy:generated:near-${label}:v1 -->\n`);
    arrange(hub, directory);

    const messages = portableErrors(hub).map(({ msg }) => msg).join('\n');
    assert.match(messages, new RegExp(`portable-v1:.*near-${label}.*renamed\\.any`), label);
    assert.equal(runValidator(hub).status, 1, label);
  }

  // The walk's own start is never tested: a provider namespace checked out on its own is the mount.
  const mounted = mkdtempSync(join(tmpdir(), 'steepy-linked-worktree-start-'));
  putPortable(mounted, '.apex/_INDEX.md', '# Index\n');
  putPortable(mounted, '.claude/.git', 'gitdir: /repo/.git/worktrees/feature\n');
  putPortable(mounted, '.claude/renamed.any', '<!-- steepy:generated:near-start:v1 -->\n');
  assert.match(
    portableErrors(mounted).map(({ msg }) => msg).join('\n'),
    /portable-v1:.*near-start.*renamed\.any/u,
  );
});

// A plugin package as installed under `.agents/plugins/<name>`: it carries generated markers
// for an expected artifact and for a non-slug ID, an oversize SKILL.md and a broken symlink.
function fillFakePlugin(hub, directory) {
  putPortable(hub, `${directory}/skills/demo/SKILL.md`, '<!-- steepy:generated:web-agent-claude:v1 -->\n');
  putPortable(hub, `${directory}/notes.any`, '<!-- steepy:generated:Not_A_Slug:v1 -->\n');
  putPortable(hub, `${directory}/skills/big/SKILL.md`, `# big\n${'x'.repeat(1024 * 1024 + 1)}`);
  symlinkSync(join(hub, 'no-such-target'), join(hub, directory, 'broken-link'));
}

const PLUGIN_INSTALL_SHAPES = [
  ['plain copy', (hub) => fillFakePlugin(hub, '.agents/plugins/steepy-apex')],
  ['clone', (hub) => {
    fillFakePlugin(hub, '.agents/plugins/steepy-apex');
    putPortable(hub, '.agents/plugins/steepy-apex/.git/HEAD', 'ref: refs/heads/main\n');
  }],
  ['submodule', (hub) => {
    fillFakePlugin(hub, '.agents/plugins/steepy-apex');
    putPortable(hub, '.agents/plugins/steepy-apex/.git', 'gitdir: ../../../.git/modules/steepy-apex\n');
  }],
  ['symlinked plugin', (hub) => {
    const external = mkdtempSync(join(tmpdir(), 'steepy-plugin-external-'));
    fillFakePlugin(external, 'pkg');
    mkdirSync(join(hub, '.agents', 'plugins'), { recursive: true });
    symlinkSync(join(external, 'pkg'), join(hub, '.agents', 'plugins', 'steepy-apex'), 'dir');
  }],
  ['plugins folder as a symlink', (hub) => {
    const external = mkdtempSync(join(tmpdir(), 'steepy-plugin-external-'));
    fillFakePlugin(external, 'steepy-apex');
    mkdirSync(join(hub, '.agents'), { recursive: true });
    symlinkSync(external, join(hub, '.agents', 'plugins'), 'dir');
  }],
  ['plugins as an ordinary file', (hub) => {
    putPortable(hub, '.agents/plugins', '<!-- steepy:generated:Not_A_Slug:v1 -->\n');
  }],
  ['plugins as a FIFO', (hub) => {
    mkdirSync(join(hub, '.agents'), { recursive: true });
    makeFifo(join(hub, '.agents', 'plugins'));
  }],
];

for (const [label, arrange] of PLUGIN_INSTALL_SHAPES) {
  test(`the installed plugins folder is skipped whatever it holds: ${label}`, {
    skip: label.endsWith('FIFO') && process.platform === 'win32',
  }, () => {
    const hub = portableHub();
    putPortable(hub, 'apps/web/index.js', '');
    arrange(hub);
    assert.deepEqual(collectViolations(hub), [], label);
    const result = runValidator(hub);
    assert.equal(result.status, 0, `${label}: ${result.stdout}${result.stderr}`);
  });
}

test('an unreadable installed plugins folder is skipped without a report', {
  skip: process.platform === 'win32' || process.getuid?.() === 0,
}, () => {
  const hub = portableHub();
  putPortable(hub, 'apps/web/index.js', '');
  fillFakePlugin(hub, '.agents/plugins/steepy-apex');
  const folder = join(hub, '.agents', 'plugins');
  chmodSync(folder, 0o000);
  try {
    assert.deepEqual(collectViolations(hub), []);
    assert.equal(runValidator(hub).status, 0);
  } finally {
    chmodSync(folder, 0o755);
  }
});

test('only the exact .agents/plugins path is skipped: near names and other plugins folders stay scanned', () => {
  for (const [label, path] of [
    ['near-name', '.agents/plugins-old/pkg/renamed.any'],
    ['nested', '.agents/nested/plugins/pkg/renamed.any'],
    ['skills', '.agents/skills/plugins/pkg/renamed.any'],
    ['claude', '.claude/plugins/pkg/renamed.any'],
  ]) {
    const hub = mkdtempSync(join(tmpdir(), `steepy-plugins-near-${label}-`));
    putPortable(hub, '.apex/_INDEX.md', '# Index\n');
    putPortable(hub, path, `<!-- steepy:generated:near-${label}:v1 -->\n`);
    const messages = portableErrors(hub).map(({ msg }) => msg).join('\n');
    assert.match(messages, new RegExp(`portable-v1:.*near-${label}.*renamed\\.any`), label);
    assert.equal(runValidator(hub).status, 1, label);
  }
});

test('renamed nested copies remain duplicate and wrong-target provenance beside a canonical set', () => {
  const hub = portableHub();
  const copies = [
    ['.agents/skills/portable-demo-bootstrap/SKILL.md', '.agents/nested/bootstrap.copy', 'portable-demo-bootstrap'],
    ['.claude/agents/web-agent.md', '.claude/nested/web-agent.copy', 'web-agent-claude'],
    ['.codex/agents/web-agent.toml', '.codex/nested/web-agent.copy', 'web-agent-codex'],
    ['.opencode/agents/web-agent.md', '.opencode/nested/web-agent.copy', 'web-agent-opencode'],
  ];
  for (const [canonical, relocated] of copies) {
    putPortable(hub, relocated, readFileSync(join(hub, canonical), 'utf8'));
  }

  const messages = portableErrors(hub).map(({ msg }) => msg).join('\n');
  for (const [, relocated, artifactId] of copies) {
    assert.match(messages, new RegExp(`portable-v1:.*${artifactId}.*duplicate provenance`), artifactId);
    assert.match(
      messages,
      new RegExp(`portable-v1:.*${artifactId}.*wrong target.*${relocated.replaceAll('.', '\\.')}`),
      relocated,
    );
  }
  assert.equal(runValidator(hub).status, 1);
});

test('refused package metadata is a controlled error, distinct from absent or malformed JSON', {
  skip: !['darwin', 'linux'].includes(process.platform),
}, () => {
  const standard = [
    '# web — Technical Standard',
    '',
    '## Testing',
    '',
    '```sh',
    'npm test',
    '```',
    '',
  ].join('\n');

  const linked = codeAnchorStandardHub('package-link', standard);
  mkdirSync(join(linked, '.apex', 'work'), { recursive: true });
  const secret = 'PACKAGE_WORK_SENTINEL_MUST_NOT_LEAK';
  writeFileSync(join(linked, '.apex', 'work', 'sentinel.json'), JSON.stringify({ secret }));
  symlinkSync(join(linked, '.apex', 'work', 'sentinel.json'), join(linked, 'package.json'));
  const linkedResult = runValidator(linked);
  assert.equal(linkedResult.status, 1, linkedResult.stderr);
  assert.match(linkedResult.stderr, /stable-read: package\.json is symlink/i);
  assert.doesNotMatch(`${linkedResult.stdout}\n${linkedResult.stderr}`, new RegExp(secret));

  const oversized = codeAnchorStandardHub('package-oversized', standard, {
    packageText: JSON.stringify({ scripts: { test: 'node --test' }, padding: 'x'.repeat(1024 * 1024) }),
  });
  const oversizedResult = runValidator(oversized);
  assert.equal(oversizedResult.status, 1, oversizedResult.stderr);
  assert.match(oversizedResult.stderr, /stable-read: package\.json exceeds 1048576 bytes/i);

  const fifoHub = codeAnchorStandardHub('package-fifo', standard);
  makeFifo(join(fifoHub, 'package.json'));
  const fifoResult = runValidator(fifoHub);
  assert.notEqual(fifoResult.error?.code, 'ETIMEDOUT');
  assert.equal(fifoResult.status, 1, fifoResult.stderr);
  assert.match(fifoResult.stderr, /stable-read: package\.json is non-file/i);

  const absent = codeAnchorStandardHub('package-absent', standard);
  assert.equal(collectViolations(absent).some(({ msg }) => /package\.json/u.test(msg)), false);
  const malformed = codeAnchorStandardHub('package-malformed-safe', standard, {
    packageText: '{ safely read but malformed JSON',
  });
  assert.equal(collectViolations(malformed).some(({ msg }) => /package\.json/u.test(msg)), false);
});

test('permission-denied package metadata returns controlled violations without throwing', {
  skip: process.platform === 'win32' || process.getuid?.() === 0,
}, () => {
  const hub = codeAnchorStandardHub('package-unreadable', [
    '# web — Technical Standard',
    '',
    '## Testing',
    '',
    '```sh',
    'npm test',
    '```',
    '',
  ].join('\n'), {
    packageText: JSON.stringify({ scripts: { test: 'node --test' } }),
  });
  const manifest = join(hub, 'package.json');
  chmodSync(manifest, 0o000);
  try {
    let violations;
    assert.doesNotThrow(() => { violations = collectViolations(hub); });
    assert.match(
      violations.map(({ msg }) => msg).join('\n'),
      /stable-read: package\.json could not be opened safely/i,
    );
    const cli = runValidator(hub);
    assert.equal(cli.status, 1, cli.stderr);
    assert.doesNotMatch(cli.stderr, /at .*validate-hub\.mjs/i);
  } finally {
    chmodSync(manifest, 0o600);
  }
});

// Inception area exclusion (.apex/inception/**). These blocks mirror the
// .apex/work exclusion coverage above. Every new block resolves its temporary
// root with realpathSync and removes it in `finally`.
import { linkSync, realpathSync } from 'node:fs';

function inceptionTempRoot(suffix) {
  return realpathSync(mkdtempSync(join(tmpdir(), `steepy-inception-${suffix}-`)));
}

test('inception area files with broken links and orphan Markdown are ignored by stable hub scans', () => {
  const hub = inceptionTempRoot('ignored');
  try {
    mkdirSync(join(hub, '.apex', 'inception', 'project'), { recursive: true });
    writeFileSync(join(hub, '.apex', '_INDEX.md'), '# Index\n');
    writeFileSync(
      join(hub, '.apex', 'inception', 'project', 'decision-register.md'),
      '# Register\n[Broken](missing.md)\n',
    );
    writeFileSync(join(hub, '.apex', 'inception', 'orphan.md'), '# Orphan\n');

    assert.deepEqual(collectViolations(hub), []);
    const cli = runValidator(hub);
    assert.equal(cli.status, 0, cli.stderr);
    assert.match(cli.stdout, /OK — doc graph is coherent/);
    assert.doesNotMatch(`${cli.stdout}\n${cli.stderr}`, /\.apex\/inception/u);
  } finally {
    rmSync(hub, { recursive: true, force: true });
  }
});

test('stable hub docs must not link into the .apex/inception area', () => {
  const hub = inceptionTempRoot('link');
  try {
    mkdirSync(join(hub, '.apex', 'inception', 'project'), { recursive: true });
    writeFileSync(join(hub, '.apex', 'inception', 'project', 'decision-register.md'), '# Register\n');
    writeFileSync(join(hub, '.apex', 'inception', 'run.json'), '{}\n');
    writeFileSync(join(hub, '.apex', '_INDEX.md'), [
      '# Index',
      '- [Guide](guide.md)',
      '- [Register](inception/project/decision-register.md)',
      '',
    ].join('\n'));
    writeFileSync(join(hub, '.apex', 'guide.md'), '# Guide\n- [Run](./inception/run.json)\n');

    assert.deepEqual(collectViolations(hub), [
      {
        level: 'error',
        msg: 'stable docs must not link into .apex/inception: .apex/_INDEX.md -> inception/project/decision-register.md',
      },
      {
        level: 'error',
        msg: 'stable docs must not link into .apex/inception: .apex/guide.md -> ./inception/run.json',
      },
    ]);
  } finally {
    rmSync(hub, { recursive: true, force: true });
  }
});

test('routing-table links into .apex/inception are rejected once', () => {
  const hub = inceptionTempRoot('routing-link');
  try {
    mkdirSync(join(hub, '.apex', 'inception', 'project', 'standards'), { recursive: true });
    mkdirSync(join(hub, '.claude', 'agents'), { recursive: true });
    writeFileSync(join(hub, '.apex', 'inception', 'project', 'standards', 'web.md'), '# Draft\n');
    writeFileSync(join(hub, '.claude', 'agents', 'web-agent.md'), '# web-agent\n');
    writeFileSync(join(hub, '.apex', '_INDEX.md'), [
      '# Index',
      '',
      '| Surface | Docs | Agent | Skill |',
      '|---|---|---|---|',
      '| `web` | [Draft](inception/project/standards/web.md) | `web-agent` | — |',
    ].join('\n'));

    const v = collectViolations(hub).filter((x) => x.msg.includes('.apex/inception'));
    assert.deepEqual(v, [{
      level: 'error',
      msg: 'stable docs must not link into .apex/inception: .apex/_INDEX.md -> inception/project/standards/web.md',
    }]);
  } finally {
    rmSync(hub, { recursive: true, force: true });
  }
});

test('work link messages stay byte-identical beside the inception link message', () => {
  const hub = inceptionTempRoot('work-message');
  try {
    mkdirSync(join(hub, '.apex', 'work', 'specs'), { recursive: true });
    mkdirSync(join(hub, '.apex', 'inception', 'project'), { recursive: true });
    writeFileSync(join(hub, '.apex', 'work', 'specs', 'draft.md'), '# Draft\n');
    writeFileSync(join(hub, '.apex', 'inception', 'project', 'decision-register.md'), '# Register\n');
    writeFileSync(join(hub, '.apex', '_INDEX.md'), [
      '# Index',
      '- [Draft](work/specs/draft.md)',
      '- [Register](inception/project/decision-register.md)',
      '',
    ].join('\n'));

    assert.deepEqual(collectViolations(hub), [
      {
        level: 'error',
        msg: 'stable docs must not link into .apex/work: .apex/_INDEX.md -> work/specs/draft.md',
      },
      {
        level: 'error',
        msg: 'stable docs must not link into .apex/inception: .apex/_INDEX.md -> inception/project/decision-register.md',
      },
    ]);
  } finally {
    rmSync(hub, { recursive: true, force: true });
  }
});

test('code-anchor: backticked .apex/inception tokens in stable docs never warn', () => {
  const hub = inceptionTempRoot('anchor');
  try {
    mkdirSync(join(hub, '.apex', 'notes'), { recursive: true });
    writeFileSync(join(hub, '.apex', '_INDEX.md'), [
      '# Index',
      '- [Guide](notes/guide.md)',
      '',
      'The run descriptor is `.apex/inception/run.json`; the register is',
      '`inception/project/decision-register.md`.',
      '',
    ].join('\n'));
    writeFileSync(
      join(hub, '.apex', 'notes', 'guide.md'),
      '# Guide\n\nResults land in `../inception/verification/results.md`.\n',
    );

    assert.deepEqual(collectViolations(hub), []);
  } finally {
    rmSync(hub, { recursive: true, force: true });
  }
});

test('case aliases into the inception area are refused before BFS consumes hidden bytes', (t) => {
  const capability = inceptionTempRoot('case-capability');
  const hubs = [];
  try {
    if (!storageAliasesCase(capability)) {
      t.skip('temporary storage keeps case-distinct directory identities');
      return;
    }
    for (const alias of ['INCEPTION', 'InCePtIoN']) {
      const hub = inceptionTempRoot(`case-link-${alias}`);
      hubs.push(hub);
      mkdirSync(join(hub, '.apex', 'inception'), { recursive: true });
      writeFileSync(join(hub, '.apex', '_INDEX.md'), [
        '# Index',
        `- [Hidden](${alias}/sentinel.md)`,
        `- [Traversal](${alias}/../leaf.md)`,
        '',
      ].join('\n'));
      writeFileSync(join(hub, '.apex', 'inception', 'sentinel.md'), [
        '# Hidden',
        '[Sentinel](SYNTHETIC_INCEPTION_BYTE_SENTINEL.md)',
        '[Leaf](../leaf.md)',
        '',
      ].join('\n'));
      writeFileSync(join(hub, '.apex', 'leaf.md'), '# Leaf\n');

      const messages = collectViolations(hub).map(({ msg }) => msg).join('\n');
      assert.match(messages, /enters excluded \.apex\/inception/i, alias);
      assert.match(messages, /anti-orphan: \.apex\/leaf\.md/i, alias);
      assert.doesNotMatch(messages, /SYNTHETIC_INCEPTION_BYTE_SENTINEL/u, alias);
      const cli = runValidator(hub);
      assert.equal(cli.status, 1, `${alias}: ${cli.stderr}`);
      assert.doesNotMatch(`${cli.stdout}\n${cli.stderr}`, /SYNTHETIC_INCEPTION_BYTE_SENTINEL/u, alias);
    }
  } finally {
    for (const dir of [capability, ...hubs]) rmSync(dir, { recursive: true, force: true });
  }
});

test('nested parent-relative inception aliases are refused before hidden BFS reads', (t) => {
  const hub = inceptionTempRoot('case-nested');
  try {
    if (!storageAliasesCase(hub)) {
      t.skip('temporary storage keeps case-distinct directory identities');
      return;
    }
    mkdirSync(join(hub, '.apex', 'docs'), { recursive: true });
    mkdirSync(join(hub, '.apex', 'inception'), { recursive: true });
    writeFileSync(join(hub, '.apex', '_INDEX.md'), '# Index\n- [Start](docs/start.md)\n');
    writeFileSync(join(hub, '.apex', 'docs', 'start.md'), [
      '# Start',
      '- [Hidden](../InCePtIoN/sentinel.md)',
      '- [Traversal](../INCEPTION/../leaf.md)',
      '',
    ].join('\n'));
    writeFileSync(join(hub, '.apex', 'inception', 'sentinel.md'), [
      '# Hidden',
      '[Sentinel](NESTED_INCEPTION_BYTE_SENTINEL.md)',
      '[Leaf](../leaf.md)',
      '',
    ].join('\n'));
    writeFileSync(join(hub, '.apex', 'leaf.md'), '# Leaf\n');

    const messages = collectViolations(hub).map(({ msg }) => msg).join('\n');
    assert.match(messages, /enters excluded \.apex\/inception/i);
    assert.match(messages, /anti-orphan: \.apex\/leaf\.md/i);
    assert.doesNotMatch(messages, /NESTED_INCEPTION_BYTE_SENTINEL/u);
  } finally {
    rmSync(hub, { recursive: true, force: true });
  }
});

test('root instruction aliases into the inception area are controlled refusals', (t) => {
  const hub = inceptionTempRoot('case-root-link');
  try {
    if (!storageAliasesCase(hub)) {
      t.skip('temporary storage keeps case-distinct directory identities');
      return;
    }
    mkdirSync(join(hub, '.apex', 'inception'), { recursive: true });
    writeFileSync(join(hub, '.apex', '_INDEX.md'), '# Index\n');
    writeFileSync(
      join(hub, '.apex', 'inception', 'sentinel.md'),
      '# Hidden\n[Sentinel](ROOT_INCEPTION_BYTE_SENTINEL.md)\n',
    );
    writeFileSync(join(hub, 'AGENTS.md'), [
      '# Instructions',
      '- [Hidden](.APEX/INCEPTION/sentinel.md)',
      '- [Traversal](.APEX/InCePtIoN/../_INDEX.md)',
      '',
    ].join('\n'));

    const result = runValidator(hub);
    assert.equal(result.status, 1, result.stderr);
    assert.match(result.stderr, /enters excluded \.apex\/inception/i);
    assert.doesNotMatch(`${result.stdout}\n${result.stderr}`, /ROOT_INCEPTION_BYTE_SENTINEL/u);
  } finally {
    rmSync(hub, { recursive: true, force: true });
  }
});

test('a noncanonical stored inception-case alias is silently excluded from incidental scans', (t) => {
  const hub = inceptionTempRoot('case-stored');
  try {
    mkdirSync(join(hub, '.apex', 'INCEPTION'), { recursive: true });
    if (!storageAliasesCase(hub) || !existsSync(join(hub, '.apex', 'inception'))) {
      t.skip('temporary storage keeps case-distinct directory identities');
      return;
    }
    writeFileSync(join(hub, '.apex', '_INDEX.md'), '# Index\n');
    writeFileSync(
      join(hub, '.apex', 'INCEPTION', 'sentinel.md'),
      '# Hidden\n[Sentinel](STORED_INCEPTION_BYTE_SENTINEL.md)\n',
    );
    writeFileSync(join(hub, '.apex', 'INCEPTION', 'oversized.md'), 'x'.repeat(1024 * 1024 + 1));
    symlinkSync(join(hub, '.apex', '_INDEX.md'), join(hub, '.apex', 'INCEPTION', 'refused.md'));

    assert.deepEqual(collectViolations(hub), []);
    const quiet = captureMain(['--quiet', hub]);
    assert.equal(quiet.code, 0, quiet.err);
    assert.equal(quiet.err, '');
    assert.doesNotMatch(quiet.out, /STORED_INCEPTION_BYTE_SENTINEL/u);
  } finally {
    rmSync(hub, { recursive: true, force: true });
  }
});

test('a physically distinct uppercase INCEPTION directory remains stable content', (t) => {
  const hub = inceptionTempRoot('case-distinct');
  try {
    if (storageAliasesCase(hub)) {
      t.skip('temporary storage aliases case spellings');
      return;
    }
    mkdirSync(join(hub, '.apex', 'INCEPTION'), { recursive: true });
    mkdirSync(join(hub, '.apex', 'inception'), { recursive: true });
    writeFileSync(join(hub, '.apex', '_INDEX.md'), '# Index\n');
    writeFileSync(
      join(hub, '.apex', 'INCEPTION', 'visible.md'),
      '# Visible\n[Sentinel](CASE_DISTINCT_INCEPTION_VISIBLE_SENTINEL.md)\n',
    );

    const messages = collectViolations(hub).map(({ msg }) => msg).join('\n');
    assert.match(messages, /\.apex\/INCEPTION\/visible\.md/u);
    assert.match(messages, /CASE_DISTINCT_INCEPTION_VISIBLE_SENTINEL/u);
    assert.doesNotMatch(messages, /enters excluded \.apex\/inception/i);
  } finally {
    rmSync(hub, { recursive: true, force: true });
  }
});

test('a descendant symlink from a stable path into the inception area is refused unread', () => {
  const hub = inceptionTempRoot('bfs-symlink');
  try {
    mkdirSync(join(hub, '.apex', 'decisions'), { recursive: true });
    mkdirSync(join(hub, '.apex', 'inception', 'project'), { recursive: true });
    writeFileSync(join(hub, '.apex', '_INDEX.md'), [
      '# Index',
      '- [Decisions](decisions/_INDEX.md)',
      '- [Linked](linked/sentinel.md)',
      '',
    ].join('\n'));
    writeFileSync(join(hub, '.apex', 'leaf.md'), '# Stable leaf\n');
    writeFileSync(join(hub, '.apex', 'inception', 'project', 'sentinel.md'), [
      '# Hidden',
      '[Sentinel](INCEPTION_SENTINEL_MUST_NOT_BE_READ.md)',
      '- [Leaf](../../leaf.md)',
      '',
    ].join('\n'));
    symlinkSync(
      join(hub, '.apex', 'inception', 'project', 'sentinel.md'),
      join(hub, '.apex', 'decisions', '_INDEX.md'),
    );
    symlinkSync(join(hub, '.apex', 'inception', 'project'), join(hub, '.apex', 'linked'));

    const messages = collectViolations(hub).map((item) => item.msg).join('\n');
    assert.match(messages, /stable-read: \.apex\/decisions\/_INDEX\.md is symlink/i);
    assert.match(messages, /stable-read: \.apex\/linked\/sentinel\.md has symlinked component/i);
    assert.match(messages, /anti-orphan: \.apex\/leaf\.md/);
    assert.doesNotMatch(messages, /INCEPTION_SENTINEL_MUST_NOT_BE_READ/u);
    assert.doesNotMatch(messages, /\.apex\/inception/u);
  } finally {
    rmSync(hub, { recursive: true, force: true });
  }
});

test('PD3(a): an inception file hard-linked to a linked stable doc keeps the hub green', () => {
  const hub = inceptionTempRoot('hardlink-area');
  try {
    mkdirSync(join(hub, '.apex', 'inception', 'project'), { recursive: true });
    writeFileSync(join(hub, '.apex', '_INDEX.md'), '# Index\n- [Leaf](leaf.md)\n');
    writeFileSync(join(hub, '.apex', 'leaf.md'), '# Leaf\n');
    linkSync(join(hub, '.apex', 'leaf.md'), join(hub, '.apex', 'inception', 'project', 'leaf.md'));
    assert.equal(lstatSync(join(hub, '.apex', 'leaf.md')).nlink, 2);

    assert.deepEqual(collectViolations(hub), []);
    const cli = runValidator(hub);
    assert.equal(cli.status, 0, cli.stderr);
    assert.match(cli.stdout, /OK — doc graph is coherent/);
    assert.doesNotMatch(`${cli.stdout}\n${cli.stderr}`, /\.apex\/inception/u);
  } finally {
    rmSync(hub, { recursive: true, force: true });
  }
});

test('PD3(b): a stable orphan hard-linked to an inception file is an anti-orphan by its stable path', () => {
  const hub = inceptionTempRoot('hardlink-stable');
  try {
    mkdirSync(join(hub, '.apex', 'inception', 'project'), { recursive: true });
    writeFileSync(join(hub, '.apex', '_INDEX.md'), '# Index\n');
    writeFileSync(join(hub, '.apex', 'inception', 'project', 'decision-register.md'), '# Register\n');
    linkSync(
      join(hub, '.apex', 'inception', 'project', 'decision-register.md'),
      join(hub, '.apex', 'orphan.md'),
    );
    assert.equal(lstatSync(join(hub, '.apex', 'orphan.md')).nlink, 2);

    assert.deepEqual(collectViolations(hub), [
      { level: 'error', msg: 'anti-orphan: .apex/orphan.md is not linked from .apex/_INDEX.md' },
    ]);
    const cli = runValidator(hub);
    assert.equal(cli.status, 1, cli.stderr);
    assert.match(cli.stderr, /anti-orphan: \.apex\/orphan\.md is not linked/u);
    assert.doesNotMatch(`${cli.stdout}\n${cli.stderr}`, /\.apex\/inception/u);
  } finally {
    rmSync(hub, { recursive: true, force: true });
  }
});

// Pre-hub inception state (Task 4). The lexical `.apex/inception` exclusion in
// the stable reader is pinned first, with the area absent so no physical
// identity check can refuse before it: only the pre-hub descriptor read may
// admit `.apex/inception/run.json`.
test('a root instruction link into an absent inception area is a lexical refusal, never a broken link', () => {
  const hub = inceptionTempRoot('lexical-absent');
  try {
    mkdirSync(join(hub, '.apex'), { recursive: true });
    writeFileSync(join(hub, '.apex', '_INDEX.md'), '# Index\n');
    writeFileSync(join(hub, 'AGENTS.md'), '# proj\n\nSee [run](.apex/inception/run.json).\n');
    assert.equal(existsSync(join(hub, '.apex', 'inception')), false);

    assert.deepEqual(collectViolations(hub), [
      { level: 'error', msg: 'stable-read: .apex/inception/run.json enters excluded .apex/inception' },
    ]);
  } finally {
    rmSync(hub, { recursive: true, force: true });
  }
});

test('a root instruction link to a present run descriptor beside a hub index stays a lexical refusal', () => {
  const hub = inceptionTempRoot('lexical-present');
  try {
    mkdirSync(join(hub, '.apex', 'inception'), { recursive: true });
    writeFileSync(join(hub, '.apex', '_INDEX.md'), '# Index\n');
    writeFileSync(join(hub, '.apex', 'inception', 'run.json'), '{}\n');
    writeFileSync(join(hub, 'AGENTS.md'), '# proj\n\nSee [run](.apex/inception/run.json).\n');

    assert.deepEqual(collectViolations(hub), [
      { level: 'error', msg: 'stable-read: .apex/inception/run.json enters excluded .apex/inception' },
    ]);
  } finally {
    rmSync(hub, { recursive: true, force: true });
  }
});

// Pre-hub state: `.apex/` holds the inception area but no `_INDEX.md`. A valid
// run descriptor makes validation exit 0 with the run's phase and next step;
// an unsafe or unparseable one is an error naming `.apex/inception/run.json`.
import { createRunDescriptor, parseRunDescriptor, serializeRunDescriptor } from '../scripts/inception-state.mjs';
import { v1RunDescriptorText } from './helpers/inception-fixture.mjs';

const PRE_HUB_RUN_ID = 'inc-20261007T120000Z-1a2b3c4d';
const preHubRef = path => ({ path, bytes: 1, sha256: 'a'.repeat(64) });
const PRE_HUB_CYCLE = preHubRef('.apex/inception/verification/cycles/0001.json');
const PRE_HUB_COMPLETE = {
  phase: 'complete',
  status: 'complete',
  nextRecord: 4,
  cycles: [PRE_HUB_CYCLE],
  currentCycle: PRE_HUB_CYCLE,
  baseline: preHubRef('.apex/inception/snapshots/0002.json'),
  completion: preHubRef('.apex/inception/verification/completions/0003.json'),
};

// Raw JSON, so an invalid override never throws while the fixture is built.
function preHubDescriptor(changes = {}) {
  return `${JSON.stringify({ ...createRunDescriptor({ runId: PRE_HUB_RUN_ID, harnessName: 'claude-code', capabilities: ['shell', 'subagents'], git: { present: false, branch: null, commits: 'none' } }), ...changes }, null, 2)}\n`;
}

// A valid descriptor's bytes; parsing here keeps a fixture bug from posing as
// the parse-failure path.
function validPreHubDescriptor(changes = {}) {
  const bytes = preHubDescriptor(changes);
  parseRunDescriptor(bytes);
  return bytes;
}

function preHubRoot(suffix, descriptorBytes) {
  const repo = inceptionTempRoot(`prehub-${suffix}`);
  mkdirSync(join(repo, '.apex', 'inception'), { recursive: true });
  writeFileSync(join(repo, '.apex', 'inception', '.gitignore'), '*\n');
  if (descriptorBytes !== undefined) {
    writeFileSync(join(repo, '.apex', 'inception', 'run.json'), descriptorBytes);
  }
  return repo;
}

function preHubLine(phase, status, nextStep) {
  return `steepy validate-hub: no hub yet — inception run ${PRE_HUB_RUN_ID} is in phase ${phase} (${status}); next: ${nextStep}\n`;
}

function runQuietValidator(hub) {
  return spawnSync(process.execPath, [validator, '--quiet', hub], { encoding: 'utf8', timeout: 2_000 });
}

function assertPreHubError(repo, msg) {
  assert.deepEqual(collectViolations(repo), [{ level: 'error', msg }]);
  const cli = runValidator(repo);
  assert.equal(cli.status, 1, cli.stderr);
  assert.equal(cli.stdout, '');
  assert.equal(cli.stderr, `steepy validate-hub: 1 violation(s):\n  - ${msg}\n`);
  const quiet = runQuietValidator(repo);
  assert.equal(quiet.status, 1, quiet.stderr);
  assert.equal(quiet.stderr, cli.stderr);
}

test('pre-hub: an area-only .apex with a valid descriptor exits 0 with the run phase and next step', () => {
  const repo = preHubRoot('active', validPreHubDescriptor());
  try {
    writeFileSync(join(repo, '.apex', '.DS_Store'), Buffer.from([0, 0, 0, 1, 66, 117, 100, 49]));

    assert.deepEqual(collectViolations(repo), []);
    const cli = runValidator(repo);
    assert.equal(cli.status, 0, cli.stderr);
    assert.equal(cli.stdout, preHubLine(
      'reconnaissance',
      'active',
      'resume with the inception skill (phase reconnaissance)',
    ));
    assert.equal(cli.stderr, '');
    const quiet = runQuietValidator(repo);
    assert.equal(quiet.status, 0, quiet.stderr);
    assert.equal(quiet.stdout, '');
    assert.equal(quiet.stderr, '');
  } finally {
    rmSync(repo, { recursive: true, force: true });
  }
});

const PRE_HUB_V1_ERROR = 'inception run descriptor .apex/inception/run.json cannot be parsed: run descriptor schema "steepy-inception-run/v1" is unsupported; supported: steepy-inception-run/v2';

test('pre-hub: a v1 descriptor is an unsupported run format error', () => {
  const repo = preHubRoot('complete', v1RunDescriptorText('complete'));
  try {
    assertPreHubError(repo, PRE_HUB_V1_ERROR);
  } finally {
    rmSync(repo, { recursive: true, force: true });
  }
});

test('pre-hub: a blocked v1 descriptor is an unsupported run format error', () => {
  const repo = preHubRoot('blocked', v1RunDescriptorText('blocked'));
  try {
    assertPreHubError(repo, PRE_HUB_V1_ERROR);
  } finally {
    rmSync(repo, { recursive: true, force: true });
  }
});

test('pre-hub: an unparseable descriptor is one error naming .apex/inception/run.json', () => {
  const invalidJson = preHubRoot('invalid-json', '{ "schema": \n');
  const invalidState = preHubRoot('invalid-state', preHubDescriptor({ phase: 'complete' }));
  try {
    assertPreHubError(
      invalidJson,
      'inception run descriptor .apex/inception/run.json cannot be parsed: run descriptor is not valid JSON',
    );
    assertPreHubError(
      invalidState,
      'inception run descriptor .apex/inception/run.json cannot be parsed: run descriptor v2: complete phase/status must go together',
    );
  } finally {
    rmSync(invalidJson, { recursive: true, force: true });
    rmSync(invalidState, { recursive: true, force: true });
  }
});

test('pre-hub: a descriptor with invalid UTF-8 is a parse failure, not a lossy valid run', () => {
  const marked = Buffer.from(validPreHubDescriptor({
    git: { present: true, branch: 'mainZZ', commits: 'allowed' },
  }));
  const at = marked.indexOf('ZZ');
  const bytes = Buffer.concat([marked.subarray(0, at), Buffer.from([0xff]), marked.subarray(at + 2)]);
  const repo = preHubRoot('invalid-utf8', bytes);
  try {
    assertPreHubError(
      repo,
      'inception run descriptor .apex/inception/run.json cannot be parsed: run descriptor is not valid UTF-8',
    );
  } finally {
    rmSync(repo, { recursive: true, force: true });
  }
});

test('pre-hub: a symlinked descriptor or area is refused unread, naming the descriptor path', () => {
  const linkedFile = preHubRoot('symlink-file');
  const linkedArea = inceptionTempRoot('prehub-symlink-area');
  try {
    writeFileSync(join(linkedFile, 'elsewhere.json'), validPreHubDescriptor());
    symlinkSync(join(linkedFile, 'elsewhere.json'), join(linkedFile, '.apex', 'inception', 'run.json'));
    assertPreHubError(linkedFile, 'stable-read: .apex/inception/run.json is symlink');

    mkdirSync(join(linkedArea, '.apex'));
    mkdirSync(join(linkedArea, 'area'));
    writeFileSync(join(linkedArea, 'area', 'run.json'), validPreHubDescriptor());
    symlinkSync(join(linkedArea, 'area'), join(linkedArea, '.apex', 'inception'));
    assertPreHubError(linkedArea, 'stable-read: .apex/inception/run.json has symlinked component');
  } finally {
    rmSync(linkedFile, { recursive: true, force: true });
    rmSync(linkedArea, { recursive: true, force: true });
  }
});

test('pre-hub: a hard-linked descriptor is refused, naming the descriptor path', () => {
  const repo = preHubRoot('hardlink', validPreHubDescriptor());
  try {
    linkSync(join(repo, '.apex', 'inception', 'run.json'), join(repo, 'outside.json'));
    assert.equal(lstatSync(join(repo, '.apex', 'inception', 'run.json')).nlink, 2);
    assertPreHubError(repo, 'stable-read: .apex/inception/run.json is hard-linked');
  } finally {
    rmSync(repo, { recursive: true, force: true });
  }
});

test('pre-hub: a non-file or oversized descriptor is refused, naming the descriptor path', () => {
  const directory = preHubRoot('non-file');
  const oversized = preHubRoot('oversized', 'x'.repeat(1024 * 1024 + 1));
  try {
    mkdirSync(join(directory, '.apex', 'inception', 'run.json'));
    assertPreHubError(directory, 'stable-read: .apex/inception/run.json is non-file');
    assertPreHubError(oversized, 'stable-read: .apex/inception/run.json exceeds 1048576 bytes');
  } finally {
    rmSync(directory, { recursive: true, force: true });
    rmSync(oversized, { recursive: true, force: true });
  }
});

test('pre-hub: an unreadable descriptor is refused, naming the descriptor path', {
  skip: process.platform === 'win32' || process.getuid?.() === 0,
}, () => {
  const repo = preHubRoot('unreadable', validPreHubDescriptor());
  const descriptor = join(repo, '.apex', 'inception', 'run.json');
  try {
    chmodSync(descriptor, 0o000);
    assertPreHubError(repo, 'stable-read: .apex/inception/run.json could not be opened safely');
  } finally {
    chmodSync(descriptor, 0o644);
    rmSync(repo, { recursive: true, force: true });
  }
});

test('pre-hub: .apex without an index or a descriptor keeps the missing-index error', () => {
  const empty = inceptionTempRoot('prehub-empty');
  const areaOnly = preHubRoot('area-only');
  try {
    mkdirSync(join(empty, '.apex'));
    for (const repo of [empty, areaOnly]) {
      const msg = `missing _INDEX.md at ${join(repo, '.apex', '_INDEX.md')}`;
      assert.deepEqual(collectViolations(repo), [{ level: 'error', msg }]);
      const cli = runValidator(repo);
      assert.equal(cli.status, 1, cli.stderr);
      assert.equal(cli.stderr, `steepy validate-hub: 1 violation(s):\n  - ${msg}\n`);
    }
  } finally {
    rmSync(empty, { recursive: true, force: true });
    rmSync(areaOnly, { recursive: true, force: true });
  }
});

test('pre-hub: a repository without .apex keeps the no-hub line', () => {
  const repo = inceptionTempRoot('prehub-no-apex');
  try {
    assert.deepEqual(collectViolations(repo), []);
    const cli = runValidator(repo);
    assert.equal(cli.status, 0, cli.stderr);
    assert.equal(cli.stdout, 'steepy validate-hub: no .apex hub found — run /steepy-apex:init to create one\n');
    assert.equal(cli.stderr, '');
  } finally {
    rmSync(repo, { recursive: true, force: true });
  }
});

test('pre-hub: other inception area files are never read, whether the descriptor is valid or not', () => {
  const sentinel = 'PRE_HUB_AREA_SENTINEL_MUST_NOT_BE_READ';
  const seed = (repo) => {
    const area = join(repo, '.apex', 'inception');
    mkdirSync(join(area, 'project'));
    mkdirSync(join(area, 'research'));
    writeFileSync(join(area, 'project', 'decision-register.md'), `# ${sentinel}\n[Broken](missing.md)\n`);
    writeFileSync(join(area, 'effects.jsonl'), `${sentinel}\n`);
    writeFileSync(join(area, 'research', 'oversized.md'), `${sentinel}\n${'x'.repeat(1024 * 1024)}`);
    writeFileSync(join(repo, 'outside.md'), `${sentinel}\n`);
    symlinkSync(join(repo, 'outside.md'), join(area, 'project', 'linked.md'));
    writeFileSync(join(area, 'research', 'locked.md'), `${sentinel}\n`);
    chmodSync(join(area, 'research', 'locked.md'), 0o000);
    return join(area, 'research', 'locked.md');
  };
  const valid = preHubRoot('sentinel-valid', validPreHubDescriptor());
  const invalid = preHubRoot('sentinel-invalid', '{\n');
  const locked = [];
  try {
    locked.push(seed(valid), seed(invalid));

    assert.deepEqual(collectViolations(valid), []);
    const green = runValidator(valid);
    assert.equal(green.status, 0, green.stderr);
    assert.equal(green.stdout, preHubLine(
      'reconnaissance',
      'active',
      'resume with the inception skill (phase reconnaissance)',
    ));
    assert.equal(green.stderr, '');

    const msg = 'inception run descriptor .apex/inception/run.json cannot be parsed: run descriptor is not valid JSON';
    assert.deepEqual(collectViolations(invalid), [{ level: 'error', msg }]);
    const red = runValidator(invalid);
    assert.equal(red.status, 1, red.stderr);
    assert.equal(red.stderr, `steepy validate-hub: 1 violation(s):\n  - ${msg}\n`);
    for (const output of [green, red]) {
      assert.doesNotMatch(`${output.stdout}\n${output.stderr}`, new RegExp(sentinel, 'u'));
    }
  } finally {
    for (const path of locked) chmodSync(path, 0o644);
    rmSync(valid, { recursive: true, force: true });
    rmSync(invalid, { recursive: true, force: true });
  }
});

test('pre-hub: with _INDEX.md present the descriptor is ignored and validation is normal', () => {
  const invalid = preHubRoot('index-invalid', '{\n');
  const valid = preHubRoot('index-valid', validPreHubDescriptor());
  try {
    writeFileSync(join(invalid, '.apex', '_INDEX.md'), '# Index\n');
    assert.deepEqual(collectViolations(invalid), []);
    const ok = runValidator(invalid);
    assert.equal(ok.status, 0, ok.stderr);
    assert.equal(ok.stdout, 'steepy validate-hub: OK — doc graph is coherent\n');

    writeFileSync(join(valid, '.apex', '_INDEX.md'), '# Index\n');
    writeFileSync(join(valid, '.apex', 'orphan.md'), '# Orphan\n');
    const msg = 'anti-orphan: .apex/orphan.md is not linked from .apex/_INDEX.md';
    assert.deepEqual(collectViolations(valid), [{ level: 'error', msg }]);
    const failed = runValidator(valid);
    assert.equal(failed.status, 1, failed.stderr);
    assert.equal(failed.stdout, '');
    assert.equal(failed.stderr, `steepy validate-hub: 1 violation(s):\n  - ${msg}\n`);
  } finally {
    rmSync(invalid, { recursive: true, force: true });
    rmSync(valid, { recursive: true, force: true });
  }
});

import { preHubInceptionStatus } from '../scripts/validate-hub.mjs';

test('pre-hub: preHubInceptionStatus reports a valid run and is null outside the pre-hub state', () => {
  const active = preHubRoot('status-active', validPreHubDescriptor());
  const blocked = preHubRoot('status-blocked', validPreHubDescriptor({ phase: 'approval', status: 'blocked' }));
  const complete = preHubRoot('status-complete', validPreHubDescriptor(PRE_HUB_COMPLETE));
  const noApex = inceptionTempRoot('status-no-apex');
  const noDescriptor = preHubRoot('status-no-descriptor');
  const withIndex = preHubRoot('status-index', validPreHubDescriptor());
  const invalid = preHubRoot('status-invalid', '{\n');
  const linked = preHubRoot('status-linked', validPreHubDescriptor());
  const unsupported = preHubRoot('status-v1', v1RunDescriptorText('active'));
  try {
    writeFileSync(join(withIndex, '.apex', '_INDEX.md'), '# Index\n');
    linkSync(join(linked, '.apex', 'inception', 'run.json'), join(linked, 'outside.json'));

    assert.deepEqual(preHubInceptionStatus(active), {
      runId: PRE_HUB_RUN_ID,
      phase: 'reconnaissance',
      status: 'active',
      nextStep: 'resume with the inception skill (phase reconnaissance)',
    });
    assert.deepEqual(preHubInceptionStatus(blocked), {
      runId: PRE_HUB_RUN_ID,
      phase: 'approval',
      status: 'blocked',
      nextStep: 'resolve each named human block with block resolve and observe uncertain effects; transition --to active only when all blocks and effects are resolved',
    });
    assert.deepEqual(preHubInceptionStatus(complete), {
      runId: PRE_HUB_RUN_ID,
      phase: 'complete',
      status: 'complete',
      nextStep: 'verify-complete before running the init skill, then the discovery skill with the inception source',
    });
    for (const repo of [noApex, noDescriptor, withIndex, invalid, linked, unsupported, join(noApex, 'absent')]) {
      assert.equal(preHubInceptionStatus(repo), null, repo);
    }
  } finally {
    for (const repo of [active, blocked, complete, noApex, noDescriptor, withIndex, invalid, linked, unsupported]) {
      rmSync(repo, { recursive: true, force: true });
    }
  }
});

test('C7 pre-hub admission recovers descriptor-last abandon and refuses foreign or corrupt archives', () => {
  const repo = preHubRoot('abandon-intent', validPreHubDescriptor());
  const helper = new URL('../scripts/inception-state.mjs', import.meta.url).href;
  try {
    const crash = spawnSync(process.execPath, ['--input-type=module', '-e', `import {abandonRun} from ${JSON.stringify(helper)}; abandonRun(process.argv[1], {reason:'Stop', fault(p,d) {if(p === 'after-move' && d.name === 'run.json') process.exit(73);}});`, repo], { encoding: 'utf8' });
    assert.equal(crash.status, 73, crash.stderr);
    assert.deepEqual(collectViolations(repo), []);
    assert.match(runValidator(repo).stdout, /abandon.*resume|resume.*abandon/);
    const archive = join(repo, '.apex/inception/abandoned', PRE_HUB_RUN_ID);
    writeFileSync(join(archive, 'foreign.md'), '# Do not consume');
    assert.match(collectViolations(repo).map(v => v.msg).join('\n'), /foreign|unexpected/);
    rmSync(join(archive, 'foreign.md'));
    const done = spawnSync(process.execPath, [fileURLToPath(new URL('../scripts/inception-state.mjs', import.meta.url)), 'abandon', '--repo-root', repo, '--resume'], { encoding: 'utf8' });
    assert.equal(done.status, 0, done.stdout + done.stderr);
    assert.match(collectViolations(repo)[0].msg, /missing _INDEX/);
    writeFileSync(join(archive, 'receipt.json'), '{}\n');
    assert.match(collectViolations(repo).map(v => v.msg).join('\n'), /abandon|receipt/);
  } finally { rmSync(repo, { recursive: true, force: true }); }
});

test('pre-hub v2 next-step policy comes from the public helper without reading run evidence', () => {
  const initial = createRunDescriptor({ runId: PRE_HUB_RUN_ID, harnessName: 'codex', git: { present: false, branch: null, commits: 'none' } });
  assert.equal(initial.schema, 'steepy-inception-run/v2');
  for (const changes of [{}, { status: 'blocked', blocks: [{ id: 'decision', reason: 'Need human choice', evidence: [] }] }]) {
    const d = { ...initial, ...changes }; const repo = preHubRoot('v2-policy', serializeRunDescriptor(d));
    try { assert.deepEqual(collectViolations(repo), []); const result = runValidator(repo); assert.equal(result.status, 0, result.stderr); assert.match(result.stdout, d.status === 'blocked' ? /block resolve/ : /phase reconnaissance/); }
    finally { rmSync(repo, { recursive: true, force: true }); }
  }
});

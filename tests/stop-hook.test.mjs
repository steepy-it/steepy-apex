import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { chmodSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const root = join(here, '..');
const hook = join(root, 'scripts', 'stop-hook.mjs');
const goodHub = join(root, 'tests', 'fixtures', 'good-hub');
const badHub = join(root, 'tests', 'fixtures', 'bad-hub');

function run(args, stdin = '', timeout) {
  return spawnSync(process.execPath, [hook, ...args], { input: stdin, encoding: 'utf8', timeout });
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

test('green hub: silent, exit 0', () => {
  const r = run([goodHub], '{}');
  assert.equal(r.status, 0);
  assert.equal(r.stdout.trim(), '');
});

test('no .apex hub: silent, exit 0', () => {
  const r = run([join(root, 'tests', 'fixtures', 'single-pkg')], '{}');
  assert.equal(r.status, 0);
  assert.equal(r.stdout.trim(), '');
});

test('violations + not in a stop loop: emits a block decision, exit 0', () => {
  const r = run([badHub], '{"stop_hook_active": false}');
  assert.equal(r.status, 0);
  const payload = JSON.parse(r.stdout);
  assert.equal(payload.decision, 'block');
  assert.match(payload.reason, /validate-hub|violation/i);
});

test('violations + stop_hook_active true: does NOT block (loop guard)', () => {
  const r = run([badHub], '{"stop_hook_active": true}');
  assert.equal(r.status, 0);
  assert.equal(r.stdout.trim(), '', 'must not emit a block decision while already in a stop loop');
});

test('crash on a missing module is fail-safe (non-zero, never exit 2)', () => {
  const bogus = join(root, 'no-such-root', 'scripts', 'stop-hook.mjs');
  const r = spawnSync(process.execPath, [bogus, '.'], { input: '{}', encoding: 'utf8' });
  assert.notEqual(r.status, 0);
  assert.notEqual(r.status, 2);
});

test('a non-ordinary root index blocks without hanging the Stop hook', {
  skip: !['darwin', 'linux'].includes(process.platform),
}, () => {
  const repo = mkdtempSync(join(tmpdir(), 'steepy-stop-fifo-'));
  mkdirSync(join(repo, '.apex'));
  const fifo = join(repo, '.apex', '_INDEX.md');
  const made = spawnSync('mkfifo', [fifo], { encoding: 'utf8' });
  assert.equal(made.status, 0, made.stderr);

  const r = run([repo], '{}', 2_000);
  assert.notEqual(r.error?.code, 'ETIMEDOUT');
  assert.equal(r.status, 0, r.stderr);
  const payload = JSON.parse(r.stdout);
  assert.equal(payload.decision, 'block');
  assert.match(payload.reason, /stable-read: \.apex\/_INDEX\.md is non-file/i);
});

test('an unreadable portable namespace is a controlled Stop-hook block payload', {
  skip: process.platform === 'win32' || process.getuid?.() === 0,
}, () => {
  const repo = mkdtempSync(join(tmpdir(), 'steepy-stop-unreadable-namespace-'));
  mkdirSync(join(repo, '.apex'));
  mkdirSync(join(repo, '.opencode', 'nested'), { recursive: true });
  writeFileSync(join(repo, '.apex', '_INDEX.md'), '# Index\n');
  const nested = join(repo, '.opencode', 'nested');
  chmodSync(nested, 0o000);
  try {
    const r = run([repo], '{}', 2_000);
    assert.notEqual(r.error?.code, 'ETIMEDOUT');
    assert.equal(r.status, 0, r.stderr);
    const payload = JSON.parse(r.stdout);
    assert.equal(payload.decision, 'block');
    assert.match(payload.reason, /stable-read: \.opencode\/nested is unreadable/i);
    assert.doesNotMatch(r.stderr, /at .*validate-hub\.mjs/i);
  } finally {
    chmodSync(nested, 0o700);
  }
});

test('an oversize third-party provider file keeps the Stop hook silent; an oversize contract file blocks', () => {
  const repo = mkdtempSync(join(tmpdir(), 'steepy-stop-oversize-provider-'));
  const oversize = 'x'.repeat(1024 * 1024 + 1);
  const data = join(repo, '.claude', 'skills', 'thirdparty', 'scripts', 'data');
  mkdirSync(join(repo, '.apex'));
  mkdirSync(data, { recursive: true });
  writeFileSync(join(repo, '.apex', '_INDEX.md'), '# Index\n');
  writeFileSync(join(data, 'font-index.json'), oversize);

  const silent = run([repo], '{}');
  assert.equal(silent.status, 0, silent.stderr);
  assert.equal(silent.stdout, '');
  assert.equal(silent.stderr, '');

  mkdirSync(join(repo, '.claude', 'agents'));
  writeFileSync(join(repo, '.claude', 'agents', 'web-agent.md'), oversize);
  const blocked = run([repo], '{}');
  assert.equal(blocked.status, 0, blocked.stderr);
  const payload = JSON.parse(blocked.stdout);
  assert.equal(payload.decision, 'block');
  assert.match(payload.reason, /stable-read: \.claude\/agents\/web-agent\.md exceeds 1048576 bytes/u);
  assert.doesNotMatch(payload.reason, /font-index\.json/u);
});

test('a non-ordinary package manifest blocks without hanging the Stop hook', {
  skip: !['darwin', 'linux'].includes(process.platform),
}, () => {
  const repo = mkdtempSync(join(tmpdir(), 'steepy-stop-package-fifo-'));
  mkdirSync(join(repo, '.apex', 'standards'), { recursive: true });
  writeFileSync(join(repo, '.apex', '_INDEX.md'), '# Index\n- [Web](standards/web.md)\n');
  writeFileSync(join(repo, '.apex', 'standards', 'web.md'), [
    '# web — Technical Standard',
    '',
    '## Testing',
    '',
    '```sh',
    'npm test',
    '```',
    '',
  ].join('\n'));
  const fifo = join(repo, 'package.json');
  const made = spawnSync('mkfifo', [fifo], { encoding: 'utf8' });
  assert.equal(made.status, 0, made.stderr);

  const r = run([repo], '{}', 2_000);
  assert.notEqual(r.error?.code, 'ETIMEDOUT');
  assert.equal(r.status, 0, r.stderr);
  const payload = JSON.parse(r.stdout);
  assert.equal(payload.decision, 'block');
  assert.match(payload.reason, /stable-read: package\.json is non-file/i);
});

test('a case alias into reserved work emits a Stop-hook block without consuming it', (t) => {
  const repo = mkdtempSync(join(tmpdir(), 'steepy-stop-work-case-alias-'));
  if (!storageAliasesCase(repo)) {
    t.skip('temporary storage keeps case-distinct directory identities');
    return;
  }
  mkdirSync(join(repo, '.apex', 'work'), { recursive: true });
  writeFileSync(join(repo, '.apex', '_INDEX.md'), '# Index\n- [Hidden](WORK/sentinel.md)\n');
  writeFileSync(join(repo, '.apex', 'work', 'sentinel.md'), '# STOP_WORK_BYTE_SENTINEL\n');

  const r = run([repo], '{}', 2_000);
  assert.notEqual(r.error?.code, 'ETIMEDOUT');
  assert.equal(r.status, 0, r.stderr);
  const payload = JSON.parse(r.stdout);
  assert.equal(payload.decision, 'block');
  assert.match(payload.reason, /enters excluded \.apex\/work|stable docs must not link into \.apex\/work/i);
  assert.doesNotMatch(`${r.stdout}\n${r.stderr}`, /STOP_WORK_BYTE_SENTINEL/u);
});

// Inception area mirror of the reserved-work case-alias block above. The
// temporary root is resolved with realpathSync and removed in `finally`.
import { realpathSync, rmSync } from 'node:fs';

test('a case alias into the inception area emits a Stop-hook block without consuming it', (t) => {
  const repo = realpathSync(mkdtempSync(join(tmpdir(), 'steepy-stop-inception-case-alias-')));
  try {
    if (!storageAliasesCase(repo)) {
      t.skip('temporary storage keeps case-distinct directory identities');
      return;
    }
    mkdirSync(join(repo, '.apex', 'inception'), { recursive: true });
    writeFileSync(join(repo, '.apex', '_INDEX.md'), '# Index\n- [Hidden](INCEPTION/sentinel.md)\n');
    writeFileSync(
      join(repo, '.apex', 'inception', 'sentinel.md'),
      '# Hidden\n[Sentinel](STOP_INCEPTION_BYTE_SENTINEL.md)\n',
    );

    const r = run([repo], '{}', 2_000);
    assert.notEqual(r.error?.code, 'ETIMEDOUT');
    assert.equal(r.status, 0, r.stderr);
    const payload = JSON.parse(r.stdout);
    assert.equal(payload.decision, 'block');
    assert.match(payload.reason, /enters excluded \.apex\/inception/i);
    assert.doesNotMatch(`${r.stdout}\n${r.stderr}`, /STOP_INCEPTION_BYTE_SENTINEL/u);
  } finally {
    rmSync(repo, { recursive: true, force: true });
  }
});

// Pre-hub inception state: `.apex/` holds the inception area but no `_INDEX.md`.
// The hook stays silent for a valid run descriptor and blocks on an unparseable
// one. Each temporary root is resolved with realpathSync and removed in `finally`.
import { createRunDescriptor, serializeRunDescriptor } from '../scripts/inception-state.mjs';
import { v1RunDescriptorText } from './helpers/inception-fixture.mjs';

function preHubRepo(suffix, descriptorBytes) {
  const repo = realpathSync(mkdtempSync(join(tmpdir(), `steepy-stop-prehub-${suffix}-`)));
  mkdirSync(join(repo, '.apex', 'inception'), { recursive: true });
  writeFileSync(join(repo, '.apex', 'inception', '.gitignore'), '*\n');
  writeFileSync(join(repo, '.apex', 'inception', 'run.json'), descriptorBytes);
  return repo;
}

test('pre-hub: a valid inception run descriptor keeps the Stop hook silent', () => {
  const repo = preHubRepo('valid', serializeRunDescriptor(createRunDescriptor({
    runId: 'inc-20261007T120000Z-1a2b3c4d',
    harnessName: 'claude-code',
    capabilities: ['shell'],
    git: { present: false, branch: null, commits: 'none' },
  })));
  try {
    const r = run([repo], '{}', 2_000);
    assert.notEqual(r.error?.code, 'ETIMEDOUT');
    assert.equal(r.status, 0, r.stderr);
    assert.equal(r.stdout, '');
    assert.equal(r.stderr, '');
  } finally {
    rmSync(repo, { recursive: true, force: true });
  }
});

test('pre-hub: an unparseable inception run descriptor emits a block naming its path', () => {
  const repo = preHubRepo('invalid', '{ "schema": \n');
  try {
    const r = run([repo], '{}', 2_000);
    assert.notEqual(r.error?.code, 'ETIMEDOUT');
    assert.equal(r.status, 0, r.stderr);
    assert.equal(r.stderr, '');
    const payload = JSON.parse(r.stdout);
    assert.deepEqual(payload, {
      decision: 'block',
      reason: [
        'steepy validate-hub: 1 hub violation(s):',
        '  - inception run descriptor .apex/inception/run.json cannot be parsed: run descriptor is not valid JSON',
        'If this turn changed the hub, fix it (or run /steepy-apex:check) before ending the turn.',
        'If the user asked only for a report, or these violations were already there, list them for the user and end the turn without editing.',
      ].join('\n'),
    });
  } finally {
    rmSync(repo, { recursive: true, force: true });
  }
});

test('C7 Stop hook admits a pending archive without a descriptor, then restores missing-index blocking', async () => {
  const { rmSync } = await import('node:fs');
  const repo = mkdtempSync(join(tmpdir(), 'steepy-stop-abandon-'));
  const helper = new URL('../scripts/inception-state.mjs', import.meta.url).href;
  try {
    const crash = spawnSync(process.execPath, ['--input-type=module', '-e', `import {startRun,abandonRun} from ${JSON.stringify(helper)}; startRun(process.argv[1], {harnessName:'codex',gitCommits:'forbidden'}); abandonRun(process.argv[1], {reason:'Stop',fault(p,d){if(p==='after-move'&&d.name==='run.json')process.exit(73);}});`, repo], { encoding: 'utf8' });
    assert.equal(crash.status, 73, crash.stderr);
    let observed = run([repo], '{}'); assert.equal(observed.status, 0); assert.equal(observed.stdout, '');
    const resume = spawnSync(process.execPath, [fileURLToPath(new URL('../scripts/inception-state.mjs', import.meta.url)), 'abandon', '--repo-root', repo, '--resume'], { encoding: 'utf8' });
    assert.equal(resume.status, 0, resume.stdout + resume.stderr);
    observed = run([repo], '{}'); assert.equal(observed.status, 0); assert.equal(JSON.parse(observed.stdout).decision, 'block');
    writeFileSync(join(repo, '.apex/inception/abandon-intent.json'), '{}');
    observed = run([repo], '{}'); assert.equal(observed.status, 0); assert.match(JSON.parse(observed.stdout).reason, /abandon/);
  } finally { rmSync(repo, { recursive: true, force: true }); }
});

test('pre-hub hook blocks an unsupported v1 run format', () => {
  for (const status of ['active', 'blocked', 'complete']) {
    const repo = preHubRepo(`v1-${status}`, v1RunDescriptorText(status));
    try {
      const result = run([repo], '{}', 2_000);
      assert.equal(result.status, 0, result.stderr);
      const payload = JSON.parse(result.stdout);
      assert.equal(payload.decision, 'block');
      assert.match(payload.reason, /schema "steepy-inception-run\/v1" is unsupported/);
    } finally { rmSync(repo, { recursive: true, force: true }); }
  }
});

test('pre-hub hook v2 status matrix stays silent while unknown schema blocks', () => {
  const initial = createRunDescriptor({ runId: 'inc-20261007T120000Z-1a2b3c4d', harnessName: 'codex', git: { present: false, branch: null, commits: 'none' } });
  const ref = path => ({ path, bytes: 1, sha256: 'a'.repeat(64) });
  const cycle = ref('.apex/inception/verification/cycles/0001.json');
  const complete = { ...initial, phase: 'complete', status: 'complete', nextRecord: 4, cycles: [cycle], currentCycle: cycle, baseline: ref('.apex/inception/snapshots/0002.json'), completion: ref('.apex/inception/verification/completions/0003.json') };
  for (const descriptor of [initial, { ...initial, status: 'blocked', blocks: [{ id: 'human', reason: 'Human decision needed', evidence: [] }] }, complete, { ...initial, schema: 'unknown/v99' }]) {
    const repo = preHubRepo('v2-matrix', `${JSON.stringify(descriptor, null, 2)}\n`);
    try { const result = run([repo], '{}', 2_000); assert.equal(result.status, 0, result.stderr); if (descriptor.schema === 'unknown/v99') assert.match(JSON.parse(result.stdout).reason, /schema "unknown\/v99" is unsupported; supported: steepy-inception-run\/v2/); else assert.equal(result.stdout, ''); }
    finally { rmSync(repo, { recursive: true, force: true }); }
  }
});

// Frozen output without `--host`: the exact bytes Claude Code and Codex receive.
// The expected strings are literals on purpose; do not derive them from the script.
function tempFolder(suffix, files = {}) {
  const folder = mkdtempSync(join(tmpdir(), `steepy-stop-${suffix}-`));
  for (const [path, content] of Object.entries(files)) {
    mkdirSync(dirname(join(folder, path)), { recursive: true });
    writeFileSync(join(folder, path), content);
  }
  return folder;
}

const COHERENT_HUB = { '.apex/_INDEX.md': '# Index\nSee `docs/gone.md`.\n' };
const BROKEN_HUB = {
  '.apex/_INDEX.md': '# Index\n- [Gone](gone.md)\n',
  '.apex/orphan.md': '# Orphan\n',
};
const NO_HUB = { 'README.md': '# App\n' };

function spawnHook(args, { cwd, input }) {
  const r = spawnSync(process.execPath, [hook, ...args], {
    cwd,
    input: typeof input === 'string' ? input : JSON.stringify(input),
    encoding: 'utf8',
    timeout: 10_000,
  });
  return { status: r.status, stdout: r.stdout, stderr: r.stderr };
}

const FROZEN_BLOCK = '{"decision":"block","reason":"steepy validate-hub: 2 hub violation(s):\\n  - anti-orphan: .apex/orphan.md is not linked from .apex/_INDEX.md\\n  - broken link: .apex/_INDEX.md -> gone.md\\nIf this turn changed the hub, fix it (or run /steepy-apex:check) before ending the turn.\\nIf the user asked only for a report, or these violations were already there, list them for the user and end the turn without editing."}';
const FROZEN_STDERR = `steepy validate-hub: 2 hub violation(s):
  - anti-orphan: .apex/orphan.md is not linked from .apex/_INDEX.md
  - broken link: .apex/_INDEX.md -> gone.md
If this turn changed the hub, fix it (or run /steepy-apex:check) before ending the turn.
If the user asked only for a report, or these violations were already there, list them for the user and end the turn without editing.
`;

for (const { name, files, input, expected } of [
  { name: 'a coherent hub', files: COHERENT_HUB, input: '{"stop_hook_active":false}', expected: { status: 0, stdout: '', stderr: '' } },
  { name: 'a broken hub', files: BROKEN_HUB, input: '{"stop_hook_active":false}', expected: { status: 0, stdout: FROZEN_BLOCK, stderr: '' } },
  { name: 'a broken hub with stop_hook_active', files: BROKEN_HUB, input: '{"stop_hook_active":true}', expected: { status: 0, stdout: '', stderr: FROZEN_STDERR } },
  { name: 'a broken hub with unparseable input', files: BROKEN_HUB, input: 'not json', expected: { status: 0, stdout: FROZEN_BLOCK, stderr: '' } },
  { name: 'no hub', files: NO_HUB, input: '{"stop_hook_active":false}', expected: { status: 0, stdout: '', stderr: '' } },
]) {
  test(`frozen without --host: ${name}`, () => {
    const project = tempFolder('frozen', files);
    const elsewhere = tempFolder('frozen-elsewhere', NO_HUB);
    try {
      // The installed command passes `.`; a path argument and an omitted one are the other two forms.
      assert.deepEqual(spawnHook(['.'], { cwd: project, input }), expected);
      assert.deepEqual(spawnHook([project], { cwd: elsewhere, input }), expected);
      assert.deepEqual(spawnHook(['--quiet'], { cwd: project, input }), expected);
    } finally {
      rmSync(project, { recursive: true, force: true });
      rmSync(elsewhere, { recursive: true, force: true });
    }
  });
}
// End of the frozen block.

// `--host=`: the protocol is chosen by argument, never guessed from the input.
function removeAll(folders) {
  for (const folder of folders) rmSync(folder, { recursive: true, force: true });
}

const ONE_LINE = /^[^\n]+\n$/u;

for (const args of [['--host=other'], ['--host'], ['--host='], ['--host', 'antigravity'], ['--host=a\nb'], ['--host=other', '--host=antigravity']]) {
  test(`unsupported host ${JSON.stringify(args)}: one stderr line, no linting`, () => {
    const broken = tempFolder('host-unsupported', BROKEN_HUB);
    try {
      const r = spawnHook(args, { cwd: broken, input: { workspacePaths: [broken] } });
      assert.equal(r.status, 0);
      assert.equal(r.stdout, '');
      assert.match(r.stderr, ONE_LINE);
      assert.match(r.stderr, /did not run: unsupported "--host/u);
    } finally {
      removeAll([broken]);
    }
  });
}

// `--host=antigravity`. Every run starts inside a broken hub and gets the same
// broken hub as path argument, so a fallback to either one shows up as output.
const antigravityStopInput = JSON.parse(
  readFileSync(join(root, 'tests', 'fixtures', 'antigravity-stop-input.json'), 'utf8'),
);

function antigravityInput(workspacePaths, overrides = {}) {
  // An `undefined` value drops the key from the serialized input.
  return { ...antigravityStopInput, workspacePaths, cwd: workspacePaths?.[0], ...overrides };
}

function runAntigravity(input) {
  const decoy = tempFolder('antigravity-decoy', { '.apex/_INDEX.md': '# Index\n- [Decoy](decoy.md)\n' });
  try {
    return spawnHook(['--host=antigravity', decoy], { cwd: decoy, input });
  } finally {
    removeAll([decoy]);
  }
}

function withFolders(filesets, fn) {
  const folders = filesets.map((files) => tempFolder('antigravity', files));
  try {
    return fn(...folders);
  } finally {
    removeAll(folders);
  }
}

const SILENT = { status: 0, stdout: '', stderr: '' };
const ANTIGRAVITY_REASON = `steepy validate-hub: 2 hub violation(s):
  - anti-orphan: .apex/orphan.md is not linked from .apex/_INDEX.md
  - broken link: .apex/_INDEX.md -> gone.md
If this turn changed the hub, fix it (or run /check) before ending the turn.
If the user asked only for a report, or these violations were already there, list them for the user and end the turn without editing.`;
const CONTINUES = {
  status: 0,
  stdout: JSON.stringify({ decision: 'continue', reason: ANTIGRAVITY_REASON }),
  stderr: '',
};
const REPORTS_ONLY = { status: 0, stdout: '', stderr: `${ANTIGRAVITY_REASON}\n` };

test('antigravity: a broken hub continues the turn with the reason', () => {
  withFolders([BROKEN_HUB], (project) => {
    assert.deepEqual(runAntigravity(antigravityInput([project])), CONTINUES);
  });
});

test('antigravity: an absent terminationReason continues the turn', () => {
  withFolders([BROKEN_HUB], (project) => {
    const input = antigravityInput([project], { terminationReason: undefined });
    assert.deepEqual(runAntigravity(input), CONTINUES);
  });
});

test('antigravity: the second call of the same turn reports on stderr and never continues again', () => {
  withFolders([BROKEN_HUB], (project) => {
    const input = antigravityInput([project], { continuationActive: true, executionNum: 1 });
    assert.deepEqual(runAntigravity(input), REPORTS_ONLY);
  });
});

for (const terminationReason of ['ERROR', 'USER_CANCELED']) {
  test(`antigravity: a turn ended by ${terminationReason} reports on stderr only`, () => {
    withFolders([BROKEN_HUB], (project) => {
      assert.deepEqual(runAntigravity(antigravityInput([project], { terminationReason })), REPORTS_ONLY);
    });
  });
}

test('antigravity: a coherent hub with a warning and a folder without a hub are silent', () => {
  withFolders([COHERENT_HUB, NO_HUB], (coherent, plain) => {
    assert.deepEqual(runAntigravity(antigravityInput([coherent])), SILENT);
    assert.deepEqual(runAntigravity(antigravityInput([plain])), SILENT);
  });
});

test('antigravity: only workspacePaths names the project, never the working directory, the path argument or the input cwd', () => {
  withFolders([COHERENT_HUB, BROKEN_HUB], (coherent, broken) => {
    const r = spawnHook(['--host=antigravity', broken], {
      cwd: broken,
      input: antigravityInput([coherent], { cwd: broken }),
    });
    assert.deepEqual(r, SILENT);
  });
});

function assertDidNotRun(result, why) {
  assert.equal(result.status, 0);
  assert.equal(result.stdout, '');
  assert.match(result.stderr, ONE_LINE);
  assert.match(result.stderr, /^steepy validate-hub did not run: /u);
  assert.match(result.stderr, why);
}

for (const input of ['', 'not json', '{"workspacePaths":']) {
  test(`antigravity: invalid JSON ${JSON.stringify(input)} gives one stderr line`, () => {
    assertDidNotRun(runAntigravity(input), /not valid JSON/u);
  });
}

for (const { name, paths } of [
  { name: 'empty', paths: () => [] },
  { name: 'missing', paths: () => undefined },
  { name: 'null', paths: () => null },
  { name: 'a plain string', paths: (project) => project },
  { name: 'relative', paths: () => ['.'] },
  { name: 'an empty string', paths: () => [''] },
  { name: 'non-string', paths: () => [42] },
  { name: 'one absolute and one relative', paths: (project) => [project, './app'] },
]) {
  test(`antigravity: workspacePaths ${name} gives one stderr line and lints nothing`, () => {
    withFolders([BROKEN_HUB], (project) => {
      const input = antigravityInput(paths(project), { cwd: project });
      assertDidNotRun(runAntigravity(input), /workspacePaths/u);
    });
  });
}

for (const input of ['null', '[]', '"text"']) {
  test(`antigravity: JSON input ${input} has no workspacePaths and gives one stderr line`, () => {
    assertDidNotRun(runAntigravity(input), /workspacePaths/u);
  });
}

test('antigravity: a folder that does not exist gives one stderr line and lints nothing', () => {
  withFolders([BROKEN_HUB], (project) => {
    const missing = join(project, 'no\nsuch-folder');
    for (const workspacePaths of [[missing], [project, missing]]) {
      const result = runAntigravity(antigravityInput(workspacePaths, { cwd: project }));
      assertDidNotRun(result, /cannot resolve .*such-folder" \(ENOENT\)/u);
    }
  });
});

for (const { name, files, expected } of [
  { name: 'a broken hub', files: BROKEN_HUB, expected: CONTINUES },
  { name: 'a coherent hub', files: COHERENT_HUB, expected: SILENT },
  { name: 'no hub', files: NO_HUB, expected: SILENT },
]) {
  test(`antigravity: a symlinked project folder with ${name} behaves like its target`, () => {
    withFolders([files, {}], (target, links) => {
      const link = join(links, 'project');
      symlinkSync(target, link, 'dir');
      assert.deepEqual(runAntigravity(antigravityInput([target])), expected);
      assert.deepEqual(runAntigravity(antigravityInput([link])), expected);
    });
  });
}

test('antigravity: with two folders each violation names its folder as received', () => {
  withFolders([COHERENT_HUB, BROKEN_HUB, {}], (coherent, broken, links) => {
    const link = join(links, 'project');
    symlinkSync(broken, link, 'dir');
    const r = runAntigravity(antigravityInput([coherent, link]));
    assert.equal(r.status, 0);
    assert.equal(r.stderr, '');
    const { decision, reason } = JSON.parse(r.stdout);
    assert.equal(decision, 'continue');
    assert.deepEqual(reason.split('\n').slice(0, 3), [
      'steepy validate-hub: 2 hub violation(s):',
      `  - ${link}: anti-orphan: .apex/orphan.md is not linked from .apex/_INDEX.md`,
      `  - ${link}: broken link: .apex/_INDEX.md -> gone.md`,
    ]);
    assert.ok(!reason.includes(coherent), 'the coherent folder must not be named');
  });
});

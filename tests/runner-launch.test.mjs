import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, join } from 'node:path';
import { describe, it } from 'node:test';
import { setTimeout as sleep } from 'node:timers/promises';

import { bareModelMappingsForHarness, EFFORT_LEVELS } from '../adapters/model-mappings.mjs';
import {
  assertRunnerEffort, boundedProbe, createPermissionObserver, guardRule, resolveRunnerLaunch,
} from '../scripts/runner-launch.mjs';

async function inTempDir(body) {
  const dir = mkdtempSync(join(tmpdir(), 'steepy-runner-launch-'));
  try {
    return await body(dir);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

const nodeProbe = (dir, script, limits = {}) => boundedProbe(
  process.execPath, ['-e', script], { cwd: dir, timeoutMs: 20000, maxBuffer: 4096, ...limits },
);

// Uses up its own file descriptors, then probes: spawn cannot open the pipe.
const STARVED_PROBE = `
  import { openSync, writeSync } from 'node:fs';
  const { boundedProbe } = await import(process.argv[1]);
  try { for (;;) openSync('/dev/null', 'r'); } catch (error) {
    if (error.code !== 'EMFILE') throw error;
  }
  const result = await boundedProbe(process.execPath, ['-e', ''], { cwd: '.', timeoutMs: 5000, maxBuffer: 64 });
  // process.stdout would need a descriptor of its own to be created.
  writeSync(1, JSON.stringify({ status: result.status, code: result.error?.code }));
`;

describe('boundedProbe', () => {
  // A child process carries the low limit, so this one is never starved.
  it('settles as not started when no file descriptor is left for the spawn', {
    skip: process.platform === 'win32',
  }, () => inTempDir((dir) => {
    const run = spawnSync('/bin/sh', [
      '-c', 'ulimit -n 128 && exec "$0" "$@"', process.execPath, '--input-type=module', '-e', STARVED_PROBE,
      new URL('../scripts/runner-launch.mjs', import.meta.url).href,
    ], { cwd: dir, encoding: 'utf8', timeout: 20000 });
    assert.equal(run.status, 0, run.stderr);
    assert.deepEqual(JSON.parse(run.stdout), { status: null, code: 'EMFILE' });
  }));

  it('returns the exit status and output of the command', () => inTempDir(async (dir) => {
    const result = await nodeProbe(dir, "process.stdout.write('ok')");
    assert.equal(result.status, 0);
    assert.equal(result.stdout, 'ok');
  }));

  it('keeps a character split across two chunks whole', () => inTempDir(async (dir) => {
    const result = await nodeProbe(dir, `
      const bytes = Buffer.from('\\u00e8');
      process.stdout.write(bytes.subarray(0, 1));
      setTimeout(() => process.stdout.write(bytes.subarray(1)), 200);
    `);
    assert.equal(result.stdout, '\u00e8');
  }));

  it('names output past the size bound', () => inTempDir(async (dir) => {
    const result = await nodeProbe(dir, "process.stdout.write('x'.repeat(100))", { maxBuffer: 10 });
    assert.equal(result.status, null);
    assert.equal(result.error.message, 'probe output overflow');
  }));

  it('names a command that does not finish in time', () => inTempDir(async (dir) => {
    const result = await nodeProbe(dir, 'setInterval(() => {}, 100)', { timeoutMs: 200 });
    assert.equal(result.status, null);
    assert.equal(result.signal, 'SIGKILL');
    assert.equal(result.error.message, 'probe timeout');
  }));
});

const HARNESSES = ['claude', 'codex', 'opencode'];
const noProbe = () => assert.fail('no probe is expected');

describe('assertRunnerEffort', () => {
  it('accepts no choice on every harness', () => {
    for (const harness of HARNESSES) assert.equal(assertRunnerEffort(harness, undefined), undefined);
  });

  it('accepts each level on claude and codex', () => {
    for (const harness of ['claude', 'codex']) {
      for (const level of EFFORT_LEVELS) assert.equal(assertRunnerEffort(harness, level), undefined);
    }
  });

  it('refuses a level that is not in the list, naming the list', () => {
    for (const harness of HARNESSES) {
      for (const level of ['ultra', 'persistent', 'HIGH', '', null, 3]) {
        assert.throws(() => assertRunnerEffort(harness, level), {
          name: 'TypeError', message: '--effort must be one of low, medium, high, xhigh, max',
        });
      }
    }
  });

  it('refuses any level on opencode', () => {
    for (const level of EFFORT_LEVELS) {
      assert.throws(() => assertRunnerEffort('opencode', level), {
        name: 'TypeError', message: '--effort is not supported for opencode',
      });
    }
  });
});

describe('resolveRunnerLaunch without a probe', () => {
  it('keeps the choice of a claude run', async () => {
    for (const effort of [undefined, 'max']) {
      const launch = await resolveRunnerLaunch('claude', { cwd: '/repo', effort, probe: noProbe });
      assert.deepEqual(launch, { effort, effortReason: null, refusal: null });
      assert.ok(Object.isFrozen(launch));
    }
  });

  it('passes no effort to opencode', async () => {
    const launch = await resolveRunnerLaunch('opencode', { cwd: '/repo', probe: noProbe });
    assert.deepEqual(launch, { effort: undefined, effortReason: null, refusal: null });
    assert.ok(Object.isFrozen(launch));
  });

  it('refuses a bad choice before any probe', async () => {
    await assert.rejects(resolveRunnerLaunch('codex', { cwd: '/repo', effort: 'ultra', probe: noProbe }), TypeError);
    await assert.rejects(resolveRunnerLaunch('opencode', { cwd: '/repo', effort: 'high', probe: noProbe }), TypeError);
  });
});

const HELP_WITH_EFFORT = 'Usage: codex exec [OPTIONS]\n\n      --effort <LEVEL>\n          Reasoning effort\n      --approve-for-me\n';
const HELP_WITHOUT_EFFORT = 'Usage: codex exec [OPTIONS]\n\n      --model <MODEL>\n      --approve-for-me\n';
const HELP_WITHOUT_GUARD = 'Usage: codex exec [OPTIONS]\n\n      --effort <LEVEL>\n';
const NO_EFFORT_REASON = 'this codex exec has no --effort; it needs Codex 0.180.0 or later';
const SECRET = 'SECRET-FROM-THE-COMMAND';

const LIST = JSON.stringify({ models: [
  { slug: 'gpt-7-sol', priority: 1, visibility: 'list' },
  { slug: 'gpt-7-luna', priority: 2, visibility: 'list' },
] });
const LIST_WITHOUT_LUNA = JSON.stringify({ models: [{ slug: 'gpt-7-sol', priority: 1, visibility: 'list' }] });

const printing = (text) => `cat <<'END_OF_TEXT'\n${text}\nEND_OF_TEXT`;
const TABLE_MODELS = bareModelMappingsForHarness('codex');

// Runs `body` with `path` as PATH, restored afterwards.
async function withPath(path, body) {
  const before = process.env.PATH;
  process.env.PATH = path;
  try {
    return await body();
  } finally {
    process.env.PATH = before;
  }
}

// A fake `codex` first on PATH: `list` answers `debug models`, `help` answers `exec --help`.
function withFakeCodex({ list = printing(LIST), help = printing(HELP_WITH_EFFORT) }, body) {
  return inTempDir(async (dir) => {
    writeFileSync(join(dir, 'codex'), `#!/bin/sh
if [ "$1 $2" = "debug models" ]; then
${list}
elif [ "$1 $2" = "exec --help" ]; then
${help}
else
exit 64
fi
`);
    chmodSync(join(dir, 'codex'), 0o755);
    return withPath(`${dir}${delimiter}${process.env.PATH}`, () => body(dir));
  });
}

// The real probe with tighter limits on the model list only.
const limitedList = (limits) => (command, args, options) => boundedProbe(
  command, args, args[0] === 'debug' ? { ...options, ...limits } : options,
);

const resolveCodex = (dir, options = {}) => resolveRunnerLaunch('codex', { cwd: dir, ...options });

function assertTableFallback(launch, reason) {
  assert.deepEqual(launch.modelMappings, TABLE_MODELS);
  for (const source of Object.values(launch.modelSources)) {
    assert.deepEqual(source, { source: 'table', reason });
  }
  assert.ok(!JSON.stringify(launch).includes(SECRET));
}

function isAbsent(target) {
  try {
    process.kill(target, 0);
    return false;
  } catch (error) {
    return error.code === 'ESRCH';
  }
}

async function assertGone(target) {
  const deadline = Date.now() + 10000;
  while (!isAbsent(target)) {
    assert.ok(Date.now() < deadline, `process ${target} is still there`);
    await sleep(20);
  }
}

describe('resolveRunnerLaunch on codex', () => {
  it('asks for the list and the help at the same time, each within its bounds', async () => {
    const calls = [];
    const launch = resolveRunnerLaunch('codex', {
      cwd: '/repo',
      probe: (...args) => new Promise((done) => { calls.push({ args, done }); }),
    });
    assert.deepEqual(calls.map((call) => call.args), [
      ['codex', ['debug', 'models'], { cwd: '/repo', timeoutMs: 10000, maxBuffer: 16 * 1024 * 1024 }],
      ['codex', ['exec', '--help'], { cwd: '/repo', timeoutMs: 5000, maxBuffer: 1024 * 1024 }],
    ]);
    calls[0].done({ status: 0, stdout: LIST, signal: null });
    calls[1].done({ status: 0, stdout: HELP_WITH_EFFORT, signal: null });
    await launch;
  });

  it('takes the models from a list that works and leaves the effort to the tier', () => withFakeCodex({}, async (dir) => {
    const launch = await resolveCodex(dir);
    assert.deepEqual(launch, {
      modelMappings: { cheap: 'gpt-7-luna', standard: 'gpt-7-sol', 'most-capable': 'gpt-7-sol' },
      modelSources: {
        cheap: { source: 'codex-list', reason: null },
        standard: { source: 'codex-list', reason: null },
        'most-capable': { source: 'codex-list', reason: null },
      },
      effort: undefined,
      effortReason: null,
      refusal: null,
    });
    assert.ok(Object.isFrozen(launch));
  }));

  it('keeps the level the user chose', () => withFakeCodex({}, async (dir) => {
    const launch = await resolveCodex(dir, { effort: 'low' });
    assert.equal(launch.effort, 'low');
    assert.equal(launch.effortReason, null);
  }));

  it('falls back when the list command exits with an error', () => withFakeCodex(
    { list: `echo ${SECRET}\necho ${SECRET} >&2\nexit 1` },
    async (dir) => assertTableFallback(await resolveCodex(dir), 'codex debug models failed (exit 1)'),
  ));

  it('falls back when the list command is stopped by a signal', () => withFakeCodex(
    { list: 'kill -TERM $$' },
    async (dir) => assertTableFallback(await resolveCodex(dir), 'codex debug models was stopped by a signal'),
  ));

  it('falls back when the list is too large', () => withFakeCodex({}, async (dir) => {
    const launch = await resolveCodex(dir, { probe: limitedList({ maxBuffer: 10 }) });
    assertTableFallback(launch, 'codex debug models printed too much');
  }));

  it('falls back on a hung list command and leaves no process behind', () => withFakeCodex(
    { list: 'sleep 60 &\necho "$$ $!" > pids\nwait' },
    async (dir) => {
      const launch = await resolveCodex(dir, { probe: limitedList({ timeoutMs: 3000 }) });
      assertTableFallback(launch, 'codex debug models timed out');
      const [leader, member] = readFileSync(join(dir, 'pids'), 'utf8').trim().split(' ').map(Number);
      await assertGone(-leader);
      await assertGone(member);
    },
  ));

  it('falls back when the list is not JSON', () => withFakeCodex(
    { list: `echo ${SECRET}` },
    async (dir) => assertTableFallback(await resolveCodex(dir), 'the model list is unreadable'),
  ));

  it('takes only the missing family from the table', () => withFakeCodex(
    { list: printing(LIST_WITHOUT_LUNA) },
    async (dir) => {
      const launch = await resolveCodex(dir);
      assert.equal(launch.modelMappings.cheap, TABLE_MODELS.cheap);
      assert.deepEqual(launch.modelSources.cheap, {
        source: 'table', reason: 'the list has no visible gpt-<version>-luna model',
      });
      assert.equal(launch.modelMappings.standard, 'gpt-7-sol');
      assert.equal(launch.modelSources.standard.source, 'codex-list');
    },
  ));

  it('falls back when codex is not installed', () => inTempDir(async (dir) => {
    const launch = await withPath(dir, () => resolveCodex(dir, { effort: 'high' }));
    assertTableFallback(launch, 'codex debug models did not start');
    assert.equal(launch.effort, null);
    assert.equal(launch.effortReason, NO_EFFORT_REASON);
  }));

  it('falls back when the probe itself fails', async () => {
    const probe = () => Promise.reject(new Error(SECRET));
    const launch = await resolveRunnerLaunch('codex', { cwd: '/repo', probe });
    assertTableFallback(launch, 'codex debug models did not start');
    assert.equal(launch.effort, null);
  });

  it('refuses a Codex whose help has no automatic approval review', () => withFakeCodex(
    { help: printing(HELP_WITHOUT_GUARD) },
    async (dir) => assert.equal(
      (await resolveCodex(dir)).refusal, 'this codex exec has no --approve-for-me; update Codex',
    ),
  ));

  it('does not refuse on a help it could not read', () => withFakeCodex(
    { help: `${printing(HELP_WITHOUT_GUARD)}\nexit 2` },
    async (dir) => assert.equal((await resolveCodex(dir)).refusal, null),
  ));

  for (const [name, help] of [
    ['has no --effort option', printing(HELP_WITHOUT_EFFORT)],
    ['fails', `${printing(HELP_WITH_EFFORT)}\nexit 2`],
  ]) {
    it(`passes no effort when the help ${name}`, () => withFakeCodex({ help }, async (dir) => {
      for (const effort of [undefined, 'xhigh']) {
        const launch = await resolveCodex(dir, { effort });
        assert.equal(launch.effort, null);
        assert.equal(launch.effortReason, NO_EFFORT_REASON);
        assert.equal(launch.modelMappings.standard, 'gpt-7-sol');
      }
    }));
  }
});

describe('permissions of an unattended child', () => {
  it('gives a rule to the harnesses with a guard, and none to OpenCode', () => {
    for (const harness of ['claude', 'codex']) assert.match(guardRule(harness), /denied for good/);
    assert.equal(guardRule('opencode'), null);
  });

  it('names each refused tool once, and nothing when none was refused', () => {
    const observer = createPermissionObserver();
    for (const envelope of [undefined, { event: 'completed', metadata: {} }]) observer.observe(envelope);
    assert.equal(observer.summary(), null);
    observer.observe({ event: 'completed', metadata: { deniedTools: ['Bash', 'Write'] } });
    observer.observe({ event: 'completed', metadata: { deniedTools: ['Bash'] } });
    assert.equal(observer.summary(), 'permission denied to Bash, Write');
  });
});

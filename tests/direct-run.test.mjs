import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { isDirectRun } from '../scripts/direct-run.mjs';

const root = dirname(dirname(fileURLToPath(import.meta.url)));
const scriptsDir = join(root, 'scripts');

function withTemp(run) {
  const dir = mkdtempSync(join(tmpdir(), 'steepy-direct-run-'));
  try {
    return run(dir);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

describe('isDirectRun', () => {
  it('accepts the module itself, also through a linked file or folder', () => withTemp((dir) => {
    const real = join(dir, 'real');
    mkdirSync(real);
    const script = join(real, 'tool.mjs');
    writeFileSync(script, '');
    symlinkSync(real, join(dir, 'linked-folder'));
    symlinkSync(script, join(dir, 'linked-file.mjs'));
    const url = pathToFileURL(script).href;
    for (const entry of [script, join(dir, 'linked-folder', 'tool.mjs'), join(dir, 'linked-file.mjs')]) {
      assert.equal(isDirectRun(url, entry), true, entry);
    }
  }));

  it('rejects another file, a path that does not exist, and no path', () => withTemp((dir) => {
    const script = join(dir, 'tool.mjs');
    const other = join(dir, 'other.mjs');
    writeFileSync(script, '');
    writeFileSync(other, '');
    const url = pathToFileURL(script).href;
    for (const entry of [other, join(dir, 'missing.mjs'), '{"json":"argument"}', '', null]) {
      assert.equal(isDirectRun(url, entry), false, String(entry));
    }
  }));
});

describe('command-line scripts', () => {
  it('all use isDirectRun, so a linked path never does nothing with exit 0', () => {
    const offenders = readdirSync(scriptsDir)
      .filter((name) => name.endsWith('.mjs') && name !== 'direct-run.mjs')
      .filter((name) => readFileSync(join(scriptsDir, name), 'utf8').includes('process.argv[1]'));
    assert.deepEqual(offenders, []);
  });

  it('validate-hub reports the same violations through a linked folder', () => withTemp((dir) => {
    const hub = join(dir, 'broken-hub');
    mkdirSync(join(hub, '.apex'), { recursive: true });
    symlinkSync(scriptsDir, join(dir, 'linked-scripts'));
    const run = (folder) => spawnSync(process.execPath, [join(folder, 'validate-hub.mjs'), hub], { encoding: 'utf8' });
    const direct = run(scriptsDir);
    const linked = run(join(dir, 'linked-scripts'));
    assert.equal(direct.status, 1, direct.stdout + direct.stderr);
    assert.match(direct.stdout + direct.stderr, /violation/);
    assert.deepEqual([linked.status, linked.stdout, linked.stderr], [direct.status, direct.stdout, direct.stderr]);
  }));
});

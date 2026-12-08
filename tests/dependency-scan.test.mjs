import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { execFileSync, spawnSync } from 'node:child_process';
import {
  accessSync,
  constants,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, delimiter, dirname, isAbsolute, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  DEPENDENCY_FILES,
  compareVersions,
  dependencyFilesDigest,
  fixedFromRange,
  listDependencyFiles,
  parseDependencyScanArtifact,
  preflightDependencies,
  renderDependencyScan,
  renderProjectDependencyScan,
  scanDependencies,
  scanProject,
  writeDependencyScanArtifact,
} from '../scripts/dependency-scan.mjs';
import { observeSource } from '../scripts/source-observation.mjs';

const sha256 = (value) => createHash('sha256').update(value).digest('hex');

function findOnPath(name) {
  for (const dir of (process.env.PATH ?? '').split(delimiter)) {
    if (!isAbsolute(dir)) continue;
    const candidate = join(dir, name);
    try {
      if (!statSync(candidate).isFile()) continue;
      accessSync(candidate, constants.X_OK);
      return candidate;
    } catch {
      // keep looking
    }
  }
  throw new Error(`${name} is required on PATH for this suite`);
}

const REAL_GIT = findOnPath('git');

function withSandbox(body) {
  const dir = mkdtempSync(join(tmpdir(), 'steepy-dependency-scan-'));
  const cleanup = () => rmSync(dir, { recursive: true, force: true });
  let result;
  try {
    result = body(dir);
  } catch (error) {
    cleanup();
    throw error;
  }
  if (result instanceof Promise) return result.finally(cleanup);
  cleanup();
  return result;
}

function git(root, ...args) {
  return execFileSync(REAL_GIT, args, { cwd: root, encoding: 'utf8' });
}

function put(root, path, text) {
  mkdirSync(dirname(join(root, path)), { recursive: true });
  writeFileSync(join(root, path), text);
}

function makeRepo(dir) {
  const root = join(dir, 'repo');
  mkdirSync(root);
  git(root, 'init', '-q', '-b', 'main');
  git(root, 'config', 'user.name', 'Test');
  git(root, 'config', 'user.email', 'test@example.test');
  git(root, 'config', 'commit.gpgsign', 'false');
  put(root, '.gitignore', '.apex/work/\nignored/\n');
  return root;
}

function commitAll(root, message = 'commit') {
  git(root, 'add', '-A');
  git(root, 'commit', '-qm', message);
  return git(root, 'rev-parse', 'HEAD').trim();
}

const SCRIPT = fileURLToPath(new URL('../scripts/dependency-scan.mjs', import.meta.url));
const FAKE_TOOL = fileURLToPath(new URL('./fixtures/dependency-scan/fake-tool.mjs', import.meta.url));
const FAKE_CONFIG = 'fake-scan.json';

// A private PATH holding only fake scanners and a link to the real git, so a
// scanner installed on this machine can never run.
function makeBin(dir, tools) {
  const bin = join(dir, 'bin');
  mkdirSync(bin);
  for (const tool of tools) {
    writeFileSync(
      join(bin, tool),
      `#!/bin/sh\nexec "${process.execPath}" "${FAKE_TOOL}" ${tool} "$@"\n`,
      { mode: 0o755 },
    );
  }
  symlinkSync(REAL_GIT, join(bin, 'git'));
  return bin;
}

// The scanner passes a tool only allow-listed variables, so the fakes read their
// setup from a config file in HOME. Each env gets a fresh HOME because some
// tests build several envs before running any of them.
function withFakeConfig(env, dir, config) {
  const home = mkdtempSync(join(dir, 'home-'));
  writeFileSync(join(home, FAKE_CONFIG), `${JSON.stringify(config)}\n`);
  return { ...env, HOME: home };
}

function toolEnv(dir, bin, modes = {}, { recordEnv = false } = {}) {
  return withFakeConfig(
    { PATH: bin, GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null' },
    dir,
    { log: join(dir, 'tools.log'), modes, bodies: {}, recordEnv },
  );
}

// The fake prints a test-built output and exits with `code`.
function withBody(env, tool, body, code) {
  const config = JSON.parse(readFileSync(join(env.HOME, FAKE_CONFIG), 'utf8'));
  return withFakeConfig(env, dirname(env.HOME), {
    ...config,
    modes: { ...config.modes, [tool]: 'body' },
    bodies: { ...config.bodies, [tool]: { stdout: typeof body === 'string' ? body : `${JSON.stringify(body)}\n`, code } },
  });
}

function toolLog(dir) {
  let text;
  try {
    text = readFileSync(join(dir, 'tools.log'), 'utf8');
  } catch (error) {
    if (error.code === 'ENOENT') return [];
    throw error;
  }
  return text.split('\n').filter((line) => line !== '').map((line) => JSON.parse(line));
}

function packageLock(packages, extra = {}) {
  const entries = Object.fromEntries(Object.entries(packages).map(([name, version]) => [
    `node_modules/${name}`,
    { version, resolved: `https://registry.npmjs.org/${name}/-/${name}-${version}.tgz` },
  ]));
  return `${JSON.stringify({
    name: 'fixture-app',
    version: '1.0.0',
    lockfileVersion: 3,
    requires: true,
    packages: { '': { name: 'fixture-app', version: '1.0.0' }, ...entries, ...extra },
  }, null, 2)}\n`;
}

const OSV_ARGS = ['scan', 'source', '--format', 'json', '--no-resolve', '--no-call-analysis=all', '-L'];

// Base: minimist 1.2.0. Working tree: adds lodash 4.17.20 and evil-pkg 1.0.0
// plus a linked workspace package that is not an installed dependency.
function npmRepo(dir, baseLock = packageLock({ minimist: '1.2.0' })) {
  const root = makeRepo(dir);
  put(root, 'package.json', '{"name":"fixture-app","version":"1.0.0"}\n');
  if (baseLock !== null) put(root, 'package-lock.json', baseLock);
  const base = commitAll(root, 'baseline');
  put(root, 'package-lock.json', packageLock(
    { 'evil-pkg': '1.0.0', lodash: '4.17.20', minimist: '1.2.0' },
    {
      'node_modules/local-lib': { resolved: 'packages/local-lib', link: true },
      'packages/local-lib': { name: 'local-lib', version: '0.0.1' },
    },
  ));
  return { root, base };
}

const npmFinding = (fields) => ({ file: 'package-lock.json', ...fields });

const OSV_FINDINGS = [
  npmFinding({
    tool: 'osv-scanner', package: 'evil-pkg', version: '1.0.0', change: 'added', advisory: 'MAL-2025-1234',
    aliases: [], severity: 'high', reportedSeverity: 'unknown', fixed: 'none', category: 'human-decision',
  }),
  npmFinding({
    tool: 'osv-scanner', package: 'lodash', version: '4.17.20', change: 'added', advisory: 'GHSA-35jh-r3h4-6jhm',
    aliases: ['CVE-2021-23337'], severity: 'high', reportedSeverity: '7.2', fixed: '4.17.21', category: 'blocking',
  }),
  npmFinding({
    tool: 'osv-scanner', package: 'minimist', version: '1.2.0', change: 'pre-existing', advisory: 'GHSA-vh95-rmgr-6w4m',
    aliases: ['CVE-2020-7598'], severity: 'medium', reportedSeverity: 'MODERATE', fixed: '1.2.3', category: 'report',
  }),
  npmFinding({
    tool: 'osv-scanner', package: 'minimist', version: '1.2.0', change: 'pre-existing', advisory: 'GHSA-xvch-5gv4-984h',
    aliases: ['CVE-2021-44906'], severity: 'critical', reportedSeverity: '9.8', fixed: '1.2.6', category: 'report',
  }),
];

const NPM_FINDINGS = [
  npmFinding({
    tool: 'npm', package: 'evil-pkg', version: '1.0.0', change: 'added', advisory: 'npm-1099999',
    aliases: [], severity: 'critical', reportedSeverity: 'critical', fixed: 'none', category: 'human-decision',
  }),
  npmFinding({
    tool: 'npm', package: 'lodash', version: '4.17.20', change: 'added', advisory: 'GHSA-29mw-wpgm-hmr9',
    aliases: [], severity: 'medium', reportedSeverity: 'moderate', fixed: '4.17.21', category: 'report',
  }),
  npmFinding({
    tool: 'npm', package: 'lodash', version: '4.17.20', change: 'added', advisory: 'GHSA-35jh-r3h4-6jhm',
    aliases: [], severity: 'high', reportedSeverity: 'high', fixed: '4.17.21', category: 'blocking',
  }),
  npmFinding({
    tool: 'npm', package: 'minimist', version: '1.2.0', change: 'pre-existing', advisory: 'GHSA-xvch-5gv4-984h',
    aliases: [], severity: 'critical', reportedSeverity: 'critical', fixed: '1.2.6', category: 'report',
  }),
];

const verified = (ecosystem, file, tool) => ({ ecosystem, file, status: 'verified', tool, reason: null });
const notVerified = (ecosystem, file, reason) => ({ ecosystem, file, status: 'not-verified', tool: null, reason });
const LOCKFILE_GONE = 'lockfile deleted or not an ordinary file';

test('compareVersions compares numeric dot segments and refuses anything else', () => {
  assert.equal(compareVersions('1.2.3', '1.2.3'), 0);
  assert.equal(compareVersions('v1.2.3', '1.2.3'), 0);
  assert.equal(compareVersions('1.2', '1.2.0'), 0);
  assert.equal(compareVersions('1.10.0', '1.9.9'), 1);
  assert.equal(compareVersions('0.9.0', '1.0.0'), -1);
  assert.equal(compareVersions('4.17.20', '4.17.21'), -1);
  assert.equal(compareVersions('0', '0.0.1'), -1);
  assert.equal(compareVersions('12345678901234567890.1', '12345678901234567890.0'), 1);
  assert.equal(compareVersions('1.0.0-beta', '1.0.0'), null);
  assert.equal(compareVersions('1.0.0', '1.0.0+build.1'), null);
  assert.equal(compareVersions('vv1.0.0', '1.0.0'), null);
  assert.equal(compareVersions('1..2', '1.2'), null);
  assert.equal(compareVersions('', '1.0.0'), null);
  assert.equal(compareVersions('1.x', '1.0'), null);
  assert.equal(compareVersions(undefined, '1.0.0'), null);
});

test('fixedFromRange reads a fixed version only from one unambiguous npm clause', () => {
  assert.equal(fixedFromRange('<4.17.21', '4.17.20', 'npm'), '4.17.21');
  assert.equal(fixedFromRange('<4.17.21', '4.17.21', 'npm'), 'none');
  assert.equal(fixedFromRange('>=1.0.0 <1.2.3 || <0.9.0', '1.1.0', 'npm'), '1.2.3');
  assert.equal(fixedFromRange('>=1.0.0 <1.2.3 || <0.9.0', '0.5.0', 'npm'), '0.9.0');
  assert.equal(fixedFromRange('>=1.0.0 <1.2.3 || <0.9.0', '1.5.0', 'npm'), 'none');
  assert.equal(fixedFromRange('<0.2.4 || >=1.0.0 <1.2.6', '1.2.0', 'npm'), '1.2.6');
  assert.equal(fixedFromRange('^1.2.0', '1.2.5', 'npm'), 'none');
  assert.equal(fixedFromRange('~1.2.0', '1.2.5', 'npm'), 'none');
  assert.equal(fixedFromRange('*', '1.0.0', 'npm'), 'none');
  assert.equal(fixedFromRange('1.0.0 - 1.2.5', '1.1.0', 'npm'), 'none');
  assert.equal(fixedFromRange('<2.0.0 || <3.0.0', '1.0.0', 'npm'), 'none', 'two matching clauses');
  assert.equal(fixedFromRange('<=1.2.3', '1.0.0', 'npm'), 'none', 'no <X comparator');
  assert.equal(fixedFromRange('>=1.0.0 =1.0.0 >0.9.0 <1.0.1', '1.0.0', 'npm'), '1.0.1');
  // An unreadable clause might also contain the installed version, so the
  // single matching clause cannot be proven unique.
  assert.equal(fixedFromRange('<1.0.0 || ^2.0.0', '0.5.0', 'npm'), 'none');
  assert.equal(fixedFromRange('<4.17.21', '4.17.20-beta', 'npm'), 'none');
  assert.equal(fixedFromRange('<4.17.21-rc.1', '4.17.20', 'npm'), 'none');
  assert.equal(fixedFromRange('', '1.0.0', 'npm'), 'none');
  assert.throws(() => fixedFromRange('<1.0.0', '0.5.0', 'cobol'), /unknown range syntax/);
  assert.equal(fixedFromRange('>=1.0.0,<1.2.3', '1.1.0', 'npm'), 'none', 'a comma is not an npm conjunction');
  for (const key of ['constructor', '__proto__', 'toString']) {
    assert.throws(() => fixedFromRange('<1.0.0', '0.5.0', key), /unknown range syntax/, key);
  }
});

test('fixedFromRange reads composer ranges with | between clauses and , between comparators', () => {
  const range = '>=7,<7.4.5|>=4,<6.5.8';
  assert.equal(fixedFromRange(range, '7.4.4', 'composer'), '7.4.5');
  assert.equal(fixedFromRange(range, 'v7.4.4', 'composer'), '7.4.5', 'Symfony lockfiles prefix a v');
  assert.equal(fixedFromRange(range, '6.0.0', 'composer'), '6.5.8');
  assert.equal(fixedFromRange(range, '7.4.5', 'composer'), 'none');
  assert.equal(fixedFromRange(range, '3.9.9', 'composer'), 'none');
  assert.equal(fixedFromRange('>=8.0.0,<8.0.1|<7.15.2', '7.15.1', 'composer'), '7.15.2');
  assert.equal(fixedFromRange('>=1.0, <1.2.0 | >=2.0, <2.1.0', '2.0.5', 'composer'), '2.1.0');
  assert.equal(fixedFromRange('<2.0|<3.0', '1.0', 'composer'), 'none', 'two matching clauses');
  assert.equal(fixedFromRange('^1.0|<0.5', '0.1', 'composer'), 'none', 'an unreadable clause');
  assert.equal(fixedFromRange('>=1.0 <2.0', '1.5', 'composer'), 'none', 'a space is not a composer conjunction here');
  assert.equal(fixedFromRange('<7.4.5', 'dev-main', 'composer'), 'none');
});

test('DEPENDENCY_FILES is a frozen table of the lockfiles, their tools and the manifests they cover', () => {
  assert.ok(Object.isFrozen(DEPENDENCY_FILES));
  const osvOnly = (ecosystem) => ({ ecosystem, kind: 'lockfile', tools: ['osv-scanner'] });
  assert.deepEqual(
    Object.fromEntries(Object.entries(DEPENDENCY_FILES).map(([name, entry]) => [name, { ...entry }])),
    {
      'package-lock.json': { ecosystem: 'npm', kind: 'lockfile', tools: ['osv-scanner', 'npm'] },
      'pnpm-lock.yaml': { ecosystem: 'pnpm', kind: 'lockfile', tools: ['osv-scanner', 'pnpm'] },
      'package.json': {
        ecosystem: 'npm',
        kind: 'manifest',
        tools: [],
        lockfiles: ['package-lock.json', 'pnpm-lock.yaml', 'yarn.lock', 'bun.lock'],
      },
      'composer.lock': { ecosystem: 'composer', kind: 'lockfile', tools: ['osv-scanner', 'composer'] },
      'composer.json': { ecosystem: 'composer', kind: 'manifest', tools: [], lockfiles: ['composer.lock'] },
      'uv.lock': { ecosystem: 'python', kind: 'lockfile', tools: ['osv-scanner', 'uv'] },
      'requirements*.txt': { ecosystem: 'python', kind: 'lockfile', tools: ['osv-scanner', 'pip-audit'] },
      'pyproject.toml': {
        ecosystem: 'python', kind: 'manifest', tools: [], lockfiles: ['uv.lock', 'poetry.lock', 'requirements*.txt'],
      },
      'yarn.lock': osvOnly('yarn'),
      'bun.lock': osvOnly('bun'),
      'poetry.lock': osvOnly('poetry'),
      'Pipfile.lock': osvOnly('pipenv'),
      'go.mod': osvOnly('go'),
      'Cargo.lock': osvOnly('cargo'),
      'Gemfile.lock': osvOnly('bundler'),
      'pom.xml': osvOnly('maven'),
      'gradle.lockfile': osvOnly('gradle'),
    },
  );
  for (const entry of Object.values(DEPENDENCY_FILES)) {
    assert.ok(Object.isFrozen(entry));
    assert.ok(Object.isFrozen(entry.tools));
    if (entry.lockfiles) assert.ok(Object.isFrozen(entry.lockfiles));
  }
});

test('requirements files match by basename pattern, never by the table key itself', () => withSandbox((dir) => {
  const root = makeRepo(dir);
  for (const path of [
    'requirements.txt',
    'requirements-dev.txt',
    'requirements_test.txt',
    'requirements.prod.txt',
    'api/requirements-3.12.txt',
    'requirements*.txt',
    'requirements.in',
    'dev-requirements.txt',
    'requirements/base.txt',
    'Requirements.txt',
    'requirements dev.txt',
    'go.mod',
    'svc/Cargo.lock',
    'Pipfile.lock',
    'Pipfile',
    'go.sum',
  ]) {
    put(root, path, 'x==1.0\n');
  }
  commitAll(root, 'baseline');
  assert.deepEqual(listDependencyFiles(root), [
    'Pipfile.lock',
    'api/requirements-3.12.txt',
    'go.mod',
    'requirements-dev.txt',
    'requirements.prod.txt',
    'requirements.txt',
    'requirements_test.txt',
    'svc/Cargo.lock',
  ]);
}));

test('a changed manifest needs a covering lockfile, and a package.json change selects yarn and bun lockfiles', () => withSandbox(async (dir) => {
  const root = makeRepo(dir);
  const manifests = {
    'app/package.json': '{"name":"app"}\n',
    'cmp/composer.json': '{"name":"acme/cmp"}\n',
    'php/composer.json': '{"name":"acme/php"}\n',
    'ml/pyproject.toml': '[project]\nname = "ml"\n',
    'poet/pyproject.toml': '[project]\nname = "poet"\n',
    'py/pyproject.toml': '[project]\nname = "py"\n',
    'uvp/pyproject.toml': '[project]\nname = "uvp"\n',
  };
  for (const [path, text] of Object.entries(manifests)) put(root, path, text);
  put(root, 'app/yarn.lock', '# yarn lockfile v1\n');
  put(root, 'app/bun.lock', '{"lockfileVersion":1}\n');
  put(root, 'cmp/composer.lock', '{"packages":[],"packages-dev":[]}\n');
  put(root, 'ml/requirements-dev.txt', 'pytest==8.0.0\n');
  put(root, 'poet/poetry.lock', '# poetry\n');
  put(root, 'uvp/uv.lock', 'version = 1\n');
  commitAll(root, 'baseline');
  for (const [path, text] of Object.entries(manifests)) put(root, path, `${text}# changed\n`);
  const bin = makeBin(dir, ['osv-scanner']);
  const report = await scanDependencies({ repoRoot: root, base: 'HEAD', env: toolEnv(dir, bin, { 'osv-scanner': 'clean' }) });
  assert.deepEqual(report.units, [
    verified('bun', 'app/bun.lock', 'osv-scanner'),
    verified('yarn', 'app/yarn.lock', 'osv-scanner'),
    verified('composer', 'cmp/composer.lock', 'osv-scanner'),
    verified('python', 'ml/requirements-dev.txt', 'osv-scanner'),
    notVerified('composer', 'php/composer.json', 'no lockfile to audit'),
    verified('poetry', 'poet/poetry.lock', 'osv-scanner'),
    notVerified('python', 'py/pyproject.toml', 'no lockfile to audit'),
    verified('python', 'uvp/uv.lock', 'osv-scanner'),
  ]);
  assert.deepEqual(report.findings, []);
  assert.deepEqual(toolLog(dir).map(({ args }) => args.at(-1)), [
    'bun.lock', 'yarn.lock', 'composer.lock', 'requirements-dev.txt', 'poetry.lock', 'uv.lock',
  ]);
}));

test('listDependencyFiles keeps tracked and unignored untracked ordinary dependency files only', () => withSandbox((dir) => {
  const root = makeRepo(dir);
  put(root, 'package.json', '{}\n');
  put(root, 'package-lock.json', '{}\n');
  put(root, 'old/package-lock.json', '{}\n');
  put(root, 'vendor/node_modules/left/package.json', '{}\n');
  put(root, 'README.md', 'readme\n');
  commitAll(root, 'baseline');
  rmSync(join(root, 'old/package-lock.json'));
  put(root, 'web/pnpm-lock.yaml', "lockfileVersion: '9.0'\n");
  put(root, 'node_modules/lodash/package.json', '{}\n');
  put(root, 'ignored/package-lock.json', '{}\n');
  put(root, 'real/lock.json', '{}\n');
  mkdirSync(join(root, 'linked'));
  symlinkSync('../real/lock.json', join(root, 'linked/package-lock.json'));

  assert.deepEqual(listDependencyFiles(root), ['package-lock.json', 'package.json', 'web/pnpm-lock.yaml']);
  const expected = sha256([
    `package-lock.json\0${sha256('{}\n')}\n`,
    `package.json\0${sha256('{}\n')}\n`,
    `web/pnpm-lock.yaml\0${sha256("lockfileVersion: '9.0'\n")}\n`,
  ].join(''));
  assert.equal(dependencyFilesDigest(root), expected);
}));

test('dependencyFilesDigest of a repository without dependency files is the empty-string digest', () => withSandbox((dir) => {
  const root = makeRepo(dir);
  put(root, 'README.md', 'readme\n');
  commitAll(root);
  assert.deepEqual(listDependencyFiles(root), []);
  assert.equal(dependencyFilesDigest(root), sha256(''));
}));

test('listDependencyFiles refuses a directory below the Git top level', () => withSandbox((dir) => {
  const root = makeRepo(dir);
  put(root, 'web/package.json', '{}\n');
  commitAll(root);
  assert.throws(() => listDependencyFiles(join(root, 'web')), /top level/);
}));

test('scan runs osv-scanner first and classifies each advisory against the base lockfile', () => withSandbox(async (dir) => {
  const { root, base } = npmRepo(dir);
  const bin = makeBin(dir, ['osv-scanner', 'npm']);
  const report = await scanDependencies({
    repoRoot: root, base: 'HEAD', env: toolEnv(dir, bin, { 'osv-scanner': 'vuln', npm: 'vuln' }),
  });

  assert.equal(report.version, 1);
  assert.equal(report.base, base);
  assert.equal(report.head, 'working tree');
  assert.equal(report.sourceSnapshot, observeSource(root).digest);
  assert.equal(report.dependencyFilesDigest, dependencyFilesDigest(root));
  assert.equal(report.dependencyChanged, true);
  assert.deepEqual(report.units, [verified('npm', 'package-lock.json', 'osv-scanner')]);
  assert.deepEqual(report.findings, OSV_FINDINGS);
  assert.deepEqual(toolLog(dir), [
    { tool: 'osv-scanner', args: [...OSV_ARGS, 'package-lock.json'], cwd: realpathSync(root) },
  ]);
}));

test('a base lockfile with the package at another version makes the finding updated', () => withSandbox(async (dir) => {
  const { root } = npmRepo(dir, packageLock({ lodash: '4.17.15', minimist: '1.2.0' }));
  const bin = makeBin(dir, ['osv-scanner']);
  const report = await scanDependencies({ repoRoot: root, base: 'HEAD', env: toolEnv(dir, bin, { 'osv-scanner': 'vuln' }) });
  const lodash = report.findings.find((finding) => finding.package === 'lodash');
  assert.equal(lodash.change, 'updated');
  assert.equal(lodash.category, 'blocking');
}));

test('a lockfile absent at the base makes every finding added', () => withSandbox(async (dir) => {
  const { root } = npmRepo(dir, null);
  const bin = makeBin(dir, ['osv-scanner']);
  const report = await scanDependencies({ repoRoot: root, base: 'HEAD', env: toolEnv(dir, bin, { 'osv-scanner': 'vuln' }) });
  assert.deepEqual(report.findings.map(({ package: name, change, category }) => [name, change, category]), [
    ['evil-pkg', 'added', 'human-decision'],
    ['lodash', 'added', 'blocking'],
    ['minimist', 'added', 'report'],
    ['minimist', 'added', 'blocking'],
  ]);
}));

test('an unreadable base inventory makes every change unknown and every high finding a human decision', () => withSandbox(async (dir) => {
  const v1 = `${JSON.stringify({ name: 'fixture-app', lockfileVersion: 1, dependencies: { minimist: { version: '1.2.0' } } })}\n`;
  const { root } = npmRepo(dir, v1);
  const bin = makeBin(dir, ['osv-scanner']);
  const report = await scanDependencies({ repoRoot: root, base: 'HEAD', env: toolEnv(dir, bin, { 'osv-scanner': 'vuln' }) });
  assert.deepEqual(report.findings.map(({ package: name, change, category }) => [name, change, category]), [
    ['evil-pkg', 'unknown', 'human-decision'],
    ['lodash', 'unknown', 'human-decision'],
    ['minimist', 'unknown', 'report'],
    ['minimist', 'unknown', 'human-decision'],
  ]);
}));

test('npm audit runs only after osv-scanner fails and reads installed versions from the head lockfile', () => withSandbox(async (dir) => {
  const { root } = npmRepo(dir);
  const bin = makeBin(dir, ['osv-scanner', 'npm']);
  const report = await scanDependencies({
    repoRoot: root, base: 'HEAD', env: toolEnv(dir, bin, { 'osv-scanner': 'network', npm: 'vuln' }),
  });
  assert.deepEqual(report.units, [verified('npm', 'package-lock.json', 'npm')]);
  assert.deepEqual(report.findings, NPM_FINDINGS);
  assert.deepEqual(toolLog(dir).map(({ tool, args }) => [tool, args]), [
    ['osv-scanner', [...OSV_ARGS, 'package-lock.json']],
    ['npm', ['audit', '--json']],
  ]);
}));

// Each case's limit bounds every tool it runs. A tool that must finish gets a generous limit, so a
// slow cold start under parallel test load never reads as a timeout. The hanging fake gets a short
// limit that still lets the follow-up tool start.
const FINISH_MS = 10_000;
const HANG_MS = 3_000;

const OSV_FAILURES = [
  ['missing', 'osv-scanner missing'],
  ['error', 'osv-scanner exited 128: No package sources found, --help for usage information.'],
  ['network', 'osv-scanner exited 127: failed to query OSV: Post "https://api.osv.dev/v1/querybatch": dial tcp: lookup api.osv.dev: no such host'],
  ['timeout', `osv-scanner timed out after ${HANG_MS}ms`],
  ['unparsable', 'osv-scanner output unparsable'],
  ['flood', 'osv-scanner output exceeded 64 MiB'],
  ['unstartable', 'osv-scanner could not start: ENOENT'],
];

for (const [kind, reason] of OSV_FAILURES) {
  // The timeout bounds a regression in the bounded run: it fails, never hangs.
  test(`an osv-scanner ${kind} failure moves on to npm and a unit no tool checks stays not verified`, { timeout: 30_000 }, () => withSandbox(async (dir) => {
    const { root } = npmRepo(dir);
    const bin = makeBin(dir, kind === 'missing' ? ['npm'] : ['osv-scanner', 'npm']);
    if (kind === 'unstartable') {
      // Found on PATH and executable, but its interpreter does not exist.
      writeFileSync(join(bin, 'osv-scanner'), '#!/nonexistent/interpreter\n', { mode: 0o755 });
    }
    const report = await scanDependencies({
      repoRoot: root,
      base: 'HEAD',
      timeoutMs: kind === 'timeout' ? HANG_MS : FINISH_MS,
      env: toolEnv(dir, bin, { 'osv-scanner': kind, npm: 'error' }),
    });
    assert.deepEqual(report.units, [notVerified(
      'npm',
      'package-lock.json',
      `${reason}; npm exited 1: npm error audit This command requires an existing lockfile.`,
    )]);
    assert.deepEqual(report.findings, []);
    assert.deepEqual(
      toolLog(dir).map(({ tool }) => tool),
      kind === 'missing' || kind === 'unstartable' ? ['npm'] : ['osv-scanner', 'npm'],
    );
  }));
}

const osvBody = (pkg) => ({
  results: [{ source: { path: '/fixture/package-lock.json', type: 'lockfile' }, packages: [pkg] }],
});

test('an osv max_severity below 0.1 falls back to the database severity', () => withSandbox(async (dir) => {
  const { root } = npmRepo(dir);
  const bin = makeBin(dir, ['osv-scanner']);
  const body = osvBody({
    package: { name: 'lodash', version: '4.17.20', ecosystem: 'npm' },
    vulnerabilities: [{ id: 'GHSA-35jh-r3h4-6jhm', affected: [], database_specific: { severity: 'CRITICAL' } }],
    groups: [{ ids: ['GHSA-35jh-r3h4-6jhm'], aliases: ['CVE-2021-23337'], max_severity: '0.0' }],
  });
  const env = withBody(toolEnv(dir, bin), 'osv-scanner', body, 1);
  const report = await scanDependencies({ repoRoot: root, base: 'HEAD', env });
  assert.deepEqual(report.findings, [npmFinding({
    tool: 'osv-scanner', package: 'lodash', version: '4.17.20', change: 'added', advisory: 'GHSA-35jh-r3h4-6jhm',
    aliases: ['CVE-2021-23337'], severity: 'critical', reportedSeverity: 'CRITICAL', fixed: 'none', category: 'human-decision',
  })]);
}));

test('an osv fixed version comes only from the scanned package and must be the only candidate', () => withSandbox(async (dir) => {
  const { root } = npmRepo(dir);
  const bin = makeBin(dir, ['osv-scanner']);
  const range = (fixed, introduced = '0') => [{ type: 'SEMVER', events: [{ introduced }, { fixed }] }];
  const body = osvBody({
    package: { name: 'pkg-a', version: '1.5.0', ecosystem: 'npm' },
    vulnerabilities: [
      {
        // Two ranges of pkg-a contain 1.5.0 and fix it in different versions.
        id: 'GHSA-aaaa-aaaa-aaaa',
        affected: [
          { package: { ecosystem: 'npm', name: 'pkg-a' }, ranges: range('1.6.0', '1.0.0') },
          { package: { ecosystem: 'npm', name: 'pkg-a' }, ranges: range('2.0.0') },
        ],
      },
      {
        // Only the first entry is the scanned package; the others differ by name or ecosystem.
        id: 'GHSA-bbbb-bbbb-bbbb',
        affected: [
          { package: { ecosystem: 'npm', name: 'pkg-a' }, ranges: range('1.5.1') },
          { package: { ecosystem: 'npm', name: 'pkg-a-plugin' }, ranges: range('9.0.0') },
          { package: { ecosystem: 'PyPI', name: 'pkg-a' }, ranges: range('8.0.0') },
        ],
      },
    ],
    groups: [
      { ids: ['GHSA-aaaa-aaaa-aaaa'], aliases: [], max_severity: '7.5' },
      { ids: ['GHSA-bbbb-bbbb-bbbb'], aliases: [], max_severity: '7.5' },
    ],
  });
  const env = withBody(toolEnv(dir, bin), 'osv-scanner', body, 1);
  const report = await scanDependencies({ repoRoot: root, base: 'HEAD', env });
  assert.deepEqual(report.findings.map(({ advisory, fixed, category }) => [advisory, fixed, category]), [
    ['GHSA-aaaa-aaaa-aaaa', 'none', 'human-decision'],
    ['GHSA-bbbb-bbbb-bbbb', '1.5.1', 'blocking'],
  ]);
}));

test('osv exit 1 with output that is not JSON is unparsable output, not a failed exit', () => withSandbox(async (dir) => {
  const { root } = npmRepo(dir);
  const bin = makeBin(dir, ['osv-scanner']);
  const env = withBody(toolEnv(dir, bin), 'osv-scanner', 'this is not JSON\n', 1);
  const report = await scanDependencies({ repoRoot: root, base: 'HEAD', env });
  assert.deepEqual(report.units, [notVerified('npm', 'package-lock.json', 'osv-scanner output unparsable; npm missing')]);
  assert.deepEqual(report.findings, []);
}));

test('npm output whose advisory has neither a GHSA id nor a source is rejected', () => withSandbox(async (dir) => {
  const { root } = npmRepo(dir);
  const bin = makeBin(dir, ['npm']);
  for (const source of [{}, { source: null }]) {
    const body = {
      auditReportVersion: 2,
      vulnerabilities: {
        lodash: {
          name: 'lodash',
          severity: 'high',
          isDirect: true,
          via: [{
            ...source,
            name: 'lodash',
            title: 'Command Injection in lodash',
            url: 'https://example.test/advisories/lodash',
            severity: 'high',
            range: '<4.17.21',
          }],
          effects: [],
          range: '<=4.17.20',
          nodes: ['node_modules/lodash'],
          fixAvailable: true,
        },
      },
    };
    const report = await scanDependencies({ repoRoot: root, base: 'HEAD', env: withBody(toolEnv(dir, bin), 'npm', body, 1) });
    assert.deepEqual(report.units, [notVerified('npm', 'package-lock.json', 'osv-scanner missing; npm exited 1')], JSON.stringify(source));
    assert.deepEqual(report.findings, []);
  }
}));

test('npm failures are reasons, never findings', () => withSandbox(async (dir) => {
  const { root } = npmRepo(dir);
  for (const [mode, reason] of [
    ['network', 'npm exited 1: npm error audit endpoint returned an error'],
    ['mixed', 'npm exited 1: npm error audit endpoint returned an error'],
    ['unparsable', 'npm output unparsable'],
  ]) {
    const bin = join(dir, `bin-${mode}`);
    mkdirSync(bin);
    writeFileSync(join(bin, 'npm'), `#!/bin/sh\nexec "${process.execPath}" "${FAKE_TOOL}" npm "$@"\n`, { mode: 0o755 });
    const report = await scanDependencies({ repoRoot: root, base: 'HEAD', env: toolEnv(dir, bin, { npm: mode }) });
    assert.deepEqual(report.units, [notVerified('npm', 'package-lock.json', `osv-scanner missing; ${reason}`)]);
    assert.deepEqual(report.findings, []);
  }
}));

const PNPM_V9_HEAD = `lockfileVersion: '9.0'

settings:
  autoInstallPeers: true
  excludeLinksFromLockfile: false

importers:

  .:
    dependencies:
      '@babel/traverse':
        specifier: 7.22.5
        version: 7.22.5(supports-color@5.5.0)
      evil-pkg:
        specifier: 1.0.0
        version: 1.0.0
      lodash:
        specifier: 4.17.20
        version: 4.17.20

packages:

  '@babel/traverse@7.22.5':
    resolution: {integrity: sha512-aaaa}

  evil-pkg@1.0.0:
    resolution: {integrity: sha512-bbbb}

  lodash@4.17.20:
    resolution: {integrity: sha512-cccc}

snapshots:

  '@babel/traverse@7.22.5(supports-color@5.5.0)': {}

  evil-pkg@1.0.0: {}

  lodash@4.17.20: {}
`;

const PNPM_BASES = {
  v9: {
    text: `lockfileVersion: '9.0'

importers:

  .:
    dependencies:
      lodash:
        specifier: 4.17.15
        version: 4.17.15

packages:

  '@babel/traverse@7.22.5':
    resolution: {integrity: sha512-aaaa}

  lodash@4.17.15:
    resolution: {integrity: sha512-dddd}

snapshots:

  evil-pkg@1.0.0: {}
`,
    changes: [['@babel/traverse', 'pre-existing', 'report'], ['evil-pkg', 'added', 'human-decision'], ['lodash', 'updated', 'blocking']],
  },
  v6: {
    text: `lockfileVersion: '6.0'

dependencies:
  '@babel/traverse':
    specifier: 7.22.5
    version: 7.22.5(supports-color@5.5.0)
  lodash:
    specifier: 4.17.20
    version: 4.17.20

packages:

  /@babel/traverse@7.22.5(supports-color@5.5.0):
    resolution: {integrity: sha512-aaaa}
    dev: false

  /lodash@4.17.20:
    resolution: {integrity: sha512-cccc}
    dev: false
`,
    changes: [['@babel/traverse', 'pre-existing', 'report'], ['evil-pkg', 'added', 'human-decision'], ['lodash', 'pre-existing', 'report']],
  },
  v5: {
    text: `lockfileVersion: 5.4

packages:

  /lodash/4.17.20:
    resolution: {integrity: sha512-cccc}
`,
    changes: [['@babel/traverse', 'unknown', 'human-decision'], ['evil-pkg', 'unknown', 'human-decision'], ['lodash', 'unknown', 'human-decision']],
  },
};

for (const [label, { text, changes }] of Object.entries(PNPM_BASES)) {
  test(`pnpm audit runs with --ignore-pnpmfile and classifies against a ${label} base lockfile`, () => withSandbox(async (dir) => {
    const root = makeRepo(dir);
    put(root, 'package.json', '{"name":"fixture-app"}\n');
    put(root, 'pnpm-lock.yaml', text);
    commitAll(root, 'baseline');
    put(root, 'pnpm-lock.yaml', PNPM_V9_HEAD);
    const bin = makeBin(dir, ['osv-scanner', 'pnpm']);
    const report = await scanDependencies({
      repoRoot: root, base: 'HEAD', env: toolEnv(dir, bin, { 'osv-scanner': 'error', pnpm: 'vuln' }),
    });
    assert.deepEqual(report.units, [verified('pnpm', 'pnpm-lock.yaml', 'pnpm')]);
    assert.deepEqual(toolLog(dir).map(({ tool, args, cwd }) => [tool, args, cwd]), [
      ['osv-scanner', [...OSV_ARGS, 'pnpm-lock.yaml'], realpathSync(root)],
      ['pnpm', ['audit', '--json', '--ignore-pnpmfile', '--pm-on-fail=ignore'], realpathSync(root)],
    ]);
    assert.deepEqual(
      report.findings.map(({ package: name, change, category }) => [name, change, category]),
      changes,
    );
    if (label === 'v9') {
      assert.deepEqual(report.findings, [
        {
          file: 'pnpm-lock.yaml', tool: 'pnpm', package: '@babel/traverse', version: '7.22.5', change: 'pre-existing',
          advisory: 'GHSA-67hx-6x53-jw92', aliases: [], severity: 'critical', reportedSeverity: 'critical',
          fixed: '7.23.2', category: 'report',
        },
        {
          file: 'pnpm-lock.yaml', tool: 'pnpm', package: 'evil-pkg', version: '1.0.0', change: 'added',
          advisory: 'npm-1099999', aliases: [], severity: 'critical', reportedSeverity: 'critical',
          fixed: 'none', category: 'human-decision',
        },
        {
          file: 'pnpm-lock.yaml', tool: 'pnpm', package: 'lodash', version: '4.17.20', change: 'updated',
          advisory: 'GHSA-35jh-r3h4-6jhm', aliases: [], severity: 'high', reportedSeverity: 'high',
          fixed: '4.17.21', category: 'blocking',
        },
      ]);
    }
  }));
}

test('pnpm clean output verifies the unit and pnpm errors are reasons', () => withSandbox(async (dir) => {
  const root = makeRepo(dir);
  put(root, 'package.json', '{"name":"fixture-app"}\n');
  commitAll(root, 'baseline');
  put(root, 'pnpm-lock.yaml', PNPM_V9_HEAD);
  const bin = makeBin(dir, ['pnpm']);
  const clean = await scanDependencies({ repoRoot: root, base: 'HEAD', env: toolEnv(dir, bin, { pnpm: 'clean' }) });
  assert.deepEqual(clean.units, [verified('pnpm', 'pnpm-lock.yaml', 'pnpm')]);
  assert.deepEqual(clean.findings, []);
  const failed = await scanDependencies({ repoRoot: root, base: 'HEAD', env: toolEnv(dir, bin, { pnpm: 'error' }) });
  assert.deepEqual(failed.units, [notVerified(
    'pnpm',
    'pnpm-lock.yaml',
    'osv-scanner missing; pnpm exited 1: ERR_PNPM_AUDIT_NO_LOCKFILE  No pnpm-lock.yaml found: Cannot audit a project without a lockfile',
  )]);
}));

// A pnpm repository whose working tree adds pnpm-lock.yaml with lodash 4.17.20.
function pnpmRepo(dir) {
  const root = makeRepo(dir);
  put(root, 'package.json', '{"name":"fixture-app"}\n');
  commitAll(root, 'baseline');
  put(root, 'pnpm-lock.yaml', PNPM_V9_HEAD);
  return root;
}

const pnpmAdvisory = (fields) => ({
  advisories: {
    1106913: {
      findings: [{ version: '4.17.20', paths: ['.>lodash'] }],
      module_name: 'lodash',
      github_advisory_id: 'GHSA-35jh-r3h4-6jhm',
      severity: 'high',
      patched_versions: '>=4.17.21',
      vulnerable_versions: '<4.17.21',
      ...fields,
    },
  },
});

// The lookup lowercases the word, so only all-lowercase prototype keys reach it.
for (const word of ['constructor', '__proto__']) {
  test(`a severity of '${word}' is not a known word, so it counts as high`, () => withSandbox(async (dir) => {
    const root = pnpmRepo(dir);
    const bin = makeBin(dir, ['pnpm']);
    const env = withBody(toolEnv(dir, bin), 'pnpm', pnpmAdvisory({ severity: word }), 1);
    const report = await scanDependencies({ repoRoot: root, base: 'HEAD', env });
    assert.deepEqual(report.units, [verified('pnpm', 'pnpm-lock.yaml', 'pnpm')]);
    assert.deepEqual(report.findings, [{
      file: 'pnpm-lock.yaml', tool: 'pnpm', package: 'lodash', version: '4.17.20', change: 'added',
      advisory: 'GHSA-35jh-r3h4-6jhm', aliases: [], severity: 'high', reportedSeverity: word,
      fixed: '4.17.21', category: 'blocking',
    }]);
  }));
}

test('a pnpm advisory with no finding is rejected, never a verified clean unit', () => withSandbox(async (dir) => {
  const root = pnpmRepo(dir);
  const bin = makeBin(dir, ['pnpm']);
  const env = withBody(toolEnv(dir, bin), 'pnpm', pnpmAdvisory({ findings: [] }), 1);
  const report = await scanDependencies({ repoRoot: root, base: 'HEAD', env });
  assert.deepEqual(report.units, [notVerified('pnpm', 'pnpm-lock.yaml', 'osv-scanner missing; pnpm exited 1')]);
  assert.deepEqual(report.findings, []);
}));

function composerLock(packages, devPackages = {}) {
  const list = (entries) => Object.entries(entries).map(([name, version]) => ({ name, version, type: 'library' }));
  return `${JSON.stringify({
    _readme: ['This file locks the dependencies of your project to a known state'],
    'content-hash': '0123456789abcdef0123456789abcdef',
    packages: list(packages),
    'packages-dev': list(devPackages),
  }, null, 4)}\n`;
}

// Base: guzzle 7.4.4 and http-foundation v5.3.0. Working tree: http-foundation
// moves to v5.4.0 and the dev package acme/legacy 1.0.0 is added.
function composerRepo(dir) {
  const root = makeRepo(dir);
  put(root, 'php/composer.json', '{"name":"acme/app"}\n');
  put(root, 'php/composer.lock', composerLock({ 'guzzlehttp/guzzle': '7.4.4', 'symfony/http-foundation': 'v5.3.0' }));
  commitAll(root, 'baseline');
  put(root, 'php/composer.lock', composerLock(
    { 'guzzlehttp/guzzle': '7.4.4', 'symfony/http-foundation': 'v5.4.0' },
    { 'acme/legacy': '1.0.0' },
  ));
  return root;
}

const COMPOSER_ARGS = ['audit', '--format=json', '--locked', '--no-plugins', '--no-scripts', '--no-interaction'];
const composerFinding = (fields) => ({ file: 'php/composer.lock', tool: 'composer', ...fields });

test('composer audit runs after osv-scanner fails and reads installed versions from composer.lock', () => withSandbox(async (dir) => {
  const root = composerRepo(dir);
  const bin = makeBin(dir, ['osv-scanner', 'composer']);
  const report = await scanDependencies({
    repoRoot: root, base: 'HEAD', env: toolEnv(dir, bin, { 'osv-scanner': 'error', composer: 'vuln' }),
  });
  assert.deepEqual(report.units, [verified('composer', 'php/composer.lock', 'composer')]);
  const cwd = join(realpathSync(root), 'php');
  assert.deepEqual(toolLog(dir), [
    { tool: 'osv-scanner', args: [...OSV_ARGS, 'composer.lock'], cwd },
    { tool: 'composer', args: COMPOSER_ARGS, cwd },
  ]);
  assert.deepEqual(report.findings, [
    composerFinding({
      package: 'acme/legacy', version: '1.0.0', change: 'added', advisory: 'PKSA-aaaa-bbbb-cccc', aliases: [],
      severity: 'high', reportedSeverity: 'unknown', fixed: '1.0.1', category: 'blocking',
    }),
    composerFinding({
      package: 'guzzlehttp/guzzle', version: '7.4.4', change: 'pre-existing', advisory: 'GHSA-q559-8m2m-g699',
      aliases: ['CVE-2022-31091', 'PKSA-yfw5-9gnj-n2c7'], severity: 'high', reportedSeverity: 'high',
      fixed: '7.4.5', category: 'report',
    }),
    composerFinding({
      package: 'symfony/http-foundation', version: 'v5.4.0', change: 'updated', advisory: 'GHSA-mrqx-rp3w-jpjp',
      aliases: ['CVE-2024-50345', 'PKSA-b35n-565h-rs4q'], severity: 'medium', reportedSeverity: 'medium',
      fixed: '5.4.46', category: 'report',
    }),
  ]);
}));

test('composer clean output with an empty advisories array verifies the unit', () => withSandbox(async (dir) => {
  const root = composerRepo(dir);
  const bin = makeBin(dir, ['composer']);
  const report = await scanDependencies({ repoRoot: root, base: 'HEAD', env: toolEnv(dir, bin, { composer: 'clean' }) });
  assert.deepEqual(report.units, [verified('composer', 'php/composer.lock', 'composer')]);
  assert.deepEqual(report.findings, []);
}));

test('composer failures are reasons without its stderr notice, never findings', () => withSandbox(async (dir) => {
  const root = composerRepo(dir);
  const bin = makeBin(dir, ['composer']);
  const advisory = JSON.parse(readFileSync(new URL('./fixtures/dependency-scan/composer-audit-vuln.json', import.meta.url), 'utf8'))
    .advisories['acme/legacy'][0];
  const cases = [
    ['network', toolEnv(dir, bin, { composer: 'network' }), 'composer exited 100'],
    ['bad lockfile', toolEnv(dir, bin, { composer: 'error' }), 'composer exited 1'],
    ['no advisories key', withBody(toolEnv(dir, bin), 'composer', { abandoned: [] }, 0), 'composer output unparsable'],
    ['empty stdout at exit 0', withBody(toolEnv(dir, bin), 'composer', '', 0), 'composer output unparsable'],
    ['a non-empty advisories array', withBody(toolEnv(dir, bin), 'composer', { advisories: [advisory] }, 1), 'composer exited 1'],
    [
      'a package missing from composer.lock',
      withBody(toolEnv(dir, bin), 'composer', { advisories: { 'acme/ghost': [{ ...advisory, packageName: 'acme/ghost' }] } }, 1),
      'composer exited 1',
    ],
  ];
  for (const [label, env, reason] of cases) {
    const report = await scanDependencies({ repoRoot: root, base: 'HEAD', env });
    assert.deepEqual(report.units, [notVerified('composer', 'php/composer.lock', `osv-scanner missing; ${reason}`)], label);
    assert.deepEqual(report.findings, [], label);
  }
}));

// A uv.lock as uv writes it: the project's own virtual package first, with an
// indented dependency list and a metadata table, then one block per package.
function uvLock(packages) {
  const blocks = Object.entries(packages).map(([name, version]) => [
    '[[package]]',
    `name = "${name}"`,
    `version = "${version}"`,
    'source = { registry = "https://pypi.org/simple" }',
    `sdist = { url = "https://files.example.test/${name}-${version}.tar.gz", hash = "sha256:00", size = 1 }`,
    'wheels = [',
    `    { url = "https://files.example.test/${name}-${version}-py3-none-any.whl", hash = "sha256:00", size = 1 },`,
    ']',
    '',
  ].join('\n'));
  return [
    'version = 1',
    'revision = 3',
    'requires-python = ">=3.12"',
    '',
    '[[package]]',
    'name = "app"',
    'version = "0.1.0"',
    'source = { virtual = "." }',
    'dependencies = [',
    '    { name = "requests" },',
    ']',
    '',
    '[package.metadata]',
    'requires-dist = [{ name = "requests", specifier = "==2.31.0" }]',
    '',
    ...blocks,
  ].join('\n');
}

// Base: requests 2.31.0 and urllib3 1.26.17. Working tree: urllib3 moves to
// 1.26.18; jinja2 3.1.4 and evil-py 0.1.0 are added.
function uvRepo(dir) {
  const root = makeRepo(dir);
  put(root, 'py/pyproject.toml', '[project]\nname = "app"\n');
  put(root, 'py/uv.lock', uvLock({ requests: '2.31.0', urllib3: '1.26.17' }));
  commitAll(root, 'baseline');
  put(root, 'py/uv.lock', uvLock({ 'evil-py': '0.1.0', jinja2: '3.1.4', requests: '2.31.0', urllib3: '1.26.18' }));
  return root;
}

const UV_ARGS = ['audit', '--output-format', 'json', '--frozen'];
const uvFinding = (fields) => ({
  file: 'py/uv.lock', tool: 'uv', severity: 'high', reportedSeverity: 'unknown', ...fields,
});

test('uv audit runs after osv-scanner fails, merges GHSA and PYSEC duplicates and classifies against uv.lock', () => withSandbox(async (dir) => {
  const root = uvRepo(dir);
  const bin = makeBin(dir, ['osv-scanner', 'uv']);
  const report = await scanDependencies({
    repoRoot: root, base: 'HEAD', env: toolEnv(dir, bin, { 'osv-scanner': 'error', uv: 'vuln' }),
  });
  assert.deepEqual(report.units, [verified('python', 'py/uv.lock', 'uv')]);
  const cwd = join(realpathSync(root), 'py');
  assert.deepEqual(toolLog(dir), [
    { tool: 'osv-scanner', args: [...OSV_ARGS, 'uv.lock'], cwd },
    { tool: 'uv', args: UV_ARGS, cwd },
  ]);
  assert.deepEqual(report.findings, [
    uvFinding({
      package: 'evil-py', version: '0.1.0', change: 'added', advisory: 'PYSEC-2025-42', aliases: [],
      fixed: 'none', category: 'human-decision',
    }),
    uvFinding({
      package: 'jinja2', version: '3.1.4', change: 'added', advisory: 'GHSA-q2x7-8rv6-6q7h', aliases: ['CVE-2024-56326'],
      fixed: '3.1.5', category: 'blocking',
    }),
    uvFinding({
      package: 'requests', version: '2.31.0', change: 'pre-existing', advisory: 'GHSA-9wx4-h78v-vm56',
      aliases: ['CVE-2024-35195', 'PYSEC-2024-60'], fixed: '2.32.0', category: 'report',
    }),
    uvFinding({
      package: 'urllib3', version: '1.26.18', change: 'updated', advisory: 'GHSA-34jh-p97f-mpxf',
      aliases: ['CVE-2024-37891'], fixed: '1.26.19', category: 'blocking',
    }),
  ]);
}));

test('uv entries merge transitively within one name@version, and fixed is the smallest comparable fix above it', () => withSandbox(async (dir) => {
  const root = uvRepo(dir);
  const bin = makeBin(dir, ['uv']);
  const entry = (name, version, id, aliases, fixes) => ({
    dependency: { name, version }, id, display_id: id, aliases, fix_versions: fixes,
  });
  const body = {
    schema: { version: 'preview' },
    vulnerabilities: [
      // PYSEC-2025-1 and GHSA-cccc share nothing until PYSEC-2025-2 links them.
      entry('pkg-a', '1.0.0', 'PYSEC-2025-1', ['CVE-2025-0001'], ['1.0.2']),
      entry('pkg-a', '1.0.0', 'GHSA-cccc-cccc-cccc', [], ['1.0.1']),
      entry('pkg-a', '1.0.0', 'PYSEC-2025-2', ['CVE-2025-0001', 'GHSA-cccc-cccc-cccc'], []),
      // The same alias on another version or another package is another finding.
      entry('pkg-a', '2.0.0', 'GHSA-eeee-eeee-eeee', ['CVE-2025-0001'], ['1.0.1', '2.0.1', '2.1.0']),
      entry('pkg-b', '1.0.0', 'GHSA-dddd-dddd-dddd', ['CVE-2025-0001'], ['1.0.1', '2.0.0rc1']),
      entry('pkg-c', '1.0.0', 'PYSEC-2025-3', [], ['0.9.0']),
    ],
  };
  const report = await scanDependencies({ repoRoot: root, base: 'HEAD', env: withBody(toolEnv(dir, bin), 'uv', body, 1) });
  assert.deepEqual(report.findings.map(({ package: name, version, advisory, aliases, fixed }) => [name, version, advisory, aliases, fixed]), [
    ['pkg-a', '1.0.0', 'GHSA-cccc-cccc-cccc', ['CVE-2025-0001', 'PYSEC-2025-1', 'PYSEC-2025-2'], '1.0.1'],
    ['pkg-a', '2.0.0', 'GHSA-eeee-eeee-eeee', ['CVE-2025-0001'], '2.0.1'],
    ['pkg-b', '1.0.0', 'GHSA-dddd-dddd-dddd', ['CVE-2025-0001'], 'none'],
    ['pkg-c', '1.0.0', 'PYSEC-2025-3', [], 'none'],
  ]);
}));

test('uv clean output verifies the unit and uv failures are reasons without its stderr warnings', () => withSandbox(async (dir) => {
  const root = uvRepo(dir);
  const bin = makeBin(dir, ['uv']);
  const clean = await scanDependencies({ repoRoot: root, base: 'HEAD', env: toolEnv(dir, bin, { uv: 'clean' }) });
  assert.deepEqual(clean.units, [verified('python', 'py/uv.lock', 'uv')]);
  assert.deepEqual(clean.findings, []);
  const cases = [
    ['bad lockfile', toolEnv(dir, bin, { uv: 'error' }), 'uv exited 2'],
    ['network', toolEnv(dir, bin, { uv: 'network' }), 'uv exited 2'],
    ['no lockfile', toolEnv(dir, bin, { uv: 'nolock' }), 'uv exited 1'],
    ['no vulnerabilities array', withBody(toolEnv(dir, bin), 'uv', { schema: { version: 'preview' } }, 0), 'uv output unparsable'],
    [
      'an entry without a dependency version',
      withBody(toolEnv(dir, bin), 'uv', { vulnerabilities: [{ dependency: { name: 'requests' }, id: 'GHSA-9wx4-h78v-vm56' }] }, 1),
      'uv exited 1',
    ],
  ];
  for (const [label, env, reason] of cases) {
    const report = await scanDependencies({ repoRoot: root, base: 'HEAD', env });
    assert.deepEqual(report.units, [notVerified('python', 'py/uv.lock', `osv-scanner missing; ${reason}`)], label);
    assert.deepEqual(report.findings, [], label);
  }
}));

test('a base uv.lock without a top-level version line is unreadable, so every change is unknown', () => withSandbox(async (dir) => {
  const bases = [
    ['garbage', 'not a lockfile\n'],
    // Package blocks alone do not make a uv.lock; uv writes `version = 1` first.
    ['no version line', '[[package]]\nname = "requests"\nversion = "2.31.0"\n'],
  ];
  for (const [label, base] of bases) {
    const caseDir = join(dir, label.replaceAll(' ', '-'));
    mkdirSync(caseDir);
    const root = makeRepo(caseDir);
    put(root, 'py/pyproject.toml', '[project]\nname = "app"\n');
    put(root, 'py/uv.lock', base);
    commitAll(root, 'baseline');
    put(root, 'py/uv.lock', uvLock({ 'evil-py': '0.1.0', jinja2: '3.1.4', requests: '2.31.0', urllib3: '1.26.18' }));
    const bin = makeBin(caseDir, ['uv']);
    const report = await scanDependencies({ repoRoot: root, base: 'HEAD', env: toolEnv(caseDir, bin, { uv: 'vuln' }) });
    assert.deepEqual(report.units, [verified('python', 'py/uv.lock', 'uv')], label);
    assert.deepEqual(report.findings.map(({ package: name, change, category }) => [name, change, category]), [
      ['evil-py', 'unknown', 'human-decision'],
      ['jinja2', 'unknown', 'human-decision'],
      ['requests', 'unknown', 'human-decision'],
      ['urllib3', 'unknown', 'human-decision'],
    ], label);
  }
}));

// pip-compile output: hash continuations, `# via` comments, options, an
// environment marker, an extra, and lines that pin nothing.
const REQUIREMENTS_HEAD = `# This file is autogenerated by pip-compile with Python 3.12
#    pip-compile --generate-hashes requirements.in
#
--index-url https://pypi.org/simple

click==8.1.7 \\
    --hash=sha256:aaaa \\
    --hash=sha256:bbbb
    # via flask
Flask_Cors==4.0.0 ; python_version >= "3.8" \\
    --hash=sha256:cccc
jinja2[i18n]==3.1.4  # via flask
requests==2.31.0
-r requirements-base.txt
-e ./local-lib
unpinned-lib>=1.0
`;

// Base: the same packages under other spellings, with jinja2 3.1.3 and
// requests 2.30.0.
function requirementsRepo(dir) {
  const root = makeRepo(dir);
  put(root, 'py/requirements.txt', 'click==8.1.7\nFLASK.CORS==4.0.0\nJinja2[i18n]==3.1.3\nrequests==2.30.0\n');
  commitAll(root, 'baseline');
  put(root, 'py/requirements.txt', REQUIREMENTS_HEAD);
  return root;
}

const pipAuditArgs = (cacheDir) => [
  '-r', 'requirements.txt', '--format', 'json', '--no-deps', '--disable-pip', '--cache-dir', cacheDir,
];
const pipFinding = (fields) => ({
  file: 'py/requirements.txt', tool: 'pip-audit', severity: 'high', reportedSeverity: 'unknown', ...fields,
});

// Every pip-audit run got a fresh, empty, absolute cache dir that is gone now.
function assertFreshCacheDirs(dir) {
  const runs = toolLog(dir).filter(({ tool }) => tool === 'pip-audit');
  assert.ok(runs.length > 0);
  for (const run of runs) {
    const cacheDir = run.args.at(-1);
    assert.ok(isAbsolute(cacheDir), cacheDir);
    assert.match(basename(cacheDir), /^steepy-pip-audit-cache-/);
    assert.deepEqual(run.cacheDirEntries, [], 'the cache dir existed and was empty while pip-audit ran');
    assert.equal(existsSync(cacheDir), false, 'the cache dir is removed afterwards');
  }
}

test('pip-audit runs with --no-deps --disable-pip and a fresh cache dir, dedupes ids and classifies against the requirements file', () => withSandbox(async (dir) => {
  const root = requirementsRepo(dir);
  const bin = makeBin(dir, ['osv-scanner', 'pip-audit']);
  const report = await scanDependencies({
    repoRoot: root, base: 'HEAD', env: toolEnv(dir, bin, { 'osv-scanner': 'error', 'pip-audit': 'vuln' }),
  });
  assert.deepEqual(report.units, [verified('python', 'py/requirements.txt', 'pip-audit')]);
  const cwd = join(realpathSync(root), 'py');
  const log = toolLog(dir);
  assert.deepEqual(log, [
    { tool: 'osv-scanner', args: [...OSV_ARGS, 'requirements.txt'], cwd },
    { tool: 'pip-audit', args: pipAuditArgs(log[1].args.at(-1)), cwd, cacheDirEntries: [] },
  ]);
  assertFreshCacheDirs(dir);
  assert.deepEqual(report.findings, [
    pipFinding({
      package: 'flask-cors', version: '4.0.0', change: 'pre-existing', advisory: 'GHSA-84pr-m4jr-85g5',
      aliases: ['CVE-2024-1681'], fixed: '4.0.1', category: 'report',
    }),
    pipFinding({
      package: 'jinja2', version: '3.1.4', change: 'updated', advisory: 'GHSA-q2x7-8rv6-6q7h',
      aliases: ['CVE-2024-56326'], fixed: '3.1.5', category: 'blocking',
    }),
    pipFinding({
      package: 'requests', version: '2.31.0', change: 'updated', advisory: 'PYSEC-2024-60',
      aliases: ['CVE-2024-35195', 'GHSA-9wx4-h78v-vm56'], fixed: '2.32.0', category: 'blocking',
    }),
  ]);

  // The reported spelling is kept; only the comparison normalizes it.
  const body = {
    dependencies: [{ name: 'Flask_Cors', version: '4.0.0', vulns: [{ id: 'GHSA-84pr-m4jr-85g5', fix_versions: [], aliases: [] }] }],
    fixes: [],
  };
  const spelled = await scanDependencies({ repoRoot: root, base: 'HEAD', env: withBody(toolEnv(dir, bin), 'pip-audit', body, 1) });
  assert.deepEqual(spelled.findings.map(({ package: name, change }) => [name, change]), [['Flask_Cors', 'pre-existing']]);
}));

test('osv-scanner findings on a requirements file classify by the normalized Python name', () => withSandbox(async (dir) => {
  const root = requirementsRepo(dir);
  const bin = makeBin(dir, ['osv-scanner', 'pip-audit']);
  const pypi = (name, version, id) => ({
    package: { name, version, ecosystem: 'PyPI' },
    vulnerabilities: [{ id, affected: [] }],
    groups: [{ ids: [id], aliases: [], max_severity: '7.5' }],
  });
  // The base pins FLASK.CORS==4.0.0 and Jinja2[i18n]==3.1.3.
  const body = {
    results: [{
      source: { path: '/fixture/py/requirements.txt', type: 'lockfile' },
      packages: [pypi('flask_cors', '4.0.0', 'GHSA-aaaa-aaaa-aaaa'), pypi('jinja2', '3.1.4', 'GHSA-bbbb-bbbb-bbbb')],
    }],
  };
  const report = await scanDependencies({ repoRoot: root, base: 'HEAD', env: withBody(toolEnv(dir, bin), 'osv-scanner', body, 1) });
  assert.deepEqual(report.units, [verified('python', 'py/requirements.txt', 'osv-scanner')]);
  assert.deepEqual(toolLog(dir).map(({ tool }) => tool), ['osv-scanner']);
  assert.deepEqual(report.findings.map(({ package: name, version, change }) => [name, version, change]), [
    ['flask_cors', '4.0.0', 'pre-existing'],
    ['jinja2', '3.1.4', 'updated'],
  ]);
}));

test('a pip-audit skip_reason makes the unit not verified whatever the exit code', () => withSandbox(async (dir) => {
  const root = requirementsRepo(dir);
  const bin = makeBin(dir, ['pip-audit']);
  const reason = 'osv-scanner missing; pip-audit skipped internal-lib: '
    + 'Dependency not found on PyPI and could not be audited: internal-lib (1.0.0)';
  const skipped = await scanDependencies({ repoRoot: root, base: 'HEAD', env: toolEnv(dir, bin, { 'pip-audit': 'skip' }) });
  assert.deepEqual(skipped.units, [notVerified('python', 'py/requirements.txt', reason)]);
  assert.deepEqual(skipped.findings, []);

  const vulnerable = JSON.parse(readFileSync(new URL('./fixtures/dependency-scan/pip-audit-vuln.json', import.meta.url), 'utf8'));
  const skip = JSON.parse(readFileSync(new URL('./fixtures/dependency-scan/pip-audit-skip.json', import.meta.url), 'utf8'))
    .dependencies[1];
  const body = { ...vulnerable, dependencies: [...vulnerable.dependencies, skip] };
  const mixed = await scanDependencies({ repoRoot: root, base: 'HEAD', env: withBody(toolEnv(dir, bin), 'pip-audit', body, 1) });
  assert.deepEqual(mixed.units, [notVerified('python', 'py/requirements.txt', reason)]);
  assert.deepEqual(mixed.findings, []);
  assertFreshCacheDirs(dir);
}));

test('pip-audit failures are reasons, never findings, and still remove the cache dir', { timeout: 30_000 }, () => withSandbox(async (dir) => {
  const root = requirementsRepo(dir);
  const bin = makeBin(dir, ['pip-audit']);
  const cases = [
    [
      toolEnv(dir, bin, { 'pip-audit': 'error' }),
      'pip-audit exited 1: ERROR:pip_audit._cli:requirements.txt: invalid requirement on line 3: not a requirement',
    ],
    [
      toolEnv(dir, bin, { 'pip-audit': 'network' }),
      "pip-audit exited 1: requests.exceptions.ConnectionError: HTTPSConnectionPool(host='pypi.org', port=443): Max retries exceeded",
    ],
    [withBody(toolEnv(dir, bin), 'pip-audit', { fixes: [] }, 0), 'pip-audit output unparsable'],
    [withBody(toolEnv(dir, bin), 'pip-audit', '', 1), 'pip-audit exited 1'],
    [toolEnv(dir, bin, { 'pip-audit': 'timeout' }), `pip-audit timed out after ${HANG_MS}ms`, HANG_MS],
  ];
  for (const [env, reason, timeoutMs = FINISH_MS] of cases) {
    const report = await scanDependencies({ repoRoot: root, base: 'HEAD', env, timeoutMs });
    assert.deepEqual(report.units, [notVerified('python', 'py/requirements.txt', `osv-scanner missing; ${reason}`)]);
    assert.deepEqual(report.findings, []);
  }
  assertFreshCacheDirs(dir);
}));

const yarnLock = (packages) => [
  '# THIS IS AN AUTOGENERATED FILE. DO NOT EDIT THIS FILE DIRECTLY.',
  '# yarn lockfile v1',
  '',
  '',
  ...Object.entries(packages).flatMap(([name, version]) => [
    `${name}@^${version}:`,
    `  version "${version}"`,
    `  resolved "https://registry.yarnpkg.com/${name}/-/${name}-${version}.tgz"`,
    '',
  ]),
].join('\n');

// The working tree's web/yarn.lock installs evil-pkg 1.0.0, lodash 4.17.20 and
// minimist 1.2.5; osv-scanner reports one advisory for each.
function yarnRepo(dir, baseLock) {
  const root = makeRepo(dir);
  put(root, 'web/package.json', '{"name":"web"}\n');
  if (baseLock !== null) put(root, 'web/yarn.lock', baseLock);
  commitAll(root, 'baseline');
  put(root, 'web/yarn.lock', yarnLock({ 'evil-pkg': '1.0.0', lodash: '4.17.20', minimist: '1.2.5' }));
  return root;
}

const YARN_BASES = [
  [
    // lodash 4.17.20 already had its advisory; minimist 1.2.0 had none.
    'a base copy with findings',
    yarnLock({ lodash: '4.17.20', minimist: '1.2.0' }),
    [['evil-pkg', 'updated', 'human-decision'], ['lodash', 'pre-existing', 'report'], ['minimist', 'updated', 'blocking']],
  ],
  [
    'no file at the base',
    null,
    [['evil-pkg', 'added', 'human-decision'], ['lodash', 'added', 'blocking'], ['minimist', 'added', 'blocking']],
  ],
  [
    'a base copy osv-scanner cannot read',
    'not a lockfile\n',
    [['evil-pkg', 'unknown', 'human-decision'], ['lodash', 'unknown', 'human-decision'], ['minimist', 'unknown', 'human-decision']],
  ],
];

for (const [label, baseLock, changes] of YARN_BASES) {
  test(`an osv-only yarn.lock is classified by scanning ${label}`, () => withSandbox(async (dir) => {
    const root = yarnRepo(dir, baseLock);
    const bin = makeBin(dir, ['osv-scanner']);
    const report = await scanDependencies({ repoRoot: root, base: 'HEAD', env: toolEnv(dir, bin, { 'osv-scanner': 'yarn' }) });
    assert.deepEqual(report.units, [verified('yarn', 'web/yarn.lock', 'osv-scanner')]);
    assert.deepEqual(report.findings.map(({ package: name, change, category }) => [name, change, category]), changes);
    if (label === 'a base copy with findings') {
      assert.deepEqual(report.findings.map(({ file, tool, version, advisory, aliases, severity, reportedSeverity, fixed }) => (
        [file, tool, version, advisory, aliases, severity, reportedSeverity, fixed]
      )), [
        ['web/yarn.lock', 'osv-scanner', '1.0.0', 'MAL-2025-1234', [], 'high', 'unknown', 'none'],
        ['web/yarn.lock', 'osv-scanner', '4.17.20', 'GHSA-35jh-r3h4-6jhm', ['CVE-2021-23337'], 'high', '7.2', '4.17.21'],
        ['web/yarn.lock', 'osv-scanner', '1.2.5', 'GHSA-xvch-5gv4-984h', ['CVE-2021-44906'], 'critical', '9.8', '1.2.6'],
      ]);
    }
    const log = toolLog(dir);
    const headRun = { tool: 'osv-scanner', args: [...OSV_ARGS, 'yarn.lock'], cwd: join(realpathSync(root), 'web') };
    if (baseLock === null) {
      assert.deepEqual(log, [headRun], 'no base run when the file is absent at the base');
      return;
    }
    assert.equal(log.length, 2);
    assert.deepEqual(log[0], headRun);
    const baseDir = log[1].cwd;
    assert.deepEqual(log[1], { tool: 'osv-scanner', args: [...OSV_ARGS, 'yarn.lock'], cwd: baseDir });
    assert.match(basename(baseDir), /^steepy-dependency-base-/);
    assert.ok(!baseDir.startsWith(realpathSync(root)), 'the base copy lives outside the repository');
    assert.equal(existsSync(baseDir), false, 'the base copy is removed afterwards');
  }));
}

test('scan units follow the changed directories and the lockfiles present in them', () => withSandbox(async (dir) => {
  const root = makeRepo(dir);
  put(root, 'api/package.json', '{"name":"api"}\n');
  put(root, 'api/package-lock.json', packageLock({}));
  put(root, 'web/package.json', '{"name":"web"}\n');
  put(root, 'web/package-lock.json', packageLock({}));
  put(root, 'web/pnpm-lock.yaml', "lockfileVersion: '9.0'\n");
  put(root, 'docs/package.json', '{"name":"docs"}\n');
  put(root, 'gone/package.json', '{"name":"gone"}\n');
  put(root, 'vendor/node_modules/left/package.json', '{"name":"left"}\n');
  commitAll(root, 'baseline');
  put(root, 'web/package.json', '{"name":"web","version":"2.0.0"}\n');
  put(root, 'docs/package.json', '{"name":"docs","version":"2.0.0"}\n');
  rmSync(join(root, 'gone/package.json'));
  put(root, 'vendor/node_modules/left/package.json', '{"name":"left","version":"2.0.0"}\n');
  put(root, 'tools/package.json', '{"name":"tools"}\n');
  put(root, 'tools/package-lock.json', packageLock({}));
  put(root, 'ignored/package-lock.json', packageLock({}));
  const bin = makeBin(dir, ['osv-scanner']);
  const report = await scanDependencies({ repoRoot: root, base: 'HEAD', env: toolEnv(dir, bin, { 'osv-scanner': 'clean' }) });
  assert.equal(report.dependencyChanged, true);
  assert.deepEqual(report.units, [
    notVerified('npm', 'docs/package.json', 'no lockfile to audit'),
    // A deleted manifest is a changed manifest too.
    notVerified('npm', 'gone/package.json', 'no lockfile to audit'),
    verified('npm', 'tools/package-lock.json', 'osv-scanner'),
    verified('npm', 'web/package-lock.json', 'osv-scanner'),
    verified('pnpm', 'web/pnpm-lock.yaml', 'osv-scanner'),
  ]);
  assert.deepEqual(report.findings, []);
  const real = realpathSync(root);
  assert.deepEqual(toolLog(dir).map(({ args, cwd }) => [args.at(-1), cwd]), [
    ['package-lock.json', join(real, 'tools')],
    ['package-lock.json', join(real, 'web')],
    ['pnpm-lock.yaml', join(real, 'web')],
  ]);
}));

test('a lockfile deleted with its manifest leaves a not verified unit for each', () => withSandbox(async (dir) => {
  const root = makeRepo(dir);
  put(root, 'gone/package.json', '{"name":"gone"}\n');
  put(root, 'gone/pnpm-lock.yaml', PNPM_V9_HEAD);
  commitAll(root, 'baseline');
  rmSync(join(root, 'gone'), { recursive: true });
  const bin = makeBin(dir, ['osv-scanner', 'pnpm']);
  const report = await scanDependencies({
    repoRoot: root, base: 'HEAD', env: toolEnv(dir, bin, { 'osv-scanner': 'vuln', pnpm: 'vuln' }),
  });
  assert.equal(report.dependencyChanged, true);
  assert.deepEqual(report.units, [
    notVerified('npm', 'gone/package.json', 'no lockfile to audit'),
    notVerified('pnpm', 'gone/pnpm-lock.yaml', LOCKFILE_GONE),
  ]);
  assert.deepEqual(report.findings, []);
  assert.deepEqual(toolLog(dir), []);
}));

test('no changed dependency file means no units and no tool run', () => withSandbox(async (dir) => {
  const root = makeRepo(dir);
  put(root, 'package.json', '{"name":"fixture-app"}\n');
  put(root, 'package-lock.json', packageLock({ lodash: '4.17.20' }));
  commitAll(root, 'baseline');
  put(root, 'src/index.js', 'export {};\n');
  const bin = makeBin(dir, ['osv-scanner', 'npm']);
  const report = await scanDependencies({ repoRoot: root, base: 'HEAD', env: toolEnv(dir, bin, { 'osv-scanner': 'vuln' }) });
  assert.equal(report.dependencyChanged, false);
  assert.deepEqual(report.units, []);
  assert.deepEqual(report.findings, []);
  assert.deepEqual(toolLog(dir), []);
}));

test('an unsupported platform runs nothing and leaves every unit not verified', () => withSandbox(async (dir) => {
  const { root } = npmRepo(dir);
  put(root, 'docs/package.json', '{"name":"docs"}\n');
  // An untracked symlink named like a lockfile is a lockfile unit that cannot run.
  mkdirSync(join(root, 'web'));
  symlinkSync('../package-lock.json', join(root, 'web/package-lock.json'));
  const bin = makeBin(dir, ['osv-scanner', 'npm']);
  const report = await scanDependencies({
    repoRoot: root, base: 'HEAD', platform: 'win32', env: toolEnv(dir, bin, { 'osv-scanner': 'vuln', npm: 'vuln' }),
  });
  const unsupported = 'bounded tool runs are supported only on linux and darwin';
  assert.deepEqual(report.units, [
    notVerified('npm', 'docs/package.json', unsupported),
    notVerified('npm', 'package-lock.json', unsupported),
    notVerified('npm', 'web/package-lock.json', unsupported),
  ]);
  assert.deepEqual(report.findings, []);
  assert.deepEqual(toolLog(dir), []);
}));

test('a detached HEAD records the source snapshot as unavailable', () => withSandbox(async (dir) => {
  const { root } = npmRepo(dir);
  git(root, 'checkout', '-q', '--detach');
  const bin = makeBin(dir, ['osv-scanner']);
  const report = await scanDependencies({ repoRoot: root, base: 'HEAD', env: toolEnv(dir, bin, { 'osv-scanner': 'clean' }) });
  assert.match(report.sourceSnapshot, /^unavailable \([^\n]+\)$/);
}));

test('scan refuses a bad base or timing before running any tool', () => withSandbox(async (dir) => {
  const { root } = npmRepo(dir);
  const bin = makeBin(dir, ['osv-scanner']);
  const env = toolEnv(dir, bin, { 'osv-scanner': 'vuln' });
  await assert.rejects(scanDependencies({ repoRoot: root, base: 'no-such-ref', env }), /base/);
  await assert.rejects(scanDependencies({ repoRoot: root, base: '--output=x', env }), /base/);
  await assert.rejects(scanDependencies({ repoRoot: root, base: 'HEAD', timeoutMs: -1, env }), /timeoutMs/);
  await assert.rejects(scanDependencies({ repoRoot: root, base: 'HEAD', timeoutMs: Number.NaN, env }), /timeoutMs/);
  assert.deepEqual(toolLog(dir), []);
}));

const ARTIFACT = '.apex/work/tasks/2026-12-01-demo/dependency-scan.md';

test('the no-change artifact is canonical and parses back', () => withSandbox(async (dir) => {
  const root = makeRepo(dir);
  put(root, 'package-lock.json', packageLock({ lodash: '4.17.20' }));
  const base = commitAll(root, 'baseline');
  const bin = makeBin(dir, ['osv-scanner']);
  const report = await scanDependencies({ repoRoot: root, base: 'HEAD', env: toolEnv(dir, bin) });
  const written = writeDependencyScanArtifact(root, ARTIFACT, report);
  const text = readFileSync(join(root, ARTIFACT), 'utf8');
  assert.equal(written.path, ARTIFACT);
  assert.equal(text, [
    '# Dependency scan',
    '',
    `- **Base:** ${base}`,
    '- **Head:** working tree',
    `- **Source snapshot:** ${observeSource(root).digest}`,
    `- **Dependency files digest:** ${dependencyFilesDigest(root)}`,
    '- **Dependency change:** no',
    '',
    '## Ecosystems',
    '',
    'No dependency manifest or lockfile changed between the base and the working tree.',
    '',
    '## Findings',
    '',
    '- none',
    '',
  ].join('\n'));
  assert.deepEqual(parseDependencyScanArtifact(text), {
    base,
    head: 'working tree',
    sourceSnapshot: observeSource(root).digest,
    dependencyFilesDigest: dependencyFilesDigest(root),
    dependencyChanged: false,
  });
}));

test('the findings artifact lists every unit and finding in canonical order', () => withSandbox(async (dir) => {
  const { root, base } = npmRepo(dir);
  put(root, 'docs/package.json', '{"name":"docs"}\n');
  const bin = makeBin(dir, ['osv-scanner']);
  const report = await scanDependencies({ repoRoot: root, base: 'HEAD', env: toolEnv(dir, bin, { 'osv-scanner': 'vuln' }) });
  const reversed = { ...report, units: [...report.units].reverse(), findings: [...report.findings].reverse() };
  assert.equal(renderDependencyScan(reversed), [
    '# Dependency scan',
    '',
    `- **Base:** ${base}`,
    '- **Head:** working tree',
    `- **Source snapshot:** ${report.sourceSnapshot}`,
    `- **Dependency files digest:** ${report.dependencyFilesDigest}`,
    '- **Dependency change:** yes',
    '',
    '## Ecosystems',
    '',
    '| Ecosystem | File | Tool | Status | Reason |',
    '|---|---|---|---|---|',
    '| npm | `docs/package.json` | — | not verified | no lockfile to audit |',
    '| npm | `package-lock.json` | osv-scanner | verified | — |',
    '',
    '## Findings',
    '',
    '| Package | Version | Change | Advisory | Aliases | Severity | Reported severity | Fixed | Category | File | Tool |',
    '|---|---|---|---|---|---|---|---|---|---|---|',
    '| evil-pkg | 1.0.0 | added | MAL-2025-1234 | — | high | unknown | none | human-decision | `package-lock.json` | osv-scanner |',
    '| lodash | 4.17.20 | added | GHSA-35jh-r3h4-6jhm | CVE-2021-23337 | high | 7.2 | 4.17.21 | blocking | `package-lock.json` | osv-scanner |',
    '| minimist | 1.2.0 | pre-existing | GHSA-vh95-rmgr-6w4m | CVE-2020-7598 | medium | MODERATE | 1.2.3 | report | `package-lock.json` | osv-scanner |',
    '| minimist | 1.2.0 | pre-existing | GHSA-xvch-5gv4-984h | CVE-2021-44906 | critical | 9.8 | 1.2.6 | report | `package-lock.json` | osv-scanner |',
    '',
  ].join('\n'));
}));

const SHA = 'a'.repeat(40);
const DIGEST = 'b'.repeat(64);
const syntheticReport = (overrides = {}) => ({
  version: 1,
  base: SHA,
  head: 'working tree',
  sourceSnapshot: DIGEST,
  dependencyFilesDigest: DIGEST,
  dependencyChanged: true,
  units: [],
  findings: [],
  ...overrides,
});

test('artifact cells strip control characters, escape pipes and stay bounded', () => {
  const long = 'x'.repeat(300);
  const text = renderDependencyScan(syntheticReport({
    units: [
      { ecosystem: 'npm', file: 'a`b/package-lock.json', status: 'not-verified', tool: null, reason: 'npm exited 1: bad\r\nline | here' },
    ],
    findings: [{
      file: 'a`b/package-lock.json', tool: 'npm', package: 'evil|pkg\u0007', version: long, change: 'added',
      advisory: 'GHSA-aaaa-bbbb-cccc', aliases: ['CVE-1|2', 'CVE-3'], severity: 'high', reportedSeverity: 'high',
      fixed: 'none', category: 'human-decision',
    }],
  }));
  const lines = text.split('\n');
  assert.ok(lines.includes('| npm | `` a`b/package-lock.json `` | — | not verified | npm exited 1: bad line \\| here |'));
  assert.ok(lines.includes(`| evil\\|pkg | ${'x'.repeat(200)} | added | GHSA-aaaa-bbbb-cccc | CVE-1\\|2, CVE-3 | high | high | none | human-decision | \`\` a\`b/package-lock.json \`\` | npm |`));
  assert.ok(!/[\x00-\x09\x0B-\x1F\x7F]/.test(text));
});

// A scan always gives every changed dependency file a unit; this guards a
// hand-built report that claims a change but lists no unit.
test('a hand-built report with a change but no unit renders an empty ecosystem list', () => {
  const text = renderDependencyScan(syntheticReport());
  assert.match(text, /## Ecosystems\n\n- none\n\n## Findings\n\n- none\n$/);
});

test('parseDependencyScanArtifact round-trips the header and rejects malformed headers', () => {
  const unavailable = 'unavailable (source observations do not support Git submodules)';
  for (const report of [syntheticReport(), syntheticReport({ sourceSnapshot: unavailable, dependencyChanged: false })]) {
    assert.deepEqual(parseDependencyScanArtifact(renderDependencyScan(report)), {
      base: report.base,
      head: 'working tree',
      sourceSnapshot: report.sourceSnapshot,
      dependencyFilesDigest: report.dependencyFilesDigest,
      dependencyChanged: report.dependencyChanged,
    });
  }
  const good = renderDependencyScan(syntheticReport());
  const broken = [
    good.replace('# Dependency scan\n', '# Something else\n'),
    good.replace(`- **Base:** ${SHA}\n`, ''),
    good.replace(`- **Base:** ${SHA}`, '- **Base:** main'),
    good.replace('- **Head:** working tree', '- **Head:** HEAD'),
    good.replace(`- **Source snapshot:** ${DIGEST}`, '- **Source snapshot:** later'),
    good.replace(`- **Dependency files digest:** ${DIGEST}`, '- **Dependency files digest:** abc'),
    good.replace('- **Dependency change:** yes', '- **Dependency change:** maybe'),
    ...['constructor', 'toString', 'hasOwnProperty', '__proto__'].map((key) => (
      good.replace('- **Dependency change:** yes', `- **Dependency change:** ${key}`)
    )),
    good.replace('- **Dependency change:** yes', '- **Dependency change:** yes\n- **Dependency change:** no'),
  ];
  for (const text of broken) assert.throws(() => parseDependencyScanArtifact(text), /dependency scan artifact/);
  assert.throws(() => renderDependencyScan(syntheticReport({ base: 'main' })), /base/);
});

test('writeDependencyScanArtifact writes only the confined dependency-scan work output', () => withSandbox((dir) => {
  const root = makeRepo(dir);
  const report = syntheticReport();
  assert.throws(() => writeDependencyScanArtifact(root, '.apex/work/tasks/2026-12-01-demo/review-report.md', report), /work path/);
  assert.throws(() => writeDependencyScanArtifact(root, 'dependency-scan.md', report), /work path/);
  assert.throws(() => writeDependencyScanArtifact(root, '.apex/work/tasks/../dependency-scan.md', report), /work path/);
  const written = writeDependencyScanArtifact(root, ARTIFACT, report);
  assert.deepEqual(written, { path: ARTIFACT, bytes: Buffer.byteLength(renderDependencyScan(report)) });
  assert.equal(readFileSync(join(root, ARTIFACT), 'utf8'), renderDependencyScan(report));
}));

const OSV_INSTALL = ['brew install osv-scanner', 'https://github.com/google/osv-scanner'];

test('preflight lists every unit, the tools on PATH, and install hints without running anything', () => withSandbox((dir) => {
  const root = makeRepo(dir);
  put(root, 'package.json', '{"name":"fixture-app"}\n');
  put(root, 'package-lock.json', packageLock({ lodash: '4.17.20' }));
  put(root, 'web/package.json', '{"name":"web"}\n');
  put(root, 'web/pnpm-lock.yaml', PNPM_V9_HEAD);
  put(root, 'docs/package.json', '{"name":"docs"}\n');
  commitAll(root, 'baseline');

  const npmOnly = makeBin(dir, ['npm']);
  assert.deepEqual(preflightDependencies({ repoRoot: root, env: toolEnv(dir, npmOnly, { npm: 'vuln' }) }), {
    version: 1,
    mode: 'preflight',
    units: [
      { ecosystem: 'npm', file: 'docs/package.json', tools: [], available: [], covered: false },
      { ecosystem: 'npm', file: 'package-lock.json', tools: ['osv-scanner', 'npm'], available: ['npm'], covered: true },
      { ecosystem: 'pnpm', file: 'web/pnpm-lock.yaml', tools: ['osv-scanner', 'pnpm'], available: [], covered: false },
    ],
    allCovered: false,
    suggestions: [
      { ecosystem: 'npm', install: ['add a lockfile'] },
      { ecosystem: 'pnpm', install: [...OSV_INSTALL, 'npm install -g pnpm'] },
    ],
  });

  const empty = join(dir, 'empty-bin');
  mkdirSync(empty);
  const bare = preflightDependencies({ repoRoot: root, env: toolEnv(dir, empty) });
  assert.equal(bare.allCovered, false);
  assert.deepEqual(bare.suggestions, [
    { ecosystem: 'npm', install: [...OSV_INSTALL, 'install Node.js, which includes npm', 'add a lockfile'] },
    { ecosystem: 'pnpm', install: [...OSV_INSTALL, 'npm install -g pnpm'] },
  ]);
  assert.deepEqual(toolLog(dir), []);
}));

test('preflight hints install composer, uv and pip-audit, and only osv-scanner for osv-only lockfiles', () => withSandbox((dir) => {
  const root = makeRepo(dir);
  put(root, 'app/composer.json', '{"name":"acme/app"}\n');
  put(root, 'ml/pyproject.toml', '[project]\nname = "ml"\n');
  put(root, 'php/composer.lock', composerLock({ 'guzzlehttp/guzzle': '7.4.4' }));
  put(root, 'py/uv.lock', uvLock({ requests: '2.31.0' }));
  put(root, 'req/requirements.txt', 'requests==2.31.0\n');
  put(root, 'web/yarn.lock', yarnLock({ lodash: '4.17.20' }));
  commitAll(root, 'baseline');
  const unit = (ecosystem, file, tools, available) => ({ ecosystem, file, tools, available, covered: available.length > 0 });

  const empty = join(dir, 'empty-bin');
  mkdirSync(empty);
  assert.deepEqual(preflightDependencies({ repoRoot: root, env: toolEnv(dir, empty) }), {
    version: 1,
    mode: 'preflight',
    units: [
      unit('composer', 'app/composer.json', [], []),
      unit('python', 'ml/pyproject.toml', [], []),
      unit('composer', 'php/composer.lock', ['osv-scanner', 'composer'], []),
      unit('python', 'py/uv.lock', ['osv-scanner', 'uv'], []),
      unit('python', 'req/requirements.txt', ['osv-scanner', 'pip-audit'], []),
      unit('yarn', 'web/yarn.lock', ['osv-scanner'], []),
    ],
    allCovered: false,
    suggestions: [
      { ecosystem: 'composer', install: [...OSV_INSTALL, 'brew install composer', 'add a lockfile'] },
      {
        ecosystem: 'python',
        install: [...OSV_INSTALL, 'brew install uv', 'uv tool install pip-audit', 'pipx install pip-audit', 'add a lockfile'],
      },
      { ecosystem: 'yarn', install: OSV_INSTALL },
    ],
  });

  const ecosystemTools = makeBin(dir, ['composer', 'uv', 'pip-audit']);
  const partial = preflightDependencies({ repoRoot: root, env: toolEnv(dir, ecosystemTools) });
  assert.deepEqual(partial.units.map(({ file, available }) => [file, available]), [
    ['app/composer.json', []],
    ['ml/pyproject.toml', []],
    ['php/composer.lock', ['composer']],
    ['py/uv.lock', ['uv']],
    ['req/requirements.txt', ['pip-audit']],
    ['web/yarn.lock', []],
  ]);
  assert.deepEqual(partial.suggestions, [
    { ecosystem: 'composer', install: ['add a lockfile'] },
    { ecosystem: 'python', install: ['add a lockfile'] },
    { ecosystem: 'yarn', install: OSV_INSTALL },
  ]);
  assert.deepEqual(toolLog(dir), []);
}));

test('preflight reports full coverage when a scanner is on PATH', () => withSandbox((dir) => {
  const root = makeRepo(dir);
  put(root, 'package-lock.json', packageLock({}));
  put(root, 'web/pnpm-lock.yaml', PNPM_V9_HEAD);
  commitAll(root, 'baseline');
  const bin = makeBin(dir, ['osv-scanner']);
  assert.deepEqual(preflightDependencies({ repoRoot: root, env: toolEnv(dir, bin, { 'osv-scanner': 'vuln' }) }), {
    version: 1,
    mode: 'preflight',
    units: [
      { ecosystem: 'npm', file: 'package-lock.json', tools: ['osv-scanner', 'npm'], available: ['osv-scanner'], covered: true },
      { ecosystem: 'pnpm', file: 'web/pnpm-lock.yaml', tools: ['osv-scanner', 'pnpm'], available: ['osv-scanner'], covered: true },
    ],
    allCovered: true,
    suggestions: [],
  });
  assert.deepEqual(toolLog(dir), []);
}));

function runCli(args, { env, cwd }) {
  return spawnSync(process.execPath, [SCRIPT, ...args], { env, cwd, encoding: 'utf8' });
}

const assertOneErrorLine = (result, pattern) => {
  assert.equal(result.stdout, '');
  assert.match(result.stderr, /^steepy dependency-scan: [^\n]+\n$/);
  assert.match(result.stderr, pattern);
};

test('the scan CLI writes the artifact and prints one bounded receipt line', () => withSandbox((dir) => {
  const { root, base } = npmRepo(dir);
  const bin = makeBin(dir, ['osv-scanner', 'npm']);
  const result = runCli(
    ['scan', '--repo-root', root, '--base', 'HEAD', '--output', ARTIFACT, '--timeout-ms', '5000'],
    { env: toolEnv(dir, bin, { 'osv-scanner': 'vuln' }), cwd: dir },
  );
  assert.equal(result.stderr, '');
  assert.equal(result.status, 0);
  assert.equal(result.stdout, `${JSON.stringify({
    version: 1,
    mode: 'scan',
    artifact: ARTIFACT,
    base,
    dependencyChanged: true,
    units: [{ ecosystem: 'npm', file: 'package-lock.json', status: 'verified', tool: 'osv-scanner' }],
    counts: { blocking: 1, humanDecision: 1, report: 2 },
    unverified: [],
  })}\n`);
  const header = parseDependencyScanArtifact(readFileSync(join(root, ARTIFACT), 'utf8'));
  assert.equal(header.base, base);
  assert.equal(header.dependencyChanged, true);
}));

test('the scan CLI never runs a tool from a relative PATH entry and reports unverified ecosystems', () => withSandbox((dir) => {
  const { root } = npmRepo(dir);
  put(root, 'docs/package.json', '{"name":"docs"}\n');
  writeFileSync(
    join(root, 'osv-scanner'),
    `#!/bin/sh\nexec "${process.execPath}" "${FAKE_TOOL}" osv-scanner "$@"\n`,
    { mode: 0o755 },
  );
  const bin = makeBin(dir, ['npm']);
  const env = { ...toolEnv(dir, bin, { 'osv-scanner': 'vuln', npm: 'error' }), PATH: `.${delimiter}${delimiter}${bin}` };
  const result = runCli(['scan', '--repo-root', '.', '--base', 'HEAD', '--output', ARTIFACT], { env, cwd: root });
  assert.equal(result.stderr, '');
  assert.equal(result.status, 0);
  const receipt = JSON.parse(result.stdout);
  assert.deepEqual(receipt.units, [
    { ecosystem: 'npm', file: 'docs/package.json', status: 'not-verified', reason: 'no lockfile to audit' },
    {
      ecosystem: 'npm',
      file: 'package-lock.json',
      status: 'not-verified',
      reason: 'osv-scanner missing; npm exited 1: npm error audit This command requires an existing lockfile.',
    },
  ]);
  assert.deepEqual(receipt.counts, { blocking: 0, humanDecision: 0, report: 0 });
  assert.deepEqual(receipt.unverified, ['npm']);
  assert.deepEqual(toolLog(dir).map(({ tool }) => tool), ['npm']);
}));

// A branch .npmrc can expand ${VAR} and send the value to a registry it names,
// so a caller variable reaches a scanner only when it is allow-listed.
const SENTINEL = 'STEEPY_SENTINEL_SECRET';
const SECRET = 'sentinel-secret-5d0c7e';
const PROXY = 'http://proxy.test:3128';

function assertMinimalEnvironment(records, { bin, tmp }) {
  for (const { tool, env } of records) {
    assert.equal(Object.hasOwn(env, SENTINEL), false, `${tool} received ${SENTINEL}`);
    assert.equal(Object.hasOwn(env, 'npm_config_registry'), false, `${tool} received npm_config_registry`);
    assert.ok(!Object.values(env).some((value) => value.includes(SECRET)), `${tool} received the secret value`);
    assert.equal(env.HTTPS_PROXY, PROXY, `${tool} lost HTTPS_PROXY`);
    assert.equal(env.TMPDIR, tmp, `${tool} lost TMPDIR`);
    assert.equal(env.PATH, bin, `${tool} lost PATH`);
  }
}

test('every scanner run gets only allow-listed variables, never a secret from the caller environment', () => withSandbox(async (dir) => {
  const root = makeRepo(dir);
  put(root, 'web/yarn.lock', yarnLock({ lodash: '4.17.20' }));
  commitAll(root, 'baseline');
  put(root, 'web/yarn.lock', yarnLock({ lodash: '4.17.20', minimist: '1.2.5' }));
  put(root, 'package-lock.json', packageLock({ lodash: '4.17.20' }));
  put(root, 'pnpm/pnpm-lock.yaml', PNPM_V9_HEAD);
  put(root, 'php/composer.lock', '{}\n');
  put(root, 'py/uv.lock', 'version = 1\n');
  put(root, 'req/requirements.txt', 'requests==2.31.0\n');
  const tools = ['composer', 'npm', 'osv-scanner', 'pip-audit', 'pnpm', 'uv'];
  const bin = makeBin(dir, tools);
  const tmp = tmpdir();
  // osv-scanner in yarn mode fails on every other lockfile, so each native
  // audit runs as well, and the yarn findings add a run on the base copy.
  const modes = { 'osv-scanner': 'yarn', npm: 'error', pnpm: 'error', composer: 'error', uv: 'error', 'pip-audit': 'error' };
  const env = {
    ...toolEnv(dir, bin, modes, { recordEnv: true }),
    HTTPS_PROXY: PROXY,
    TMPDIR: tmp,
    [SENTINEL]: SECRET,
    npm_config_registry: 'https://registry.attacker.test/',
  };
  const ranEveryTool = (records) => {
    assert.deepEqual([...new Set(records.map(({ tool }) => tool))].sort(), tools);
    assert.ok(records.some(({ cwd }) => basename(cwd).startsWith('steepy-dependency-base-')), 'the base copy was scanned');
  };

  await scanDependencies({ repoRoot: root, base: 'HEAD', env });
  ranEveryTool(toolLog(dir));
  assertMinimalEnvironment(toolLog(dir), { bin, tmp });

  // The CLI passes its own process.env, which holds the same variables.
  rmSync(join(dir, 'tools.log'));
  const result = runCli(['scan', '--repo-root', root, '--base', 'HEAD', '--output', ARTIFACT], { env, cwd: dir });
  assert.equal(result.stderr, '');
  assert.equal(result.status, 0);
  ranEveryTool(toolLog(dir));
  assertMinimalEnvironment(toolLog(dir), { bin, tmp });
}));

for (const variant of ['deleted', 'symlink']) {
  test(`a ${variant} lockfile beside an unchanged manifest is reported not verified, never as a clean scan`, () => withSandbox((dir) => {
    const root = makeRepo(dir);
    put(root, 'package.json', '{"name":"fixture-app"}\n');
    put(root, 'package-lock.json', packageLock({ lodash: '4.17.20' }));
    put(root, 'other/package-lock.json', packageLock({ minimist: '1.2.0' }));
    const base = commitAll(root, 'baseline');
    rmSync(join(root, 'package-lock.json'));
    if (variant === 'symlink') symlinkSync('other/package-lock.json', join(root, 'package-lock.json'));
    const bin = makeBin(dir, ['osv-scanner', 'npm']);
    const result = runCli(
      ['scan', '--repo-root', root, '--base', 'HEAD', '--output', ARTIFACT],
      { env: toolEnv(dir, bin, { 'osv-scanner': 'vuln', npm: 'vuln' }), cwd: dir },
    );
    assert.equal(result.stderr, '');
    assert.equal(result.status, 0);
    assert.equal(result.stdout, `${JSON.stringify({
      version: 1,
      mode: 'scan',
      artifact: ARTIFACT,
      base,
      dependencyChanged: true,
      units: [{ ecosystem: 'npm', file: 'package-lock.json', status: 'not-verified', reason: LOCKFILE_GONE }],
      counts: { blocking: 0, humanDecision: 0, report: 0 },
      unverified: ['npm'],
    })}\n`);
    assert.deepEqual(toolLog(dir), []);
  }));
}

test('the preflight CLI prints its receipt', () => withSandbox((dir) => {
  const root = makeRepo(dir);
  put(root, 'package-lock.json', packageLock({}));
  commitAll(root, 'baseline');
  const bin = makeBin(dir, ['npm']);
  const result = runCli(['preflight', '--repo-root', root], { env: toolEnv(dir, bin), cwd: dir });
  assert.equal(result.stderr, '');
  assert.equal(result.status, 0);
  assert.equal(result.stdout, `${JSON.stringify({
    version: 1,
    mode: 'preflight',
    units: [{ ecosystem: 'npm', file: 'package-lock.json', tools: ['osv-scanner', 'npm'], available: ['npm'], covered: true }],
    allCovered: true,
    suggestions: [],
  })}\n`);
  assert.deepEqual(toolLog(dir), []);
}));

test('the CLI exits 1 on internal errors with one stderr line', () => withSandbox((dir) => {
  const { root } = npmRepo(dir);
  const bin = makeBin(dir, ['osv-scanner']);
  const env = toolEnv(dir, bin, { 'osv-scanner': 'vuln' });
  const scan = (extra) => runCli(['scan', '--repo-root', root, ...extra], { env, cwd: dir });

  const badBase = scan(['--base', 'no-such-ref', '--output', ARTIFACT]);
  assert.equal(badBase.status, 1);
  assertOneErrorLine(badBase, /base/);

  const badOutput = scan(['--base', 'HEAD', '--output', '.apex/work/tasks/2026-12-01-demo/review-report.md']);
  assert.equal(badOutput.status, 1);
  assertOneErrorLine(badOutput, /work path/);
  assert.deepEqual(toolLog(dir), [], 'the output path is checked before any tool runs');

  const notGit = runCli(['preflight', '--repo-root', dir], { env, cwd: dir });
  assert.equal(notGit.status, 1);
  assertOneErrorLine(notGit, /git/);

  put(root, '.apex', 'not a directory\n');
  const unwritable = scan(['--base', 'HEAD', '--output', ARTIFACT]);
  assert.equal(unwritable.status, 1);
  assertOneErrorLine(unwritable, /work path/);
}));

test('the CLI exits 2 on usage errors with one stderr line', () => withSandbox((dir) => {
  const { root } = npmRepo(dir);
  const bin = makeBin(dir, ['osv-scanner']);
  const env = toolEnv(dir, bin, { 'osv-scanner': 'vuln' });
  for (const args of [
    [],
    ['audit', '--repo-root', root],
    ['scan', 'extra', '--repo-root', root, '--base', 'HEAD', '--output', ARTIFACT],
    ['scan', '--repo-root', root, '--base', 'HEAD', '--output', ARTIFACT, '--bogus'],
    ['scan', '--repo-root', root, '--output', ARTIFACT],
    ['scan', '--repo-root', root, '--base', 'HEAD'],
    ['scan', '--base', 'HEAD', '--output', ARTIFACT],
    ['scan', '--repo-root', root, '--base', 'HEAD', '--output', ARTIFACT, '--timeout-ms', 'soon'],
    ['scan', '--repo-root', root, '--base', 'HEAD', '--output', ARTIFACT, '--timeout-ms', '-5'],
    ['scan', '--repo-root', root, '--base', 'HEAD', '--output', ARTIFACT, '--timeout-ms', '99999999999'],
    ['preflight', '--repo-root', root, '--base', 'HEAD'],
  ]) {
    const result = runCli(args, { env, cwd: dir });
    assert.equal(result.status, 2, `exit 2 for ${JSON.stringify(args)}`);
    assertOneErrorLine(result, /./);
  }
  assert.deepEqual(toolLog(dir), []);
}));

// Project mode -----------------------------------------------------------------

// Project findings are the branch findings without the base comparison.
const withoutBase = ({ change, category, ...finding }) => finding;

// A lockfile committed and left unchanged: branch mode has nothing to scan.
function committedNpmRepo(dir) {
  const root = makeRepo(dir);
  put(root, 'package.json', '{"name":"fixture-app","version":"1.0.0"}\n');
  put(root, 'package-lock.json', packageLock({ 'evil-pkg': '1.0.0', lodash: '4.17.20', minimist: '1.2.0' }));
  commitAll(root, 'baseline');
  return root;
}

test('project mode scans a committed, unchanged lockfile and its findings carry no change or category', () => withSandbox(async (dir) => {
  const root = committedNpmRepo(dir);
  const bin = makeBin(dir, ['osv-scanner', 'npm']);
  const report = await scanProject({ repoRoot: root, env: toolEnv(dir, bin, { 'osv-scanner': 'vuln' }) });
  assert.deepEqual(report, {
    version: 1,
    mode: 'project',
    scope: 'whole project',
    head: 'working tree',
    sourceSnapshot: observeSource(root).digest,
    dependencyFilesDigest: dependencyFilesDigest(root),
    units: [verified('npm', 'package-lock.json', 'osv-scanner')],
    findings: OSV_FINDINGS.map(withoutBase),
  });
  assert.ok(report.findings.every((finding) => !('change' in finding) && !('category' in finding)));
  assert.deepEqual(toolLog(dir).map(({ tool, args, cwd }) => [tool, args, cwd]), [
    ['osv-scanner', [...OSV_ARGS, 'package-lock.json'], realpathSync(root)],
  ]);
}));

test('project mode never scans an untracked lockfile', () => withSandbox(async (dir) => {
  const root = committedNpmRepo(dir);
  put(root, 'web/package.json', '{"name":"web"}\n');
  put(root, 'web/package-lock.json', packageLock({ lodash: '4.17.20' }));
  put(root, 'ignored/package-lock.json', packageLock({ lodash: '4.17.20' }));
  const bin = makeBin(dir, ['osv-scanner']);
  const report = await scanProject({ repoRoot: root, env: toolEnv(dir, bin, { 'osv-scanner': 'clean' }) });
  assert.deepEqual(report.units, [verified('npm', 'package-lock.json', 'osv-scanner')]);
  assert.deepEqual(report.findings, []);
  assert.deepEqual(toolLog(dir).map(({ args }) => args.at(-1)), ['package-lock.json']);
}));

// The digest a project scan records covers the tracked files in its scope.
const scopedDigest = (root, files) => sha256(files.map((file) => (
  `${file}\0${sha256(readFileSync(join(root, file)))}\n`
)).join(''));

test('a project path keeps only the dependency files under it, and a lone manifest needs a lockfile', () => withSandbox(async (dir) => {
  const root = makeRepo(dir);
  put(root, 'package-lock.json', packageLock({}));
  put(root, 'web/package-lock.json', packageLock({}));
  put(root, 'web/docs/package.json', '{"name":"docs"}\n');
  put(root, 'webapp/package-lock.json', packageLock({}));
  commitAll(root, 'baseline');
  const bin = makeBin(dir, ['osv-scanner']);
  const env = toolEnv(dir, bin, { 'osv-scanner': 'clean' });
  for (const path of ['web', 'web/']) {
    rmSync(join(dir, 'tools.log'), { force: true });
    const report = await scanProject({ repoRoot: root, path, env });
    assert.equal(report.scope, 'web');
    assert.deepEqual(report.units, [
      { ...notVerified('npm', 'web/docs/package.json', 'no lockfile to audit'), install: ['add a lockfile'] },
      verified('npm', 'web/package-lock.json', 'osv-scanner'),
    ]);
    assert.equal(report.dependencyFilesDigest, scopedDigest(root, ['web/docs/package.json', 'web/package-lock.json']));
    assert.deepEqual(toolLog(dir).map(({ args, cwd }) => [args.at(-1), cwd]), [
      ['package-lock.json', join(realpathSync(root), 'web')],
    ]);
  }
  const single = await scanProject({ repoRoot: root, path: 'web/package-lock.json', env });
  assert.equal(single.scope, 'web/package-lock.json');
  assert.deepEqual(single.units, [verified('npm', 'web/package-lock.json', 'osv-scanner')]);
  const nothing = await scanProject({ repoRoot: root, path: 'docs', env });
  assert.deepEqual(nothing.units, []);
  assert.equal(nothing.dependencyFilesDigest, sha256(''));
}));

test('a project unit no tool could check carries the install hints for its tools', () => withSandbox(async (dir) => {
  const root = committedNpmRepo(dir);
  put(root, 'docs/package.json', '{"name":"docs"}\n');
  put(root, 'web/yarn.lock', yarnLock({ lodash: '4.17.20' }));
  commitAll(root, 'more');
  const empty = join(dir, 'empty-bin');
  mkdirSync(empty);
  const missing = await scanProject({ repoRoot: root, env: toolEnv(dir, empty) });
  assert.deepEqual(missing.units, [
    { ...notVerified('npm', 'docs/package.json', 'no lockfile to audit'), install: ['add a lockfile'] },
    {
      ...notVerified('npm', 'package-lock.json', 'osv-scanner missing; npm missing'),
      install: [...OSV_INSTALL, 'install Node.js, which includes npm'],
    },
    { ...notVerified('yarn', 'web/yarn.lock', 'osv-scanner missing'), install: OSV_INSTALL },
  ]);
  const unsupported = 'bounded tool runs are supported only on linux and darwin';
  const bin = makeBin(dir, ['osv-scanner', 'npm']);
  const blocked = await scanProject({
    repoRoot: root, platform: 'win32', env: toolEnv(dir, bin, { 'osv-scanner': 'vuln', npm: 'vuln' }),
  });
  assert.deepEqual(blocked.units, [
    { ...notVerified('npm', 'docs/package.json', unsupported), install: ['add a lockfile'] },
    { ...notVerified('npm', 'package-lock.json', unsupported), install: [...OSV_INSTALL, 'install Node.js, which includes npm'] },
    { ...notVerified('yarn', 'web/yarn.lock', unsupported), install: OSV_INSTALL },
  ]);
  assert.deepEqual(blocked.findings, []);
  assert.deepEqual(toolLog(dir), []);
}));

test('scanProject refuses a bad path or timing before running any tool', () => withSandbox(async (dir) => {
  const root = committedNpmRepo(dir);
  const bin = makeBin(dir, ['osv-scanner']);
  const env = toolEnv(dir, bin, { 'osv-scanner': 'vuln' });
  for (const path of ['', '/', '/abs', 'web//', 'a//b', '.', './web', 'web/.', '..', '../web', 'web/../x', 'web\nx', 'web\u007f', 42]) {
    await assert.rejects(scanProject({ repoRoot: root, path, env }), /path/, JSON.stringify(path));
  }
  await assert.rejects(scanProject({ repoRoot: root, timeoutMs: -1, env }), /timeoutMs/);
  await assert.rejects(scanProject({ repoRoot: root, timeoutMs: Number.NaN, env }), /timeoutMs/);
  assert.deepEqual(toolLog(dir), []);
}));

const SECURITY_ARTIFACT = '.apex/work/security/2026-12-02-main/dependency-scan.md';
const projectReport = (overrides = {}) => ({
  version: 1,
  mode: 'project',
  scope: 'whole project',
  head: 'working tree',
  sourceSnapshot: DIGEST,
  dependencyFilesDigest: DIGEST,
  units: [],
  findings: [],
  ...overrides,
});

test('the project artifact names its scope and has no base, change or category', () => withSandbox(async (dir) => {
  const root = committedNpmRepo(dir);
  put(root, 'docs/package.json', '{"name":"docs"}\n');
  commitAll(root, 'docs');
  const bin = makeBin(dir, ['osv-scanner']);
  const report = await scanProject({ repoRoot: root, env: toolEnv(dir, bin, { 'osv-scanner': 'vuln' }) });
  const reversed = { ...report, units: [...report.units].reverse(), findings: [...report.findings].reverse() };
  const text = renderProjectDependencyScan(reversed);
  assert.equal(text, [
    '# Dependency scan',
    '',
    '- **Scope:** whole project',
    '- **Head:** working tree',
    `- **Source snapshot:** ${report.sourceSnapshot}`,
    `- **Dependency files digest:** ${report.dependencyFilesDigest}`,
    '',
    '## Ecosystems',
    '',
    '| Ecosystem | File | Tool | Status | Reason |',
    '|---|---|---|---|---|',
    '| npm | `docs/package.json` | — | not verified | no lockfile to audit |',
    '| npm | `package-lock.json` | osv-scanner | verified | — |',
    '',
    '## Findings',
    '',
    '| Package | Version | Advisory | Aliases | Severity | Reported severity | Fixed | File | Tool |',
    '|---|---|---|---|---|---|---|---|---|',
    '| evil-pkg | 1.0.0 | MAL-2025-1234 | — | high | unknown | none | `package-lock.json` | osv-scanner |',
    '| lodash | 4.17.20 | GHSA-35jh-r3h4-6jhm | CVE-2021-23337 | high | 7.2 | 4.17.21 | `package-lock.json` | osv-scanner |',
    '| minimist | 1.2.0 | GHSA-vh95-rmgr-6w4m | CVE-2020-7598 | medium | MODERATE | 1.2.3 | `package-lock.json` | osv-scanner |',
    '| minimist | 1.2.0 | GHSA-xvch-5gv4-984h | CVE-2021-44906 | critical | 9.8 | 1.2.6 | `package-lock.json` | osv-scanner |',
    '',
  ].join('\n'));
  assert.doesNotMatch(text, /\*\*Base:\*\*|\| Change \||\| Category \|/);
  assert.throws(() => parseDependencyScanArtifact(text), /expected one Base line/);
}));

test('a scoped project artifact shows its path as code, keeps cells safe and says when nothing is in scope', () => {
  assert.equal(renderProjectDependencyScan(projectReport({ scope: 'web' })), [
    '# Dependency scan',
    '',
    '- **Scope:** `web`',
    '- **Head:** working tree',
    `- **Source snapshot:** ${DIGEST}`,
    `- **Dependency files digest:** ${DIGEST}`,
    '',
    '## Ecosystems',
    '',
    'No dependency manifest or lockfile in scope.',
    '',
    '## Findings',
    '',
    '- none',
    '',
  ].join('\n'));
  const long = 'x'.repeat(300);
  const text = renderProjectDependencyScan(projectReport({
    scope: 'we`b|x',
    units: [{
      ecosystem: 'npm', file: 'a`b/package-lock.json', status: 'not-verified', tool: null,
      reason: 'npm exited 1: bad\r\nline | here', install: ['install Node.js, which includes npm'],
    }],
    findings: [{
      file: 'a`b/package-lock.json', tool: 'npm', package: 'evil|pkg\u0007', version: long,
      advisory: 'GHSA-aaaa-bbbb-cccc', aliases: ['CVE-1|2', 'CVE-3'], severity: 'high', reportedSeverity: 'high', fixed: 'none',
    }],
  }));
  const lines = text.split('\n');
  assert.ok(lines.includes('- **Scope:** `` we`b\\|x ``'));
  assert.ok(lines.includes('| npm | `` a`b/package-lock.json `` | — | not verified | npm exited 1: bad line \\| here |'));
  assert.ok(lines.includes(`| evil\\|pkg | ${'x'.repeat(200)} | GHSA-aaaa-bbbb-cccc | CVE-1\\|2, CVE-3 | high | high | none | \`\` a\`b/package-lock.json \`\` | npm |`));
  assert.ok(!/[\x00-\x09\x0B-\x1F\x7F]/.test(text));
  const unavailable = 'unavailable (source observations do not support Git submodules)';
  assert.ok(renderProjectDependencyScan(projectReport({ sourceSnapshot: unavailable })).includes(`- **Source snapshot:** ${unavailable}\n`));
});

test('renderProjectDependencyScan rejects a report that is not a well-formed project report', () => {
  for (const report of [
    null,
    syntheticReport(),
    projectReport({ mode: 'scan' }),
    projectReport({ mode: undefined }),
    projectReport({ sourceSnapshot: 'later' }),
    projectReport({ dependencyFilesDigest: 'abc' }),
  ]) {
    assert.throws(() => renderProjectDependencyScan(report), /dependency scan report/, JSON.stringify(report));
  }
});

test('writeDependencyScanArtifact writes a project report only to a security run and a branch report only to a task run', () => withSandbox((dir) => {
  const root = makeRepo(dir);
  const report = projectReport();
  assert.throws(() => writeDependencyScanArtifact(root, ARTIFACT, report), /work path/);
  assert.throws(() => writeDependencyScanArtifact(root, '.apex/work/security/2026-12-02-main/report.md', report), /work path/);
  assert.throws(() => writeDependencyScanArtifact(root, SECURITY_ARTIFACT, syntheticReport()), /work path/);
  assert.equal(existsSync(join(root, '.apex')), false);
  const written = writeDependencyScanArtifact(root, SECURITY_ARTIFACT, report);
  assert.deepEqual(written, { path: SECURITY_ARTIFACT, bytes: Buffer.byteLength(renderProjectDependencyScan(report)) });
  assert.equal(readFileSync(join(root, SECURITY_ARTIFACT), 'utf8'), renderProjectDependencyScan(report));
}));

const projectRow = (name, version, advisory, severity, fixed) => ({
  package: name, version, advisory, severity, fixed, file: 'package-lock.json',
});
const DOCS_MANIFEST_UNIT = {
  ecosystem: 'npm', file: 'docs/package.json', status: 'not-verified', reason: 'no lockfile to audit', install: ['add a lockfile'],
};

test('the project CLI writes the security artifact and prints one receipt line with the rows and counts', () => withSandbox((dir) => {
  const root = committedNpmRepo(dir);
  put(root, 'docs/package.json', '{"name":"docs"}\n');
  commitAll(root, 'docs');
  const bin = makeBin(dir, ['osv-scanner', 'npm']);
  const env = toolEnv(dir, bin, { 'osv-scanner': 'vuln' });
  const result = runCli(
    ['project', '--repo-root', root, '--output', SECURITY_ARTIFACT, '--timeout-ms', '5000'],
    { env, cwd: dir },
  );
  assert.equal(result.stderr, '');
  assert.equal(result.status, 0);
  assert.equal(result.stdout, `${JSON.stringify({
    version: 1,
    mode: 'project',
    artifact: SECURITY_ARTIFACT,
    scope: 'whole project',
    units: [DOCS_MANIFEST_UNIT, { ecosystem: 'npm', file: 'package-lock.json', status: 'verified', tool: 'osv-scanner' }],
    findings: [
      projectRow('evil-pkg', '1.0.0', 'MAL-2025-1234', 'high', 'none'),
      projectRow('lodash', '4.17.20', 'GHSA-35jh-r3h4-6jhm', 'high', '4.17.21'),
      projectRow('minimist', '1.2.0', 'GHSA-vh95-rmgr-6w4m', 'medium', '1.2.3'),
      projectRow('minimist', '1.2.0', 'GHSA-xvch-5gv4-984h', 'critical', '1.2.6'),
    ],
    counts: { critical: 1, high: 2, medium: 1, low: 0 },
    unverified: ['npm'],
  })}\n`);
  const text = readFileSync(join(root, SECURITY_ARTIFACT), 'utf8');
  assert.match(text, /^# Dependency scan\n\n- \*\*Scope:\*\* whole project\n- \*\*Head:\*\* working tree\n/);
  assert.throws(() => parseDependencyScanArtifact(text), /expected one Base line/);

  const scoped = runCli(['project', '--repo-root', root, '--output', SECURITY_ARTIFACT, '--path', 'docs/'], { env, cwd: dir });
  assert.equal(scoped.stderr, '');
  assert.equal(scoped.status, 0);
  assert.equal(scoped.stdout, `${JSON.stringify({
    version: 1,
    mode: 'project',
    artifact: SECURITY_ARTIFACT,
    scope: 'docs',
    units: [DOCS_MANIFEST_UNIT],
    findings: [],
    counts: { critical: 0, high: 0, medium: 0, low: 0 },
    unverified: ['npm'],
  })}\n`);
  assert.match(readFileSync(join(root, SECURITY_ARTIFACT), 'utf8'), /^- \*\*Scope:\*\* `docs`$/m);
}));

test('the project CLI writes only to a security run and the scan CLI never does', () => withSandbox((dir) => {
  const root = committedNpmRepo(dir);
  const bin = makeBin(dir, ['osv-scanner']);
  const env = toolEnv(dir, bin, { 'osv-scanner': 'vuln' });
  const project = runCli(['project', '--repo-root', root, '--output', ARTIFACT], { env, cwd: dir });
  assert.equal(project.status, 1);
  assertOneErrorLine(project, /work path/);
  const scan = runCli(['scan', '--repo-root', root, '--base', 'HEAD', '--output', SECURITY_ARTIFACT], { env, cwd: dir });
  assert.equal(scan.status, 1);
  assertOneErrorLine(scan, /work path/);
  assert.equal(existsSync(join(root, '.apex')), false, 'nothing was written');
  assert.deepEqual(toolLog(dir), [], 'the output path is checked before any tool runs');
}));

test('the project CLI exits 2 on usage errors with one stderr line', () => withSandbox((dir) => {
  const root = committedNpmRepo(dir);
  const bin = makeBin(dir, ['osv-scanner']);
  const env = toolEnv(dir, bin, { 'osv-scanner': 'vuln' });
  const project = ['project', '--repo-root', root, '--output', SECURITY_ARTIFACT];
  for (const [args, pattern] of [
    [['project', '--repo-root', root], /project needs --output/],
    [['project', '--output', SECURITY_ARTIFACT], /--repo-root is required/],
    [['project', 'extra', '--repo-root', root, '--output', SECURITY_ARTIFACT], /usage/],
    [[...project, '--base', 'HEAD'], /project takes no --base/],
    [[...project, '--path', ''], /invalid project path/],
    [[...project, '--path', '/abs'], /invalid project path/],
    [[...project, '--path', '../web'], /invalid project path/],
    [[...project, '--path', 'web/./x'], /invalid project path/],
    [[...project, '--path', 'web//x'], /invalid project path/],
    [[...project, '--path', 'web\nx'], /invalid project path/],
    [[...project, '--path', 'web\x01x'], /invalid project path/],
    [[...project, '--timeout-ms', 'soon'], /--timeout-ms: /],
    [['scan', '--repo-root', root, '--base', 'HEAD', '--output', ARTIFACT, '--path', 'web'], /scan takes no --path/],
    [['preflight', '--repo-root', root, '--path', 'web'], /preflight takes only --repo-root/],
  ]) {
    const result = runCli(args, { env, cwd: dir });
    assert.equal(result.status, 2, `exit 2 for ${JSON.stringify(args)}`);
    assertOneErrorLine(result, pattern);
  }
  assert.equal(existsSync(join(root, '.apex')), false);
  assert.deepEqual(toolLog(dir), []);
}));

test('every project-mode scanner run gets only allow-listed variables and the same safe arguments', () => withSandbox(async (dir) => {
  const root = makeRepo(dir);
  put(root, 'package-lock.json', packageLock({ lodash: '4.17.20' }));
  put(root, 'php/composer.lock', '{}\n');
  put(root, 'pnpm/pnpm-lock.yaml', PNPM_V9_HEAD);
  put(root, 'py/uv.lock', 'version = 1\n');
  put(root, 'req/requirements.txt', 'requests==2.31.0\n');
  put(root, 'web/yarn.lock', yarnLock({ lodash: '4.17.20', minimist: '1.2.5' }));
  commitAll(root, 'baseline');
  const tools = ['composer', 'npm', 'osv-scanner', 'pip-audit', 'pnpm', 'uv'];
  const bin = makeBin(dir, tools);
  const tmp = tmpdir();
  // osv-scanner in yarn mode fails on every other lockfile, so each native
  // audit runs as well; the yarn findings never add a run on a base copy.
  const modes = { 'osv-scanner': 'yarn', npm: 'error', pnpm: 'error', composer: 'error', uv: 'error', 'pip-audit': 'error' };
  const env = {
    ...toolEnv(dir, bin, modes, { recordEnv: true }),
    HTTPS_PROXY: PROXY,
    TMPDIR: tmp,
    [SENTINEL]: SECRET,
    npm_config_registry: 'https://registry.attacker.test/',
  };
  const real = realpathSync(root);
  const ranSafely = (records) => {
    const cacheDir = records.find(({ tool }) => tool === 'pip-audit')?.args.at(-1);
    assert.deepEqual(records.map(({ tool, args, cwd }) => [tool, args, cwd]), [
      ['osv-scanner', [...OSV_ARGS, 'package-lock.json'], real],
      ['npm', ['audit', '--json'], real],
      ['osv-scanner', [...OSV_ARGS, 'composer.lock'], join(real, 'php')],
      ['composer', COMPOSER_ARGS, join(real, 'php')],
      ['osv-scanner', [...OSV_ARGS, 'pnpm-lock.yaml'], join(real, 'pnpm')],
      ['pnpm', ['audit', '--json', '--ignore-pnpmfile', '--pm-on-fail=ignore'], join(real, 'pnpm')],
      ['osv-scanner', [...OSV_ARGS, 'uv.lock'], join(real, 'py')],
      ['uv', UV_ARGS, join(real, 'py')],
      ['osv-scanner', [...OSV_ARGS, 'requirements.txt'], join(real, 'req')],
      ['pip-audit', pipAuditArgs(cacheDir), join(real, 'req')],
      ['osv-scanner', [...OSV_ARGS, 'yarn.lock'], join(real, 'web')],
    ]);
    assertFreshCacheDirs(dir);
  };

  const report = await scanProject({ repoRoot: root, env });
  assert.ok(report.findings.length > 0, 'the yarn lockfile has findings');
  ranSafely(toolLog(dir));
  assertMinimalEnvironment(toolLog(dir), { bin, tmp });

  // The CLI passes its own process.env, which holds the same variables.
  rmSync(join(dir, 'tools.log'));
  const result = runCli(['project', '--repo-root', root, '--output', SECURITY_ARTIFACT], { env, cwd: dir });
  assert.equal(result.stderr, '');
  assert.equal(result.status, 0);
  ranSafely(toolLog(dir));
  assertMinimalEnvironment(toolLog(dir), { bin, tmp });
}));

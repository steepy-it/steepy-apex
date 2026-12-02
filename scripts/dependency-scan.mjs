// Dependency scan: runs a bounded scanner per lockfile (osv-scanner first,
// then the ecosystem's own audit command) and writes `dependency-scan.md`
// through the confined work-path primitives. Branch mode (`scan`) checks the
// dependency files a branch changed and classifies every advisory as added,
// updated or pre-existing against the base, into a task run. Project mode
// (`project`, used by the `security` command) checks every tracked dependency
// file, or those under one path, with no base, into a security run. It never
// installs anything and never invents a finding: a unit no tool could check is
// reported `not verified`.
import { createHash } from 'node:crypto';
import { execFileSync, spawn } from 'node:child_process';
import {
  accessSync,
  constants as FS_CONSTANTS,
  lstatSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, isAbsolute, join, resolve } from 'node:path';
import { basename, dirname, join as joinPosix } from 'node:path/posix';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import {
  assertTimingMs,
  convergeProcessGroup,
  processGroupsSupported,
} from './process-group.mjs';
import { observeSource } from './source-observation.mjs';
import { mkdirWorkPath, parseWorkPath, writeWorkPath } from './work-paths.mjs';

const GIT_MAX_BUFFER = 128 * 1024 * 1024;
const DEFAULT_TIMEOUT_MS = 120_000;
const MAX_TIMER_MS = 2_147_483_647;
const STDOUT_CAP_BYTES = 64 * 1024 * 1024;
const STDERR_TAIL_BYTES = 4 * 1024;
const KILL_GRACE_MS = 2_000;
const CONVERGENCE_MS = 5_000;
const NO_LOCKFILE = 'no lockfile to audit';
const LOCKFILE_GONE = 'lockfile deleted or not an ordinary file';
const UNSUPPORTED_PLATFORM = 'bounded tool runs are supported only on linux and darwin';
const freezeEntry = (entry) => Object.freeze({
  ...entry,
  tools: Object.freeze([...entry.tools]),
  ...(entry.lockfiles ? { lockfiles: Object.freeze([...entry.lockfiles]) } : {}),
});

const REQUIREMENTS_KEY = 'requirements*.txt';
const REQUIREMENTS_FILE = /^requirements[A-Za-z0-9._-]*\.txt$/;
const osvOnly = (ecosystem) => freezeEntry({ ecosystem, kind: 'lockfile', tools: ['osv-scanner'] });

// Basename (or, for requirements files, a basename pattern) -> what the file is
// and which tools can check it, in the order they are tried. A manifest names
// the lockfile keys that cover it in the same directory.
export const DEPENDENCY_FILES = Object.freeze({
  'package-lock.json': freezeEntry({ ecosystem: 'npm', kind: 'lockfile', tools: ['osv-scanner', 'npm'] }),
  'pnpm-lock.yaml': freezeEntry({ ecosystem: 'pnpm', kind: 'lockfile', tools: ['osv-scanner', 'pnpm'] }),
  'package.json': freezeEntry({
    ecosystem: 'npm',
    kind: 'manifest',
    tools: [],
    lockfiles: ['package-lock.json', 'pnpm-lock.yaml', 'yarn.lock', 'bun.lock'],
  }),
  'composer.lock': freezeEntry({ ecosystem: 'composer', kind: 'lockfile', tools: ['osv-scanner', 'composer'] }),
  'composer.json': freezeEntry({ ecosystem: 'composer', kind: 'manifest', tools: [], lockfiles: ['composer.lock'] }),
  'uv.lock': freezeEntry({ ecosystem: 'python', kind: 'lockfile', tools: ['osv-scanner', 'uv'] }),
  [REQUIREMENTS_KEY]: freezeEntry({ ecosystem: 'python', kind: 'lockfile', tools: ['osv-scanner', 'pip-audit'] }),
  'pyproject.toml': freezeEntry({
    ecosystem: 'python', kind: 'manifest', tools: [], lockfiles: ['uv.lock', 'poetry.lock', REQUIREMENTS_KEY],
  }),
  // Covered only through osv-scanner.
  'yarn.lock': osvOnly('yarn'),
  'bun.lock': osvOnly('bun'),
  'poetry.lock': osvOnly('poetry'),
  'Pipfile.lock': osvOnly('pipenv'),
  'go.mod': osvOnly('go'),
  'Cargo.lock': osvOnly('cargo'),
  'Gemfile.lock': osvOnly('bundler'),
  'pom.xml': osvOnly('maven'),
  'gradle.lockfile': osvOnly('gradle'),
});

// The table key for a path: the requirements pattern first, then an exact
// basename. The pattern key itself is never a file name.
function dependencyKey(path) {
  const name = basename(path);
  if (REQUIREMENTS_FILE.test(name)) return REQUIREMENTS_KEY;
  return name !== REQUIREMENTS_KEY && Object.hasOwn(DEPENDENCY_FILES, name) ? name : null;
}

function dependencyEntry(path) {
  const key = dependencyKey(path);
  return key === null ? null : DEPENDENCY_FILES[key];
}

const sha256 = (value) => createHash('sha256').update(value).digest('hex');
const oneLine = (value) => String(value).replace(/[\x00-\x1F\x7F]+/g, ' ').trim();

// Git --------------------------------------------------------------------

function git(root, args) {
  try {
    return execFileSync('git', args, {
      cwd: root,
      maxBuffer: GIT_MAX_BUFFER,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
  } catch (error) {
    const detail = oneLine(String(error.stderr ?? '').split('\n').find((line) => line.trim() !== '') ?? error.message);
    throw new Error(`git ${args[0]} failed: ${detail.slice(0, 200)}`);
  }
}

function nulPaths(bytes) {
  if (bytes.length === 0) return [];
  if (bytes.at(-1) !== 0) throw new Error('unterminated Git path output');
  return new TextDecoder('utf-8', { fatal: true }).decode(bytes.subarray(0, -1)).split('\0');
}

function repositoryRoot(repoRoot) {
  if (typeof repoRoot !== 'string' || repoRoot === '') throw new Error('repository root must be a non-empty path');
  const root = realpathSync(resolve(repoRoot));
  const top = git(root, ['rev-parse', '--show-toplevel']).toString('utf8').trim();
  if (realpathSync(top) !== root) throw new Error(`repository root is not the Git top level: ${repoRoot}`);
  return root;
}

const byteOrder = (a, b) => (a < b ? -1 : a > b ? 1 : 0);
const inNodeModules = (path) => path.split('/').includes('node_modules');

function isOrdinaryFile(root, path) {
  try {
    return lstatSync(joinPosix(root, path)).isFile();
  } catch (error) {
    if (error.code === 'ENOENT' || error.code === 'ENOTDIR') return false;
    throw error;
  }
}

function dependencyFilesAt(root, { untracked = true } = {}) {
  const args = untracked ? ['ls-files', '-z', '--cached', '--others', '--exclude-standard'] : ['ls-files', '-z', '--cached'];
  const listed = nulPaths(git(root, args));
  return [...new Set(listed)]
    .filter((path) => dependencyEntry(path) !== null && !inNodeModules(path) && isOrdinaryFile(root, path))
    .sort(byteOrder);
}

export function listDependencyFiles(repoRoot) {
  return dependencyFilesAt(repositoryRoot(repoRoot));
}

function digestFiles(root, files) {
  return sha256(files.map((path) => `${path}\0${sha256(readFileSync(joinPosix(root, path)))}\n`).join(''));
}

export function dependencyFilesDigest(repoRoot) {
  const root = repositoryRoot(repoRoot);
  return digestFiles(root, dependencyFilesAt(root));
}

// Version and range rules -------------------------------------------------

// Numeric dot segments only; pre-release, build or letters are not comparable.
function versionSegments(value) {
  if (typeof value !== 'string') return null;
  const text = value.startsWith('v') ? value.slice(1) : value;
  if (text === '') return null;
  const segments = text.split('.');
  if (!segments.every((segment) => /^\d+$/.test(segment))) return null;
  return segments.map((segment) => BigInt(segment));
}

export function compareVersions(a, b) {
  const left = versionSegments(a);
  const right = versionSegments(b);
  if (left === null || right === null) return null;
  const length = Math.max(left.length, right.length);
  for (let index = 0; index < length; index += 1) {
    const x = left[index] ?? 0n;
    const y = right[index] ?? 0n;
    if (x !== y) return x < y ? -1 : 1;
  }
  return 0;
}

const RANGE_SYNTAXES = Object.freeze({
  npm: Object.freeze({ or: /\s*\|\|\s*/, and: /\s+/ }),
  composer: Object.freeze({ or: /\s*\|\s*/, and: /\s*,\s*/ }),
});

const COMPARATOR = /^(<=|>=|<|>|=)(.+)$/;

function satisfies(operator, order) {
  switch (operator) {
    case '<': return order < 0;
    case '<=': return order <= 0;
    case '>': return order > 0;
    case '>=': return order >= 0;
    default: return order === 0;
  }
}

// Returns the clause's comparators, or null when a token is not a plain
// comparator with a comparable version.
function readClause(clause, syntax) {
  const tokens = clause.trim().split(syntax.and).filter((token) => token !== '');
  if (tokens.length === 0) return null;
  const comparators = [];
  for (const token of tokens) {
    const match = COMPARATOR.exec(token);
    if (match === null || versionSegments(match[2]) === null) return null;
    comparators.push({ operator: match[1], version: match[2] });
  }
  return comparators;
}

export function fixedFromRange(range, installed, syntaxName) {
  if (!Object.hasOwn(RANGE_SYNTAXES, syntaxName)) throw new Error(`unknown range syntax '${syntaxName}'`);
  const syntax = RANGE_SYNTAXES[syntaxName];
  if (typeof range !== 'string' || versionSegments(installed) === null) return 'none';
  const matching = [];
  for (const clause of range.split(syntax.or)) {
    const comparators = readClause(clause, syntax);
    // An unreadable clause might also contain the installed version.
    if (comparators === null) return 'none';
    const contains = comparators.every(({ operator, version }) => (
      satisfies(operator, compareVersions(installed, version))
    ));
    if (contains) matching.push(comparators);
  }
  if (matching.length !== 1) return 'none';
  const upper = matching[0].filter(({ operator }) => operator === '<');
  return upper.length === 1 ? upper[0].version : 'none';
}

// Scan units ---------------------------------------------------------------

// One unit per lockfile present in a directory that holds a changed dependency
// file. A changed lockfile that is gone or no longer an ordinary file, and a
// changed manifest (deleted ones included) with no covering lockfile, are
// units that run no tool and carry the reason why.
function groupUnits(changed, present) {
  const presentSet = new Set(present);
  const directories = new Set(changed.map((path) => dirname(path)));
  const units = [];
  for (const path of present) {
    const entry = dependencyEntry(path);
    if (entry.kind === 'lockfile' && directories.has(dirname(path))) {
      units.push({ kind: 'lockfile', ecosystem: entry.ecosystem, file: path, tools: entry.tools });
    }
  }
  for (const path of changed) {
    const entry = dependencyEntry(path);
    if (entry.kind === 'lockfile') {
      if (!presentSet.has(path)) {
        units.push({ kind: 'absent-lockfile', ecosystem: entry.ecosystem, file: path, tools: [], reason: LOCKFILE_GONE });
      }
      continue;
    }
    const covered = present.some((other) => (
      dirname(other) === dirname(path) && entry.lockfiles.includes(dependencyKey(other))
    ));
    if (covered) continue;
    units.push({ kind: 'manifest', ecosystem: entry.ecosystem, file: path, tools: entry.tools, reason: NO_LOCKFILE });
  }
  return units.sort((a, b) => byteOrder(a.file, b.file));
}

function resolveBase(root, base) {
  if (typeof base !== 'string' || base === '' || base.startsWith('-') || /[\x00-\x1F\x7F]/.test(base)) {
    throw new Error(`invalid base '${oneLine(base)}'`);
  }
  let sha;
  try {
    sha = git(root, ['rev-parse', '--verify', '--quiet', `${base}^{commit}`]).toString('utf8').trim();
  } catch {
    throw new Error(`base '${base}' is not a commit`);
  }
  if (!/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/.test(sha)) throw new Error(`base '${base}' is not a commit`);
  return sha;
}

function changedDependencyFiles(root, baseSha) {
  const diff = nulPaths(git(root, [
    'diff', '--name-only', '-z', '--no-renames', '--no-ext-diff', '--no-relative', baseSha, '--',
  ]));
  const untracked = nulPaths(git(root, ['ls-files', '-z', '--others', '--exclude-standard']));
  return [...new Set([...diff, ...untracked])]
    .filter((path) => dependencyEntry(path) !== null && !inNodeModules(path))
    .sort(byteOrder);
}

function sourceSnapshot(root) {
  try {
    return observeSource(root).digest;
  } catch (error) {
    return `unavailable (${oneLine(error.message).slice(0, 200)})`;
  }
}

// Bounded tool runs --------------------------------------------------------

// The only caller variables a scanner process gets. A branch config file can
// expand ${VAR} (a project .npmrc, for one) and send the value to a host it
// names, so no secret may be in reach: a registry token belongs in the user's
// own config file. Exact names only; npm_config_* would reopen the leak.
export const SCANNER_ENV_ALLOWLIST = Object.freeze([
  'PATH', 'HOME', 'USER', 'LOGNAME',
  'TMPDIR', 'TMP', 'TEMP',
  'LANG', 'LANGUAGE', 'LC_ALL', 'LC_COLLATE', 'LC_CTYPE', 'LC_MESSAGES', 'LC_MONETARY', 'LC_NUMERIC', 'LC_TIME', 'TZ',
  'XDG_CONFIG_HOME', 'XDG_CACHE_HOME', 'XDG_DATA_HOME', 'XDG_STATE_HOME', 'XDG_RUNTIME_DIR', 'XDG_CONFIG_DIRS',
  'XDG_DATA_DIRS',
  'HTTP_PROXY', 'http_proxy', 'HTTPS_PROXY', 'https_proxy', 'NO_PROXY', 'no_proxy', 'ALL_PROXY', 'all_proxy',
  'SSL_CERT_FILE', 'SSL_CERT_DIR', 'NODE_EXTRA_CA_CERTS', 'REQUESTS_CA_BUNDLE', 'CURL_CA_BUNDLE',
]);

function scannerEnvironment(env) {
  const minimal = {};
  if (env == null) return minimal;
  for (const name of SCANNER_ENV_ALLOWLIST) {
    if (Object.hasOwn(env, name) && typeof env[name] === 'string') minimal[name] = env[name];
  }
  return minimal;
}

// Only an absolute PATH entry counts: the tool runs inside the lockfile's
// directory, so an empty or relative entry could pick a planted executable.
function findTool(name, env) {
  const value = typeof env?.PATH === 'string' ? env.PATH : '';
  for (const dir of value.split(delimiter)) {
    if (!isAbsolute(dir)) continue;
    const candidate = join(dir, name);
    try {
      if (!statSync(candidate).isFile()) continue;
      accessSync(candidate, FS_CONSTANTS.X_OK);
      return candidate;
    } catch {
      // not here
    }
  }
  return null;
}

async function runTool({ tool, file, args, cwd, env, timeoutMs }) {
  const child = spawn(file, args, {
    cwd, env: scannerEnvironment(env), detached: true, stdio: ['ignore', 'pipe', 'pipe'],
  });
  const chunks = [];
  let size = 0;
  let stderrTail = Buffer.alloc(0);
  let stopped = null;
  let signalStop;
  const stopRequested = new Promise((resolveStop) => { signalStop = resolveStop; });
  const requestStop = (kind) => {
    if (stopped !== null) return;
    stopped = kind;
    signalStop(null);
  };
  child.stdout?.on('data', (chunk) => {
    if (stopped !== null) return;
    size += chunk.length;
    if (size > STDOUT_CAP_BYTES) {
      chunks.length = 0;
      requestStop('overflow');
      return;
    }
    chunks.push(chunk);
  });
  child.stderr?.on('data', (chunk) => {
    stderrTail = Buffer.concat([stderrTail, chunk]);
    if (stderrTail.length > STDERR_TAIL_BYTES) stderrTail = stderrTail.subarray(-STDERR_TAIL_BYTES);
  });
  const closed = new Promise((resolveClose) => {
    child.once('error', (error) => resolveClose({ error }));
    child.once('close', (code, signal) => resolveClose({ code, signal }));
  });
  const timer = setTimeout(() => requestStop('timeout'), timeoutMs);
  const settled = await Promise.race([closed, stopRequested]);
  clearTimeout(timer);
  if (settled !== null) {
    if (settled.error) return { kind: 'spawn-error', error: settled.error };
    return { kind: 'exit', code: settled.code, signal: settled.signal, stdout: Buffer.concat(chunks), stderrTail };
  }
  const converged = await convergeProcessGroup({
    pid: child.pid, killGraceMs: KILL_GRACE_MS, convergenceMs: CONVERGENCE_MS,
  });
  child.stdout?.destroy();
  child.stderr?.destroy();
  if (!converged) throw new Error(`${tool} process group did not converge`);
  return { kind: stopped };
}

function lastLine(bytes) {
  const lines = bytes.toString('utf8').split('\n').map(oneLine).filter((line) => line !== '');
  return (lines.at(-1) ?? '').slice(0, 200);
}

function interpretRun(tool, adapter, run, context, timeoutMs) {
  if (run.kind === 'timeout') return { reason: `${tool} timed out after ${timeoutMs}ms` };
  if (run.kind === 'overflow') return { reason: `${tool} output exceeded 64 MiB` };
  if (run.kind === 'spawn-error') return { reason: `${tool} could not start: ${oneLine(run.error.code ?? run.error.message)}` };
  const exited = () => {
    const line = adapter.quietStderr ? '' : lastLine(run.stderrTail);
    const status = run.code ?? run.signal;
    return { reason: line === '' ? `${tool} exited ${status}` : `${tool} exited ${status}: ${line}` };
  };
  if (!adapter.exits.includes(run.code)) return exited();
  try {
    return { findings: adapter.parse(JSON.parse(run.stdout.toString('utf8')), context) };
  } catch (error) {
    // A tool that says it skipped a dependency did not check the unit.
    if (error instanceof SkippedDependency) return { reason: error.message };
    // Rejected output after an exit that can also mean an error (npm or pnpm
    // exit 1) reports the exit; otherwise the output itself was unparsable.
    return adapter.errorExits.includes(run.code) ? exited() : { reason: `${tool} output unparsable` };
  }
}

// Tool adapters --------------------------------------------------------------

const isObject = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);
const isText = (value) => typeof value === 'string' && value !== '';
const unique = (values) => [...new Set(values)];

function reject(message) {
  throw new Error(`unexpected tool output: ${message}`);
}

class SkippedDependency extends Error {}

const bounded = (value) => oneLine(value).slice(0, 200);

const SEVERITY_WORDS = Object.freeze({
  info: 'low', low: 'low', moderate: 'medium', medium: 'medium', high: 'high', critical: 'critical',
});

// An unknown severity is treated as high so it can never pass silently.
function wordSeverity(value) {
  if (!isText(value)) return { severity: 'high', reportedSeverity: 'unknown' };
  const key = value.toLowerCase();
  return { severity: Object.hasOwn(SEVERITY_WORDS, key) ? SEVERITY_WORDS[key] : 'high', reportedSeverity: value };
}

function cvssSeverity(score) {
  if (!/^\d+(?:\.\d+)?$/.test(score)) return null;
  const value = Number(score);
  // The CVSS bands start at 0.1; a lower score says nothing about severity.
  if (value < 0.1 || value > 10) return null;
  if (value >= 9) return 'critical';
  if (value >= 7) return 'high';
  if (value >= 4) return 'medium';
  return 'low';
}

function osvSeverity(group, members) {
  if (isText(group.max_severity)) {
    const severity = cvssSeverity(group.max_severity);
    if (severity !== null) return { severity, reportedSeverity: group.max_severity };
  }
  const word = members.map((vuln) => vuln?.database_specific?.severity).find(isText);
  return wordSeverity(word);
}

function osvFixed(pkg, members) {
  const candidates = new Set();
  for (const vuln of members) {
    for (const affected of Array.isArray(vuln.affected) ? vuln.affected : []) {
      if (affected?.package?.name !== pkg.name || affected?.package?.ecosystem !== pkg.ecosystem) continue;
      for (const range of Array.isArray(affected.ranges) ? affected.ranges : []) {
        if (range?.type === 'GIT') continue;
        let introduced = null;
        for (const event of Array.isArray(range?.events) ? range.events : []) {
          if (isText(event?.introduced)) {
            introduced = event.introduced;
          } else if (isText(event?.fixed)) {
            if (introduced !== null) {
              const fromStart = introduced === '0' ? 1 : compareVersions(pkg.version, introduced);
              const beforeFix = compareVersions(pkg.version, event.fixed);
              if (fromStart === null || beforeFix === null) return 'none';
              if (fromStart >= 0 && beforeFix < 0) candidates.add(event.fixed);
            }
            introduced = null;
          } else {
            introduced = null;
          }
        }
      }
    }
  }
  return candidates.size === 1 ? [...candidates][0] : 'none';
}

function parseOsv(json) {
  if (!isObject(json) || !Array.isArray(json.results)) reject('osv-scanner results');
  const findings = [];
  for (const result of json.results) {
    if (!isObject(result) || !isObject(result.source)) reject('osv-scanner result source');
    if (result.source.type !== 'lockfile') continue;
    if (!Array.isArray(result.packages)) reject('osv-scanner packages');
    for (const entry of result.packages) {
      const pkg = entry?.package;
      if (!isObject(pkg) || !isText(pkg.name) || !isText(pkg.version)) reject('osv-scanner package');
      if (!Array.isArray(entry.groups) || !Array.isArray(entry.vulnerabilities ?? [])) reject('osv-scanner groups');
      const vulnerabilities = entry.vulnerabilities ?? [];
      for (const group of entry.groups) {
        if (!isObject(group) || !Array.isArray(group.ids) || group.ids.length === 0 || !group.ids.every(isText)) {
          reject('osv-scanner group ids');
        }
        const members = group.ids
          .map((id) => vulnerabilities.find((vuln) => vuln?.id === id))
          .filter(isObject);
        const aliases = unique((Array.isArray(group.aliases) ? group.aliases : [])
          .filter((alias) => isText(alias) && !group.ids.includes(alias)))
          .sort(byteOrder);
        findings.push({
          package: pkg.name,
          version: pkg.version,
          advisory: group.ids[0],
          aliases,
          ...osvSeverity(group, members),
          fixed: osvFixed(pkg, members),
        });
      }
    }
  }
  return findings;
}

const GHSA = /GHSA-[0-9a-z]{4}-[0-9a-z]{4}-[0-9a-z]{4}/;

// The GHSA id in the advisory url, else the npm advisory number.
function npmAdvisory(via) {
  const ghsa = isText(via.url) ? GHSA.exec(via.url)?.[0] : undefined;
  if (ghsa !== undefined) return ghsa;
  if (Number.isSafeInteger(via.source) && via.source >= 0) return `npm-${via.source}`;
  return reject('npm audit advisory without a GHSA id or source');
}

// npm reports no installed version; it comes from the audited lockfile.
function parseNpmAudit(json, context) {
  if (!isObject(json) || !isObject(json.vulnerabilities) || 'error' in json || 'message' in json) {
    reject('npm audit report');
  }
  let installed = null;
  const findings = [];
  for (const [key, entry] of Object.entries(json.vulnerabilities)) {
    if (!isObject(entry) || !Array.isArray(entry.via)) reject('npm audit vulnerability');
    for (const via of entry.via) {
      if (typeof via === 'string') continue;
      if (!isObject(via)) reject('npm audit advisory');
      const advisory = npmAdvisory(via);
      installed ??= JSON.parse(context.lockfileText()).packages;
      const versions = unique((Array.isArray(entry.nodes) ? entry.nodes : [])
        .map((node) => (isObject(installed) ? installed[node]?.version : undefined)));
      if (versions.length === 0 || !versions.every(isText)) reject('npm audit node without an installed version');
      for (const version of versions) {
        findings.push({
          package: isText(via.name) ? via.name : key,
          version,
          advisory,
          aliases: [],
          ...wordSeverity(via.severity),
          fixed: fixedFromRange(via.range, version, 'npm'),
        });
      }
    }
  }
  return findings;
}

function parsePnpmAudit(json) {
  if (!isObject(json) || !isObject(json.advisories)) reject('pnpm audit report');
  const findings = [];
  for (const [id, advisory] of Object.entries(json.advisories)) {
    if (!isObject(advisory) || !isText(advisory.module_name) || !Array.isArray(advisory.findings)) {
      reject('pnpm audit advisory');
    }
    const versions = unique(advisory.findings.map((finding) => finding?.version));
    if (versions.length === 0 || !versions.every(isText)) reject('pnpm audit advisory without a finding version');
    const patched = typeof advisory.patched_versions === 'string'
      ? /^>=([0-9][0-9A-Za-z.+-]*)$/.exec(advisory.patched_versions)
      : null;
    for (const version of versions) {
      findings.push({
        package: advisory.module_name,
        version,
        advisory: isText(advisory.github_advisory_id) ? advisory.github_advisory_id : `npm-${id}`,
        aliases: [],
        ...wordSeverity(advisory.severity),
        fixed: patched?.[1] ?? 'none',
      });
    }
  }
  return findings;
}

function composerAdvisory(advisory) {
  const sources = Array.isArray(advisory.sources) ? advisory.sources : [];
  const ghsa = sources.map((source) => source?.remoteId).find((id) => isText(id) && id.startsWith('GHSA-'));
  return ghsa ?? advisory.advisoryId;
}

// `advisories` is an object keyed by package when there are findings and an
// empty array when clean. composer reports no installed version; it comes from
// the audited composer.lock.
function parseComposerAudit(json, context) {
  if (!isObject(json) || !Object.hasOwn(json, 'advisories')) reject('composer audit report');
  const { advisories } = json;
  if (Array.isArray(advisories)) {
    if (advisories.length !== 0) reject('composer audit advisories list');
    return [];
  }
  if (!isObject(advisories)) reject('composer audit advisories');
  let installed = null;
  const findings = [];
  for (const [key, list] of Object.entries(advisories)) {
    if (!Array.isArray(list)) reject('composer audit package advisories');
    for (const advisory of list) {
      if (!isObject(advisory) || !isText(advisory.advisoryId)) reject('composer audit advisory');
      const name = isText(advisory.packageName) ? advisory.packageName : key;
      installed ??= composerLockInventory(context.lockfileText()) ?? new Map();
      const versions = installed.get(name);
      if (versions === undefined) reject('composer audit package without an installed version');
      const id = composerAdvisory(advisory);
      const aliases = unique([advisory.cve, advisory.advisoryId].filter((alias) => isText(alias) && alias !== id))
        .sort(byteOrder);
      for (const version of versions) {
        findings.push({
          package: name,
          version,
          advisory: id,
          aliases,
          ...wordSeverity(advisory.severity),
          fixed: fixedFromRange(advisory.affectedVersions, version, 'composer'),
        });
      }
    }
  }
  return findings;
}

// The smallest fix version above the installed one; a version that does not
// compare means no fixed version can be claimed.
function smallestFixAbove(fixVersions, installed) {
  let best = null;
  for (const candidate of fixVersions) {
    const order = compareVersions(candidate, installed);
    if (order === null) return 'none';
    if (order > 0 && (best === null || compareVersions(candidate, best) < 0)) best = candidate;
  }
  return best ?? 'none';
}

const textList = (value) => (Array.isArray(value) ? value.filter(isText) : []);

// One Python advisory: neither uv nor pip-audit reports a severity.
function pythonFinding(name, version, { advisory, names, fixVersions }) {
  return {
    package: name,
    version,
    advisory,
    aliases: [...names].filter((alias) => alias !== advisory).sort(byteOrder),
    ...wordSeverity(undefined),
    fixed: smallestFixAbove(fixVersions, version),
  };
}

// Entries of one name@version whose `{ id } ∪ aliases` sets intersect, even
// through a third entry, are one advisory: the GHSA id when one is among the
// entry ids, else the first entry id.
function mergeAliased(entries) {
  let groups = [];
  entries.forEach((entry, index) => {
    const names = new Set([entry.id, ...entry.aliases]);
    const matching = groups.filter((group) => [...group.names].some((alias) => names.has(alias)));
    groups = [
      ...groups.filter((group) => !matching.includes(group)),
      {
        members: [...matching.flatMap((group) => group.members), { index, id: entry.id }],
        names: new Set([...matching.flatMap((group) => [...group.names]), ...names]),
        fixVersions: [...matching.flatMap((group) => group.fixVersions), ...entry.fixVersions],
      },
    ];
  });
  return groups.map(({ members, names, fixVersions }) => {
    const ids = members.sort((a, b) => a.index - b.index).map(({ id }) => id);
    return { advisory: ids.find((id) => id.startsWith('GHSA-')) ?? ids[0], names, fixVersions };
  });
}

function parseUvAudit(json) {
  if (!isObject(json) || !Array.isArray(json.vulnerabilities)) reject('uv audit report');
  const packages = new Map();
  for (const entry of json.vulnerabilities) {
    const dependency = isObject(entry) ? entry.dependency : null;
    if (!isObject(dependency) || !isText(dependency.name) || !isText(dependency.version) || !isText(entry.id)) {
      reject('uv audit vulnerability');
    }
    const key = `${dependency.name}\0${dependency.version}`;
    if (!packages.has(key)) packages.set(key, { name: dependency.name, version: dependency.version, entries: [] });
    packages.get(key).entries.push({
      id: entry.id, aliases: textList(entry.aliases), fixVersions: textList(entry.fix_versions),
    });
  }
  return [...packages.values()].flatMap(({ name, version, entries }) => (
    mergeAliased(entries).map((advisory) => pythonFinding(name, version, advisory))
  ));
}

// The same id can appear twice in one package: one advisory per id. A
// dependency pip-audit skipped leaves the unit unchecked.
function parsePipAudit(json) {
  if (!isObject(json) || !Array.isArray(json.dependencies)) reject('pip-audit report');
  const findings = [];
  let skipped = null;
  for (const dependency of json.dependencies) {
    if (!isObject(dependency) || !isText(dependency.name)) reject('pip-audit dependency');
    if (Object.hasOwn(dependency, 'skip_reason')) {
      if (!isText(dependency.skip_reason)) reject('pip-audit skip reason');
      skipped ??= `pip-audit skipped ${bounded(dependency.name)}: ${bounded(dependency.skip_reason)}`;
      continue;
    }
    if (!isText(dependency.version) || !Array.isArray(dependency.vulns)) reject('pip-audit dependency');
    const advisories = new Map();
    for (const vuln of dependency.vulns) {
      if (!isObject(vuln) || !isText(vuln.id)) reject('pip-audit vulnerability');
      if (!advisories.has(vuln.id)) {
        advisories.set(vuln.id, { advisory: vuln.id, names: new Set([vuln.id]), fixVersions: [] });
      }
      const advisory = advisories.get(vuln.id);
      for (const alias of textList(vuln.aliases)) advisory.names.add(alias);
      advisory.fixVersions.push(...textList(vuln.fix_versions));
    }
    for (const advisory of advisories.values()) {
      findings.push(pythonFinding(dependency.name, dependency.version, advisory));
    }
  }
  if (skipped !== null) throw new SkippedDependency(skipped);
  return findings;
}

// `--no-call-analysis=all` because call analysis can run build scripts;
// `--ignore-pnpmfile` stops `.pnpmfile.cjs` hooks from running;
// `--pm-on-fail=ignore` stops pnpm from downloading and running the version
// the branch's `packageManager` field names; composer's `--no-plugins` stops
// installed Composer plugins from loading and `--no-scripts` stops
// `composer.json` scripts (`init`, `pre-command-run`) from running, which
// composer otherwise does on every command, `audit` included; pip-audit's
// `--no-deps --disable-pip` audits only the pinned lines and installs
// nothing, and a fresh `--cache-dir` stops a warm cache from hiding a network
// failure. `exits` are the codes whose output is read; `errorExits` are those
// that can also mean the tool failed; `quietStderr` leaves out of the reason a
// stderr that always carries a notice; `cacheDir` asks for a fresh temporary
// directory per run.
const TOOL_ADAPTERS = Object.freeze({
  'osv-scanner': Object.freeze({
    args: (lockfile) => ['scan', 'source', '--format', 'json', '--no-resolve', '--no-call-analysis=all', '-L', lockfile],
    exits: Object.freeze([0, 1]),
    errorExits: Object.freeze([]),
    parse: parseOsv,
  }),
  npm: Object.freeze({
    args: () => ['audit', '--json'], exits: Object.freeze([0, 1]), errorExits: Object.freeze([1]), parse: parseNpmAudit,
  }),
  pnpm: Object.freeze({
    args: () => ['audit', '--json', '--ignore-pnpmfile', '--pm-on-fail=ignore'],
    exits: Object.freeze([0, 1]),
    errorExits: Object.freeze([1]),
    parse: parsePnpmAudit,
  }),
  composer: Object.freeze({
    args: () => ['audit', '--format=json', '--locked', '--no-plugins', '--no-scripts', '--no-interaction'],
    exits: Object.freeze([0, 1]),
    errorExits: Object.freeze([1]),
    quietStderr: true,
    parse: parseComposerAudit,
  }),
  uv: Object.freeze({
    args: () => ['audit', '--output-format', 'json', '--frozen'],
    exits: Object.freeze([0, 1]),
    errorExits: Object.freeze([1]),
    quietStderr: true,
    parse: parseUvAudit,
  }),
  'pip-audit': Object.freeze({
    args: (requirements, { cacheDir }) => [
      '-r', requirements, '--format', 'json', '--no-deps', '--disable-pip', '--cache-dir', cacheDir,
    ],
    exits: Object.freeze([0, 1]),
    errorExits: Object.freeze([1]),
    cacheDir: true,
    parse: parsePipAudit,
  }),
});

// Inventories and classification -------------------------------------------

// Python names compare lowercased with `_` and `.` turned into `-`.
const pythonName = (name) => name.toLowerCase().replace(/[_.]/g, '-');
const NAME_KEYS = Object.freeze({ python: pythonName });
const nameKey = (ecosystem, name) => (Object.hasOwn(NAME_KEYS, ecosystem) ? NAME_KEYS[ecosystem](name) : name);

function addVersion(inventory, name, version) {
  if (!inventory.has(name)) inventory.set(name, new Set());
  inventory.get(name).add(version);
}

function packageLockInventory(text) {
  let lock;
  try {
    lock = JSON.parse(text);
  } catch {
    return null;
  }
  if (!isObject(lock) || ![2, 3].includes(lock.lockfileVersion) || !isObject(lock.packages)) return null;
  const inventory = new Map();
  for (const [key, entry] of Object.entries(lock.packages)) {
    if (key === '' || !isObject(entry) || entry.link === true || !isText(entry.version)) continue;
    const at = key.lastIndexOf('node_modules/');
    // A key without node_modules/ is a workspace source folder, not an install.
    if (at === -1) continue;
    addVersion(inventory, key.slice(at + 'node_modules/'.length), entry.version);
  }
  return inventory;
}

const PNPM_PACKAGE_KEY = /^ {2}(?:'([^']+)'|"([^"]+)"|([^\s'"#][^:]*)):(?:\s.*)?$/;

function pnpmLockInventory(text) {
  const lines = text.split(/\r?\n/);
  const versionLine = lines.find((line) => line.startsWith('lockfileVersion:'));
  if (versionLine === undefined) return null;
  const version = versionLine.slice('lockfileVersion:'.length).trim();
  if (!version.startsWith("'9") && !version.startsWith("'6")) return null;
  const inventory = new Map();
  const start = lines.findIndex((line) => line.trimEnd() === 'packages:');
  if (start === -1) return inventory;
  for (const line of lines.slice(start + 1)) {
    if (line.trim() === '') continue;
    if (!line.startsWith(' ')) break;
    const match = PNPM_PACKAGE_KEY.exec(line);
    if (match === null) continue;
    let key = match[1] ?? match[2] ?? match[3];
    if (key.startsWith('/')) key = key.slice(1);
    const peers = key.indexOf('(');
    if (peers !== -1) key = key.slice(0, peers);
    const at = key.lastIndexOf('@');
    if (at <= 0) continue;
    addVersion(inventory, key.slice(0, at), key.slice(at + 1));
  }
  return inventory;
}

function composerLockInventory(text) {
  let lock;
  try {
    lock = JSON.parse(text);
  } catch {
    return null;
  }
  if (!isObject(lock) || !Array.isArray(lock.packages)) return null;
  const dev = lock['packages-dev'] ?? [];
  if (!Array.isArray(dev)) return null;
  const inventory = new Map();
  for (const entry of [...lock.packages, ...dev]) {
    if (!isObject(entry) || !isText(entry.name) || !isText(entry.version)) continue;
    addVersion(inventory, entry.name, entry.version);
  }
  return inventory;
}

const UV_FIELD = /^(name|version) = "([^"\\]*)"\s*$/;
const UV_LOCK_VERSION = /^version = \d+\s*$/;

// Each `[[package]]` block's top-level name and version lines; any table
// header ends the block. A file without the top-level `version = N` line
// before its first table is not a uv.lock: null (unknown).
function uvLockInventory(text) {
  const lines = text.split(/\r?\n/);
  const firstTable = lines.findIndex((line) => line.startsWith('['));
  const topLevel = firstTable === -1 ? lines : lines.slice(0, firstTable);
  if (!topLevel.some((line) => UV_LOCK_VERSION.test(line))) return null;
  const inventory = new Map();
  let block = null;
  const close = () => {
    if (block?.name !== undefined && block.version !== undefined) {
      addVersion(inventory, pythonName(block.name), block.version);
    }
    block = null;
  };
  for (const line of lines) {
    if (line.startsWith('[')) {
      close();
      if (line.trimEnd() === '[[package]]') block = {};
      continue;
    }
    const match = block === null ? null : UV_FIELD.exec(line);
    if (match !== null) block[match[1]] ??= match[2];
  }
  close();
  return inventory;
}

// `name==version` or `name[extra]==version`; the version ends at whitespace, an
// environment marker, a comment or a line continuation.
const REQUIREMENT_PIN = /^([A-Za-z0-9][A-Za-z0-9._-]*)\s*(?:\[[^\]]*\])?\s*==(?!=)\s*([^\s;#\\]+)/;

// Comments, options and `--hash` continuation lines pin nothing.
function requirementsInventory(text) {
  const inventory = new Map();
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trim();
    if (line === '' || line.startsWith('#') || line.startsWith('-')) continue;
    const match = REQUIREMENT_PIN.exec(line);
    if (match !== null) addVersion(inventory, pythonName(match[1]), match[2]);
  }
  return inventory;
}

// Keyed like DEPENDENCY_FILES.
const INVENTORY_READERS = Object.freeze({
  'package-lock.json': packageLockInventory,
  'pnpm-lock.yaml': pnpmLockInventory,
  'composer.lock': composerLockInventory,
  'uv.lock': uvLockInventory,
  [REQUIREMENTS_KEY]: requirementsInventory,
});

// The file's bytes at the base, or null when it is absent there.
function baseBlob(root, baseSha, path) {
  const records = nulPaths(git(root, ['--literal-pathspecs', 'ls-tree', '-z', '--full-tree', baseSha, '--', path]));
  const record = records.find((line) => line.slice(line.indexOf('\t') + 1) === path);
  if (record === undefined) return null;
  const [, type, oid] = record.slice(0, record.indexOf('\t')).split(' ');
  if (type !== 'blob') return null;
  return git(root, ['cat-file', 'blob', oid]);
}

// Absent at the base is an empty inventory; unreadable is null (unknown).
function baseInventory(root, baseSha, path) {
  const blob = baseBlob(root, baseSha, path);
  return blob === null ? new Map() : INVENTORY_READERS[dependencyKey(path)](blob.toString('utf8'));
}

function changeOf(inventory, name, version) {
  if (inventory === null) return 'unknown';
  const versions = inventory.get(name);
  if (versions === undefined) return 'added';
  return versions.has(version) ? 'pre-existing' : 'updated';
}

function categoryOf({ change, severity, fixed }) {
  const serious = severity === 'high' || severity === 'critical';
  if (serious && (change === 'added' || change === 'updated') && fixed !== 'none') return 'blocking';
  if (serious && change !== 'pre-existing') return 'human-decision';
  return 'report';
}

const findingOrder = (a, b) => byteOrder(a.file, b.file)
  || byteOrder(a.package, b.package)
  || byteOrder(a.version, b.version)
  || byteOrder(a.advisory, b.advisory);

async function runAdapter({ tool, file, lockfile, cwd, env, timeoutMs, context }) {
  const adapter = TOOL_ADAPTERS[tool];
  const cacheDir = adapter.cacheDir ? mkdtempSync(join(resolve(tmpdir()), 'steepy-pip-audit-cache-')) : null;
  let run;
  try {
    run = await runTool({ tool, file, args: adapter.args(lockfile, { cacheDir }), cwd, env, timeoutMs });
  } finally {
    if (cacheDir !== null) rmSync(cacheDir, { recursive: true, force: true });
  }
  return interpretRun(tool, adapter, run, context, timeoutMs);
}

// A lockfile with no inventory reader: the same tool scans a copy of the base
// file. A head finding whose name@version the base scan also reported is
// pre-existing; otherwise it is added when the file is absent at the base and
// updated when it existed. A failed base run leaves every change unknown.
async function baseScanChange(root, baseSha, unit, run) {
  const blob = baseBlob(root, baseSha, unit.file);
  if (blob === null) return () => 'added';
  const lockfile = basename(unit.file);
  const dir = mkdtempSync(join(resolve(tmpdir()), 'steepy-dependency-base-'));
  let outcome;
  try {
    writeFileSync(join(dir, lockfile), blob, { flag: 'wx', mode: 0o600 });
    outcome = await runAdapter({ ...run, lockfile, cwd: dir, context: { lockfileText: () => blob.toString('utf8') } });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
  if (outcome.reason !== undefined) return () => 'unknown';
  const reported = new Set(outcome.findings.map(({ package: name, version }) => `${name}\0${version}`));
  return (name, version) => (reported.has(`${name}\0${version}`) ? 'pre-existing' : 'updated');
}

async function baseChange(root, baseSha, unit, run) {
  if (!Object.hasOwn(INVENTORY_READERS, dependencyKey(unit.file))) return baseScanChange(root, baseSha, unit, run);
  const inventory = baseInventory(root, baseSha, unit.file);
  return (name, version) => changeOf(inventory, nameKey(unit.ecosystem, name), version);
}

async function checkUnit(root, baseSha, unit, { env, timeoutMs, platform }) {
  const record = (status, tool, reason) => ({ ecosystem: unit.ecosystem, file: unit.file, status, tool, reason });
  // On an unsupported platform every unit, tool-less ones included, gets the platform reason.
  if (!processGroupsSupported(platform)) return { unit: record('not-verified', null, UNSUPPORTED_PLATFORM), findings: [] };
  if (unit.kind !== 'lockfile') return { unit: record('not-verified', null, unit.reason), findings: [] };
  const lockfile = basename(unit.file);
  const cwd = joinPosix(root, dirname(unit.file));
  const context = { lockfileText: () => readFileSync(joinPosix(root, unit.file), 'utf8') };
  const reasons = [];
  for (const tool of unit.tools) {
    const file = findTool(tool, env);
    if (file === null) {
      reasons.push(`${tool} missing`);
      continue;
    }
    const outcome = await runAdapter({ tool, file, lockfile, cwd, env, timeoutMs, context });
    if (outcome.reason !== undefined) {
      reasons.push(outcome.reason);
      continue;
    }
    // Project mode has no base: a finding is reported without change or category.
    if (baseSha === null) {
      const findings = outcome.findings.map((found) => ({ file: unit.file, tool, ...found }));
      return { unit: record('verified', tool, null), findings };
    }
    const changeFor = outcome.findings.length > 0
      ? await baseChange(root, baseSha, unit, { tool, file, env, timeoutMs })
      : null;
    const findings = outcome.findings.map((found) => {
      const finding = { file: unit.file, tool, ...found, change: changeFor(found.package, found.version) };
      return { ...finding, category: categoryOf(finding) };
    });
    return { unit: record('verified', tool, null), findings };
  }
  return { unit: record('not-verified', null, reasons.join('; ')), findings: [] };
}

function assertTimeoutMs(timeoutMs) {
  assertTimingMs('timeoutMs', timeoutMs);
  if (timeoutMs > MAX_TIMER_MS) throw new TypeError(`timeoutMs must be at most ${MAX_TIMER_MS}`);
}

export async function scanDependencies({
  repoRoot,
  base,
  env = process.env,
  timeoutMs = DEFAULT_TIMEOUT_MS,
  platform = process.platform,
} = {}) {
  assertTimeoutMs(timeoutMs);
  const root = repositoryRoot(repoRoot);
  const baseSha = resolveBase(root, base);
  const present = dependencyFilesAt(root);
  const changed = changedDependencyFiles(root, baseSha);
  const report = {
    version: 1,
    base: baseSha,
    head: 'working tree',
    sourceSnapshot: sourceSnapshot(root),
    dependencyFilesDigest: digestFiles(root, present),
    dependencyChanged: changed.length > 0,
    units: [],
    findings: [],
  };
  for (const unit of groupUnits(changed, present)) {
    const checked = await checkUnit(root, baseSha, unit, { env, timeoutMs, platform });
    report.units.push(checked.unit);
    report.findings.push(...checked.findings);
  }
  report.findings.sort(findingOrder);
  return report;
}

// Install hints per tool. steepy-apex never installs anything itself.
const TOOL_INSTALL_HINTS = Object.freeze({
  'osv-scanner': Object.freeze(['brew install osv-scanner', 'https://github.com/google/osv-scanner']),
  npm: Object.freeze(['install Node.js, which includes npm']),
  pnpm: Object.freeze(['npm install -g pnpm']),
  composer: Object.freeze(['brew install composer']),
  uv: Object.freeze(['brew install uv']),
  'pip-audit': Object.freeze(['uv tool install pip-audit', 'pipx install pip-audit']),
});
const ADD_LOCKFILE = 'add a lockfile';

// A manifest needs a lockfile; a lockfile needs one of its tools.
const installHints = (unit) => (unit.kind === 'manifest'
  ? [ADD_LOCKFILE]
  : unit.tools.flatMap((tool) => TOOL_INSTALL_HINTS[tool] ?? []));

// A repository-relative path that limits a project scan: no control
// character, not absolute, and no empty, `.` or `..` segment. One trailing
// `/` is dropped.
function projectPath(value) {
  const invalid = () => new Error(`invalid project path '${oneLine(value)}'`);
  if (typeof value !== 'string' || value === '' || /[\x00-\x1F\x7F]/.test(value) || isAbsolute(value)) throw invalid();
  const path = value.endsWith('/') ? value.slice(0, -1) : value;
  if (path.split('/').some((segment) => segment === '' || segment === '.' || segment === '..')) throw invalid();
  return path;
}

// Every tracked dependency file in the working tree, or under `path`, with no
// base: the `security` command's whole-project lookup. A unit no tool could
// check carries its install hints.
export async function scanProject({
  repoRoot,
  path = null,
  env = process.env,
  timeoutMs = DEFAULT_TIMEOUT_MS,
  platform = process.platform,
} = {}) {
  assertTimeoutMs(timeoutMs);
  const root = repositoryRoot(repoRoot);
  const scope = path === null ? null : projectPath(path);
  const present = dependencyFilesAt(root, { untracked: false })
    .filter((file) => scope === null || file === scope || file.startsWith(`${scope}/`));
  const report = {
    version: 1,
    mode: 'project',
    scope: scope ?? 'whole project',
    head: 'working tree',
    sourceSnapshot: sourceSnapshot(root),
    dependencyFilesDigest: digestFiles(root, present),
    units: [],
    findings: [],
  };
  for (const unit of groupUnits(present, present)) {
    const checked = await checkUnit(root, null, unit, { env, timeoutMs, platform });
    report.units.push(checked.unit.status === 'verified' ? checked.unit : { ...checked.unit, install: installHints(unit) });
    report.findings.push(...checked.findings);
  }
  report.findings.sort(findingOrder);
  return report;
}

// Artifact -------------------------------------------------------------------

const SHA_PATTERN = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/;
const DIGEST_PATTERN = /^[0-9a-f]{64}$/;
const UNAVAILABLE_PATTERN = /^unavailable \([^\x00-\x1F\x7F]+\)$/;
const NO_CHANGE_LINE = 'No dependency manifest or lockfile changed between the base and the working tree.';
const NOTHING_IN_SCOPE_LINE = 'No dependency manifest or lockfile in scope.';
const CELL_LIMIT = 200;
const ARTIFACT_OPTIONS = Object.freeze({ expect: 'work-output', family: 'dependency-scan' });
const PROJECT_ARTIFACT_OPTIONS = Object.freeze({ expect: 'work-output', family: 'security-dependency-scan' });

// Every value in a table cell came from a tool, Git or a filename: keep it on
// one line, bounded, and unable to open a new table column.
function cell(value) {
  if (value === null || value === undefined) return '—';
  const text = Array.from(oneLine(value)).slice(0, CELL_LIMIT).join('');
  return text === '' ? '—' : text.replace(/\|/g, '\\|');
}

function codeCell(value) {
  const text = cell(value);
  const longest = Math.max(0, ...(text.match(/`+/g) ?? []).map((run) => run.length));
  if (longest === 0) return `\`${text}\``;
  const fence = '`'.repeat(longest + 1);
  return `${fence} ${text} ${fence}`;
}

function assertSnapshotAndDigest(report) {
  if (!DIGEST_PATTERN.test(report.sourceSnapshot) && !UNAVAILABLE_PATTERN.test(report.sourceSnapshot)) {
    throw new Error('dependency scan report source snapshot must be a digest or unavailable (<reason>)');
  }
  if (!DIGEST_PATTERN.test(report.dependencyFilesDigest)) {
    throw new Error('dependency scan report dependency files digest must be a SHA-256 digest');
  }
}

function assertReportHeader(report) {
  if (!isObject(report)) throw new Error('dependency scan report must be an object');
  if (!SHA_PATTERN.test(report.base)) throw new Error('dependency scan report base must be a full commit sha');
  assertSnapshotAndDigest(report);
  if (typeof report.dependencyChanged !== 'boolean') throw new Error('dependency scan report change must be boolean');
}

function assertProjectReportHeader(report) {
  if (!isObject(report)) throw new Error('dependency scan report must be an object');
  if (report.mode !== 'project') throw new Error('dependency scan report mode must be project');
  assertSnapshotAndDigest(report);
}

// The units table both modes share, in canonical order.
function unitTable(units) {
  const sorted = [...units].sort((a, b) => byteOrder(a.file, b.file) || byteOrder(a.ecosystem, b.ecosystem));
  return [
    '| Ecosystem | File | Tool | Status | Reason |',
    '|---|---|---|---|---|',
    ...sorted.map((unit) => {
      const status = unit.status === 'verified' ? 'verified' : 'not verified';
      return `| ${cell(unit.ecosystem)} | ${codeCell(unit.file)} | ${cell(unit.tool)} | ${status} | ${cell(unit.reason)} |`;
    }),
  ];
}

export function renderDependencyScan(report) {
  assertReportHeader(report);
  const lines = [
    '# Dependency scan',
    '',
    `- **Base:** ${report.base}`,
    '- **Head:** working tree',
    `- **Source snapshot:** ${report.sourceSnapshot}`,
    `- **Dependency files digest:** ${report.dependencyFilesDigest}`,
    `- **Dependency change:** ${report.dependencyChanged ? 'yes' : 'no'}`,
    '',
    '## Ecosystems',
    '',
  ];
  if (!report.dependencyChanged) {
    lines.push(NO_CHANGE_LINE);
  } else if (report.units.length === 0) {
    lines.push('- none');
  } else {
    lines.push(...unitTable(report.units));
  }
  lines.push('', '## Findings', '');
  const findings = [...report.findings].sort(findingOrder);
  if (findings.length === 0) {
    lines.push('- none');
  } else {
    lines.push(
      '| Package | Version | Change | Advisory | Aliases | Severity | Reported severity | Fixed | Category | File | Tool |',
      '|---|---|---|---|---|---|---|---|---|---|---|',
    );
    for (const finding of findings) {
      lines.push(`| ${[
        cell(finding.package),
        cell(finding.version),
        cell(finding.change),
        cell(finding.advisory),
        cell(finding.aliases.join(', ')),
        cell(finding.severity),
        cell(finding.reportedSeverity),
        cell(finding.fixed),
        cell(finding.category),
        codeCell(finding.file),
        cell(finding.tool),
      ].join(' | ')} |`);
    }
  }
  return `${lines.join('\n')}\n`;
}

// A project scan has no base, so its findings have no change or category.
export function renderProjectDependencyScan(report) {
  assertProjectReportHeader(report);
  const lines = [
    '# Dependency scan',
    '',
    `- **Scope:** ${report.scope === 'whole project' ? 'whole project' : codeCell(report.scope)}`,
    '- **Head:** working tree',
    `- **Source snapshot:** ${report.sourceSnapshot}`,
    `- **Dependency files digest:** ${report.dependencyFilesDigest}`,
    '',
    '## Ecosystems',
    '',
    ...(report.units.length === 0 ? [NOTHING_IN_SCOPE_LINE] : unitTable(report.units)),
    '',
    '## Findings',
    '',
  ];
  const findings = [...report.findings].sort(findingOrder);
  if (findings.length === 0) {
    lines.push('- none');
  } else {
    lines.push(
      '| Package | Version | Advisory | Aliases | Severity | Reported severity | Fixed | File | Tool |',
      '|---|---|---|---|---|---|---|---|---|',
    );
    for (const finding of findings) {
      lines.push(`| ${[
        cell(finding.package),
        cell(finding.version),
        cell(finding.advisory),
        cell(finding.aliases.join(', ')),
        cell(finding.severity),
        cell(finding.reportedSeverity),
        cell(finding.fixed),
        codeCell(finding.file),
        cell(finding.tool),
      ].join(' | ')} |`);
    }
  }
  return `${lines.join('\n')}\n`;
}

// A project report goes only to a security run, a branch report only to a task run.
export function writeDependencyScanArtifact(repoRoot, outputPath, report) {
  const project = report?.mode === 'project';
  const options = project ? PROJECT_ARTIFACT_OPTIONS : ARTIFACT_OPTIONS;
  const { path } = parseWorkPath(outputPath, options.expect, options.family);
  const content = project ? renderProjectDependencyScan(report) : renderDependencyScan(report);
  mkdirWorkPath(repoRoot, path, options);
  return writeWorkPath(repoRoot, path, content, options);
}

const HEADER_FIELDS = Object.freeze([
  ['base', 'Base', (value) => (SHA_PATTERN.test(value) ? value : undefined)],
  ['head', 'Head', (value) => (value === 'working tree' ? value : undefined)],
  ['sourceSnapshot', 'Source snapshot', (value) => (
    DIGEST_PATTERN.test(value) || UNAVAILABLE_PATTERN.test(value) ? value : undefined
  )],
  ['dependencyFilesDigest', 'Dependency files digest', (value) => (DIGEST_PATTERN.test(value) ? value : undefined)],
  ['dependencyChanged', 'Dependency change', (value) => (value === 'yes' ? true : value === 'no' ? false : undefined)],
]);

export function parseDependencyScanArtifact(text) {
  if (typeof text !== 'string') throw new Error('dependency scan artifact must be text');
  const lines = text.split('\n');
  if (lines[0] !== '# Dependency scan') throw new Error('dependency scan artifact: missing title');
  const end = lines.findIndex((line) => line.startsWith('## '));
  const headerLines = lines.slice(1, end === -1 ? undefined : end);
  const header = {};
  for (const [key, label, read] of HEADER_FIELDS) {
    const prefix = `- **${label}:** `;
    const matches = headerLines.filter((line) => line.startsWith(prefix));
    if (matches.length !== 1) throw new Error(`dependency scan artifact: expected one ${label} line`);
    const value = read(matches[0].slice(prefix.length));
    if (value === undefined) throw new Error(`dependency scan artifact: malformed ${label} line`);
    header[key] = value;
  }
  return header;
}

// Preflight ------------------------------------------------------------------

// Lists what a scan could check right now. It runs no tool and makes no
// network call: availability is a PATH lookup only.
export function preflightDependencies({ repoRoot, env = process.env } = {}) {
  const root = repositoryRoot(repoRoot);
  const present = dependencyFilesAt(root);
  const units = groupUnits(present, present).map((unit) => {
    const available = unit.tools.filter((tool) => findTool(tool, env) !== null);
    return {
      unit,
      receipt: {
        ecosystem: unit.ecosystem,
        file: unit.file,
        tools: [...unit.tools],
        available,
        covered: available.length > 0,
      },
    };
  });
  const hints = new Map();
  for (const { unit, receipt } of units) {
    if (receipt.covered) continue;
    hints.set(unit.ecosystem, [...(hints.get(unit.ecosystem) ?? []), ...installHints(unit)]);
  }
  const ordered = (install) => [
    ...unique(install.filter((hint) => hint !== ADD_LOCKFILE)),
    ...(install.includes(ADD_LOCKFILE) ? [ADD_LOCKFILE] : []),
  ];
  return {
    version: 1,
    mode: 'preflight',
    units: units.map(({ receipt }) => receipt),
    allCovered: units.every(({ receipt }) => receipt.covered),
    suggestions: [...hints.keys()].sort(byteOrder).map((ecosystem) => ({
      ecosystem,
      install: ordered(hints.get(ecosystem)),
    })),
  };
}

// CLI ----------------------------------------------------------------------------

const USAGE = 'usage: dependency-scan.mjs scan --repo-root <root> --base <ref> --output <work-path> '
  + '[--timeout-ms <n>] | dependency-scan.mjs project --repo-root <root> --output <work-path> '
  + '[--path <repo-path>] [--timeout-ms <n>] | dependency-scan.mjs preflight --repo-root <root>';
const RECEIPT_COUNTS = Object.freeze({ blocking: 'blocking', 'human-decision': 'humanDecision', report: 'report' });

class UsageError extends Error {}

function readTimeoutMs(value) {
  if (value === undefined) return DEFAULT_TIMEOUT_MS;
  const timeoutMs = /^\d+$/.test(value) ? Number(value) : Number.NaN;
  try {
    assertTimeoutMs(timeoutMs);
  } catch (error) {
    throw new UsageError(`--timeout-ms: ${error.message}`);
  }
  return timeoutMs;
}

function parseCli(argv) {
  let parsed;
  try {
    parsed = parseArgs({
      args: argv,
      options: {
        'repo-root': { type: 'string' },
        base: { type: 'string' },
        output: { type: 'string' },
        path: { type: 'string' },
        'timeout-ms': { type: 'string' },
      },
      allowPositionals: true,
      strict: true,
    });
  } catch (error) {
    throw new UsageError(`${error.message}; ${USAGE}`);
  }
  const { values, positionals } = parsed;
  if (positionals.length !== 1) throw new UsageError(USAGE);
  const [mode] = positionals;
  if (!values['repo-root']) throw new UsageError(`--repo-root is required; ${USAGE}`);
  if (mode === 'preflight') {
    if (values.base !== undefined || values.output !== undefined || values['timeout-ms'] !== undefined
      || values.path !== undefined) {
      throw new UsageError(`preflight takes only --repo-root; ${USAGE}`);
    }
    return { mode, repoRoot: values['repo-root'] };
  }
  if (mode === 'project') {
    if (values.base !== undefined) throw new UsageError(`project takes no --base; ${USAGE}`);
    if (!values.output) throw new UsageError(`project needs --output; ${USAGE}`);
    let path = null;
    if (values.path !== undefined) {
      try {
        path = projectPath(values.path);
      } catch (error) {
        throw new UsageError(`--path: ${error.message}`);
      }
    }
    const timeoutMs = readTimeoutMs(values['timeout-ms']);
    return { mode, repoRoot: values['repo-root'], output: values.output, path, timeoutMs };
  }
  if (mode !== 'scan') throw new UsageError(`unknown mode '${mode}'; ${USAGE}`);
  if (!values.base || !values.output) throw new UsageError(`scan needs --base and --output; ${USAGE}`);
  if (values.path !== undefined) throw new UsageError(`scan takes no --path; ${USAGE}`);
  const timeoutMs = readTimeoutMs(values['timeout-ms']);
  return { mode, repoRoot: values['repo-root'], base: values.base, output: values.output, timeoutMs };
}

const unitReceipt = (unit) => (unit.status === 'verified'
  ? { ecosystem: unit.ecosystem, file: unit.file, status: 'verified', tool: unit.tool }
  : { ecosystem: unit.ecosystem, file: unit.file, status: 'not-verified', reason: unit.reason });

const unverifiedEcosystems = (units) => unique(units.filter((unit) => unit.status !== 'verified')
  .map((unit) => unit.ecosystem)).sort(byteOrder);

function scanReceipt(report, artifact) {
  const counts = { blocking: 0, humanDecision: 0, report: 0 };
  for (const finding of report.findings) counts[RECEIPT_COUNTS[finding.category]] += 1;
  return {
    version: 1,
    mode: 'scan',
    artifact,
    base: report.base,
    dependencyChanged: report.dependencyChanged,
    units: report.units.map(unitReceipt),
    counts,
    unverified: unverifiedEcosystems(report.units),
  };
}

// Project findings have no category, so the receipt counts them by severity.
function projectReceipt(report, artifact) {
  const counts = { critical: 0, high: 0, medium: 0, low: 0 };
  for (const finding of report.findings) counts[finding.severity] += 1;
  return {
    version: 1,
    mode: 'project',
    artifact,
    scope: report.scope,
    units: report.units.map((unit) => (unit.status === 'verified'
      ? unitReceipt(unit)
      : { ...unitReceipt(unit), install: unit.install })),
    findings: report.findings.map(({ package: name, version, advisory, severity, fixed, file }) => ({
      package: name, version, advisory, severity, fixed, file,
    })),
    counts,
    unverified: unverifiedEcosystems(report.units),
  };
}

function printError(message) {
  process.stderr.write(`steepy dependency-scan: ${oneLine(message)}\n`);
}

// Exit 0: receipt printed (findings and unverified units are results).
// Exit 1: internal error. Exit 2: usage error.
export async function main(argv = process.argv.slice(2)) {
  let cli;
  try {
    cli = parseCli(argv);
  } catch (error) {
    printError(error.message);
    return 2;
  }
  try {
    if (cli.mode === 'preflight') {
      console.log(JSON.stringify(preflightDependencies({ repoRoot: cli.repoRoot })));
      return 0;
    }
    if (cli.mode === 'project') {
      const { path } = parseWorkPath(cli.output, 'work-output', 'security-dependency-scan');
      const report = await scanProject({ repoRoot: cli.repoRoot, path: cli.path, timeoutMs: cli.timeoutMs });
      writeDependencyScanArtifact(cli.repoRoot, path, report);
      console.log(JSON.stringify(projectReceipt(report, path)));
      return 0;
    }
    const { path } = parseWorkPath(cli.output, 'work-output', 'dependency-scan');
    const report = await scanDependencies({ repoRoot: cli.repoRoot, base: cli.base, timeoutMs: cli.timeoutMs });
    writeDependencyScanArtifact(cli.repoRoot, path, report);
    console.log(JSON.stringify(scanReceipt(report, path)));
    return 0;
  } catch (error) {
    printError(error.message);
    return 1;
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  process.exitCode = await main();
}

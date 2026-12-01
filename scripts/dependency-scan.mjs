// Dependency scan: finds the dependency files a branch changed, runs a bounded
// scanner per lockfile (osv-scanner first, then the ecosystem's own audit
// command), classifies every advisory as added, updated or pre-existing
// against the base, and writes `dependency-scan.md` through the confined
// work-path primitives. It never installs anything and never invents a
// finding: a unit no tool could check is reported `not verified`.
import { createHash } from 'node:crypto';
import { execFileSync, spawn } from 'node:child_process';
import {
  accessSync,
  constants as FS_CONSTANTS,
  lstatSync,
  readFileSync,
  realpathSync,
  statSync,
} from 'node:fs';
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

// Basename -> what the file is and which tools can check it, in the order they
// are tried. A manifest names the lockfiles that cover it in the same directory.
export const DEPENDENCY_FILES = Object.freeze({
  'package-lock.json': freezeEntry({ ecosystem: 'npm', kind: 'lockfile', tools: ['osv-scanner', 'npm'] }),
  'pnpm-lock.yaml': freezeEntry({ ecosystem: 'pnpm', kind: 'lockfile', tools: ['osv-scanner', 'pnpm'] }),
  'package.json': freezeEntry({
    ecosystem: 'npm', kind: 'manifest', tools: [], lockfiles: ['package-lock.json', 'pnpm-lock.yaml'],
  }),
});

function dependencyEntry(path) {
  const name = basename(path);
  return Object.hasOwn(DEPENDENCY_FILES, name) ? DEPENDENCY_FILES[name] : null;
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

function dependencyFilesAt(root) {
  const listed = nulPaths(git(root, ['ls-files', '-z', '--cached', '--others', '--exclude-standard']));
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

const inDirectory = (dir, name) => (dir === '.' ? name : `${dir}/${name}`);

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
    if (entry.lockfiles.some((name) => presentSet.has(inDirectory(dirname(path), name)))) continue;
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
  const child = spawn(file, args, { cwd, env, detached: true, stdio: ['ignore', 'pipe', 'pipe'] });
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
    const line = lastLine(run.stderrTail);
    const status = run.code ?? run.signal;
    return { reason: line === '' ? `${tool} exited ${status}` : `${tool} exited ${status}: ${line}` };
  };
  if (!adapter.exits.includes(run.code)) return exited();
  try {
    return { findings: adapter.parse(JSON.parse(run.stdout.toString('utf8')), context) };
  } catch {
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

// npm reports no installed version; it comes from the audited head lockfile.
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
      installed ??= JSON.parse(context.headText()).packages;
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

// `--no-call-analysis=all` because call analysis can run build scripts;
// `--ignore-pnpmfile` stops `.pnpmfile.cjs` hooks from running;
// `--pm-on-fail=ignore` stops pnpm from downloading and running the version
// the branch's `packageManager` field names. `exits` are
// the codes whose output is read; `errorExits` are those that can also mean
// the tool failed.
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
});

// Inventories and classification -------------------------------------------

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

const INVENTORY_READERS = Object.freeze({
  'package-lock.json': packageLockInventory,
  'pnpm-lock.yaml': pnpmLockInventory,
});

// Absent at the base is an empty inventory; unreadable is null (unknown).
function baseInventory(root, baseSha, path) {
  const records = nulPaths(git(root, ['--literal-pathspecs', 'ls-tree', '-z', '--full-tree', baseSha, '--', path]));
  const record = records.find((line) => line.slice(line.indexOf('\t') + 1) === path);
  if (record === undefined) return new Map();
  const [, type, oid] = record.slice(0, record.indexOf('\t')).split(' ');
  if (type !== 'blob') return new Map();
  return INVENTORY_READERS[basename(path)](git(root, ['cat-file', 'blob', oid]).toString('utf8'));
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

async function checkUnit(root, baseSha, unit, { env, timeoutMs, platform }) {
  const record = (status, tool, reason) => ({ ecosystem: unit.ecosystem, file: unit.file, status, tool, reason });
  // On an unsupported platform every unit, tool-less ones included, gets the platform reason.
  if (!processGroupsSupported(platform)) return { unit: record('not-verified', null, UNSUPPORTED_PLATFORM), findings: [] };
  if (unit.kind !== 'lockfile') return { unit: record('not-verified', null, unit.reason), findings: [] };
  const lockfile = basename(unit.file);
  const cwd = joinPosix(root, dirname(unit.file));
  const context = { headText: () => readFileSync(joinPosix(root, unit.file), 'utf8') };
  const reasons = [];
  for (const tool of unit.tools) {
    const adapter = TOOL_ADAPTERS[tool];
    const file = findTool(tool, env);
    if (file === null) {
      reasons.push(`${tool} missing`);
      continue;
    }
    const run = await runTool({ tool, file, args: adapter.args(lockfile), cwd, env, timeoutMs });
    const outcome = interpretRun(tool, adapter, run, context, timeoutMs);
    if (outcome.reason !== undefined) {
      reasons.push(outcome.reason);
      continue;
    }
    const inventory = outcome.findings.length > 0 ? baseInventory(root, baseSha, unit.file) : null;
    const findings = outcome.findings.map((found) => {
      const finding = { file: unit.file, tool, ...found, change: changeOf(inventory, found.package, found.version) };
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

// Artifact -------------------------------------------------------------------

const SHA_PATTERN = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/;
const DIGEST_PATTERN = /^[0-9a-f]{64}$/;
const UNAVAILABLE_PATTERN = /^unavailable \([^\x00-\x1F\x7F]+\)$/;
const NO_CHANGE_LINE = 'No dependency manifest or lockfile changed between the base and the working tree.';
const CELL_LIMIT = 200;
const ARTIFACT_OPTIONS = Object.freeze({ expect: 'work-output', family: 'dependency-scan' });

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

function assertReportHeader(report) {
  if (!isObject(report)) throw new Error('dependency scan report must be an object');
  if (!SHA_PATTERN.test(report.base)) throw new Error('dependency scan report base must be a full commit sha');
  if (!DIGEST_PATTERN.test(report.sourceSnapshot) && !UNAVAILABLE_PATTERN.test(report.sourceSnapshot)) {
    throw new Error('dependency scan report source snapshot must be a digest or unavailable (<reason>)');
  }
  if (!DIGEST_PATTERN.test(report.dependencyFilesDigest)) {
    throw new Error('dependency scan report dependency files digest must be a SHA-256 digest');
  }
  if (typeof report.dependencyChanged !== 'boolean') throw new Error('dependency scan report change must be boolean');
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
  const units = [...report.units].sort((a, b) => byteOrder(a.file, b.file) || byteOrder(a.ecosystem, b.ecosystem));
  if (!report.dependencyChanged) {
    lines.push(NO_CHANGE_LINE);
  } else if (units.length === 0) {
    lines.push('- none');
  } else {
    lines.push('| Ecosystem | File | Tool | Status | Reason |', '|---|---|---|---|---|');
    for (const unit of units) {
      const status = unit.status === 'verified' ? 'verified' : 'not verified';
      lines.push(`| ${cell(unit.ecosystem)} | ${codeCell(unit.file)} | ${cell(unit.tool)} | ${status} | ${cell(unit.reason)} |`);
    }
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

export function writeDependencyScanArtifact(repoRoot, outputPath, report) {
  const { path } = parseWorkPath(outputPath, 'work-output', 'dependency-scan');
  const content = renderDependencyScan(report);
  mkdirWorkPath(repoRoot, path, ARTIFACT_OPTIONS);
  return writeWorkPath(repoRoot, path, content, ARTIFACT_OPTIONS);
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

// Install hints per tool. steepy-apex never installs anything itself.
const TOOL_INSTALL_HINTS = Object.freeze({
  'osv-scanner': Object.freeze(['brew install osv-scanner', 'https://github.com/google/osv-scanner']),
  npm: Object.freeze(['install Node.js, which includes npm']),
  pnpm: Object.freeze(['npm install -g pnpm']),
});
const ADD_LOCKFILE = 'add a lockfile';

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
    const install = unit.kind === 'manifest'
      ? [ADD_LOCKFILE]
      : unit.tools.flatMap((tool) => TOOL_INSTALL_HINTS[tool] ?? []);
    hints.set(unit.ecosystem, [...(hints.get(unit.ecosystem) ?? []), ...install]);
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
  + '[--timeout-ms <n>] | dependency-scan.mjs preflight --repo-root <root>';
const RECEIPT_COUNTS = Object.freeze({ blocking: 'blocking', 'human-decision': 'humanDecision', report: 'report' });

class UsageError extends Error {}

function parseCli(argv) {
  let parsed;
  try {
    parsed = parseArgs({
      args: argv,
      options: {
        'repo-root': { type: 'string' },
        base: { type: 'string' },
        output: { type: 'string' },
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
    if (values.base !== undefined || values.output !== undefined || values['timeout-ms'] !== undefined) {
      throw new UsageError(`preflight takes only --repo-root; ${USAGE}`);
    }
    return { mode, repoRoot: values['repo-root'] };
  }
  if (mode !== 'scan') throw new UsageError(`unknown mode '${mode}'; ${USAGE}`);
  if (!values.base || !values.output) throw new UsageError(`scan needs --base and --output; ${USAGE}`);
  let timeoutMs = DEFAULT_TIMEOUT_MS;
  if (values['timeout-ms'] !== undefined) {
    timeoutMs = /^\d+$/.test(values['timeout-ms']) ? Number(values['timeout-ms']) : Number.NaN;
    try {
      assertTimeoutMs(timeoutMs);
    } catch (error) {
      throw new UsageError(`--timeout-ms: ${error.message}`);
    }
  }
  return { mode, repoRoot: values['repo-root'], base: values.base, output: values.output, timeoutMs };
}

function scanReceipt(report, artifact) {
  const counts = { blocking: 0, humanDecision: 0, report: 0 };
  for (const finding of report.findings) counts[RECEIPT_COUNTS[finding.category]] += 1;
  return {
    version: 1,
    mode: 'scan',
    artifact,
    base: report.base,
    dependencyChanged: report.dependencyChanged,
    units: report.units.map((unit) => (unit.status === 'verified'
      ? { ecosystem: unit.ecosystem, file: unit.file, status: 'verified', tool: unit.tool }
      : { ecosystem: unit.ecosystem, file: unit.file, status: 'not-verified', reason: unit.reason })),
    counts,
    unverified: unique(report.units.filter((unit) => unit.status !== 'verified').map((unit) => unit.ecosystem))
      .sort(byteOrder),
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

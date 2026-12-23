import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, rmSync, symlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { execFileSync, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { beginReview, checkReview, inspectReview, parseReviewerResponse, verifyImplementReviews, captureRetainedApproval, setReviewReference } from '../scripts/reviewer-response.mjs';
import { beginTask, recordTaskResult, projectTaskResults } from '../scripts/task-results.mjs';
import { dependencyFilesDigest, writeDependencyScanArtifact } from '../scripts/dependency-scan.mjs';
import { observeSource } from '../scripts/source-observation.mjs';

function fixture(fn) {
  const root = mkdtempSync(join(tmpdir(), 'steepy-reviewer-response-'));
  const git = (...args) => execFileSync('git', args, { cwd: root, stdio: 'pipe' });
  const dir = '.apex/work/tasks/topic';
  const report = `${dir}/task-4-review.md`, issues = `${dir}/task-4-issues.md`;
  const state = `${dir}/task-4-review-guard-attempt-3-iteration-2`;
  const planPath = '.apex/work/plans/topic.md', taskReport = `${dir}/task-4-report.md`;
  const put = (path, text) => writeFileSync(join(root, path), text);
  try {
    git('init'); git('config', 'user.email', 'test@example.com'); git('config', 'user.name', 'Test');
    put('.gitignore', '.apex/work/\n'); put('code.js', 'implemented then fixed\n');
    git('add', '.'); git('commit', '-m', 'fix');
    mkdirSync(join(root, dir), { recursive: true });
    mkdirSync(join(root, '.apex/work/plans'), { recursive: true });
    put(planPath, '# Plan\n\n## Task 4\n\n- **Surface:** scripts\n- **Complexity:** integration\n- **Success criteria:** SC1\n');
    put(`${dir}/ledger.md`, 'Task 1: complete\nTask 2: complete\nTask 3: complete\n');
    put(`${dir}/phase-2-attempt-2.log`, 'previous attempt\n');
    put(issues, 'Status: Issues Found\nOrder incorrect; test order.\n');
    const config = { runId: 'test-run', attempt: 3, iteration: 2, task: '4', report, issues };
    const envelope = () => `status: APPROVED\nartifact: ${report}\nsignals: review:clean\n`;
    // Records one accepted task execution. Source writes that belong to the
    // execution run in `work`, between begin and capture.
    const record = (n = 1, extra = {}, work = () => {}) => {
      const execution = `${dir}/task-4-execution-${n}`;
      beginTask(root, execution, { runId: config.runId, attempt: 3, task: '4', execution: n, role: n === 1 ? 'implementer' : 'fix',
        report: taskReport, planPath, ...(n > 1 ? { previousState: `${dir}/task-4-execution-${n - 1}` } : {}), ...extra });
      work();
      put(taskReport, `Implementation report ${n}.\n`);
      assert.equal(recordTaskResult(root, execution, `status: DONE\nartifact: ${taskReport}\nsignals: none\n`).accepted, true);
      return execution;
    };
    fn({ root, state, config, put, report, issues, dir, envelope, git, record, planPath, taskReport });
  } finally { rmSync(root, { recursive: true, force: true }); }
}

// Writes the dependency scan of the current source, as the scan script would.
function writeScan(root, path) {
  const base = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: root, encoding: 'utf8' }).trim();
  writeDependencyScanArtifact(root, path, { version: 1, base, head: 'working tree', sourceSnapshot: observeSource(root).digest,
    dependencyFilesDigest: dependencyFilesDigest(root), dependencyChanged: false, units: [], findings: [] });
}
function securityConfigFor({ config, dir }, { attempt = config.attempt, iteration = 1 } = {}) {
  return { runId: config.runId, attempt, iteration, task: 'security', report: `${dir}/security-review.md`,
    issues: `${dir}/security-review-issues.md`, scan: `${dir}/dependency-scan.md` };
}
const securityStateFor = ({ dir }, { attempt, iteration }) => `${dir}/security-review-guard-attempt-${attempt}-iteration-${iteration}`;
// Scans the current source, then records one security review over that scan.
function securityGate(ctx, { attempt = ctx.config.attempt, iteration = 1, status = 'APPROVED' } = {}) {
  const config = securityConfigFor(ctx, { attempt, iteration });
  const state = securityStateFor(ctx, config);
  writeScan(ctx.root, config.scan);
  beginReview(ctx.root, state, config);
  ctx.put(config.report, status === 'APPROVED'
    ? '# Security review\n**Approved** — no dependency risk found.\n\n## For the human\nNothing to act on.\n' : 'Issues found.\n');
  if (status === 'ISSUES_FOUND') ctx.put(config.issues, 'Pin the vulnerable package.\n');
  const artifact = status === 'ISSUES_FOUND' ? config.issues : config.report;
  assert.equal(checkReview(ctx.root, state, `status: ${status}\nartifact: ${artifact}\nsignals: review:clean\n`).status, status);
  return { state, config };
}

for (const removed of ['src', 'src/legacy']) {
  test(`review accepts an unstaged deletion of ${removed} and detects restoration`, () => fixture(({ root, state, config, put, report, envelope, git, record }) => {
    mkdirSync(join(root, 'src/legacy'), { recursive: true });
    put('src/legacy/parser.js', 'original\n');
    git('add', 'src'); git('commit', '-m', 'add legacy module');
    rmSync(join(root, removed), { recursive: true });
    const execution = record();

    beginReview(root, state, { ...config, execution });
    put(report, 'Approved deletion.\n');
    assert.equal(checkReview(root, state, envelope()).accepted, true);
    assert.equal(inspectReview(root, state).accepted, true);

    mkdirSync(join(root, 'src/legacy'), { recursive: true });
    put('src/legacy/parser.js', 'original\n');
    assert.equal(inspectReview(root, state).status, 'BLOCKED');
  }));
}

for (const replacement of ['symlink', 'dangling-symlink']) {
  test(`review refuses a source ancestor replaced by a ${replacement}`, () => fixture(({ root, state, config, put, git, record }) => {
    mkdirSync(join(root, 'src/legacy'), { recursive: true });
    put('src/legacy/parser.js', 'original\n');
    git('add', 'src'); git('commit', '-m', 'add legacy module');
    const execution = record();
    rmSync(join(root, 'src/legacy'), { recursive: true });
    symlinkSync(replacement === 'symlink' ? '..' : '../missing', join(root, 'src/legacy'));

    assert.throws(() => beginReview(root, state, { ...config, execution }), /unsafe source ancestor/);
    assert.throws(() => readFileSync(join(root, `${state}-baseline.json`)), /ENOENT/);
  }));
}

test('an Approved response carrying changed-paths is BLOCKED with no recovery; prior progress is preserved', () => fixture(({ root, state, config, put, report, issues, dir, envelope, git, record }) => {
  const firstState = state.replace('iteration-2', 'iteration-1');
  put('code.js', 'initial implementation with wrong order\n');
  git('add', 'code.js'); git('commit', '-m', 'implementation');
  const first = record();
  beginReview(root, firstState, { ...config, iteration: 1, execution: first });
  put(report, 'Status: Issues Found\nOrder incorrect; test order.\n');
  const findings = `status: ISSUES_FOUND\nartifact: ${issues}\nsignals: review:critical\n`;
  assert.equal(checkReview(root, firstState, findings).status, 'ISSUES_FOUND');
  const second = record(2, {}, () => {
    put('code.js', 'implemented then fixed\n');
    git('add', 'code.js'); git('commit', '-m', 'fix order and regression checks');
  });
  beginReview(root, state, { ...config, execution: second });
  put(report, 'Status: Approved\nOrder tests passed\n');
  const result = checkReview(root, state, envelope().replace('signals:', `changed-paths: ${report}\nsignals:`));
  assert.equal(result.status, 'BLOCKED');
  assert.equal(result.accepted, false);
  assert.match(result.reason, /expected ordered reviewer semantic fields/);
  assert.throws(() => readFileSync(join(root, `${state}-reserved.json`)), /ENOENT/);
  assert.throws(() => checkReview(root, state, envelope()), /already exists/);
  assert.equal(readFileSync(join(root, 'code.js'), 'utf8'), 'implemented then fixed\n');
  assert.equal(readFileSync(join(root, dir, 'ledger.md'), 'utf8'), 'Task 1: complete\nTask 2: complete\nTask 3: complete\n');
  assert.equal(readFileSync(join(root, dir, 'phase-2-attempt-2.log'), 'utf8'), 'previous attempt\n');
  assert.throws(() => beginReview(root, state, { ...config, execution: second }), /already exists/);
}));

for (const mutation of ['tracked', 'untracked', 'index', 'head']) {
  test(`unauthorized ${mutation} mutation blocks a valid response`, () => fixture(({ root, state, config, put, report, envelope, git, record }) => {
    const execution = record();
    beginReview(root, state, { ...config, execution }); put(report, 'Status: Approved\n');
    if (mutation === 'tracked') put('code.js', 'unauthorized\n');
    if (mutation === 'untracked') put('extra.js', 'unauthorized\n');
    if (mutation === 'index') { put('code.js', 'staged\n'); git('add', 'code.js'); put('code.js', 'implemented then fixed\n'); }
    if (mutation === 'head') git('commit', '--allow-empty', '-m', 'unauthorized');
    assert.equal(checkReview(root, state, envelope()).status, 'BLOCKED');
  }));
}

test('original review code edits block without offering repair', () => fixture(({ root, state, config, put, report, envelope, record }) => {
  const execution = record();
  beginReview(root, state, { ...config, execution }); put(report, 'Status: Approved\n'); put('code.js', 'unauthorized');
  assert.equal(checkReview(root, state, envelope()).status, 'BLOCKED');
}));

test('retained reserved evidence is refused as unsupported', () => fixture(({ root, state, config, put, report, envelope, record }) => {
  const execution = record();
  beginReview(root, state, { ...config, execution }); put(report, 'Status: Approved\n');
  assert.equal(checkReview(root, state, envelope()).accepted, true);
  const bytes = readFileSync(join(root, `${state}-original.json`));
  put(`${state}-reserved.json`, JSON.stringify({ version: 3, config, originalDigest: '0'.repeat(64), budget: 1 }));
  assert.throws(() => inspectReview(root, state), /unsupported review evidence/);
  assert.deepEqual(readFileSync(join(root, `${state}-original.json`)), bytes);
}));

test('strict parser rejects wrong fields, paths, status, and extra prose', () => fixture(({ config, envelope }) => {
  for (const text of [envelope() + 'extra', envelope().replace('APPROVED', 'DONE'), envelope().replace(config.report, '../report.md'), envelope().replace('signals:', 'other:'), envelope().replace('signals:', 'changed-paths: none\nsignals:')]) {
    assert.throws(() => parseReviewerResponse(text, config));
  }
}));

test('reviewer signals may be separated by a comma with or without one space', () => fixture(({ config, envelope }) => {
  const parse = (signals) => parseReviewerResponse(envelope().replace('review:clean', signals), config);
  for (const signals of ['review:clean, tests:green', 'review:clean,tests:green,criteria:all-met']) {
    assert.equal(parse(signals).signals, signals);
  }
  for (const signals of ['review:clean tests:green', 'review:clean,,tests:green', 'review:clean,', ',review:clean', 'review:clean ,tests:green', 'review:clean;tests:green', 'review:clean,  tests:green']) {
    assert.throws(() => parse(signals), /invalid reviewer signals/, signals);
  }
}));

test('real CLI accepts stdin and resumes accepted evidence in a new process', () => fixture(({ root, state, config, put, report, envelope, record }) => {
  const script = new URL('../scripts/reviewer-response.mjs', import.meta.url).pathname;
  const call = (action, args = [], input = '') => JSON.parse(execFileSync(process.execPath, [script, '--repo-root', root, '--state', state, '--action', action, ...args], { input, encoding: 'utf8' }));
  const execution = record();
  call('begin', ['--run-id', config.runId, '--attempt', '3', '--iteration', '2', '--task', '4', '--report', report, '--issues', config.issues, '--execution', execution]);
  put(report, 'Status: Approved\n');
  assert.equal(call('check', [], envelope()).accepted, true);
  assert.equal(call('inspect').accepted, true);
  for (const action of ['reserve', 'correct']) {
    const removed = spawnSync(process.execPath, [script, '--repo-root', root, '--state', state, '--action', action], { input: envelope(), encoding: 'utf8' });
    assert.equal(removed.status, 1);
    assert.match(removed.stderr, /action must be begin, check, inspect, verify-handoff, or bind-reference/);
  }
  for (const stage of ['reserved', 'corrected']) assert.throws(() => readFileSync(join(root, `${state}-${stage}.json`)), /ENOENT/);
}));

test('whole-branch reviewer uses the same bounded gate and exact final issue binding', () => fixture(({ root, state, config, put, dir }) => {
  const finalState = state.replace('task-4-', 'final-');
  const finalConfig = { ...config, task: 'final', report: `${dir}/final-review.md`, issues: `${dir}/final-review-issues.md` };
  beginReview(root, finalState, finalConfig);
  put(finalConfig.report, 'Status: Approved\n');
  const response = `status: APPROVED\nartifact: ${finalConfig.report}\nsignals: review:clean\n`;
  assert.equal(checkReview(root, finalState, response).accepted, true);
  put('code.js', 'later drift');
  assert.equal(inspectReview(root, finalState).status, 'BLOCKED');
}));

test('v2 task approval binds its execution and cannot approve a later fix', () => fixture(({ root, state, config, put, dir, report, envelope }) => {
  const planPath = '.apex/work/plans/topic.md', indexPath = `${dir}/task-result-index.md`;
  mkdirSync(join(root, '.apex/work/plans'), { recursive: true });
  put(planPath, '# Plan\n\n## Task 4\n\n- **Surface:** scripts\n- **Complexity:** integration\n- **Success criteria:** SC1\n');
  const taskReport = `${dir}/task-4-report.md`, first = `${dir}/task-4-execution-1`, second = `${dir}/task-4-execution-2`;
  beginTask(root, first, { runId: config.runId, attempt: config.attempt, task: '4', execution: 1, role: 'implementer', report: taskReport, planPath });
  put(taskReport, 'Implementation report.\n');
  recordTaskResult(root, first, `status: DONE\nartifact: ${taskReport}\nsignals: none\n`);
  beginReview(root, state, { ...config, execution: first }); put(report, 'Approved first execution.\n');
  assert.equal(checkReview(root, state, envelope()).accepted, true);
  beginTask(root, second, { runId: config.runId, attempt: config.attempt, task: '4', execution: 2, role: 'fix', report: taskReport, planPath, previousState: first });
  put('code.js', 'later fix\n'); put(taskReport, 'Fixed implementation.\n');
  recordTaskResult(root, second, `status: DONE\nartifact: ${taskReport}\nsignals: none\n`);
  const finalState = `${dir}/final-review-guard-attempt-3-iteration-1`;
  const security = securityGate({ root, dir, config, put });
  put(indexPath, `# Results\nReviewer gate Task 4: ${state}\nReviewer gate security: ${security.state}\nReviewer gate final: ${finalState}\n`);
  projectTaskResults(root, { indexPath, states: [second] });
  assert.throws(() => beginReview(root, finalState, { runId: config.runId, attempt: 3, iteration: 1, task: 'final',
    report: `${dir}/final-review.md`, issues: `${dir}/final-review-issues.md`, plan: planPath, index: indexPath }), /does not approve current execution/);
}));

for (const replacement of ['directory-to-file', 'file-to-directory']) {
  test(`v2 review accepts unstaged ${replacement} and still detects drift`, () => fixture(({ root, state, config, put, dir, report, git }) => {
    const planPath = '.apex/work/plans/topic.md', taskReport = `${dir}/task-4-report.md`, execution = `${dir}/task-4-execution-1`;
    mkdirSync(join(root, '.apex/work/plans'), { recursive: true });
    put(planPath, 'Task 4: source replacement\n');
    if (replacement === 'directory-to-file') {
      mkdirSync(join(root, 'item')); put('item/old', 'old source\n');
    } else put('item', 'old source\n');
    git('add', 'item'); git('commit', '-m', 'add original source shape');
    beginTask(root, execution, { runId: config.runId, attempt: config.attempt, task: '4', execution: 1, role: 'implementer', report: taskReport, planPath });
    rmSync(join(root, 'item'), { recursive: true });
    const changedPath = replacement === 'directory-to-file' ? 'item' : 'item/new';
    if (replacement === 'file-to-directory') mkdirSync(join(root, 'item'));
    put(changedPath, 'new source\n');
    put(taskReport, 'Implementation report.\n');
    assert.equal(recordTaskResult(root, execution, `status: DONE\nartifact: ${taskReport}\nsignals: none\n`).accepted, true);
    beginReview(root, state, { ...config, execution });
    put(report, 'Approved replacement.\n');
    assert.equal(checkReview(root, state, `status: APPROVED\nartifact: ${report}\nsignals: review:clean\n`).accepted, true);
    assert.equal(inspectReview(root, state).accepted, true);
    put(changedPath, 'unauthorized review edit\n');
    assert.equal(inspectReview(root, state).status, 'BLOCKED');
  }));
}

test('v2 semantic reviewer response cannot conceal source mutations', () => fixture(({ root, state, config, put, dir, report }) => {
  const planPath = '.apex/work/plans/topic.md', taskReport = `${dir}/task-4-report.md`, execution = `${dir}/task-4-execution-1`;
  mkdirSync(join(root, '.apex/work/plans'), { recursive: true }); put(planPath, '# Plan\n');
  beginTask(root, execution, { runId: config.runId, attempt: config.attempt, task: '4', execution: 1, role: 'implementer', report: taskReport, planPath });
  put(taskReport, 'Implementation report.\n'); recordTaskResult(root, execution, `status: DONE\nartifact: ${taskReport}\nsignals: none\n`);
  beginReview(root, state, { ...config, execution }); put(report, 'Approved.\n'); put('code.js', 'unauthorized reviewer change\n');
  const result = checkReview(root, state, `status: APPROVED\nartifact: ${report}\nsignals: review:clean\n`);
  assert.equal(result.status, 'BLOCKED'); assert.equal(result.accepted, false);
}));

test('missing report cannot authorize completion; Markdown is not parsed for verdicts', () => fixture(({ root, state, config, put, report, envelope, record }) => {
  const execution = record();
  beginReview(root, state, { ...config, execution });
  assert.equal(checkReview(root, state, envelope()).status, 'BLOCKED');
  const next = state.replace('iteration-2', 'iteration-3');
  beginReview(root, next, { ...config, iteration: 3, execution });
  put(report, 'Status: Issues Found\n');
  assert.equal(checkReview(root, next, envelope()).status, 'APPROVED');
}));

test('missing run correlation cannot create a baseline', () => fixture(({ root, state, config, dir }) => {
  assert.throws(() => beginReview(root, state, { ...config, runId: undefined, execution: `${dir}/task-4-execution-1` }), /invalid review correlation/);
  assert.throws(() => readFileSync(join(root, `${state}-baseline.json`)), /ENOENT/);
}));

for (const invalid of ['empty', 'unknown-status', 'wrong-artifact', 'extra-field', 'changed-paths']) {
  test(`ambiguous ${invalid} response blocks`, () => fixture(({ root, state, config, put, report, envelope, record }) => {
    const execution = record();
    beginReview(root, state, { ...config, execution }); put(report, '# Review\nAll checks passed.\n');
    const text = { empty: '', 'unknown-status': envelope().replace('APPROVED', 'UNKNOWN'), 'wrong-artifact': envelope().replace(`artifact: ${report}`, 'artifact: wrong.md'), 'extra-field': envelope() + 'extra: ignored\n',
      'changed-paths': envelope().replace('signals:', 'changed-paths: none\nsignals:') }[invalid];
    assert.equal(checkReview(root, state, text).status, 'BLOCKED');
  }));
}

test('resume rejects edited envelope, acceptance flag, schema version, and correlation', () => fixture(({ root, state, config, put, report, envelope, record }) => {
  const execution = record();
  beginReview(root, state, { ...config, execution }); put(report, '# Review\nApproved; checks passed.\n');
  assert.equal(checkReview(root, state, envelope()).accepted, true);
  const path = `${state}-original.json`;
  const original = readFileSync(join(root, path), 'utf8');
  for (const mutate of [
    (value) => { value.response = envelope().replace('review:clean', 'review:other'); },
    (value) => { value.accepted = false; },
    (value) => { value.version = 999; },
    (value) => { value.config.runId = 'another-run'; },
    (value) => { value.extra = true; },
  ]) {
    const value = JSON.parse(original); mutate(value); put(path, JSON.stringify(value));
    assert.throws(() => inspectReview(root, state), /invalid|mismatch|correlation|evidence/);
  }
}));

test('Markdown layout is not a second verdict protocol', () => fixture(({ root, state, config, put, report, envelope, record }) => {
  const execution = record();
  beginReview(root, state, { ...config, execution }); put(report, '## Verdict\n**Approved**\nTests passed.\n');
  assert.equal(checkReview(root, state, envelope()).accepted, true);
}));

test('a JSON reviewer response carrying changed-paths is BLOCKED; exact three-field JSON is accepted', () => fixture(({ root, state, config, put, report, record }) => {
  const execution = record();
  beginReview(root, state, { ...config, format: 'json', execution });
  put(report, '## Verdict\n**Approved**\n');
  const invalid = { status: 'APPROVED', artifact: report, 'changed-paths': report, signals: 'review:clean' };
  const blocked = checkReview(root, state, JSON.stringify(invalid));
  assert.equal(blocked.status, 'BLOCKED');
  assert.match(blocked.reason, /invalid reviewer response fields/);
  const next = state.replace('iteration-2', 'iteration-3');
  beginReview(root, next, { ...config, iteration: 3, format: 'json', execution });
  assert.equal(checkReview(root, next, JSON.stringify({ status: 'APPROVED', artifact: report, signals: 'review:clean' })).accepted, true);
  assert.equal(inspectReview(root, next).accepted, true);
}));

test('resume refuses corrupted baseline evidence', () => fixture(({ root, state, config, put, report, envelope, record }) => {
  const execution = record();
  beginReview(root, state, { ...config, execution }); put(report, 'Approved.\n');
  assert.equal(checkReview(root, state, envelope()).accepted, true);
  const path = `${state}-baseline.json`;
  const value = JSON.parse(readFileSync(join(root, path), 'utf8'));
  value.config.runId = 'wrong-run';
  put(path, JSON.stringify(value));
  assert.throws(() => inspectReview(root, state), /invalid|mismatch|correlation|evidence/);
}));

for (const stage of ['reserved', 'corrected']) {
  test(`retained ${stage} evidence is refused as unsupported`, () => fixture(({ root, state, config, put, report, envelope, record }) => {
    const execution = record();
    beginReview(root, state, { ...config, execution }); put(report, 'Approved.\n');
    assert.equal(checkReview(root, state, envelope()).accepted, true);
    put(`${state}-${stage}.json`, '{}');
    assert.throws(() => inspectReview(root, state), /unsupported review evidence/);
  }));
}

test('a version-3 baseline is refused', () => fixture(({ root, state, config, put, report, envelope, record }) => {
  const execution = record();
  beginReview(root, state, { ...config, execution }); put(report, 'Approved.\n');
  assert.equal(checkReview(root, state, envelope()).accepted, true);
  const path = `${state}-baseline.json`;
  const baseline = JSON.parse(readFileSync(join(root, path), 'utf8'));
  baseline.version = 3;
  delete baseline.implementation; delete baseline.config.taskResultProtocol; delete baseline.config.execution;
  put(path, JSON.stringify(baseline));
  assert.throws(() => inspectReview(root, state), /unsupported review evidence/);
}));

test('beginReview refuses protocol 1 and a task review without an execution', () => fixture(({ root, state, config, record }) => {
  const execution = record();
  assert.throws(() => beginReview(root, state, { ...config, execution, taskResultProtocol: 1 }), /protocol/);
  assert.throws(() => beginReview(root, state, config), /requires an execution receipt/);
  assert.throws(() => readFileSync(join(root, `${state}-baseline.json`)), /ENOENT/);
}));

test('final begin over a bullet-only index is refused', () => fixture(({ root, state, config, put, report, envelope, dir, record, planPath }) => {
  const execution = record();
  beginReview(root, state, { ...config, execution }); put(report, 'Approved.\n');
  assert.equal(checkReview(root, state, envelope()).accepted, true);
  const indexPath = `${dir}/task-result-index.md`, finalState = `${dir}/final-review-guard-attempt-3-iteration-1`;
  const security = securityGate({ root, dir, config, put });
  put(indexPath, `# Results\n- Task 4: DONE; artifact: ${dir}/task-4-report.md; changed-paths: code.js; signals: none\nReviewer gate Task 4: ${state}\nReviewer gate security: ${security.state}\nReviewer gate final: ${finalState}\n`);
  assert.throws(() => beginReview(root, finalState, { ...config, task: 'final', iteration: 1, report: `${dir}/final-review.md`,
    issues: `${dir}/final-review-issues.md`, plan: planPath, index: indexPath }), /required v2 task result receipts are missing/);
  assert.throws(() => readFileSync(join(root, `${finalState}-baseline.json`)), /ENOENT/);
}));

const handoffPlan = '<!-- steepy-workflow: v1\nphase: plan\nstatus: READY\nnext: implement\nsource: .apex/work/specs/topic.md\nconsumed-by: none\n-->\n# Plan\n\n## Task 4\n- **Surface:** scripts\n- **Complexity:** integration\n- **Success criteria:** SC1\n- **Requirements and deliverables:** Preserve ordering.\n- **Exact paths:** code.js\n- **Dependencies:** Task 3\n\n## Constraints\nNever drop data.\n';
function handoffFixture(fn, { planText } = {}) {
  fixture((ctx) => {
    const { root, dir, config, state, put, report, envelope, record } = ctx;
    mkdirSync(join(root, dir, 'context'), { recursive: true });
    const planPath = '.apex/work/plans/topic.md', indexPath = `${dir}/task-result-index.md`;
    const plan = handoffPlan;
    put(planPath, planText ?? plan);
    put(`${dir}/context/phase-implement-attempt-3.json`, JSON.stringify({ runId: config.runId, attempt: 3, scope: { phase: 'implement', role: 'implement' }, contract: { taskResultProtocol: 2 } }));
    const e1 = record();
    beginReview(root, state, { ...config, execution: e1 }); put(report, 'Approved.\n'); checkReview(root, state, envelope());
    const security = securityGate(ctx);
    const finalState = `${dir}/final-review-guard-attempt-3-iteration-1`;
    const finalConfig = { ...config, task: 'final', iteration: 1, report: `${dir}/final-review.md`, issues: `${dir}/final-review-issues.md`, plan: planPath, index: indexPath };
    put(indexPath, `# Results\nReviewer gate Task 4: ${state}\nReviewer gate security: ${security.state}\nReviewer gate final: ${finalState}\n`);
    projectTaskResults(root, { indexPath, states: [e1] });
    const index = readFileSync(join(root, indexPath), 'utf8');
    const verify = (extra = {}) => verifyImplementReviews(root, { planPath, indexPath, runId: config.runId, attempt: 3, ...extra });
    const approveFinal = () => {
      beginReview(root, finalState, finalConfig); put(finalConfig.report, 'Approved.\n');
      checkReview(root, finalState, `status: APPROVED\nartifact: ${finalConfig.report}\nsignals: review:clean\n`);
    };
    fn({ ...ctx, planPath, indexPath, plan, index, finalState, finalConfig, verify, approveFinal, e1, security });
  });
}

function executionChainFixture(fn) {
  fixture((ctx) => {
    const { root, dir, config, state, put, report } = ctx;
    const planPath = '.apex/work/plans/topic.md', indexPath = `${dir}/task-result-index.md`;
    mkdirSync(join(root, '.apex/work/plans'), { recursive: true });
    mkdirSync(join(root, dir, 'context'), { recursive: true });
    put(planPath, '# Plan\n\n## Task 4\n- **Surface:** scripts\n- **Complexity:** integration\n- **Success criteria:** SC1\n');
    const manifest = (attempt, runId) => ({ runId, attempt, scope: { phase: 'implement', role: 'implement' }, contract: { taskResultProtocol: 2 } });
    const ancestorManifestPath = `${dir}/context/phase-implement-attempt-1.json`;
    const ancestorManifest = manifest(1, 'initial-run');
    put(ancestorManifestPath, JSON.stringify(ancestorManifest));
    put(`${dir}/context/phase-implement-attempt-3.json`, JSON.stringify(manifest(3, config.runId)));
    const first = `${dir}/task-4-execution-1`, second = `${dir}/task-4-execution-2`, taskReport = `${dir}/task-4-report.md`;
    const taskConfig = { runId: 'initial-run', attempt: 1, task: '4', execution: 1, role: 'implementer', report: taskReport, planPath };
    beginTask(root, first, taskConfig); put('initial-source', 'initial work'); put(taskReport, 'Initial implementation.');
    const taskResponse = `status: DONE\nartifact: ${taskReport}\nsignals: none\n`;
    recordTaskResult(root, first, taskResponse);
    beginTask(root, second, { ...taskConfig, runId: config.runId, attempt: 3, execution: 2, role: 'fix', previousState: first });
    put('fixed-source', 'fixed work'); put(taskReport, 'Fixed implementation.'); recordTaskResult(root, second, taskResponse);
    beginReview(root, state, { ...config, execution: second }); put(report, 'Approved latest execution.');
    checkReview(root, state, `status: APPROVED\nartifact: ${report}\nsignals: review:clean\n`);
    const security = securityGate(ctx);
    const finalState = `${dir}/final-review-guard-attempt-3-iteration-1`, finalReport = `${dir}/final-review.md`;
    put(indexPath, `# Results\nReviewer gate Task 4: ${state}\nReviewer gate security: ${security.state}\nReviewer gate final: ${finalState}\n`);
    projectTaskResults(root, { indexPath, states: [second] });
    beginReview(root, finalState, { ...config, task: 'final', iteration: 1, report: finalReport,
      issues: `${dir}/final-review-issues.md`, plan: planPath, index: indexPath });
    put(finalReport, 'Approved complete chain.');
    checkReview(root, finalState, `status: APPROVED\nartifact: ${finalReport}\nsignals: review:clean\n`);
    const verify = () => verifyImplementReviews(root, { planPath, indexPath, runId: config.runId, attempt: 3 });
    fn({ ...ctx, verify, planPath, indexPath, ancestorManifestPath, ancestorManifest });
  });
}

test('v2 approval accepts verified execution ancestors across conductor attempts', () => executionChainFixture(({ verify }) => {
  assert.equal(verify().status, 'APPROVED');
}));

test('retained v2 approval cannot downgrade the resumed attempt without a new execution', () => executionChainFixture(({ root, dir, put, planPath, indexPath }) => {
  const next = { planPath, indexPath, runId: 'resumed-run', attempt: 4 };
  const path = `${dir}/context/phase-implement-attempt-4.json`;
  const manifest = { runId: next.runId, attempt: next.attempt, scope: { phase: 'implement', role: 'implement' }, contract: { taskResultProtocol: 2 } };
  put(path, JSON.stringify(manifest));
  const retainedApproval = captureRetainedApproval(root, next);
  assert.equal(verifyImplementReviews(root, { ...next, retainedApproval }).status, 'APPROVED');
  manifest.contract.taskResultProtocol = 1; put(path, JSON.stringify(manifest));
  assert.throws(() => verifyImplementReviews(root, { ...next, retainedApproval }), /protocol/);
}));

for (const invalid of ['wrong-run', 'missing-manifest', 'protocol-1', 'absent-protocol', 'unsupported-protocol', 'future-correlation', 'latest-manifest-downgrade']) {
  test(`v2 approval refuses ${invalid} on an ancestor hidden by a valid latest fix`, () => executionChainFixture(({ root, dir, put, verify, ancestorManifestPath, ancestorManifest }) => {
    if (invalid === 'missing-manifest') rmSync(join(root, ancestorManifestPath));
    else if (invalid === 'latest-manifest-downgrade') {
      const currentPath = `${dir}/context/phase-implement-attempt-3.json`;
      const current = JSON.parse(readFileSync(join(root, currentPath)));
      current.contract.taskResultProtocol = 1; put(currentPath, JSON.stringify(current));
    }
    else {
      if (invalid === 'wrong-run') ancestorManifest.runId = 'wrong-run';
      if (invalid === 'protocol-1') ancestorManifest.contract.taskResultProtocol = 1;
      if (invalid === 'absent-protocol') delete ancestorManifest.contract;
      if (invalid === 'unsupported-protocol') ancestorManifest.contract.taskResultProtocol = 3;
      if (invalid === 'future-correlation') ancestorManifest.attempt = 4;
      put(ancestorManifestPath, JSON.stringify(ancestorManifest));
    }
    assert.throws(verify, /correlation|protocol|missing work artifact/);
  }));
}

for (const [field, before, after] of [
  ['requirements', 'Preserve ordering.', 'Reverse the ordering.'],
  ['paths', '**Exact paths:** code.js', '**Exact paths:** other.js'],
  ['dependencies', '**Dependencies:** Task 3', '**Dependencies:** none'],
  ['constraints', 'Never drop data.', 'Drop old data.'],
  ['source', 'source: .apex/work/specs/topic.md', 'source: .apex/work/specs/other.md'],
]) {
  test(`full plan binding invalidates approval after changing ${field}`, () => handoffFixture(({ approveFinal, verify, put, planPath, plan }) => {
    approveFinal(); assert.equal(verify().status, 'APPROVED');
    put(planPath, plan.replace(before, after));
    assert.throws(() => verify(), /handoff.*changed|handoff.*mismatch|plan binding changed/);
  }));
}

test('plan READY → CONSUMED lifecycle is allowed only with the bound result index', () => handoffFixture(({ approveFinal, verify, put, planPath, indexPath, plan }) => {
  approveFinal();
  put(planPath, plan.replace('status: READY', 'status: CONSUMED').replace('consumed-by: none', `consumed-by: ${indexPath}`));
  assert.equal(verify().status, 'APPROVED');
  put(planPath, plan.replace('status: READY', 'status: CONSUMED').replace('consumed-by: none', 'consumed-by: .apex/work/tasks/other/task-result-index.md'));
  assert.throws(() => verify(), /lifecycle|handoff/);
}));

test('retained final approval requires explicit provenance and unchanged evidence in the next attempt', () => handoffFixture(({ root, dir, put, approveFinal, verify, planPath, indexPath, finalState, finalConfig }) => {
  approveFinal();
  put(`${dir}/context/phase-implement-attempt-4.json`, JSON.stringify({ runId: 'next-run', attempt: 4, scope: { phase: 'implement', role: 'implement' }, contract: { taskResultProtocol: 2 } }));
  const next = { planPath, indexPath, runId: 'next-run', attempt: 4 };
  assert.throws(() => verify(next), /correlation mismatch/);
  const retainedApproval = captureRetainedApproval(root, next);
  assert.equal(retainedApproval.state, finalState);
  assert.equal(verify({ ...next, retainedApproval }).status, 'APPROVED');
  assert.throws(() => verify({ ...next, retainedApproval: { ...retainedApproval, digest: '0'.repeat(64) } }), /correlation mismatch/);
  put(finalConfig.report, 'changed report');
  assert.throws(() => verify({ ...next, retainedApproval }), /not approved|mismatch/);
}));

test('active final reference advances after Issues Found without changing earlier guard evidence', () => handoffFixture(({ root, put, config, state, report, envelope, record, indexPath, finalState, finalConfig, verify }) => {
  beginReview(root, finalState, finalConfig);
  put(finalConfig.report, 'Issues Found.\n'); put(finalConfig.issues, 'Fix branch ordering.\n');
  checkReview(root, finalState, `status: ISSUES_FOUND\nartifact: ${finalConfig.issues}\nsignals: review:critical\n`);
  const evidence = ['baseline', 'original'].map((stage) => readFileSync(join(root, `${finalState}-${stage}.json`)));
  const e2 = record(2, {}, () => put('code.js', 'branch ordering fixed\n'));
  projectTaskResults(root, { indexPath, states: [e2] });
  const taskState = state.replace('iteration-2', 'iteration-3');
  beginReview(root, taskState, { ...config, iteration: 3, execution: e2 }); put(report, 'Approved fix.\n');
  assert.equal(checkReview(root, taskState, envelope()).accepted, true);
  setReviewReference(root, { indexPath, state: taskState, previousState: state });
  const next = finalState.replace('iteration-1', 'iteration-2');
  assert.throws(() => setReviewReference(root, { indexPath, state: next }), /refusing overwrite/);
  assert.equal(setReviewReference(root, { indexPath, state: next, previousState: finalState }).changed, true);
  assert.equal(setReviewReference(root, { indexPath, state: next, previousState: finalState }).changed, false);
  assert.equal(readFileSync(join(root, indexPath), 'utf8').match(/^Reviewer gate final:/gm).length, 1);
  beginReview(root, next, { ...finalConfig, iteration: 2 });
  put(finalConfig.report, 'Approved.\n');
  checkReview(root, next, `status: APPROVED\nartifact: ${finalConfig.report}\nsignals: review:clean\n`);
  assert.equal(verify().status, 'APPROVED');
  ['baseline', 'original'].forEach((stage, i) => assert.deepEqual(readFileSync(join(root, `${finalState}-${stage}.json`)), evidence[i]));
  assert.throws(() => setReviewReference(root, { indexPath, state: finalState, previousState: next }), /must advance/);
}));

const lifecyclePrefix = '<!-- verdict: Ready | gear: 3\ndrive: autopilot\n-->\n';
const lifecycleBody = '\nNotes:\nstatus: READY\nconsumed-by: none\n';
test('lifecycle normalization preserves leading verdict metadata and body lifecycle-looking prose', () => handoffFixture(({ approveFinal, verify, put, planPath, indexPath, plan }) => {
  const prefix = lifecyclePrefix, body = lifecycleBody;
  approveFinal();
  const consumed = prefix + plan.replace('status: READY', 'status: CONSUMED').replace('consumed-by: none', `consumed-by: ${indexPath}`) + body;
  put(planPath, consumed); assert.equal(verify().status, 'APPROVED');
  put(planPath, consumed.replace('verdict: Ready', 'verdict: Different'));
  assert.throws(() => verify(), /handoff.*changed|plan binding changed/);
  put(planPath, consumed.replace('Notes:\nstatus: READY', 'Notes:\nstatus: CONSUMED'));
  assert.throws(() => verify(), /handoff.*changed|plan binding changed/);
}, { planText: lifecyclePrefix + handoffPlan + lifecycleBody }));

test('reference binding creates exactly one reference and preserves CRLF on replacement', () => handoffFixture(({ root, put, indexPath, index, finalState }) => {
  put(indexPath, index.replace(/^Reviewer gate final:.*\n/m, '').replace(/\n/g, '\r\n'));
  assert.equal(setReviewReference(root, { indexPath, state: finalState }).changed, true);
  const next = finalState.replace('iteration-1', 'iteration-2');
  setReviewReference(root, { indexPath, state: next, previousState: finalState });
  const text = readFileSync(join(root, indexPath), 'utf8');
  assert.ok(text.includes(`Reviewer gate final: ${next}\r\n`));
  assert.equal(text.replace(/\r\n/g, '').includes('\n'), false);
}));

// Security review gate: one whole-branch security review over the run's dependency scan.

test('security begin refuses a dependency scan of another source and creates no baseline', () => fixture((ctx) => {
  const { root, put } = ctx;
  const config = securityConfigFor(ctx), state = securityStateFor(ctx, config);
  writeScan(root, config.scan);
  put('code.js', 'changed after the scan\n');
  assert.throws(() => beginReview(root, state, config),
    { message: 'dependency scan does not match the current source; rerun the dependency scan' });
  assert.throws(() => readFileSync(join(root, `${state}-baseline.json`)), /ENOENT/);
}));

test('security review binds security-review.md, security-review-issues.md and the run dependency scan', () => fixture((ctx) => {
  const { root, dir, put, config: taskConfig, record } = ctx;
  const config = securityConfigFor(ctx), state = securityStateFor(ctx, config);
  writeScan(root, config.scan);
  const execution = record();
  const { scan, ...withoutScan } = config;
  for (const [invalid, message] of [
    [{ ...config, report: `${dir}/final-review.md` }, /wrong review artifact paths/],
    [{ ...config, issues: `${dir}/security-issues.md` }, /wrong review artifact paths/],
    [withoutScan, /invalid security dependency scan binding/],
    [{ ...config, scan: `${dir}/dependency-scan-2.md` }, /invalid security dependency scan binding/],
    [{ ...config, scan: '.apex/work/tasks/other/dependency-scan.md' }, /invalid security dependency scan binding/],
    [{ ...config, execution }, /wrong task execution binding/],
    [{ ...config, plan: '.apex/work/plans/topic.md', index: `${dir}/task-result-index.md` }, /invalid review handoff paths/],
  ]) assert.throws(() => beginReview(root, state, invalid), message);
  assert.throws(() => beginReview(root, `${dir}/task-4-review-guard-attempt-3-iteration-2`, { ...taskConfig, execution, scan }),
    /invalid security dependency scan binding/);
  assert.throws(() => beginReview(root, `${dir}/final-review-guard-attempt-3-iteration-1`, { ...taskConfig, task: 'final', iteration: 1,
    report: `${dir}/final-review.md`, issues: `${dir}/final-review-issues.md`, scan }), /invalid security dependency scan binding/);
  assert.throws(() => readFileSync(join(root, `${state}-baseline.json`)), /ENOENT/);

  const baseline = beginReview(root, state, config);
  // For a security review the baseline's implementation field is the scan digest.
  assert.equal(baseline.implementation, createHash('sha256').update(readFileSync(join(root, config.scan))).digest('hex'));
  put(config.report, 'Issues found.\n'); put(config.issues, 'Pin the vulnerable package.\n');
  assert.equal(checkReview(root, state, `status: APPROVED\nartifact: ${config.issues}\nsignals: review:clean\n`).status, 'BLOCKED');
  const next = securityConfigFor(ctx, { iteration: 2 }), nextState = securityStateFor(ctx, next);
  beginReview(root, nextState, next);
  assert.equal(checkReview(root, nextState, `status: ISSUES_FOUND\nartifact: ${config.issues}\nsignals: review:critical\n`).status, 'ISSUES_FOUND');
  assert.equal(inspectReview(root, nextState).status, 'ISSUES_FOUND');
}));

test('a dependency scan edit during the security review blocks', () => fixture((ctx) => {
  const { root, put } = ctx;
  const config = securityConfigFor(ctx), state = securityStateFor(ctx, config);
  writeScan(root, config.scan);
  beginReview(root, state, config);
  put(config.report, 'Approved.\n');
  put(config.scan, `${readFileSync(join(root, config.scan), 'utf8')}edited during review\n`);
  const blocked = checkReview(root, state, `status: APPROVED\nartifact: ${config.report}\nsignals: review:clean\n`);
  assert.equal(blocked.status, 'BLOCKED');
  assert.equal(blocked.reason, 'cannot safely observe review repository or artifacts');
  assert.throws(() => inspectReview(root, state), { message: 'reviewed dependency scan changed' });

  const approved = securityGate(ctx, { iteration: 2 });
  assert.equal(inspectReview(root, approved.state).accepted, true);
  put(config.scan, `${readFileSync(join(root, config.scan), 'utf8')}edited after review\n`);
  assert.equal(inspectReview(root, approved.state).status, 'BLOCKED');
}));

test('the active security reference advances after a rerun without rewriting earlier guard evidence', () => fixture((ctx) => {
  const { root, dir, put } = ctx;
  const indexPath = `${dir}/task-result-index.md`;
  put(indexPath, '# Results\n');
  const first = securityGate(ctx, { status: 'ISSUES_FOUND' });
  assert.equal(setReviewReference(root, { indexPath, state: first.state }).changed, true);
  assert.equal(setReviewReference(root, { indexPath, state: first.state }).changed, false);
  const evidence = ['baseline', 'original'].map((stage) => readFileSync(join(root, `${first.state}-${stage}.json`)));
  const second = securityGate(ctx, { iteration: 2 });
  assert.throws(() => setReviewReference(root, { indexPath, state: second.state }), /refusing overwrite/);
  assert.equal(setReviewReference(root, { indexPath, state: second.state, previousState: first.state }).changed, true);
  assert.equal(setReviewReference(root, { indexPath, state: second.state, previousState: first.state }).changed, false);
  const text = readFileSync(join(root, indexPath), 'utf8');
  assert.equal(text, `# Results\nReviewer gate security: ${second.state}\n`);
  ['baseline', 'original'].forEach((stage, i) => assert.deepEqual(readFileSync(join(root, `${first.state}-${stage}.json`)), evidence[i]));
  assert.throws(() => setReviewReference(root, { indexPath, state: first.state, previousState: second.state }), /must advance/);
  put(indexPath, `${text}Reviewer gate security: ${first.state}\n`);
  assert.throws(() => setReviewReference(root, { indexPath, state: securityStateFor(ctx, { attempt: 3, iteration: 3 }), previousState: second.state }),
    /invalid or duplicate active reviewer reference/);
}));

test('real CLI begins a security review with --scan', () => fixture((ctx) => {
  const { root, put } = ctx;
  const config = securityConfigFor(ctx), state = securityStateFor(ctx, config);
  const script = new URL('../scripts/reviewer-response.mjs', import.meta.url).pathname;
  const call = (action, args = [], input = '') => JSON.parse(execFileSync(process.execPath, [script, '--repo-root', root, '--state', state, '--action', action, ...args], { input, encoding: 'utf8' }));
  writeScan(root, config.scan);
  call('begin', ['--run-id', config.runId, '--attempt', '3', '--iteration', '1', '--task', 'security', '--report', config.report, '--issues', config.issues, '--scan', config.scan]);
  put(config.report, 'Approved.\n');
  assert.equal(call('check', [], `status: APPROVED\nartifact: ${config.report}\nsignals: review:clean\n`).accepted, true);
  assert.equal(call('inspect').accepted, true);
}));

const securityGateLine = /^Reviewer gate security: .*\n/m;
for (const [mutation, message] of [
  ['missing', 'missing security reviewer gate'],
  ['duplicate', 'invalid or duplicate reviewer gate reference'],
  ['issues-found', 'invalid approval evidence for the security review'],
  ['task-proof', 'invalid approval evidence for the security review'],
  ['changed-scan', 'dependency scan changed after the security review'],
  ['changed-dependencies', 'dependency files changed after the security review; rerun the dependency scan and the security review'],
]) {
  const mutate = (ctx) => {
    const { root, put, indexPath, security, state } = ctx;
    const index = readFileSync(join(root, indexPath), 'utf8');
    if (mutation === 'missing') put(indexPath, index.replace(securityGateLine, ''));
    if (mutation === 'duplicate') put(indexPath, index.replace(securityGateLine, (line) => line + line));
    if (mutation === 'issues-found') {
      const rerun = securityGate(ctx, { iteration: 2, status: 'ISSUES_FOUND' });
      setReviewReference(root, { indexPath, state: rerun.state, previousState: security.state });
    }
    if (mutation === 'task-proof') put(indexPath, index.replace(securityGateLine, `Reviewer gate security: ${state}\n`));
    if (mutation === 'changed-scan') put(security.config.scan, `${readFileSync(join(root, security.config.scan), 'utf8')}edited after the security review\n`);
    if (mutation === 'changed-dependencies') put('package.json', '{ "dependencies": { "left-pad": "1.3.0" } }\n');
  };
  test(`final begin refuses a ${mutation} security gate`, () => handoffFixture((ctx) => {
    mutate(ctx);
    assert.throws(() => beginReview(ctx.root, ctx.finalState, ctx.finalConfig), { message });
    assert.throws(() => readFileSync(join(ctx.root, `${ctx.finalState}-baseline.json`)), /ENOENT/);
  }));
  test(`verifyImplementReviews refuses a ${mutation} security gate after final approval`, () => handoffFixture((ctx) => {
    ctx.approveFinal();
    assert.equal(ctx.verify().status, 'APPROVED');
    mutate(ctx);
    assert.throws(() => ctx.verify(), { message });
  }));
}

test('the final handoff binds the active security proof', () => handoffFixture((ctx) => {
  const { root, indexPath, security, approveFinal, verify } = ctx;
  approveFinal();
  const rerun = securityGate(ctx, { iteration: 2 });
  setReviewReference(root, { indexPath, state: rerun.state, previousState: security.state });
  assert.throws(() => verify(), { message: 'reviewed task handoff changed' });
}));

for (const [attempt, manifestRunId, expected] of [
  [2, 'test-run', null],
  [4, 'test-run', /security reviewer gate is from a future attempt/],
  [2, null, /missing work artifact/],
  [2, 'other-run', /reviewer gate run correlation mismatch/],
]) {
  test(`verifyImplementReviews checks a security gate from attempt ${attempt} against ${manifestRunId ?? 'no'} manifest`, () => handoffFixture((ctx) => {
    const { root, dir, put, indexPath, security, approveFinal, verify } = ctx;
    if (manifestRunId !== null) put(`${dir}/context/phase-implement-attempt-${attempt}.json`, JSON.stringify({ runId: manifestRunId, attempt,
      scope: { phase: 'implement', role: 'implement' }, contract: { taskResultProtocol: 2 } }));
    const other = securityGate(ctx, { attempt });
    put(indexPath, readFileSync(join(root, indexPath), 'utf8').replace(security.state, other.state));
    approveFinal();
    if (expected === null) assert.equal(verify().status, 'APPROVED');
    else assert.throws(() => verify(), expected);
  }));
}

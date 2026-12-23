#!/usr/bin/env node
// Stop-hook adapter. Keeps validate-hub.mjs portable (exit 0/1) and owns the
// harness-specific protocols here. Subprocess only: loading it reads stdin.
//
// Without `--host` (Claude Code, Codex): the project is the path argument or
// the working directory.
//   - no violations (incl. no .apex hub) -> silent, exit 0
//   - violations, not already in a stop loop -> emit {"decision":"block",...}, exit 0
//   - violations, stop_hook_active === true -> surface on stderr, exit 0 (no loop)
//
// With `--host=antigravity` (Antigravity CLI): the project folders are the
// input's `workspacePaths` and nothing else. The harness runs the hook in the
// plugin folder, so any fallback would lint the wrong project.
//   - no violations (incl. no .apex hub) -> silent, exit 0
//   - violations at the first normal end of a turn -> emit {"decision":"continue",...}, exit 0
//   - violations in any other case -> surface on stderr, exit 0 (no loop)
//   - unusable input or folder -> one stderr line saying the gate did not run, exit 0
//
// Any other `--host` value -> one stderr line, exit 0, no linting.
// Its own crash (e.g. wrong plugin root) -> node errors non-zero, never exit 2.
import { realpathSync } from 'node:fs';
import { isAbsolute } from 'node:path';
import { collectViolations } from './validate-hub.mjs';

async function readStdinAsync() {
  const chunks = [];
  for await (const c of process.stdin) chunks.push(c);
  return Buffer.concat(chunks).toString('utf8');
}

function hubErrors(folder) {
  return collectViolations(folder).filter((v) => v.level === 'error').map((v) => v.msg);
}

function reasonText(messages, checkCommand) {
  return `steepy validate-hub: ${messages.length} hub violation(s):\n` +
    messages.map((msg) => `  - ${msg}`).join('\n') +
    `\nIf this turn changed the hub, fix it (or run ${checkCommand}) before ending the turn.` +
    `\nIf the user asked only for a report, or these violations were already there, list them for the user and end the turn without editing.`;
}

// `why` must stay on one line: quote received values, never pass them raw.
function reportNotRun(why) {
  process.stderr.write(`steepy validate-hub did not run: ${why}\n`);
}

function runBlockProtocol(args, raw) {
  const root = args.find((a) => !a.startsWith('--')) || process.cwd();
  let stopActive = false;
  try { stopActive = JSON.parse(raw || '{}').stop_hook_active === true; } catch { /* default false */ }

  const messages = hubErrors(root);
  if (messages.length === 0) return;
  const reason = reasonText(messages, '/steepy-apex:check');
  if (stopActive) process.stderr.write(reason + '\n');
  else process.stdout.write(JSON.stringify({ decision: 'block', reason }));
}

function runAntigravityProtocol(raw) {
  let input;
  try {
    input = JSON.parse(raw);
  } catch {
    reportNotRun('the hook input is not valid JSON');
    return;
  }
  const folders = input?.workspacePaths;
  if (!Array.isArray(folders) || folders.length === 0 ||
      !folders.every((folder) => typeof folder === 'string' && isAbsolute(folder))) {
    reportNotRun('workspacePaths is not a non-empty list of absolute folder paths');
    return;
  }

  // The linter refuses a symlinked root, so each folder is resolved first.
  const roots = [];
  for (const folder of folders) {
    try {
      roots.push(realpathSync.native(folder));
    } catch (error) {
      reportNotRun(`cannot resolve ${JSON.stringify(folder)} (${error.code})`);
      return;
    }
  }

  const messages = roots.flatMap((root, i) =>
    hubErrors(root).map((msg) => (folders.length > 1 ? `${folders[i]}: ${msg}` : msg)));
  if (messages.length === 0) return;
  const reason = reasonText(messages, '/check');
  const { continuationActive, terminationReason } = input;
  const endedNormally = terminationReason === undefined || terminationReason === 'NO_TOOL_CALL';
  if (continuationActive !== true && endedNormally) {
    process.stdout.write(JSON.stringify({ decision: 'continue', reason }));
  } else {
    process.stderr.write(reason + '\n');
  }
}

const args = process.argv.slice(2);
const hostArg = args.find((a) => a === '--host' || a.startsWith('--host='));
const raw = await readStdinAsync().catch(() => '');

if (hostArg === undefined) runBlockProtocol(args, raw);
else if (hostArg === '--host=antigravity') runAntigravityProtocol(raw);
else reportNotRun(`unsupported ${JSON.stringify(hostArg)}`);
process.exit(0);

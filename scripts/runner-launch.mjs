// Launch settings a runner resolves once, before it starts a child: a bounded
// probe of a harness command and, from it, the Codex model and effort choice.
import { spawn } from 'node:child_process';

import { EFFORT_LEVELS, selectCodexTierModels } from '../adapters/model-mappings.mjs';

export function boundedProbe(command, args, { cwd, timeoutMs, maxBuffer }) {
  return new Promise((resolve) => {
    let child;
    let stdout = '';
    let stdoutBytes = 0;
    let settled = false;
    let timer;
    const settle = (result) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(result);
    };
    const killProbeGroup = () => {
      if (!child) return;
      if (process.platform !== 'win32' && Number.isSafeInteger(child.pid) && child.pid > 0) {
        try {
          process.kill(-child.pid, 'SIGKILL');
          return;
        } catch {
          // Fall through to the direct-child boundary if group signalling races exit.
        }
      }
      try { child.kill('SIGKILL'); } catch { /* a concurrent exit is already bounded */ }
    };
    try {
      child = spawn(command, args, {
        cwd,
        detached: process.platform !== 'win32',
        stdio: ['ignore', 'pipe', 'ignore'],
        windowsHide: true,
      });
    } catch (error) {
      settle({ status: null, stdout, error });
      return;
    }
    // Listen first: with no file descriptor left, the child has no pipe at all
    // and only this event reports it.
    child.once('error', (error) => settle({ status: null, stdout, error }));
    if (!child.stdout) return;
    // Decode across chunks, so a split character stays whole.
    child.stdout.setEncoding('utf8');
    child.stdout.on('data', (chunk) => {
      stdoutBytes += Buffer.byteLength(chunk);
      if (stdoutBytes > maxBuffer) {
        killProbeGroup();
        settle({ status: null, stdout, error: new Error('probe output overflow') });
        return;
      }
      stdout += chunk;
    });
    child.once('close', (status, signal) => settle({ status, stdout, signal }));
    timer = setTimeout(() => {
      killProbeGroup();
      settle({ status: null, stdout, signal: 'SIGKILL', error: new Error('probe timeout') });
    }, timeoutMs);
  });
}

// Refuses a user's --effort choice that a run on this harness cannot honour.
export function assertRunnerEffort(harness, effort) {
  if (effort === undefined) return;
  if (!EFFORT_LEVELS.includes(effort)) {
    throw new TypeError(`--effort must be one of ${EFFORT_LEVELS.join(', ')}`);
  }
  if (harness === 'opencode') throw new TypeError('--effort is not supported for opencode');
}

const CODEX_LIST_LIMITS = Object.freeze({ timeoutMs: 10000, maxBuffer: 16 * 1024 * 1024 });
const CODEX_HELP_LIMITS = Object.freeze({ timeoutMs: 5000, maxBuffer: 1024 * 1024 });
const EFFORT_OPTION = /(?:^|\s)--effort\b/m;
const NO_EFFORT_REASON = 'this codex exec has no --effort; it needs Codex 0.180.0 or later';

const succeeded = (result) => result.status === 0 && !result.signal && !result.error;

// Why the model list cannot be used, or null. A fixed sentence on purpose: the
// command's output is external input and is never copied into a status line.
function listFailure(result) {
  if (succeeded(result)) return null;
  const command = 'codex debug models';
  if (result.error?.message === 'probe timeout') return `${command} timed out`;
  if (result.error?.message === 'probe output overflow') return `${command} printed too much`;
  if (result.error) return `${command} did not start`;
  if (result.signal) return `${command} was stopped by a signal`;
  return `${command} failed (exit ${result.status})`;
}

// What a run needs before its first child. `effort` is what headlessCommand
// takes: undefined for the tier's own, a level for the user's option, null for none.
export async function resolveRunnerLaunch(harness, { cwd, effort, probe = boundedProbe }) {
  assertRunnerEffort(harness, effort);
  if (harness !== 'codex') return Object.freeze({ effort, effortReason: null });

  // A probe that fails in any way costs the run its list, never the run.
  const ask = async (args, limits) => {
    try {
      return await probe('codex', args, { cwd, ...limits });
    } catch (error) {
      return { status: null, stdout: '', error };
    }
  };
  const [list, help] = await Promise.all([
    ask(['debug', 'models'], CODEX_LIST_LIMITS),
    ask(['exec', '--help'], CODEX_HELP_LIMITS),
  ]);
  const { models, sources } = selectCodexTierModels(list.stdout, listFailure(list));
  const takesEffort = succeeded(help) && EFFORT_OPTION.test(help.stdout);
  return Object.freeze({
    modelMappings: models,
    modelSources: sources,
    effort: takesEffort ? effort : null,
    effortReason: takesEffort ? null : NO_EFFORT_REASON,
  });
}

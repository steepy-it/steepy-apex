#!/usr/bin/env node
// Claude Code PreToolUse hook (dev-only, registered in .claude/settings.json — never
// hooks/hooks.json, which ships to plugin users). On `main`, blocks a `git push` that
// updates `main` when the plugin version has not moved relative to origin/main, so Claude
// asks the user whether to bump before pushing. Everything else must never block: a command
// that only mentions a push, a push of another branch or a tag, a deletion, a dry run,
// non-main branches, another repository, a numerically increased valid version, or
// unavailable read/parse/git context. Known invalid versions and downgrades are policy
// failures, not absence.
import { readFileSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import { parseVersion, validateVersionTransition } from './version-policy.mjs';
import { isDirectRun } from './direct-run.mjs';

// Kept as path segments for the filesystem read (join() normalizes separators per
// platform) and re-joined with '/' for the git object-path syntax, which always uses
// forward slashes regardless of OS.
const PLUGIN_MANIFEST_PARTS = ['.claude-plugin', 'plugin.json'];
const PLUGIN_MANIFEST_GIT_PATH = PLUGIN_MANIFEST_PARTS.join('/');

// Git options that take their value from the next word, before and after `push`.
const GIT_VALUE_OPTIONS = new Set(['-C', '-c', '--git-dir', '--work-tree', '--namespace']);
const PUSH_VALUE_OPTIONS = new Set(['-o', '--push-option', '--receive-pack', '--exec', '--repo']);

// Splits a shell command line into simple commands, each a list of words. It knows quotes,
// escapes, comments, separators and here-documents, and expands nothing: enough to tell a
// push from text that mentions one, not a shell parser. A push inside `bash -c "…"` is text.
function simpleCommands(command) {
  const text = command.replace(/<<-?[ \t]*(['"]?)(\w+)\1([^\n]*)\n(?:[\s\S]*?\n)?[ \t]*\2(?![^\n])/g, '$3');
  const commands = [[]];
  let word = null;
  const add = (part) => { word = (word ?? '') + part; };
  const endWord = () => {
    if (word !== null) commands.at(-1).push(word);
    word = null;
  };
  for (let i = 0; i < text.length; i += 1) {
    const char = text[i];
    if (char === '\\') {
      i += 1;
      if (text[i] !== '\n') add(text[i] ?? '');
    } else if (char === "'" || char === '"') {
      add('');
      for (i += 1; i < text.length && text[i] !== char; i += 1) {
        if (char === '"' && text[i] === '\\') i += 1;
        add(text[i] ?? '');
      }
    } else if (char === '#' && word === null) {
      while (i + 1 < text.length && text[i + 1] !== '\n') i += 1;
    } else if (char === '&' && (text[i - 1] === '>' || text[i + 1] === '>')) {
      add(char); // a redirection such as `2>&1`, not a separator
    } else if ('\n;|&()`'.includes(char)) {
      endWord();
      commands.push([]);
    } else if (/\s/.test(char)) {
      endWord();
    } else {
      add(char);
    }
  }
  endWord();
  return commands;
}

// Whether the words after `push` update the remote `main` from a checkout of `main`.
function updatesMain(args) {
  const positional = [];
  for (let i = 0; i < args.length; i += 1) {
    if (PUSH_VALUE_OPTIONS.has(args[i]) || /^\d*[<>]+$/.test(args[i])) i += 1;
    else if (!/^(?:-|[\d&]*[<>])/.test(args[i])) positional.push(args[i]);
  }
  const has = (...options) => options.some((option) => args.includes(option));
  if (has('-d', '--delete', '-n', '--dry-run')) return false;
  if (has('--all', '--branches', '--mirror')) return true;
  const refspecs = positional.slice(1); // the first one is the remote
  if (refspecs.length === 0) return !has('--tags');
  return refspecs.some((refspec) => {
    const [source, target = source] = refspec.replace(/^\+/, '').split(':');
    return source !== '' && ['main', 'refs/heads/main', 'HEAD', '@'].includes(target);
  });
}

// The directories where `command` runs a push that updates `main`, following `cd` and
// `git -C`. Shared by shouldBlock() and main(), so the two never drift.
function mainPushDirectories(command, cwd = process.cwd()) {
  if (typeof command !== 'string' || !command.includes('push')) return [];
  const directories = [];
  let here = cwd;
  for (const words of simpleCommands(command)) {
    if (words[0] === 'cd') here = resolve(here, (words[1] ?? '~').replace(/^~(?=\/|$)/, homedir()));
    for (let i = words.indexOf('git'); i !== -1; i = words.indexOf('git', i + 1)) {
      let directory = here;
      let at = i + 1;
      while (words[at]?.startsWith('-')) {
        if (words[at] === '-C') directory = resolve(directory, words[at + 1] ?? '');
        at += GIT_VALUE_OPTIONS.has(words[at]) ? 2 : 1;
      }
      if (words[at] === 'push' && updatesMain(words.slice(at + 1))) directories.push(directory);
    }
  }
  return directories;
}

// Pure decision function: no I/O, fully testable with plain fixtures.
export function shouldBlock({ command, branch, headVersion, originVersion }) {
  const isPush = mainPushDirectories(command).length > 0;
  const isMain = branch === 'main';
  const bothKnown = headVersion !== undefined && originVersion !== undefined;
  if (!isPush || !isMain || !bothKnown) return { block: false, reason: '' };
  try {
    validateVersionTransition(headVersion, originVersion);
  } catch (error) {
    let versions = '';
    try {
      parseVersion(headVersion);
      parseVersion(originVersion);
      versions = ` (${headVersion} vs ${originVersion})`;
    } catch { /* Do not echo malformed manifest values into hook diagnostics. */ }
    return {
      block: true,
      reason:
        `steepy push-version-guard: ${error.message} relative to origin/main${versions}. ` +
        `Ask the user whether to bump patch, minor, ` +
        `or major (default suggestion: patch). To bump: run ` +
        `\`node scripts/bump-version.mjs patch\` (or minor/major) and add a matching ` +
        `\`## vX.Y.Z\` section to CHANGELOG.md, then push again.`,
    };
  }
  return { block: false, reason: '' };
}

async function readStdin() {
  const chunks = [];
  for await (const chunk of process.stdin) chunks.push(chunk);
  return Buffer.concat(chunks).toString('utf8');
}

// A failing sync git call (e.g. cwd is not a repo, or a ref is missing) would otherwise
// leak a raw "fatal: ..." line: Node's execFileSync/execSync default stdio sends stderr
// straight to the PARENT's stderr (this hook's own stderr) unless stdio is overridden,
// even though the resulting thrown Error is caught by main()'s fail-open try/catch below.
// Silence it explicitly on every git call this script makes.
const GIT_STDIO = ['ignore', 'pipe', 'ignore'];

// Reads the branch and the two versions of the repository that contains `directory` and
// applies the decision. Returns the block reason, or '' when the push may go.
function blockReason(command, directory) {
  try {
    const git = (...args) => execFileSync('git', args, { cwd: directory, encoding: 'utf8', stdio: GIT_STDIO });
    const branch = git('rev-parse', '--abbrev-ref', 'HEAD').trim();
    if (branch !== 'main') return '';
    const top = git('rev-parse', '--show-toplevel').trim();
    const headVersion = JSON.parse(readFileSync(join(top, ...PLUGIN_MANIFEST_PARTS), 'utf8')).version;
    const originVersion = JSON.parse(git('show', `origin/main:${PLUGIN_MANIFEST_GIT_PATH}`)).version;
    return shouldBlock({ command, branch, headVersion, originVersion }).reason;
  } catch {
    return '';
  }
}

// Thin orchestrator: finds the pushes in the PreToolUse stdin payload and checks each one's
// repository. Returns the process exit code (2 to block, 0 otherwise) rather than exiting
// itself, so tests can call it directly. Fail-open: any error along the way
// (malformed/empty stdin, missing/unreadable plugin.json, git not a repo, missing
// origin/main ref) is swallowed and exits 0 — this hook must never brick an unrelated Bash
// call or a legitimate push. This hook's matcher is "Bash", so it runs on every Bash call:
// without a push in the command it does no git or file I/O.
export async function main() {
  try {
    const raw = await readStdin();
    const command = raw.trim() ? JSON.parse(raw)?.tool_input?.command : undefined;
    for (const directory of mainPushDirectories(command)) {
      const reason = blockReason(command, directory);
      if (reason) {
        process.stderr.write(`${reason}\n`);
        return 2;
      }
    }
    return 0;
  } catch {
    return 0;
  }
}

if (isDirectRun(import.meta.url)) {
  main().then((code) => process.exit(code));
}

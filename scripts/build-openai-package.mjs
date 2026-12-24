#!/usr/bin/env node
// Builds the ZIP for the OpenAI plugin directory from one commit. The directory does not
// read GitHub: every version is uploaded by hand at platform.openai.com/plugins, and the
// Release workflow attaches this ZIP to the GitHub Release so it is ready for that.
//
// The package is the commit's tracked tree cut down to an allowlist, plus a rewritten
// `.codex-plugin/plugin.json`: no hooks, which the directory refuses, and the listing.
// `git archive` reads the commit alone, so the working tree and the index do not matter
// and the same commit always gives the same bytes. Needs Git 2.38 (`--add-virtual-file`).
import { spawnSync } from 'node:child_process';
import { resolve } from 'node:path';
import { parseArgs } from 'node:util';
import { isDirectRun } from './direct-run.mjs';
import { extractSection } from './extract-changelog.mjs';

const PREFIX = 'steepy build-openai-package: ';
const USAGE = 'usage: node scripts/build-openai-package.mjs [--source <commit>] --output <file.zip>';
const MANIFEST = '.codex-plugin/plugin.json';

// Root-anchored: an entry ending in `/` keeps that directory, any other keeps that file.
const PACKAGED = Object.freeze([
  'adapters/', 'docs/', 'scripts/', 'skills/', 'templates/', 'assets/plugin-icon.png',
  'package.json', 'README.md', 'CHANGELOG.md', 'CONTRIBUTING.md', 'LICENSE', 'NOTICE', 'PRIVACY.md', 'SECURITY.md',
]);
// Maintainer documents stay out, except the one that README.md links.
const MAINTAINER_DOCS = 'docs/maintainers/';
const LINKED_MAINTAINER_DOC = 'docs/maintainers/inception-acceptance.md';

const PUBLISHER = 'Alessandro Petrini';

// What the public listing says. Limits: 30 characters for the short description, 4,000 for
// the long one, 3 prompts of 128, 20 capabilities of 120 (developers.openai.com/plugins).
const LISTING = Object.freeze({
  shortDescription: 'Keep coding agents on track',
  longDescription: `Steepy Apex keeps your coding agent's project knowledge small, routed and checked.

It sets up a versioned .apex/ hub in your repository: a short index that routes each area of the code to its standard and its specialist agent, plus a glossary and conventions. Each task loads only the standard for the area it touches. A local check confirms that links, routing and cited code paths still hold, so docs and code do not drift apart silently.

Work scales with the task. Small fixes go straight to work. Larger changes get a spec, a plan, tests and a review. Autonomous runs start only from a spec or a goal you approve, on a branch, and keep the sandbox and the permission checks on.

Skills: inception, init, discovery, check, new-surface, brainstorm, plan, implement, review, security, loop-engineer.

Requirements and limits: runs local Node.js scripts and Git in your repository, so it needs Node.js 24 or later and Git, and works only in local threads of the desktop app. Autonomous runs support macOS and Linux. Automatic area detection covers JavaScript workspaces; other stacks declare their areas during setup.

No server and no telemetry: specs, plans and logs stay in your repository. Open source under Apache-2.0.`,
  developerName: PUBLISHER,
  category: 'Developer Tools',
  capabilities: [
    'Set up a project knowledge hub',
    'Check docs against code',
    'Plan, implement and review changes',
    'Review code for security problems',
    'Run bounded autonomous loops',
  ],
  defaultPrompt: [
    'Set up steepy-apex in this project and write its first rules',
    'Check that the project rules still match the code',
    'Plan a new feature with steepy-apex before writing code',
  ],
});

export function openaiPaths(paths) {
  return paths.filter(
    (path) => PACKAGED.some((entry) => (entry.endsWith('/') ? path.startsWith(entry) : path === entry))
      && (!path.startsWith(MAINTAINER_DOCS) || path === LINKED_MAINTAINER_DOC),
  );
}

export function openaiManifest({ hooks, ...manifest }, notes) {
  const url = manifest.repository;
  return {
    ...manifest,
    author: { name: PUBLISHER, email: 'info@steepy.it', url },
    requires_local_executor: true,
    interface: {
      ...manifest.interface,
      ...LISTING,
      websiteURL: url,
      supportURL: `${url}/issues`,
      privacyPolicyURL: `${url}/blob/main/PRIVACY.md`,
      termsOfServiceURL: `${url}/blob/main/LICENSE`,
    },
    ...(notes ? { publication: { release_notes: notes } } : {}),
  };
}

// The changelog section as plain text: one line per bullet, link and bold text without markup.
export function releaseNotes(changelog, version) {
  const section = extractSection(changelog, version);
  return section && section
    .replace(/\n[ \t]+(?=\S)/g, ' ')
    .replace(/\[([^\]]+)\]\([^)]*\)/g, '$1')
    .replaceAll('**', '');
}

class PackageError extends Error {}

function git(args, cwd) {
  const result = spawnSync('git', args, {
    cwd,
    encoding: 'utf8',
    env: { ...process.env, GIT_LITERAL_PATHSPECS: '1' },
    maxBuffer: 64 * 1024 * 1024,
  });
  if (result.error || result.status !== 0) {
    throw new PackageError(`git ${args[0]} failed: ${(result.error?.message ?? result.stderr).trim()}`);
  }
  return result.stdout;
}

function build(source, output) {
  const top = git(['rev-parse', '--show-toplevel']).trim();
  let sha;
  try {
    sha = git(['rev-parse', '--verify', '--quiet', `${source}^{commit}`], top).trim();
  } catch {
    throw new PackageError('source is not a commit');
  }
  const paths = openaiPaths(git(['ls-tree', '-r', '-z', '--name-only', sha], top).split('\0').filter(Boolean));
  const manifest = JSON.parse(git(['show', `${sha}:${MANIFEST}`], top));
  const notes = releaseNotes(git(['show', `${sha}:CHANGELOG.md`], top), manifest.version);
  const content = `${JSON.stringify(openaiManifest(manifest, notes), null, 2)}\n`;
  git(['archive', '--format=zip', `--output=${output}`, `--add-virtual-file=${MANIFEST}:${content}`, sha, '--', ...paths], top);
  return `built ${output} (${manifest.version}, ${paths.length + 1} files, commit ${sha})`;
}

// Thin CLI. Exit codes: 0 built; 1 Git or source failure; 2 usage.
export function main(argv = process.argv.slice(2)) {
  let values;
  try {
    ({ values } = parseArgs({
      args: argv,
      strict: true,
      allowPositionals: false,
      options: { source: { type: 'string', default: 'HEAD' }, output: { type: 'string' } },
    }));
  } catch {
    values = {};
  }
  if (!values.output || values.source.startsWith('-')) {
    console.error(PREFIX + USAGE);
    return 2;
  }
  try {
    console.log(PREFIX + build(values.source, resolve(values.output)));
    return 0;
  } catch (error) {
    console.error(PREFIX + error.message);
    return 1;
  }
}

if (isDirectRun(import.meta.url)) process.exit(main());

// Steepy Apex — OpenCode adapter (OpenCode 2.x plugin API).
//
// A zero-dependency, plain-ESM OpenCode plugin. It wires discovery, invocation
// ergonomics, and bootstrap injection for the shared canonical `skills/` core;
// it holds no workflow behavior of its own (that lives in `skills/`).
//
// Surface: adapters (.apex/standards/adapters.md). Core rule is fail-open —
// every optional host API is behind a capability check and the module no-ops
// safely on a stub or empty context. Node built-ins only, no build step.
//
// Shape (https://opencode.ai/docs/build/plugins/server): a default export with
// a stable `id` and `setup(ctx)`. The host's `Plugin.define` returns its
// argument unchanged, so the plain object needs no `@opencode/plugin` import.
// OpenCode 1.x cannot load this shape; its last release is steepy-apex v1.5.1.

import { fileURLToPath } from 'node:url';
import { basename, dirname, join, parse, resolve, sep } from 'node:path';
import {
  closeSync, constants, fstatSync, lstatSync, openSync, readFileSync, readSync, readdirSync,
} from 'node:fs';
import { PROVIDER_MODEL_MAPPINGS, tierModelsForProvider } from '../model-mappings.mjs';

// Resolve the package's own location from this module's URL — never a hardcoded
// or cwd-relative path. This file lives at <root>/adapters/opencode/, so the
// package root is two directories up.
const HERE = dirname(fileURLToPath(import.meta.url)); // <root>/adapters/opencode
const PACKAGE_ROOT = dirname(dirname(HERE)); // <root>
const SKILLS_DIR = join(PACKAGE_ROOT, 'skills');

// The eleven canonical skills, invocation order per the routing chain.
const SKILL_NAMES = [
  'inception', 'init', 'check', 'new-surface', 'discovery', 'brainstorm',
  'plan', 'implement', 'review', 'loop-engineer', 'security',
];

// The marker is bootstrap content, not ownership evidence. The WeakSet below
// recognizes only exact parts this adapter injected into a live model request.
const BOOTSTRAP_MARKER = '<!-- steepy-apex:bootstrap -->';
const injectedBootstrapParts = new WeakSet();
const MAX_AGENT_BYTES = 1024 * 1024;
const MAX_DIAGNOSTICS = 8;
const MAX_DIAGNOSTIC_CHARS = 256;

// Built once per process (not per request), then cached.
let bootstrapBlock;
function getBootstrapBlock() {
  if (bootstrapBlock !== undefined) return bootstrapBlock;
  bootstrapBlock = [
    BOOTSTRAP_MARKER,
    'Steepy Apex is installed in this session (OpenCode adapter).',
    `Engine root: ${PACKAGE_ROOT}`,
    'Before touching code, read applicable `AGENTS.md` files in root-to-project order.',
    'Locate and run the project canonical bootstrap under `.agents/skills`.',
    'If that bootstrap is unavailable, fall back to `.apex/_INDEX.md`, execute the relevant',
    'owning standard inline, and declare the inline-standard degradation.',
    '',
    'Skills: invoke any of the eleven steepy-apex skills with the native `skill` tool,',
    'or via the registered `steepy-apex-<skill>` commands',
    `(${SKILL_NAMES.join(', ')}), passing arguments through.`,
    '',
    'Harness capabilities:',
    '- Subagent dispatch (D1): available natively — dispatch specialists with the `subagent`',
    '  tool rather than running everything inline. Subagents always run in the background:',
    '  when the next step needs the result, end your turn and continue when its',
    '  `<background-result>` message arrives. Never do the dispatched work yourself meanwhile.',
    '- Per-dispatch tier choice (D2): available when the session model comes from a mapped',
    `  provider (${Object.keys(PROVIDER_MODEL_MAPPINGS).join(', ')}); pin one with \`model\` in`,
    '  `opencode.json`. The plugin then registers the tier trio `steepy-cheap` /',
    "  `steepy-standard` / `steepy-most-capable` on the provider's concrete models — that trio",
    '  is the per-dispatch tier choice, made by dispatching the matching agent by name.',
    "  The project's hub surface agents register at their frontmatter tier (agent-static),",
    '  so dispatching a specialist by name runs it at that registered tier, not at a',
    '  per-dispatch one.',
    "  Reconciliation: when a task's Complexity tier differs from the dispatched surface",
    "  agent's registered tier, dispatch the matching `steepy-<tier>` agent carrying the same",
    '  implementer prompt — the task brief plus the owning surface standard transport the',
    '  specialist contract — and record the specialist-prompt degradation in the ledger.',
    '  On an unmapped provider nothing tier-related registers and every dispatch',
    '  degrades to the session model (declared degradation).',
    '- Interactive questions (D3): ask in plain text, one at a time, with numbered',
    '  options and a recommendation.',
    '- Coherence gate (D4): this adapter wires no end-of-turn hook, so the hub gate runs at',
    '  `check` / `review` time (scripts/validate-hub.mjs); the RELEASE.md capability',
    '  matrix records the canary verdict for this harness.',
    '',
  ].join('\n');
  return bootstrapBlock;
}

// --- diagnostics ------------------------------------------------------------
// The V2 plugin context has no logger, so warnings go to the server's stderr
// (`opencode --standalone --print-logs` shows them), never to stdout: a private
// server reports its address there. Host state rebuilds replay discovery, so
// each distinct warning is written once and the total per load is capped.
function diagnosticReporter() {
  const seen = new Set();
  return (code, path) => {
    const label = typeof path === 'string' ? basename(path) : 'unknown';
    const message = `steepy-apex: adapter skipped ${label}: ${code}`.slice(0, MAX_DIAGNOSTIC_CHARS);
    if (seen.has(message) || seen.size >= MAX_DIAGNOSTICS) return;
    seen.add(message);
    try {
      console.warn(message);
    } catch {
      // Logging is optional evidence; the adapter stays fail-open if it rejects.
    }
  };
}

// --- frontmatter --------------------------------------------------------------
// The scalar forms steepy-apex files use: plain, quoted, and block (`>-`, `|`).
function scalarFrontmatterValue(raw) {
  const text = raw.trim();
  const single = /^'((?:[^']|'')*)'/.exec(text);
  if (single) return single[1].replaceAll("''", "'");
  const double = /^"(?:[^"\\]|\\.)*"/.exec(text);
  if (double) {
    try { return JSON.parse(double[0]); } catch { return double[0].slice(1, -1); }
  }
  return text.split(/\s+#/, 1)[0].trim();
}

// `---\nkey: value\n---\nbody` → `{ fields, body }`; undefined when unparsable.
function parseFrontmatter(content) {
  const match = /^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)([\s\S]*)$/.exec(content);
  if (!match) return undefined;
  const fields = {};
  const lines = match[1].split(/\r?\n/);
  for (let i = 0; i < lines.length; i += 1) {
    const kv = /^([A-Za-z][A-Za-z0-9_-]*):[ \t]*(.*)$/.exec(lines[i]);
    if (!kv) continue;
    const block = /^([>|])[+-]?\s*$/.exec(kv[2]);
    if (!block) {
      fields[kv[1]] = scalarFrontmatterValue(kv[2]);
      continue;
    }
    const parts = [];
    while (i + 1 < lines.length && /^(?:\s|$)/.test(lines[i + 1])) parts.push(lines[i += 1].trim());
    fields[kv[1]] = parts.join(block[1] === '>' ? ' ' : '\n').trim();
  }
  return { fields, body: match[2].trim() };
}

// --- skills and commands ------------------------------------------------------
// User and project skills or commands with the same name load after plugins and
// replace these entries, so the adapter only has to spare what is already there.
function readSkills(diagnose) {
  const skills = [];
  for (const id of SKILL_NAMES) {
    const path = join(SKILLS_DIR, id, 'SKILL.md');
    let parsed;
    try {
      parsed = parseFrontmatter(readFileSync(path, 'utf8'));
    } catch {
      // Reported below, like a file without frontmatter.
    }
    if (!parsed) {
      diagnose('skill-unreadable', join(SKILLS_DIR, id));
      continue;
    }
    skills.push({
      id, name: parsed.fields.name ?? id, description: parsed.fields.description, path, content: parsed.body,
    });
  }
  return skills;
}

function addSkills(editor, skills) {
  for (const skill of skills) {
    if (!editor.get(skill.id)) editor.add({ ...skill });
  }
}

function addCommands(editor, ctx) {
  for (const name of SKILL_NAMES) {
    editor.add({
      name: `steepy-apex-${name}`,
      description: `Run the steepy-apex ${name} skill.`,
      execute: async ({ sessionID, prompt, delivery }) => {
        await ctx.session.prompt({
          ...prompt,
          sessionID,
          delivery,
          text: `Use the skill tool to run the \`${name}\` skill. Arguments: ${prompt?.text ?? ''}`,
        });
      },
    });
  }
}

// --- D2 agent registration --------------------------------------------------
// Registers dispatchable subagents, never replacing a same-named one. The tier
// trio registers only while the provider in use is mapped; anything else
// registers nothing tier-related (SC5). Project hub agents register only when
// <project>/.apex exists, with the frontmatter tier word (haiku/sonnet/opus)
// mapped through that provider's concrete ids — a non-tier word, or an unmapped
// provider, registers without a model (declared session-model degradation).
// OpenCode 2 itself skips a descriptor whose `model` is a tier word, so this is
// the only path that loads the hub's specialists.
const TIER_ORDER = ['cheap', 'standard', 'most-capable'];
const FRONTMATTER_TIER_BY_WORD = Object.freeze({ haiku: 'cheap', sonnet: 'standard', opus: 'most-capable' });

// Resolve each package-relative namespace component with lstat: a symlink or
// non-directory is invalid, and only an actual ENOENT is absence. The project
// root is included so a host-supplied alias cannot redirect discovery. Inspect
// the raw native-platform components first: resolve() would otherwise erase a
// symlink or non-directory followed by `..` before it could be rejected.
function physicalDirectoryState(project, components, diagnose) {
  const lexicalRoot = parse(project).root;
  const lexicalTail = project.slice(lexicalRoot.length);
  const lexicalComponents = sep === '\\' ? lexicalTail.split(/[\\/]+/) : lexicalTail.split(sep);
  if (lexicalComponents.some((component) => component === '..')) {
    diagnose('unsafe-parent-traversal', project);
    return { state: 'invalid' };
  }

  const absoluteProject = resolve(project);
  const filesystemRoot = parse(absoluteProject).root;
  let current = filesystemRoot;
  const paths = [filesystemRoot];
  for (const component of absoluteProject.slice(filesystemRoot.length).split(sep)) {
    if (component.length === 0) continue;
    current = join(current, component);
    paths.push(current);
  }
  for (const component of components) {
    current = join(current, component);
    paths.push(current);
  }
  for (const path of paths) {
    let descriptor;
    try {
      descriptor = lstatSync(path);
    } catch (error) {
      if (error?.code === 'ENOENT') return { state: 'absent' };
      diagnose('directory-unreadable', path);
      return { state: 'invalid' };
    }
    if (descriptor.isSymbolicLink() || !descriptor.isDirectory()) {
      diagnose('unsafe-directory-ancestor', path);
      return { state: 'invalid' };
    }
  }
  return { state: 'present', path: current };
}

// lstat rejects links before open; O_NOFOLLOW narrows the replacement race,
// O_NONBLOCK makes a replaced FIFO harmless, and fstat verifies the opened
// descriptor itself. The incremental cap catches growth after the pre-read size
// check. Node has no portable openat walk, so ancestor replacement remains a
// documented best-effort boundary rather than a claimed race-free sandbox.
function readOrdinaryFileBounded(path, diagnose) {
  let before;
  try {
    before = lstatSync(path);
  } catch {
    diagnose('entry-unreadable', path);
    return undefined;
  }
  if (before.isSymbolicLink() || !before.isFile()) {
    diagnose('entry-not-ordinary-file', path);
    return undefined;
  }
  if (before.size > MAX_AGENT_BYTES) {
    diagnose('entry-too-large', path);
    return undefined;
  }

  let fd;
  try {
    const noFollow = typeof constants.O_NOFOLLOW === 'number' ? constants.O_NOFOLLOW : 0;
    const nonBlock = typeof constants.O_NONBLOCK === 'number' ? constants.O_NONBLOCK : 0;
    fd = openSync(path, constants.O_RDONLY | noFollow | nonBlock);
    const opened = fstatSync(fd);
    if (!opened.isFile() || opened.size > MAX_AGENT_BYTES) {
      diagnose(opened.isFile() ? 'entry-too-large' : 'entry-not-ordinary-file', path);
      return undefined;
    }

    const chunks = [];
    let total = 0;
    while (total <= MAX_AGENT_BYTES) {
      const chunk = Buffer.allocUnsafe(Math.min(64 * 1024, (MAX_AGENT_BYTES + 1) - total));
      const count = readSync(fd, chunk, 0, chunk.length, null);
      if (count === 0) break;
      total += count;
      if (total > MAX_AGENT_BYTES) {
        diagnose('entry-grew-too-large', path);
        return undefined;
      }
      chunks.push(chunk.subarray(0, count));
    }
    return Buffer.concat(chunks, total).toString('utf8');
  } catch {
    diagnose('entry-open-failed', path);
    return undefined;
  } finally {
    if (fd !== undefined) {
      try { closeSync(fd); } catch { /* fail-open */ }
    }
  }
}

function agentEntriesFromDirectory(agentsDir, tierModels, diagnose) {
  let files;
  try {
    files = readdirSync(agentsDir);
  } catch {
    diagnose('directory-read-failed', agentsDir);
    return []; // present-but-unreadable is invalid.
  }
  const entries = [];
  for (const file of files) {
    if (typeof file !== 'string' || !file.endsWith('.md')) continue;
    const path = join(agentsDir, file);
    const content = readOrdinaryFileBounded(path, diagnose);
    if (content === undefined) continue;
    const parsed = parseFrontmatter(content);
    if (!parsed) {
      diagnose('descriptor-parse-failed', path);
      continue;
    }
    // OpenCode agent identity is its native filename.
    const name = file.slice(0, -'.md'.length);
    if (name.length === 0) {
      diagnose('missing-native-identity', path);
      continue;
    }
    const { description, mode, model } = parsed.fields;
    if (mode !== 'subagent') {
      diagnose('invalid-native-mode', path);
      continue;
    }
    const tier = Object.hasOwn(FRONTMATTER_TIER_BY_WORD, model ?? '') ? FRONTMATTER_TIER_BY_WORD[model] : undefined;
    entries.push({ name, description, system: parsed.body, model: tier && tierModels?.[tier] });
  }
  return entries;
}

// Project specialists are read only from OpenCode's native namespace.
function projectAgentEntries(project, tierModels, diagnose) {
  if (typeof project !== 'string' || project.length === 0) return [];
  const hub = physicalDirectoryState(project, ['.apex'], diagnose);
  if (hub.state !== 'present') return [];
  const native = physicalDirectoryState(project, ['.opencode', 'agents'], diagnose);
  if (native.state !== 'present') return [];
  return agentEntriesFromDirectory(native.path, tierModels, diagnose);
}

function tierAgentEntries(tierModels) {
  if (!tierModels) return [];
  return TIER_ORDER.map((tier) => ({
    name: `steepy-${tier}`,
    description: `Steepy Apex dispatched specialist at the ${tier} tier.`,
    system: `steepy-apex dispatched specialist at tier ${tier}; follow the brief`,
    model: tierModels[tier],
  }));
}

function addAgents(editor, entries) {
  for (const { name, description, system, model } of entries) {
    if (editor.get(name)) continue; // never overwrite an existing agent entry
    editor.update(name, (agent) => {
      agent.mode = 'subagent';
      agent.system = system;
      if (description) agent.description = description;
      if (model) {
        const slash = model.indexOf('/');
        agent.model = { providerID: model.slice(0, slash), id: model.slice(slash + 1) };
      }
    });
  }
}

// Client calls answer with the value or with `{ data }`, by endpoint.
const unwrap = (answer) => answer?.data ?? answer;

// --- bootstrap injection ------------------------------------------------------
// The host builds a fresh request for every model step and never stores what a
// hook adds, so the block is prepended to the first user message each time. The
// text and its position are stable, which keeps the provider's prompt cache.
function injectBootstrap(request) {
  const owned = (parts) => parts.some((part) => injectedBootstrapParts.has(part));
  const part = { type: 'text', text: getBootstrapBlock() };
  const { messages, system } = request ?? {};
  const firstUser = Array.isArray(messages) ? messages.find((message) => message?.role === 'user') : undefined;
  if (Array.isArray(firstUser?.content)) {
    if (owned(firstUser.content)) return;
    try {
      firstUser.content = [part, ...firstUser.content];
      injectedBootstrapParts.add(part);
      return;
    } catch {
      // A read-only message: fall through to the system prompt.
    }
  }
  if (!Array.isArray(system) || Object.isFrozen(system) || owned(system)) return;
  system.push(part);
  injectedBootstrapParts.add(part);
}

export default {
  id: 'steepy-apex',
  async setup(ctx = {}) {
    const diagnose = diagnosticReporter();

    // A host callback that throws fails the user's turn or disables the whole
    // plugin, and a missing or rejecting host API must not stop the others.
    const failOpen = (label, callback) => {
      const failed = () => diagnose('host-callback-failed', label);
      return (input) => {
        try {
          const result = callback(input);
          return typeof result?.then === 'function' ? result.then(undefined, failed) : result;
        } catch {
          return failed();
        }
      };
    };
    const register = async (domain, method, ...args) => {
      const label = args.length > 1 ? `${domain}.${args[0]}` : domain;
      const callback = failOpen(label, args.pop());
      try {
        if (typeof ctx[domain]?.[method] === 'function') await ctx[domain][method](...args, callback);
      } catch {
        diagnose('host-registration-failed', label);
      }
    };

    const skills = readSkills(diagnose);
    await register('skill', 'transform', (editor) => addSkills(editor, skills));
    await register('command', 'transform', (editor) => addCommands(editor, ctx));

    // The agent registry is shared by every session open in this folder, while
    // the tier models must come from the provider of the session that dispatches.
    // So the registry follows the session at work: at its prompt (an estimate,
    // in time for the first step's agent list), at each model step (exact), and
    // right before a dispatch, in case another session moved it in between.
    // A subagent's own steps never move it: the session above it may be on
    // another provider and would lose its tier agents for a step.
    let provider;
    let tierModels;
    const providerBySession = new Map();
    const subagentSessions = new Set();
    let reloaded;
    const followProvider = (next) => {
      if (typeof next === 'string' && next !== provider) {
        provider = next;
        tierModels = tierModelsForProvider(next);
        reloaded = ctx.agent.reload();
      }
      return reloaded; // parallel dispatches all wait for the same reload
    };
    await register('agent', 'transform', (editor) => addAgents(editor, [
      ...tierAgentEntries(tierModels),
      ...projectAgentEntries(ctx.location?.directory, tierModels, diagnose),
    ]));
    await register('session', 'hook', 'prompt', async ({ sessionID }) => {
      const session = unwrap(await ctx.session.get({ sessionID }));
      if (session?.parentID) subagentSessions.add(sessionID);
      else await followProvider(session?.model?.providerID ?? unwrap(await ctx.model.default())?.providerID);
    });
    await register('session', 'hook', 'context', async (request) => {
      injectBootstrap(request);
      const { sessionID, model } = request;
      providerBySession.set(sessionID, model?.providerID);
      if (!subagentSessions.has(sessionID)) await followProvider(model?.providerID);
    });
    await register('tool', 'hook', 'execute.before', async ({ tool, sessionID }) => {
      if (tool === 'subagent') await followProvider(providerBySession.get(sessionID));
    });
  },
};

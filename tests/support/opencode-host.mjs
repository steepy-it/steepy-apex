// A stub OpenCode 2 host: just the plugin context the adapter uses, with the
// real host's rules — transforms are synchronous, replayed from a clean registry
// on every reload, and a plugin sees entries registered before it.

const clone = (value) => structuredClone(value);

export function createOpencodeHost({
  directory, sessions = {}, defaultModel, agents = {}, skills = {}, overrides = {},
} = {}) {
  const base = { agents, skills };
  const transforms = { agent: [], skill: [], command: [] };
  const hooks = new Map();
  const host = {
    agents: {}, skills: {}, commands: {}, prompts: [], reloads: 0,
  };

  const editors = {
    agent: () => ({
      get: (id) => host.agents[id],
      update(id, edit) {
        const entry = host.agents[id] ?? { mode: 'all' };
        edit(entry);
        host.agents[id] = entry;
      },
    }),
    skill: () => ({
      get: (id) => host.skills[id],
      add(skill) { host.skills[skill.id] = skill; },
    }),
    command: () => ({ add(command) { host.commands[command.name] = command; } }),
  };
  const rebuild = (domain) => {
    host[`${domain}s`] = clone(base[`${domain}s`] ?? {});
    for (const transform of transforms[domain]) {
      const result = transform(editors[domain]());
      if (typeof result?.then === 'function') throw new Error(`${domain} transform must be synchronous`);
    }
  };
  const domain = (name) => ({
    async transform(callback) {
      transforms[name].push(callback);
      rebuild(name);
    },
    async reload() {
      // Settle later, as the real host does: callers that skip the wait see stale entries.
      await new Promise((resolve) => { setImmediate(resolve); });
      host.reloads += 1;
      rebuild(name);
    },
  });
  const hookDomain = (name) => ({
    async hook(event, callback) { hooks.set(`${name}.${event}`, callback); },
  });

  host.ctx = {
    ...(directory === undefined ? {} : { location: { directory } }),
    agent: domain('agent'),
    skill: domain('skill'),
    command: domain('command'),
    tool: hookDomain('tool'),
    session: {
      ...hookDomain('session'),
      async get({ sessionID }) { return { data: sessions[sessionID] ?? {} }; },
      async prompt(input) { host.prompts.push(input); },
    },
    model: { async default() { return defaultModel; } },
    ...overrides,
  };
  host.hook = (name) => hooks.get(name);
  host.fire = async (name, event) => hooks.get(name)?.(event);
  return host;
}

// `provider/model` → the `{ providerID, id }` reference OpenCode 2 uses.
export function modelRef(model) {
  const slash = model.indexOf('/');
  return { providerID: model.slice(0, slash), id: model.slice(slash + 1) };
}

// Collects `console.warn` lines while `run` executes; stdout must stay silent.
export async function captureWarnings(run) {
  const warnings = [];
  const stdout = [];
  const original = { warn: console.warn, log: console.log };
  console.warn = (...args) => { warnings.push(args.join(' ')); };
  console.log = (...args) => { stdout.push(args.join(' ')); };
  try {
    return { value: await run(), warnings, stdout };
  } finally {
    Object.assign(console, original);
  }
}

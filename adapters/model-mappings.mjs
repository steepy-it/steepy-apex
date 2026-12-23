// Shared provider-keyed tier tables: the single source of truth for
// provider → tier → concrete model ids. Every id carries its provider prefix
// so it is directly usable as an OpenCode agent `model` value, and every row
// records its provenance (`source` + ISO `verifiedAt`). Pure data + pure
// functions only — no IO, no engine-script imports (adapters standard).

export const CODEX_MODEL_MAPPING_SOURCE =
  'https://developers.openai.com/api/docs/models';
export const ANTHROPIC_MODEL_MAPPING_SOURCE =
  'https://docs.anthropic.com/en/docs/about-claude/models/overview';
const ANTHROPIC_ALIAS_SOURCE = 'https://code.claude.com/docs/en/model-config';

const ZAI_MODEL_MAPPING_SOURCE = 'opencode models live catalog';
const DEEPSEEK_MODEL_MAPPING_SOURCE =
  'api-docs.deepseek.com models page (V4.1-Flash / V4-Pro-0813)';
const VERIFIED_AT = '2026-09-29';

// The tier ladder is a cost/capability ladder, so each row must ascend:
// `cheap` is the provider's small fast model, never a frontier one. An
// inverted row silently sends every mechanical task to the most expensive
// model available, which is the exact waste tier routing exists to prevent.
// `deepseek` and `openai` repeat their top rung on standard/most-capable
// (a repeat is allowed, an inversion is not).
const tierRows = (source, cheap, standard, mostCapable, verifiedAt = VERIFIED_AT) => Object.freeze({
  cheap: Object.freeze({ model: cheap, source, verifiedAt }),
  standard: Object.freeze({ model: standard, source, verifiedAt }),
  'most-capable': Object.freeze({ model: mostCapable, source, verifiedAt }),
});

export const PROVIDER_MODEL_MAPPINGS = Object.freeze({
  // Full 5.3-generation ladder (human-ratified 2026-08-27): glm-5.3-flash is
  // the generation's small fast model and dominates glm-5.2 (better and
  // cheaper), so the whole 5.2 generation left the ladder; highspeed sits
  // below plain, mirroring the prior 5.2-highspeed < 5.2 ordering.
  'zai-coding-plan': tierRows(
    ZAI_MODEL_MAPPING_SOURCE,
    'zai-coding-plan/glm-5.3-flash', 'zai-coding-plan/glm-5.3-highspeed', 'zai-coding-plan/glm-5.3',
    '2026-08-27',
  ),
  // deepseek-flash (V4.1-Flash) replaced deepseek-v4-flash, which is retired
  // and only routed to it; the catalog has no newer Pro than v4-pro.
  deepseek: tierRows(
    DEEPSEEK_MODEL_MAPPING_SOURCE,
    'deepseek/deepseek-flash', 'deepseek/deepseek-v4-pro', 'deepseek/deepseek-v4-pro',
  ),
  // Sonnet 5.6 and Opus 5.6 snapshot ids; Haiku 5.5 is still the current
  // Haiku (human-ratified 2026-12-22). OpenCode accepts only catalog ids: the
  // family words `anthropic/haiku|sonnet|opus` are not in its catalog and fail
  // as "Model unavailable". Fable stays off the ladder. Opus 5.6 needs 30-day
  // data retention: under zero data retention the API returns a 400 unless the
  // workspace turns retention on or Anthropic confirms the organization is
  // eligible. Opus 5.5 has no such limit; a user-defined `steepy-most-capable`
  // agent keeps it, because the adapter never overwrites an existing entry.
  anthropic: tierRows(
    ANTHROPIC_MODEL_MAPPING_SOURCE,
    'anthropic/claude-haiku-5-5', 'anthropic/claude-sonnet-5-6', 'anthropic/claude-opus-5-6',
    '2026-12-22',
  ),
  // GPT-6 ladder (human-ratified 2026-12-14): gpt-6.2-sol ("Latest",
  // price-performance balance) supersedes gpt-6.1-sol at the same price
  // ($2/$10) and tops the ladder; gpt-6-luna stays the cost-sensitive rung.
  // The astra line stays off it, as Fable does for anthropic — astra is priced
  // above Fable 5.2, so it is reached only by a ledgered override, and the
  // Codex docs say the flagship can vary by plan. The source is the models
  // overview: the latest-model guide names only the flagship, no cheap model.
  // This row is the OpenCode mapping and the fallback of the Codex runners,
  // which read Codex's own model list first (selectCodexTierModels).
  openai: tierRows(
    CODEX_MODEL_MAPPING_SOURCE,
    'openai/gpt-6-luna', 'openai/gpt-6.2-sol', 'openai/gpt-6.2-sol',
    '2026-12-14',
  ),
});

// Claude Code keeps its own family aliases instead of the pinned anthropic
// snapshots above: `haiku`/`sonnet`/`opus` resolve to the newest model on the
// Anthropic API (Haiku 5.5, Sonnet 5.6 and Opus 5.6 on 2026-12-22) and to the
// provider's own id on Bedrock, Google Cloud and Foundry, where snapshot ids
// differ.
const ANTHROPIC_ALIAS_ROWS = tierRows(
  ANTHROPIC_ALIAS_SOURCE,
  'haiku', 'sonnet', 'opus',
  '2026-12-22',
);

const tierModels = (rows) => Object.freeze({
  cheap: rows.cheap.model,
  standard: rows.standard.model,
  'most-capable': rows['most-capable'].model,
});

const TIER_MODELS_BY_PROVIDER = Object.freeze(Object.fromEntries(
  Object.entries(PROVIDER_MODEL_MAPPINGS).map(([provider, rows]) => [provider, tierModels(rows)]),
));

// headless harnesses address models without the provider prefix: codex
// (`--model gpt-6-luna`) uses the openai table with the `provider/` prefix
// stripped, claude (`--model haiku`) uses ANTHROPIC_ALIAS_ROWS.
const stripProviderPrefix = (model) => model.slice(model.indexOf('/') + 1);

const bareTiers = (provider) => {
  const rows = TIER_MODELS_BY_PROVIDER[provider];
  return Object.freeze({
    cheap: stripProviderPrefix(rows.cheap),
    standard: stripProviderPrefix(rows.standard),
    'most-capable': stripProviderPrefix(rows['most-capable']),
  });
};

const BARE_MAPPINGS_BY_HARNESS = Object.freeze({
  claude: tierModels(ANTHROPIC_ALIAS_ROWS),
  codex: bareTiers('openai'),
});

// How much a model thinks on a launch: the levels a user may choose, and the
// level each tier gets otherwise.
export const EFFORT_LEVELS = Object.freeze(['low', 'medium', 'high', 'xhigh', 'max']);
export const EFFORT_BY_TIER = Object.freeze({
  cheap: 'high',
  standard: 'medium',
  'most-capable': 'high',
});

const CODEX_FAMILY_BY_TIER = Object.freeze({ cheap: 'luna', standard: 'sol', 'most-capable': 'sol' });

function codexListEntries(catalogText) {
  try {
    const list = JSON.parse(catalogText)?.models;
    return Array.isArray(list) ? list : null;
  } catch {
    return null;
  }
}

// A longer name is no real model id, and a huge one overflows the regex stack.
const MAX_CODEX_SLUG_LENGTH = 64;

// Part by part, so 6.10 is above 6.9; a missing part counts as 0.
function isHigherVersion(version, other) {
  for (let i = 0; i < Math.max(version.length, other.length); i += 1) {
    const difference = (version[i] ?? 0) - (other[i] ?? 0);
    if (difference !== 0) return difference > 0;
  }
  return false;
}

// The visible `gpt-<version>-<family>` model with the highest version. Codex's
// own `priority` does not count; the first in the list wins between equals.
function pickCodexModel(entries, family) {
  const pattern = new RegExp(`^gpt-(\\d+(?:\\.\\d+)*)-${family}$`);
  let best;
  for (const entry of entries) {
    if (entry?.visibility !== 'list' || typeof entry.slug !== 'string') continue;
    if (entry.slug.length > MAX_CODEX_SLUG_LENGTH) continue;
    const match = pattern.exec(entry.slug);
    if (match === null) continue;
    const version = match[1].split('.').map(Number);
    if (best === undefined || isHigherVersion(version, best.version)) best = { slug: entry.slug, version };
  }
  return best?.slug;
}

// Picks the Codex model of each tier from the text `codex debug models` prints.
// `failure` says why there is no text. Whatever cannot be picked from the list
// comes from the openai table row, with the reason.
export function selectCodexTierModels(catalogText, failure = null) {
  const entries = failure === null ? codexListEntries(catalogText) : null;
  const unusable = failure ?? (entries === null ? 'the model list is unreadable' : null);
  const models = {};
  const sources = {};
  for (const [tier, family] of Object.entries(CODEX_FAMILY_BY_TIER)) {
    const picked = unusable === null ? pickCodexModel(entries, family) : undefined;
    models[tier] = picked ?? BARE_MAPPINGS_BY_HARNESS.codex[tier];
    sources[tier] = Object.freeze(picked === undefined
      ? { source: 'table', reason: unusable ?? `the list has no visible gpt-<version>-${family} model` }
      : { source: 'codex-list', reason: null });
  }
  return Object.freeze({ models: Object.freeze(models), sources: Object.freeze(sources) });
}

export function resolveProviderFromModel(model) {
  if (typeof model !== 'string') return undefined;
  const slash = model.indexOf('/');
  if (slash === -1) return undefined;
  const provider = model.slice(0, slash);
  return Object.hasOwn(PROVIDER_MODEL_MAPPINGS, provider) ? provider : undefined;
}

export function tierModelsForProvider(providerId) {
  if (typeof providerId !== 'string') return undefined;
  return Object.hasOwn(TIER_MODELS_BY_PROVIDER, providerId)
    ? TIER_MODELS_BY_PROVIDER[providerId]
    : undefined;
}

export function bareModelMappingsForHarness(harness) {
  if (typeof harness !== 'string') return undefined;
  return Object.hasOwn(BARE_MAPPINGS_BY_HARNESS, harness)
    ? BARE_MAPPINGS_BY_HARNESS[harness]
    : undefined;
}

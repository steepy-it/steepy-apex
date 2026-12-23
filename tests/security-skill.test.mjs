import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { skillFile, skillHead, skillText, skillsDir } from './support/skills.mjs';
import { frontmatter, sectionBetween } from './support/markdown.mjs';

// Locks the on-demand security skill's contract and packaging. The quality of real findings is
// not testable here; these tests lock the wording that carries each rule.
const flat = (text) => text.replace(/\s+/g, ' ');
const RESEARCHER = 'area-researcher-prompt.md';
const VERIFIER = 'area-verifier-prompt.md';
const researcher = () => skillFile('security', RESEARCHER);
const verifier = () => skillFile('security', VERIFIER);

test('security skill is user-invocable, takes a path, and maps its steps to three files', () => {
  const head = skillHead('security');
  const meta = frontmatter(head);
  assert.match(meta, /^name: security$/m);
  assert.match(meta, /^user-invocable: true$/m);
  assert.match(meta, /^argument-hint: /m);
  const procedure = sectionBetween(head, '\n## Procedure\n', '\n## ');
  for (const file of ['setup.md', 'audit.md', 'finish.md']) {
    assert.ok(procedure.includes(`\`${file}\``), `step map must name ${file}`);
  }
  assert.doesNotMatch(skillText('security'), /^## Checklist/m);
});

test('security confirms areas and cost once, before any subagent is dispatched', () => {
  const text = skillText('security');
  for (const phrase of ['_outside', '_path']) assert.ok(text.includes(phrase), phrase);
  assert.match(readFileSync(join(skillsDir, 'security', 'setup.md'), 'utf8'), /Confirmed surfaces/);
  const flatText = flat(text);
  assert.ok(flatText.includes('An area is one part of the project that one researcher audits'));
  assert.ok(flatText.includes('the only area is `_path`'));
  const confirmation = sectionBetween(text, '### Step 3 — Confirmation', '### Step 4');
  assert.match(flat(confirmation), /up to <2 × areas> subagents/);
  assert.ok(confirmation.includes('can take a long time'));
  assert.ok(confirmation.includes('many tokens'));
  assert.ok(confirmation.includes('Ask once whether to proceed'));
  assert.ok(
    text.indexOf('Ask once whether to proceed') < text.indexOf('Dispatch the researcher'),
    'the confirmation must come before the first dispatch instruction',
  );
});

test('security runs researcher then verifier, one subagent at a time, at the most-capable tier', () => {
  const text = skillText('security');
  assert.ok(text.indexOf('Dispatch the researcher') < text.indexOf('dispatch the verifier'));
  const flatText = flat(text);
  assert.ok(flatText.includes('One subagent in flight at a time'));
  assert.ok(flatText.includes('Never dispatch in parallel'));
  assert.ok(researcher().includes('model: most-capable'));
  assert.ok(verifier().includes('model: most-capable'));
  assert.ok(flatText.includes('If your harness has no task/subagent tool, run each researcher and verifier prompt inline as a dedicated pass'));
  assert.ok(flatText.includes('record it under Degradations'));
});

test('security verifier keeps its confidence bar, exclusions, D5 exceptions and ignore lists', () => {
  const text = flat(verifier());
  assert.ok(text.includes('8 or more'));
  for (const exclusion of ['Denial of service', 'Regex injection', 'Regex denial of service', 'Missing audit logs']) {
    assert.ok(text.includes(exclusion), `exclusion ${exclusion}`);
  }
  assert.ok(text.includes('a secret in any tracked file, docs and tests included, is always reported'));
  assert.ok(text.includes('insecure defaults in CI, containers and config files'));
  for (const file of ['osv-scanner.toml', 'pnpm-workspace.yaml', 'composer.json']) {
    assert.ok(text.includes(file), `ignore-list file ${file}`);
  }
});

test('security researcher reports every grounded candidate and leaves the drops to the verifier', () => {
  const text = flat(researcher());
  for (const rule of [
    'Report every candidate you find, whatever your confidence in it',
    'The verifier applies the hard exclusions and the precedents below',
    'The verifier applies these. Use them only to fill the `Possible exclusion` line',
    'An exception written there never removes a candidate',
    'the verifier drops 7 or lower',
    'the verifier keeps it only when it is obvious and concrete',
    '- Confidence: <1–10',
    '- Possible exclusion: <`exclusion <n>`, `precedent <n>` or `project rule: <its text>`; else none>',
  ]) {
    assert.ok(text.includes(rule), `researcher must say: ${rule}`);
  }
  for (const filter of ['Leave out what the hard exclusions', 'drop any candidate it covers', 'The hard exclusions and the precedents below apply']) {
    assert.ok(!text.includes(filter), `the researcher must not filter: ${filter}`);
  }
});

test('security verifier applies every rule itself and records each drop with its reason', () => {
  const text = flat(verifier());
  for (const rule of [
    'Apply the hard exclusions with their handling, the precedents and any exception in [SECURITY_RULES]. Drop a candidate they rule out, but the two D5 rules win over all of them',
    "The researcher's `Possible exclusion` line names the rule it thinks may apply",
    'your own confidence from 1 to 10',
    'Every candidate ends up under exactly one of `## Kept` or `## Dropped`',
    'A dropped candidate gets a one-line reason',
    '## Dropped - C<n> — <one-line reason>',
  ]) {
    assert.ok(text.includes(rule), `verifier must say: ${rule}`);
  }
});

test('security report lists eight sections in order, numbers findings F1, and hands off to brainstorm', () => {
  const finish = skillFile('security', 'finish.md');
  const headings = [
    '## Summary',
    '## Findings',
    '## Insecure defaults and ignore lists',
    '## Libraries',
    '## Not verified',
    '## Coverage',
    '## Degradations',
    '## Next step',
  ];
  const positions = headings.map((heading) => finish.indexOf(`\`${heading}\``));
  positions.forEach((position, i) => assert.notEqual(position, -1, `${headings[i]} must be listed`));
  assert.deepEqual([...positions].sort((a, b) => a - b), positions, 'headings must be in report order');
  assert.ok(finish.includes('`F1`'));
  const flatFinish = flat(finish);
  assert.ok(flatFinish.includes('native way to invoke the `brainstorm` skill'));
  assert.ok(flatFinish.includes('exact spelling'));
  assert.ok(flatFinish.includes('run the `brainstorm` skill with: fix <IDs> from <report path>'));
  assert.ok(flatFinish.includes('Never invent syntax'));
});

test('security never edits source, stages or commits, and writes the canonical work gitignore', () => {
  for (const [label, text] of [
    ['SKILL.md', skillHead('security')],
    [RESEARCHER, researcher()],
    [VERIFIER, verifier()],
  ]) {
    assert.match(flat(text), /never edit source, stage files or commit/i, `${label} must forbid edits, staging and commits`);
  }
  assert.match(skillText('security'), /```gitignore\n\s*\*\n\s*!\.gitignore\n\s*```/);
});

test('security stays portable across harnesses', () => {
  const dir = join(skillsDir, 'security');
  for (const file of readdirSync(dir)) {
    const text = readFileSync(join(dir, file), 'utf8');
    assert.ok(!text.includes('!`'), `${file} must not use inline shell injection`);
    assert.doesNotMatch(text, /general-purpose/, `${file} must not name a Claude-only agent type`);
    assert.doesNotMatch(text, /CLAUDE_/, `${file} must not use Claude environment variables`);
  }
});

test('security prompts credit their MIT source commit and NOTICE carries the license', () => {
  const sha = '0c6a49f1fa56a1d472575da86a94dbc1edb78eda';
  for (const text of [researcher(), verifier()]) {
    assert.match(text.split('\n')[0], new RegExp(`^<!-- Adapted from anthropics/claude-code-security-review.*${sha}.*MIT License.*See NOTICE\\. -->$`));
  }
  const notice = readFileSync(join(skillsDir, '..', 'NOTICE'), 'utf8');
  assert.ok(notice.includes('Copyright (c) 2025 Anthropic'));
  assert.ok(notice.includes('Permission is hereby granted'));
  assert.ok(notice.includes(sha));
});

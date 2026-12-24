import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, posix } from 'node:path';
import { fileURLToPath } from 'node:url';
import { inflateRawSync } from 'node:zlib';
import { openaiManifest, openaiPaths, releaseNotes } from '../scripts/build-openai-package.mjs';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const script = join(root, 'scripts', 'build-openai-package.mjs');
const MANIFEST = '.codex-plugin/plugin.json';
const repoManifest = () => JSON.parse(readFileSync(join(root, MANIFEST), 'utf8'));

// Reads a ZIP through its central directory: path -> { mode, body }.
function readZip(file) {
  const zip = readFileSync(file);
  const end = zip.lastIndexOf(Buffer.from('PK\x05\x06', 'latin1'));
  const entries = new Map();
  let at = zip.readUInt32LE(end + 16);
  for (let left = zip.readUInt16LE(end + 10); left > 0; left -= 1) {
    const method = zip.readUInt16LE(at + 10);
    const size = zip.readUInt32LE(at + 20);
    const nameLength = zip.readUInt16LE(at + 28);
    const mode = zip.readUInt32LE(at + 38) >>> 16;
    const local = zip.readUInt32LE(at + 42);
    const name = zip.toString('utf8', at + 46, at + 46 + nameLength);
    const start = local + 30 + zip.readUInt16LE(local + 26) + zip.readUInt16LE(local + 28);
    const raw = zip.subarray(start, start + size);
    if (!name.endsWith('/')) entries.set(name, { mode, body: method === 0 ? raw : inflateRawSync(raw) });
    at += 46 + nameLength + zip.readUInt16LE(at + 30) + zip.readUInt16LE(at + 32);
  }
  return entries;
}

function withTemp(body) {
  const dir = mkdtempSync(join(tmpdir(), 'steepy-openai-'));
  try {
    body(dir);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

const run = (args, cwd = root) => spawnSync(process.execPath, [script, ...args], { cwd, encoding: 'utf8' });

test('openaiPaths keeps the plugin and drops hooks, tests, other harnesses and maintainer files', () => {
  const kept = [
    'adapters/headless.mjs', 'assets/plugin-icon.png', 'docs/workflow.md', 'docs/maintainers/inception-acceptance.md',
    'scripts/validate-hub.mjs', 'skills/init/SKILL.md', 'templates/a.md', 'package.json', 'README.md', 'PRIVACY.md', 'LICENSE',
  ];
  const dropped = [
    MANIFEST, 'hooks/hooks-codex.json', 'hooks.json', 'tests/a.test.mjs', '.github/workflows/ci.yml', '.claude-plugin/plugin.json',
    '.claude/settings.json', '.apex/_INDEX.md', 'AGENTS.md', 'CLAUDE.md', 'RELEASE.md', 'assets/logo-stacked-dark.svg',
    'docs/maintainers/release-evidence.md', 'README.md.bak', 'nested/skills/a.md',
  ];
  assert.deepEqual(openaiPaths([...kept, ...dropped]), kept);
});

test('openaiManifest removes the hooks, keeps the plugin identity and stays inside the documented limits', () => {
  const source = repoManifest();
  const before = structuredClone(source);
  const manifest = openaiManifest(source, 'What changed.');
  assert.deepEqual(source, before, 'the source manifest is not modified');
  assert.equal('hooks' in manifest, false);
  assert.equal(manifest.version, source.version);
  assert.equal(manifest.requires_local_executor, true);
  assert.equal(manifest.author.name, 'Alessandro Petrini');
  assert.deepEqual(manifest.publication, { release_notes: 'What changed.' });
  assert.equal('publication' in openaiManifest(source, null), false, 'no notes: the portal keeps its own');

  // Limits: https://developers.openai.com/plugins/deploy/submission-errors, read on 2026-12-24.
  const { interface: listing } = manifest;
  assert.ok(manifest.description.length <= 1024);
  assert.ok(listing.displayName.length <= 30);
  assert.ok(listing.shortDescription.length <= 30);
  assert.ok(listing.longDescription.length <= 4000);
  assert.ok(listing.developerName.length <= 80);
  assert.ok(listing.capabilities.length <= 20 && listing.capabilities.every((item) => item.length <= 120));
  assert.ok(listing.defaultPrompt.length <= 3 && listing.defaultPrompt.every((item) => item.length <= 128));
  for (const url of [listing.websiteURL, listing.supportURL, listing.privacyPolicyURL, listing.termsOfServiceURL]) {
    assert.match(url, /^https:\/\/github\.com\/steepy-it\/steepy-apex/);
  }
});

test('the OpenAI listing names exactly the skills the plugin ships', () => {
  const { longDescription } = openaiManifest(repoManifest(), null).interface;
  const listed = longDescription.match(/^Skills: (.+)\.$/m)[1].split(', ');
  const shipped = spawnSync('git', ['ls-files', 'skills/*/SKILL.md'], { cwd: root, encoding: 'utf8' })
    .stdout.trim().split('\n').map((path) => path.split('/')[1]);
  assert.deepEqual(listed.toSorted(), shipped.toSorted());
});

test('releaseNotes turns the changelog section into plain text and is null when there is none', () => {
  const changelog = [
    '# Changelog', '', '## v2.0.0 (2027-01-01)', '',
    '- First **big** line', '  goes on, see [the guide](docs/a.md#b).', '- Second.', '',
    '## v1.0.0', '', '- Old.', '',
  ].join('\n');
  assert.equal(releaseNotes(changelog, '2.0.0'), '- First big line goes on, see the guide.\n- Second.');
  assert.equal(releaseNotes(changelog, '3.0.0'), null);
});

test('the package of this commit is complete, has no hook, and its documents link only to packaged files', () => {
  withTemp((dir) => {
    const file = join(dir, 'package.zip');
    const result = run(['--output', file]);
    assert.equal(result.status, 0, result.stderr);
    const entries = readZip(file);
    const paths = [...entries.keys()];

    const tracked = spawnSync('git', ['ls-tree', '-r', '-z', '--name-only', 'HEAD'], { cwd: root, encoding: 'utf8' })
      .stdout.split('\0').filter(Boolean);
    assert.deepEqual(paths.toSorted(), [...openaiPaths(tracked), MANIFEST].toSorted());
    assert.deepEqual(paths.filter((path) => /(^|\/)hooks(\/|\.json$)/.test(path)), []);
    assert.equal('hooks' in JSON.parse(entries.get(MANIFEST).body), false);

    for (const path of paths.filter((name) => /^(?:[^/]+|docs\/.+)\.md$/.test(name))) {
      for (const [, link] of entries.get(path).body.toString('utf8').matchAll(/\]\(([^)\s]+)\)/g)) {
        if (/^(?:[a-z]+:|#)/.test(link)) continue;
        const target = posix.normalize(posix.join(posix.dirname(path), link.split('#')[0])).replace(/\/$/, '');
        assert.ok(
          entries.has(target) || paths.some((name) => name.startsWith(`${target}/`)),
          `${path} links to ${link}, which the package leaves out`,
        );
      }
    }
  });
});

test('it packages the commit, not the working tree, keeps executable bits and gives the same bytes twice', () => {
  withTemp((dir) => {
    const git = (...args) => {
      const result = spawnSync('git', ['-c', 'user.name=Test', '-c', 'user.email=test@example.com', ...args], { cwd: dir, encoding: 'utf8' });
      assert.equal(result.status, 0, result.stderr);
    };
    const write = (path, content, mode) => {
      mkdirSync(dirname(join(dir, path)), { recursive: true });
      writeFileSync(join(dir, path), content, { mode });
    };
    git('init', '-q', '-b', 'main');
    write(MANIFEST, JSON.stringify({
      name: 'demo', version: '1.0.0', hooks: './hooks/hooks-codex.json', repository: 'https://github.com/a/b', interface: { displayName: 'Demo' },
    }));
    write('scripts/tool.mjs', 'one\n', 0o755);
    write('scripts/[odd] name.md', 'odd\n');
    write('CHANGELOG.md', '## v1.0.0\n\n- First.\n');
    git('add', '-A');
    git('commit', '-q', '-m', 'first');
    git('tag', 'v1.0.0');
    write('scripts/tool.mjs', 'two\n', 0o755);
    git('commit', '-q', '-am', 'second');
    write('scripts/tool.mjs', 'dirty\n', 0o755);

    const nested = join(dir, 'scripts', 'nested');
    mkdirSync(nested);
    for (const [args, cwd] of [
      [['--source', 'v1.0.0', '--output', 'a.zip'], nested],
      [['--source', 'v1.0.0', '--output', join(dir, 'b.zip')], dir],
      [['--output', join(dir, 'c.zip')], dir],
    ]) {
      const result = run(args, cwd);
      assert.equal(result.status, 0, result.stderr);
    }

    const first = readZip(join(nested, 'a.zip'));
    assert.deepEqual([...first.keys()].toSorted(), [MANIFEST, 'CHANGELOG.md', 'scripts/[odd] name.md', 'scripts/tool.mjs'].toSorted());
    assert.equal(first.get('scripts/tool.mjs').body.toString(), 'one\n');
    assert.equal(first.get('scripts/tool.mjs').mode & 0o111, 0o111);
    assert.equal(JSON.parse(first.get(MANIFEST).body).publication.release_notes, '- First.');
    assert.ok(readFileSync(join(nested, 'a.zip')).equals(readFileSync(join(dir, 'b.zip'))));
    assert.equal(readZip(join(dir, 'c.zip')).get('scripts/tool.mjs').body.toString(), 'two\n');
  });
});

test('usage errors exit 2, an unknown commit exits 1, and neither writes a file', () => {
  withTemp((dir) => {
    const file = join(dir, 'x.zip');
    for (const args of [[], ['--nope'], ['--source=-x', '--output', file], ['--output', file, 'extra']]) {
      const result = run(args);
      assert.equal(result.status, 2, args.join(' '));
      assert.match(result.stderr, /usage:/);
    }
    const unknown = run(['--source', 'no-such-ref', '--output', file]);
    assert.equal(unknown.status, 1);
    assert.match(unknown.stderr, /source is not a commit/);
    assert.equal(existsSync(file), false);
  });
});

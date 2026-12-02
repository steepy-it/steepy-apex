// Fake dependency scanner for tests/dependency-scan.test.mjs. A per-test
// `bin/` wrapper runs `node fake-tool.mjs <tool> "$@"`. The scanner passes a
// tool only allow-listed variables, so the setup lives in `fake-scan.json` in
// $HOME: `modes` maps a tool to its behavior (for example
// {"osv-scanner": "vuln"}); the `body` mode prints `bodies[tool].stdout` and
// exits `bodies[tool].code` instead of using a fixture. Every call appends its
// argv and cwd to `log` so a test can assert what ran and how; a call with
// `--cache-dir` also records that directory's entries (null when it does not
// exist), and `recordEnv` adds the environment the tool received. It never
// touches the network.
import { appendFileSync, readdirSync, readFileSync } from 'node:fs';
import { isAbsolute, join } from 'node:path';

const [tool, ...args] = process.argv.slice(2);

function readConfig() {
  const home = process.env.HOME;
  if (typeof home !== 'string' || !isAbsolute(home)) return {};
  try {
    return JSON.parse(readFileSync(join(home, 'fake-scan.json'), 'utf8'));
  } catch {
    return {};
  }
}

const config = readConfig();
const mode = config.modes?.[tool] ?? 'unset';

function entriesOf(dir) {
  try {
    return readdirSync(dir);
  } catch {
    return null;
  }
}

if (typeof config.log === 'string') {
  const record = { tool, args, cwd: process.cwd() };
  const cacheAt = args.indexOf('--cache-dir');
  if (cacheAt !== -1) record.cacheDirEntries = entriesOf(args[cacheAt + 1]);
  if (config.recordEnv === true) record.env = { ...process.env };
  appendFileSync(config.log, `${JSON.stringify(record)}\n`);
}

const fixture = (name) => readFileSync(new URL(`./${name}`, import.meta.url), 'utf8');

const NPM_CLEAN = `${JSON.stringify({
  auditReportVersion: 2,
  vulnerabilities: {},
  metadata: {
    vulnerabilities: { info: 0, low: 0, moderate: 0, high: 0, critical: 0, total: 0 },
    dependencies: { prod: 1, dev: 0, optional: 0, peer: 0, peerOptional: 0, total: 0 },
  },
})}\n`;

// Observed exit codes: osv-scanner 0 clean, 1 findings, 127 network failure
// with an empty result list, 128 no package sources; npm and pnpm 0 clean and
// 1 for both findings and errors; composer 0 clean, 1 findings or a bad or
// missing lockfile, 100 network failure, always with a notice on stderr; uv 0
// clean, 1 findings or a missing lockfile, 2 a bad lockfile or a network
// failure, always with two experimental-feature warnings on stderr; pip-audit
// 0 clean, 1 findings or any failure (a bad line, a missing file, the network).
const COMPOSER_NOTICE = 'Composer is operating significantly slower than normal because you do not have the PHP curl extension enabled.\n';
const UV_WARNINGS = 'warning: `uv audit` is experimental and may change without warning. Pass `--preview-features audit` to disable this warning.\n'
  + 'warning: The `json` output format is experimental and may change without warning.\n';

const BEHAVIORS = {
  'osv-scanner': {
    vuln: { stdout: () => fixture('osv-vuln.json'), code: 1 },
    clean: { stdout: () => fixture('osv-clean.json'), code: 0 },
    network: {
      stdout: () => fixture('osv-network.json'),
      stderr: 'failed to query OSV: Post "https://api.osv.dev/v1/querybatch": dial tcp: lookup api.osv.dev: no such host\n',
      code: 127,
    },
    error: { stderr: 'No package sources found, --help for usage information.\n', code: 128 },
  },
  npm: {
    vuln: { stdout: () => fixture('npm-audit-vuln.json'), code: 1 },
    clean: { stdout: () => NPM_CLEAN, code: 0 },
    error: {
      stdout: () => fixture('npm-audit-enolock.json'),
      stderr: 'npm error code ENOLOCK\nnpm error audit This command requires an existing lockfile.\n',
      code: 1,
    },
    network: {
      stdout: () => fixture('npm-audit-network.json'),
      stderr: 'npm error audit endpoint returned an error\n',
      code: 1,
    },
    // An error body that also carries an empty report must still be an error.
    mixed: {
      stdout: () => `${JSON.stringify({ ...JSON.parse(fixture('npm-audit-network.json')), vulnerabilities: {} })}\n`,
      stderr: 'npm error audit endpoint returned an error\n',
      code: 1,
    },
  },
  pnpm: {
    vuln: { stdout: () => fixture('pnpm-audit-vuln.json'), code: 1 },
    clean: { stdout: () => fixture('pnpm-audit-clean.json'), code: 0 },
    error: {
      stderr: ' ERR_PNPM_AUDIT_NO_LOCKFILE  No pnpm-lock.yaml found: Cannot audit a project without a lockfile\n',
      code: 1,
    },
    network: {
      stderr: ' ERR_PNPM_AUDIT_BAD_RESPONSE  The audit endpoint (at https://registry.npmjs.org/-/npm/v1/security/audits/quick) responded with 503\n',
      code: 1,
    },
  },
  composer: {
    vuln: {
      stdout: () => fixture('composer-audit-vuln.json'),
      stderr: `${COMPOSER_NOTICE}Found 3 security vulnerability advisories affecting 3 packages.\n`,
      code: 1,
    },
    clean: {
      stdout: () => fixture('composer-audit-clean.json'),
      stderr: `${COMPOSER_NOTICE}No security vulnerability advisories found.\n`,
      code: 0,
    },
    error: {
      stderr: `${COMPOSER_NOTICE}Valid composer.json and composer.lock files are required to run this command with --locked\n`,
      code: 1,
    },
    network: {
      stderr: `${COMPOSER_NOTICE}The "https://packagist.org/api/security-advisories/" file could not be downloaded: failed to open stream\n`,
      code: 100,
    },
  },
  uv: {
    vuln: { stdout: () => fixture('uv-audit-vuln.json'), stderr: UV_WARNINGS, code: 1 },
    clean: { stdout: () => fixture('uv-audit-clean.json'), stderr: UV_WARNINGS, code: 0 },
    error: { stderr: `${UV_WARNINGS}error: Failed to parse \`uv.lock\`\n`, code: 2 },
    network: { stderr: `${UV_WARNINGS}error: Failed to fetch: \`https://api.osv.dev/v1/querybatch\`\n`, code: 2 },
    nolock: { stderr: `${UV_WARNINGS}error: Unable to find lockfile at \`uv.lock\`\n`, code: 1 },
  },
  'pip-audit': {
    vuln: { stdout: () => fixture('pip-audit-vuln.json'), code: 1 },
    skip: { stdout: () => fixture('pip-audit-skip.json'), code: 0 },
    error: {
      stderr: 'ERROR:pip_audit._cli:requirements.txt: invalid requirement on line 3: not a requirement\n',
      code: 1,
    },
    network: {
      stderr: 'Traceback (most recent call last):\n  File "pip_audit/_service/pypi.py", line 70, in query\n'
        + "requests.exceptions.ConnectionError: HTTPSConnectionPool(host='pypi.org', port=443): Max retries exceeded\n",
      code: 1,
    },
  },
};

// The name@version pairs a yarn v1 lockfile installs.
function yarnInstalls(text) {
  const installs = new Set();
  let names = [];
  for (const line of text.split('\n')) {
    const version = /^ {2}version "([^"]+)"$/.exec(line);
    if (version !== null) {
      for (const name of names) installs.add(`${name}@${version[1]}`);
    } else if (/^[^\s#].*:$/.test(line)) {
      names = line.slice(0, -1).split(/,\s*/)
        .map((key) => key.replace(/^"|"$/g, ''))
        .map((key) => key.slice(0, key.lastIndexOf('@')));
    }
  }
  return installs;
}

if (mode === 'yarn') {
  // osv-scanner on the scanned yarn.lock: the osv-yarn-vuln.json packages it
  // installs, or the no-sources error for a file that is not a yarn lockfile.
  const text = readFileSync(args.at(-1), 'utf8');
  if (!text.includes('# yarn lockfile v1')) {
    process.stderr.write('No package sources found, --help for usage information.\n');
    process.exitCode = 128;
  } else {
    const installs = yarnInstalls(text);
    const output = JSON.parse(fixture('osv-yarn-vuln.json'));
    for (const result of output.results) {
      result.packages = result.packages.filter(({ package: pkg }) => installs.has(`${pkg.name}@${pkg.version}`));
    }
    const found = output.results.some((result) => result.packages.length > 0);
    process.stdout.write(`${JSON.stringify(output)}\n`);
    process.exitCode = found ? 1 : 0;
  }
} else if (mode === 'timeout') {
  // Stay alive until the caller converges the process group.
  setInterval(() => {}, 1_000);
} else if (mode === 'flood') {
  // More than the 64 MiB stdout cap; the caller must stop reading and stop us.
  const chunk = Buffer.alloc(1024 * 1024, 0x7b);
  let written = 0;
  const pump = () => {
    while (written < 80) {
      written += 1;
      if (!process.stdout.write(chunk)) {
        process.stdout.once('drain', pump);
        return;
      }
    }
  };
  pump();
} else if (mode === 'unparsable') {
  process.stdout.write('this is not JSON\n');
  process.exitCode = 0;
} else if (mode === 'body') {
  // A test-built output: bodies[tool].stdout on stdout, exit bodies[tool].code.
  const body = config.bodies?.[tool] ?? {};
  process.stdout.write(body.stdout ?? '');
  process.exitCode = Number(body.code ?? 0);
} else {
  const behavior = BEHAVIORS[tool]?.[mode];
  if (behavior === undefined) {
    process.stderr.write(`fake ${tool}: no behavior for mode ${mode}\n`);
    process.exitCode = 99;
  } else {
    if (behavior.stderr) process.stderr.write(behavior.stderr);
    if (behavior.stdout) process.stdout.write(behavior.stdout());
    // Let pending pipe writes drain; process.exit() could truncate them.
    process.exitCode = behavior.code;
  }
}

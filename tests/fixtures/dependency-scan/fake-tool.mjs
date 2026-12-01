// Fake dependency scanner for tests/dependency-scan.test.mjs. A per-test
// `bin/` wrapper runs `node fake-tool.mjs <tool> "$@"`; the behavior comes from
// FAKE_SCAN_<TOOL> (for example FAKE_SCAN_OSV_SCANNER=vuln); the `body` mode
// prints a test-built output instead of a fixture. Every call appends
// its argv and cwd to FAKE_SCAN_LOG so a test can assert what ran and how.
// It never touches the network.
import { appendFileSync, readFileSync } from 'node:fs';

const [tool, ...args] = process.argv.slice(2);
const variable = `FAKE_SCAN_${String(tool).toUpperCase().replace(/[^A-Z0-9]/g, '_')}`;
const mode = process.env[variable] ?? 'unset';

if (process.env.FAKE_SCAN_LOG) {
  appendFileSync(process.env.FAKE_SCAN_LOG, `${JSON.stringify({ tool, args, cwd: process.cwd() })}\n`);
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
// 1 for both findings and errors.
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
};

if (mode === 'timeout') {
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
  // A test-built output: FAKE_SCAN_<TOOL>_BODY on stdout, exit FAKE_SCAN_<TOOL>_CODE.
  process.stdout.write(process.env[`${variable}_BODY`] ?? '');
  process.exitCode = Number(process.env[`${variable}_CODE`] ?? 0);
} else {
  const behavior = BEHAVIORS[tool]?.[mode];
  if (behavior === undefined) {
    process.stderr.write(`fake ${tool}: no behavior for ${variable}=${mode}\n`);
    process.exitCode = 99;
  } else {
    if (behavior.stderr) process.stderr.write(behavior.stderr);
    if (behavior.stdout) process.stdout.write(behavior.stdout());
    // Let pending pipe writes drain; process.exit() could truncate them.
    process.exitCode = behavior.code;
  }
}

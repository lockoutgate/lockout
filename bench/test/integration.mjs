import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { cpSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { compile } from '../src/compile.mjs';
import { compare, corrupt, custom, negatives } from './check.mjs';

const root = mkdtempSync(join(tmpdir(), 'bench-tests-'));
const work = join(root, 'work');
mkdirSync(work);
const runner = fileURLToPath(new URL('../run.mjs', import.meta.url));
const small = fileURLToPath(new URL('../agents/small-orders.mjs', import.meta.url));
const first = join(root, 'a'), second = join(root, 'b'), extra = join(root, 'external');
const env = { PATH: process.env.PATH, HOME: process.env.HOME, TMPDIR: work, TZ: 'UTC', LC_ALL: 'C' };

function invoke(argv, overrides = {}) {
  const result = spawnSync(process.execPath, argv, {
    cwd: root, env: { ...env, ...overrides }, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'],
  });
  assert.ifError(result.error);
  assert.equal(result.signal, null);
  assert.deepEqual(readdirSync(work), [], 'Child left temporary resources');
  return result;
}
for (const status of [0, 7]) assert.equal(invoke(['-e', 'process.exit(' + status + ')']).status, status);

function check(name, argv, failure, overrides = {}) {
  const { status, stdout, stderr } = invoke([runner, ...argv], overrides);
  assert.equal(status, failure ? 1 : 0, name + ' exit ' + status + ' ' + stderr);
  if (failure) assert.match(stderr, failure);
  else assert.equal(stderr, '');
  writeFileSync(join(root, name + '.log'), stdout + stderr);
  console.log(name + ' exit ' + status);
}
console.log('Evidence directory ' + root);
check('unknown-endpoint-option', ['--rpc', 'unused'], /node bench\/run/);
check('invalid-bell', ['--invite', custom.replace('1797526800', '1797523199')], /Invite must close today/);
check('default', ['--out', first]);
check('repeat', ['--out', second], null, { ANVIL_IP_ADDR: 'invalid', ETH_RPC_URL: 'unused', FOUNDRY_PROFILE: 'unused' });
check('example', ['--out', extra, '--agent', small, '--invite', 'https://lockout.exchange/' + custom]);
console.log(JSON.stringify(compare(first, second, extra)));
check('verify', ['--verify', first]);
await negatives(first, compile());
console.log('Rejected five inconsistent histories and seven malformed traces.');

const bad = join(root, 'invalid.mjs');
writeFileSync(bad, 'export const createAgent = () => () => ({ op: "unsupported" });\n');
const failed = join(root, 'failed');
check('bad-adapter', ['--agent', bad, '--out', failed], /Unsupported strategy action/);
assert.deepEqual(readdirSync(failed), []);
const damaged = join(root, 'damaged');
cpSync(first, damaged, { recursive: true });
const file = join(damaged, 'evidence.json'), original = readFileSync(file, 'utf8');
const report = JSON.parse(readFileSync(join(first, 'report.json')));
for (const [name, reason] of [['omit', /receipt sequence/], ['understate', /Buy payment/], ['open-cost', /M3 violation/]]) {
  writeFileSync(file, JSON.stringify(corrupt(report, JSON.parse(original), name)) + '\n');
  check(name, ['--verify', damaged], reason);
}
writeFileSync(file, original);
const trace = join(damaged, Object.keys(report.traces)[0]);
writeFileSync(trace, readFileSync(trace, 'utf8').replace('"harness":"lockout-bench"', '"harness":"other"'));
check('bad-trace', ['--verify', damaged], /Invalid STS header/);
console.log('OK. Repeat matched every file. External strategy and custom invite changed the receipts.');

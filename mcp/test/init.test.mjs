import assert from 'node:assert/strict';
import { execFile, spawnSync } from 'node:child_process';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { decodeFunctionData, encodeFunctionResult, getAddress } from 'viem';
import { privateKeyToAccount } from 'viem/accounts';
import { accountAbi, factoryAbi, lensAbi } from '../dist/contracts.js';
import { FACTORY, LENS, registry } from '../dist/mainnet.js';
import { created, height, isFactory, owner } from './fixtures/created.mjs';

const server = fileURLToPath(new URL('../dist/server.js', import.meta.url));
const target = registry.deployments.find(row => row.version === registry.creationVersion);
function fixture(t) {
  const home = mkdtempSync(join(tmpdir(), 'lockout-init-'));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const run = (...args) => {
    const result = spawnSync(process.execPath, [server, ...args], {
      cwd: home, env: { HOME: home, USERPROFILE: home, PATH: process.env.PATH },
      stdio: ['ignore', 'pipe', 'pipe'], encoding: 'utf8', timeout: 15_000,
    });
    assert(!result.error && result.signal === null, 'CLI did not exit normally');
    return result;
  };
  return { home, run };
}

function checkKey(file, runs) {
  const raw = readFileSync(file, 'utf8');
  assert(/^0x[\da-f]{64}\n$/i.test(raw), 'Invalid generated key format');
  assert.equal(statSync(file).mode & 0o777, 0o600);
  const key = raw.trim();
  assert(runs.every(({ stdout, stderr }) => !(stdout + stderr).toLowerCase().includes(key.slice(2).toLowerCase())),
    'CLI exposed key bytes');
  return { raw, address: privateKeyToAccount(key).address };
}

test('init creates a private key, reuses it, and replaces it only with --force', (t) => {
  const { home, run } = fixture(t);
  const directory = join(home, '.lockout');
  const file = join(directory, 'agent.key');
  const first = run('init', '--client', 'all');
  const key = checkKey(file, [first]);
  assert.equal(first.status, 0);
  assert.equal(statSync(directory).mode & 0o777, 0o700);
  assert(first.stdout.includes('Agent address: ' + key.address));
  assert(first.stdout.includes('Key file: ' + JSON.stringify(file)));
  assert(first.stdout.includes('https://lockout.exchange/#lock?agent=' + key.address));
  assert.match(first.stdout, /Claude Code:\nclaude mcp add lockout .* -- npx -y lockout-mcp/);
  assert.match(first.stdout, /Codex:\n\[mcp_servers.lockout\]/);
  for (const client of ['Claude Desktop:', 'Cursor:']) {
    const section = first.stdout.split('\n\n').find((part) => part.startsWith(client));
    assert(section);
    const config = JSON.parse(section.slice(client.length)).mcpServers.lockout;
    assert.equal(config.command, 'npx');
    assert.deepEqual(config.args, ['-y', 'lockout-mcp']);
    assert.deepEqual(config.env, {
      LOCKOUT_FACTORY: target.factory,
      LOCKOUT_LENS: target.lens,
      LOCKOUT_ACCOUNT: '<your-lockout-account>',
      LOCKOUT_AGENT_KEY_FILE: file,
    });
  }
  const second = run('init');
  const reused = checkKey(file, [first, second]);
  assert.equal(second.status, 0);
  assert(key.raw === reused.raw, 'Existing key bytes changed');
  assert(second.stdout.includes('Agent address: ' + key.address));
  const force = run('init', '--force');
  const replacement = checkKey(file, [first, second, force]);
  assert.equal(force.status, 0);
  assert(!(force.stdout + force.stderr).toLowerCase().includes(key.raw.trim().slice(2).toLowerCase()), 'CLI exposed prior key bytes');
  assert.notEqual(replacement.address, key.address);
  assert(force.stdout.includes('Agent address: ' + replacement.address));
});

test('init verifies the account before touching the file and prints only the selected client', async (t) => {
  const { home } = fixture(t);
  const account = '0xd0601ce157db5bdc3162bbac2a2c8af5320d9eec';
  const file = join(home, 'with space', 'agent.key');
  let registered = false;
  const rpc = createServer(async (req, res) => {
    let payload = '';
    for await (const part of req) payload += part;
    const { id, method, params } = JSON.parse(payload);
    let result;
    if (method === 'eth_chainId') result = '0x1237';
    else if (method === 'eth_getBlockByNumber') result = { number: height, timestamp: '0x1' };
    else if (method === 'eth_getLogs') result = [created(account)];
    else {
      const { to, data } = params[0];
      const abi = to === LENS ? lensAbi : isFactory(to) ? factoryAbi : accountAbi;
      const { functionName } = decodeFunctionData({ abi, data });
      result = encodeFunctionResult({ abi, functionName, result: { isAccount: to === FACTORY && registered, factory: FACTORY, owner }[functionName] });
    }
    res.end(JSON.stringify({ jsonrpc: '2.0', id, result }));
  }).listen(0, '127.0.0.1');
  await once(rpc, 'listening');
  t.after(() => rpc.close());
  const attempt = () => new Promise(resolve => execFile(process.execPath,
    [server, 'init', '--key-file', 'with space/agent.key', '--client', 'codex', '--account', account],
    { cwd: home, env: { HOME: home, LOCKOUT_RPC_URL: 'http://127.0.0.1:' + rpc.address().port } },
    (error, stdout, stderr) => resolve({ status: error?.code ?? 0, stdout, stderr })));
  assert.equal((await attempt()).status, 1);
  assert(!existsSync(file));
  registered = true;
  const result = await attempt();
  const { address } = checkKey(file, [result]);
  assert.equal(result.status, 0);
  assert.match(result.stdout, /Codex:\n\[mcp_servers.lockout\]/);
  assert.doesNotMatch(result.stdout, /Claude Code:|Claude Desktop:|Cursor:|<your-lockout-account>/);
  assert(result.stdout.includes('LOCKOUT_ACCOUNT = ' + JSON.stringify(getAddress(account))));
  assert(result.stdout.includes('LOCKOUT_AGENT_KEY_FILE = ' + JSON.stringify(file)));
  assert(result.stdout.includes('#lock?agent=' + address));
});

test('init errors are single-line, preserve an invalid file, and help leaves it alone', (t) => {
  const { home, run } = fixture(t);
  for (const args of [['--account', 'invalid'], ['--client', 'invalid'], ['--unknown'], ['--key-file']]) {
    const { status, stdout, stderr } = run('init', ...args);
    assert.equal(status, 2);
    assert.equal(stdout, '');
    assert.equal(stderr.trim().split('\n').length, 1);
  }
  for (const args of [['--help'], ['-h'], ['init', '--help']]) {
    const { status, stdout, stderr } = run(...args);
    assert.equal(status, 0);
    assert.match(stdout, /^Usage: lockout-mcp init /);
    assert.equal(stderr, '');
  }
  assert(!existsSync(join(home, '.lockout')));
  const file = join(home, 'malformed.key');
  const bogus = 'fixture-invalid-key-bytes\n';
  writeFileSync(file, bogus, { mode: 0o600 });
  const { status, stdout, stderr } = run('init', '--key-file', file);
  assert.equal(status, 1);
  assert.equal(stdout, '');
  assert(stderr.includes('Invalid agent key file:') && stderr.includes(file));
  assert(!stderr.includes(bogus.trim()), 'CLI exposed malformed key bytes');
  assert(readFileSync(file, 'utf8') === bogus, 'Invalid file was overwritten');
});

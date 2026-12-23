import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import { once } from 'node:events';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { createServer, request } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { decodeFunctionData, encodeFunctionResult, zeroAddress } from 'viem';
import { accountAbi, factoryAbi, lensAbi } from '../dist/contracts.js';
import { FACTORY as factory, LENS as lens } from '../dist/mainnet.js';
import { created, factoryReads, height, isFactory, owner } from './fixtures/created.mjs';
import { serveHttp } from '../dist/http.js';

const bin = fileURLToPath(new URL('../dist/server.js', import.meta.url));
const schemaPath = new URL('./fixtures/tools-list-0.3.0.json', import.meta.url);
const account = '0x0000000000000000000000000000000000000002';
const stock = '0x0000000000000000000000000000000000000004';
const createClient = () => new Client({ name: 'http-check', version: '1.0.0' });
const auth = (token) => ({ authorization: 'Bearer ' + token });
const rpc = (method, params) => JSON.stringify({ jsonrpc: '2.0', id: 1, method, params });
const init = rpc('initialize', { protocolVersion: '2025-11-25', capabilities: {}, clientInfo: { name: 'http-check', version: '1' } });

function raw(url, { path, method = 'POST', headers = {}, body = init } = {}) {
  const target = new URL(path ?? url, url);
  return new Promise((resolve, reject) => {
    const req = request(target, { method, headers: {
      accept: 'application/json, text/event-stream', 'content-type': 'application/json', ...headers,
    } }, async (res) => {
      try {
        const parts = [];
        for await (const chunk of res) parts.push(chunk);
        resolve({ status: res.statusCode, headers: res.headers, body: Buffer.concat(parts).toString() });
      } catch (error) { reject(error); }
    });
    req.on('error', reject);
    if (method === 'POST' && body) req.write(body);
    req.end();
  });
}

function child(args, env = {}) {
  const process = spawn(globalThis.process.execPath, [bin, ...args], { env, stdio: ['ignore', 'pipe', 'pipe'] });
  const result = { stdout: '', stderr: '' };
  process.stdout.on('data', (data) => { result.stdout += data; });
  process.stderr.on('data', (data) => { result.stderr += data; });
  const exit = once(process, 'close').then(([code, signal]) => ({ code, signal, ...result }));
  return { process, result, exit };
}

async function start(t, env = {}) {
  const cli = child(['--http', '--port', '0'], env);
  t.after(async () => {
    if (cli.process.exitCode === null) cli.process.kill('SIGTERM');
    await cli.exit;
  });
  const url = await Promise.race([
    new Promise((resolve) => cli.process.stderr.on('data', () => {
      const match = /^lockout-mcp listening on (http:\/\/[^\n]+)\n/.exec(cli.result.stderr);
      if (match) resolve(match[1]);
    })),
    cli.exit.then(() => { throw new Error('HTTP listener did not become ready'); }),
  ]);
  return { ...cli, url };
}

async function connect(t, transport) {
  const client = createClient();
  t.after(() => client.close());
  await client.connect(transport);
  return client;
}

test('HTTP and stdio preserve the 0.3.0 shapes with explicit read and signing stock patterns', async (t) => {
  const cli = await start(t, { LOCKOUT_AGENT_KEY_FILE: '' });
  const http = await connect(t, new StreamableHTTPClientTransport(new URL(cli.url)));
  const stdio = await connect(t, new StdioClientTransport({ command: process.execPath, args: [bin] }));
  for (const client of [http, stdio]) assert.deepEqual(client.getServerVersion(), { name: 'lockout-mcp', version: '0.5.0' });
  const reference = await readFile(schemaPath, 'utf8');
  assert.equal(createHash('sha256').update(reference).digest('hex'),
    '2b90b12ce456b0a7cf8cf0abc8a1e810cce9487d502b9cfbcd525f18d37b2331');
  const [httpTools, stdioTools] = await Promise.all([http.listTools(), stdio.listTools()]);
  assert.deepEqual(httpTools.tools, stdioTools.tools);
  const shape = (tools) => JSON.stringify(tools, (key, value) =>
    key === 'description' || key === 'annotations' ? undefined : value, 2);
  const expected = JSON.parse(reference);
  for (const { name, inputSchema } of expected) {
    if (inputSchema.properties.stock) {
      inputSchema.properties.stock.pattern = name === 'buy' || name === 'sell'
        ? '^0x[0-9a-fA-F]{40}$' : '^0x[0-9a-fA-F]{40}$|^(?!0[xX])[A-Za-z0-9][A-Za-z0-9._-]{0,31}$';
    }
  }
  assert.equal(shape(httpTools.tools.slice(0, 7)), shape(expected));
  assert.equal(createHash('sha256').update(JSON.stringify(httpTools.tools.slice(0, 7))).digest('hex'),
    '84f32974e40e7cc9986c85fa5aca415137e3dbd843a321a1b9ddda2d2b7f0bb4');
  assert.deepEqual(httpTools.tools.slice(7).map(t => t.name), ['scoped_buy_status', 'scoped_buy_preview']);
  assert.equal(cli.result.stdout, '');
  assert.equal(cli.result.stderr, 'lockout-mcp listening on ' + cli.url + '\n');
  cli.process.kill('SIGINT');
  const end = await cli.exit;
  assert.equal(end.code, 0);
  assert.equal(end.signal, null);
});

test('HTTP validates path, host, origin, authorization, method and body in order', async (t) => {
  const token = randomBytes(24).toString('hex');
  const server = await serveHttp({ host: '127.0.0.1', port: 0, env: { LOCKOUT_HTTP_TOKEN: token }, trade: async () => ({}) });
  t.after(() => server.close());
  const cases = [
    [{ path: '/x', headers: { host: 'outside.invalid' } }, 404],
    [{ headers: { host: 'outside.invalid', origin: 'https://outside.invalid' } }, 403],
    [{ headers: { origin: 'https://outside.invalid' } }, 403],
    [{ headers: { origin: 'http://127.1' } }, 403],
    [{ method: 'GET' }, 401],
    [{ headers: auth('different') }, 401],
    [{ headers: { authorization: 'Basic ' + token } }, 401],
    [{ method: 'GET', headers: auth(token) }, 405],
    [{ headers: auth(token), body: 'x'.repeat(1_100_000) }, 413],
    [{ headers: auth(token), body: '{' }, 400],
  ];
  for (const [options, expected] of cases) {
    const { status, headers, body } = await raw(server.url, options);
    assert.equal(status, expected);
    assert(!body.includes(token));
    const reply = JSON.parse(body);
    assert.equal(reply.jsonrpc, '2.0');
    assert.equal(reply.id, null);
    assert.equal(typeof reply.error.message, 'string');
    if (status === 401) assert.equal(headers['www-authenticate'], 'Bearer');
    if (status === 405) assert.equal(headers.allow, 'POST');
    if (status === 400) assert.equal(reply.error.code, -32700);
  }
  const accepted = await raw(server.url, { headers: { ...auth(token), host: 'localhost:8787', origin: 'http://[::1]:8787' } });
  assert.equal(accepted.status, 200);
  assert.equal(accepted.headers['mcp-session-id'], undefined);
  assert.equal(JSON.parse(accepted.body).result.serverInfo.version, '0.5.0');
});

test('unsafe binding and key configuration are refused before listening', async (t) => {
  const held = createServer();
  held.listen(0, '127.0.0.1');
  await once(held, 'listening');
  t.after(() => new Promise((resolve) => held.close(resolve)));
  const port = String(held.address().port);
  const cases = [
    [['--host', '0.0.0.0'], {}],
    [[], { LOCKOUT_HTTP_TOKEN: 'c'.repeat(31) }],
    [[], { LOCKOUT_AGENT_KEY_FILE: '/private/fixture.key' }],
  ];
  for (const [args, env] of cases) {
    const result = await child(['--http', '--port', port, ...args], env).exit;
    assert.equal(result.code, 2);
    assert.equal(result.stdout, '');
    assert.match(result.stderr, /^LOCKOUT_HTTP_TOKEN must be set, at least 32 characters,[^\n]*\n$/);
    assert(!result.stderr.includes('/private/fixture.key'));
  }
});

test('invalid HTTP options produce usage and exit 2; signals close the listener', async (t) => {
  for (const args of [['--other'], ['--port', '70000'], ['--port'], ['--port', '1', '--port', '2']]) {
    const reply = await child(['--http', ...args]).exit;
    assert.equal(reply.code, 2);
    assert.equal(reply.stdout, '');
    assert.match(reply.stderr, /^Usage: lockout-mcp --http[^\n]*\n$/);
  }
  const help = await child(['--help']).exit;
  assert.equal(help.code, 0);
  assert(help.stdout.includes('lockout-mcp --http [--host 127.0.0.1] [--port 8787]   Serve the tools over Streamable HTTP'));
  const server = await start(t);
  server.process.kill('SIGTERM');
  assert.equal((await server.exit).code, 0);
  await assert.rejects(raw(server.url));
});

test('HTTP callers share the injected trade function and its queue', async (t) => {
  const calls = [];
  let queue = Promise.resolve();
  const trade = (_chain, side, order) => {
    const step = queue.then(async () => {
      calls.push('begin ' + side + ' ' + order.amount);
      await delay(15);
      calls.push('end ' + side + ' ' + order.amount);
      return { amount: order.amount };
    });
    queue = step.then(() => {});
    return step;
  };
  Object.assign(process.env, { LOCKOUT_FACTORY: factory, LOCKOUT_LENS: lens, LOCKOUT_ACCOUNT: account });
  const server = await serveHttp({ host: '127.0.0.1', port: 0, env: {}, trade });
  t.after(() => server.close());
  const clients = await Promise.all([0, 1].map(() => connect(t, new StreamableHTTPClientTransport(new URL(server.url)))));
  for (const [name, args] of [['buy', { usdgIn: '1.0' }], ['sell', { sharesIn: '1.0' }]]) {
    const result = await clients[0].callTool({ name, arguments: { stock: 'ACME', ...args } });
    assert.equal(result.isError, true);
  }
  assert.deepEqual(calls, [], 'invalid tickers must never enter the trade queue');
  const results = await Promise.all(clients.map((client, i) =>
    client.callTool({ name: 'buy', arguments: { stock, usdgIn: String(i + 1) } })));
  assert.deepEqual(results.map(({ structuredContent }) => structuredContent.amount), ['1', '2']);
  assert.deepEqual([calls[0], calls[2]].sort(), ['begin buy 1', 'begin buy 2']);
  assert.deepEqual(calls, [calls[0], calls[0].replace('begin', 'end'), calls[2], calls[2].replace('begin', 'end')]);
  const source = (name) => readFile(new URL('../src/' + name + '.ts', import.meta.url), 'utf8');
  assert.equal((await source('server')).match(/\bmakeTrader\(/g)?.length, 1);
  for (const name of ['http', 'mcp-server']) assert(!/\bmakeTrader\(/.test(await source(name)));
});

test('HTTP responses and process output do not expose credentials or the key path', async (t) => {
  const temp = await mkdtemp(join(tmpdir(), 'lockout-http-'));
  t.after(() => rm(temp, { recursive: true, force: true }));
  const key = randomBytes(32).toString('hex');
  const keyFile = join(temp, 'agent.key');
  await writeFile(keyFile, '0x' + key + '\n', { mode: 0o600 });
  const token = randomBytes(24).toString('hex');
  const rules = { maxDailyLossUsdg: 1n, maxPerTradeUsdg: 1n, maxOpenCostBasisUsdg: 1n, maxConsecutiveLosses: 0,
    maxTradesPerSession: 0, cooldownSec: 0, maxFeedAgeSec: 0, maxSlippageBps: 0, requireLiveFeed: false,
    blockOutsideMintWindow: false };
  const chainRequests = [];
  const node = createServer(async (req, res) => {
    try {
      const parts = [];
      for await (const chunk of req) parts.push(chunk);
      const { id, method, params } = JSON.parse(Buffer.concat(parts).toString());
      chainRequests.push(method);
      let result;
      if (method === 'eth_chainId') result = '0x1237';
      else if (method === 'eth_getBlockByNumber') result = { number: height, timestamp: '0x1', hash: '0x' + '99'.repeat(32) };
      else if (method === 'eth_getLogs') result = [created(account)];
      else {
        assert.equal(method, 'eth_call');
        const [{ to, data }] = params;
        const abi = isFactory(to) ? factoryAbi : to === lens ? lensAbi : accountAbi;
        const { functionName } = decodeFunctionData({ abi, data });
        const state = { exists: true, sealed_: false, halted: false, sessionBroken: false, sessionId: 0n, unlockAt: 0n,
          sealedFeedSeq: 0n, cooldownUntil: 0n, rules, bondToken: zeroAddress, bondAmount: 0n, trackedUsdg: 100n,
          realizedPnlUsdg: 0n, unrealizedLossUsdg: 0n, effectiveTotalLossUsdg: 0n, sessionTradeCount: 0,
          consecutiveLosses: 0, agent: zeroAddress, positions: [], unavailable: [] };
        result = encodeFunctionResult({ abi, functionName, result: { isAccount: to === factory, factory, owner, accountState: state }[functionName] });
      }
      res.end(JSON.stringify({ jsonrpc: '2.0', id, result }));
    } catch { res.writeHead(500).end('{}'); }
  });
  node.listen(0, '127.0.0.1');
  await once(node, 'listening');
  t.after(() => {
    node.closeAllConnections();
    return new Promise((resolve) => node.close(resolve));
  });
  const cli = await start(t, {
    LOCKOUT_HTTP_TOKEN: token, LOCKOUT_AGENT_KEY_FILE: keyFile, LOCKOUT_FACTORY: factory, LOCKOUT_LENS: lens,
    LOCKOUT_ACCOUNT: account, LOCKOUT_RPC_URL: 'http://127.0.0.1:' + node.address().port,
  });
  const responses = [
    await raw(cli.url),
    await raw(cli.url, { headers: auth(token), body: rpc('tools/call', { name: 'buy', arguments: { stock } }) }),
    await raw(cli.url, { headers: auth(token), body: rpc('tools/call', { name: 'account_status', arguments: {} }) }),
  ];
  const output = [...responses.map(({ body }) => body), cli.result.stdout, cli.result.stderr].join('\n').toLowerCase();
  assert([token, key, keyFile].every((value) => !output.includes(value.toLowerCase())), 'Credential appeared in HTTP or CLI output');
  assert.equal(responses[0].status, 401);
  assert(JSON.parse(responses[1].body).result?.isError || JSON.parse(responses[1].body).error);
  assert.equal(JSON.parse(responses[2].body).result.structuredContent.trackedUsdg.raw, '100');
  assert.deepEqual(chainRequests, ['eth_chainId', 'eth_getBlockByNumber', ...Array(factoryReads + 4).fill('eth_call'), 'eth_getLogs', 'eth_call']);
});

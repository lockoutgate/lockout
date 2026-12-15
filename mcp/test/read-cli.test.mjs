import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import { decodeFunctionData, encodeAbiParameters, encodeEventTopics, encodeFunctionResult, getAddress, numberToHex, zeroAddress } from 'viem';
import { privateKeyToAddress } from 'viem/accounts';
import { accountAbi, factoryAbi, lensAbi, Chain } from '../dist/contracts.js';
import { FACTORY, FACTORY_BLOCK, LENS } from '../dist/mainnet.js';
import { runWatch } from '../dist/watch.js';
import { created, factoryReads, isFactory, owner } from './fixtures/created.mjs';

const bin = fileURLToPath(new URL('../dist/server.js', import.meta.url));
const account = getAddress('0xf53269b7e3d292d8cddae97e3ada8de3eeb3c93b');
const stock = getAddress('0xc72b96e0e48ecd4dc75e1e45396e26300bc39681');
const key = '0x' + '12'.repeat(32);
const agent = privateKeyToAddress(key);
const block = FACTORY_BLOCK + 63n;
const now = 1796000800n;
const hash = '0x' + '34'.repeat(32);
const head = { number: numberToHex(block), timestamp: numberToHex(now), hash };
const rules = {
  maxDailyLossUsdg: 10_000_000n, maxPerTradeUsdg: 50_000_000n, maxOpenCostBasisUsdg: 135_000_000n,
  maxConsecutiveLosses: 3, maxTradesPerSession: 8, cooldownSec: 900, maxFeedAgeSec: 90_000, maxSlippageBps: 200,
  requireLiveFeed: true, blockOutsideMintWindow: true,
};
const position = { stock, shares: 3n, cost: 75_504_000n, markCost: 74_000_000n, feed: stock, answer: 100n,
  age: 50n, pending: false, unreconciled: false };
const baseState = { exists: true, sealed_: true, halted: false, sessionBroken: false, sessionId: 3n,
  unlockAt: now + 1800n, sealedFeedSeq: 1n, cooldownUntil: 0n, rules, bondToken: stock, bondAmount: 1n,
  trackedUsdg: 165_000_000n, realizedPnlUsdg: 0n, unrealizedLossUsdg: 5_000_000n, effectiveTotalLossUsdg: 7_805_000n,
  sessionTradeCount: 1, consecutiveLosses: 0, agent, positions: [position], unavailable: [] };
const gates = { paused: false, oraclePaused: false, blocked: false, registrySkipped: true, outsideWindow: false,
  feedRequiredOrStale: false, agentNeedsLiveFeed: false, answer: 999n, age: 60n };
const ticker = { stock, feed: stock, gates, poolRefs: [hash], agentCanBuy: true, agentCanSell: true };
const markets = [ticker,
  { ...ticker, stock: '0x' + '11'.repeat(20) },
  { ...ticker, stock: '0x' + '22'.repeat(20), gates: { ...gates, age: 61n } },
  { ...ticker, stock: '0x' + '33'.repeat(20), gates: { ...gates, answer: 0n } }];

async function fixture(t, reply) {
  const requested = [];
  const issues = [];
  const server = createServer(async (req, res) => {
    try {
      assert.equal(req.socket.remoteFamily, 'IPv4');
      const parts = [];
      for await (const chunk of req) parts.push(chunk);
      const { id, method, params } = JSON.parse(Buffer.concat(parts).toString());
      requested.push({ method, params });
      const value = reply(method, params);
      res.end(JSON.stringify({ jsonrpc: '2.0', id, ...value }));
    } catch (error) { issues.push(error); res.writeHead(500).end('{}'); }
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => {
    server.closeAllConnections();
    return new Promise((ok) => server.close(ok));
  });
  const url = 'http://127.0.0.1:' + server.address().port;
  return {
    requested, issues, url,
    async run(args, env = {}) {
      const child = spawn(process.execPath, [bin, ...args], { env: { LOCKOUT_RPC_URL: url, ...env },
        stdio: ['ignore', 'pipe', 'pipe'] });
      let out = '', err = '';
      child.stdout.on('data', (chunk) => { out += chunk; });
      child.stderr.on('data', (chunk) => { err += chunk; });
      const [code] = await once(child, 'close');
      assert(!(out + err).toLowerCase().includes(key.slice(2)));
      assert.deepEqual(issues, []);
      return { code, out, err };
    },
  };
}

function calls(method, params, values = {}) {
  if (method === 'eth_chainId') return { result: values.chainId ?? '0x1237' };
  if (method === 'eth_getLogs' && params[0].address === FACTORY) return { result: [created(account, block - 3n, agent)] };
  if (method === 'eth_getBlockByNumber') return {
    result: { ...head, number: params[0] === 'latest' ? head.number : params[0] },
  };
  if (method === 'eth_getBalance') {
    assert.deepEqual(params, [agent, head.number]);
    return { result: numberToHex(123_400_000_000_000_000n) };
  }
  assert.equal(method, 'eth_call');
  const [{ to, data }, tag] = params;
  assert.equal(tag, head.number);
  const abi = isFactory(to) ? factoryAbi : to === LENS ? lensAbi : accountAbi;
  const { functionName, args } = decodeFunctionData({ abi, data });
  const output = new Map([
    ['isAccount', to === FACTORY && (values.registered ?? true)], ['factory', values.lensFactory ?? FACTORY], ['owner', owner],
    ['accountState', values.state ?? baseState], ['AGENT_MAX_FEED_AGE', 60n], ['markets', markets],
    ['sessionFeed', args?.[0] === markets[1].stock ? zeroAddress : stock],
    ['mintWindow', [true, now + 3600n]],
  ]);
  assert(output.has(functionName), 'Unexpected contract call ' + functionName);
  return { result: encodeFunctionResult({ abi, functionName, result: output.get(functionName) }) };
}

test('doctor uses default deployments and reads one pinned account, feed list and mint window', async (t) => {
  const f = await fixture(t, calls);
  const result = await f.run(['doctor', '--account', account.toLowerCase()]);
  assert.equal(result.code, 0);
  assert.match(result.out, /SEALED · session 3.*EST/);
  assert.match(result.out, /agent .*0\.1234 ETH/);
  assert.match(result.out, /1 of 4 listed stocks/);
  assert.match(result.out, /mint window · closed .*gate 17 applies/);
  assert.match(result.out, /gate 12 59\.496 USDG · gate 05 2\.195 USDG/);
  assert.equal(f.requested.filter(({ method }) => method === 'eth_call').length, 11 + factoryReads);
  const json = await f.run(['doctor', '--json'], { LOCKOUT_ACCOUNT: account });
  const report = JSON.parse(json.out);
  assert.equal(report.account.address, account);
  assert.equal(report.account.status, 'SEALED');
  assert.equal(report.rpc.block, Number(block));
  assert.deepEqual(report.agent.balance, { raw: '123400000000000000', formatted: '0.1234 ETH' });
  assert.deepEqual(report.feeds, { fresh: 1, listed: 4, maxAgeSeconds: 60 });
  assert.equal(report.mintWindow.open, false);
  assert.equal(report.mintWindow.gate17Applies, true);
  assert.deepEqual(report.headroom.gate12, { raw: '59496000', formatted: '59.496 USDG' });
  assert.deepEqual(report.headroom.gate05, { raw: '2195000', formatted: '2.195 USDG' });
  assert.equal((await f.run(['doctor'])).code, 2);
});

test('doctor distinguishes latched, released, open and broken states and rejects wrong identities', async (t) => {
  let values = {};
  const f = await fixture(t, (method, params) => calls(method, params, values));
  const temp = await mkdtemp(join(tmpdir(), 'lockout-doctor-'));
  t.after(() => rm(temp, { recursive: true, force: true }));
  const keyPath = join(temp, 'agent.key');
  await writeFile(keyPath, key, { mode: 0o600 });
  let r = await f.run(['doctor', '--account', account], { LOCKOUT_AGENT_KEY_FILE: keyPath });
  assert.match(r.out, / · key matches/);
  const state = (change) => { values = { state: { ...baseState, ...change } }; };
  state({ positions: [{ ...position, cost: 126_925_059n, pending: true }] });
  const pending = JSON.parse((await f.run(['doctor', '--account', account, '--json'])).out);
  assert.deepEqual(pending.headroom.gate12, { raw: '8074941', formatted: '8.074941 USDG' });
  assert.deepEqual(pending.headroom.buyRestrictions, ['REBASE_PENDING']);
  state({ unlockAt: now });
  assert.match((await f.run(['doctor', '--account', account])).out, /headroom · bell reached/);
  state({ halted: true });
  assert.match((await f.run(['doctor', '--account', account])).out, /LATCHED[\s\S]+headroom · buys closed until the bell/);
  state({ sessionBroken: true, halted: true });
  assert.equal(JSON.parse((await f.run(['doctor', '--account', account, '--json'])).out).account.status, 'BROKEN');
  for (const [sessionId, status] of [[3n, 'RELEASED'], [0n, 'OPEN']]) {
    state({ sessionId, sealed_: false });
    const { out } = await f.run(['doctor', '--account', account]);
    assert(out.includes(status) && !out.includes('headroom'));
  }
  for (const [failure, label] of [[{ registered: false }, /outside/], [{ lensFactory: zeroAddress }, /Lens factory/],
    [{ chainId: '0x1' }, /chain ID/]]) {
    values = failure;
    const { code, out } = await f.run(['doctor', '--account', account, '--json']);
    assert.equal(code, 1);
    assert.match(JSON.parse(out).error.message, label);
  }
  values = {};
  await writeFile(keyPath, '0x' + '15'.repeat(32));
  r = await f.run(['doctor', '--account', account], { LOCKOUT_AGENT_KEY_FILE: keyPath });
  assert.equal(r.code, 1);
  assert.match(r.out, /key does not match/);
  assert(!r.out.includes('15'.repeat(32)));
});

const first = block - 3n;
const eventNames = ['SessionSealed', 'BuyExecuted', 'SellExecuted', 'LockoutTriggered', 'SessionBrokenAndBurned', 'SessionReleased'];
const values = [[now + 600n, 3n * 10n ** 18n, rules], [5_000_000n, 2n * 10n ** 18n, hash],
  [1n * 10n ** 18n, 3_500_000n, -1_200_000n, hash], [-1_200_000n, 9_000_000n], [3n], [3n, -1_200_000n, true]];
const events = eventNames.map((eventName, index) => ({
  address: account, transactionHash: '0x' + String(index + 1).repeat(64), logIndex: numberToHex(index),
  blockNumber: numberToHex(first + BigInt(Math.floor(index / 2))),
  topics: encodeEventTopics({ abi: accountAbi, eventName, args: { sessionId: 3n, caller: agent, stock, reasonCode: 2 } }),
  data: encodeAbiParameters(accountAbi.find((item) => item.type === 'event' && item.name === eventName).inputs.filter((i) => !i.indexed),
    values[index]),
}));

test('watch finds the creation event and decodes, sorts and deduplicates the six session events', async (t) => {
  const f = await fixture(t, (method, params) => {
    if (method !== 'eth_getLogs') return calls(method, params);
    const [{ address, topics, fromBlock }] = params;
    if (address === FACTORY) {
      assert.equal(BigInt(fromBlock), FACTORY_BLOCK);
      assert.equal(topics, undefined);
      return { result: [created(account, first, agent)] };
    }
    assert.equal(address, account);
    assert.equal(topics[0].length, 6);
    const rows = events.filter((row) => BigInt(row.blockNumber) >= BigInt(fromBlock));
    return { result: [ ...rows.toReversed(), { ...events[0], removed: true }, ...rows.slice(0, 1) ] };
  });
  const json = await f.run(['watch', account.toLowerCase(), '--once', '--json']);
  assert.equal(json.code, 0, json.err);
  const ndjson = json.out.trim().split('\n').map(JSON.parse);
  assert.deepEqual(ndjson.map(({ event }) => event), eventNames);
  assert(ndjson.every(({ url }) => url === 'https://lockout.exchange/#session/' + account + '/3'));
  assert.equal(ndjson[1].args.sharesOut, '2000000000000000000');
  assert.equal(ndjson[2].args.tradePnl, '-1200000');
  assert.equal(f.requested.filter(({ method, params }) => method === 'eth_getBlockByNumber' && params[0] !== 'latest').length, 3);
  const human = await f.run(['watch', account, '--once', '--from', String(first + 1n)]);
  assert.equal(human.code, 0);
  assert(!human.out.includes('SessionSealed'));
  assert.match(human.out, /SellExecuted.*sharesPaid=1 shares.*tradePnl=-1\.2 USDG/);
  assert.match(human.out, /LockoutTriggered.*MTM LOSS/);
  assert.equal((await f.run(['watch', account, '--interval', '4'])).code, 2);
  assert.equal(f.requested.filter(({ method, params }) => method === 'eth_getLogs' && params[0].address === FACTORY).length, 2);
});

test('watch splits a capped log response and resumes from the same block after a failed round', async (t) => {
  let split = true;
  let failNext = false;
  const ranges = [];
  const f = await fixture(t, (method, params) => {
    if (method !== 'eth_getLogs' || params[0].address === FACTORY) return calls(method, params);
    const [{ fromBlock, toBlock }] = params;
    const start = BigInt(fromBlock), end = BigInt(toBlock);
    ranges.push([start, end]);
    if (failNext) { failNext = false; return { error: { code: -32603 } }; }
    if (split && start === first && end === block) return { result: Array(10_000).fill(events[0]) };
    return { result: events.filter((event) => BigInt(event.blockNumber) >= start && BigInt(event.blockNumber) <= end) };
  });
  const { code, out } = await f.run(['watch', account, '--from', String(first), '--once', '--json']);
  assert.equal(code, 0);
  assert.equal(out.trim().split('\n').length, 6);
  assert.deepEqual(ranges, [[first, block], [first, first + 1n], [first + 2n, block]]);
  split = false;
  failNext = true;
  assert.equal((await f.run(['watch', account, '--from', String(first), '--once'])).code, 1);
  failNext = true;
  ranges.length = 0;
  const emitted = [], warnings = [];
  const end = new Error('fixture ended');
  const chain = new Chain({ account, factory: FACTORY, lens: LENS, urls: [new URL(f.url)] });
  await assert.rejects(runWatch(chain, { account, from: first, once: false, json: true, interval: 5 }, {
    emit: (line) => emitted.push(line), warn: (line) => warnings.push(line),
    async wait(ms) { assert.equal(ms, 5000); if (emitted.length) throw end; },
  }), end);
  assert.deepEqual(ranges, [[first, block], [first, block]]);
  assert.equal(warnings.length, 1);
  assert.equal(emitted.length, 6);
});

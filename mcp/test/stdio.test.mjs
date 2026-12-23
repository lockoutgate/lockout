import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { mnemonicToAccount } from 'viem/accounts';
import {
  decodeFunctionData, encodeAbiParameters, encodeErrorResult, encodeEventTopics, encodeFunctionResult,
  fromRlp, keccak256, numberToHex, parseAbi, parseTransaction, zeroAddress,
} from 'viem';
import { accountAbi, factoryAbi, lensAbi } from '../dist/contracts.js';
import { Rpc } from '../dist/rpc.js';
import { FACTORY as factory, LENS as lens } from '../dist/mainnet.js';
import { created, height, isFactory, owner } from './fixtures/created.mjs';

const BIN = fileURLToPath(new URL('../dist/server.js', import.meta.url));
const publicFixture = mnemonicToAccount('test test test test test test test test test test test junk', { addressIndex: 2 });
const agent = publicFixture.address;
const account = '0x0000000000000000000000000000000000000004';
const stock = '0x0000000000000000000000000000000000000005';
const symbolAbi = parseAbi(['function symbol() view returns (string)']);
const ref = '0x' + '0a'.repeat(32);
const hash = '0x' + '0b'.repeat(32);
const noop = '0x00000000';
const rules = {
  maxDailyLossUsdg: 100_000_000n, maxPerTradeUsdg: 500_000_000n, maxOpenCostBasisUsdg: 1_000_000_000n,
  maxConsecutiveLosses: 0, maxTradesPerSession: 0, cooldownSec: 0, maxFeedAgeSec: 90_000,
  maxSlippageBps: 200, requireLiveFeed: false, blockOutsideMintWindow: false,
};
const state = {
  exists: true, sealed_: true, halted: false, sessionBroken: false, sessionId: 1n, unlockAt: 5000n,
  sealedFeedSeq: 1n, cooldownUntil: 0n, bondToken: zeroAddress, bondAmount: 0n, rules, trackedUsdg: 500_000_000n,
  realizedPnlUsdg: 0n, unrealizedLossUsdg: 0n, effectiveTotalLossUsdg: 0n, sessionTradeCount: 0, consecutiveLosses: 0,
  agent, positions: [], unavailable: [],
};
const gates = {
  paused: false, oraclePaused: false, blocked: false, registrySkipped: true, outsideWindow: false,
  feedRequiredOrStale: false, agentNeedsLiveFeed: false, answer: 100n * 10n ** 8n, age: 0n,
};
const pool = {
  stock, venue: 0, pool: owner, key: { currency0: zeroAddress, currency1: zeroAddress, fee: 0, tickSpacing: 0, hooks: zeroAddress },
};
const nominal = 10n ** 18n;

async function listen(handler) {
  const families = [];
  const server = createServer((req, res) => {
    families.push(req.socket.remoteFamily);
    let payload = '';
    req.on('data', (part) => { payload += part; });
    req.on('end', () => {
      const { id, method, params } = JSON.parse(payload);
      const reply = handler(method, params);
      res.setHeader('content-type', 'application/json');
      res.writeHead(reply.httpStatus ?? 200);
      res.end(JSON.stringify({ jsonrpc: '2.0', id, ...reply }));
    });
  });
  await new Promise((ok) => server.listen(0, '127.0.0.1', ok));
  return { server, families, url: 'http://localhost:' + server.address().port };
}

function eventFor(side, txHash) {
  const eventName = side === 'buy' ? 'BuyExecuted' : 'SellExecuted';
  const item = accountAbi.find((entry) => entry.type === 'event' && entry.name === eventName);
  return {
    transactionHash: txHash, blockNumber: numberToHex(BigInt(height) + 1n), status: '0x1',
    logs: [{
      address: account, logIndex: '0x1',
      topics: encodeEventTopics({ abi: accountAbi, eventName, args: { sessionId: 1n, caller: agent, stock } }),
      data: encodeAbiParameters(item.inputs.filter((input) => !input.indexed), side === 'buy'
        ? [100_000_000n, nominal, ref] : [nominal, 100_000_000n, 0n, ref]),
    }],
  };
}

test('IPv4 transport retries transient errors and reads through configured fallback', async () => {
  let attempts = 0;
  const target = await listen(() => ++attempts === 1 ? { httpStatus: 429 } : { result: '0x1237' });
  try {
    const dead = new URL('http://[::1]:' + target.server.address().port);
    const rpc = new Rpc([dead, new URL(target.url)]);
    assert.equal(await rpc.request('eth_chainId'), '0x1237');
    assert.equal(attempts, 2);
    assert.deepEqual(target.families, ['IPv4', 'IPv4']);
  } finally { target.server.closeAllConnections(); target.server.close(); }
});

test('stdio tools cover rising fees, bounded submission and receipt recovery, and key privacy', async () => {
  const temp = await mkdtemp(join(tmpdir(), 'lockout-protocol-'));
  const key = '0x' + Buffer.from(publicFixture.getHdKey().privateKey).toString('hex');
  const keyFile = join(temp, 'agent.key');
  const logFile = join(temp, 'transactions.jsonl');
  await writeFile(keyFile, key + '\n', { mode: 0o600 });

  let mode = 'pass';
  let side = 'buy';
  let sent = 0;
  let receipt = null;
  let signedHash, sentAt;
  let primaryLookups = 0, fallbackLookups = 0, receiptLookups = 0, lastReceiptLookup;
  const gasPrice = 20_000_000n;
  const estimate = 65_536n;
  const gas = estimate * 125n / 100n;
  const raisedBaseFee = gasPrice * 106n / 100n;
  const signedTxs = [];
  const nonces = [];
  const target = await listen((method, params) => {
    if (mode === 'offline') return { error: { code: -32603, message: key, data: key } };
    if (method === 'eth_chainId') return { result: mode === 'wrong-chain' ? '0x1' : '0x1237' };
    if (method === 'eth_getBlockByNumber') return { result: { number: height, timestamp: '0x1', hash } };
    if (method === 'eth_getLogs') return { result: [created(account, undefined, agent)] };
    if (method === 'eth_simulateV1') {
      assert.equal(params[0].blockStateCalls[0].blockOverrides.time, '0x1');
      return { result: [{ calls: [eventFor('sell', hash)] }] };
    }
    if (method === 'eth_estimateGas') return { result: numberToHex(estimate) };
    if (method === 'eth_gasPrice') return { result: numberToHex(gasPrice) };
    if (method === 'eth_getBalance') return { result: numberToHex(mode === 'low-eth' ? gas * 2n * gasPrice - 1n : 10n ** 18n) };
    if (method === 'eth_getTransactionCount') {
      nonces.push(params[1]);
      return { result: '0x' + sent.toString(16) };
    }
    if (method === 'eth_sendRawTransaction') {
      sent++;
      const txHash = keccak256(params[0]);
      const signed = parseTransaction(params[0]);
      const tip = signed.type === 'eip1559' ? fromRlp('0x' + params[0].slice(4))[2] : undefined;
      signedTxs.push({ signed, tip });
      signedHash = txHash;
      sentAt = performance.now();
      receipt = eventFor(side, txHash);
      if (mode === 'reject') Object.assign(receipt, { status: '0x0', logs: [] });
      if ((signed.maxFeePerGas ?? signed.gasPrice) < raisedBaseFee || mode === 'not-accepted' || mode === 'accepted-on-fallback') {
        return { error: { code: -32000, message: 'max fee per gas less than block base fee ' + key } };
      }
      return { result: txHash };
    }
    if (method === 'eth_getTransactionByHash') {
      primaryLookups++;
      assert.equal(params[0], signedHash);
      return { result: null };
    }
    if (method === 'eth_getTransactionReceipt') {
      receiptLookups++;
      lastReceiptLookup = performance.now();
      return { result: mode === 'no-receipt' ? null : receipt };
    }
    const [{ to, data }] = params;
    const abi = isEqual(to, lens) ? lensAbi : isFactory(to) ? factoryAbi : isEqual(to, stock) ? symbolAbi : accountAbi;
    const { functionName, args } = decodeFunctionData({ abi, data });
    const rejection = encodeErrorResult({ abi: accountAbi, errorName: 'OverPerTradeCap' });
    let result;
    switch (functionName) {
      case 'isAccount': result = isEqual(to, factory) && mode !== 'unknown'; break;
      case 'factory': result = factory; break;
      case 'accountState': result = { ...state, agent: mode === 'revoked' ? zeroAddress : agent }; break;
      case 'markets': result = [{ stock, feed: stock, poolRefs: [ref], gates, agentCanBuy: true, agentCanSell: true }]; break;
      case 'sessionFeed': result = stock; break;
      case 'listedAssets': result = [stock]; break;
      case 'symbol': result = 'ACME'; break;
      case 'mintWindow': result = [false, 3000n]; break;
      case 'chainGates': result = gates; break;
      case 'poolRefsOf': result = [ref]; break;
      case 'pools': result = pool; break;
      case 'owner': result = owner; break;
      case 'agent': result = mode === 'revoked' ? zeroAddress : agent; break;
      case 'halted': result = false; break;
      case 'previewBuy': result = mode === 'reject' ? [1, 11, rejection, 0, 0n] : [0, 0, noop, 0, nominal]; break;
      case 'previewSell': result = [0, 0, noop, 100_000_000n, 0n]; break;
      case 'simulateBuy':
        return { error: { code: 3, data: mode === 'reject'
          ? encodeErrorResult({ abi: accountAbi, errorName: 'GateRevert', args: [11, rejection] })
          : encodeErrorResult({ abi: accountAbi, errorName: 'BuyPreview', args: [nominal, 100_000_000n, 0] }) } };
      case 'simulateSell':
        return { error: { code: 3, data: encodeErrorResult({ abi: accountAbi, errorName: 'SellPreview', args: [100_000_000n, 0n] }) } };
      default: return { error: { code: -32601, message: key } };
    }
    return { result: encodeFunctionResult({ abi, functionName, args, result }) };
  });
  const fallback = await listen((method, params) => {
    assert.equal(method, 'eth_getTransactionByHash');
    assert.equal(params[0], signedHash);
    fallbackLookups++;
    return { result: mode === 'accepted-on-fallback' ? { hash: signedHash } : null };
  });

  const isEqual = (a, b) => a.toLowerCase() === b.toLowerCase();
  const outputs = [];
  class RecordingTransport extends StdioClientTransport {
    async start() {
      await super.start();
      this._process.stdout.on('data', (chunk) => outputs.push(String(chunk)));
    }
  }
  const transport = new RecordingTransport({
    command: process.execPath, args: [BIN], stderr: 'pipe',
    env: {
      LOCKOUT_RPC_URL: target.url, LOCKOUT_FACTORY: factory, LOCKOUT_LENS: lens, LOCKOUT_ACCOUNT: account,
      LOCKOUT_AGENT_KEY_FILE: keyFile, LOCKOUT_TX_JOURNAL: logFile, LOCKOUT_RPC_FALLBACK: fallback.url,
    },
  });
  const stderr = transport.stderr;
  stderr?.on('data', (chunk) => outputs.push(String(chunk)));
  const cli = new Client({ name: 'protocol-client', version: '0.1.0' });
  const input = {
    account_status: {}, markets: {}, quote: { stock, side: 'buy', amount: '100.0' },
    preview_buy: { stock, usdgIn: '100.0' }, preview_sell: { stock, sharesIn: '1.0' },
    buy: { stock, usdgIn: '100.0' }, sell: { stock, sharesIn: '1.0' },
  };
  async function call(name) {
    const result = await cli.callTool({ name, arguments: input[name] });
    outputs.push(JSON.stringify(result));
    return result;
  }
  try {
    await cli.connect(transport);
    const listed = (await cli.listTools()).tools;
    assert.deepEqual(listed.slice(0, 7).map((tool) => tool.name).sort(), Object.keys(input).sort());
    assert.deepEqual(listed.slice(7).map(t => t.name), ['scoped_buy_status', 'scoped_buy_preview']);
    for (const { name, description, annotations, inputSchema } of listed) {
      const writable = name === 'buy' || name === 'sell';
      assert(description?.trim().length >= 40, name);
      assert(annotations?.title?.trim(), name);
      assert.equal(annotations.readOnlyHint, !writable, name);
      assert.equal(annotations.destructiveHint, writable, name);
      assert.equal(annotations.idempotentHint, !writable, name);
      assert.equal(annotations.openWorldHint, true, name);
      for (const [parameter, schema] of Object.entries(inputSchema.properties ?? {})) {
        assert(schema.description?.trim(), name + '.' + parameter);
      }
    }
    // Both signing tools reject tickers before the first RPC or access to the signing path.
    for (const name of ['buy', 'sell']) {
      for (const invalid of ['ACME', '0x1234', '0xaB' + 'ab'.repeat(19)]) {
        const rejected = await cli.callTool({ name, arguments: { ...input[name], stock: invalid } });
        assert(rejected.isError);
        assert.match(rejected.content[0].text, /token address/);
      }
    }
    assert.equal(target.families.length + fallback.families.length, 0);
    assert.equal(signedTxs.length, 0);
    await assert.rejects(readFile(logFile), { code: 'ENOENT' });
    for (const name of Object.keys(input)) {
      if (name === 'sell') side = 'sell';
      const result = await call(name);
      assert(!result.isError, name + ' should succeed');
      assert(result.structuredContent);
      if (name === 'markets') assert.equal(result.structuredContent.assets[0].symbol, 'ACME');
      if (['quote', 'preview_buy', 'preview_sell'].includes(name)) {
        const resolved = await cli.callTool({ name, arguments: { ...input[name], stock: 'aCmE' } });
        assert.equal(resolved.structuredContent.stock, stock);
        assert.deepEqual(resolved.structuredContent, result.structuredContent);
      }
    }
    mode = 'reject';
    side = 'buy';
    const rejected = await call('buy');
    assert(!rejected.isError);
    assert.equal(rejected.structuredContent.gateIndex, 11);
    assert.equal(rejected.structuredContent.txStatus, 0);
    assert(rejected.structuredContent.predictionMatched);
    mode = 'revoked';
    assert((await call('buy')).isError);
    assert((await call('sell')).isError);
    mode = 'wrong-chain';
    for (const name of Object.keys(input)) assert((await call(name)).isError);
    mode = 'unknown';
    assert((await call('account_status')).isError);
    mode = 'offline';
    for (const name of Object.keys(input)) assert((await call(name)).isError);

    mode = 'pass';
    const partial = await cli.callTool({ name: 'quote', arguments: { stock, side: 'sell', amount: '1.5' } });
    outputs.push(JSON.stringify(partial));
    assert(!partial.isError);
    assert.equal(partial.structuredContent.pools[0].sharesPaid, String(nominal));

    assert.equal(sent, 3);
    for (const [index, { signed, tip }] of signedTxs.entries()) {
      assert.equal(signed.type, 'eip1559');
      assert.equal(signed.maxFeePerGas, gasPrice * 2n);
      assert.equal(tip, '0x'); // EIP-1559 RLP encodes a zero integer as empty bytes.
      assert.equal(signed.chainId, 4663);
      assert.equal(signed.nonce, index);
      assert(isEqual(signed.to, account));
    }
    assert.equal(signedTxs[0].signed.gas, gas);
    assert.equal(decodeFunctionData({ abi: accountAbi, data: signedTxs[0].signed.data }).functionName, 'buy');

    mode = 'low-eth';
    const low = await call('buy');
    assert(low.isError);
    assert.equal(low.structuredContent.error, 'Insufficient ETH for transaction gas');
    assert.equal(sent, 3);

    mode = 'not-accepted';
    const start = performance.now();
    const priorReceiptLookups = receiptLookups;
    const missing = await call('buy');
    const refusalMs = performance.now() - start;
    assert(missing.isError && refusalMs < 6000, 'Known refusal should return within 6 seconds');
    assert.equal(missing.structuredContent.error, 'RPC did not accept the transaction');
    assert.equal(missing.structuredContent.txHash, signedHash);
    assert.equal(receiptLookups, priorReceiptLookups);
    assert(primaryLookups > 1 && fallbackLookups > 1);
    assert.equal(sent, 4);

    mode = 'accepted-on-fallback';
    const priorFallbackLookups = fallbackLookups;
    const recovered = await call('buy');
    assert(!recovered.isError);
    assert.equal(recovered.structuredContent.txHash, signedHash);
    assert.equal(recovered.structuredContent.outcome, 'EXECUTED');
    assert(fallbackLookups > priorFallbackLookups);
    assert.equal(sent, 5);

    mode = 'no-receipt';
    const unavailable = await call('buy');
    const receiptMs = performance.now() - sentAt;
    assert(unavailable.isError && receiptMs >= 29_500 && receiptMs < 31_000, 'Receipt lookup should end at 30 seconds');
    assert(lastReceiptLookup - sentAt <= 30_100);
    assert.equal(unavailable.structuredContent.error, 'Transaction receipt was unavailable within 30 seconds');
    assert.equal(unavailable.structuredContent.txHash, signedHash);
    assert.equal(sent, 6);
    assert(nonces.every((tag) => tag === 'pending'));
    const journal = await readFile(logFile, 'utf8');
    outputs.push(journal);
    const rows = journal.trim().split('\n').map(JSON.parse);
    assert.equal(rows.length, 12);
    assert.equal(rows[5].txStatus, 0);
    assert.equal(rows[7].status, 'submission_error');
    assert.equal(rows[7].rpcCode, -32000);
    assert.equal(rows[7].txHash, missing.structuredContent.txHash);
    assert.equal(rows[9].status, 'confirmed');
    assert.equal(rows[9].txHash, recovered.structuredContent.txHash);
    assert.equal(rows[11].status, 'outcome_unavailable');
    assert.equal(rows[11].txHash, unavailable.structuredContent.txHash);
    assert(!outputs.join('').toLowerCase().includes(key.slice(2).toLowerCase()), 'private fixture must never be emitted');
    assert(target.families.every((family) => family === 'IPv4'));
    console.log(JSON.stringify({ refusalMs: Math.round(refusalMs), receiptMs: Math.round(receiptMs), fallbackLookups }));
  } finally {
    await cli.close();
    target.server.closeAllConnections();
    target.server.close();
    fallback.server.closeAllConnections();
    fallback.server.close();
    await rm(temp, { recursive: true, force: true });
  }
});

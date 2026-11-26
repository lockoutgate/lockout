import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import {
  decodeEventLog, decodeFunctionResult, encodeAbiParameters, encodeDeployData, encodeFunctionData,
  isAddressEqual, keccak256, numberToHex, parseAbi, zeroAddress,
} from 'viem';
import { mnemonicToAccount } from 'viem/accounts';
import { rpcUrls } from '../dist/config.js';
import { Rpc } from '../dist/rpc.js';
import { accountAbi, factoryAbi, lensAbi } from '../dist/contracts.js';

const source = new URL('../../contracts/', import.meta.url);
const BIN = fileURLToPath(new URL('../dist/server.js', import.meta.url));
const USDG = '0x5fc5360D0400a0Fd4f2af552ADD042D716F1d168';
const REGISTRY = '0xe10b6f6b275de231345c20d14ab812db62151b00';
const V3_FACTORY = '0x1f7d7550b1b028f7571e69a784071f0205fd2efa';
const META_FACTORY = '0xc63d7338c178e805c544b8f897066bd3bbcbe136';
const V4_MANAGER = '0x8366a39cc670b4001a1121b8f6a443a643e40951';
const NVDA = '0xd0601ce157db5bdc3162bbac2a2c8af5320d9eec';
const NVDA_FEED = '0x379ec4f7c378f34a1b47e4f3cbebcbac3e8e9f15';
const NVDA_POOL = '0xd4eb21209c4d6093f80b5b84f5c45cc093ea14a3';
const SPY = '0x117cc2133c37b721f49de2a7a74833232b3b4c0c';
const SPY_FEED = '0x319724394d3a0e3669269846abe664cd621f9f6a';
const USDG_HOLDER = '0x4a9b7ccba4a3cd9ee604afa95d3dfa77d0d593e5';
const BOND = '0xda4a075417d613ec018c8959fea6ab5ac5d5b78c';
const UNIT = 10n ** 18n;
const rules = {
  maxDailyLossUsdg: 100_000_000n, maxPerTradeUsdg: 500_000_000n, maxOpenCostBasisUsdg: 1_000_000_000n,
  maxConsecutiveLosses: 0, maxTradesPerSession: 0, cooldownSec: 0, maxFeedAgeSec: 90_000, maxSlippageBps: 200,
  requireLiveFeed: false, blockOutsideMintWindow: false,
};
const token = parseAbi([
  'function balanceOf(address) view returns (uint256)', 'function transfer(address,uint256) returns (bool)',
  'function approve(address,uint256) returns (bool)', 'function latestRoundData() view returns (uint80,int256,uint256,uint256,uint80)',
]);
const relayUrl = process.env.LOCKOUT_FORK_RELAY;
const children = [];
const temp = await mkdtemp(join(tmpdir(), 'lockout-fork-'));
let client;

function child(command, args, env = process.env) {
  const proc = spawn(command, args, { env, stdio: 'ignore' });
  proc.on('error', () => {});
  children.push(proc);
  return proc;
}

async function localPort() {
  return await new Promise((ok, fail) => {
    const listener = createServer();
    listener.once('error', fail);
    listener.listen(0, '127.0.0.1', () => {
      const { port } = listener.address();
      listener.close(() => ok(port));
    });
  });
}

async function awaitChain(rpc, proc, stage) {
  const deadline = Date.now() + 180_000;
  while (Date.now() < deadline && proc?.exitCode == null) {
    try {
      if (Number(await rpc.request('eth_chainId', [], Date.now() + 2_000)) === 4663) return;
    } catch { /* Process may still be loading the fixed block. */ }
    await delay(500);
  }
  throw new Error(stage + ' did not become ready');
}

function assertNoKey(outputs, key) {
  const fragment = key.slice(2).toLowerCase();
  assert(outputs.every((output) => !String(output).toLowerCase().includes(fragment)), 'Signing material appeared in output');
}

async function run() {
  const publicRpc = new Rpc(rpcUrls());
  assert.equal(Number(await publicRpc.request('eth_chainId')), 4663, 'upstream chain');
  const head = await publicRpc.request('eth_getBlockByNumber', ['latest', false]);
  let upstream = relayUrl;
  if (!upstream) {
    const relayPort = await localPort();
    upstream = 'http://127.0.0.1:' + relayPort;
    const relay = child('python3', [fileURLToPath(new URL('script/rpc4.py', source)), '--port', String(relayPort)], {
      ...process.env, RHC_RPC_URL: rpcUrls()[0].href, RHC_RPC_FALLBACK: rpcUrls()[1]?.href ?? '',
    });
    await awaitChain(new Rpc([new URL(upstream)]), relay, 'IPv4 relay');
  }

  const port = await localPort();
  const local = 'http://127.0.0.1:' + port;
  const rpc = new Rpc([new URL(local)]);
  const fork = child('anvil', [
    '--quiet', '--host', '127.0.0.1', '--port', String(port), '--chain-id', '4663', '--hardfork', 'cancun',
    '--fork-url', upstream, '--fork-block-number', String(Number(head.number)), '--timeout', '120000', '--no-rate-limit',
  ]);
  await awaitChain(rpc, fork, 'Anvil fork');
  assert.equal(await rpc.request('eth_blockNumber'), head.number);
  console.log(JSON.stringify({ stage: 'fork', blockNumber: Number(head.number), timestamp: new Date(Number(head.timestamp) * 1000).toISOString() }));

  const [admin, owner, agent] = await rpc.request('eth_accounts');
  // The standard public Anvil mnemonic is only used in this local fork.
  const fixture = mnemonicToAccount('test test test test test test test test test test test junk', { addressIndex: 2 });
  assert(isAddressEqual(agent, fixture.address));
  const key = '0x' + Buffer.from(fixture.getHdKey().privateKey).toString('hex');
  const keyFile = join(temp, 'agent.key');
  const journalFile = join(temp, 'transactions.jsonl');
  await writeFile(keyFile, key + '\n', { mode: 0o600 });

  async function read(address, abi, functionName, args = [], block = 'latest') {
    const data = encodeFunctionData({ abi, functionName, args });
    const result = await rpc.request('eth_call', [{ to: address, data }, block]);
    return decodeFunctionResult({ abi, functionName, args, data: result });
  }

  const feedAnswer = async (feed) => (await read(feed, token, 'latestRoundData'))[1];
  const nvda0 = await feedAnswer(NVDA_FEED);
  const spy0 = await feedAnswer(SPY_FEED);
  assert(nvda0 > 0n && spy0 > 0n);
  const updateFeed = async (feed, price) => {
    // A 5-word response with an updating timestamp and a positive answer.
    const code = '0x7f' + price.toString(16).padStart(64, '0') + '6020524260605260a06000f3';
    await rpc.request('anvil_setCode', [feed, code]);
    await rpc.request('evm_mine');
  };

  async function receipt(hash) {
    const deadline = Date.now() + 120_000;
    while (Date.now() < deadline) {
      const result = await rpc.request('eth_getTransactionReceipt', [hash], deadline);
      if (result) return result;
      await delay(250);
    }
    throw new Error('Local fork receipt timeout');
  }
  async function send(tx, stage) {
    const hash = await rpc.request('eth_sendTransaction', [{ gas: '0xe4e1c0', ...tx }]);
    const result = await receipt(hash);
    assert.equal(Number(result.status), 1, stage);
    console.log(JSON.stringify({ stage, txHash: hash, status: Number(result.status) }));
    return result;
  }
  const write = (from, to, abi, functionName, args = [], stage = functionName) =>
    send({ from, to, data: encodeFunctionData({ abi, functionName, args }) }, stage);
  async function deploy(name, args = []) {
    const artifact = JSON.parse(await readFile(new URL('out/' + name + '.sol/' + name + '.json', source), 'utf8'));
    return (await send({ from: admin, data: encodeDeployData({ abi: artifact.abi, bytecode: artifact.bytecode.object, args }) },
      'deploy ' + name)).contractAddress;
  }
  const logs = (result, address, abi) => result.logs.filter((event) => isAddressEqual(event.address, address)).flatMap((event) => {
    try { return [decodeEventLog({ abi, topics: event.topics, data: event.data })]; } catch { return []; }
  });

  const implementation = await deploy('LockoutAccount');
  const factory = await deploy('LockoutFactory', [USDG, REGISTRY, implementation, V3_FACTORY, META_FACTORY, V4_MANAGER]);
  const lens = await deploy('LockoutLens', [factory]);
  await write(admin, factory, factoryAbi, 'setToken', [BOND, UNIT]);
  for (const [stock, feed] of [[NVDA, NVDA_FEED], [SPY, SPY_FEED]]) {
    await write(admin, factory, factoryAbi, 'listAsset', [stock, feed]);
  }
  const nvdaSpec = encodeAbiParameters([{ type: 'address' }], [NVDA_POOL]);
  const spySpec = encodeAbiParameters(
    [{ type: 'address' }, { type: 'address' }, { type: 'uint24' }, { type: 'int24' }, { type: 'address' }],
    [SPY, USDG, 500, 5, zeroAddress]);
  await write(admin, factory, factoryAbi, 'listPool', [NVDA, 0, nvdaSpec]);
  await write(admin, factory, factoryAbi, 'listPool', [SPY, 2, spySpec]);
  await updateFeed(NVDA_FEED, nvda0);
  await updateFeed(SPY_FEED, spy0);
  const created = await write(owner, factory, factoryAbi, 'createAccount', [agent]);
  const account = logs(created, factory, factoryAbi).find((row) => row.eventName === 'AccountCreated').args.account;
  const deposit = 1_000_000_000n;
  const bond = 2n * UNIT;
  assert(await read(USDG, token, 'balanceOf', [USDG_HOLDER]) >= deposit);
  await rpc.request('anvil_impersonateAccount', [USDG_HOLDER]);
  await rpc.request('anvil_setBalance', [USDG_HOLDER, numberToHex(UNIT)]);
  await write(USDG_HOLDER, USDG, token, 'transfer', [owner, deposit], 'fund USDG');
  await write(owner, USDG, token, 'approve', [account, deposit], 'approve USDG');
  const balanceSlot = keccak256(encodeAbiParameters([{ type: 'address' }, { type: 'uint256' }], [owner, 0n]));
  await rpc.request('anvil_setStorageAt', [BOND, balanceSlot, numberToHex(bond, { size: 32 })]);
  assert.equal(await read(BOND, token, 'balanceOf', [owner]), bond, 'bond balance fixture');
  await write(owner, BOND, token, 'approve', [account, bond], 'approve bond');
  await write(owner, account, accountAbi, 'depositUsdg', [1_000_000_000n]);
  const bell = BigInt((await rpc.request('eth_getBlockByNumber', ['latest', false])).timestamp) + 3_620n;
  await write(owner, account, accountAbi, 'seal', [rules, bell, bond]);
  const preRefund = await read(BOND, token, 'balanceOf', [owner]);

  const stdout = [];
  class RecordingTransport extends StdioClientTransport {
    async start() {
      await super.start();
      this._process.stdout.on('data', (chunk) => stdout.push(String(chunk)));
    }
  }
  const transport = new RecordingTransport({ command: process.execPath, args: [BIN], stderr: 'pipe', env: {
    LOCKOUT_RPC_URL: local, LOCKOUT_FACTORY: factory, LOCKOUT_LENS: lens, LOCKOUT_ACCOUNT: account,
    LOCKOUT_AGENT_KEY_FILE: keyFile, LOCKOUT_TX_JOURNAL: journalFile,
  } });
  const stderr = [];
  transport.stderr?.on('data', (chunk) => stderr.push(String(chunk)));
  client = new Client({ name: 'fork-client', version: '0.1.0' });
  await client.connect(transport);
  const captures = [];
  async function tool(name, args = {}, allowError = false) {
    const response = await client.callTool({ name, arguments: args }, undefined, { timeout: 220_000 });
    captures.push(JSON.stringify(response));
    const value = response.structuredContent;
    assert(!response.isError || allowError, name + ': ' + value?.error);
    return { value, isError: response.isError };
  }
  const readTool = async (...args) => (await tool(...args)).value;
  const status = () => readTool('account_status');
  const hashes = [];
  async function trade(name, args, expected, gate = null, label = name) {
    const result = await readTool(name, args);
    assert.equal(result.outcome, expected, label);
    assert.equal(result.gateIndex, gate, label);
    assert.equal(result.predictionMatched, true, label);
    const r = await receipt(result.txHash);
    assert.equal(result.txStatus, Number(r.status));
    assert.equal(result.txStatus, expected === 'REJECTED_REVERT' ? 0 : 1);
    const events = logs(r, account, accountAbi);
    const executed = events.find((event) => event.eventName === (name === 'buy' ? 'BuyExecuted' : 'SellExecuted'));
    const latched = events.find((event) => event.eventName === 'LockoutTriggered');
    if (expected === 'EXECUTED') {
      assert(executed);
      for (const key of name === 'buy' ? ['sharesOut', 'usdgPaid'] : ['sharesPaid', 'usdgOut', 'tradePnl']) {
        assert.equal(result[key], String(executed.args[key]));
      }
    } else if (expected === 'REJECTED_HALT_LATCHED') {
      assert(latched && !executed && !result.executed);
      assert.equal(latched.args.reasonCode, 2);
      assert.equal(result.reason, 'REASON_MTM_LOSS');
    } else assert.equal(events.length, 0);
    hashes.push(result.txHash);
    console.log(JSON.stringify({
      stage: label, txHash: result.txHash, txStatus: result.txStatus, outcome: result.outcome,
      gateIndex: result.gateIndex, errorName: result.errorName, pools: result.poolRef, events: events.map((event) => event.eventName),
    }));
    return result;
  }

  const initial = await status();
  assert(initial.sealed && !initial.halted && isAddressEqual(initial.agent, agent));
  assert.equal(initial.trackedUsdg.raw, '1000000000');
  assert.equal(initial.bond.amount.raw, String(bond));
  const markets = await readTool('markets');
  assert.equal(markets.assets.length, 2);
  const quoted = await readTool('quote', { stock: NVDA, side: 'buy', amount: '200.0' });
  assert.equal(quoted.pools[0].venue, 'UNI_V3');
  assert.equal(quoted.pools[0].outcome, 'EXECUTED');
  const nvdaBuy = { stock: NVDA, usdgIn: '200.0' };
  const preview = await readTool('preview_buy', nvdaBuy);
  assert.equal(preview.outcome, 'EXECUTED');
  const filled = await trade('buy', nvdaBuy, 'EXECUTED', null, 'NVDA buy');
  assert.equal(filled.sharesOut, preview.sharesOut);
  const cap = await trade('buy', { stock: NVDA, usdgIn: '501.0' }, 'REJECTED_REVERT', 11, 'buy over cap');
  assert.equal(cap.errorName, 'OverPerTradeCap');

  const spyBuy = await trade('buy', { stock: SPY, usdgIn: '200.0' }, 'EXECUTED', null, 'SPY v4 buy');
  assert.equal(spyBuy.venue, 'UNI_V4');
  const spyOrder = { stock: SPY, sharesIn: spyBuy.sharesOut };
  assert.equal((await readTool('quote', { stock: SPY, side: 'sell', amount: spyBuy.sharesOut })).pools[0].sharesPaid, spyBuy.sharesOut);
  assert.equal((await trade('sell', spyOrder, 'EXECUTED', null, 'SPY v4 sell')).venue, 'UNI_V4');

  await updateFeed(NVDA_FEED, nvda0 / 4n);
  const before = await status();
  const latchPreview = await readTool('preview_buy', nvdaBuy);
  assert.equal(latchPreview.outcome, 'REJECTED_HALT_LATCHED');
  assert.equal(latchPreview.gateIndex, 5);
  assert(!(await status()).halted, 'preview must not latch');
  await trade('buy', nvdaBuy, 'REJECTED_HALT_LATCHED', 5, 'MTM latch');
  const after = await status();
  assert(after.halted);
  assert.deepEqual(after.trackedUsdg, before.trackedUsdg);
  assert.equal(after.sessionTradeCount, before.sessionTradeCount);
  assert.deepEqual(after.positions.map((p) => p.shares), before.positions.map((p) => p.shares));
  assert.equal((await trade('buy', nvdaBuy, 'REJECTED_REVERT', 3, 'buy after latch')).errorName, 'AccountHalted');

  await updateFeed(NVDA_FEED, nvda0);
  const nvdaSell = { stock: NVDA, sharesIn: filled.sharesOut };
  const salePreview = await readTool('preview_sell', nvdaSell);
  assert.equal(salePreview.outcome, 'EXECUTED');
  assert.equal((await trade('sell', nvdaSell, 'EXECUTED', null, 'NVDA sell after latch')).tradePnl, salePreview.tradePnl);

  await write(owner, account, accountAbi, 'setAgent', [zeroAddress]);
  const nonce = await rpc.request('eth_getTransactionCount', [agent, 'pending']);
  const revoked = await tool('buy', nvdaBuy, true);
  assert(revoked.isError && !revoked.value.txHash);
  assert.equal(await rpc.request('eth_getTransactionCount', [agent, 'pending']), nonce);

  await rpc.request('evm_setNextBlockTimestamp', [Number(bell)]);
  const refundReceipt = await write(admin, account, accountAbi, 'release');
  assert(logs(refundReceipt, account, accountAbi).some((event) => event.eventName === 'SessionReleased'));
  const released = await status();
  assert(!released.sealed && released.bond.amount.raw === '0');
  assert.equal(await read(BOND, token, 'balanceOf', [owner]), preRefund + bond);
  assert.equal((await readTool('markets')).sessionRestriction.reason, 'NotSealed');
  const journal = await readFile(journalFile, 'utf8');
  const rows = journal.trim().split('\n').map(JSON.parse);
  assert.deepEqual(new Set(rows.map((row) => row.txHash)), new Set(hashes));
  assert.equal(rows.length, hashes.length * 2);
  assert.equal(rows.filter((row) => row.txStatus === 0).length, 2);
  await client.close();
  client = undefined;
  assertNoKey([stdout.join(''), stderr.join(''), ...captures, journal], key);
  console.log(JSON.stringify({ stage: 'verified', agentTransactions: hashes.length, journalRows: rows.length, keyMatches: 0 }));
}

try { await run(); }
catch (error) {
  console.error(error instanceof assert.AssertionError ? 'Fork assertion failed: ' + error.message
    : 'Fork execution failed: ' + error.message);
  process.exitCode = 1;
} finally {
  await client?.close();
  for (const proc of children.reverse()) proc.kill('SIGTERM');
  await rm(temp, { recursive: true, force: true });
}

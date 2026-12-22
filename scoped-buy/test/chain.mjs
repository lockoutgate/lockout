import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { createServer } from 'node:net';
import { setTimeout as wait } from 'node:timers/promises';
import { mkdtempSync, writeFileSync, mkdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { decodeEventLog, encodeDeployData, encodeFunctionData, getAddress,
  numberToHex, padHex, zeroAddress } from 'viem';
import { localRPC, nodeIdentity, artifact, read, json, CHAIN, FACTORY, deploymentFile,
  fingerprint, verifyDeployment, address, MAINNET } from '../lib/chain.mjs';

export const USD = 10n ** 6n;
export const SHARE = 10n ** 18n;
export const BOND = SHARE;
export const rules = {
  maxDailyLossUsdg: 10n * USD, maxPerTradeUsdg: 500n * USD, maxOpenCostBasisUsdg: 10_000n * USD,
  maxConsecutiveLosses: 0, maxTradesPerSession: 0, cooldownSec: 0, maxFeedAgeSec: 90_000,
  maxSlippageBps: 200, requireLiveFeed: false, blockOutsideMintWindow: false,
};

export async function freePort() {
  const listener = createServer().listen(0, '127.0.0.1');
  await once(listener, 'listening');
  const port = String(listener.address().port);
  await new Promise(resolve => listener.close(resolve));
  return port;
}

export async function start(height = 0) {
  const port = await freePort();
  const home = mkdtempSync(join(tmpdir(), 'scoped-anvil-'));
  const child = spawn('anvil', ['--host', '127.0.0.1', '--port', port, '--accounts', '0',
    '--chain-id', String(CHAIN), '--hardfork', 'cancun', '--number', String(height),
    '--timestamp', height ? '1798027200' : '1797864000', '--quiet'],
  { cwd: home, env: { HOME: home, PATH: process.env.PATH }, stdio: 'ignore' });
  const kill = () => child.kill();
  process.once('exit', kill);
  const stop = async () => {
    process.off('exit', kill);
    if (child.pid && child.exitCode === null && child.signalCode === null) {
      const closed = once(child, 'exit');
      child.kill();
      await closed;
    }
  };
  try {
    const rpc = localRPC(port);
    for (let i = 0; i < 100; ++i) {
      try { await rpc('web3_clientVersion'); break; }
      catch (err) {
        if (err.cause?.code !== 'ECONNREFUSED' || child.exitCode !== null) throw err;
        await wait(50);
      }
    }
    if (height) {
      assert.match(await rpc('web3_clientVersion'), /^anvil\//i);
      assert.equal(await rpc('eth_chainId'), '0x1237');
      assert.equal((await rpc('anvil_nodeInfo')).forkConfig.forkUrl, null);
    }
    const genesis = height ? (await rpc('eth_getBlockByNumber', ['latest', false])).hash : await nodeIdentity(rpc);
    assert.deepEqual(await rpc('eth_accounts'), []);
    assert.equal(await rpc('eth_blockNumber'), numberToHex(height));
    return { port, rpc, genesis, stop };
  } catch (error) {
    await stop();
    throw error;
  }
}

export async function setup(deployments) {
  const node = await start(deployments ? Number(MAINNET.blockNumber) + 1 : 0);
  try { return await populate(node, deployments); }
  catch (error) { await node.stop(); throw error; }
}

async function populate(node, deployments) {
  const { rpc } = node;
  const [one, two] = deployments || [];
  const [admin, owner, executor, other] = [1, 2, 3, 4].map(
    i => getAddress(numberToHex(0x72000 + i, { size: 20 })),
  );
  for (const actor of [admin, owner, executor, other]) {
    await rpc('anvil_impersonateAccount', [actor]);
    await rpc('anvil_setBalance', [actor, numberToHex(100n * SHARE)]);
  }
  const contracts = new Map();
  const head = () => rpc('eth_getBlockByNumber', ['latest', false]);
  const now = async () => BigInt((await head()).timestamp);
  async function send(from, to, data) {
    const tx = { from, data, gas: numberToHex(12_000_000), ...(to && { to }) };
    const h = await rpc('eth_sendTransaction', [tx]);
    let receipt;
    for (let i = 0; i < 100 && !receipt; ++i) {
      if (i) await wait(25);
      receipt = await rpc('eth_getTransactionReceipt', [h]);
    }
    assert.equal(receipt?.status, '0x1', 'Test setup failed for ' + data.slice(0, 10));
    return receipt;
  }
  async function deploy(name, args = [], source = name) {
    const { abi, bytecode } = artifact(name, source);
    const data = encodeDeployData({ abi, bytecode: bytecode.object, args });
    const receipt = await send(admin, null, data);
    const addr = address(receipt.contractAddress);
    contracts.set(addr, { abi, receipt });
    return addr;
  }
  function call(to, name, args = [], block = 'latest') {
    return read(rpc, block, to, contracts.get(to).abi, name, args);
  }
  function write(from, to, name, args = []) {
    const { abi } = contracts.get(to);
    return send(from, to, encodeFunctionData({ abi, functionName: name, args }));
  }
  const fixture = (name, args) => deploy(name, args, 'Fixtures');
  // Only for the offline site fixture. Copy freshly constructed code and initial scalar slots.
  async function at(fresh, to, slots = 0) {
    if (!to) return fresh;
    assert.equal(await rpc('eth_getCode', [to, 'latest']), '0x');
    await rpc('anvil_setCode', [to, await rpc('eth_getCode', [fresh, 'latest'])]);
    for (let i = 0; i < slots; i++) {
      const key = numberToHex(i, { size: 32 });
      await rpc('anvil_setStorageAt', [to, key, await rpc('eth_getStorageAt', [fresh, key, 'latest'])]);
    }
    contracts.set(to, contracts.get(fresh));
    return to;
  }
  const target = await at(await deploy('ScopedBuyDelegate'), deployments && MAINNET.address);
  const { transactionHash, blockNumber, blockHash } = contracts.get(target).receipt;
  const pin = deployments ? MAINNET : { chainId: CHAIN, factory: FACTORY, address: target, codeHash: fingerprint,
    genesis: node.genesis, transactionHash, blockNumber, blockHash };
  if (!deployments) await verifyDeployment(rpc, pin);
  const cash = await at(await fixture('Token', [6]), two?.usdg, 5);
  const bond = await at(await fixture('Token', [18]), two?.token, 5);
  const registry = await at(await fixture('Registry'), two?.registry);
  const markets = await at(await fixture('PoolRegistry'), two?.uniV3Factory);
  const meta = await at(await fixture('PoolRegistry'), two?.metadexFactory);
  const manager = await at(await fixture('PoolRegistry'), two?.poolManager);
  const implementation = await at(await deploy('LockoutAccountV2'), two?.implementation);
  const fresh = await deploy('LockoutFactoryV2', [cash, registry, implementation, markets, meta, manager]);
  await at(fresh, FACTORY, 1);
  assert.equal(await call(FACTORY, 'owner'), admin);
  const lens = await at(await deploy('LockoutLensV2', [FACTORY]), two?.lens);
  await write(admin, bond, 'mint', [owner, 1_000_000n * BOND]);
  await write(admin, cash, 'mint', [owner, 1_000_000n * USD]);
  await write(admin, FACTORY, 'setToken', [bond, BOND]);
  const assets = [];
  for (let i = 0; i < 3; ++i) {
    const stock = await deploy('LocalStock', [['AAA', 'BBB', 'CCC'][i]], 'LocalMarket');
    const feed = await fixture('Feed');
    await write(admin, feed, 'set', [100n * 10n ** 8n, await now(), false]);
    const pool = await fixture('Pool', [markets, cash, stock]);
    const poolRef = padHex(pool, { size: 32 }).toLowerCase();
    await write(admin, markets, 'add', [pool]);
    await write(admin, FACTORY, 'listAsset', [stock, feed]);
    await write(admin, FACTORY, 'listPool', [stock, 0, poolRef]);
    await write(admin, stock, 'mint', [pool, 100_000n * SHARE]);
    await write(admin, cash, 'mint', [pool, 1_000_000n * USD]);
    await write(admin, pool, 'fill', [100n * USD, SHARE]);
    assets.push({ stock, poolRef, feed, pool });
  }

  async function create(who = owner) {
    const created = await write(who, FACTORY, 'createAccount', [zeroAddress]);
    const { args } = decodeEventLog({ ...created.logs[0], abi: contracts.get(FACTORY).abi });
    const account = args.account;
    contracts.set(account, { abi: artifact('LockoutAccountV2').abi, receipt: created });
    assert.equal(await call(FACTORY, 'isAccount', [account]), true);
    assert.equal(await call(account, 'owner'), who);
    return account;
  }
  async function open({ count = 3, minimum = 1n, settings = {}, duration = 3600n, lifetime = 7200n } = {}) {
    const account = await create();
    const candidates = assets.slice(0, count).map(({ stock, poolRef }) => ({ stock, poolRef, minSharesOut: minimum }));
    const terms = { executor, expiresAt: await now() + lifetime, usdgIn: 100n * USD, candidates };
    await write(owner, cash, 'approve', [account, 1_000n * USD]);
    await write(owner, account, 'depositUsdg', [1_000n * USD]);
    await write(owner, target, 'configureGrant', [account, 1n, 0n, terms]);
    await write(owner, account, 'setAgent', [target]);
    await write(owner, bond, 'approve', [account, BOND]);
    await write(owner, account, 'seal', [{ ...rules, ...settings }, await now() + duration + 5n, BOND]);
    const grant = await call(target, 'grant', [account, 1n]);
    return { account, grant };
  }
  function save() {
    assert.ok(!deployments);
    mkdirSync(new URL('../local/', import.meta.url), { recursive: true, mode: 0o700 });
    writeFileSync(deploymentFile, json(pin) + '\n', { mode: 0o600 });
  }
  async function webConfig() {
    const v1 = await at(await deploy('LockoutAccount'), one?.implementation);
    const first = await at(await deploy('LockoutFactory', [cash, registry, v1, markets, meta, manager]), one?.factory, 1);
    const firstLens = await at(await deploy('LockoutLens', [first]), one?.lens);
    const timelock = await deploy('TimelockController', [172800n, [admin], [admin], zeroAddress]);
    await write(admin, first, 'setToken', [bond, BOND]);
    for (const asset of assets) {
      await write(admin, first, 'listAsset', [asset.stock, asset.feed]);
      await write(admin, first, 'listPool', [asset.stock, 0, asset.poolRef]);
    }
    const config = (version, factory, implementation, lens) => ({
      version, factory, implementation, lens, factoryBlock: Number(contracts.get(factory).receipt.blockNumber),
      chainId: CHAIN, timelock, token: bond, usdg: cash, registry, uniV3Factory: markets, metadexFactory: meta, poolManager: manager,
    });
    const records = [config('v1', first, v1, firstLens), config('v2', FACTORY, implementation, lens)];
    return {
      chainId: CHAIN, deployments: records, creationVersion: 'v2', rpc: 'http://127.0.0.1:' + node.port,
      explorer: 'https://explorer.test', siteUrl: 'https://site.test', sourcify: 'https://source.test/{address}',
      factory: first, lens: firstLens, factoryBlock: records[0].factoryBlock, token: bond, timelock,
      selfTestAccount: null, selfTestTxs: null,
    };
  }
  return { ...node, contracts, admin, owner, executor, other, target, pin, assets, cash, bond, lens,
    implementation, call, write, now, open, create, save, head, webConfig };
}

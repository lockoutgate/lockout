import assert from 'node:assert/strict';
import test from 'node:test';
import { encodeErrorResult, numberToHex, zeroAddress } from 'viem';
import { configuration, readSigner, selection, ToolError } from '../dist/config.js';
import { Chain, contractsFor } from '../dist/contracts.js';
import { validateRegistry } from '../dist/deployments.mjs';
import { creationRows, identifyAccount, logWindows, MembershipError } from '../dist/identity.mjs';
import { primary, registry } from '../dist/mainnet.js';
import { RpcError } from '../dist/rpc.js';
import { evaluate } from '../dist/tools/preview.js';
import { accountHeadroom, agentSellFloorBps } from '../dist/tools/read.js';
import { errorInfo, gateName, verdict } from '../dist/verdict.js';
import { created, owner, height } from './fixtures/created.mjs';

const addr = digit => '0x' + digit.repeat(40);
const [account, other, stock, feed, first, second] = ['2', '3', '4', '5', '6', '7'].map(addr);
const dual = { creationVersion: 'v2', deployments: [
  primary, { ...primary, version: 'v2', factory: addr('8'), lens: addr('9'), implementation: addr('1'),
    factoryBlock: primary.factoryBlock + 1 },
] };

test('the installed pair for new accounts leaves the original pair available', () => {
  const first = validateRegistry({ deployments: [primary], creationVersion: 'v1' });
  assert.deepEqual(first.deployments.map(d => d.version), ['v1']);
  assert.equal(first.creationVersion, 'v1');
  assert.equal(registry.creationVersion, 'v2');
  const second = registry.deployments.find(d => d.version === 'v2');
  assert.deepEqual([second.factory, second.lens, second.implementation, second.factoryBlock, second.timelock], [
    '0x0d0Ec8F1FcE3b6c24dF96EaE6e321d170be90Ca2', '0xc45C06d6241bd4A6AF90cEa61B4eaAf6DD90B334',
    '0x949Bba3D7B67785d30BEdB1d3d965C6d30Cea72b', 138319420, primary.timelock,
  ]);
  assert.deepEqual(selection({}), { version: 'v2', factory: second.factory, lens: second.lens, discover: true });
  for (const { version, factory, lens } of registry.deployments) {
    assert.deepEqual(selection({ LOCKOUT_FACTORY: factory, LOCKOUT_LENS: lens }), { version, factory, lens, discover: false });
  }
  assert.throws(() => selection({ LOCKOUT_FACTORY: second.factory, LOCKOUT_LENS: primary.lens }));
});

test('only a configured pair can be selected and the creation default is independent', () => {
  const target = registry.deployments.find(row => row.version === registry.creationVersion);
  assert.deepEqual(selection({}), { factory: target.factory, lens: target.lens, version: target.version, discover: true });
  assert.deepEqual(selection({ LOCKOUT_FACTORY: primary.factory.toLowerCase(), LOCKOUT_LENS: primary.lens }),
    { factory: primary.factory, lens: primary.lens, version: 'v1', discover: false });
  for (const extra of [
    { LOCKOUT_LENS: primary.lens }, { LOCKOUT_FACTORY: primary.factory },
    { LOCKOUT_FACTORY: primary.factory, LOCKOUT_LENS: other }, { LOCKOUT_VERSION: 'v3' },
    { LOCKOUT_FACTORY: primary.factory, LOCKOUT_LENS: primary.lens, LOCKOUT_VERSION: 'v2' },
  ]) assert.throws(() => selection(extra));
  const result = validateRegistry(dual);
  assert.equal(result.creationVersion, 'v2');
  assert(Object.isFrozen(result.deployments[0]));
  for (const change of [{ chainId: 1 }, { lens: primary.lens }, { implementation: primary.factory },
    { version: 'v1' }, { timelock: primary.implementation }, { factoryBlock: 0 }, { factoryBlock: 2.5 },
    { registry: other }, { poolManager: other }, { usdg: other }, { factory: zeroAddress }, { override: true }]) {
    const input = structuredClone(dual);
    Object.assign(input.deployments[1], change);
    assert.throws(() => validateRegistry(input));
  }
  assert.throws(() => validateRegistry({ deployments: [primary], creationVersion: 'v2' }));
});

test('only omitted addresses allow discovery, and explicit pairs must match their version', () => {
  const [v1, v2] = registry.deployments;
  const base = { LOCKOUT_ACCOUNT: account };
  for (const parse of [selection, configuration]) {
    assert.equal(parse(base).discover, true);
    for (const d of [v1, v2]) {
      const pair = { LOCKOUT_FACTORY: d.factory, LOCKOUT_LENS: d.lens };
      for (const settings of [pair, { ...pair, LOCKOUT_VERSION: d.version }, { LOCKOUT_VERSION: d.version }]) {
        const { factory, lens, version, discover } = parse({ ...base, ...settings });
        assert.deepEqual({ factory, lens, version, discover },
          { factory: d.factory, lens: d.lens, version: d.version, discover: false });
      }
      const conflicting = d === v1 ? v2 : v1;
      for (const settings of [
        { LOCKOUT_FACTORY: d.factory }, { LOCKOUT_LENS: d.lens },
        { ...pair, LOCKOUT_FACTORY: '' }, { ...pair, LOCKOUT_LENS: '' },
        { ...pair, LOCKOUT_LENS: conflicting.lens }, { ...pair, LOCKOUT_VERSION: conflicting.version },
      ]) assert.throws(() => parse({ ...base, ...settings }), ToolError);
    }
    for (const settings of [
      { LOCKOUT_FACTORY: '' }, { LOCKOUT_LENS: '' }, { LOCKOUT_FACTORY: '', LOCKOUT_LENS: '' },
      { LOCKOUT_VERSION: '' }, { LOCKOUT_VERSION: 'v3' }, { LOCKOUT_FACTORY: other, LOCKOUT_LENS: stock },
    ]) assert.throws(() => parse({ ...base, ...settings }), ToolError);
  }
  for (const settings of [{}, { LOCKOUT_ACCOUNT: '' }, { LOCKOUT_ACCOUNT: 'invalid' }]) {
    assert.throws(() => configuration(settings), /LOCKOUT_ACCOUNT/);
  }
});

test('account-only reads follow the registered Lens with an omitted or empty key file', async () => {
  const block = numberToHex(Math.max(...registry.deployments.map(d => d.factoryBlock)) + 1);
  for (const d of registry.deployments) {
    for (const key of [{}, { LOCKOUT_AGENT_KEY_FILE: '' }]) {
      const config = configuration({ LOCKOUT_ACCOUNT: account, ...key });
      assert.equal(config.discover, true);
      assert.equal(config.keyFile, key.LOCKOUT_AGENT_KEY_FILE);
      const chain = new Chain(config);
      chain.rpc.request = async method => {
        if (method === 'eth_chainId') return '0x1237';
        assert.equal(method, 'eth_getBlockByNumber');
        return { number: block };
      };
      chain.logs = async filters => filters.map(({ address, toBlock }) => {
        assert.equal(address, d.factory);
        return toBlock === block ? [{ ...created(account, BigInt(block)), address }] : [];
      });
      chain.call = async (to, abi, name, args, at) => {
        assert.equal(at, block);
        if (name === 'isAccount') {
          assert.deepEqual(args, [account]);
          return to === d.factory;
        }
        if (name === 'factory') {
          assert([d.lens, account].includes(to));
          return d.factory;
        }
        if (name === 'owner') { assert.equal(to, account); return owner; }
        assert.equal(name, 'accountState');
        assert.equal(to, d.lens);
        assert.deepEqual(args, [account]);
        return { exists: true };
      };
      const head = await chain.check();
      assert.equal(chain.config.version, d.version);
      assert.equal(chain.config.factory, d.factory);
      assert.equal((await chain.state(head.number)).exists, true);
      await assert.rejects(readSigner(config.keyFile), /LOCKOUT_AGENT_KEY_FILE for trading/);
    }
  }
});

function fixture(changes = {}) {
  const calls = [];
  const chain = {
    registry: validateRegistry(dual), contractsFor, creations: changes.creations,
    async call(to, abi, name, args, block) {
      assert.equal(block, height);
      assert.equal(name, 'isAccount');
      assert.deepEqual(args, [account]);
      calls.push(to);
      if (changes.fail === to) throw new Error('RPC unavailable');
      return to === primary.factory ? !changes.unknown : Boolean(changes.ambiguous);
    },
    async verifyCalls(rows) {
      assert(rows.every(row => row.at(-1) === height));
      assert.deepEqual(rows.map(row => row[0]), [primary.factory, primary.lens, account, account]);
      return [true, changes.lens ?? primary.factory, changes.account ?? primary.factory, changes.owner ?? owner];
    },
    async logs(filters) {
      calls.push('logs');
      assert.deepEqual(filters, [{ address: primary.factory, fromBlock: numberToHex(primary.factoryBlock), toBlock: height }]);
      return [changes.logs ?? [created(account), created(account)]];
    },
  };
  return { calls, read: version => identifyAccount(chain, height, account, version) };
}

test('direct registration, creation evidence and account links agree at the pinned block', async () => {
  const scope = fixture({ fail: dual.deployments[1].factory });
  const result = await scope.read('v1');
  assert.equal(result.creation.owner, owner);
  assert.equal(result.deployment.version, 'v1');
  assert.equal(scope.calls.length, 3);
  assert.deepEqual(logWindows(account, 100, 10_000_100).map(row => [Number(row.fromBlock), Number(row.toBlock)]),
    [[100, 10_000_099], [10_000_100, 10_000_100]]);
  const cache = { chainId: primary.chainId, version: 'v1', factoryBlock: primary.factoryBlock, logs: [created(account)] };
  const cached = fixture({ creations: cache });
  assert.equal((await cached.read()).creation.account, account);
  assert.deepEqual(cached.calls, []);
  for (const change of [{ chainId: 1 }, { version: 'v2' }, { factoryBlock: 1 },
    { logs: [created(account, BigInt(height) + 1n)] }, { logs: [{ ...created(account), address: other }] }]) {
    const uncached = fixture({ creations: { ...cache, ...change } });
    assert.equal((await uncached.read()).creation.account, account);
    assert(uncached.calls.includes('logs'));
  }
  await assert.rejects(fixture().read('v2'), /does not match/);
  await assert.rejects(fixture({ unknown: true }).read(), error => error instanceof MembershipError && error.missing);
  await assert.rejects(fixture({ unknown: true, fail: primary.factory }).read(), /RPC unavailable/);
  for (const input of [{ lens: other }, { owner: other }, { account: other }, { ambiguous: true },
    { logs: [] }, { logs: [created(other)] }, { logs: [{ ...created(account), address: other }] },
    { logs: [created(account, BigInt(primary.factoryBlock) - 1n)] }, { logs: [{ ...created(account), removed: true }] },
    { logs: [created(account), created(other)] }]) {
    await assert.rejects(fixture(input).read(), error => error instanceof MembershipError && !error.missing);
  }
  const logs = [created(account), { ...created(other), logIndex: '0x2' }];
  const rows = creationRows(primary, contractsFor('v1').factoryAbi, [...logs, ...logs], height);
  assert.equal(rows.size, 2);
  assert.equal(rows.get(account).owner, rows.get(other).owner);
});

const held = (stock, feed = zeroAddress, pending = false) => ({ stock, feed, shares: 1n, cost: 1n, answer: 0n, pending });
const ready = { sealed_: true, unlockAt: 20n, sessionBroken: false, halted: false, effectiveTotalLossUsdg: 9n,
  rules: { maxSlippageBps: 200, maxDailyLossUsdg: 10n, maxPerTradeUsdg: 10n, maxOpenCostBasisUsdg: 100n,
    requireLiveFeed: true, maxTradesPerSession: 0 }, trackedUsdg: 50n, sessionTradeCount: 0, cooldownUntil: 0n,
  agent: other, positions: [held(first), held(second)], unavailable: [] };

test('positive unpriced balances in order, failed pending mark, loss and prior latch stay distinct', () => {
  const read = changes => accountHeadroom({ ...ready, ...changes }, 10n, 'v2');
  assert.equal(accountHeadroom(ready, 10n, 'v1').ceiling, 10n);
  assert.equal(read({ rules: { ...ready.rules, requireLiveFeed: false } }).ceiling, 10n);
  assert.equal(read({ positions: [{ ...held(first), shares: 0n }] }).ceiling, 10n);
  assert.equal(read({}).ceiling, null);
  assert.deepEqual(read({}).gate05, { reason: 'UNPRICED_HOLDING', stock: first });
  const positions = [held(second), held(first), held(stock, feed), held(other, feed, true)];
  assert.deepEqual(read({ positions }).unpricedHoldings, [second, first]);
  assert.deepEqual(read({ positions }).gate05, { reason: 'MARK_UNAVAILABLE', stock: other });
  assert.deepEqual(read({ positions, effectiveTotalLossUsdg: 10n }).gate05, { reason: 'LOSS_LIMIT' });
  assert.equal(read({ positions, halted: true }).gate05, null);
  for (const [width, floor] of [[0, null], [1, 9999], [200, 9800], [1000, 9000], [10_000, 0]]) {
    assert.equal(agentSellFloorBps({ ...ready, rules: { ...ready.rules, maxSlippageBps: width } }), floor);
  }
});

test('the v2 inner error must identify the first matching holding, even if the outer selector agrees', async () => {
  const { accountAbi, gates } = contractsFor('v2');
  const order = { stock, amount: 1n, minOut: 1n, poolRef: '0x' + '11'.repeat(32) };
  function simulate(errorName, token, state = ready) {
    const raw = encodeErrorResult({ abi: accountAbi, errorName, args: [token] });
    const data = encodeErrorResult({ abi: accountAbi, errorName: 'GateRevert', args: [5, raw] });
    const chain = { config: { version: 'v2', account, lens: other },
      call: async () => [1, 5, raw.slice(0, 10), 0, 0n], rpc: { request: async () => { throw new RpcError(3, data); } } };
    return evaluate(chain, 'buy', state, order, height);
  }
  const row = await simulate('UnpricedHolding', first);
  assert.deepEqual([row.errorArgs.stock, row.gateLine, row.gateName], [first, 366, gates.buy[4].cond]);
  assert.notEqual(gateName('buy', 5, 'v1'), row.gateName);
  assert.equal(errorInfo(row.errorSelector, undefined, 'v1').errorName, row.errorSelector);
  assert.equal(verdict('buy', 'REJECTED_HALT_LATCHED', true, 2, 5, undefined, 'v2').gateLine, 359);
  await assert.rejects(simulate('UnpricedHolding', second), /disagree/);
  await assert.rejects(simulate('UnpricedHolding', stock), /disagree/);
  await assert.rejects(simulate('MarkUnavailable', first), /disagree/);
  await assert.rejects(simulate('UnpricedHolding', first, { ...ready, effectiveTotalLossUsdg: 10n }), /disagree/);
  const unreadable = { ...ready, positions: [...ready.positions, held(stock, feed)] };
  await assert.rejects(simulate('UnpricedHolding', first, unreadable), /disagree/);
  assert.equal((await simulate('MarkUnavailable', stock, unreadable)).gateLine, 364);
});

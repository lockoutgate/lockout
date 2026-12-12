import assert from 'node:assert/strict';
import test from 'node:test';
import { getAddress, zeroAddress } from 'viem';
import { accountStatus, markets } from '../dist/tools/read.js';
import { readOrder } from '../dist/tools/preview.js';
import { parseStock, resolveStock } from '../dist/tools/stock.js';

const address = (pair) => getAddress('0x' + pair.repeat(20));
const account = address('11'), lens = address('22'), factory = address('33');
const stock = address('ab'), other = address('cd'), feed = address('ae'), agent = address('ef');
const head = { number: '0x42', timestamp: '0x1000' };
const ageUnknown = (1n << 256n) - 1n;
const rules = {
  maxDailyLossUsdg: 10_000_000n, maxPerTradeUsdg: 50_000_000n, maxOpenCostBasisUsdg: 135_000_000n,
  maxTradesPerSession: 8, maxFeedAgeSec: 90_000, maxSlippageBps: 200, requireLiveFeed: true,
};
const position = {
  stock, shares: 10n ** 18n, cost: 100_000_000n, markCost: 100_000_000n,
  feed, age: 100n, answer: 10_000_000_000n, pending: false, unreconciled: false,
};
const carried = {
  ...position, stock: other, feed: zeroAddress, answer: 0n, age: ageUnknown,
  cost: 26_925_059n, markCost: 26_925_059n, unreconciled: true,
};
const state = {
  sealed_: true, halted: false, sessionBroken: false, sessionId: 2n, unlockAt: 5000n,
  cooldownUntil: 0n, bondToken: zeroAddress, bondAmount: 0n, rules, trackedUsdg: 29_142_570n,
  realizedPnlUsdg: 0n, unrealizedLossUsdg: 0n, effectiveTotalLossUsdg: 0n,
  sessionTradeCount: 0, agent, positions: [position, carried], unavailable: [],
};

function fixture(changes = {}, overrides = {}) {
  const calls = [];
  const snapshot = { ...state, ...changes };
  const chain = {
    config: { account, lens, factory },
    async state(block) { calls.push(['accountState', block]); return snapshot; },
    async call(to, abi, method, args, block) {
      calls.push([method, block, to, args]);
      if (overrides[method]) return overrides[method](to, args);
      switch (method) {
        case 'chainGates': return { oraclePaused: false };
        case 'mintWindow': return [false, 0n];
        case 'listedAssets': return [stock, other];
        case 'symbol': return to === stock ? 'ACME' : 'CLASS.B';
        case 'markets': return [stock, other].map((token) => ({
          stock: token, feed, poolRefs: [], agentCanBuy: true, agentCanSell: true,
          gates: { answer: position.answer, age: 100n, outsideWindow: false, oraclePaused: false, paused: false },
        }));
        default: throw new Error('Unexpected call ' + method);
      }
    },
    calls: (requests) => Promise.all(requests.map((request) => chain.call(...request))),
  };
  return { chain, calls };
}

async function status(changes, overrides) {
  const { chain, calls } = fixture(changes, overrides);
  const result = await accountStatus(chain, head);
  assert.equal(result.blockNumber, Number(head.number));
  assert.equal(calls.filter(([method]) => method === 'accountState').length, 1);
  assert(calls.every(([, block]) => block === head.number));
  return result;
}

test('open cost includes unmarked positions and clamps after a rebase', async () => {
  const current = await status();
  assert.equal(current.openCostBasisUsdg.raw, '126925059');
  assert.deepEqual(current.openCostHeadroomUsdg, { raw: '8074941', formatted: '8.074941 USDG' });
  assert.deepEqual(current.buyAmountCeilingUsdg, current.openCostHeadroomUsdg);
  assert.equal(current.lossHeadroomUsdg.raw, '10000000');
  assert.deepEqual(current.buyRestrictions, []);
  assert.equal(current.positions[1].feedStatus, 'UNREGISTERED');
  assert.equal(current.positions[1].unrealizedLossIncluded, false);
  assert.equal(current.positions[1].agentFeedEligible, false);
  assert.equal(current.positions[1].unreconciled, true);
  assert.equal(current.positions[1].pending, false);
  assert.equal(current.positions[1].agentSellFloorBps, null);
  for (const [cost, expected] of [[134_999_999n, '1'], [135_000_000n, '0'], [135_000_001n, '0']]) {
    const row = await status({ positions: [{ ...position, cost, markCost: cost }] });
    assert.equal(row.openCostHeadroomUsdg.raw, expected);
    assert.equal(row.buyAmountCeilingUsdg.raw, expected);
  }
  const empty = await status({ positions: [] });
  assert.equal(empty.openCostBasisUsdg.raw, '0');
  assert.equal(empty.openCostHeadroomUsdg.raw, '135000000');
  assert.equal(empty.buyAmountCeilingUsdg.raw, '29142570');
  assert.equal((await status({ positions: [], trackedUsdg: 60_000_000n })).buyAmountCeilingUsdg.raw, '50000000');
});

test('account restrictions withhold an order ceiling while the sealed sell rules remain separate', async () => {
  for (const [changes, reason] of [
    [{ sealed_: false }, 'NOT_SEALED'], [{ unlockAt: BigInt(head.timestamp) }, 'SESSION_ENDED'],
    [{ halted: true }, 'HALTED'], [{ sessionBroken: true, halted: true }, 'SESSION_BROKEN'],
    [{ sessionTradeCount: 8 }, 'TRADE_LIMIT'], [{ cooldownUntil: 4097n }, 'COOLDOWN'],
    [{ effectiveTotalLossUsdg: rules.maxDailyLossUsdg }, 'LOSS_LIMIT'],
  ]) {
    const row = await status(changes);
    assert.equal(row.buyAmountCeilingUsdg, null);
    assert(row.buyRestrictions.includes(reason));
    assert.equal(row.openCostHeadroomUsdg === null, ['NOT_SEALED', 'SESSION_ENDED'].includes(reason));
    assert.equal(row.positions[0].agentSellFloorBps, row.sealed ? 9800 : null);
    assert.equal(row.feedScope, row.sealed ? 'SESSION' : 'FACTORY');
  }
  const unlimited = await status({ rules: { ...rules, maxTradesPerSession: 0 }, sessionTradeCount: 90 });
  assert.equal(unlimited.buyAmountCeilingUsdg.raw, '8074941');
});

test('Gate 05 distinguishes a missing mark, a pending rebase and the first readable observation', async () => {
  const missing = { ...position, answer: 0n, age: ageUnknown };
  const changes = { positions: [missing], unavailable: [stock] };
  const blocked = await status(changes);
  assert.deepEqual(blocked.buyRestrictions, ['MARK_UNAVAILABLE']);
  assert.equal(blocked.buyAmountCeilingUsdg, null);
  assert.equal(blocked.positions[0].feedStatus, 'UNAVAILABLE');
  assert.equal(blocked.positions[0].unrealizedLossIncluded, false);
  assert.equal(blocked.positions[0].feedAgeSeconds, null);
  const latch = await status({ ...changes, effectiveTotalLossUsdg: rules.maxDailyLossUsdg });
  assert.deepEqual(latch.buyRestrictions, ['LOSS_LIMIT']);
  assert.equal(latch.halted, false);
  const pending = await status({ positions: [position, { ...missing, stock: other, pending: true }], unavailable: [other] });
  assert.deepEqual(pending.buyRestrictions, ['MARK_UNAVAILABLE', 'REBASE_PENDING']);
  assert.equal(pending.positions[0].agentSellFloorBps, null);
  const readable = await status({ positions: [{ ...position, pending: true, markCost: 140_000_000n }] });
  assert.equal(readable.positions[0].markCostUsdg.raw, '140000000');
  assert.equal(readable.openCostBasisUsdg.raw, '100000000');
  assert.equal(readable.openCostHeadroomUsdg.raw, '35000000');
  assert.equal(readable.buyAmountCeilingUsdg, null);
  assert.deepEqual(readable.buyRestrictions, ['REBASE_PENDING']);
  assert.equal(readable.positions[0].unrealizedLossIncluded, true);
  assert.equal(readable.positions[0].agentSellFloorBps, 9800);
});

test('sell floor uses sealed bps, the age cap and oracle flags without dropping positive marks', async () => {
  for (const [maxSlippageBps, floor] of [[0, null], [200, 9800], [9999, 1], [10000, 0]]) {
    const row = await status({ rules: { ...rules, maxSlippageBps } });
    assert.equal(row.agentSellFloorBps, floor);
    assert.equal(row.positions[0].agentSellFloorBps, floor);
    assert.equal(row.positions[0].agentFeedEligible, floor !== null);
  }
  for (const [maxFeedAgeSec, age, fresh] of [[0, 90001n, false], [99999, 90000n, true], [60, 61n, false]]) {
    const row = await status({ rules: { ...rules, maxFeedAgeSec }, positions: [{ ...position, age }] });
    assert.equal(row.positions[0].feedStatus, fresh ? 'FRESH' : 'STALE');
    assert.equal(row.positions[0].unrealizedLossIncluded, true);
    assert.equal(row.positions[0].agentFeedEligible, fresh);
    assert.equal(row.positions[0].agentSellFloorBps, fresh ? 9800 : null);
  }
  const flagged = await status({}, { chainGates: () => ({ oraclePaused: true }) });
  assert.equal(flagged.positions[0].agentFeedEligible, false);
  const unknown = await status({}, { chainGates: () => { throw new Error(); } });
  assert.equal(unknown.positions[0].agentFeedEligible, null);
  assert.equal(unknown.positions[0].agentSellFloorBps, null);
  assert.equal(unknown.openCostHeadroomUsdg.raw, '8074941');
  assert.equal((await status({ agent: zeroAddress })).positions[0].agentFeedEligible, false);
});

test('markets separates factory registration from held and unheld session feeds at one block', async () => {
  const { chain, calls } = fixture({ positions: [carried] }, { sessionFeed: () => zeroAddress });
  const result = await markets(chain, head);
  assert.deepEqual(calls.filter(([method]) => method === 'sessionFeed'), [['sessionFeed', head.number, account, [stock]]]);
  assert(calls.every(([, block]) => block === head.number));
  assert.equal(result.feedScope, 'SESSION');
  for (const row of result.assets) {
    assert.equal(row.factoryFeed, feed);
    assert.equal(row.feed, null);
    assert.equal(row.feedStatus, 'UNREGISTERED');
    assert.equal(row.feedPrice, null);
    assert.equal(row.feedAgeSeconds, null);
    assert.equal(row.agentCanBuy, false);
    assert.equal(row.agentCanSell, false);
    assert.equal(row.agentSellFloorBps, null);
  }
  const next = await markets(fixture({ positions: [] }, { sessionFeed: () => feed }).chain, head);
  for (const row of next.assets) {
    assert.equal(row.feed, feed);
    assert.equal(row.agentCanBuy, true);
    assert.equal(row.agentCanSell, true);
  }
  const open = await markets(fixture({ sealed_: false, positions: [] }).chain, head);
  assert.equal(open.feedScope, 'FACTORY');
  assert.equal(open.assets[0].feed, feed);
  assert.equal(open.assets[0].agentCanBuy, false);
  const locked = await markets(fixture({ halted: true }).chain, head);
  assert.equal(locked.assets[0].agentCanBuy, false);
  assert.equal(locked.assets[0].agentCanSell, true);
  await assert.rejects(markets(fixture({ positions: [] }, {
    sessionFeed: () => { throw new Error('no observation'); },
  }).chain, head), /no observation/);
});

test('ticker resolution requires one ASCII match from the configured factory at the pinned block', async () => {
  const { chain, calls } = fixture();
  assert.equal(await resolveStock(chain, parseStock('class.b'), head.number), other);
  assert.deepEqual(calls.map(([method, block, to]) => [method, block, to]),
    [['listedAssets', head.number, factory], ['symbol', head.number, stock], ['symbol', head.number, other]]);
  for (const [symbol, ticker, expected] of [
    [() => 'AcMe', 'acme', /Ambiguous.*address/],
    [() => 'ß', 'ss', /Unknown.*address/],
    [(to) => { if (to === other) throw new Error(); return 'ACME'; }, 'ACME', /verify.*address/],
  ]) {
    await assert.rejects(resolveStock(fixture({}, { symbol }).chain, parseStock(ticker), head.number), expected);
  }
  for (const input of ['0x1234', '0Xabc', '0xQ', '0xaB' + 'ab'.repeat(19), 'ſ', 'ß', ' ACME', 'ACME ']) {
    await assert.rejects(readOrder(chain, 'buy', { stock: input, usdgIn: '25.0' }), /address/);
  }
  assert.equal(calls.length, 3);
  for (const valid of [stock, stock.toLowerCase(), '0x' + 'AB'.repeat(20)]) {
    assert.equal(await resolveStock(chain, parseStock(valid), head.number), stock);
  }
  assert.equal(calls.length, 3);
});

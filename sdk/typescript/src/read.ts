import { decodeErrorResult, encodeErrorResult, toFunctionSelector, zeroAddress, zeroHash,
  type Abi, type Address, type Hex } from 'viem';
import { abi, buyErrors } from './abi.js';
import { address, check, decimal, FACTORY, fields, identifier, LENS, messages, ticker, unique } from './checks.js';
import { pools, type Snapshot } from './chain.js';
import { encode, many, Revert, type Result } from './rpc.js';

type State = Result<'accountState'>;
const remaining = (x: bigint, y: bigint) => x > y ? x - y : 0n;
const absent = (a: Address) => a === zeroAddress ? null : a;

function feedData(feed: Address, answer: bigint, age: bigint, maxAge: number) {
  check(feed !== zeroAddress || answer === 0n);
  const feedStatus = feed === zeroAddress ? 'UNREGISTERED' : !answer ? 'UNAVAILABLE' :
    age > maxAge ? 'STALE' : 'FRESH';
  return { feed: absent(feed), feedStatus, price: answer ? String(answer) : null,
    feedAgeSeconds: age === (1n << 256n) - 1n ? null : String(age) };
}
function marks(state: State) {
  const unreadable = state.positions.filter(p => p.shares > 0n && p.feed !== zeroAddress && !p.answer);
  const missing = state.positions.filter(p => p.shares > 0n && p.feed === zeroAddress).map(p => p.stock);
  const unavailable = unreadable.find(p => p.pending)?.stock ?? unreadable[0]?.stock ?? state.unavailable[0];
  return { unavailable, missing, required: state.rules.requireLiveFeed ? missing[0] : undefined };
}

export async function account(s: Snapshot) {
  const [state] = await many(s.rpc, s.block, [[LENS, 'accountState', [s.account]]]);
  const { rules, positions, sessionTradeCount, cooldownUntil, trackedUsdg, effectiveTotalLossUsdg } = state;
  check(state.exists && s.agent === state.agent && s.sessionId === state.sessionId && s.sealed === state.sealed_ &&
    s.bell === state.unlockAt && s.halted === state.halted && s.broken === state.sessionBroken);
  unique(positions.map(p => address(p.stock)));
  const maxAge = s.sealed && rules.maxFeedAgeSec ? Math.min(90_000, rules.maxFeedAgeSec) : 90_000;
  const { unavailable, required, missing } = marks(state);
  const open = positions.reduce((v, p) => v + p.cost, 0n);
  const room = remaining(rules.maxOpenCostBasisUsdg, open);
  const loss = remaining(rules.maxDailyLossUsdg, effectiveTotalLossUsdg);
  const restrictions: string[] = [];
  if (s.agent === zeroAddress) restrictions.push('NO_AGENT');
  if (!s.sealed) restrictions.push('NOT_SEALED');
  else if (s.now >= s.bell) restrictions.push('BELL_REACHED');
  else {
    if (s.broken) restrictions.push('SESSION_BROKEN');
    if (s.halted) restrictions.push('HALTED');
    if (rules.maxTradesPerSession && sessionTradeCount >= rules.maxTradesPerSession) restrictions.push('TRADE_LIMIT');
    if (!restrictions.length) {
      if (!loss) restrictions.push('LOSS_LIMIT');
      else if (unavailable) restrictions.push('MARK_UNAVAILABLE');
      else if (required) restrictions.push('UNPRICED_HOLDING');
    }
    if (positions.some(p => p.pending)) restrictions.push('REBASE_PENDING');
    if (s.now < cooldownUntil) restrictions.push('COOLDOWN');
    if (!rules.maxSlippageBps) restrictions.push('AGENT_DISABLED');
  }
  const ceiling = restrictions.length ? null : [trackedUsdg, room, rules.maxPerTradeUsdg].reduce((a, b) => a < b ? a : b);
  const summary = {
    ...s.identity, ...s.current, cooldownUntil: String(cooldownUntil),
    secondsUntilBell: String(remaining(s.bell, s.now)), sessionTradeCount, consecutiveLosses: state.consecutiveLosses,
    trackedUsdg: String(trackedUsdg), realizedPnlUsdg: String(state.realizedPnlUsdg),
    unrealizedLossUsdg: String(state.unrealizedLossUsdg), effectiveTotalLossUsdg: String(effectiveTotalLossUsdg),
    lossHeadroomUsdg: String(loss), openCostBasisUsdg: String(open), openCostHeadroomUsdg: s.sealed ? String(room) : null,
    buyRestrictions: restrictions, buyAmountCeilingUsdg: ceiling === null ? null : String(ceiling),
    rules: { ...rules, maxDailyLossUsdg: String(rules.maxDailyLossUsdg), maxPerTradeUsdg: String(rules.maxPerTradeUsdg),
      maxOpenCostBasisUsdg: String(rules.maxOpenCostBasisUsdg) },
    bondToken: absent(state.bondToken), bondAmount: String(state.bondAmount), bondDecimals: 18,
    feedScope: s.sealed ? 'SESSION' : 'FACTORY', agentMaxFeedAgeSeconds: maxAge,
    unpricedHoldings: missing, unavailable: state.unavailable,
    positions: positions.map(p => ({ stock: p.stock, shares: String(p.shares), costUsdg: String(p.cost),
      markCostUsdg: String(p.markCost), pending: p.pending, unreconciled: p.unreconciled,
      ...feedData(p.feed, p.answer, p.age, maxAge) })),
  };
  return { state, summary, maxAge, ceiling };
}

type Info = Awaited<ReturnType<typeof account>>;
async function listings(s: Snapshot, info: Info) {
  const rules = info.state.rules;
  const [stocks, rows, mint] = await many(s.rpc, s.block, [
    [FACTORY, 'listedAssets'], [LENS, 'markets', s.sealed ? [rules] : []], [LENS, 'mintWindow', [s.now]],
  ]);
  check(rows.length === stocks.length && rows.every((r, i) => r.stock === address(stocks[i])));
  unique(stocks);
  const names = await many(s.rpc, s.block, stocks.map(a => [a, 'symbol'] as const));
  check(names.every(n => n.length > 0 && n.length <= 128));
  return { rows, names, mint };
}

type Market = Result<'markets'>[number];
async function describe(s: Snapshot, info: Info, rows: readonly Market[], names: string[]) {
  const { state, maxAge, ceiling } = info;
  const listed = await pools(s, rows);
  const feeds = await many(s.rpc, s.block, rows.map(r => [s.account, 'sessionFeed', [r.stock]] as const));
  const flags = await many(s.rpc, s.block, rows.map(r =>
    [LENS, 'chainGates', [r.stock, s.account, state.rules]] as const));
  const agent = s.sealed && s.agent !== zeroAddress && !!state.rules.maxSlippageBps &&
    !state.positions.some(p => p.pending && !p.answer);
  return rows.map(({ stock, feed: registered, poolRefs }, i) => {
    const feed = feeds[i]!;
    check(feed === registered || (s.sealed && feed === zeroAddress));
    const { answer, age, paused, oraclePaused, blocked, registrySkipped, outsideWindow,
      feedRequiredOrStale, agentNeedsLiveFeed } = flags[i]!;
    check(!registrySkipped);
    const data = feedData(feed, answer, age, maxAge);
    const eligible = agent && !agentNeedsLiveFeed && data.feedStatus === 'FRESH' && !oraclePaused && poolRefs.length > 0;
    const held = state.positions.some(p => p.stock === stock && p.shares > 0n);
    return { stock, symbol: ticker(names[i]) ? names[i]! : null, factoryFeed: absent(registered), ...data,
      paused, oraclePaused, blocked, outsideMintWindow: outsideWindow, ownerFeedRequiredOrStale: feedRequiredOrStale,
      agentNeedsLiveFeed, pools: poolRefs.map(ref => listed.get(ref)!),
      agentCanBuy: eligible && !paused && !blocked && !(state.rules.blockOutsideMintWindow && outsideWindow) &&
        ceiling !== null && ceiling > 0n,
      agentCanSell: eligible && !paused && held };
  });
}
export async function markets(s: Snapshot) {
  const info = await account(s);
  const { rows, names, mint: [outsideMintWindow, nextMintWindowAt] } = await listings(s, info);
  return { ...info.summary, outsideMintWindow, nextMintWindowAt: String(nextMintWindowAt),
    assets: await describe(s, info, rows, names) };
}

function detail(data: Hex) {
  const decoded = decodeErrorResult({ abi, data });
  check(encodeErrorResult({ abi: abi as Abi, ...decoded }) === data);
  return decoded;
}

const envelope = toFunctionSelector('GateRevert(uint8,bytes)');

async function simulate(s: Snapshot, state: State, stock: Address, amount: bigint, minimum: bigint, poolRef: Hex) {
  const args = [s.agent, stock, amount, minimum, poolRef];
  const [[kind, gate, selector, reason, output]] = await many(s.rpc, s.block,
    [[LENS, 'previewBuy', [s.account, ...args]]]);
  let data: Hex | undefined;
  try {
    await s.rpc.request('eth_call', [{ to: s.account, data: encode('simulateBuy', args) }, s.block], true);
  } catch (e) {
    if (!(e instanceof Revert)) throw e;
    data = e.data;
  }
  check(data);
  const base = { poolRef, expectedSharesOut: null, expectedUsdgPaid: null, reasonCode: null,
    gateIndex: null, errorName: null, errorSelector: null, holding: null };
  if (kind === 1) {
    check(!reason && !output);
    let raw = data;
    if (data.slice(0, 10) === envelope) {
      const outer = detail(data);
      check(outer.errorName === 'GateRevert' && outer.args[0] === gate);
      raw = outer.args[1];
    } else {
      check(gate === 255);
    }
    check(raw.slice(0, 10).padEnd(10, '0') === selector);
    const rejection = { ...base, outcome: 'REVERTED' as const, gateIndex: gate, errorSelector: selector };
    // Swaps and flag reads can carry empty or foreign revert bytes. Never forward their payload.
    if (gate === 255) return rejection;
    if (gate >= 13 && gate <= 16) {
      const expected = buyErrors[gate]![0]!;
      const item = abi.find(e => e.type === 'error' && e.name === expected);
      check(item?.type === 'error');
      if (selector !== toFunctionSelector(expected + '(' + item.inputs.map(p => p.type).join(',') + ')')) return rejection;
    }
    const error = detail(raw);
    check(buyErrors[gate]?.includes(error.errorName));
    let holding: Address | null = null;
    if (gate === 5) {
      const { unavailable, required } = marks(state);
      const target = unavailable ?? required;
      check(state.effectiveTotalLossUsdg < state.rules.maxDailyLossUsdg && target &&
        error.errorName === (unavailable ? 'MarkUnavailable' : 'UnpricedHolding') && error.args?.[0] === target);
      holding = target;
    }
    return { ...rejection, errorName: error.errorName, holding };
  }
  const decoded = detail(data);
  check(decoded.errorName === 'BuyPreview' && selector === '0x00000000');
  const [shares, paid, why] = decoded.args;
  check(output === shares && why === reason && paid <= amount);
  if (kind === 2) {
    check(gate === 5 && reason === 2 && !shares && !paid && state.effectiveTotalLossUsdg >= state.rules.maxDailyLossUsdg);
    return { ...base, outcome: 'HALT_LATCHED' as const, gateIndex: 5, reasonCode: 2,
      expectedSharesOut: '0', expectedUsdgPaid: '0' };
  }
  check(kind === 0 && !gate && shares > 0n && shares >= minimum && reason <= 4);
  return { ...base, outcome: 'BUY' as const, reasonCode: reason || null,
    expectedSharesOut: String(shares), expectedUsdgPaid: String(paid) };
}

export type BuyInput = { ticker: string; usdgIn: string; minSharesOut: string; poolRef?: string | null };
export function buyInput(input: BuyInput) {
  fields(input, ['ticker', 'usdgIn', 'minSharesOut'], ['poolRef']);
  check(ticker(input.ticker), 'TICKER');
  return { symbol: input.ticker.toUpperCase(), amount: decimal(input.usdgIn), minimum: decimal(input.minSharesOut),
    ref: input.poolRef == null ? null : identifier(input.poolRef) };
}
export async function preview(s: Snapshot, order: ReturnType<typeof buyInput>) {
  const { symbol, amount, minimum, ref } = order;
  const info = await account(s);
  const { rows, names } = await listings(s, info);
  const matches = rows.filter((_, i) => ticker(names[i]) && names[i]!.toUpperCase() === symbol);
  check(matches.length === 1, 'TICKER');
  const row = matches[0]!;
  const [market] = await describe(s, info, [row], [names[rows.indexOf(row)]!]);
  check(ref === null || row.poolRefs.includes(ref), 'POOL');
  const options = ref ? [ref] : row.poolRefs.length ? row.poolRefs : [zeroHash];
  const simulations = [];
  for (const pool of options) simulations.push(await simulate(s, info.state, row.stock, amount, minimum, pool));
  const best = simulations.reduce((a, b) =>
    BigInt(b.expectedSharesOut ?? '0') > BigInt(a.expectedSharesOut ?? '0') ? b : a);
  return { ...info.summary, ...best, market: market!, simulations, usdgIn: String(amount), minSharesOut: String(minimum),
    simulated: true, executed: false, canExecute: false, warning: best.outcome === 'HALT_LATCHED' ? messages.STOP : null };
}

import { formatUnits, zeroAddress, type Address, type Hex } from 'viem';
import {
  Chain, contractsFor, type ChainGates, type Head, type Market, type Pool, type State,
} from '../contracts.js';
import type { Version } from '../mainnet.js';
import { symbols } from './stock.js';
import { ToolError } from '../config.js';

export const usd = (value: bigint) => amount(value, 6, 'USDG');
export const shares = (value: bigint) => amount(value, 18, 'shares');
export const feedPrice = (value: bigint) => amount(value, 8, 'USD/share');

export function amount(value: bigint, decimals: number, unit: string) {
  return { raw: value.toString(), formatted: formatUnits(value, decimals) + ' ' + unit };
}

export function parseAmount(value: string, decimals: number): bigint {
  // Integer strings are raw units. A decimal point selects human-readable units.
  if (!/^\d{1,78}(?:\.\d+)?$/.test(value)) throw new ToolError('Enter an unsigned amount');
  const [whole, fraction] = value.split('.');
  if (fraction !== undefined && fraction.length > decimals) throw new ToolError('Too many decimal places');
  const result = fraction === undefined ? BigInt(whole!) : BigInt(whole! + fraction.padEnd(decimals, '0'));
  if (result >= 1n << 256n) throw new ToolError('Amount exceeds uint256');
  return result;
}

export const remaining = (limit: bigint, now: bigint) => limit > now ? limit - now : 0n;
export const feedAge = (value: bigint) => value === (1n << 256n) - 1n ? null : value.toString();
export const venueName = (value: number) => ['UNI_V3', 'METADEX_CL', 'UNI_V4'][value] ?? 'UNKNOWN';

export function identity(chain: Chain) {
  const { account, factory, version = 'v1' } = chain.config;
  return { chainId: 4663, version, factory, account };
}

export function holdingMarks(state: State) {
  const { rules, positions } = state;
  const unpricedHoldings = positions.filter(p => p.shares > 0n && p.feed === zeroAddress).map(p => p.stock);
  const unreadable = positions.filter(p => p.shares > 0n && p.feed !== zeroAddress && p.answer === 0n);
  const unavailable = unreadable.find(p => p.pending)?.stock ?? unreadable[0]?.stock ?? state.unavailable[0];
  return { unpricedHoldings, unavailable, required: rules.requireLiveFeed ? unpricedHoldings[0] : undefined };
}

export function accountHeadroom(state: State, now: bigint, version: Version = 'v1') {
  const { rules, positions } = state;
  const { unpricedHoldings, unavailable, required } = holdingMarks(state);
  let gate05: { reason: string; stock?: Address } | null = null;
  const openCost = positions.reduce((sum, p) => sum + p.cost, 0n);
  const loss = remaining(rules.maxDailyLossUsdg, state.effectiveTotalLossUsdg);
  const cost = state.sealed_ && now < state.unlockAt ? remaining(rules.maxOpenCostBasisUsdg, openCost) : null;
  const buyRestrictions: string[] = [];
  if (!state.sealed_) buyRestrictions.push('NOT_SEALED');
  else if (now >= state.unlockAt) buyRestrictions.push('SESSION_ENDED');
  else {
    if (state.sessionBroken) buyRestrictions.push('SESSION_BROKEN');
    if (state.halted) buyRestrictions.push('HALTED');
    if (rules.maxTradesPerSession !== 0 && state.sessionTradeCount >= rules.maxTradesPerSession) {
      buyRestrictions.push('TRADE_LIMIT');
    }
    // Gate 05 latches on observed loss before it can revert for a missing mark.
    if (!buyRestrictions.length || version === 'v1') {
      if (loss === 0n) gate05 = { reason: 'LOSS_LIMIT' };
      else if (unavailable) gate05 = { reason: 'MARK_UNAVAILABLE', stock: unavailable };
      else if (version === 'v2' && required) gate05 = { reason: 'UNPRICED_HOLDING', stock: required };
      if (gate05) buyRestrictions.push(gate05.reason);
    }
    if (positions.some((p) => p.pending)) buyRestrictions.push('REBASE_PENDING');
    if (now < state.cooldownUntil) buyRestrictions.push('COOLDOWN');
  }
  const ceiling = cost === null || buyRestrictions.length ? null
    : [state.trackedUsdg, rules.maxPerTradeUsdg, cost].reduce((a, b) => a < b ? a : b);
  return { openCost, cost, loss, ceiling, buyRestrictions, unpricedHoldings, gate05 };
}

// Sell rules still apply after the bell until release. Zero tolerance disables agent
// trading. A 10,000 bps tolerance retains live-feed and order minimum checks.
export function agentSellFloorBps(state: State) {
  return state.sealed_ && state.rules.maxSlippageBps !== 0 ? 10_000 - state.rules.maxSlippageBps : null;
}

export function agentMaxAge(state: State, cap = 90_000) {
  const maxAge = state.sealed_ ? state.rules.maxFeedAgeSec : 0;
  return maxAge > 0 && maxAge < cap ? maxAge : cap;
}

function statusOf(feed: Address, answer: bigint, age: bigint, maxAge: number) {
  // All positive marks enter the loss calculation, even when too old for an agent order.
  return feed === zeroAddress ? 'UNREGISTERED' : answer === 0n ? 'UNAVAILABLE'
    : age > maxAge ? 'STALE' : 'FRESH';
}

// Gate 05 names a holding. Gates 13 and 18 concern the order's own session feed.
export async function orderFeed(chain: Chain, state: State, stock: Address, block: Hex, mark?: ChainGates) {
  const { version, account, lens } = chain.config;
  if (version !== 'v2') return {};
  const { accountAbi, lensAbi } = contractsFor(version);
  const [feed, gates] = await Promise.all([
    chain.call<Address>(account, accountAbi, 'sessionFeed', [stock], block),
    mark ?? chain.call<ChainGates>(lens, lensAbi, 'chainGates', [stock, account, state.rules], block),
  ]);
  const { answer, age, feedRequiredOrStale, agentNeedsLiveFeed } = gates;
  return { targetFeed: {
    stock, feed: feed === zeroAddress ? null : feed, feedStatus: statusOf(feed, answer, age, agentMaxAge(state)),
    feedPrice: answer === 0n ? null : feedPrice(answer), feedAgeSeconds: feedAge(age),
    ownerFeedRequiredOrStale: feedRequiredOrStale, agentNeedsLiveFeed,
  } };
}

function feedCoverage(state: State) {
  const agentMaxFeedAgeSeconds = agentMaxAge(state);
  const floor = agentSellFloorBps(state);
  const agentReady = floor !== null && state.agent !== zeroAddress &&
    !state.positions.some((p) => p.pending && p.answer === 0n);
  const status = (feed: Address, answer: bigint, age: bigint) => statusOf(feed, answer, age, agentMaxFeedAgeSeconds);
  function describe(feed: Address, answer: bigint, age: bigint, oraclePaused: boolean | null) {
    const feedStatus = status(feed, answer, age);
    const agentFeedEligible = !agentReady || feedStatus !== 'FRESH' ? false
      : oraclePaused === null ? null : !oraclePaused;
    return {
      feed: feed === zeroAddress ? null : feed, feedStatus,
      feedPrice: answer === 0n ? null : feedPrice(answer), feedAgeSeconds: feedAge(age),
      unrealizedLossIncluded: feedStatus === 'FRESH' || feedStatus === 'STALE',
      agentFeedEligible, agentSellFloorBps: agentFeedEligible ? floor : null,
    };
  }
  const summary = {
    feedScope: state.sealed_ ? 'SESSION' : 'FACTORY', agentMaxFeedAgeSeconds, agentSellFloorBps: floor,
  };
  const needsOracleFlag = (p: State['positions'][number]) => agentReady && status(p.feed, p.answer, p.age) === 'FRESH';
  return { summary, describe, needsOracleFlag };
}

export async function accountStatus(chain: Chain, head: Head) {
  const state = await chain.state(head.number);
  const now = BigInt(head.timestamp);
  const { rules, positions, bondAmount, bondToken } = state;
  const { version } = chain.config;
  const { lensAbi } = contractsFor(version);
  const limits = accountHeadroom(state, now, version);
  const coverage = feedCoverage(state);
  // accountState supplies the session marks. Only the token's oracle flag is missing.
  const check = positions.filter(coverage.needsOracleFlag);
  const flags = new Map<Address, boolean>();
  if (check.length) {
    const gates = await chain.calls<ChainGates>(check.map((p) =>
      [chain.config.lens, lensAbi, 'chainGates', [p.stock, chain.config.account, rules], head.number])).catch(() => []);
    gates.forEach((g, i) => flags.set(check[i]!.stock, g.oraclePaused));
  }
  return {
    ...identity(chain),
    blockNumber: Number(head.number), timestamp: Number(head.timestamp),
    sealed: state.sealed_, halted: state.halted, sessionBroken: state.sessionBroken, sessionId: state.sessionId,
    unlockAt: state.unlockAt, cooldownUntil: state.cooldownUntil,
    secondsUntilBell: state.sealed_ ? remaining(state.unlockAt, now) : 0n,
    cooldownRemainingSeconds: state.sealed_ ? remaining(state.cooldownUntil, now) : 0n,
    rules: {
      ...rules, maxDailyLossUsdg: usd(rules.maxDailyLossUsdg), maxPerTradeUsdg: usd(rules.maxPerTradeUsdg),
      maxOpenCostBasisUsdg: usd(rules.maxOpenCostBasisUsdg),
    },
    bond: { token: bondToken, amount: amount(bondAmount, 18, 'bond tokens') },
    trackedUsdg: usd(state.trackedUsdg), realizedPnlUsdg: usd(state.realizedPnlUsdg),
    unrealizedLossUsdg: usd(state.unrealizedLossUsdg), effectiveTotalLossUsdg: usd(state.effectiveTotalLossUsdg),
    lossHeadroomUsdg: usd(limits.loss), openCostBasisUsdg: usd(limits.openCost),
    openCostHeadroomUsdg: limits.cost === null ? null : usd(limits.cost),
    buyAmountCeilingUsdg: limits.ceiling === null ? null : usd(limits.ceiling),
    buyRestrictions: limits.buyRestrictions, ...coverage.summary,
    unpricedHoldings: limits.unpricedHoldings, gate05: limits.gate05,
    sessionTradeCount: state.sessionTradeCount, consecutiveLosses: state.consecutiveLosses,
    agent: state.agent, unavailable: state.unavailable,
    positions: positions.map((position) => ({
      stock: position.stock, shares: shares(position.shares), costUsdg: usd(position.cost), markCostUsdg: usd(position.markCost),
      ...coverage.describe(position.feed, position.answer, position.age, flags.get(position.stock) ?? null),
      pending: position.pending, unreconciled: position.unreconciled,
    })),
  };
}

export async function marketRows(chain: Chain, state: State, block: Hex) {
  const { lensAbi } = contractsFor(chain.config.version);
  const rows = await chain.call<Market[]>(chain.config.lens, lensAbi, 'markets', state.sealed_ ? [state.rules] : [], block);
  return sessionRows(chain, state, block, rows);
}

async function sessionRows(chain: Chain, state: State, block: Hex, rows: Market[], feedSeq?: bigint) {
  const { account } = chain.config;
  const { accountAbi } = contractsFor(chain.config.version);
  const held = new Map(state.positions.map((p) => [p.stock, p]));
  // Registrations are append-only. Equal sequences at this block rule out later additions.
  const unchanged = typeof feedSeq === 'bigint' && feedSeq === state.sealedFeedSeq;
  const candidates = state.sealed_ && !unchanged ? rows.filter((row) => !held.has(row.stock)) : [];
  const feeds = await chain.calls<Address>(candidates.map((row) =>
    [account, accountAbi, 'sessionFeed', [row.stock], block]));
  const sessionFeeds = new Map(candidates.map((row, i) => [row.stock, feeds[i]!]));
  return rows.map((row) => {
    const position = held.get(row.stock);
    const feed = state.sealed_ ? position?.feed ?? (unchanged ? row.feed : sessionFeeds.get(row.stock)) : row.feed;
    // The factory can add a feed once. A later registration is invisible to the current seal.
    if (!feed || (feed !== zeroAddress && feed !== row.feed)) throw new ToolError('Could not verify the session feed.');
    const answer = feed === zeroAddress ? 0n : position?.answer ?? row.gates.answer;
    const age = feed === zeroAddress ? (1n << 256n) - 1n : position?.age ?? row.gates.age;
    return { ...row, factoryFeed: row.feed === zeroAddress ? null : row.feed, feed, answer, age };
  });
}

type MarketBatch = { rows: Market[]; mintWindow: [boolean, bigint]; feedSeq?: bigint };

export async function markets(chain: Chain, head: Head, readBatch?: (state: State, head: Head) => Promise<MarketBatch | undefined>) {
  const block = head.number;
  const state = await chain.state(block);
  const { lens, version } = chain.config;
  const { lensAbi } = contractsFor(version);
  const batch = readBatch ? await readBatch(state, head) : undefined;
  const [rows, [outsideMintWindow, nextMintWindowAt]] = await Promise.all([
    batch ? sessionRows(chain, state, block, batch.rows, batch.feedSeq) : marketRows(chain, state, block),
    batch ? batch.mintWindow : chain.call<[boolean, bigint]>(lens, lensAbi, 'mintWindow', [BigInt(head.timestamp)], block),
  ]);
  return marketResult(chain, head, state, rows, outsideMintWindow, nextMintWindowAt);
}

// Before account creation, only factory observations are available.
export async function creationMarkets(chain: Chain, head: Head) {
  const { lens, factory, version } = chain.config;
  const { lensAbi } = contractsFor(version);
  const [rows, [outsideMintWindow, nextMintWindowAt]] = await Promise.all([
    chain.call<Market[]>(lens, lensAbi, 'markets', [], head.number),
    chain.call<[boolean, bigint]>(lens, lensAbi, 'mintWindow', [BigInt(head.timestamp)], head.number),
  ]);
  const pools = await marketPools(chain, rows, head.number);
  return { chainId: 4663, version, factory, blockNumber: Number(head.number), feedScope: 'FACTORY', outsideMintWindow,
    nextMintWindowAt, assets: rows.map((row, i) => ({
      ...pools(row, i), feed: row.feed === zeroAddress ? null : row.feed,
      feedPrice: row.gates.answer === 0n ? null : feedPrice(row.gates.answer), feedAgeSeconds: feedAge(row.gates.age),
      feedStatus: statusOf(row.feed, row.gates.answer, row.gates.age, 90_000),
    })) };
}

async function marketPools(chain: Chain, rows: Market[], block: Hex) {
  const { factory, version } = chain.config;
  const { factoryAbi } = contractsFor(version);
  const refs = [...new Set(rows.flatMap((row) => row.poolRefs))];
  const [names, listedPools] = await Promise.all([
    symbols(chain, rows.map((row) => row.stock), block).catch(() => []),
    chain.calls<Pool>(refs.map((ref) => [factory, factoryAbi, 'pools', [ref], block])),
  ]);
  const pools = new Map(refs.map((ref, i) => [ref, listedPools[i]!]));
  return (row: Market, i: number) => ({
    stock: row.stock, symbol: names[i] || null, factoryFeed: row.feed === zeroAddress ? null : row.feed,
    pools: row.poolRefs.map((poolRef) => {
      const { venue, pool } = pools.get(poolRef)!;
      return { poolRef, venue: venueName(venue), pool };
    }),
    paused: row.gates.paused, oraclePaused: row.gates.oraclePaused, outsideMintWindow: row.gates.outsideWindow,
  });
}

async function marketResult(chain: Chain, head: Head, state: State, rows: Awaited<ReturnType<typeof sessionRows>>,
  outsideMintWindow: boolean, nextMintWindowAt: bigint) {
  const block = head.number;
  const pools = await marketPools(chain, rows, block);
  const coverage = feedCoverage(state);
  const { ceiling, buyRestrictions, unpricedHoldings, gate05 } = accountHeadroom(state, BigInt(head.timestamp), chain.config.version);
  const assets = rows.map((row, i) => {
    const details = coverage.describe(row.feed, row.answer, row.age, row.gates.oraclePaused);
    const { stock, symbol, pools: listed, paused, oraclePaused, outsideMintWindow } = pools(row, i);
    return {
      stock, symbol, factoryFeed: row.factoryFeed, ...details, pools: listed, paused, oraclePaused, outsideMintWindow,
      ...(chain.config.version === 'v2' ? { ownerFeedRequiredOrStale: state.sealed_ && state.rules.requireLiveFeed &&
        (row.answer === 0n || (state.rules.maxFeedAgeSec !== 0 && row.age > state.rules.maxFeedAgeSec)) } : {}),
      agentCanBuy: !!details.agentFeedEligible && row.agentCanBuy && ceiling !== null && ceiling > 0n,
      agentCanSell: !!details.agentFeedEligible && row.agentCanSell,
    };
  });
  return {
    sealed: state.sealed_, blockNumber: Number(block), outsideMintWindow, nextMintWindowAt,
    sessionRestriction: state.sealed_ ? null : { buyGateIndex: 1, sellGateIndex: 4, reason: 'NotSealed' },
    ...coverage.summary, buyRestrictions, assets, ...identity(chain), unpricedHoldings, gate05,
    ...(chain.config.version === 'v2' ? { buyAmountCeilingUsdg: ceiling === null ? null : usd(ceiling) } : {}),
  };
}

export function tradeAmounts(side: 'buy' | 'sell', result: { sharesOut?: string; usdgPaid?: string; sharesPaid?: string; usdgOut?: string; tradePnl?: string }) {
  if (side === 'buy') return { sharesOut: shares(BigInt(result.sharesOut!)), usdgPaid: usd(BigInt(result.usdgPaid!)) };
  return {
    sharesPaid: shares(BigInt(result.sharesPaid!)), usdgOut: usd(BigInt(result.usdgOut!)), tradePnl: usd(BigInt(result.tradePnl!)),
  };
}

export function deviation(usdg: bigint, quantity: bigint, answer: bigint): string | null {
  if (quantity === 0n || answer === 0n) return null;
  const expected = quantity * answer;
  // Display signed price deviation, truncated at two decimal places in basis points.
  return formatUnits((usdg * 10n ** 20n - expected) * 1_000_000n / expected, 2);
}

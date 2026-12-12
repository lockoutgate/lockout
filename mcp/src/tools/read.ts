import { formatUnits, zeroAddress, type Address, type Hex } from 'viem';
import {
  Chain, accountAbi, factoryAbi, lensAbi, type ChainGates, type Head, type Market, type Pool, type State,
} from '../contracts.js';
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

export function accountHeadroom(state: State, now: bigint) {
  const { rules, positions } = state;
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
    if (loss === 0n) buyRestrictions.push('LOSS_LIMIT');
    else if (state.unavailable.length || positions.some((p) => p.feed !== zeroAddress && p.answer === 0n)) {
      buyRestrictions.push('MARK_UNAVAILABLE');
    }
    if (positions.some((p) => p.pending)) buyRestrictions.push('REBASE_PENDING');
    if (now < state.cooldownUntil) buyRestrictions.push('COOLDOWN');
  }
  const ceiling = cost === null || buyRestrictions.length ? null
    : [state.trackedUsdg, rules.maxPerTradeUsdg, cost].reduce((a, b) => a < b ? a : b);
  return { openCost, cost, loss, ceiling, buyRestrictions };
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

function feedCoverage(state: State) {
  const agentMaxFeedAgeSeconds = agentMaxAge(state);
  const floor = agentSellFloorBps(state);
  const agentReady = floor !== null && state.agent !== zeroAddress &&
    !state.positions.some((p) => p.pending && p.answer === 0n);
  function status(feed: Address, answer: bigint, age: bigint) {
    // All positive marks enter the loss calculation, even when too old for an agent order.
    return feed === zeroAddress ? 'UNREGISTERED' : answer === 0n ? 'UNAVAILABLE'
      : age > agentMaxFeedAgeSeconds ? 'STALE' : 'FRESH';
  }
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
  const limits = accountHeadroom(state, now);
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
    account: chain.config.account,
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
  const { lens, account } = chain.config;
  const rows = await chain.call<Market[]>(lens, lensAbi, 'markets', state.sealed_ ? [state.rules] : [], block);
  const held = new Map(state.positions.map((p) => [p.stock, p]));
  const candidates = state.sealed_ ? rows.filter((row) => !held.has(row.stock)) : [];
  const feeds = await chain.calls<Address>(candidates.map((row) =>
    [account, accountAbi, 'sessionFeed', [row.stock], block]));
  const sessionFeeds = new Map(candidates.map((row, i) => [row.stock, feeds[i]!]));
  return rows.map((row) => {
    const position = held.get(row.stock);
    const feed = state.sealed_ ? position?.feed ?? sessionFeeds.get(row.stock) : row.feed;
    // The factory can add a feed once. A later registration is invisible to the current seal.
    if (!feed || (feed !== zeroAddress && feed !== row.feed)) throw new ToolError('Could not verify the session feed.');
    const answer = feed === zeroAddress ? 0n : position?.answer ?? row.gates.answer;
    const age = feed === zeroAddress ? (1n << 256n) - 1n : position?.age ?? row.gates.age;
    return { ...row, factoryFeed: row.feed === zeroAddress ? null : row.feed, feed, answer, age };
  });
}

export async function markets(chain: Chain, head: Head) {
  const block = head.number;
  const state = await chain.state(block);
  const { lens, factory } = chain.config;
  const [rows, [outsideMintWindow, nextMintWindowAt]] = await Promise.all([
    marketRows(chain, state, block),
    chain.call<[boolean, bigint]>(lens, lensAbi, 'mintWindow', [BigInt(head.timestamp)], block),
  ]);
  const refs = [...new Set(rows.flatMap((row) => row.poolRefs))];
  const [names, listedPools] = await Promise.all([
    symbols(chain, rows.map((row) => row.stock), block).catch(() => []),
    chain.calls<Pool>(refs.map((ref) => [factory, factoryAbi, 'pools', [ref], block])),
  ]);
  const pools = new Map(refs.map((ref, i) => [ref, listedPools[i]!]));
  const coverage = feedCoverage(state);
  const { ceiling, buyRestrictions } = accountHeadroom(state, BigInt(head.timestamp));
  const assets = rows.map((row, i) => {
    const details = coverage.describe(row.feed, row.answer, row.age, row.gates.oraclePaused);
    return {
      stock: row.stock, symbol: names[i] || null, factoryFeed: row.factoryFeed, ...details,
      pools: row.poolRefs.map((poolRef) => {
        const { venue, pool } = pools.get(poolRef)!;
        return { poolRef, venue: venueName(venue), pool };
      }),
      paused: row.gates.paused, oraclePaused: row.gates.oraclePaused, outsideMintWindow: row.gates.outsideWindow,
      agentCanBuy: !!details.agentFeedEligible && row.agentCanBuy && ceiling !== null && ceiling > 0n,
      agentCanSell: !!details.agentFeedEligible && row.agentCanSell,
    };
  });
  return {
    sealed: state.sealed_, blockNumber: Number(block), outsideMintWindow, nextMintWindowAt,
    sessionRestriction: state.sealed_ ? null : { buyGateIndex: 1, sellGateIndex: 4, reason: 'NotSealed' },
    ...coverage.summary, buyRestrictions, assets,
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

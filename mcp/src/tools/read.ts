import { formatUnits, zeroAddress, type Address, type Hex } from 'viem';
import { Chain, lensAbi, type Head, type Market } from '../contracts.js';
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

export async function accountStatus(chain: Chain, head: Head) {
  const state = await chain.state(head.number);
  const now = BigInt(head.timestamp);
  const { rules, positions, bondAmount, bondToken } = state;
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
    lossHeadroomUsdg: usd(remaining(rules.maxDailyLossUsdg, state.effectiveTotalLossUsdg)),
    sessionTradeCount: state.sessionTradeCount, consecutiveLosses: state.consecutiveLosses,
    agent: state.agent, unavailable: state.unavailable,
    positions: positions.map((position) => ({
      stock: position.stock, shares: shares(position.shares), costUsdg: usd(position.cost), markCostUsdg: usd(position.markCost),
      feed: position.feed === zeroAddress ? null : position.feed,
      feedPrice: position.answer === 0n ? null : feedPrice(position.answer),
      feedAgeSeconds: feedAge(position.age), pending: position.pending, unreconciled: position.unreconciled,
    })),
  };
}

export async function markets(chain: Chain, head: Head) {
  const state = await chain.state(head.number);
  const { lens } = chain.config;
  const rows = await chain.call<Market[]>(lens, lensAbi, 'markets', state.sealed_ ? [state.rules] : [], head.number);
  const [outsideMintWindow, nextMintWindowAt] = await chain.call<[boolean, bigint]>(
    lens, lensAbi, 'mintWindow', [BigInt(head.timestamp)], head.number);
  const assets = [];
  for (const row of rows) {
    const pools = [];
    for (const poolRef of row.poolRefs) {
      const pool = await chain.pool(poolRef, head.number);
      pools.push({ poolRef, venue: venueName(pool.venue), pool: pool.pool });
    }
    assets.push({
      stock: row.stock, feed: row.feed === zeroAddress ? null : row.feed, pools,
      feedPrice: row.gates.answer === 0n ? null : feedPrice(row.gates.answer),
      feedAgeSeconds: feedAge(row.gates.age), paused: row.gates.paused, oraclePaused: row.gates.oraclePaused,
      outsideMintWindow: row.gates.outsideWindow, agentCanBuy: row.agentCanBuy, agentCanSell: row.agentCanSell,
    });
  }
  return {
    sealed: state.sealed_, blockNumber: Number(head.number), outsideMintWindow, nextMintWindowAt,
    sessionRestriction: state.sealed_ ? null : { buyGateIndex: 1, sellGateIndex: 4, reason: 'NotSealed' },
    assets,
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

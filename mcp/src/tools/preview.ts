import { decodeErrorResult, zeroAddress, type Address, type Hex } from 'viem';
import { Chain, ZERO_REF, contractsFor, encode, type ChainGates, type Head, type State } from '../contracts.js';
import { ToolError } from '../config.js';
import { RpcError } from '../rpc.js';
import { EMPTY_SELECTOR, errorInfo, verdict, type Side, type Verdict } from '../verdict.js';
import { measureSale } from './sale-measurement.js';
import { agentSellFloorBps, deviation, holdingMarks, identity, orderFeed, parseAmount, shares, tradeAmounts, usd, venueName } from './read.js';
import { parseStock, resolveStock } from './stock.js';

export type Order = { stock: Address; amount: bigint; poolRef?: Hex; minOut?: bigint };
type FixedOrder = Required<Order>;
type BuyResult = [number, number, Hex, number, bigint];
type SellResult = [number, number, Hex, bigint, bigint];

type OrderInput = {
  stock: string; poolRef?: string; usdgIn?: string; sharesIn?: string; minSharesOut?: string; minUsdgOut?: string;
};

export function orderAmounts(side: Side, input: OrderInput) {
  const buy = side === 'buy';
  const min = buy ? input.minSharesOut : input.minUsdgOut;
  return {
    amount: parseAmount((buy ? input.usdgIn : input.sharesIn)!, buy ? 6 : 18),
    minOut: min === undefined ? undefined : parseAmount(min, buy ? 18 : 6),
    poolRef: input.poolRef?.toLowerCase() as Hex | undefined,
  };
}

export async function readOrder(chain: Chain, side: Side, input: OrderInput | { stock: string; amount: string }) {
  const asset = parseStock(input.stock);
  const amounts = 'amount' in input ? { amount: parseAmount(input.amount, side === 'buy' ? 6 : 18) }
    : orderAmounts(side, input);
  const head = await chain.check();
  const stock = await resolveStock(chain, asset, head.number);
  const order = { stock, ...amounts };
  if ('amount' in input) return quote(chain, head, side, order);
  return (await prepare(chain, head, side, order)).prediction;
}

export function defaultMinOut(output: bigint, bps: number) {
  const value = output * BigInt(10_000 - bps) / 10_000n;
  return value > 1n ? value : 1n;
}

async function simulationData(chain: Chain, side: Side, caller: Address, order: FixedOrder, block: Hex) {
  const method = side === 'buy' ? 'simulateBuy' : 'simulateSell';
  const { accountAbi } = contractsFor(chain.config.version);
  const data = encode(accountAbi, method, [caller, order.stock, order.amount, order.minOut, order.poolRef]);
  try {
    await chain.rpc.request('eth_call', [{ to: chain.config.account, data }, block]);
  } catch (error) {
    if (error instanceof RpcError && error.revertData) return error.revertData;
    throw error;
  }
  throw new ToolError('Unexpected account simulation response');
}

export async function evaluate(
  chain: Chain, side: Side, state: State | Pick<State, 'agent' | 'halted'>,
  order: FixedOrder, block: Hex, time?: Hex,
): Promise<Verdict> {
  const { account, lens, version } = chain.config;
  const { accountAbi, lensAbi } = contractsFor(version);
  const args = [account, state.agent, order.stock, order.amount, order.minOut, order.poolRef];
  const info = await chain.call<BuyResult | SellResult>(
    lens, lensAbi, side === 'buy' ? 'previewBuy' : 'previewSell', args, block);
  const [kind, index, selector] = info;
  const data = await simulationData(chain, side, state.agent, order, block);
  let detail: { errorName: string; args: readonly unknown[] | undefined } | undefined;
  try { detail = decodeErrorResult({ abi: accountAbi, data }); } catch { /* Unknown swap error. */ }
  const mismatch = () => new ToolError('Lens and account simulation disagree');
  // For a rejected predecessor replay, fetch the holdings at that predecessor.
  // A selector alone cannot establish which holding blocked this order.
  const before = side === 'buy' && version === 'v2' && index === 5 ?
    ('positions' in state ? state : await chain.state(block)) : undefined;

  if (kind === 1) {
    let raw = data;
    if (detail?.errorName === 'GateRevert') {
      const [gate, inner] = detail.args as [number, Hex];
      if (gate !== index) throw mismatch();
      raw = inner;
    } else if (index !== 255) throw mismatch();
    const actual = raw.length >= 10 ? raw.slice(0, 10) : EMPTY_SELECTOR;
    if (actual.toLowerCase() !== selector.toLowerCase()) throw mismatch();
    const error = errorInfo(selector, raw, version);
    if (before) {
      const { unavailable, required } = holdingMarks(before);
      if (before.effectiveTotalLossUsdg >= before.rules.maxDailyLossUsdg ||
          error.errorName !== (unavailable ? 'MarkUnavailable' : 'UnpricedHolding') ||
          !('stock' in error.errorArgs) || error.errorArgs.stock !== (unavailable ?? required)) throw mismatch();
    }
    return verdict(side, 'REJECTED_REVERT', state.halted, 0, index, error, version);
  }
  if (selector !== EMPTY_SELECTOR) throw mismatch();
  if (side === 'buy') {
    const [, , , reason, output] = info as BuyResult;
    if (detail?.errorName !== 'BuyPreview') throw mismatch();
    const [shares, paid, why] = detail.args as [bigint, bigint, number];
    if (shares !== output || why !== reason) throw mismatch();
    if (kind === 2 && index === 5 && reason === 2 && shares === 0n && paid === 0n) {
      if (before && before.effectiveTotalLossUsdg < before.rules.maxDailyLossUsdg) throw mismatch();
      return verdict(side, 'REJECTED_HALT_LATCHED', true, reason, index, undefined, version);
    }
    if (kind !== 0 || index !== 0 || shares === 0n) throw mismatch();
    return { ...verdict(side, 'EXECUTED', state.halted, reason, null, undefined, version), sharesOut: String(shares), usdgPaid: String(paid) };
  }
  const [, , , output, pnl] = info as SellResult;
  if (kind !== 0 || index !== 0 || detail?.errorName !== 'SellPreview') throw mismatch();
  const [measuredOutput, measuredPnl] = detail.args as [bigint, bigint];
  if (output !== measuredOutput || pnl !== measuredPnl) throw mismatch();
  // Replays only need the revert verdict. Passing sales in tools also carry the exact input.
  const [paid, checkOutput, checkPnl, reasonCode] = time
    ? await measureSale(chain, state.agent, order.stock, order.amount, order.minOut, order.poolRef, block, time)
    : [0n, output, pnl, 0];
  if (checkOutput !== output || checkPnl !== pnl || paid > order.amount) throw mismatch();
  return {
    ...verdict(side, 'EXECUTED', state.halted, reasonCode, null, undefined, version),
    executed: paid > 0n, sharesPaid: String(paid), usdgOut: String(output), tradePnl: String(pnl),
  };
}

function output(side: Side, result: Verdict) {
  return BigInt(side === 'buy' ? result.sharesOut! : result.usdgOut!);
}

type Candidate = { poolRef: Hex; result: Verdict };

async function candidates(chain: Chain, side: Side, state: State, order: Order, head: Head) {
  const refs = order.poolRef ? [order.poolRef] : await chain.poolRefs(order.stock, head.number);
  const entries: Candidate[] = [];
  for (const poolRef of refs) {
    const result = await evaluate(chain, side, state, { ...order, poolRef, minOut: side === 'buy' ? 1n : 0n }, head.number, head.timestamp);
    entries.push({ poolRef, result });
  }
  return entries;
}

export async function quote(chain: Chain, head: Head, side: Side, order: Order) {
  const { lensAbi } = contractsFor(chain.config.version);
  const state = await chain.state(head.number);
  const entries = await candidates(chain, side, state, order, head);
  const mark = await chain.call<ChainGates>(chain.config.lens, lensAbi, 'chainGates',
    [order.stock, chain.config.account, state.rules], head.number);
  entries.sort((a, b) => {
    const left = output(side, a.result), right = output(side, b.result);
    return left > right ? -1 : left < right ? 1 : 0;
  });
  const pools = [];
  for (const { poolRef, result } of entries) {
    const pool = await chain.pool(poolRef, head.number);
    const cash = BigInt(side === 'buy' ? result.usdgPaid! : result.usdgOut!);
    const stock = BigInt(side === 'buy' ? result.sharesOut! : result.sharesPaid!);
    pools.push({
      poolRef, venue: venueName(pool.venue), pool: pool.pool, ...result,
      amounts: tradeAmounts(side, result), deviationBps: deviation(cash, stock, mark.answer),
      inBand: result.executed ? true : result.errorName === 'SlippageVsFeedExceeded' ? false : null,
    });
  }
  return { ...identity(chain), stock: order.stock, side, blockNumber: Number(head.number), pools,
    ...await orderFeed(chain, state, order.stock, head.number, mark) };
}

export async function prepare(
  chain: Chain, head: Head, side: Side, input: Order, existingState?: State,
) {
  const state = existingState ?? await chain.state(head.number);
  let selected: Candidate | undefined;
  let selection: string;
  if (input.poolRef && input.minOut !== undefined) {
    selection = 'requested pool';
  } else {
    const entries = await candidates(chain, side, state, input, head);
    for (const entry of entries) {
      if (entry.result.outcome === 'EXECUTED'
        && (!selected || output(side, entry.result) > output(side, selected.result))) selected = entry;
    }
    selection = input.poolRef ? 'requested pool' : selected ? 'highest passing output'
      : entries.length ? 'first listed pool' : 'no listed pool';
    selected ??= entries[0];
  }
  const poolRef = input.poolRef ?? selected?.poolRef ?? ZERO_REF;
  const minOut = input.minOut ?? (selected?.result.outcome === 'EXECUTED'
    ? defaultMinOut(output(side, selected.result), state.rules.maxSlippageBps) : 1n);
  const order = { ...input, poolRef, minOut };
  const originalMin = side === 'buy' ? 1n : 0n;
  const result = selected && originalMin === minOut
    ? selected.result : await evaluate(chain, side, state, order, head.number, head.timestamp);
  const pool = poolRef === ZERO_REF ? null : await chain.pool(poolRef, head.number);
  const passedSellFeed = result.outcome === 'EXECUTED' || result.gateIndex === 6 || result.gateIndex === 7;
  return {
    order, state, prediction: {
      ...identity(chain), ...result, stock: order.stock, blockNumber: Number(head.number),
      ...await orderFeed(chain, state, order.stock, head.number),
      ...(side === 'sell' ? { agentSellFloorBps: passedSellFeed ? agentSellFloorBps(state) : null } : {}),
      requestedInput: side === 'buy' ? usd(input.amount) : shares(input.amount),
      amounts: tradeAmounts(side, result), poolRef, minOut: String(minOut),
      minOutAmount: side === 'buy' ? shares(minOut) : usd(minOut), selection,
      venue: pool && pool.stock !== zeroAddress ? venueName(pool.venue) : null,
    },
  };
}

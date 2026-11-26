import { decodeErrorResult, decodeEventLog, toFunctionSelector, type Address, type Hex } from 'viem';
import { accountAbi, lensAbi } from './contracts.js';
import { jsonValue, ToolError } from './config.js';
import { createRequire } from 'node:module';

export type Side = 'buy' | 'sell';
const table = createRequire(import.meta.url)('./contracts/gate-lines.json') as Record<Side, { n: number; cond: string }[]>;
export type Outcome = 'EXECUTED' | 'REJECTED_HALT_LATCHED' | 'REJECTED_REVERT';
export const EMPTY_SELECTOR = '0x00000000';
const reasons = [
  null, 'REASON_REALIZED_LOSS', 'REASON_MTM_LOSS', 'REASON_LOSS_STREAK', 'REASON_MAX_TRADES',
  'REASON_MANUAL_HALT', 'REASON_EMERGENCY_BROKEN',
];
export type ErrorInfo = { errorName: string | null; errorArgs: object; errorSelector: Hex | null };
export const noError: ErrorInfo = { errorName: null, errorArgs: {}, errorSelector: null };
export type Verdict = ErrorInfo & {
  outcome: Outcome; executed: boolean; halted: boolean; reason: string | null;
  gateIndex: number | null; gateName: string | null; txHash: Hex | null;
  txStatus: number | null; blockNumber: number | null; simulated: boolean;
  sharesOut?: string; usdgPaid?: string; sharesPaid?: string; usdgOut?: string; tradePnl?: string;
};

export function gateName(side: Side, index: number | null) {
  if (index === 0) return 'Caller or account authorization';
  if (index === 255) return 'Swap execution';
  return table[side].find((gate) => gate.n === index)?.cond ?? null;
}

export function errorInfo(selector: Hex, data?: Hex): ErrorInfo {
  if (selector === EMPTY_SELECTOR || selector.length !== 10) return noError;
  const item = [...accountAbi, ...lensAbi].find((entry) =>
    entry.type === 'error' && toFunctionSelector(entry.name + '(' + entry.inputs.map((field) => field.type).join(',') + ')').toLowerCase() === selector.toLowerCase());
  if (!item || item.type !== 'error') return { ...noError, errorName: selector, errorSelector: selector };
  let errorArgs = {};
  if (data) {
    try {
      const decoded = decodeErrorResult({ abi: [item], data });
      // Only structured on-chain fields are emitted, never arbitrary RPC error strings.
      errorArgs = Object.fromEntries(item.inputs.flatMap((field, index) =>
        ['address', 'bytes32'].includes(field.type) || /^(?:u?int)\d+$/.test(field.type)
          ? [[field.name ?? String(index), jsonValue(decoded.args?.[index])]] : []));
    } catch { /* A selector alone does not carry arguments. */ }
  }
  return { errorName: item.name, errorArgs, errorSelector: selector };
}

export function verdict(side: Side, outcome: Outcome, halted: boolean, reasonCode: number, index: number | null, error = noError): Verdict {
  if (reasonCode !== 0 && !reasons[reasonCode]) throw new ToolError('Unexpected lockout reason code');
  return {
    outcome, executed: outcome === 'EXECUTED', halted: halted || reasonCode !== 0,
    reason: reasons[reasonCode] ?? null, gateIndex: index, gateName: gateName(side, index), ...error,
    txHash: null, txStatus: null, blockNumber: null, simulated: true,
    ...(side === 'buy' ? { sharesOut: '0', usdgPaid: '0' } : { sharesPaid: '0', usdgOut: '0', tradePnl: '0' }),
  };
}

export type Receipt = {
  transactionHash: Hex; blockNumber: Hex; status: Hex;
  logs: { address: Address; topics: [Hex, ...Hex[]]; data: Hex; logIndex: Hex }[];
};
type TradeEvent = {
  sessionId: bigint; caller: Address; stock: Address; poolRef: Hex;
  sharesOut?: bigint; usdgPaid?: bigint; sharesPaid?: bigint; usdgOut?: bigint; tradePnl?: bigint;
};
type LockoutEvent = { sessionId: bigint; reasonCode: number };

export function classifyReceipt(side: Side, account: Address, receipt: Receipt, halted: boolean, replay?: Verdict) {
  const status = Number(receipt.status);
  let result: Verdict;
  let replayMatched: boolean | null = null;
  if (status === 0) {
    replayMatched = replay?.outcome === 'REJECTED_REVERT';
    const gate = replayMatched ? replay!.gateIndex : null;
    const error = replayMatched ? {
      errorName: replay!.errorName, errorArgs: replay!.errorArgs, errorSelector: replay!.errorSelector,
    } : noError;
    result = verdict(side, 'REJECTED_REVERT', halted, 0, gate, error);
  } else if (status === 1) {
    const events = receipt.logs.filter((log) => log.address.toLowerCase() === account.toLowerCase())
      .sort((a, b) => Number(BigInt(a.logIndex) - BigInt(b.logIndex))).flatMap((log) => {
        try { return [decodeEventLog({ abi: accountAbi, data: log.data, topics: log.topics })]; }
        catch { return []; }
      });
    const tradeIndex = events.findIndex((event) => event.eventName === (side === 'buy' ? 'BuyExecuted' : 'SellExecuted'));
    const locks = side === 'buy' && tradeIndex >= 0 ? events.slice(tradeIndex + 1) : events;
    const lock = locks.find((event) => event.eventName === 'LockoutTriggered')?.args as LockoutEvent | undefined;
    if (tradeIndex >= 0) {
      const trade = events[tradeIndex]!.args as unknown as TradeEvent;
      result = verdict(side, 'EXECUTED', halted, lock?.reasonCode ?? 0, null);
      if (side === 'buy') {
        result.sharesOut = trade.sharesOut!.toString();
        result.usdgPaid = trade.usdgPaid!.toString();
      } else {
        result.executed = trade.sharesPaid! > 0n;
        result.sharesPaid = trade.sharesPaid!.toString();
        result.usdgOut = trade.usdgOut!.toString();
        result.tradePnl = trade.tradePnl!.toString();
      }
    } else if (side === 'buy' && lock) {
      result = verdict(side, 'REJECTED_HALT_LATCHED', true, lock.reasonCode, 5);
    } else throw new ToolError('Unexpected transaction receipt', receipt.transactionHash);
  } else throw new ToolError('Unexpected transaction receipt', receipt.transactionHash);

  return {
    ...result, simulated: false, txHash: receipt.transactionHash, txStatus: status,
    blockNumber: Number(receipt.blockNumber), replayMatched,
  };
}

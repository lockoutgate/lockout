import { appendFile } from 'node:fs/promises';
import { CHAIN_ID, jsonValue, ToolError, type Config } from './config.js';
import type { Hex } from 'viem';
import type { Order } from './tools/preview.js';
import type { Side, Verdict } from './verdict.js';

export async function journal(config: Config, side: Side, order: Order, hash: Hex, status: string, result?: Verdict, rpcCode?: number) {
  if (!config.journal) return;
  const row = {
    timestamp: new Date().toISOString(), chainId: CHAIN_ID, factory: config.factory, version: config.version, account: config.account,
    tool: side, args: order, txHash: hash, status, txStatus: result?.txStatus ?? null,
    outcome: result?.outcome ?? null, gateIndex: result?.gateIndex ?? null, rpcCode,
  };
  try {
    await appendFile(config.journal, JSON.stringify(jsonValue(row)) + '\n', { mode: 0o600 });
  } catch { throw new ToolError('Transaction journal write failed', hash); }
}

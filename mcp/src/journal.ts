import { constants } from 'node:fs';
import { appendFile, open } from 'node:fs/promises';
import { CHAIN_ID, jsonValue, ToolError, type Config } from './config.js';
import type { Hex } from 'viem';
import type { Order } from './tools/preview.js';
import type { Side, Verdict } from './verdict.js';
import type { Selection } from './tools/scoped.js';

type Result = Pick<Verdict, 'txStatus' | 'gateIndex'> & { outcome: string };
export async function journal(config: Config, side: Side | 'scoped_buy_execute', order: Order | Selection, hash: Hex,
  status: string, result?: Result, rpcCode?: number) {
  if (!config.journal) return;
  const row = {
    timestamp: new Date().toISOString(), chainId: CHAIN_ID, factory: config.factory, version: config.version, account: config.account,
    tool: side, args: order, txHash: hash, status, txStatus: result?.txStatus ?? null,
    outcome: result?.outcome ?? null, gateIndex: result?.gateIndex ?? null, rpcCode,
  };
  try {
    const line = JSON.stringify(jsonValue(row)) + '\n';
    if (side !== 'scoped_buy_execute') return await appendFile(config.journal, line, { mode: 0o600 });
    const file = await open(config.journal, constants.O_WRONLY | constants.O_CREAT | constants.O_APPEND |
      constants.O_NOFOLLOW | constants.O_NONBLOCK, 0o600);
    try {
      const info = await file.stat();
      if (!info.isFile() || (info.mode & 0o077) !== 0) throw new Error();
      await file.appendFile(line);
    } finally { await file.close(); }
  } catch { throw new ToolError('Transaction journal write failed', hash); }
}

import { decodeEventLog, type Address, type Hex } from 'viem';
import { contractsFor, Chain, encode } from '../contracts.js';
import { ToolError } from '../config.js';
import type { Receipt } from '../verdict.js';

type SimulationBlock = { calls: Pick<Receipt, 'status' | 'logs'>[] };

export async function measureSale(
  chain: Chain, caller: Address, stock: Address, amount: bigint, minOut: bigint, ref: Hex, block: Hex, time: Hex,
): Promise<[bigint, bigint, bigint, number]> {
  const to = chain.config.account;
  const { accountAbi } = contractsFor(chain.config.version);
  const data = encode(accountAbi, 'sell', [stock, amount, minOut, ref]);
  const result = await chain.rpc.request<SimulationBlock[]>('eth_simulateV1', [{
    blockStateCalls: [{ blockOverrides: { time }, calls: [{ to, from: caller, data }] }],
    validation: false,
  }, block]);
  const simulated = result[0]?.calls[0];
  if (!simulated || Number(simulated.status) !== 1) throw new ToolError('Sale simulation disagrees with Lens');
  let amountEvent: [bigint, bigint, bigint] | undefined;
  let reasonCode = 0;
  for (const log of simulated.logs) {
    if (log.address.toLowerCase() !== to.toLowerCase()) continue;
    let event;
    try { event = decodeEventLog({ abi: accountAbi, data: log.data, topics: log.topics }); }
    catch { continue; }
    if (event.eventName === 'LockoutTriggered') {
      reasonCode = (event.args as unknown as { reasonCode: number }).reasonCode;
    }
    if (event.eventName === 'SellExecuted') {
      const args = event.args as unknown as {
        caller: Address; stock: Address; poolRef: Hex; sharesPaid: bigint; usdgOut: bigint; tradePnl: bigint;
      };
      if (args.caller.toLowerCase() === caller.toLowerCase() && args.stock.toLowerCase() === stock.toLowerCase()
        && args.poolRef.toLowerCase() === ref.toLowerCase()) amountEvent = [args.sharesPaid, args.usdgOut, args.tradePnl];
    }
  }
  if (!amountEvent) throw new ToolError('Sale simulation did not return an execution event');
  return [...amountEvent, reasonCode];
}

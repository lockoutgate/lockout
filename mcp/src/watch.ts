import { setTimeout as delay } from 'node:timers/promises';
import { decodeEventLog, encodeEventTopics, formatUnits, type Address, type Hex } from 'viem';
import { jsonValue, ToolError } from './config.js';
import { blockTag, contractsFor, type Chain, type Head } from './contracts.js';
import { chainId, cliAddress, readChain, registeredHead, safeError } from './read-cli.js';
import { RpcError } from './rpc.js';

const eventNames = ['SessionSealed', 'BuyExecuted', 'SellExecuted', 'LockoutTriggered', 'SessionReleased',
  'SessionBrokenAndBurned'];
const reasons = ['', 'REALIZED LOSS', 'MTM LOSS', 'LOSS STREAK', 'MAX TRADES', 'MANUAL HALT', 'EMERGENCY BROKEN'];
const windowSize = 10_000_000n;
const maxLogs = 10_000;

type Log = { address: Address; topics: [Hex, ...Hex[]]; data: Hex; blockNumber: Hex; logIndex: Hex;
  transactionHash: Hex; removed?: boolean };
type Filter = { address: Address; topics: readonly unknown[] };
type Options = { account: Address; json: boolean; once: boolean; interval: number; from?: bigint };
type Event = { version?: string; chainId: number; factory: Address; account: Address;
  event: string; sessionId: string; block: number; time: string; txHash: Hex; logIndex: number;
  args: Record<string, unknown>; url: string };

async function* readLogs(chain: Chain, filter: Filter, from: bigint, to: bigint): AsyncGenerator<Log[]> {
  for (let start = from; start <= to; start += windowSize) {
    const last = start + windowSize - 1n;
    yield* readRange(chain, filter, start, last < to ? last : to);
  }
}

async function* readRange(chain: Chain, filter: Filter, from: bigint, to: bigint): AsyncGenerator<Log[]> {
  let logs;
  try {
    logs = await chain.rpc.request<Log[]>('eth_getLogs', [{ ...filter, fromBlock: blockTag(from), toBlock: blockTag(to) }]);
  } catch (error) {
    if (from === to || !(error instanceof RpcError) || ![-32000, -32005, -32602].includes(error.code)) throw error;
  }
  if (logs && logs.length < maxLogs) {
    yield logs.filter((log) => !log.removed).sort((a, b) =>
      Number(a.blockNumber) - Number(b.blockNumber) || Number(a.logIndex) - Number(b.logIndex));
    return;
  }
  if (from === to) throw new ToolError('Block contains too many matching events');
  const split = (from + to) / 2n;
  yield* readRange(chain, filter, from, split);
  yield* readRange(chain, filter, split + 1n, to);
}

const usd = new Set(['usdgPaid', 'usdgOut', 'tradePnl', 'realizedPnlUsdg', 'unrealizedLossUsdg', 'finalRealizedPnl',
  'maxDailyLossUsdg', 'maxPerTradeUsdg', 'maxOpenCostBasisUsdg']);
const stocks = new Set(['sharesPaid', 'sharesOut']);
const bonds = new Set(['bondAmount', 'refundedBond', 'burnedBond']);
const timestamp = (value: Hex | bigint) => new Date(Number(value) * 1000).toISOString();

function shown(key: string, value: unknown): unknown {
  if (typeof value === 'bigint' && usd.has(key)) return formatUnits(value, 6) + ' USDG';
  if (typeof value === 'bigint' && stocks.has(key)) return formatUnits(value, 18) + ' shares';
  if (typeof value === 'bigint' && bonds.has(key)) return formatUnits(value, 18) + ' $LOCKOUT';
  if (typeof value === 'bigint' && key === 'unlockAt') return timestamp(value);
  if (key === 'reasonCode') return reasons[Number(value)] || String(value);
  if (key === 'rules' && typeof value === 'object' && value !== null) {
    return Object.fromEntries(Object.entries(value).map(([field, item]) => [field, shown(field, item)]));
  }
  return jsonValue(value);
}

type Hooks = { emit: (text: string) => void; warn: (text: string) => void; wait: (ms: number) => Promise<void> };
export async function runWatch(chain: Chain, options: Options, hooks: Hooks = {
  emit: console.log, warn: console.error, wait: delay,
}) {
  let from = options.from;
  let registered = false;
  const seen = new Set<string>();
  const timestamps = new Map<Hex, string>();
  while (true) {
    try {
      let head;
      if (registered) head = await chain.rpc.request<Head>('eth_getBlockByNumber', ['latest', false]);
      else {
        await chainId(chain);
        head = await registeredHead(chain);
        registered = true;
      }
      const to = BigInt(head.number);
      const { factory, version, account } = chain.config;
      if (account.toLowerCase() !== options.account.toLowerCase() || chain.creationBlock === undefined) {
        throw new ToolError('Account creation event was not found');
      }
      if (from === undefined || from < chain.creationBlock) from = chain.creationBlock;
      const { accountAbi } = contractsFor(version);
      const eventTopics = eventNames.map((eventName) => encodeEventTopics({ abi: accountAbi, eventName })[0]);
      for await (const logs of readLogs(chain, { address: options.account, topics: [eventTopics] }, from, to)) {
        for (const log of logs) {
          if (log.address.toLowerCase() !== account.toLowerCase() || BigInt(log.blockNumber) < from || BigInt(log.blockNumber) > to) {
            throw new ToolError('Unexpected account log');
          }
          const key = factory + ':' + account + ':' + log.transactionHash.toLowerCase() + ':' + BigInt(log.logIndex);
          if (seen.has(key)) continue;
          const decoded = decodeEventLog({ abi: accountAbi, data: log.data, topics: log.topics });
          const { sessionId: id, ...args } = decoded.args as unknown as { sessionId: bigint } & Record<string, unknown>;
          const sessionId = String(id);
          const url = 'https://lockout.exchange/#session/' + options.account + '/' + sessionId;
          let time = timestamps.get(log.blockNumber);
          if (time === undefined) {
            const item = head.number === log.blockNumber ? head :
              await chain.rpc.request<Head>('eth_getBlockByNumber', [log.blockNumber, false]);
            time = timestamp(item.timestamp);
            timestamps.set(log.blockNumber, time);
          }
          const row: Event = { version, chainId: 4663, factory, account, event: decoded.eventName!, sessionId, block: Number(log.blockNumber), time,
            txHash: log.transactionHash, logIndex: Number(log.logIndex), args: jsonValue(args) as Record<string, unknown>, url };
          hooks.emit(options.json ? JSON.stringify(row) :
            [time, version, row.event, 'session ' + sessionId, ...Object.entries(args).map(([name, value]) => {
              const rendered = shown(name, value);
              return name + '=' + (typeof rendered === 'object' ? JSON.stringify(rendered) : rendered);
            }), log.transactionHash, url].join(' · '));
          seen.add(key);
        }
      }
      if (from <= to) from = to + 1n;
      if (options.once) return 0;
    } catch (error) {
      hooks.warn('watch · ' + safeError(error));
      if (options.once || (!registered && !(error instanceof RpcError))) return 1;
    }
    await hooks.wait(options.interval * 1000);
  }
}

function options(args: string[]): Options {
  const account = cliAddress(args[0], 'Account');
  const result: Options = { account, json: false, once: false, interval: 15 };
  const flags = new Set();
  for (let i = 1; i < args.length; i++) {
    const flag = args[i];
    if (flags.has(flag)) throw new ToolError('Repeated option');
    flags.add(flag);
    if (flag === '--json') result.json = true;
    else if (flag === '--once') result.once = true;
    else if (flag === '--interval') {
      const value = args[++i] ?? '';
      if (!/^\d+$/.test(value) || Number(value) < 5 || Number(value) > 2_147_483) {
        throw new ToolError('Interval must be at least 5 seconds and fit the timer range');
      }
      result.interval = Number(value);
    } else if (flag === '--from') {
      const value = args[++i] ?? '';
      if (!/^(?:\d+|0x[\da-fA-F]+)$/.test(value)) throw new ToolError('From must be a block number');
      result.from = BigInt(value);
    } else throw new ToolError('Usage: lockout-mcp watch <account> [--interval 15] [--json] [--once] [--from <block>]');
  }
  return result;
}

export async function watch(args: string[]) {
  let input;
  try { input = options(args); }
  catch (error) { console.error(safeError(error)); return 2; }
  const interrupt = () => process.exit(0);
  process.once('SIGINT', interrupt);
  try { return await runWatch(readChain(input.account), input); }
  catch (error) { console.error('watch · ' + safeError(error)); return 1; }
  finally { process.removeListener('SIGINT', interrupt); }
}

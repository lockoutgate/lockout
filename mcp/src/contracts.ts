import { decodeFunctionResult, encodeFunctionData, numberToHex, type Abi, type Address, type Hex } from 'viem';
import { createRequire } from 'node:module';
import { CHAIN_ID, ToolError, type Config } from './config.js';
import { Rpc } from './rpc.js';

const load = createRequire(import.meta.url);
export const accountAbi = load('./contracts/LockoutAccount.json') as Abi;
export const factoryAbi = load('./contracts/LockoutFactory.json') as Abi;
export const lensAbi = load('./contracts/LockoutLens.json') as Abi;
export const ZERO_REF = ('0x' + '00'.repeat(32)) as Hex;

export type Rules = {
  maxDailyLossUsdg: bigint; maxPerTradeUsdg: bigint; maxOpenCostBasisUsdg: bigint;
  maxConsecutiveLosses: number; maxTradesPerSession: number; cooldownSec: number;
  maxFeedAgeSec: number; maxSlippageBps: number; requireLiveFeed: boolean; blockOutsideMintWindow: boolean;
};
export type Position = {
  stock: Address; shares: bigint; cost: bigint; markCost: bigint; feed: Address;
  answer: bigint; age: bigint; pending: boolean; unreconciled: boolean;
};
export type State = {
  exists: boolean; sealed_: boolean; halted: boolean; sessionBroken: boolean; sessionId: bigint;
  unlockAt: bigint; cooldownUntil: bigint; bondToken: Address; bondAmount: bigint; rules: Rules;
  trackedUsdg: bigint; realizedPnlUsdg: bigint; unrealizedLossUsdg: bigint; effectiveTotalLossUsdg: bigint;
  sessionTradeCount: number; consecutiveLosses: number; agent: Address; positions: Position[]; unavailable: Address[];
};
export type Pool = { stock: Address; venue: number; pool: Address };
export type ChainGates = {
  paused: boolean; oraclePaused: boolean; outsideWindow: boolean; blocked: boolean;
  answer: bigint; age: bigint;
};
export type Market = {
  stock: Address; feed: Address; poolRefs: Hex[]; gates: ChainGates; agentCanBuy: boolean; agentCanSell: boolean;
};
export type Head = { number: Hex; timestamp: Hex; hash: Hex };

export function encode(abi: Abi, functionName: string, args: readonly unknown[] = []) {
  return encodeFunctionData({ abi, functionName, args });
}

export class Chain {
  readonly rpc: Rpc;
  constructor(readonly config: Config) { this.rpc = new Rpc(config.urls); }

  async call<T>(to: Address, abi: Abi, functionName: string, args: readonly unknown[] = [], block: Hex | 'latest' = 'latest'): Promise<T> {
    const data = encode(abi, functionName, args);
    const result = await this.rpc.request<Hex>('eth_call', [{ to, data }, block]);
    return decodeFunctionResult({ abi, functionName, args, data: result }) as T;
  }

  // The HTTP worker batches the same pinned calls over its RPC transport.
  calls<T>(requests: [Address, Abi, string, readonly unknown[], Hex][]) {
    return Promise.all(requests.map((request) => this.call<T>(...request)));
  }

  async check(): Promise<Head> {
    if (BigInt(await this.rpc.request<Hex>('eth_chainId')) !== BigInt(CHAIN_ID)) {
      throw new ToolError('RPC chain ID must be 4663');
    }
    const head = await this.rpc.request<Head>('eth_getBlockByNumber', ['latest', false]);
    const { factory, lens, account } = this.config;
    const registered = await this.call<boolean>(factory, factoryAbi, 'isAccount', [account], head.number);
    if (!registered) throw new ToolError('Account is outside the configured factory');
    const lensFactory = await this.call<Address>(lens, lensAbi, 'factory', [], head.number);
    if (lensFactory.toLowerCase() !== factory.toLowerCase()) throw new ToolError('Lens factory does not match');
    return head;
  }

  state(block: Hex) {
    return this.call<State>(this.config.lens, lensAbi, 'accountState', [this.config.account], block);
  }

  poolRefs(stock: Address, block: Hex) {
    return this.call<Hex[]>(this.config.factory, factoryAbi, 'poolRefsOf', [stock], block);
  }

  pool(ref: Hex, block: Hex) {
    return this.call<Pool>(this.config.factory, factoryAbi, 'pools', [ref], block);
  }
}

export const blockTag = (value: bigint) => numberToHex(value);

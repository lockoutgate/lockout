import { decodeFunctionResult, encodeFunctionData, numberToHex, type Abi, type Address, type Hex } from 'viem';
import { createRequire } from 'node:module';
import { CHAIN_ID, ToolError, type Config } from './config.js';
import { Rpc } from './rpc.js';
import { creations, registry, type Version } from './mainnet.js';
import { identifyAccount, MembershipError } from './identity.mjs';

const load = createRequire(import.meta.url);
export const accountAbi = load('./contracts/LockoutAccount.json') as Abi;
export const factoryAbi = load('./contracts/LockoutFactory.json') as Abi;
export const lensAbi = load('./contracts/LockoutLens.json') as Abi;
type Gates = Record<'buy' | 'sell', { n: number; cond: string; line: number;
  rejections?: { selector: Hex; line: number }[] }[]>;
const versions = {
  v1: { accountAbi, factoryAbi, lensAbi, gates: load('./contracts/gate-lines.json') as Gates },
  v2: {
    accountAbi: load('./contracts/LockoutAccountV2.json') as Abi,
    factoryAbi: load('./contracts/LockoutFactoryV2.json') as Abi,
    lensAbi: load('./contracts/LockoutLensV2.json') as Abi,
    gates: load('./contracts/gate-lines.v2.json') as Gates,
  },
};
export const contractsFor = (version: Version = 'v1') => versions[version];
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
  unlockAt: bigint; sealedFeedSeq: bigint; cooldownUntil: bigint; bondToken: Address; bondAmount: bigint; rules: Rules;
  trackedUsdg: bigint; realizedPnlUsdg: bigint; unrealizedLossUsdg: bigint; effectiveTotalLossUsdg: bigint;
  sessionTradeCount: number; consecutiveLosses: number; agent: Address; positions: Position[]; unavailable: Address[];
};
export type Pool = { stock: Address; venue: number; pool: Address };
export type ChainGates = {
  paused: boolean; oraclePaused: boolean; outsideWindow: boolean; blocked: boolean;
  feedRequiredOrStale: boolean; agentNeedsLiveFeed: boolean; answer: bigint; age: bigint;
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
  readonly registry = registry;
  readonly creations = creations;
  readonly contractsFor = contractsFor;
  private readonly expected?: Version;
  creationBlock?: bigint;
  constructor(readonly config: Config) {
    this.rpc = new Rpc(config.urls);
    const deployment = registry.deployments.find(d => d.factory.toLowerCase() === config.factory.toLowerCase() &&
      d.lens.toLowerCase() === config.lens.toLowerCase());
    if (!deployment || (config.version && deployment.version !== config.version)) {
      throw new ToolError('Factory and Lens do not match a known deployment');
    }
    if (!config.discover) this.expected = deployment.version;
    this.config = { ...config, version: deployment.version };
  }

  async call<T>(to: Address, abi: Abi, functionName: string, args: readonly unknown[] = [], block: Hex | 'latest' = 'latest'): Promise<T> {
    const data = encode(abi, functionName, args);
    const result = await this.rpc.request<Hex>('eth_call', [{ to, data }, block]);
    return decodeFunctionResult({ abi, functionName, args, data: result }) as T;
  }

  // The HTTP worker batches the same pinned calls over its RPC transport.
  calls<T>(requests: [Address, Abi, string, readonly unknown[], Hex][]) {
    return Promise.all(requests.map((request) => this.call<T>(...request)));
  }

  verifyCalls = this.calls;
  logs(filters: object[]) {
    return Promise.all(filters.map(filter => this.rpc.request<unknown[]>('eth_getLogs', [filter])));
  }

  async check(): Promise<Head> {
    if (BigInt(await this.rpc.request<Hex>('eth_chainId')) !== BigInt(CHAIN_ID)) {
      throw new ToolError('RPC chain ID must be 4663');
    }
    return this.registeredHead();
  }

  async registeredHead(): Promise<Head> {
    const head = await this.rpc.request<Head>('eth_getBlockByNumber', ['latest', false]);
    try {
      const { deployment, creation } = await identifyAccount(this, head.number, this.config.account, this.expected);
      const { version, factory, lens } = deployment;
      Object.assign(this.config, { version, factory, lens });
      this.creationBlock = BigInt(creation.blockNumber);
    } catch (error) {
      if (error instanceof MembershipError) throw new ToolError(error.message);
      throw error;
    }
    return head;
  }

  async state(block: Hex) {
    const { lens, version, account } = this.config;
    const state = await this.call<State>(lens, contractsFor(version).lensAbi, 'accountState', [account], block);
    if (!state.exists) throw new ToolError('Account state does not match the deployment');
    return state;
  }

  poolRefs(stock: Address, block: Hex) {
    return this.call<Hex[]>(this.config.factory, contractsFor(this.config.version).factoryAbi, 'poolRefsOf', [stock], block);
  }

  pool(ref: Hex, block: Hex) {
    return this.call<Pool>(this.config.factory, contractsFor(this.config.version).factoryAbi, 'pools', [ref], block);
  }
}

export const blockTag = (value: bigint) => numberToHex(value);

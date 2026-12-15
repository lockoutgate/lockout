import { readFile } from 'node:fs/promises';
import { getAddress, isAddress, type Address, type Hex } from 'viem';
import { privateKeyToAccount } from 'viem/accounts';
import { registry, type Version } from './mainnet.js';

export const CHAIN_ID = 4663;
export const PUBLIC_RPC = 'https://rpc.mainnet.chain.robinhood.com';

export class ToolError extends Error {
  constructor(message: string, readonly txHash?: Hex) { super(message); }
}

function address(value: string | undefined, name: string): Address {
  if (!value || !isAddress(value)) throw new ToolError(name + ' must be a valid address');
  return getAddress(value);
}

function endpoint(value: string): URL {
  let url: URL;
  try { url = new URL(value); } catch { throw new ToolError('Invalid RPC URL'); }
  if (!['https:', 'http:'].includes(url.protocol) || url.username || url.password) {
    throw new ToolError('RPC URL must use HTTP or HTTPS without embedded credentials');
  }
  return url;
}

export function rpcUrls(env = process.env) {
  const urls = [endpoint(env.LOCKOUT_RPC_URL || PUBLIC_RPC)];
  if (env.LOCKOUT_RPC_FALLBACK) urls.push(endpoint(env.LOCKOUT_RPC_FALLBACK));
  return urls;
}

export function selection(env = process.env) {
  const { LOCKOUT_FACTORY: factory, LOCKOUT_LENS: lens, LOCKOUT_VERSION: version } = env;
  if ((factory === undefined) !== (lens === undefined)) throw new ToolError('Set both the factory and Lens');
  const explicit = factory !== undefined || version !== undefined;
  const row = registry.deployments.find(d =>
    (version === undefined || version === d.version) &&
    (factory === undefined || (address(factory, 'LOCKOUT_FACTORY') === d.factory && address(lens, 'LOCKOUT_LENS') === d.lens)) &&
    (explicit || d.version === registry.creationVersion));
  if (!row) throw new ToolError('Factory and Lens do not match a known deployment');
  return { factory: row.factory, lens: row.lens, version: row.version, discover: !explicit };
}

export type Config = {
  urls: URL[]; account: Address; factory: Address; lens: Address; version?: Version;
  discover?: boolean; keyFile?: string; journal?: string;
};
export function configuration(env = process.env): Config {
  return {
    urls: rpcUrls(env),
    ...selection(env),
    account: address(env.LOCKOUT_ACCOUNT, 'LOCKOUT_ACCOUNT'),
    keyFile: env.LOCKOUT_AGENT_KEY_FILE,
    journal: env.LOCKOUT_TX_JOURNAL,
  };
}

export async function readSigner(keyFile?: string) {
  if (!keyFile) throw new ToolError('Set LOCKOUT_AGENT_KEY_FILE for trading');
  try {
    const key = (await readFile(keyFile, 'utf8')).trim();
    if (!/^0x[0-9a-fA-F]{64}$/.test(key)) throw new Error();
    return privateKeyToAccount(key as Hex);
  } catch { throw new ToolError('Agent key file is unreadable or invalid'); }
}

export function jsonValue(value: unknown): unknown {
  if (typeof value === 'bigint') return value.toString();
  if (typeof value === 'string' && isAddress(value, { strict: false })) return getAddress(value.toLowerCase());
  if (Array.isArray(value)) return value.map(jsonValue);
  if (typeof value === 'object' && value !== null) {
    return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, jsonValue(item)]));
  }
  return value;
}

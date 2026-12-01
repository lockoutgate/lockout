import { getAddress, isAddress, type Address, type Hex } from 'viem';
import { CHAIN_ID, rpcUrls, ToolError } from './config.js';
import { Chain, factoryAbi, type Head } from './contracts.js';
import { FACTORY, LENS } from './mainnet.js';

export function cliAddress(value: string | undefined, label: string): Address {
  if (!value || !isAddress(value)) throw new ToolError(label + ' must be a valid address');
  return getAddress(value);
}

export function readChain(account: Address) {
  return new Chain({ account, urls: rpcUrls(),
    factory: cliAddress(process.env.LOCKOUT_FACTORY ?? FACTORY, 'Factory'),
    lens: cliAddress(process.env.LOCKOUT_LENS ?? LENS, 'Lens'), keyFile: undefined, journal: undefined });
}

export async function chainId(chain: Chain) {
  const id = Number(await chain.rpc.request<Hex>('eth_chainId'));
  if (id !== CHAIN_ID) throw new ToolError('RPC chain ID must be 4663');
  return id;
}

export async function registeredHead(chain: Chain) {
  const head = await chain.rpc.request<Head>('eth_getBlockByNumber', ['latest', false]);
  const { factory, account } = chain.config;
  if (!await chain.call<boolean>(factory, factoryAbi, 'isAccount', [account], head.number)) {
    throw new ToolError('Account is outside the configured factory');
  }
  return head;
}

export function safeError(error: unknown) {
  return error instanceof ToolError ? error.message : 'Could not read the account';
}

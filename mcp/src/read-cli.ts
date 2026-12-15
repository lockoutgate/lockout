import { getAddress, isAddress, type Address, type Hex } from 'viem';
import { CHAIN_ID, rpcUrls, selection, ToolError } from './config.js';
import { Chain } from './contracts.js';

export function cliAddress(value: string | undefined, label: string): Address {
  if (!value || !isAddress(value)) throw new ToolError(label + ' must be a valid address');
  return getAddress(value);
}

export function readChain(account: Address) {
  return new Chain({ account, urls: rpcUrls(), ...selection() });
}

export async function chainId(chain: Chain) {
  const id = Number(await chain.rpc.request<Hex>('eth_chainId'));
  if (id !== CHAIN_ID) throw new ToolError('RPC chain ID must be 4663');
  return id;
}

export async function registeredHead(chain: Chain) {
  return chain.registeredHead();
}

export function safeError(error: unknown) {
  return error instanceof ToolError ? error.message : 'Could not read the account';
}

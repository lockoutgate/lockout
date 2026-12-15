import { getAddress, isAddress, parseAbi, type Address, type Hex } from 'viem';
import { ToolError } from '../config.js';
import { Chain, contractsFor } from '../contracts.js';

const symbolAbi = parseAbi(['function symbol() view returns (string)']);
export const addressPattern = /^0x[0-9a-fA-F]{40}$/;
const tickerPattern = /^(?!0[xX])[A-Za-z0-9][A-Za-z0-9._-]{0,31}$/;
export const readStockPattern = new RegExp(addressPattern.source + '|' + tickerPattern.source);
export const invalidStock = 'Expected a listed ticker or a 0x token address from markets.';
export const stockDescription = 'Listed ticker (ASCII, case-insensitive) or 0x token address from markets. Use the address for an ambiguous ticker.';

export function parseStock(input: string): { address: Address } | { ticker: string } {
  if (addressPattern.test(input)) {
    // Single-case addresses carry no checksum. Check mixed case before normalizing.
    if (!isAddress(input) && !/^0x[0-9A-F]{40}$/.test(input)) {
      throw new ToolError('Invalid stock address checksum. Copy the token address from markets.');
    }
    return { address: getAddress(input) };
  }
  if (!tickerPattern.test(input)) throw new ToolError(invalidStock);
  return { ticker: input.toUpperCase() };
}

export async function symbols(chain: Chain, stocks: Address[], block: Hex) {
  return chain.calls<string>(stocks.map((stock) => [stock, symbolAbi, 'symbol', [], block]));
}

export async function resolveStock(chain: Chain, input: ReturnType<typeof parseStock>, block: Hex) {
  if ('address' in input) return input.address;
  let matches: Address[];
  try {
    const { factoryAbi } = contractsFor(chain.config.version);
    const stocks = await chain.call<Address[]>(chain.config.factory, factoryAbi, 'listedAssets', [], block);
    const names = await symbols(chain, stocks, block);
    if (names.length !== stocks.length || names.some((name) => !name)) throw new Error();
    // Filter before case folding so a Unicode symbol cannot impersonate an ASCII ticker.
    matches = stocks.filter((_, i) => tickerPattern.test(names[i]!) && names[i]!.toUpperCase() === input.ticker);
  } catch {
    throw new ToolError('Could not verify every listed ticker. Use the token address from markets.');
  }
  if (matches.length > 1) throw new ToolError('Ambiguous ticker. Use the token address from markets.');
  if (!matches.length) throw new ToolError('Unknown listed ticker. Check markets or use the token address.');
  return getAddress(matches[0]!);
}

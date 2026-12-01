#!/usr/bin/env node
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { getAddress, isAddress, type Hex } from 'viem';
import { z } from 'zod';
import { configuration, jsonValue, ToolError } from './config.js';
import { Chain } from './contracts.js';
import { accountStatus, markets, parseAmount } from './tools/read.js';
import { prepare, quote, type Order } from './tools/preview.js';
import { makeTrader } from './tools/trade.js';
import type { Side } from './verdict.js';

const server = new McpServer({ name: 'lockout-mcp', version: '0.3.0' });
const trade = makeTrader();
const stock = z.string().refine((value) => isAddress(value), 'Expected an asset address');
const amount = z.string().max(100).describe('Integer string in raw units or decimal string in displayed units');
const poolRef = z.string().regex(/^0x[0-9a-fA-F]{64}$/).optional();
const buyInput = { stock, usdgIn: amount, poolRef, minSharesOut: amount.optional() };
const sellInput = { stock, sharesIn: amount, poolRef, minUsdgOut: amount.optional() };

async function reply(operation: (chain: Chain) => Promise<unknown>) {
  try {
    const value = jsonValue(await operation(new Chain(configuration()))) as Record<string, unknown>;
    return { structuredContent: value, content: [{ type: 'text' as const, text: JSON.stringify(value) }] };
  } catch (error) {
    const value = error instanceof ToolError
      ? { error: error.message, ...(error.txHash ? { txHash: error.txHash } : {}) }
      : { error: 'Could not complete the request' };
    return { isError: true, structuredContent: value, content: [{ type: 'text' as const, text: JSON.stringify(value) }] };
  }
}

function order(side: Side, input: { stock: string; poolRef?: string; usdgIn?: string; sharesIn?: string;
  minSharesOut?: string; minUsdgOut?: string }): Order {
  const min = side === 'buy' ? input.minSharesOut : input.minUsdgOut;
  return {
    stock: getAddress(input.stock), poolRef: input.poolRef?.toLowerCase() as Hex | undefined,
    amount: parseAmount((side === 'buy' ? input.usdgIn : input.sharesIn)! , side === 'buy' ? 6 : 18),
    minOut: min === undefined ? undefined : parseAmount(min, side === 'buy' ? 18 : 6),
  };
}

server.registerTool('account_status', { description: 'Read session rules, balances and lockout state.', inputSchema: {} },
  () => reply(async (chain) => accountStatus(chain, await chain.check())));
server.registerTool('markets', { description: 'Read listed assets, pools and feed conditions.', inputSchema: {} },
  () => reply(async (chain) => markets(chain, await chain.check())));
server.registerTool('quote', {
  description: 'Simulate an order for each listed pool and sort by expected output.',
  inputSchema: { stock, side: z.enum(['buy', 'sell']), amount },
}, (input) => reply(async (chain) => quote(chain, await chain.check(), input.side, {
  stock: getAddress(input.stock), amount: parseAmount(input.amount, input.side === 'buy' ? 6 : 18),
})));

server.registerTool('preview_buy', { description: 'Read the account verdict on a proposed buy.', inputSchema: buyInput },
  (input) => reply(async (chain) => (await prepare(chain, await chain.check(), 'buy', order('buy', input))).prediction));
server.registerTool('preview_sell', { description: 'Read the account verdict on a proposed sell.', inputSchema: sellInput },
  (input) => reply(async (chain) => (await prepare(chain, await chain.check(), 'sell', order('sell', input))).prediction));
server.registerTool('buy', { description: 'Send an agent buy and report the on-chain receipt verdict.', inputSchema: buyInput },
  (input) => reply((chain) => trade(chain, 'buy', order('buy', input))));
server.registerTool('sell', { description: 'Send an agent sell and report the on-chain receipt verdict.', inputSchema: sellInput },
  (input) => reply((chain) => trade(chain, 'sell', order('sell', input))));

const [command, ...args] = process.argv.slice(2);
if (command === 'init') {
  const { init } = await import('./init.js');
  process.exitCode = init(args);
} else if (command === 'doctor') {
  const { doctor } = await import('./doctor.js');
  process.exitCode = await doctor(args);
} else if (command === 'watch') {
  const { watch } = await import('./watch.js');
  process.exitCode = await watch(args);
} else if (command === '--help' || command === '-h') {
  const { usage } = await import('./init.js');
  console.log([usage, '       lockout-mcp doctor [--account <address>] [--json]',
    '       lockout-mcp watch <account> [--interval 15] [--json] [--once] [--from <block>]',
    '       lockout-mcp   Start the stdio server'].join('\n'));
} else {
  await server.connect(new StdioServerTransport());
}

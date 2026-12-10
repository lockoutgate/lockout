import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { getAddress, isAddress, type Hex } from 'viem';
import { z } from 'zod';
import { configuration, jsonValue, ToolError } from './config.js';
import { Chain } from './contracts.js';
import { accountStatus, markets, parseAmount } from './tools/read.js';
import { prepare, quote, type Order } from './tools/preview.js';
import type { makeTrader } from './tools/trade.js';
import type { Side } from './verdict.js';

export function buildServer(trade: ReturnType<typeof makeTrader>): McpServer {
  const server = new McpServer({ name: 'lockout-mcp', version: '0.4.1' });
  const stock = z.string().refine((value) => isAddress(value), 'Expected an asset address')
    .describe('0x address of the listed equity token from markets. Use its address here.');
  const amount = z.string().max(100);
  const usdgUnits = 'Include a decimal point for display USDG ("25.0" or "25.5" = $25 / $25.50). A plain integer without a decimal point is raw 6-decimal base units ("25" = 0.000025 USDG, "25000000" = $25).';
  const shareUnits = 'Include a decimal point for display shares ("1.0" or "0.25"). A plain integer without a decimal point is raw 18-decimal base units ("1000000000000000000" = 1 share).';
  const poolRef = z.string().regex(/^0x[0-9a-fA-F]{64}$/).optional()
    .describe('Optional 0x-prefixed bytes32 pool reference from quote or markets. Omit to use the highest-output passing pool when available.');
  const buyInput = { stock, usdgIn: amount.describe('USDG to spend. ' + usdgUnits), poolRef,
    minSharesOut: amount.optional().describe('Optional minimum shares to receive as a slippage floor. An agent buy still needs a live feed. ' + shareUnits) };
  const sellInput = { stock, sharesIn: amount.describe('Shares to sell. ' + shareUnits), poolRef,
    minUsdgOut: amount.optional().describe('Optional minimum USDG to receive as a slippage floor. ' + usdgUnits) };
  const annotations = (title: string, readOnlyHint = true) =>
    ({ title, readOnlyHint, destructiveHint: !readOnlyHint, idempotentHint: readOnlyHint, openWorldHint: true });
  const outcomes = 'Returns EXECUTED, REJECTED_HALT_LATCHED, or REJECTED_REVERT with amounts and any gate or latch reason.';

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

  server.registerTool('account_status', {
    description: 'Read the configured account’s sealed rules, holdings, tracked USDG, loss headroom and latch state. Check it before sizing a trade. Read-only.',
    inputSchema: {}, annotations: annotations('Read account status'),
  },
    () => reply(async (chain) => accountStatus(chain, await chain.check())));
  server.registerTool('markets', {
    description: 'Read listed equity addresses, pool references, feed prices and age, and current agent eligibility. Use it to find a token address before quoting. Read-only.',
    inputSchema: {}, annotations: annotations('Read listed markets'),
  },
    () => reply(async (chain) => markets(chain, await chain.check())));
  server.registerTool('quote', {
    description: 'Simulate the order across listed pools and rank passing quotes by expected output, with verdicts and feed deviation. Use the result before previewing a trade. Read-only.',
    inputSchema: { stock, side: z.enum(['buy', 'sell']).describe('Use buy to spend USDG or sell to spend shares.'),
      amount: amount.describe('Input amount in USDG for buy or shares for sell. ' + usdgUnits + ' ' + shareUnits) },
    annotations: annotations('Quote listed pools'),
  }, (input) => reply(async (chain) => quote(chain, await chain.check(), input.side, {
    stock: getAddress(input.stock), amount: parseAmount(input.amount, input.side === 'buy' ? 6 : 18),
  })));

  server.registerTool('preview_buy', {
    description: 'Simulate the proposed USDG-to-shares order before buy without sending a transaction. ' + outcomes,
    inputSchema: buyInput, annotations: annotations('Preview a buy'),
  },
    (input) => reply(async (chain) => (await prepare(chain, await chain.check(), 'buy', order('buy', input))).prediction));
  server.registerTool('preview_sell', {
    description: 'Simulate the proposed shares-to-USDG order before sell without sending a transaction. ' + outcomes,
    inputSchema: sellInput, annotations: annotations('Preview a sell'),
  },
    (input) => reply(async (chain) => (await prepare(chain, await chain.check(), 'sell', order('sell', input))).prediction));
  server.registerTool('buy', {
    description: 'After quote and preview_buy, submit a USDG-to-shares transaction with the agent key. The swap or latch can change the account onchain. ' + outcomes,
    inputSchema: buyInput, annotations: annotations('Submit a buy', false),
  },
    (input) => reply((chain) => trade(chain, 'buy', order('buy', input))));
  server.registerTool('sell', {
    description: 'After quote and preview_sell, submit a shares-to-USDG transaction with the agent key. The swap or latch can change the account onchain. ' + outcomes,
    inputSchema: sellInput, annotations: annotations('Submit a sell', false),
  },
    (input) => reply((chain) => trade(chain, 'sell', order('sell', input))));
  return server;
}

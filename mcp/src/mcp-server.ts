import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { getAddress, isAddress } from 'viem';
import { z } from 'zod';
import { configuration, jsonValue, ToolError } from './config.js';
import { Chain } from './contracts.js';
import { accountStatus, markets } from './tools/read.js';
import { orderAmounts, readOrder } from './tools/preview.js';
import { addressPattern, invalidStock, readStockPattern, stockDescription } from './tools/stock.js';
import type { makeTrader } from './tools/trade.js';
import { descriptions, grantPattern, previewGrant, scopedStatus, sessionPattern, uint64 } from './tools/scoped.js';
import { SubmissionError } from './tools/scoped-execute.js';

export function buildServer(trade: ReturnType<typeof makeTrader>, executorFile?: string): McpServer {
  const server = new McpServer({ name: 'lockout-mcp', version: '0.5.0' });
  const stock = z.string().regex(readStockPattern, invalidStock).describe(stockDescription);
  const signedStock = z.string().regex(addressPattern, 'Use the 0x token address from the preview.')
    .refine((value) => isAddress(value), 'Expected a valid token address.')
    .describe('Use the verified 0x token address from the preview. Signing requires an address.');
  const amount = z.string().max(100);
  const usdgUnits = 'Include a decimal point for display USDG ("25.0" or "25.5" = $25 / $25.50). A plain integer without a decimal point is raw 6-decimal base units ("25" = 0.000025 USDG, "25000000" = $25).';
  const shareUnits = 'Include a decimal point for display shares ("1.0" or "0.25"). A plain integer without a decimal point is raw 18-decimal base units ("1000000000000000000" = 1 share).';
  const poolRef = z.string().regex(/^0x[0-9a-fA-F]{64}$/).optional()
    .describe('Optional 0x-prefixed bytes32 pool reference from quote or markets. Omit to use the highest-output passing pool when available.');
  const buyInput = { stock, usdgIn: amount.describe('USDG to spend. ' + usdgUnits), poolRef,
    minSharesOut: amount.optional().describe('Optional minimum shares to receive as a slippage floor. An agent buy still needs a live feed. ' + shareUnits) };
  const sellInput = { stock, sharesIn: amount.describe('Shares to sell. ' + shareUnits), poolRef,
    minUsdgOut: amount.optional().describe('Minimum USDG for this order, separate from the agent feed floor. ' + usdgUnits) };
  const annotations = (title: string, readOnlyHint = true) =>
    ({ title, readOnlyHint, destructiveHint: !readOnlyHint, idempotentHint: readOnlyHint, openWorldHint: true });
  const outcomes = 'Returns EXECUTED, REJECTED_HALT_LATCHED, or REJECTED_REVERT with amounts and any gate or latch reason.';

  async function reply(operation: (chain: Chain) => Promise<unknown>, scopedSend = false) {
    try {
      const value = jsonValue(await operation(new Chain(configuration()))) as Record<string, unknown>;
      return { structuredContent: value, content: [{ type: 'text' as const, text: JSON.stringify(value) }] };
    } catch (error) {
      const failure = error instanceof ToolError
        ? { error: error.message, ...(error.txHash ? { txHash: error.txHash } : {}) }
        : { error: 'Could not complete the request' };
      const submitted = error instanceof SubmissionError ? error.submitted : false;
      const value = scopedSend ? { ...failure, submitted, confirmed: false,
        outcome: submitted === false ? 'NOT_SENT' : 'UNCONFIRMED' } : failure;
      return { isError: true, structuredContent: value, content: [{ type: 'text' as const, text: JSON.stringify(value) }] };
    }
  }

  server.registerTool('account_status', {
    description: 'Read holdings, loss and open cost headroom, buy restrictions and the agent sell floor. Holdings without a registered feed count toward open cost, not daily loss; on a v2 account with requireLiveFeed on they pause new buys by owner and agent (UNPRICED_HOLDING). Preview each order to check all gates.',
    inputSchema: {}, annotations: annotations('Read account status'),
  },
    () => reply(async (chain) => accountStatus(chain, await chain.check())));
  server.registerTool('markets', {
    description: 'Find tickers, addresses, pools and feed coverage. Agents need a live session feed. An owner buy of a stock without one needs a positive minimum and the other gates on v1 or with requireLiveFeed off; on v2 with requireLiveFeed on, gate 18 refuses it.',
    inputSchema: {}, annotations: annotations('Read listed markets'),
  },
    () => reply(async (chain) => markets(chain, await chain.check())));
  server.registerTool('quote', {
    description: 'Simulate the order across listed pools and rank passing quotes by expected output, with verdicts and feed deviation. Use the result before previewing a trade. Read-only.',
    inputSchema: { stock, side: z.enum(['buy', 'sell']).describe('Use buy to spend USDG or sell to spend shares.'),
      amount: amount.describe('Input amount in USDG for buy or shares for sell. ' + usdgUnits + ' ' + shareUnits) },
    annotations: annotations('Quote listed pools'),
  }, (input) => reply((chain) => readOrder(chain, input.side, input)));

  server.registerTool('preview_buy', {
    description: 'Simulate an agent buy without sending. Verify the returned token address before signing. ' + outcomes,
    inputSchema: buyInput, annotations: annotations('Preview a buy'),
  },
    (input) => reply((chain) => readOrder(chain, 'buy', input)));
  server.registerTool('preview_sell', {
    description: 'Simulate an agent sell without sending. A live feed and the order minimum always apply; the feed floor is at least 90% of feed value on v2 (maxSlippageBps up to 1,000) and reaches 0% only on v1 at 10,000 bps. Owner sales have no feed floor. Verify the returned token address. ' + outcomes,
    inputSchema: sellInput, annotations: annotations('Preview a sell'),
  },
    (input) => reply((chain) => readOrder(chain, 'sell', input)));
  server.registerTool('buy', {
    description: 'After quote and preview_buy, submit a USDG-to-shares transaction with the agent key. The swap or latch can change the account onchain. ' + outcomes,
    inputSchema: { ...buyInput, stock: signedStock }, annotations: annotations('Submit a buy', false),
  },
    (input) => reply((chain) => trade(chain, 'buy', { stock: getAddress(input.stock), ...orderAmounts('buy', input) })));
  server.registerTool('sell', {
    description: 'After quote and preview_sell, submit a shares-to-USDG transaction with the agent key. The swap or latch can change the account onchain. ' + outcomes,
    inputSchema: { ...sellInput, stock: signedStock }, annotations: annotations('Submit a sell', false),
  },
    (input) => reply((chain) => trade(chain, 'sell', { stock: getAddress(input.stock), ...orderAmounts('sell', input) })));

  const sessionId = z.string().regex(sessionPattern).refine(uint64, 'Expected a positive uint64 session ID');
  const selection = z.strictObject({
    sessionId: sessionId.describe(descriptions.session),
    grantId: z.string().regex(grantPattern).describe(descriptions.grant),
    choice: z.number().int().min(0).max(2).describe(descriptions.choice),
  });
  server.registerTool('scoped_buy_status', {
    description: descriptions.status, annotations: annotations('Read a One buy grant'),
    inputSchema: z.strictObject({ sessionId: sessionId.optional().describe(descriptions.optionalSession) }),
  }, (input) => reply(chain => scopedStatus(chain, input.sessionId)));
  server.registerTool('scoped_buy_preview', {
    description: descriptions.preview, annotations: annotations('Preview a One buy choice'), inputSchema: selection,
  }, (input) => reply(async chain => (await previewGrant(chain, input)).prediction));
  if (executorFile?.trim()) server.registerTool('scoped_buy_execute', {
    description: 'Submit one approved v2 choice with the local executor key. Spends ETH on gas. A gate 05 halt can consume the grant for zero shares. Check the hash before any further action.',
    annotations: annotations('Submit a One buy choice', false), inputSchema: selection,
  }, (input) => reply(chain => trade.scoped(chain, input, executorFile), true));
  return server;
}

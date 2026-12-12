#!/usr/bin/env node
import dns from 'node:dns';
import { readFileSync, writeFileSync } from 'node:fs';

dns.setDefaultResultOrder('ipv4first');

const DEFAULT_ENDPOINT = 'https://lockout.exchange/mcp';
const DEFAULT_ACCOUNT = '0xF53269B7e3d292D8CDDAe97E3Ada8de3EeB3C93b';

function usage() {
  return [
    'Usage:',
    '  node examples/verdict-record/index.mjs --stock AMD --amount 5.0 [--side buy|sell] [--account 0x...] [--endpoint URL] [--out file.json]',
    '  node examples/verdict-record/index.mjs --replay file.json [--amount 60.0] [--endpoint URL]',
    '',
    'Notes:',
    '  - Include a decimal point for display units ("5.0" = 5 USDG, "1.0" = 1 share).',
    '  - Plain integers without a decimal point are raw base units ("5" = 0.000005 USDG).',
    '  - No wallet, private key, gas, or model API key is required.',
    '  - Check first-seal funding separately at https://lockout.exchange/#lock.',
  ].join('\n');
}

function parseArgs(argv) {
  const opts = { side: 'buy', endpoint: DEFAULT_ENDPOINT };
  for (let i = 0; i < argv.length; i++) {
    const flag = argv[i];
    if (flag === '-h' || flag === '--help') { opts.help = true; continue; }
    const next = argv[++i];
    if (next === undefined) throw new Error('Missing value for ' + flag);
    if (flag === '--stock') opts.stock = next;
    else if (flag === '--amount') opts.amount = next;
    else if (flag === '--side') opts.side = next;
    else if (flag === '--account') opts.account = next;
    else if (flag === '--pool-ref') opts.poolRef = next;
    else if (flag === '--min-out') opts.minOut = next;
    else if (flag === '--endpoint') opts.endpoint = next;
    else if (flag === '--out') opts.out = next;
    else if (flag === '--replay') opts.replay = next;
    else throw new Error('Unknown option: ' + flag);
  }
  return opts;
}

async function callMcp(endpoint, name, args) {
  const response = await fetch(endpoint, {
    method: 'POST',
    headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } }),
    signal: AbortSignal.timeout(15_000),
  });
  if (!response.ok) throw new Error('MCP HTTP ' + response.status);
  const payload = await response.json();
  if (payload.error) throw new Error(payload.error.message || 'MCP JSON-RPC error');
  if (payload.result?.isError) {
    const msg = payload.result.content?.[0]?.text || 'MCP tool returned an error';
    throw new Error(msg);
  }
  const structured = payload.result?.structuredContent;
  if (!structured) throw new Error('Missing structuredContent in MCP response');
  return structured;
}

async function capture({ endpoint, side, stock, amount, account, poolRef, minOut }) {
  if (side !== 'buy' && side !== 'sell') throw new Error('Expected --side buy or sell');
  if (!stock || !amount) throw new Error('Expected --stock and --amount');
  const tool = side === 'buy' ? 'preview_buy' : 'preview_sell';
  const targetAccount = account || DEFAULT_ACCOUNT;
  const toolArgs = {
    stock,
    account: targetAccount,
    ...(side === 'buy' ? { usdgIn: amount } : { sharesIn: amount }),
    ...(poolRef ? { poolRef } : {}),
    ...(minOut ? (side === 'buy' ? { minSharesOut: minOut } : { minUsdgOut: minOut }) : {}),
  };
  const [status, verdict] = await Promise.all([
    callMcp(endpoint, 'account_status', { account: targetAccount }),
    callMcp(endpoint, tool, toolArgs),
  ]);
  return {
    schema: 'lockout.order-verdict.v1',
    capturedAt: new Date().toISOString(),
    chainId: 4663,
    endpoint,
    account: status.account,
    sessionId: status.sessionId,
    sealed: status.sealed,
    halted: status.halted,
    blockNumber: verdict.blockNumber ?? null,
    resolvedStock: verdict.stock ?? null,
    // These reads run in parallel. Each observation keeps its own block.
    limits: {
      blockNumber: status.blockNumber ?? null,
      trackedUsdg: status.trackedUsdg ?? null,
      maxPerTradeUsdg: status.rules?.maxPerTradeUsdg ?? null,
      openCostBasisUsdg: status.openCostBasisUsdg ?? null,
      openCostHeadroomUsdg: status.openCostHeadroomUsdg ?? null,
      lossHeadroomUsdg: status.lossHeadroomUsdg ?? null,
      buyAmountCeilingUsdg: status.buyAmountCeilingUsdg ?? null,
      buyRestrictions: status.buyRestrictions ?? null,
      agentSellFloorBps: status.agentSellFloorBps ?? null,
    },
    order: { side, stock, amount, ...(poolRef ? { poolRef } : {}), ...(minOut ? { minOut } : {}) },
    requestedInput: verdict.requestedInput ?? null,
    verdict: {
      outcome: verdict.outcome,
      gateIndex: verdict.gateIndex,
      reason: verdict.reason,
      errorName: verdict.errorName,
      errorSelector: verdict.errorSelector,
      selection: verdict.selection,
      venue: verdict.venue,
      poolRef: verdict.poolRef,
      minOut: verdict.minOut,
      minOutAmount: verdict.minOutAmount,
      amounts: verdict.amounts,
    },
  };
}

async function main() {
  const opts = parseArgs(process.argv.slice(2));
  if (opts.help) {
    console.log(usage());
    return;
  }
  if (opts.replay) {
    const prior = JSON.parse(readFileSync(opts.replay, 'utf8'));
    if (prior.schema !== 'lockout.order-verdict.v1') throw new Error('Unsupported verdict record schema');
    const current = await capture({
      endpoint: opts.endpoint || prior.endpoint || DEFAULT_ENDPOINT,
      side: opts.side && process.argv.includes('--side') ? opts.side : prior.order.side,
      stock: opts.stock || prior.order.stock,
      amount: opts.amount || prior.order.amount,
      account: opts.account || prior.account,
      poolRef: opts.poolRef ?? prior.order.poolRef,
      minOut: opts.minOut ?? prior.order.minOut,
    });
    const comparison = {
      schema: 'lockout.order-verdict-replay.v1',
      prior: {
        capturedAt: prior.capturedAt,
        blockNumber: prior.blockNumber,
        order: prior.order,
        resolvedStock: prior.resolvedStock ?? null,
        limits: prior.limits ?? null,
        requestedInput: prior.requestedInput,
        outcome: prior.verdict.outcome,
        gateIndex: prior.verdict.gateIndex,
        errorName: prior.verdict.errorName,
        venue: prior.verdict.venue,
      },
      current: {
        capturedAt: current.capturedAt,
        blockNumber: current.blockNumber,
        order: current.order,
        resolvedStock: current.resolvedStock ?? null,
        limits: current.limits ?? null,
        requestedInput: current.requestedInput,
        outcome: current.verdict.outcome,
        gateIndex: current.verdict.gateIndex,
        errorName: current.verdict.errorName,
        venue: current.verdict.venue,
      },
      sameOutcome: prior.verdict.outcome === current.verdict.outcome && prior.verdict.gateIndex === current.verdict.gateIndex,
    };
    console.log(JSON.stringify(comparison, null, 2));
    return;
  }

  const record = await capture(opts);
  const text = JSON.stringify(record, null, 2);
  if (opts.out) writeFileSync(opts.out, text + '\n');
  console.log(text);
}

main().catch((error) => {
  console.error(error instanceof Error ? error.message : 'Verdict capture failed');
  process.exitCode = 1;
});

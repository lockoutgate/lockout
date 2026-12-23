#!/usr/bin/env node
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { buildServer } from './mcp-server.js';
import { makeTrader } from './tools/trade.js';
import { checkedStdin } from './stdio.js';

const trade = makeTrader();

const [command, ...args] = process.argv.slice(2);
if (command === 'init') {
  const { init } = await import('./init.js');
  process.exitCode = await init(args);
} else if (command === 'doctor') {
  const { doctor } = await import('./doctor.js');
  process.exitCode = await doctor(args);
} else if (command === 'watch') {
  const { watch } = await import('./watch.js');
  process.exitCode = await watch(args);
} else if (command === '--http') {
  const { httpCli } = await import('./http.js');
  process.exitCode = await httpCli(args, process.env, trade);
} else if (command === '--help' || command === '-h') {
  const { usage } = await import('./init.js');
  console.log([usage, '       lockout-mcp doctor [--account <address>] [--json]',
    '       lockout-mcp watch <account> [--interval 15] [--json] [--once] [--from <block>]',
    '       lockout-mcp --http [--host 127.0.0.1] [--port 8787]   Serve the tools over Streamable HTTP',
    '       lockout-mcp   Start the stdio server'].join('\n'));
} else {
  await buildServer(trade, process.env.LOCKOUT_EXECUTOR_KEY_FILE).connect(new StdioServerTransport(checkedStdin()));
}

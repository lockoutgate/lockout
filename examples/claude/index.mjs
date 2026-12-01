import Anthropic from '@anthropic-ai/sdk';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';

const { LOCKOUT_ACCOUNT, LOCKOUT_AGENT_KEY_FILE, LOCKOUT_MCP_COMMAND, ANTHROPIC_API_KEY } = process.env;
const args = process.argv.slice(2);
const live = args.length === 1 && args[0] === '--live';
const instruction = 'Read account_status and markets, use quote for a small buy in one listed stock, then use preview_buy to preview that buy only.';
const allowed = ['account_status', 'markets', 'quote', 'preview_buy', 'preview_sell', ...(live ? ['buy', 'sell'] : [])];

async function main() {
  if (args.length && !live) throw new Error('Usage: node index.mjs [--live]');
  if (!LOCKOUT_ACCOUNT || !ANTHROPIC_API_KEY) throw new Error('Set LOCKOUT_ACCOUNT and ANTHROPIC_API_KEY.');
  if (live && !LOCKOUT_AGENT_KEY_FILE) throw new Error('Set LOCKOUT_AGENT_KEY_FILE to enable live orders.');
  if (live) console.log('Live mode can send real orders with the agent key.');
  const client = new Client({ name: 'lockout-claude', version: '1.0.0' });
  const transport = new StdioClientTransport({
    command: LOCKOUT_MCP_COMMAND ? process.execPath : 'npx',
    args: LOCKOUT_MCP_COMMAND ? [LOCKOUT_MCP_COMMAND] : ['-y', 'lockout-mcp'],
    stderr: 'ignore',
    env: {
      LOCKOUT_FACTORY: '0xeAD444A07f59C89Fb4454F28854245D5D8E1f456',
      LOCKOUT_LENS: '0xfbCAcd8748a473a4778a43B1bCd2dB3B563daA42',
      LOCKOUT_ACCOUNT,
      ...(live ? { LOCKOUT_AGENT_KEY_FILE } : {}),
    },
  });
  try {
    await client.connect(transport);
    const { tools: listed, nextCursor } = await client.listTools();
    const tools = listed.filter(({ name }) => allowed.includes(name));
    if (nextCursor || tools.length !== allowed.length) throw new Error('Expected tool list was not returned.');
    console.log('MCP tools (' + tools.length + '): ' + tools.map(({ name }) => name).join(', '));
    async function call(name, input) {
      if (!allowed.includes(name)) return { content: 'Tool is unavailable.', isError: true };
      console.log('Call ' + name);
      try {
        const result = await client.callTool({ name, arguments: input });
        const content = JSON.stringify(result.structuredContent ?? result.content);
        console.log('Result ' + name + ' · ' + (result.isError ? 'error' : content.slice(0, 180)));
        return { content, isError: Boolean(result.isError) };
      } catch {
        console.log('Result ' + name + ' · error');
        return { content: 'MCP call failed.', isError: true };
      }
    }
    await run(tools, call);
  } finally { await client.close(); }
}

async function run(tools, call) {
  const client = new Anthropic({ apiKey: ANTHROPIC_API_KEY, baseURL: 'https://api.anthropic.com', maxRetries: 0, logLevel: 'off' });
  const model = process.env.ANTHROPIC_MODEL || 'claude-sonnet-5-5';
  const definitions = tools.map(({ name, description, inputSchema }) => ({ name, description, input_schema: inputSchema }));
  const messages = [{ role: 'user', content: instruction }];
  for (let round = 0; round < 12; round++) {
    const response = await client.messages.create({
      model, max_tokens: 8192, thinking: { type: 'adaptive' }, tools: definitions, messages,
    });
    for (const block of response.content) if (block.type === 'text') console.log(block.text);
    if (response.stop_reason !== 'tool_use') return;
    messages.push({ role: 'assistant', content: response.content });
    const results = [];
    for (const block of response.content) {
      if (block.type !== 'tool_use') continue;
      const { content, isError } = await call(block.name, block.input);
      results.push({ type: 'tool_result', tool_use_id: block.id, content, is_error: isError });
    }
    messages.push({ role: 'user', content: results });
  }
  console.log('Reached the 12-round limit.');
}

main().catch((error) => {
  const status = error?.status;
  if (Number.isInteger(status)) console.error('Claude API request failed (HTTP ' + status + ').');
  else if (error instanceof Error && /^(?:Usage:|Set |Expected tool list)/.test(error.message)) console.error(error.message);
  else console.error('Could not complete the example.');
  process.exitCode = 1;
});

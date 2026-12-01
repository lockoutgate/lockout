import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';

const { LOCKOUT_ACCOUNT, LOCKOUT_AGENT_KEY_FILE, LOCKOUT_MCP_COMMAND, OPENAI_API_KEY } = process.env;
const args = process.argv.slice(2);
const live = args.length === 1 && args[0] === '--live';
const instruction = 'Read account_status and markets, use quote for a small buy in one listed stock, then use preview_buy to preview that buy only.';
const allowed = ['account_status', 'markets', 'quote', 'preview_buy', 'preview_sell', ...(live ? ['buy', 'sell'] : [])];

async function main() {
  if (args.length && !live) throw new Error('Usage: node index.mjs [--live]');
  if (!LOCKOUT_ACCOUNT || !OPENAI_API_KEY) throw new Error('Set LOCKOUT_ACCOUNT and OPENAI_API_KEY.');
  if (live && !LOCKOUT_AGENT_KEY_FILE) throw new Error('Set LOCKOUT_AGENT_KEY_FILE to enable live orders.');
  if (live) console.log('Live mode can send real orders with the agent key.');
  const client = new Client({ name: 'lockout-openai', version: '1.0.0' });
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
  const model = process.env.OPENAI_MODEL || 'gpt-6.2-sol';
  const definitions = tools.map(({ name, description, inputSchema }) =>
    ({ type: 'function', name, description, parameters: inputSchema, strict: false }));
  const input = [{ role: 'user', content: instruction }];
  for (let round = 0; round < 12; round++) {
    const request = await fetch('https://api.openai.com/v1/responses', {
      method: 'POST', redirect: 'error',
      headers: { authorization: 'Bearer ' + OPENAI_API_KEY, 'content-type': 'application/json' },
      body: JSON.stringify({ model, input, tools: definitions, max_output_tokens: 8192, store: false,
        include: ['reasoning.encrypted_content'] }),
      signal: AbortSignal.timeout(90_000),
    });
    if (!request.ok) throw Object.assign(new Error(), { status: request.status });
    const response = await request.json();
    for (const item of response.output) {
      if (item.type !== 'message') continue;
      for (const part of item.content) if (part.type === 'output_text') console.log(part.text);
    }
    if (response.status !== 'completed') return;
    const calls = response.output.filter((item) => item.type === 'function_call');
    if (!calls.length) return;
    input.push(...response.output);
    for (const item of calls) {
      const { content } = await call(item.name, JSON.parse(item.arguments));
      input.push({ type: 'function_call_output', call_id: item.call_id, output: content });
    }
  }
  console.log('Reached the 12-round limit.');
}

main().catch((error) => {
  const status = error?.status;
  if (Number.isInteger(status)) console.error('OpenAI API request failed (HTTP ' + status + ').');
  else if (error instanceof Error && /^(?:Usage:|Set |Expected tool list)/.test(error.message)) console.error(error.message);
  else console.error('Could not complete the example.');
  process.exitCode = 1;
});

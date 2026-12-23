import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { account, fixture, selection, word } from './fixtures/scoped.mjs';

const bin = fileURLToPath(new URL('../dist/server.js', import.meta.url));
const probe = fileURLToPath(new URL('./fixtures/key-probe.mjs', import.meta.url));
const args = ['--import', probe, bin];
const status = 'scoped_buy_status', preview = 'scoped_buy_preview', execute = 'scoped_buy_execute';
const call = (name, input = {}) => ({ name, arguments: input });
const request = (name, input) => JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/call', params: call(name, input) });
const duplicate = request(execute, selection).replace('"choice":2', '"choice":1,"choi\\u0063e":2');

async function environment(t) {
  const temp = mkdtempSync(join(tmpdir(), 'scoped-'));
  t.after(() => rmSync(temp, { recursive: true, force: true }));
  const state = fixture();
  const server = createServer(async (req, res) => {
    const parts = [];
    for await (const part of req) parts.push(part);
    const { method, params, id } = JSON.parse(Buffer.concat(parts).toString());
    const result = await state.request(method, params);
    res.end(JSON.stringify({ jsonrpc: '2.0', id, result }));
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => server.close());
  const env = { LOCKOUT_RPC_URL: 'http://127.0.0.1:' + server.address().port, LOCKOUT_ACCOUNT: account,
    LOCKOUT_EXECUTOR_KEY_FILE: join(temp, 'executor'), LOCKOUT_AGENT_KEY_FILE: join(temp, 'agent') };
  const untouched = () => {
    assert(!existsSync(env.LOCKOUT_EXECUTOR_KEY_FILE + '.read'));
    assert(!existsSync(env.LOCKOUT_AGENT_KEY_FILE + '.read'));
  };
  return { env, state, untouched };
}

test('stdio exposes the executor only by explicit opt-in and reads neither file for inspection', async t => {
  const { env, state, untouched } = await environment(t);
  const connect = async extra => {
    const transport = new StdioClientTransport({ command: process.execPath, args, env: { ...env, ...extra } });
    const client = new Client({ name: 'reader', version: '1' });
    await client.connect(transport);
    t.after(() => client.close());
    return client;
  };
  const reads = await connect({ LOCKOUT_EXECUTOR_KEY_FILE: '' });
  assert.equal((await reads.listTools()).tools.length, 9);
  assert((await reads.callTool(call(execute, selection))).isError);
  const client = await connect({});
  const { tools } = await client.listTools();
  assert.deepEqual(tools.slice(7).map(tool => tool.name), [status, preview, execute]);
  for (const tool of tools.slice(7)) {
    assert.equal(tool.annotations.readOnlyHint, tool.name !== execute);
    assert.equal(tool.annotations.destructiveHint, tool.name === execute);
    assert.equal(tool.annotations.idempotentHint, tool.name !== execute);
    assert.equal(tool.inputSchema.additionalProperties, false);
    assert.deepEqual(Object.keys(tool.inputSchema.properties), tool.name === status ? ['sessionId'] : ['sessionId','grantId','choice']);
  }
  for (const key of ['account', 'stock', 'poolRef', 'minSharesOut', 'from', 'executor', 'factory', 'value', 'data', 'network']) {
    assert((await client.callTool(call(status, { [key]: account }))).isError);
    assert((await client.callTool(call(execute, { ...selection, [key]: account }))).isError);
  }
  assert.equal(state.calls.length, 0);
  for (const reader of [reads, client]) {
    const grant = await reader.callTool(call(status));
    assert.equal(grant.structuredContent.grantId, selection.grantId);
    const sim = await reader.callTool(call(preview, selection));
    assert.equal(sim.structuredContent.expectedSharesOut, String(state.output));
  }
  assert((await client.callTool(call(execute, { ...selection, grantId: word(6) }))).isError);
  state.output = 0n;
  const no = await client.callTool(call(execute, selection));
  assert.equal(no.structuredContent.outcome, 'NOT_SENT');
  untouched();
  state.output = 2000000000000000000n;
  const invalid = await client.callTool(call(execute, selection));
  assert(invalid.isError && !JSON.stringify(invalid).includes(env.LOCKOUT_EXECUTOR_KEY_FILE));
  assert(existsSync(env.LOCKOUT_EXECUTOR_KEY_FILE + '.read'));
  assert(!existsSync(env.LOCKOUT_AGENT_KEY_FILE + '.read'));
});

test('stdio rejects a split duplicate choice before parsing can replace the selected order', async t => {
  const { env, state, untouched } = await environment(t);
  const proc = spawn(process.execPath, args, { env });
  t.after(() => proc.kill());
  const line = once(createInterface({ input: proc.stdout }), 'line');
  proc.stdin.write(duplicate.slice(0, -8));
  proc.stdin.write(duplicate.slice(-8) + '\n');
  const [text] = await line;
  assert.equal(JSON.parse(text).error.code, -32602);
  assert.equal(state.calls.length, 0);
  untouched();
});

test('HTTP with both settings keeps authentication and cannot invoke the executor', async t => {
  const { env, state, untouched } = await environment(t);
  const token = 'p'.repeat(32);
  const proc = spawn(process.execPath, [...args, '--http', '--port', '0'], { env: { ...env, LOCKOUT_HTTP_TOKEN: token } });
  t.after(() => proc.kill());
  const [ready] = await once(createInterface({ input: proc.stderr }), 'line');
  const url = ready.split(' ').at(-1);
  assert.match(url, /^http:\/\/127\.0\.0\.1:\d+\/mcp$/);
  const post = (body, auth = true) => fetch(url, { method: 'POST', body,
    headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream',
      ...(auth ? { authorization: 'Bearer ' + token } : {}) } });
  assert.equal((await post(request(status), false)).status, 401);
  const list = await (await post(JSON.stringify({ jsonrpc: '2.0', id: 9, method: 'tools/list' }))).json();
  assert.deepEqual(list.result.tools.slice(7).map(t => t.name), [status, preview]);
  const send = async (...params) => (await (await post(request(...params))).json()).result;
  assert((await send(execute, selection)).isError);
  assert((await send(status, { account })).isError);
  assert.equal((await post(duplicate.replace(execute, preview))).status, 400);
  const ping = JSON.stringify({ jsonrpc: '2.0', id: 8, method: 'ping',
    params: { _meta: { note: 'braces }{, quoted "}" and slash \\', nested: [{ choice: 'unrelated' }] } } });
  const one = request(preview, selection);
  for (const invalid of [
    duplicate.replace(execute, preview),
    one.replace('"choice":2', '"choice":2.00000000000000000001'),
    request(status, { sessionId: '1' }).replace('"sessionId":"1"', '"sessionId":"2","sessionId":"1"'),
    one.replace('"arguments":', '"extra":true,"arguments":'),
  ]) {
    for (const group of ['[' + invalid + ']', '[' + ping + ',' + invalid + ']', '[' + invalid + ',' + ping + ']']) {
      assert.equal((await post(group)).status, 400);
    }
  }
  assert.equal(state.calls.length, 0);
  assert.equal((await send(status)).structuredContent.grantId, selection.grantId);
  assert.equal((await send(preview, selection)).structuredContent.outcome, 'BUY');
  const grouped = await (await post('[' + ping + ',' + one + ']')).json();
  assert.equal(grouped.length, 2);
  assert.equal(grouped.find(row => row.id === 2).result.structuredContent.outcome, 'BUY');
  untouched();
});

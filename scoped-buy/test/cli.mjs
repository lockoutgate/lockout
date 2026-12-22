import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { once } from 'node:events';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { json } from '../lib/chain.mjs';

export const command = promisify(execFile);
export const profile = name => mkdtempSync(join(process.env.SCOPED_EVIDENCE || tmpdir(), name + '-'));
export const save = (dir, filename, data) => writeFileSync(join(dir, filename), json(data) + '\n', { mode: 0o600 });

export function cli(port, home) {
  const env = { PATH: process.env.PATH, HOME: home, SCOPED_PORT: port, OAK_HOME_DIR: process.env.OAK_HOME_DIR };
  return async (args, file = 'buy') => {
    try {
      const result = await command(process.execPath, ['bin/' + file + '.mjs', ...args], {
        cwd: new URL('../', import.meta.url), env, timeout: 45_000,
      });
      assert.equal(result.stderr, '');
      return JSON.parse(result.stdout);
    } catch (e) {
      if (e.code === 1 && e.stderr?.startsWith('{')) return JSON.parse(e.stderr);
      if (e.code === 2 || e.code === 3) return JSON.parse(e.stdout);
      throw e;
    }
  };
}

// A loopback transport controls only timing and visibility of the test node's replies.
export async function transport(rpc) {
  const state = { sent: [], methods: [], before: null, after: null };
  const server = createServer(async (req, res) => {
    let raw = '';
    for await (const chunk of req) raw += chunk;
    const { id, method, params } = JSON.parse(raw);
    state.methods.push(method);
    res.setHeader('content-type', 'application/json');
    try {
      if (state.before) await state.before(method, params);
      const result = await rpc(method, params);
      if (method === 'eth_sendTransaction') state.sent.push({ tx: params[0], hash: result });
      const value = state.after ? state.after(method, result, params) : result;
      res.end(JSON.stringify({ jsonrpc: '2.0', id, result: value }));
    } catch {
      res.writeHead(503).end();
    }
  }).listen(0, '127.0.0.1');
  await once(server, 'listening');
  state.port = String(server.address().port);
  state.stop = () => new Promise(resolve => server.close(resolve));
  return state;
}

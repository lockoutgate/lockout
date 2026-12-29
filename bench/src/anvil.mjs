import { spawn } from 'node:child_process';
import { mkdtempSync, rmSync, existsSync } from 'node:fs';
import { createConnection } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as pause } from 'node:timers/promises';
import assert from 'node:assert/strict';

export const GENESIS = 1797499600;
export const actors = {
  owner: '0x1000000000000000000000000000000000000001',
  agent: '0x2000000000000000000000000000000000000002',
};
export const hex = n => '0x' + BigInt(n).toString(16);
const funding = hex(10n ** 21n);
const flags = [
  '--host', '127.0.0.1', '--port', '0', '--chain-id', '4663', '--hardfork', 'cancun',
  '--accounts', '0', '--balance', '0', '--timestamp', String(GENESIS), '--no-mining',
  '--gas-limit', '30000000', '--block-base-fee-per-gas', '0', '--gas-price', '1',
  '--disable-default-create2-deployer', '--no-cors', '--quiet',
];

export function chainInfo(client) {
  assert.match(client, /^anvil\/v[0-9]+\.[0-9]+\.[0-9]+[a-zA-Z0-9.-]*$/);
  return { client, chainId: 4663, genesis: GENESIS, actors, funding, flags };
}

// No URL, port lookup or connection to a pre-existing node. The socket is private
// to this child. The TCP listener is loopback-only and receives no requests here.
function transport(socket) {
  let seq = 0, buffer = '';
  const pending = new Map();
  const fail = () => {
    for (const { reject } of pending.values()) reject(new Error('Local node disconnected'));
    pending.clear();
  };
  socket.setEncoding('utf8');
  socket.on('error', fail).on('close', fail);
  socket.on('data', chunk => {
    buffer += chunk;
    for (let i; (i = buffer.indexOf('\n')) >= 0;) {
      const row = buffer.slice(0, i);
      buffer = buffer.slice(i + 1);
      if (!row) continue;
      const { id, result, error } = JSON.parse(row);
      const job = pending.get(id);
      if (!job) return socket.destroy();
      pending.delete(id);
      if (error) job.reject(Object.assign(new Error(job.method + ' failed (' + error.code + ')'), { data: error.data }));
      else job.resolve(result);
    }
  });
  // Idle time belongs to the strategy. A slow local decision has no pending RPC.
  socket.setTimeout(30000, () => { if (pending.size) socket.destroy(); });
  return (method, ...params) => new Promise((resolve, reject) => {
    if (socket.destroyed) return reject(new Error('Local node closed'));
    const id = ++seq;
    pending.set(id, { method, resolve, reject });
    socket.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n');
  });
}

export async function withAnvil(task) {
  const dir = mkdtempSync(join(tmpdir(), 'bench-'));
  const ipc = join(dir, 'node.sock');
  const child = spawn('anvil', [...flags, '--ipc', ipc], {
    cwd: dir, env: { HOME: dir, TMPDIR: dir, PATH: process.env.PATH }, stdio: 'ignore',
  });
  let socket, closed = false;
  const exit = new Promise(resolve => {
    child.once('error', () => { closed = true; resolve(); });
    child.once('exit', () => { closed = true; resolve(); });
  });
  const kill = () => { if (!closed) child.kill('SIGKILL'); };
  const handlers = ['SIGTERM', 'SIGINT', 'SIGHUP'].map(signal => {
    const stop = () => {
      kill();
      rmSync(dir, { force: true, recursive: true });
      process.exit(signal === 'SIGINT' ? 130 : 1);
    };
    process.once(signal, stop);
    return [signal, stop];
  });
  process.once('exit', kill);
  try {
    for (let i = 0; i < 500 && !closed && !existsSync(ipc); i++) await pause(20);
    assert(!closed && existsSync(ipc), 'Cannot start local Anvil with a private socket');
    socket = createConnection(ipc);
    const rpc = transport(socket);
    const client = await rpc('web3_clientVersion');
    assert.match(client, /anvil/i);
    assert.equal(Number(await rpc('eth_chainId')), 4663);
    assert.deepEqual(await rpc('eth_accounts'), []);
    assert.equal(await rpc('anvil_getAutomine'), false);
    const start = await rpc('eth_getBlockByNumber', 'latest', false);
    assert.equal(Number(start.timestamp), GENESIS);
    assert.equal(Number(start.number), 0);
    for (const address of Object.values(actors)) {
      await rpc('anvil_setBalance', address, funding);
      await rpc('anvil_impersonateAccount', address);
      assert.equal(await rpc('eth_getBalance', address, 'latest'), funding);
    }
    return await task(rpc, chainInfo(client));
  } finally {
    socket?.destroy();
    if (!closed) child.kill('SIGTERM');
    const timer = setTimeout(kill, 1500);
    await exit;
    clearTimeout(timer);
    process.removeListener('exit', kill);
    for (const [signal, stop] of handlers) process.removeListener(signal, stop);
    rmSync(dir, { force: true, recursive: true });
  }
}

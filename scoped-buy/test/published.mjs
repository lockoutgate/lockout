// Replay only the historical deployment fields. The node serves all contract reads and test transactions.
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { createServer } from 'node:http';
import { numberToHex } from 'viem';
import { MAINNET, artifact } from '../lib/chain.mjs';
import { mainnet } from '../lib/mainnet.mjs';
import { setup } from './chain.mjs';

export async function published(deployments = []) {
  const { address, blockHash, blockNumber, transactionHash, transactionIndex, genesis } = MAINNET;
  const input = artifact('ScopedBuyDelegate').bytecode.object;
  const s = await setup(deployments);
  const height = numberToHex(Number(blockNumber) + 1);
  function replay(method, params) {
    if (method === 'eth_getBlockByNumber') {
      if (params[0] === '0x0') return { number: '0x0', hash: genesis, timestamp: '0x0' };
      if (params[0] === blockNumber) {
        const transactions = [];
        transactions[Number(transactionIndex)] = transactionHash;
        return { number: blockNumber, hash: blockHash, timestamp: numberToHex(1797961296), transactions };
      }
    }
    if (params[0] === transactionHash) {
      const common = { transactionIndex, blockNumber, blockHash, to: null };
      if (method === 'eth_getTransactionByHash') return { ...common, hash: transactionHash, value: '0x0', chainId: '0x1237', input };
      if (method === 'eth_getTransactionReceipt') return { ...common, transactionHash, status: '0x1', contractAddress: address };
    }
    if (method === 'eth_getLogs') {
      if (Number(params[0].toBlock) < Number(height)) return [];
      if (Number(params[0].fromBlock) < Number(height)) params[0].fromBlock = height;
    }
  }
  const methods = new Set();
  async function reader(method, params = []) {
    methods.add(method);
    assert.ok(['eth_chainId', 'eth_getBlockByNumber', 'eth_getCode', 'eth_getTransactionByHash',
      'eth_getTransactionReceipt', 'eth_getTransactionCount', 'eth_call'].includes(method));
    return replay(method, params) ?? s.rpc(method, params);
  }
  async function external(args, home) {
    const buy = list => mainnet(reader, list, home);
    const intent = await buy(['preview', ...args]);
    const prepared = await buy(['prepare', ...args, '--confirm', intent.confirmation]);
    const { chainId, ...tx } = prepared.transaction;
    assert.equal(chainId, 4663);
    assert.equal(tx.to, s.target);
    assert.equal(tx.from, s.executor);
    const hash = await s.rpc('eth_sendTransaction', [{ ...tx, gas: numberToHex(3_000_000) }]);
    return buy(['check', args[0], args[1], hash]);
  }
  let server;
  async function relay() {
    // Serve both EIP-1193 and the site's batch reads over loopback, including ordinary JSON-RPC errors.
    const forward = async req => {
      assert.match(req.method, /^eth_/);
      const result = replay(req.method, req.params || []);
      if (result !== undefined) return { jsonrpc: '2.0', id: req.id, result };
      const res = await fetch('http://127.0.0.1:' + s.port, { method: 'POST', redirect: 'error',
        headers: { 'content-type': 'application/json' }, body: JSON.stringify(req) });
      return res.json();
    };
    server = createServer(async (req, res) => {
      res.setHeader('Access-Control-Allow-Origin', '*');
      res.setHeader('Access-Control-Allow-Headers', 'content-type');
      res.setHeader('Access-Control-Allow-Methods', 'POST');
      if (req.method === 'OPTIONS') return res.writeHead(204).end();
      try {
        let body = '';
        for await (const part of req) body += part;
        const calls = JSON.parse(body);
        const replies = Array.isArray(calls) ? await Promise.all(calls.map(forward)) : await forward(calls);
        res.setHeader('Content-Type', 'application/json');
        res.end(JSON.stringify(replies));
      } catch {
        res.writeHead(503).end();
      }
    }).listen(0, '127.0.0.1');
    await once(server, 'listening');
    return 'http://127.0.0.1:' + server.address().port;
  }
  return { ...s, reader, methods, external, relay, async stop() {
    if (server) await new Promise(resolve => server.close(resolve));
    await s.stop();
  } };
}

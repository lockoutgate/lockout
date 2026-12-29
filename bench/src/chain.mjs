import assert from 'node:assert/strict';
import { actors, GENESIS, hex } from './anvil.mjs';
import { calldata, codeHash, decodeLog, receiptProof, ref, returned, word } from './abi.mjs';
import { runtime } from './compile.mjs';

export const BOND = '1000000000000000000';
export const CASH = '1000000000';
export const unknown = '0x3000000000000000000000000000000000000003';
const names = {
  cash: 'Token', bond: 'Token', stock: 'Token', plain: 'Token', feed: 'Feed',
  directory: 'Directory', pool: 'Pool', plainPool: 'Pool', implementation: 'LockoutAccountV2',
  factory: 'LockoutFactoryV2', lens: 'LockoutLensV2', account: 'LockoutAccountV2',
};
const gas = hex(15000000);
const hashPattern = /^0x[0-9a-f]{64}$/;

// Replay consumes observations in the same order, without opening a socket or
// loading user code. All calldata, decoding and invariants run in both modes.
export class Chain {
  constructor(build, rpc, replay) {
    this.build = build;
    this.rpc = rpc;
    this.replay = replay;
    this.tape = [];
    this.at = {};
    this.clock = { number: 0, timestamp: GENESIS };
  }

  async take(kind, sample) {
    let value;
    if (this.replay) {
      const row = this.replay[this.tape.length];
      assert(row && row.kind === kind, 'Missing or out-of-order evidence for ' + kind);
      value = row.value;
    } else value = await sample();
    assert(value !== undefined, 'No observation for ' + kind);
    this.tape.push({ kind, value });
    return value;
  }

  async isolated(task) {
    const before = this.clock;
    const snap = this.rpc && await this.rpc('evm_snapshot');
    try {
      return await task();
    } finally {
      if (this.rpc) assert.equal(await this.rpc('evm_revert', snap), true, 'Snapshot failed');
      this.clock = before;
    }
  }

  artifact(key) {
    return this.build.artifacts[names[key]];
  }

  call(key, method, args = []) {
    const data = calldata(this.artifact(key), method, args);
    return this.rpc('eth_call', { from: actors.owner, to: this.at[key], data, gas }, 'latest');
  }

  async read(kind, specs) {
    const values = await this.take(kind, () => Promise.all(Object.values(specs).map(spec => this.call(...spec))));
    assert.equal(values.length, Object.keys(specs).length);
    return Object.fromEntries(Object.entries(specs).map(([field, [key, method]], i) =>
      [field, returned(this.artifact(key), method, values[i])]));
  }

  async preview(method, caller, args) {
    const fn = method === 'buy' ? 'previewBuy' : 'previewSell';
    const raw = await this.take(fn, () => this.call('lens', fn, [this.at.account, actors[caller], ...args]));
    const out = returned(this.artifact('lens'), fn, raw);
    const verdict = ['PASS', 'REVERT', 'HALT_LATCHED'][out.verdict];
    assert(verdict);
    return { ...out, verdict, gateIndex: Number(out.gateIndex), raw };
  }

  async mine(timestamp, txHash) {
    await this.rpc('evm_setNextBlockTimestamp', timestamp);
    await this.rpc('evm_mine');
    const block = await this.rpc('eth_getBlockByNumber', 'latest', false);
    assert.deepEqual(block.transactions, txHash ? [txHash] : []);
    return { number: Number(block.number), timestamp: Number(block.timestamp), hash: block.hash,
      parent: block.parentHash, receiptsRoot: block.receiptsRoot };
  }

  advance(block, timestamp) {
    assert.equal(block.number, this.clock.number + 1);
    assert.equal(block.timestamp, timestamp);
    assert(timestamp > this.clock.timestamp);
    if (this.clock.hash) assert.equal(block.parent, this.clock.hash, 'Discontinuous block chain');
    assert.match(block.hash, hashPattern);
    this.clock = block;
  }

  async waitUntil(timestamp) {
    const block = await this.take('clock', () => this.mine(timestamp));
    this.advance(block, timestamp);
  }

  async tx(key, method, args = [], caller = 'owner', timestamp = this.clock.timestamp + 1) {
    const from = actors[caller];
    assert(from, 'Unknown actor');
    const to = this.at[key] ?? null;
    const artifact = this.artifact(key);
    const data = calldata(artifact, method, args, to ? 'function' : 'constructor');
    const kind = key + '.' + (method ?? 'deploy');
    const observation = this.tape.length;
    const tx = await this.take(kind, async () => {
      const hash = await this.rpc('eth_sendTransaction', { from, ...(to && { to }), data, gas, gasPrice: '0x1' });
      const block = await this.mine(timestamp, hash);
      const [receipt, mined] = await Promise.all([
        this.rpc('eth_getTransactionReceipt', hash), this.rpc('eth_getTransactionByHash', hash),
      ]);
      assert.equal(mined.hash, hash);
      assert.equal(mined.blockHash, block.hash);
      assert.equal(mined.from, from);
      assert.equal(mined.to, to);
      assert.equal(mined.input, data);
      let output = '0x', reverted = false;
      if (to) {
        const trace = await this.rpc('debug_traceTransaction', hash, {
          tracer: 'callTracer', tracerConfig: { onlyTopCall: true },
        });
        assert.equal(trace.from, from);
        assert.equal(trace.to, to);
        assert.equal(trace.input, data);
        output = trace.output ?? '0x';
        reverted = Boolean(trace.error);
      }
      return { hash, inputHash: codeHash(mined.input), block, receipt, output, reverted };
    });
    const { hash, block, receipt, output, reverted } = tx;
    this.advance(block, timestamp);
    assert.equal(tx.inputHash, codeHash(data), 'Transaction input differs');
    assert.match(hash, hashPattern);
    assert.equal(receipt.transactionHash, hash);
    assert.equal(receipt.from, from);
    assert.equal(receipt.to, to);
    assert.equal(receipt.status, reverted ? '0x0' : '0x1');
    assert.equal(receipt.blockHash, block.hash);
    if (receipt.blockTimestamp != null) assert.equal(Number(receipt.blockTimestamp), timestamp);
    assert.equal(Number(receipt.blockNumber), block.number);
    assert.equal(Number(receipt.transactionIndex), 0);
    assert.equal(receipt.gasUsed, receipt.cumulativeGasUsed);
    const proof = receiptProof(receipt);
    assert.equal(proof.receiptsRoot, block.receiptsRoot, 'Receipt does not match the block');
    if (reverted) assert.deepEqual(receipt.logs, [], 'Reverted call emitted logs');
    if (!to) {
      assert.match(receipt.contractAddress, /^0x[0-9a-f]{40}$/);
      this.at[key] = receipt.contractAddress;
    }
    const events = receipt.logs.map((log, index) => {
      assert.equal(log.blockHash, block.hash);
      assert.equal(log.blockNumber, receipt.blockNumber);
      assert.equal(log.transactionHash, hash);
      assert.equal(Number(log.transactionIndex), 0);
      assert.equal(Number(log.logIndex), index);
      assert(!log.removed);
      const emitter = Object.keys(this.at).find(k => this.at[k] === log.address);
      assert(emitter, 'Unrecognized emitter');
      return { emitter, ...decodeLog(this.artifact(emitter), log) };
    });
    const result = { observation, kind, args, caller, hash, ...proof, number: block.number, timestamp,
      blockHash: block.hash, status: reverted ? 'revert' : 'success', output, events };
    if (key !== 'account' || !['buy', 'sell'].includes(method)) {
      assert(!reverted, 'Unexpected revert in ' + kind + ' ' + output.slice(0, 10));
    }
    return result;
  }

  async checkCode(key, immutable = {}) {
    const name = names[key];
    const { code, patched } = key === 'account' ? {
      code: '0x363d3d373d3d3d363d73' + this.at.implementation.slice(2) + '5af43d82803e903d91602b57fd5bf3',
      patched: { implementation: this.at.implementation },
    } : runtime(this.build, name, immutable);
    const observed = await this.take(key + '.runtimeCode', async () => {
      const actual = await this.rpc('eth_getCode', this.at[key], 'latest');
      assert.equal(actual, code, 'Runtime mismatch for ' + key);
      return codeHash(actual);
    });
    assert.equal(observed, codeHash(code));
    return { address: this.at[key], bytes: (code.length - 2) / 2, hash: observed, patched };
  }

  // This method is called only inside the independent gate 4 snapshot.
  async clearHalt() {
    const layout = this.artifact('account').storageLayout;
    const { slot, offset, type } = layout.storage.find(x => x.label === 'halted');
    assert.equal(layout.types[type].label, 'bool');
    assert.equal(layout.types[type].numberOfBytes, '1');
    const mask = 1n << BigInt(8 * offset);
    const before = await this.take('gate4.before', () => this.rpc('eth_getStorageAt', this.at.account, hex(slot), 'latest'));
    assert.equal((BigInt(before) / mask) & 255n, 1n);
    const target = '0x' + word(BigInt(before) ^ mask);
    const after = await this.take('gate4.after', async () => {
      await this.rpc('anvil_setStorageAt', this.at.account, '0x' + word(slot), target);
      return this.rpc('eth_getStorageAt', this.at.account, hex(slot), 'latest');
    });
    assert.equal(after, target);
    return { field: 'halted', slot, offset, before, after, clone: await this.checkCode('account'),
      implementation: await this.checkCode('implementation') };
  }
}

export async function deploy(chain) {
  const at = chain.at, txs = [], code = {};
  async function send(...args) {
    const tx = await chain.tx(...args);
    txs.push(tx);
    return tx;
  }
  async function create(key, args, immutable) {
    await send(key, undefined, args);
    code[key] = await chain.checkCode(key, immutable);
  }
  await create('cash', [6, '1000000000000']);
  for (const token of ['bond', 'stock', 'plain']) await create(token, [18, '1000000000000000000000000']);
  await create('feed', []);
  await create('directory', []);
  await create('pool', [at.cash, at.stock, at.directory]);
  await create('plainPool', [at.cash, at.plain, at.directory]);
  await create('implementation', []);
  const immutables = { usdg: at.cash, registry: at.directory, accountImplementation: at.implementation,
    uniV3Factory: at.directory, metadexFactory: at.directory, poolManager: at.directory };
  await create('factory', Object.values(immutables), immutables);
  await create('lens', [at.factory], { factory: at.factory });
  await send('factory', 'setToken', [at.bond, BOND]);
  for (const [stock, pool] of [['stock', 'pool'], ['plain', 'plainPool']]) {
    await send('directory', 'register', [at[pool]]);
    await send('factory', 'listAsset', [at[stock], stock === 'stock' ? at.feed : '0x' + '0'.repeat(40)]);
    await send('factory', 'listPool', [at[stock], 0, ref(at[pool])]);
    await send(stock, 'transfer', [at[pool], '1000000000000000000000']);
    await send('cash', 'transfer', [at[pool], '100000000000']);
  }
  const created = await send('factory', 'createAccount', [actors.agent]);
  const [{ name, args }] = created.events;
  assert.equal(name, 'AccountCreated');
  assert.equal(args.owner, actors.owner);
  assert.equal(args.agent, actors.agent);
  at.account = args.account;
  code.account = await chain.checkCode('account');
  const links = await chain.read('links', {
    registered: ['factory', 'isAccount', [at.account]], implementation: ['factory', 'accountImplementation'],
    owner: ['account', 'owner'], agent: ['account', 'agent'], factory: ['account', 'factory'], lensFactory: ['lens', 'factory'],
    rate: ['factory', 'minBondPerDay'],
  });
  assert.deepEqual(links, { registered: true, implementation: at.implementation, ...actors,
    factory: at.factory, lensFactory: at.factory, rate: BOND });
  await send('cash', 'approve', [at.account, CASH]);
  await send('account', 'depositUsdg', [CASH]);
  await send('bond', 'approve', [at.account, String(2n * BigInt(BOND))]);
  return { code, links, txs };
}

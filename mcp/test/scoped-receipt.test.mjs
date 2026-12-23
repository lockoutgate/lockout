import assert from 'node:assert/strict';
import test from 'node:test';
import { encodeAbiParameters, encodeEventTopics, numberToHex } from 'viem';
import { configuration } from '../dist/config.js';
import { Chain } from '../dist/contracts.js';
import { previewGrant } from '../dist/tools/scoped.js';
import { evidence, inspect } from '../dist/tools/scoped-receipt.js';
import { abi, accountAbi, account, delegate, executor, fixture, head, owner, sample, selection, session, word } from './fixtures/scoped.mjs';

const txHash = word(85);
const blockHash = word(76);
const blockNumber = numberToHex(BigInt(head.number) + 1n);
const inclusion = { transactionIndex: '0x1', blockHash, blockNumber };
const order = { ...selection, stock: sample().terms.candidates[2].stock, minSharesOut: '1000000000000000002',
  poolRef: word(6), account, executor, usdgIn: '10000001' };
const shares = 1000000000000000009n;
function log(eventName, fields = {}) {
  const use = eventName === 'GrantConsumed';
  const contract = use ? abi : accountAbi;
  const args = { sessionId: session, executor, account, grantId: selection.grantId, choice: 2, sharesOut: shares,
    stock: order.stock, caller: delegate, usdgPaid: 9900000n, poolRef: order.poolRef,
    reasonCode: 2, realizedPnlUsdg: 0n, unrealizedLossUsdg: 10000000n, oldCost: 2n, newCost: 4n, ...fields };
  const nonIndexed = contract.find(item => item.name === eventName).inputs.filter(i => !i.indexed);
  return { ...inclusion, address: use ? delegate : account, transactionHash: txHash, removed: false,
    topics: encodeEventTopics({ abi: contract, eventName, args }),
    data: encodeAbiParameters(nonIndexed, nonIndexed.map(i => args[i.name])) };
}
const fill = changes => log('BuyExecuted', changes);
const use = changes => log('GrantConsumed', changes);
const halt = changes => log('LockoutTriggered', changes);
const mark = changes => log('CostRebased', changes);
const rc = (...logs) => ({ ...inclusion, from: executor, to: delegate, status: '0x1', transactionHash: txHash,
  logs: logs.map((row, i) => ({ ...row, logIndex: numberToHex(3 + i) })) });

test('rebase, fill and latch are separate from a zero-share consumption', () => {
  for (const events of [[fill(), use()], [mark(), fill(), use()], [fill(), halt({ reasonCode: 4 }), use()]]) {
    const row = evidence(rc(...events), order);
    assert.deepEqual([row.outcome, row.executed, row.consumed, row.sharesOut, row.usdgPaid, row.gateIndex],
      ['EXECUTED', true, true, String(shares), '9900000', null]);
  }
  const both = evidence(rc(mark(), fill(), halt({ reasonCode: 4 }), use()), order);
  assert.deepEqual([both.halted, both.reasonCode, both.rebased.length], [true, 4, 1]);
  const zero = evidence(rc(mark(), halt(), use({ sharesOut: 0n })), order);
  assert.deepEqual([zero.outcome, zero.executed, zero.halted, zero.consumed, zero.gateIndex, zero.usdgPaid],
    ['HALT_LATCHED', false, true, true, 5, '0']);
});

test('missing, duplicated, misordered and forged grant or account events cannot establish a fill', () => {
  for (const logs of [[], [fill()], [use()], [halt(), use()], [use(), fill()], [fill(), use(), halt()],
    [fill(), fill(), use()], [fill(), use(), use()], [mark(), mark(), fill(), use()], [fill(), mark(), use()],
    [halt(), fill(), use()], [fill(), halt(), halt(), use()], [fill(), halt({ reasonCode: 5 }), use()],
    [halt({ reasonCode: 4 }), use({ sharesOut: 0n })], [fill(), use({ sharesOut: 0n })],
    ...[{ sessionId: 2n }, { caller: owner }, { stock: owner }, { poolRef: word(33) }, { usdgPaid: 10000002n },
      { sharesOut: 0n }, { sharesOut: 1n }].map(c => [fill(c), use()]),
    ...[{ sessionId: 2n }, { account: owner }, { executor: owner }, { grantId: word(16) }, { sharesOut: shares + 1n },
      { choice: 0 }].map(c => [fill(), use(c)]),
    [{ ...fill(), address: owner }, fill(), use()], [fill(), { ...use(), address: account }],
    [{ ...fill(), topics: [...fill().topics, word(1)] }, use()], [fill(), { ...use(), data: use().data + '00' }]]) {
    assert.throws(() => evidence(rc(...logs), order));
  }
  for (const change of [{ removed: true }, { logIndex: '0x3' }, { logIndex: '0x6' }, { blockHash: word(1) },
    { address: owner }, { transactionHash: word(66) }, { transactionIndex: '0x2' }, { blockNumber: '0x4' }]) {
    const receipt = rc(fill(), use());
    Object.assign(receipt.logs[1], change);
    assert.throws(() => evidence(receipt, order));
  }
});

async function emitted() {
  const state = fixture();
  const chain = new Chain(configuration({ LOCKOUT_ACCOUNT: account }));
  chain.rpc.request = state.request;
  const preview = await previewGrant(chain, selection);
  const nonce = '0x2';
  const tx = { ...inclusion, from: executor, to: delegate, hash: txHash, chainId: '0x1237', nonce,
    value: '0x0', input: preview.call.data };
  const receipt = rc(fill(), use());
  Object.assign(state.head, { hash: blockHash, number: blockNumber, transactions: [word(60), txHash] });
  Object.assign(state.grant, { consumed: true, choice: 2, sharesOut: shares });
  chain.rpc.request = async (method, params) => method === 'eth_getTransactionByHash' ? tx : state.request(method, params);
  const check = () => inspect(chain, preview, nonce, txHash, receipt);
  return { state, tx, receipt, check };
}

test('receipt needs a matching transaction, inclusion, block hash, owner and consumed grant', async () => {
  const { state, check, tx, receipt } = await emitted();
  const initial = await check();
  assert(initial.executed && initial.confirmed && !initial.simulated && initial.consumed);
  for (const [object, edits] of [
    [tx, { hash: word(0), chainId: '0x1', value: '0x1', input: '0x', nonce: '0x0' }],
    ...[tx, receipt].map(row => [row, { from: owner, to: account, transactionIndex: '0x0',
      blockHash: word(0), blockNumber: head.number }]),
    [receipt, { transactionHash: word(71), status: '0x0', logs: [] }],
    [state.head, { transactions: [txHash, word(1)] }],
    [state.account, { owner: executor, halted: true }],
    [state.grant, { choice: 1, consumed: false, sharesOut: shares + 1n, revision: 5n }],
    [state, { changed: { hash: word(1) }, code: '0x' }],
  ]) for (const [field, value] of Object.entries(edits)) {
    const saved = object[field];
    object[field] = value;
    await assert.rejects(check(), field);
    object[field] = saved;
  }
  state.changed = undefined;
  receipt.status = '0x0';
  receipt.logs = [];
  Object.assign(state.grant, { consumed: false, choice: 0, sharesOut: 0n });
  const result = await check();
  assert.deepEqual([result.outcome, result.executed, result.consumed, result.confirmed, result.txStatus],
    ['REVERTED', false, false, true, 0]);
});

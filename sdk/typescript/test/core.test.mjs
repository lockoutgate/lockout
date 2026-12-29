import assert from 'node:assert/strict';
import test from 'node:test';
import { getAddress, zeroAddress, zeroHash } from 'viem';
import { Lockout, LockoutError, CHAIN_ID, FACTORY, LENS, DELEGATE } from 'lockout-sdk';
import { buyErrors } from '../dist/abi.js';
import { decimal, quantity } from '../dist/checks.js';
import { buyInput } from '../dist/read.js';
import { selection, session, orderData } from '../dist/grant.js';
import { parseJson } from '../dist/rpc.js';

const account = getAddress('0x' + '1'.repeat(40));
const grantId = '0x' + 'a'.repeat(64);
const input = { ticker: 'Ab.C', usdgIn: '1000000', minSharesOut: '1' };
const rejected = e => e instanceof LockoutError && !e.cause;
const client = () => new Lockout({ account, localPort: 8545 });

test('Only a developer can bind a v2 account and a local port', () => {
  assert.equal(CHAIN_ID, 4663);
  assert.equal(client().executionEnabled, false);
  for (const bad of [FACTORY, LENS, DELEGATE, zeroAddress, 'owner', {}, null]) {
    assert.throws(() => new Lockout({ account: bad }), rejected);
  }
  for (const localPort of ['8545', false, null, 0, 1.5, 65_536]) {
    assert.throws(() => new Lockout({ account, localPort }), rejected);
  }
  for (const extra of [{ rpc: 'remote' }, { executor: 1 }, { account, keyFile: 'x' }, { data: '0x' }]) {
    assert.throws(() => new Lockout({ account, ...extra }), rejected);
  }
});

test('Raw integer strings preserve the uint64 and uint256 boundaries', () => {
  for (const bits of [64, 256]) {
    const n = 1n << BigInt(bits);
    assert.equal(decimal(String(n - 1n), bits), n - 1n);
    assert.throws(() => decimal(String(n), bits), rejected);
  }
  assert.equal(session({ sessionId: null }), undefined);
  for (const x of ['0', '01', ' 1', '1\n', '1.0', '1e6', '０', -1, 0, true, '18446744073709551616']) {
    assert.throws(() => session({ sessionId: x }), rejected);
  }
  for (const raw of ['0x00', '0x01', '-1', 1, '0x' + 'f'.repeat(65)]) {
    assert.throws(() => quantity(raw), rejected);
  }
});

test('Only ASCII tickers and explicit raw amounts reach the listing lookup', () => {
  assert.equal(buyInput(input).symbol, 'AB.C');
  for (const ticker of ['0xabc', '0XAA', account, ' ABC', 'AB C', 'AB\n', 'ＡBC', 'AА', 'A'.repeat(33)]) {
    assert.throws(() => buyInput({ ...input, ticker }), rejected);
  }
  for (const amount of [null, 1, false, 1.5, '1.', '01', '1e-6', '-0']) {
    assert.throws(() => buyInput({ ...input, usdgIn: amount }), rejected);
    assert.throws(() => buyInput({ ...input, minSharesOut: amount }), rejected);
  }
  assert.equal(buyErrors.length - 1, 21);
  assert.deepEqual(buyErrors[5], ['MarkUnavailable', 'UnpricedHolding']);
});

test('A choice is an index into a specific grant', () => {
  const valid = { sessionId: '18446744073709551615', grantId, choice: '2' };
  assert.equal(orderData(account, valid).length, 2 + 132 * 2);
  for (const v of [{ choice: 1 }, { choice: '3' }, { choice: ' 1' }, { choice: null }, { grantId: zeroHash },
    { account }, { stock: account }, { usdgIn: '1' }, { poolRef: grantId }, { data: '0x' }]) {
    assert.throws(() => selection({ ...valid, ...v }), rejected);
  }
  assert.throws(() => parseJson('{"choice":"0","\\u0063hoice":"1"}'), rejected);
  assert.deepEqual(parseJson('[{"choice":"0"},{"choice":"1"}]'), [{ choice: '0' }, { choice: '1' }]);
});

test('A read-only client rejects sends and foreign fields before any RPC', async () => {
  const c = client();
  await assert.rejects(c.executeScopedBuy({ previewId: 'unused' }), { code: 'DISABLED' });
  await assert.rejects(c.confirmScopedBuy({ txHash: grantId }), { code: 'DISABLED' });
  await assert.rejects(c.markets({ account }), rejected);
  await assert.rejects(c.accountState(account), rejected);
  await assert.rejects(c.previewBuy({ ...input, data: '0x' }), rejected);
  await assert.rejects(c.scopedBuyStatus({ owner: account }), rejected);
});

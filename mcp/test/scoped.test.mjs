import assert from 'node:assert/strict';
import test from 'node:test';
import { keccak256, numberToHex, zeroAddress, zeroHash } from 'viem';
import { Chain } from '../dist/contracts.js';
import { configuration } from '../dist/config.js';
import { RpcError } from '../dist/rpc.js';
import { checkGrant, CODE_HASH, DEPLOYED_AT, previewGrant, scopedStatus } from '../dist/tools/scoped.js';
import { account, delegate, empty, executor, fixture, idFor, owner, runtime, sample, selection, session, word } from './fixtures/scoped.mjs';

function market() {
  const state = fixture();
  const chain = new Chain(configuration({ LOCKOUT_ACCOUNT: account }));
  chain.rpc.request = state.request;
  return { state, status: id => scopedStatus(chain, id), preview: (change = {}) => previewGrant(chain, { ...selection, ...change }) };
}

test('official code, session above 2^53, raw amounts and zero-based choices are exact', async () => {
  assert.equal(keccak256(runtime), CODE_HASH);
  assert.equal(DEPLOYED_AT, 144273818n);
  const { state, status, preview } = market();
  const row = await status();
  assert.equal(row.sessionId, String(session));
  assert.equal(row.session, 'current');
  assert.equal(row.state, 'CONFIGURED');
  assert(row.sealed && row.available && !row.consumed);
  assert.equal(row.agent, delegate);
  assert.equal(row.usdgIn, '10000001');
  assert.deepEqual(row.candidates.map(c => c.minSharesOut), ['1000000000000000000', '1000000000000000001', '1000000000000000002']);
  for (const choice of [0, 1, 2]) {
    const { call, prediction: p } = await preview({ choice });
    assert.equal(state.choice, choice);
    assert.deepEqual([call.from, call.to, call.value], [executor, delegate, '0x0']);
    assert.equal(p.stock, row.candidates[choice].stock);
    assert.deepEqual([p.outcome, p.expectedSharesOut, p.wouldConsume, p.executed, p.consumed, p.simulated],
      ['BUY', String(state.output), true, false, false, true]);
  }
  assert(state.calls.every(c => ['eth_getCode', 'eth_chainId', 'eth_call', 'eth_getBlockByNumber', 'eth_getLogs'].includes(c.method)));
});

test('missing, cancelled, reconfigured and historical grants do not inherit an active bell or agent', async () => {
  const { state, status, preview } = market();
  Object.assign(state.account, { sessionId: session - 1n, sealed_: false, unlockAt: 1800n });
  state.grant = empty();
  const none = await status();
  assert.deepEqual([none.session, none.sessionId, none.state, none.executor, none.grantId, none.choice, none.revision,
    none.available, none.unlockAt, none.cancelled], ['next', String(session), 'NONE', null, null, null, '0', false, null, false]);
  state.grant = sample();
  const unsealed = await status();
  assert.equal(unsealed.reason, 'NOT_SEALED');
  assert.equal(unsealed.accountState.unlockAt, '1800');
  state.grant.cancelled = true;
  await assert.rejects(status(), /Grant ID/);
  state.grant.revision++;
  const cancelled = await status();
  assert.deepEqual([cancelled.state, cancelled.grantId, cancelled.revision, cancelled.available],
    ['CANCELLED', selection.grantId, '4', false]);
  state.grant.cancelled = false;
  state.grant.revision++;
  state.grant.id = idFor(state.grant);
  Object.assign(state.account, { sessionId: session, sealed_: true, unlockAt: 4000n });
  await assert.rejects(preview(), /changed/);
  assert.equal((await preview({ grantId: state.grant.id })).prediction.outcome, 'BUY');
  Object.assign(state.grant, { consumed: true, choice: 1, sharesOut: state.output });
  Object.assign(state.account, { sessionId: session + 1n, halted: true, agent: zeroAddress });
  const old = await status(String(session));
  assert.deepEqual([old.session, old.state, old.choice, old.sharesOut, old.released, old.sealed, old.unlockAt,
    old.halted, old.agent, old.accountState.halted, old.accountState.agent],
    ['past', 'CONSUMED', 1, String(state.output), true, false, null, null, null, true, zeroAddress]);
  await assert.rejects(preview({ grantId: state.grant.id }), /CONSUMED/);
});

test('One buy refuses conflicting identities, wrong block, truncated or noncanonical ABI and missing listings', async () => {
  for (const change of [{ code: '0x' }, { code: runtime.slice(0, -2) + 'ab' }, { chain: '0x1' },
    { registered: false }, { factory: owner }, { owner: executor }, { lens: delegate },
    { listed: false }, { poolStock: owner }, { changed: { hash: word(55) } },
    { changed: { timestamp: '0x7d1' } }, { changed: { number: '0x23' } },
    { poison: { grant: word(0) } }, { poison: { owner: word(1) + word(1).slice(2) } },
    { poison: { consumed: '0x' }, code: '0x10' }, { poison: { halted: word(3) } },
    { poison: { sessionId: word(1n << 64n) } }, { poison: { executeBuy: '0x1' } }]) {
    const { state, preview } = market();
    Object.assign(state, change);
    await assert.rejects(preview());
  }
  const { state, status } = market();
  state.head.number = numberToHex(DEPLOYED_AT - 1n);
  await assert.rejects(status(), /predates/);
  const bad = market();
  bad.state.account.factory = owner;
  await assert.rejects(bad.status(), /factory/);
  const old = new Chain(configuration({ LOCKOUT_ACCOUNT: account, LOCKOUT_VERSION: 'v1' }));
  old.rpc.request = fixture().request;
  await assert.rejects(scopedStatus(old), /official v2/);
});

test('a remote height cannot create unbounded log queries or invent a session', async () => {
  const { state, status } = market();
  state.grant = empty();
  const far = await status('18446744073709551615');
  assert.deepEqual([far.session, far.state, far.available, far.agent, far.unlockAt], ['future', 'NONE', false, null, null]);
  state.grant = sample();
  state.grant.id = idFor(state.grant, session + 2n);
  await assert.rejects(status(String(session + 2n)), /Inconsistent/);
  state.account.agent = owner;
  await assert.rejects(status(), /account state/);
  state.account.agent = delegate;
  Object.assign(state.account, { sealed_: false, unlockAt: 0n });
  await assert.rejects(status(), /account state/);
  state.calls.length = 0;
  state.head.number = numberToHex(1n << 128n);
  await assert.rejects(status(), /read limit/);
  assert(!state.calls.some(c => c.method === 'eth_getLogs'));
  state.head.timestamp = numberToHex(1n << 64n);
  await assert.rejects(status(), /Block changed/);
});

test('grant terms, revision, owner, account, session and consumption must all agree', () => {
  for (const [a, o, n] of [[owner, account, session], [executor, owner, session], [account, executor, session],
    [account, owner, session + 1n]]) assert.throws(() => checkGrant(a, o, n, sample()));
  for (const modify of [
    ...[owner, account, delegate, zeroAddress].map(wrong => g => { g.terms.executor = wrong; }),
    g => { g.terms.usdgIn = 1n << 255n; }, g => { g.terms.usdgIn = 0n; }, g => { g.terms.expiresAt = 0n; },
    g => { g.terms.candidates = []; }, g => { g.terms.candidates.push(g.terms.candidates[1]); },
    g => { g.terms.candidates[1].stock = g.terms.candidates[0].stock; },
    g => { g.terms.candidates[0].poolRef = zeroHash; }, g => { g.terms.candidates[0].minSharesOut = 0n; },
    g => { g.terms.candidates[0].stock = zeroAddress; }, g => { g.choice = 2; }, g => { g.sharesOut = 1n; },
    g => { g.consumed = g.cancelled = true; }, g => { g.consumed = true; g.sharesOut = 1n; },
    g => { g.consumed = true; g.choice = 3; }, g => { g.revision = 0n; },
  ]) {
    const g = sample();
    modify(g);
    g.id = idFor(g);
    assert.throws(() => checkGrant(account, owner, session, g));
  }
  assert.throws(() => checkGrant(account, owner, session, { ...empty(), cancelled: true }));
});

test('exact deadlines, halted or broken session, agent revocation, bounds and stale IDs block the call', async () => {
  for (const [update, reason] of [[{ agent: zeroAddress }, 'WRONG_AGENT'], [{ halted: true }, 'HALTED'],
    [{ halted: true, sessionBroken: true }, 'SESSION_BROKEN'], [{ unlockAt: 2000n }, 'BELL_REACHED']]) {
    const { state, status, preview } = market();
    Object.assign(state.account, update);
    assert.equal((await status()).reason, reason);
    await assert.rejects(preview(), new RegExp(reason));
    assert.equal(state.choice, undefined);
  }
  const { state, status, preview } = market();
  state.head.timestamp = numberToHex(2999);
  assert((await status()).available);
  state.head.timestamp = numberToHex(3000);
  assert.equal((await status()).reason, 'EXPIRED');
  await assert.rejects(preview(), /EXPIRED/);
  for (const value of [0, '0', '01', '-1', '+1', '18446744073709551616', 12, 1n, '3.0', ' 1', null]) {
    await assert.rejects(status(value));
    await assert.rejects(preview({ sessionId: value }));
  }
  for (const choice of [false, null, '0', -1, 0.1, 3]) await assert.rejects(preview({ choice }));
  for (const grantId of [null, 'ab', zeroHash, word(4)]) await assert.rejects(preview({ grantId }));
  state.account.sessionId = (1n << 64n) - 1n;
  state.grant = empty();
  assert.equal((await status()).sessionId, '18446744073709551615');
  Object.assign(state.account, { sealed_: false, unlockAt: 2999n });
  await assert.rejects(status(), /uint64/);
});

test('a zero return would consume without filling, a revert rolls back, a failed read gives no verdict', async () => {
  const { state, preview } = market();
  state.output = 0n;
  const { prediction } = await preview();
  assert.deepEqual([prediction.outcome, prediction.gateIndex, prediction.expectedSharesOut, prediction.wouldConsume,
    prediction.simulated, prediction.executed, prediction.consumed], ['HALT_LATCHED', 5, '0', true, true, false, false]);
  assert.match(prediction.warning, /zero shares/);
  state.output = 1n;
  await assert.rejects(preview(), /minimum/);
  state.error = new RpcError(3, '0x');
  const revert = (await preview()).prediction;
  assert.deepEqual([revert.outcome, revert.simulated, revert.wouldConsume, revert.expectedSharesOut], ['REVERTED', true, false, null]);
  state.error = new RpcError(-32602);
  await assert.rejects(preview(), /RPC/);
  state.error = new RpcError(503);
  await assert.rejects(preview(), /RPC/);
});

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { readdirSync } from 'node:fs';
import { zeroAddress, zeroHash } from 'viem';
import { setup, SHARE, USD } from './chain.mjs';
import { cli, profile, save, transport } from './cli.mjs';
import { localRPC, verifyDeployment } from '../lib/chain.mjs';
import { evidence } from '../lib/receipt.mjs';
import { orderData } from '../lib/order.mjs';

test('local wallet, grant and v2 receipts', async t => {
  const s = await setup();
  t.after(s.stop);
  s.save();
  const home = profile('orders');
  assert.deepEqual(readdirSync(home), []);
  const relay = await transport(s.rpc);
  t.after(relay.stop);
  const buy = cli(relay.port, home);
  const saved = [];
  const { assets: [a, b, c], admin, owner, executor, target } = s;
  const args = (account, pick = '0') => [account, '1', executor, pick];
  const check = (account, ...tail) => buy(['check', account, '1', ...tail]);
  const preview = (account, pick) => buy(['preview', ...args(account, pick)]);
  const submit = (account, pick, digest) => buy(['submit', ...args(account, pick), '--confirm', digest]);
  const blocked = async promise => assert.equal((await promise).outcome, 'BLOCKED');
  async function complete(account, result) {
    if (result.outcome === 'UNCONFIRMED') result = await check(account);
    assert.ok(result.txHash);
    const rc = await s.rpc('eth_getTransactionReceipt', [result.txHash]);
    saved.push({ account, result, receipt: rc, sent: relay.sent.at(-1) });
    save(home, 'receipts.json', saved);
    return result;
  }

  await t.test('reject wrong node, pin, owner, executor, index and session before sending', async () => {
    for (const bad of [undefined, 'http://example.org', '1/path', '65536', '0']) {
      if (bad !== undefined) assert.throws(() => localRPC(bad));
    }
    await assert.rejects(verifyDeployment(s.rpc, { ...s.pin, codeHash: zeroHash }));
    await assert.rejects(verifyDeployment(s.rpc, { ...s.pin, address: s.other }));
    await assert.rejects(verifyDeployment(s.rpc, { ...s.pin, chainId: 1 }));
    const { account } = await s.open({ count: 1 });
    for (const request of [[account, '1', owner, '0'], [account, '2', executor, '0'],
      [account, '1', s.other, '0'], args(account, '1'), args(owner), args(account, '3')]) {
      await blocked(buy(['preview', ...request]));
    }
    for (const [which, wrong] of [['eth_chainId', '0x1'], ['web3_clientVersion', 'other'], ['eth_getCode', '0x']]) {
      relay.after = (method, result) => method === which ? wrong : result;
      await blocked(preview(account));
    }
    relay.after = null;
    const intent = await preview(account);
    assert.ok(intent.confirmation, JSON.stringify(intent));
    await blocked(submit(account, '0', zeroHash));
    await s.write(owner, account, 'setAgent', [zeroAddress]);
    await blocked(submit(account, '0', intent.confirmation));
    assert.equal(relay.sent.length, 0);
  });

  await t.test('one reviewed candidate, partial fill, receipt and a separate caller', async () => {
    const { account, grant } = await s.open();
    await s.write(admin, b.pool, 'fill', [40n * USD, 4n * SHARE / 10n]);
    const intent = await preview(account, '1');
    assert.ok(intent.review, JSON.stringify(intent));
    const { confirmation, review } = intent;
    assert.equal(review.tx.data, orderData(account, 1n, grant.id, 1));
    assert.equal(review.tx.to, target);
    assert.equal(review.stock, b.stock);
    await blocked(submit(account, '2', confirmation));
    const result = await complete(account, await submit(account, '1', confirmation));
    assert.equal(result.outcome, 'EXECUTED', JSON.stringify(result));
    assert.equal(result.usdgPaid, '40000000');
    assert.equal(result.sharesOut, '400000000000000000');
    assert.equal(result.caller, target);
    assert.equal(result.executor, executor);
    assert.equal(result.usdgIn, '100000000');
    assert.equal(result.halted, false);
    await blocked(submit(account, '1', confirmation));
    assert.deepEqual(await check(account), result);
    assert.equal(relay.sent.length, 1);
    save(home, 'partial.json', intent);
    const receipt = saved.at(-1).receipt;
    for (const mutate of [
      rc => rc.logs.pop(),
      rc => rc.logs.reverse(),
      rc => { rc.logs.at(-1).removed = true; },
      rc => { rc.logs.at(-1).transactionHash = zeroHash; },
      rc => { rc.logs.at(-1).address = s.other; },
      rc => { rc.logs.at(-1).data += '00'; },
      rc => { rc.logs.find(l => l.address.toLowerCase() === account.toLowerCase()).topics[2] = zeroHash; },
    ]) {
      const changed = structuredClone(receipt);
      mutate(changed);
      assert.throws(() => evidence(changed, review));
    }
  });

  await t.test('gate 05 consumes the grant and leaves the halt in place', async () => {
    const { account } = await s.open();
    await s.write(owner, account, 'buy', [a.stock, 100n * USD, 1n, a.poolRef]);
    await s.write(admin, a.feed, 'set', [50n * 10n ** 8n, await s.now(), false]);
    const intent = await preview(account, '2');
    assert.equal(intent.review.simulation, 'HALT_LATCHED');
    const result = await complete(account, await submit(account, '2', intent.confirmation));
    assert.equal(result.outcome, 'HALT_LATCHED');
    assert.equal(result.gateIndex, 5);
    assert.equal(result.reasonCode, 2);
    assert.ok(!result.executed && result.halted && result.consumed);
    assert.equal(result.usdgPaid, '0');
    assert.equal(result.sharesOut, '0');
    assert.equal(await s.call(account, 'trackedUsdg'), 900n * USD);
    assert.equal(await s.call(account, 'sessionTradeCount'), 1);
    await s.write(admin, a.feed, 'set', [100n * 10n ** 8n, await s.now(), false]);
    assert.equal(await s.call(account, 'halted'), true);
    await blocked(preview(account, '0'));
    assert.equal(relay.sent.length, 2);
  });

  await t.test('fill precedes the trade-count halt', async () => {
    const { account } = await s.open({ settings: { maxTradesPerSession: 1 } });
    const intent = await preview(account, '0');
    const result = await complete(account, await submit(account, '0', intent.confirmation));
    assert.equal(result.outcome, 'EXECUTED');
    assert.equal(result.reasonCode, 4);
    assert.ok(result.halted && result.executed && result.consumed);
    assert.equal(relay.sent.length, 3);
  });

  await t.test('changed fill after simulation reverts on v2 and rolls back consumption', async () => {
    const { account } = await s.open({ minimum: SHARE });
    const intent = await preview(account, '2');
    relay.before = async method => {
      if (method === 'eth_sendTransaction') await s.write(admin, c.pool, 'fill', [50n * USD, SHARE / 2n]);
    };
    const result = await complete(account, await submit(account, '2', intent.confirmation));
    relay.before = null;
    assert.equal(result.outcome, 'REVERTED');
    assert.ok(!result.executed && !result.consumed);
    assert.equal((await s.call(target, 'grant', [account, 1n])).consumed, false);
    assert.equal(await s.call(account, 'sessionTradeCount'), 0);
    assert.equal(relay.sent.length, 4);
    await s.write(admin, c.pool, 'fill', [100n * USD, SHARE]);
    await blocked(submit(account, '2', intent.confirmation));
    const next = await preview(account, '2');
    assert.notEqual(next.confirmation, intent.confirmation);
    assert.equal(relay.sent.length, 4);
  });

  for (const kind of ['lost', 'delayed', 'different input', 'missing event']) {
    await t.test('read-only recovery after ' + kind, async () => {
      const { account } = await s.open();
      const intent = await preview(account);
      const prior = relay.sent.length;
      relay.after = (method, result, params) => {
        if (kind === 'lost' && method === 'eth_sendTransaction') throw new Error('lost');
        if (method === 'eth_getTransactionReceipt' && params[0] !== s.pin.transactionHash) {
          if (kind === 'delayed') return null;
          if (kind === 'missing event' && result) result.logs.pop();
        }
        if (kind === 'different input' && method === 'eth_getTransactionByHash' &&
          params[0] !== s.pin.transactionHash && result) result.input = '0x';
        return result;
      };
      const result = await submit(account, '0', intent.confirmation);
      assert.equal(result.outcome, 'UNCONFIRMED');
      assert.equal(result.consumed, null);
      const tx = relay.sent.at(-1);
      assert.equal(result.txHash, kind === 'lost' ? null : tx.hash);
      const at = relay.methods.length;
      await blocked(submit(account, '1', intent.confirmation));
      await blocked(preview(account, '2'));
      assert.equal((await check(account)).outcome, 'UNCONFIRMED');
      relay.after = null;
      if (kind === 'lost') assert.equal((await check(account, s.pin.transactionHash)).outcome, 'UNCONFIRMED');
      else await blocked(check(account, s.pin.transactionHash));
      const recovered = await check(account, tx.hash);
      assert.equal(recovered.outcome, 'EXECUTED');
      assert.equal(recovered.txHash, tx.hash);
      assert.equal(relay.sent.length, prior + 1);
      assert.ok(!relay.methods.slice(at).includes('eth_sendTransaction'));
      await complete(account, recovered);
      save(home, kind.replaceAll(' ', '-') + '.json', { result, recovered });
    });
  }
  save(home, 'methods.json', { sends: relay.sent, counts: Object.fromEntries([...new Set(relay.methods)].map(
    m => [m, relay.methods.filter(v => v === m).length],
  )) });
});

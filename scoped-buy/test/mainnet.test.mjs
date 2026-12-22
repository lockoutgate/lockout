import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { keccak256, numberToHex, zeroAddress, zeroHash } from 'viem';
import { accountABI, artifact, delegate, factoryABI, MAINNET, readJSON, verifyDeployment } from '../lib/chain.mjs';
import { mainnet, publicRead } from '../lib/mainnet.mjs';
import { profile, save } from './cli.mjs';
import { published } from './published.mjs';

test('the public files bind the compiled contract and v2 interfaces', () => {
  const built = artifact('ScopedBuyDelegate');
  assert.deepEqual(delegate.abi, built.abi);
  assert.equal(keccak256(built.bytecode.object), MAINNET.creationHash);
  assert.equal(keccak256(built.deployedBytecode.object), MAINNET.codeHash);
  for (const [subset, name] of [[accountABI, 'LockoutAccountV2'], [factoryABI, 'LockoutFactoryV2']]) {
    const source = readJSON(join(process.env.V2_ABI || '../contracts/abi/v2', name + '.json'));
    for (const item of subset) assert.deepEqual(item, source.find(x => x.type === item.type && x.name === item.name));
  }
  if (process.env.SCOPED_WEB_PIN) {
    assert.deepEqual(readFileSync(process.env.SCOPED_WEB_PIN), readFileSync(new URL('../deployment.json', import.meta.url)));
  }
});

test('the public path rejects overrides, other networks and incomplete creation proofs', async t => {
  const s = await published();
  t.after(s.stop);
  const home = profile('public-check');
  const verified = await mainnet(s.reader, ['verify'], home);
  assert.equal(verified.outcome, 'VERIFIED');
  assert.equal(verified.deployment, MAINNET);
  await assert.rejects(verifyDeployment(s.rpc, MAINNET), /Invalid local deployment/);
  await assert.rejects(mainnet(s.rpc, ['verify'], home));
  for (const method of ['eth_accounts', 'eth_sendTransaction', 'eth_sign', 'eth_sendRawTransaction']) {
    await assert.rejects(publicRead(method), /Unsupported read/);
  }
  for (const argv of [[], ['submit'], ['verify', '--rpc', 'http://127.0.0.1'], ['verify', '--address', s.owner]]) {
    await assert.rejects(mainnet(s.reader, argv, home), /Use verify/);
  }
  const rejected = [];
  for (const [label, name, mutate] of [
    ['chain', 'eth_chainId', () => '0x1'],
    ['genesis', 'eth_getBlockByNumber', (x, block) => block === '0x0' ? { ...x, hash: zeroHash } : x],
    ['block', 'eth_getBlockByNumber', (x, block) => block === MAINNET.blockNumber ? { ...x, hash: zeroHash } : x],
    ['order', 'eth_getBlockByNumber', x => ({ ...x, transactions: [] })],
    ['missing', 'eth_getTransactionReceipt', () => null],
    ['receipt', 'eth_getTransactionReceipt', x => ({ ...x, status: '0x0' })],
    ['address', 'eth_getTransactionReceipt', x => ({ ...x, contractAddress: s.other })],
    ['position', 'eth_getTransactionReceipt', x => ({ ...x, transactionIndex: '0x0' })],
    ['creation', 'eth_getTransactionByHash', x => ({ ...x, input: '0x00' + x.input.slice(4) })],
    ['runtime', 'eth_getCode', x => '0x00' + x.slice(4)],
    ['factory', 'eth_call', () => zeroHash],
    ['changed head', 'eth_getBlockByNumber', (x, block) => block === 'latest' ? { ...x, hash: zeroHash } : x],
  ]) {
    const reader = async (method, params = []) => {
      const result = await s.reader(method, params);
      return name === method ? mutate(result, params[0]) : result;
    };
    await assert.rejects(mainnet(reader, ['verify'], home), /Wrong chain|Block changed|Unverified delegate|Delegate /, label);
    rejected.push(label);
  }
  assert.deepEqual(readdirSync(home), []);
  save(home, 'network.json', { verified, rejected, methods: [...s.methods] });
});

test('only an explicit confirmation prepares a call, and only the direct wallet receipt settles it', async t => {
  const s = await published();
  t.after(s.stop);
  const home = profile('public-call');
  const { account } = await s.open({ count: 2 });
  const reader = (args, rpc = s.reader) => mainnet(rpc, args, home);
  const args = [account, '1', s.executor, '1'];
  const check = ['check', account, '1'];
  for (const bad of [[s.owner, '1', s.executor, '0'], [account, '2', s.executor, '0'],
    [account, '1', s.owner, '0'], [account, '1', s.other, '0'], [account, '1', s.executor, '2']]) {
    await assert.rejects(reader(['preview', ...bad]), /Unregistered|Wrong|Invalid candidate/);
  }
  const intent = await reader(['preview', ...args]);
  assert.equal(intent.outcome, 'SIMULATED');
  assert.equal(intent.review.executor, s.executor);
  assert.equal(intent.review.choice, 1);
  assert.equal(intent.review.tx, undefined);
  const confirm = ['prepare', ...args, '--confirm', intent.confirmation];
  await assert.rejects(reader(['prepare', ...args, '--confirm', zeroHash]), /changed/);
  await assert.rejects(reader(['prepare', ...args.slice(0, -1), '0', '--confirm', intent.confirmation]), /changed/);
  await assert.rejects(reader(confirm, (m, p) => m === 'eth_getCode' ? '0x' : s.reader(m, p)), /bytecode/);
  assert.deepEqual(readdirSync(home), []);
  const [a, b] = await Promise.allSettled([reader(confirm), reader(confirm)]);
  const [ok, blocked] = [a, b].sort((x, y) => x.status.localeCompare(y.status));
  assert.equal(ok.status, 'fulfilled');
  assert.equal(blocked.status, 'rejected');
  assert.equal(ok.value.outcome, 'PREPARED');
  const pending = await reader(check);
  assert.equal(pending.outcome, 'UNCONFIRMED');
  assert.equal(pending.txHash, null);
  await assert.rejects(reader(confirm), /earlier request/);
  assert.equal((await s.call(s.target, 'grant', [account, 1n])).consumed, false);

  // The separate loopback wallet submits exactly the approved call.
  const { chainId, ...tx } = ok.value.transaction;
  assert.equal(chainId, 4663);
  const hash = await s.rpc('eth_sendTransaction', [{ ...tx, gas: numberToHex(3_000_000) }]);
  const unknown = await reader([...check, hash], () => { throw Error('Read failed'); });
  assert.equal(unknown.outcome, 'UNCONFIRMED');
  assert.equal(unknown.txHash, hash);
  await assert.rejects(reader([...check, zeroHash]), /hash mismatch/);
  for (const wrong of [{ to: s.other }, { value: '0x1' }, { nonce: '0x7' }, { input: '0x' }]) {
    const wrapped = await reader(check, async (m, p) => {
      const x = await s.reader(m, p);
      return m === 'eth_getTransactionByHash' && p[0] === hash ? { ...x, ...wrong } : x;
    });
    assert.deepEqual(wrapped, unknown);
    await assert.rejects(reader(confirm), /earlier request/);
  }
  const result = await reader(check);
  assert.equal(result.outcome, 'EXECUTED');
  assert.equal(result.txHash, hash);
  assert.equal(result.caller, s.target);
  assert.equal(result.executor, s.executor);
  assert.deepEqual(await reader(check), result);
  await assert.rejects(reader(confirm), /earlier request/);
  save(home, 'result.json', { intent, prepared: ok.value, pending, unknown, result, methods: [...s.methods] });
  const fresh = await s.open();
  const next = [fresh.account, '1', s.executor, '0'];
  const quote = await reader(['preview', ...next]);
  await s.write(s.owner, fresh.account, 'setAgent', [zeroAddress]);
  await assert.rejects(reader(['prepare', ...next, '--confirm', quote.confirmation]), /not the account agent/);
});

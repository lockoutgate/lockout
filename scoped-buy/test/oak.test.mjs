import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync, readdirSync, statSync } from 'node:fs';
import { createRequire } from 'node:module';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { test } from 'node:test';
import { encodeFunctionData, toFunctionSelector } from 'viem';
import { artifact, delegate, MAINNET, readJSON } from '../lib/chain.mjs';
import { mainnet } from '../lib/mainnet.mjs';
import { recipeFile, validate } from '../lib/recipe.mjs';
import { setup } from './chain.mjs';
import { published } from './published.mjs';
import { cli, command, profile, save } from './cli.mjs';

const sha = path => createHash('sha256').update(readFileSync(path)).digest('hex');
const shape = x => [x.type, ...(x.components || []).map(shape)];

async function install(file, pin, results) {
  const kit = process.env.OAK_HOME_DIR;
  const use = createRequire(join(kit, 'package.json'));
  const { buildTx } = use('@oakagentkit/addon/recipes');
  const path = fileURLToPath(file);
  const original = readJSON(path);
  const before = validate(original, pin);
  const home = profile('oak-home');
  assert.deepEqual(readdirSync(home), []);
  const env = { PATH: process.env.PATH, HOME: home, XDG_CONFIG_HOME: join(home, 'config'), LANG: 'C.UTF-8', TZ: 'UTC' };
  await command(join(kit, 'node_modules/.bin/oak'), ['recipes', 'add', path], { cwd: results, env, timeout: 60_000 });
  const files = readdirSync(home, { recursive: true }).filter(x => statSync(join(home, x)).isFile());
  assert.deepEqual(files, ['.oak/recipes/lockout/scoped-buy.recipe.json']);
  const installed = join(home, files[0]);
  const data = readJSON(installed);
  assert.deepEqual(data, original);
  const loaded = validate(data, pin);
  const proof = { pin, path, originalSHA256: sha(path), installed, installedSHA256: sha(installed),
    equalBytes: readFileSync(path).equals(readFileSync(installed)), equalJSON: true, files };
  assert.equal(proof.equalBytes, true);
  return { proof, encode(args, sender) {
    const calls = buildTx(loaded, args, sender);
    assert.deepEqual(calls, buildTx(before, args, sender));
    return calls;
  } };
}

test('minimal v2 interfaces match the distributed ABI', () => {
  for (const [view, name] of [['IV2Account', 'LockoutAccountV2'], ['IV2Registry', 'LockoutFactoryV2']]) {
    const official = readJSON(join(process.env.V2_ABI || '../contracts/abi/v2', name + '.json'));
    for (const method of artifact(view, 'ScopedBuyDelegate').abi) {
      const match = official.find(x => x.type === 'function' && x.name === method.name);
      assert.equal(toFunctionSelector(method), toFunctionSelector(match));
      assert.equal(match.stateMutability, method.stateMutability);
      assert.deepEqual(match.inputs.map(shape), method.inputs.map(shape));
      assert.deepEqual(match.outputs.map(shape), method.outputs.map(shape));
    }
  }
  assert.deepEqual(delegate.abi.filter(x => ['function', 'fallback', 'receive'].includes(x.type) &&
    !['view', 'pure'].includes(x.stateMutability)).map(x => [x.name, x.stateMutability]), [
    ['cancelGrant', 'nonpayable'], ['configureGrant', 'nonpayable'], ['executeBuy', 'nonpayable'],
  ]);
});

test('data-only local installation and Oak calldata for the reviewed grant', async t => {
  const s = await setup();
  t.after(s.stop);
  s.save();
  const results = profile('oak');
  const { account, grant } = await s.open();
  const buy = cli(s.port, profile('cli'));
  const meta = await buy([], 'recipe');
  assert.equal(meta.contract, s.pin.address);
  assert.equal(meta.codeHash, s.pin.codeHash);
  const original = readJSON(recipeFile);
  validate(original, s.pin);
  const failed = [];
  for (const [name, alter] of Object.entries({
    address: data => { data.contract = s.other; },
    checksum: data => { data.contract = data.contract.toLowerCase(); },
    chain: data => { data.chainId = 1; },
    type: data => { data.inputs[1].type = data.function.inputs[1].type = 'uint256'; },
    output: data => { data.function.outputs[0].type = 'bool'; },
    payable: data => { data.function.stateMutability = 'payable'; },
    order: data => { data.function.inputs.reverse(); },
    value: data => { data.value = { fromInput: 'choice' }; },
    approve: data => { data.approve = { token: s.cash, amountFromInput: 'choice' }; },
    code: data => { data.code = 'extra'; },
    name: data => { data.function.name = 'another'; },
  })) {
    const changed = structuredClone(original);
    alter(changed);
    assert.throws(() => validate(changed, s.pin));
    failed.push(name);
  }
  const { proof, encode } = await install(recipeFile, s.pin, results);
  const calls = [];
  for (const choice of ['0', '1', '2']) {
    const intent = await buy(['preview', account, '1', s.executor, choice]);
    const args = { account, sessionId: '1', grantId: grant.id, choice };
    const txs = encode(args, s.executor);
    assert.equal(txs.length, 1);
    const [tx] = txs;
    assert.equal(tx.value, '0');
    assert.equal(tx.chainId, 4663);
    assert.equal(tx.to, s.pin.address);
    assert.equal(tx.data, intent.review.tx.data);
    assert.equal(tx.data, encodeFunctionData({ abi: delegate.abi, functionName: 'executeBuy',
      args: [account, 1n, grant.id, Number(choice)] }));
    calls.push({ args, local: intent.review.tx.data, oak: tx.data, to: tx.to });
  }
  save(results, 'installation.json', { ...proof, rejected: failed, calls });
  console.log('Oak installed', proof.files[0], 'bytes equal', proof.equalBytes, '3 calls matched');
});

test('the fixed recipe and the public reader prepare the same direct call for each choice', async t => {
  const s = await published();
  t.after(s.stop);
  const results = profile('fixed-oak');
  const { proof, encode } = await install(new URL('../scoped-buy.recipe.json', import.meta.url), MAINNET, results);
  const { account, grant } = await s.open();
  const calls = [];
  for (const choice of ['0', '1', '2']) {
    const home = profile('prepared');
    const args = [account, '1', s.executor, choice];
    const intent = await mainnet(s.reader, ['preview', ...args], home);
    const { transaction } = await mainnet(s.reader, ['prepare', ...args, '--confirm', intent.confirmation], home);
    const inputs = { account, sessionId: '1', grantId: grant.id, choice };
    const txs = encode(inputs, s.executor);
    assert.equal(txs.length, 1);
    const [tx] = txs;
    assert.equal(tx.value, '0');
    assert.equal(tx.chainId, 4663);
    assert.equal(tx.to, MAINNET.address);
    assert.equal(tx.data, encodeFunctionData({ abi: artifact('ScopedBuyDelegate').abi,
      functionName: 'executeBuy', args: [account, 1n, grant.id, Number(choice)] }));
    assert.equal((tx.data.length - 2) / 2, 132);
    assert.deepEqual(transaction, { chainId: 4663, from: s.executor, to: tx.to, nonce: '0x0', data: tx.data, value: '0x0' });
    calls.push({ inputs, transaction, oak: tx.data });
  }
  assert.equal(new Set(calls.map(c => c.oak)).size, 3);
  assert.equal((await s.call(s.target, 'grant', [account, 1n])).consumed, false);
  save(results, 'installation.json', { ...proof, calls });
});

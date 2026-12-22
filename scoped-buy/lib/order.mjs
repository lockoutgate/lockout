import { encodeAbiParameters, encodeFunctionData, keccak256, numberToHex, stringToHex, zeroHash } from 'viem';
import { accountABI, address, binding, canonical, CHAIN, delegate, FACTORY, factoryABI, MAINNET,
  hash, json, quantity, read, requireThat } from './chain.mjs';

const termType = delegate.abi.find(x => x.name === 'configureGrant').inputs[3];

export function sessionNumber(raw) {
  requireThat(typeof raw === 'string' && /^[1-9][0-9]{0,19}$/.test(raw) && BigInt(raw) < 1n << 64n,
    'Enter a positive uint64 session number');
  return BigInt(raw);
}

export function orderData(account, session, id, choice) {
  requireThat(hash(id) && id !== zeroHash && Number.isInteger(choice) && choice >= 0 && choice <= 2,
    'Invalid grant or candidate position');
  return encodeFunctionData({ abi: delegate.abi, functionName: 'executeBuy', args: [account, session, id, choice] });
}

export async function identity(rpc, block, account) {
  requireThat(await read(rpc, block, FACTORY, factoryABI, 'isAccount', [account]), 'Unregistered v2 account');
  const get = name => read(rpc, block, account, accountABI, name);
  requireThat(await get('factory') === FACTORY, 'Wrong account registry');
  return address(await get('owner'));
}

export function verifiedId(pin, account, session, owner, grant) {
  const scope = keccak256(encodeAbiParameters(
    ['uint256', 'address', 'address', 'address', 'uint64'].map(type => ({ type })),
    [BigInt(CHAIN), FACTORY, owner, account, session],
  ));
  const id = keccak256(encodeAbiParameters(
    [{ type: 'address' }, { type: 'bytes32' }, { type: 'uint64' }, termType],
    [pin.address, scope, grant.revision, grant.terms],
  ));
  requireThat(id === grant.id && grant.revision > 0n && !grant.cancelled, 'Missing, changed or cancelled grant');
  return id;
}

export const confirmation = review => keccak256(stringToHex(json(review)));

export async function preview(rpc, pin, account, session, executor, position) {
  requireThat(/^[012]$/.test(position), 'Use a candidate position from 0 to 2');
  const choice = Number(position);
  const head = await canonical(rpc, 'latest');
  const block = head.number;
  requireThat(BigInt(block) >= BigInt(pin.blockNumber), 'Deployment not available');
  await binding(rpc, pin, block);
  const owner = await identity(rpc, block, account);
  const get = name => read(rpc, block, account, accountABI, name);
  requireThat(await get('sessionId') === session && await get('sealed_'), 'Wrong or unsealed session');
  requireThat(await get('agent') === pin.address, 'Delegate is not the account agent');
  requireThat(!await get('halted') && !await get('sessionBroken'), 'Buying has stopped');
  const bell = await get('unlockAt');
  const grant = await read(rpc, block, pin.address, delegate.abi, 'grant', [account, session]);
  const grantId = verifiedId(pin, account, session, owner, grant);
  requireThat(!grant.consumed, 'Grant already used');
  const { candidates, usdgIn, expiresAt } = grant.terms;
  requireThat(executor === grant.terms.executor && ![pin.address, account, owner].includes(executor),
    'Wrong executor');
  requireThat(BigInt(head.timestamp) < expiresAt && BigInt(head.timestamp) < bell, 'Order window closed');
  requireThat(candidates.length <= 3 && choice < candidates.length && usdgIn > 0n && usdgIn < 1n << 255n,
    'Invalid candidate or input');
  const seen = new Set();
  for (const { stock, poolRef, minSharesOut } of candidates) {
    requireThat(!seen.has(address(stock)) && minSharesOut > 0n && hash(poolRef) && poolRef !== zeroHash,
      'Malformed candidate');
    seen.add(stock);
    requireThat(await read(rpc, block, FACTORY, factoryABI, 'isListed', [stock]) &&
      (await read(rpc, block, FACTORY, factoryABI, 'pools', [poolRef])).stock === stock,
    'Unregistered stock or pool');
  }

  if (pin !== MAINNET) {
    requireThat((await rpc('eth_accounts')).map(address).includes(executor), 'Executor unavailable on local wallet');
  }
  const nonce = await rpc('eth_getTransactionCount', [executor, 'pending']);
  requireThat(quantity(nonce) && nonce === await rpc('eth_getTransactionCount', [executor, block]),
    'Executor has an unresolved transaction');
  const data = orderData(account, session, grantId, choice);
  const tx = { from: executor, to: pin.address, data, nonce };
  if (pin === MAINNET) tx.value = '0x0';
  const out = await rpc('eth_call', [tx, block]);
  requireThat(hash(out), 'Unexpected simulation response');
  const simulated = BigInt(out);
  if (pin !== MAINNET) {
    const gas = await rpc('eth_estimateGas', [tx, block]);
    requireThat(quantity(gas) && BigInt(gas) > 0n, 'Missing gas estimate');
    tx.gas = numberToHex(BigInt(gas) * 5n / 4n);
  }
  await canonical(rpc, block, head.hash);
  const review = {
    chainId: CHAIN, factory: FACTORY, delegate: pin.address, codeHash: pin.codeHash, deployment: pin.transactionHash,
    owner, account, session: String(session), executor, grantId, revision: String(grant.revision),
    expiresAt: String(expiresAt), bell: String(bell), choice, ...candidates[choice],
    usdgIn, simulatedShares: simulated, simulation: simulated ? 'BUY' : 'HALT_LATCHED', tx,
  };
  return { review, confirmation: confirmation(review) };
}

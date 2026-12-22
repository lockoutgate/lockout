import { readFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { getAddress, isAddress, keccak256, encodeFunctionData, decodeFunctionResult,
  encodeFunctionResult, zeroAddress } from 'viem';

export const FACTORY = '0x0d0Ec8F1FcE3b6c24dF96EaE6e321d170be90Ca2';
export const CHAIN = 4663;
export const readJSON = file => JSON.parse(readFileSync(file, 'utf8'));
export const json = data => JSON.stringify(data, (_, v) => typeof v === 'bigint' ? String(v) : v, 2);
export const artifact = (name, source = name) =>
  readJSON(new URL(`../out/${source}.sol/${name}.json`, import.meta.url));
// The public reader has no dependency on a compiler, a build directory or a local deployment.
function pinned(file, expected) {
  const data = readJSON(new URL(file, import.meta.url));
  requireThat(createHash('sha256').update(JSON.stringify(data)).digest('hex') === expected,
    'Unexpected deployment or ABI');
  return data;
}
const { abi, ...deployment } = pinned('../deployment.json', '9b04bfb73de5cd6060c00a0ea4223ebc35c1fdd3f7c1c976a99e999c6a384716');
export const MAINNET = Object.freeze(deployment);
export const delegate = { abi };
export const { factory: factoryABI, account: accountABI } =
  pinned('v2.json', '9d043ca1c11d2cf3698bf2fec845acb43bd156287b412795635ab9316c197eec');
export const fingerprint = MAINNET.codeHash;
export const deploymentFile = new URL('../local/deployment.json', import.meta.url);
export const hash = value => typeof value === 'string' && /^0x[0-9a-f]{64}$/.test(value);
export const quantity = value => typeof value === 'string' && /^0x(0|[1-9a-f][0-9a-f]*)$/.test(value);

export function requireThat(ok, reason) {
  if (!ok) throw new Error(reason);
}

export function address(value) {
  requireThat(typeof value === 'string' && isAddress(value) && getAddress(value) !== zeroAddress, 'Invalid address');
  return getAddress(value);
}

export function localRPC(port = process.env.SCOPED_PORT) {
  requireThat(typeof port === 'string' && /^[1-9][0-9]{0,4}$/.test(port) && Number(port) < 65536,
    'Set SCOPED_PORT to the port of the local test chain');
  let serial = 0;
  return async (method, params = []) => {
    const id = ++serial;
    const response = await fetch('http://127.0.0.1:' + port, {
      method: 'POST', headers: { 'content-type': 'application/json' }, redirect: 'error',
      signal: AbortSignal.timeout(10_000), body: JSON.stringify({ jsonrpc: '2.0', method, id, params }),
    });
    requireThat(response.ok, 'Local RPC unavailable');
    const reply = await response.json();
    requireThat(reply?.jsonrpc === '2.0' && reply.id === id && !reply.error && 'result' in reply,
      'Local RPC rejected ' + method);
    return reply.result;
  };
}

export async function nodeIdentity(rpc) {
  const client = await rpc('web3_clientVersion');
  requireThat(typeof client === 'string' && /^anvil\//i.test(client), 'Only local Anvil is supported');
  requireThat(await rpc('eth_chainId') === '0x1237', 'Wrong chain');
  const info = await rpc('anvil_nodeInfo');
  requireThat(info?.environment?.chainId === CHAIN && info.forkConfig?.forkUrl === null,
    'Use a fresh local chain without a fork');
  const genesis = await rpc('eth_getBlockByNumber', ['0x0', false]);
  requireThat(genesis?.number === '0x0' && hash(genesis.hash), 'Missing genesis');
  return genesis.hash;
}

export async function read(rpc, block, to, abi, functionName, args = []) {
  const data = encodeFunctionData({ abi, functionName, args });
  const result = await rpc('eth_call', [{ to, data }, block]);
  const value = decodeFunctionResult({ abi, functionName, data: result });
  requireThat(encodeFunctionResult({ abi, functionName, result: value }) === result, 'Malformed ' + functionName);
  return value;
}

export async function canonical(rpc, number, expected) {
  const b = await rpc('eth_getBlockByNumber', [number, false]);
  requireThat(quantity(b?.number) && (number === 'latest' || b.number === number) &&
    hash(b.hash) && (!expected || b.hash === expected) && quantity(b.timestamp), 'Block changed');
  return b;
}

export async function binding(rpc, pin, block) {
  const code = await rpc('eth_getCode', [pin.address, block]);
  requireThat(typeof code === 'string' && /^0x[0-9a-f]{12636}$/i.test(code) &&
    keccak256(code) === fingerprint && pin.codeHash === fingerprint, 'Delegate bytecode mismatch');
  requireThat(await read(rpc, block, pin.address, delegate.abi, 'FACTORY') === FACTORY,
    'Delegate registry mismatch');
}

async function creation(rpc, pin) {
  const tx = await rpc('eth_getTransactionByHash', [pin.transactionHash]);
  const receipt = await rpc('eth_getTransactionReceipt', [pin.transactionHash]);
  const b = await canonical(rpc, pin.blockNumber, pin.blockHash);
  requireThat(tx?.hash === pin.transactionHash && tx.to === null && tx.value === '0x0' &&
    tx.chainId === '0x1237' && /^0x[0-9a-f]{12692}$/i.test(tx.input) && keccak256(tx.input) === MAINNET.creationHash &&
    tx.blockHash === b.hash && tx.blockNumber === b.number && tx.transactionIndex === receipt?.transactionIndex &&
    receipt?.transactionHash === tx.hash && receipt.blockHash === b.hash && receipt.blockNumber === b.number &&
    receipt.status === '0x1' && receipt.to === null && address(receipt.contractAddress) === pin.address &&
    quantity(receipt.transactionIndex) && (pin !== MAINNET || receipt.transactionIndex === MAINNET.transactionIndex) &&
    b.transactions[Number(receipt.transactionIndex)] === tx.hash, 'Unverified delegate creation');
  return tx;
}

export async function verifyMainnet(rpc) {
  requireThat(MAINNET.chainId === CHAIN && MAINNET.factory === FACTORY && await rpc('eth_chainId') === '0x1237',
    'Wrong chain');
  await canonical(rpc, '0x0', MAINNET.genesis);
  await creation(rpc, MAINNET);
  const head = await canonical(rpc, 'latest');
  requireThat(BigInt(head.number) >= BigInt(MAINNET.blockNumber), 'Deployment not available');
  await binding(rpc, MAINNET, head.number);
  await canonical(rpc, head.number, head.hash);
  return MAINNET;
}

export async function verifyDeployment(rpc, pin = readJSON(deploymentFile)) {
  requireThat(pin?.chainId === CHAIN && pin.factory === FACTORY && pin.address === address(pin.address) &&
    pin.address !== MAINNET.address && pin.genesis !== MAINNET.genesis &&
    hash(pin.transactionHash) && quantity(pin.blockNumber) && hash(pin.blockHash) &&
    pin.codeHash === fingerprint && hash(pin.genesis), 'Invalid local deployment');
  requireThat(await nodeIdentity(rpc) === pin.genesis, 'Different test chain');
  const tx = await creation(rpc, pin);
  const local = artifact('ScopedBuyDelegate');
  requireThat(tx.input === local.bytecode.object && keccak256(local.deployedBytecode.object) === fingerprint,
    'Local build differs from the verified contract');
  await binding(rpc, pin, pin.blockNumber);
  await binding(rpc, pin, 'latest');
  return pin;
}

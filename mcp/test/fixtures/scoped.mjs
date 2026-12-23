import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { decodeFunctionData, encodeAbiParameters, encodeEventTopics, encodeFunctionResult, keccak256,
  numberToHex, parseAbi, parseAbiParameters, zeroAddress, zeroHash } from 'viem';

const load = name => JSON.parse(readFileSync(new URL('../../src/contracts/Lockout' + name + 'V2.json', import.meta.url)));
export const accountAbi = load('Account'), factoryAbi = load('Factory'), lensAbi = load('Lens');
export const runtime = readFileSync(new URL('scoped-runtime.hex', import.meta.url), 'utf8').trim();
export const factory = '0x0d0Ec8F1FcE3b6c24dF96EaE6e321d170be90Ca2';
export const lens = '0xc45C06d6241bd4A6AF90cEa61B4eaAf6DD90B334';
export const delegate = '0xbF3E441f45BC29cf946052fD3FC574F9e1538c7b';
export const abi = parseAbi([
  'function FACTORY() view returns (address)',
  'function grant(address,uint64) view returns ((bytes32 id,uint64 revision,bool cancelled,bool consumed,uint8 choice,uint256 sharesOut,(address executor,uint64 expiresAt,uint256 usdgIn,(address stock,bytes32 poolRef,uint256 minSharesOut)[] candidates) terms))',
  'function executeBuy(address,uint64,bytes32,uint8) returns (uint256)',
  'event GrantConsumed(address indexed account,uint64 indexed sessionId,address indexed executor,bytes32 grantId,uint8 choice,uint256 sharesOut)',
]);
const addr = n => numberToHex(n, { size: 20 });
export const account = addr(1), owner = addr(2), executor = addr(3);
export const head = { number: numberToHex(144273820), timestamp: numberToHex(2000), hash: '0x' + '99'.repeat(32) };
export const session = 9007199254740993n;
export const word = n => numberToHex(n, { size: 32 });
export function idFor(g, id = session) {
  const scope = keccak256(encodeAbiParameters(parseAbiParameters('uint256,address,address,address,uint64'),
    [4663n, factory, owner, account, id]));
  const { executor, expiresAt, usdgIn, candidates } = g.terms;
  const terms = [executor, expiresAt, usdgIn, candidates.map(c => [c.stock, c.poolRef, c.minSharesOut])];
  return keccak256(encodeAbiParameters(
    parseAbiParameters('address,bytes32,uint64,(address,uint64,uint256,(address,bytes32,uint256)[])'),
    [delegate, scope, g.revision - BigInt(g.cancelled), terms]));
}

export function sample() {
  const g = { revision: 3n, cancelled: false, consumed: false, choice: 0, sharesOut: 0n,
    terms: { executor, expiresAt: 3000n, usdgIn: 10000001n, candidates: [4, 5, 6].map((n, i) => ({
      stock: addr(n), poolRef: word(n), minSharesOut: 1000000000000000000n + BigInt(i),
    })) } };
  g.id = idFor(g);
  return g;
}

export const empty = () => ({ id: zeroHash, revision: 0n, cancelled: false, consumed: false, choice: 0, sharesOut: 0n,
  terms: { executor: zeroAddress, expiresAt: 0n, usdgIn: 0n, candidates: [] } });
export const selection = { grantId: sample().id, sessionId: String(session), choice: 2 };
export const current = { factory, owner, agent: delegate, sealed_: true, halted: false, sessionBroken: false,
  sessionId: session, unlockAt: 3500n };
export const abiFor = to => ({ [delegate]: abi, [factory]: factoryAbi, [account]: accountAbi, [lens]: lensAbi })[to];

export function fixture() {
  const state = { head: { ...head }, grant: sample(), account: { ...current }, code: runtime, chain: '0x1237',
    registered: true, listed: true, output: 1000000000000000009n, calls: [], owner, lens: factory, factory };
  state.request = async (method, params = []) => {
    const [arg, block] = params;
    state.calls.push({ method, params });
    if (method === 'eth_chainId') return state.chain;
    if (method === 'eth_getBlockByNumber') {
      assert(block === false && [state.head.number, 'latest'].includes(arg));
      return { ...state.head, ...(arg !== 'latest' && state.changed) };
    }
    if (method === 'eth_getLogs') {
      assert.equal(arg.address, factory);
      assert.equal(arg.toBlock, state.head.number);
      return [{ address: factory, blockNumber: numberToHex(140000000), logIndex: '0x0', transactionHash: word(61),
        topics: encodeEventTopics({ abi: factoryAbi, eventName: 'AccountCreated', args: { owner: state.owner, account } }),
        data: encodeAbiParameters([{ type: 'address' }], [zeroAddress]) }];
    }
    assert.equal(block, state.head.number);
    if (method === 'eth_getCode') {
      assert.equal(arg, delegate);
      return state.code;
    }
    assert.equal(method, 'eth_call');
    const which = abiFor(arg.to);
    const { functionName: name, args } = decodeFunctionData({ abi: which, data: arg.data });
    if (state.poison?.[name] !== undefined) return state.poison[name];
    let result;
    if (name === 'grant') {
      assert.equal(args[0], account);
      state.requested = args[1];
      result = state.grant;
    } else if (name === 'executeBuy') {
      assert.equal(arg.from, state.grant.terms.executor);
      assert.equal(arg.value, '0x0');
      assert.equal(arg.data.length, 266);
      assert.deepEqual(args.slice(0, 3), [account, state.requested, state.grant.id]);
      state.choice = args[3];
      if (state.error) throw state.error;
      result = state.output;
    } else if (name === 'isListed') result = state.listed;
    else if (name === 'pools') {
      const match = state.grant.terms.candidates.find(c => c.poolRef === args[0]);
      result = { stock: state.poolStock ?? match.stock, venue: 0, pool: addr(7),
        key: { currency0: zeroAddress, currency1: zeroAddress, fee: 0, tickSpacing: 0, hooks: zeroAddress } };
    } else if (name === 'isAccount') {
      assert.deepEqual(args, [account]);
      result = state.registered;
    } else if (arg.to === lens) result = state.lens;
    else if (arg.to === delegate) result = state.factory;
    else result = state.account[name];
    return encodeFunctionResult({ abi: which, functionName: name, result });
  };
  return state;
}

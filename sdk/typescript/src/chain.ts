import { decodeEventLog, encodeAbiParameters, encodeEventTopics, getAbiItem, keccak256, numberToHex,
  padHex, zeroAddress, zeroHash, type Address, type Hex } from 'viem';
import { abi } from './abi.js';
import { address, bytes, CHAIN_ID, check, CODE_HASH, DELEGATE, FACTORY, LENS,
  quantity, unique, units, word } from './checks.js';
import { many, type Result, type Rpc } from './rpc.js';

const first = 138319420n;
const window = 10_000_000n;
const deployment = 144273818n;
const created = encodeEventTopics({ abi, eventName: 'AccountCreated' })[0];
export type Block = { number: Hex; hash: Hex; timestamp: Hex; transactions: Hex[] };
export type Log = { address: Address; topics: [Hex, ...Hex[]]; data: Hex; removed: boolean;
  transactionHash: Hex; transactionIndex: Hex; logIndex: Hex; blockNumber: Hex; blockHash: Hex };

export async function canonical(rpc: Rpc, tag: Hex | 'latest', expected?: Block) {
  const [id, value] = await rpc.batch([['eth_chainId', []], ['eth_getBlockByNumber', [tag, false]]]);
  check(id === '0x1237', 'CHAIN');
  const b = value as Block;
  check(b && quantity(b.number) >= deployment && (tag === 'latest' || tag === b.number) &&
    word(b.hash) && b.hash !== zeroHash && quantity(b.timestamp) > 0n && BigInt(b.timestamp) < 1n << 64n &&
    (!expected || (b.hash === expected.hash && b.timestamp === expected.timestamp)), 'BLOCK');
  return b;
}

export function unpack(log: Log) {
  const decoded = decodeEventLog({ abi, topics: log.topics, data: log.data, strict: true });
  const { eventName, args } = decoded;
  const event = abi.find(e => e.type === 'event' && e.name === eventName);
  check(event?.type === 'event');
  const inputs = event.inputs.filter(i => !i.indexed);
  const topics = encodeEventTopics({ abi, eventName, args } as Parameters<typeof encodeEventTopics>[0]);
  check(topics.length === log.topics.length && topics.every((v, i) => v === log.topics[i]) &&
    encodeAbiParameters(inputs, inputs.map(i => Reflect.get(args, i.name))) === log.data);
  return decoded;
}

async function verifyCreation(rpc: Rpc, block: Hex, account: Address, owner: Address) {
  const top = BigInt(block);
  check(top - first < window * 32n, 'ACCOUNT');
  const requests = [];
  for (let from = first; from <= top; from += window) {
    const end = from + window - 1n;
    requests.push({ address: FACTORY, fromBlock: numberToHex(from), toBlock: numberToHex(end < top ? end : top) });
  }
  const groups = await rpc.batch(requests.map(filter => ['eth_getLogs', [filter]]));
  const seen = new Map<string, string>();
  const accounts = new Map<Address, Address>();
  for (const [i, group] of groups.entries()) {
    check(Array.isArray(group) && group.length < 10_000, 'ACCOUNT');
    const filter = requests[i]!;
    for (const log of group as Log[]) {
      const n = quantity(log.blockNumber);
      check(address(log.address) === FACTORY && log.removed === false && n >= BigInt(filter.fromBlock) &&
        n <= BigInt(filter.toBlock) && word(log.transactionHash) && log.transactionHash !== zeroHash &&
        word(log.blockHash) && Array.isArray(log.topics) && log.topics.every(word) && bytes(log.data), 'ACCOUNT');
      const key = log.transactionHash + ':' + quantity(log.logIndex);
      const data = JSON.stringify([log.blockNumber, log.blockHash, log.topics, log.data]);
      if (seen.has(key)) { check(seen.get(key) === data, 'ACCOUNT'); continue; }
      seen.set(key, data);
      if (log.topics[0] !== created) continue;
      const event = unpack(log);
      check(event.eventName === 'AccountCreated' && !accounts.has(event.args.account), 'ACCOUNT');
      accounts.set(address(event.args.account), address(event.args.owner));
    }
  }
  check(accounts.get(account) === owner, 'ACCOUNT');
}

export async function snapshot(rpc: Rpc, account: Address, tag: Hex | 'latest' = 'latest') {
  const head = await canonical(rpc, tag);
  const block = head.number;
  const code = await rpc.request('eth_getCode', [DELEGATE, block]);
  check(bytes(code) && code.length === 12638 && keccak256(code) === CODE_HASH, 'CHAIN');
  const [target, isAccount, factory] = await many(rpc, block, [
    [DELEGATE, 'FACTORY'], [FACTORY, 'isAccount', [account]], [LENS, 'factory'],
  ]);
  check(target === FACTORY && factory === FACTORY, 'CHAIN');
  check(isAccount, 'ACCOUNT');
  const [source, owner, agent, sessionId, sealed, halted, broken, bell] = await many(rpc, block, [
    [account, 'factory'], [account, 'owner'], [account, 'agent'], [account, 'sessionId'],
    [account, 'sealed_'], [account, 'halted'], [account, 'sessionBroken'], [account, 'unlockAt'],
  ]);
  check(source === FACTORY && address(owner) !== account && owner !== agent, 'ACCOUNT');
  const now = BigInt(head.timestamp);
  check((!sealed || sessionId > 0n) && (!broken || halted) && (sealed || (!halted && !broken && bell <= now)) &&
    (sessionId === 0n) === (bell === 0n));
  await verifyCreation(rpc, block, account, owner);
  const identity = { chainId: CHAIN_ID, version: 'v2' as const, factory: FACTORY, lens: LENS, delegate: DELEGATE,
    account, owner, blockNumber: String(BigInt(block)), blockHash: head.hash, timestamp: String(now), ...units };
  const current = { agent, sessionId: String(sessionId), sealed, halted, sessionBroken: broken, unlockAt: String(bell) };
  return { rpc, head, block, identity, current, account, owner, agent, sessionId, sealed, halted, broken, bell, now };
}
export type Snapshot = Awaited<ReturnType<typeof snapshot>>;
export async function stable<T>(s: Snapshot, result: T) {
  await canonical(s.rpc, s.block, s.head);
  return result;
}

const keyType = getAbiItem({ abi, name: 'pools' }).outputs[0].components[3];
const venues = ['UNI_V3', 'METADEX_CL', 'UNI_V4'] as const;
export function poolInfo(stock: Address, poolRef: Hex, p: Result<'pools'>) {
  check(word(poolRef) && poolRef !== zeroHash && p.stock === address(stock) && p.pool !== zeroAddress &&
    p.venue <= 2 && (p.venue === 2 ? keccak256(encodeAbiParameters([keyType], [p.key])) :
      padHex(p.pool, { size: 32 }).toLowerCase()) === poolRef, 'POOL');
  return { poolRef, venue: venues[p.venue]!, pool: p.pool };
}

export async function pools(s: Snapshot, assets: readonly {stock: Address; poolRefs: readonly Hex[]}[]) {
  const pairs = assets.flatMap(a => a.poolRefs.map(poolRef => ({ stock: a.stock, poolRef })));
  unique(pairs.map(p => p.poolRef));
  const values = await many(s.rpc, s.block, pairs.map(p => [FACTORY, 'pools', [p.poolRef]] as const));
  return new Map(pairs.map(({ stock, poolRef }, i) => [poolRef, poolInfo(stock, poolRef, values[i]!) ]));
}

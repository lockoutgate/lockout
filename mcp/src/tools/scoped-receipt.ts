import { decodeEventLog, encodeAbiParameters, encodeEventTopics, type Abi, type Address, type Hex, zeroAddress } from 'viem';
import { contractsFor, type Chain } from '../contracts.js';
import { canonical, checkRead, DELEGATE, delegateAbi, hash, nonzeroAddress, orderData, previewGrant,
  quantity, readGrant } from './scoped.js';

type Preview = Awaited<ReturnType<typeof previewGrant>>;
type Inclusion = { from: Address; to: Address; blockNumber: Hex; blockHash: Hex; transactionIndex: Hex };
type Transaction = Inclusion & { hash: Hex; input: Hex; nonce: Hex; value: Hex; chainId: Hex };
type Log = Omit<Inclusion, 'from' | 'to'> & {
  address: Address; topics: [Hex, ...Hex[]]; data: Hex; removed: boolean; logIndex: Hex; transactionHash: Hex;
};
export type ScopedReceipt = Inclusion & { transactionHash: Hex; status: Hex; logs: Log[] };

const { accountAbi } = contractsFor('v2');
const relevant = ['BuyExecuted', 'LockoutTriggered', 'CostRebased', 'GrantConsumed'];
const topics = new Set(relevant.map(eventName =>
  encodeEventTopics({ abi: eventName === 'GrantConsumed' ? delegateAbi : accountAbi, eventName })[0]));

function unpack(log: Log, delegate: boolean) {
  const abi: Abi = delegate ? delegateAbi : accountAbi;
  const { eventName, args } = decodeEventLog({ abi, topics: log.topics, data: log.data, strict: true });
  const def = abi.find(e => e.type === 'event' && e.name === eventName);
  checkRead(def?.type === 'event' && args && eventName && relevant.includes(eventName));
  const fields = def.inputs.filter(x => !x.indexed);
  const values = args as unknown as Record<string, unknown>;
  const expected = encodeEventTopics({ abi, eventName, args });
  checkRead(expected.length === log.topics.length && expected.every((t, i) => t === log.topics[i]) &&
    encodeAbiParameters(fields, fields.map(f => values[f.name!])) === log.data);
  return { eventName, args: values };
}

export function evidence(receipt: ScopedReceipt, order: Preview['prediction']) {
  let fill: { sharesOut: bigint; usdgPaid: bigint } | undefined;
  let reasonCode: number | null = null;
  let previous: bigint | undefined;
  let used: bigint | undefined;
  const rebased: { stock: Address; oldCost: string; newCost: string }[] = [];
  for (const log of receipt.logs) {
    checkRead(log.removed === false && quantity(log.logIndex) && (previous === undefined ||
      BigInt(log.logIndex) === previous + 1n) && log.blockNumber === receipt.blockNumber &&
      log.blockHash === receipt.blockHash && log.transactionHash === receipt.transactionHash &&
      log.transactionIndex === receipt.transactionIndex && Array.isArray(log.topics) && log.topics.every(hash) &&
      typeof log.data === 'string' && /^0x([\da-f]{2})*$/.test(log.data));
    previous = BigInt(log.logIndex);
    const emitter = nonzeroAddress(log.address);
    if (emitter !== DELEGATE && emitter !== order.account) {
      checkRead(!topics.has(log.topics[0]));
      continue;
    }
    const { eventName, args } = unpack(log, emitter === DELEGATE);
    checkRead(used === undefined && args.sessionId === BigInt(order.sessionId));
    if (emitter === DELEGATE) {
      checkRead(eventName === 'GrantConsumed' && args.account === order.account && args.executor === order.executor &&
        args.grantId === order.grantId && args.choice === order.choice && typeof args.sharesOut === 'bigint');
      used = args.sharesOut;
    } else if (eventName === 'BuyExecuted') {
      checkRead(!fill && !reasonCode && args.caller === DELEGATE && args.stock === order.stock &&
        args.poolRef === order.poolRef && typeof args.usdgPaid === 'bigint' && args.usdgPaid <= BigInt(order.usdgIn) &&
        typeof args.sharesOut === 'bigint' && args.sharesOut >= BigInt(order.minSharesOut));
      fill = { sharesOut: args.sharesOut, usdgPaid: args.usdgPaid };
    } else if (eventName === 'LockoutTriggered') {
      checkRead(!reasonCode && typeof args.reasonCode === 'number' && args.reasonCode >= 1 && args.reasonCode <= 4);
      reasonCode = args.reasonCode;
    } else {
      checkRead(eventName === 'CostRebased' && !fill && !reasonCode && args.stock !== zeroAddress &&
        !rebased.some(c => c.stock === args.stock) && typeof args.newCost === 'bigint' && args.newCost > 0n);
      rebased.push({ stock: nonzeroAddress(args.stock), oldCost: String(args.oldCost), newCost: String(args.newCost) });
    }
  }
  checkRead(used !== undefined && (fill ? used === fill.sharesOut && used > 0n : used === 0n && reasonCode === 2));
  return {
    outcome: fill ? 'EXECUTED' : 'HALT_LATCHED', executed: !!fill, consumed: true, halted: !!reasonCode,
    reasonCode, gateIndex: fill ? null : 5, sharesOut: String(used), usdgPaid: String(fill?.usdgPaid ?? 0n), rebased,
  };
}

export async function inspect(chain: Chain, preview: Preview, nonce: Hex, txHash: Hex, rc: ScopedReceipt) {
  const { prediction: order, call, head } = preview;
  const tx = await chain.rpc.request<Transaction>('eth_getTransactionByHash', [txHash]);
  checkRead(tx && tx.hash === txHash && rc.transactionHash === txHash && hash(rc.blockHash) &&
    quantity(rc.blockNumber) && BigInt(rc.blockNumber) > BigInt(head.number) &&
    tx.blockHash === rc.blockHash && tx.blockNumber === rc.blockNumber && hash(txHash) &&
    quantity(rc.transactionIndex) && rc.transactionIndex === tx.transactionIndex && Array.isArray(rc.logs) &&
    nonzeroAddress(rc.from) === order.executor && nonzeroAddress(tx.from) === order.executor &&
    nonzeroAddress(rc.to) === DELEGATE && nonzeroAddress(tx.to) === DELEGATE &&
    tx.chainId === '0x1237' && tx.value === '0x0' && tx.nonce === nonce && tx.input === call.data &&
    tx.input === orderData(order.account, order));
  const block = await canonical(chain, rc.blockNumber);
  const at = Number(rc.transactionIndex);
  checkRead(block.hash === rc.blockHash && Array.isArray(block.transactions) && Number.isSafeInteger(at) &&
    block.transactions[at] === txHash && block.transactions.indexOf(txHash) === block.transactions.lastIndexOf(txHash));
  const status = await readGrant(chain, block, order.sessionId);
  checkRead(status.owner === order.owner && status.grantId === order.grantId && status.revision === order.revision &&
    status.executor === order.executor && status.usdgIn === order.usdgIn);
  let result;
  if (rc.status === '0x0') {
    checkRead(!rc.logs.length);
    // Another transaction could have consumed the grant. This one rolled back.
    result = { outcome: 'REVERTED', executed: false, consumed: false, halted: status.halted, reasonCode: null,
      gateIndex: null, sharesOut: '0', usdgPaid: '0', rebased: [] };
  } else {
    checkRead(rc.status === '0x1');
    result = evidence(rc, order);
    const item = status.candidates[order.choice];
    checkRead(status.sealed && status.consumed && status.choice === order.choice &&
      status.sharesOut === result.sharesOut && item && item.minSharesOut === order.minSharesOut &&
      item.stock === order.stock && item.poolRef === order.poolRef && status.halted === result.halted &&
      BigInt(block.timestamp) < BigInt(order.expiresAt!) && BigInt(block.timestamp) < BigInt(order.unlockAt!));
  }
  await canonical(chain, block.number, block);
  return {
    chainId: 4663, version: order.version, factory: order.factory, delegate: DELEGATE, account: order.account,
    owner: order.owner, executor: order.executor, sessionId: order.sessionId, grantId: order.grantId,
    revision: order.revision, choice: order.choice, stock: order.stock, poolRef: order.poolRef,
    minSharesOut: order.minSharesOut, usdgIn: order.usdgIn, ...result,
    simulated: false, submitted: true, confirmed: true, txHash, txStatus: Number(rc.status),
    blockNumber: status.blockNumber, blockHash: block.hash, transactionIndex: at,
    grantConsumedAtBlockEnd: status.consumed, prediction: order,
  };
}

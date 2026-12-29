import { setTimeout as delay } from 'node:timers/promises';
import { encodeEventTopics, type Address, type Hex } from 'viem';
import { abi } from './abi.js';
import { address, bytes, CHAIN_ID, check, DELEGATE, FACTORY, messages, quantity, units, word } from './checks.js';
import { type Log, snapshot, stable, unpack } from './chain.js';
import { orderData, status, type Attempt } from './grant.js';
import type { Rpc } from './rpc.js';

type Inclusion = { from: Address; to: Address; blockNumber: Hex; blockHash: Hex; transactionIndex: Hex };
type Transaction = Inclusion & { hash: Hex; input: Hex; nonce: Hex; value: Hex; chainId: Hex; type: Hex;
  gas: Hex; maxFeePerGas: Hex; maxPriorityFeePerGas: Hex };
type Receipt = Inclusion & { transactionHash: Hex; status: Hex; logs: Log[]; chainId?: Hex; type?: Hex };
const relevant = ['BuyExecuted', 'LockoutTriggered', 'CostRebased', 'GrantConsumed'] as const;
const topics = new Set(relevant.map(eventName => encodeEventTopics({ abi, eventName })[0]));

function evidence(rc: Receipt, order: Attempt) {
  let fill: { sharesOut: bigint; usdgPaid: bigint } | undefined;
  let previous: bigint | undefined;
  let reasonCode: number | null = null;
  let used: bigint | undefined;
  const rebased: { stock: Address; oldCost: string; newCost: string }[] = [];
  for (const log of rc.logs) {
    const index = quantity(log.logIndex);
    check(used === undefined && log.removed === false && (previous === undefined || index === previous + 1n) &&
      log.blockNumber === rc.blockNumber && log.blockHash === rc.blockHash && log.transactionHash === rc.transactionHash &&
      log.transactionIndex === rc.transactionIndex && Array.isArray(log.topics) && log.topics.every(word) && bytes(log.data));
    previous = index;
    const emitter = address(log.address);
    if (emitter !== DELEGATE && emitter !== order.account) {
      check(!topics.has(log.topics[0]));
      continue;
    }
    const event = unpack(log);
    check(event.eventName !== 'AccountCreated' && event.args.sessionId === BigInt(order.sessionId));
    if (emitter === DELEGATE) {
      check(event.eventName === 'GrantConsumed');
      const a = event.args;
      check(a.account === order.account && a.executor === order.executor && a.grantId === order.grantId &&
        a.choice === Number(order.choice));
      used = a.sharesOut;
    } else if (event.eventName === 'BuyExecuted') {
      const a = event.args;
      check(!fill && !reasonCode && a.caller === DELEGATE && a.stock === order.stock && a.poolRef === order.poolRef &&
        a.usdgPaid <= BigInt(order.usdgIn) && a.sharesOut >= BigInt(order.minSharesOut));
      fill = a;
    } else if (event.eventName === 'LockoutTriggered') {
      const reason = event.args.reasonCode;
      check(!reasonCode && reason >= 1 && reason <= 4);
      reasonCode = reason;
    } else {
      check(event.eventName === 'CostRebased' && !fill && !reasonCode);
      const { stock, oldCost, newCost } = event.args;
      check(!rebased.some(c => c.stock === stock) && newCost > 0n);
      rebased.push({ stock: address(stock), oldCost: String(oldCost), newCost: String(newCost) });
    }
  }
  check(used !== undefined && (fill ? used === fill.sharesOut && used > 0n : used === 0n && reasonCode === 2));
  return { outcome: fill ? 'EXECUTED' as const : 'HALT_LATCHED' as const, executed: !!fill, consumed: true,
    reasonCode, gateIndex: fill ? null : 5, halted: !!reasonCode, sharesOut: String(used),
    usdgPaid: String(fill?.usdgPaid ?? 0n), rebased };
}
function context(order: Attempt) {
  const { blockNumber: simulationBlock, ...details } = order;
  return { ...details, simulationBlock, chainId: CHAIN_ID, version: 'v2' as const, factory: FACTORY,
    delegate: DELEGATE, simulated: false, ...units };
}
export function uncertain(order: Attempt) {
  return { ...context(order), confirmed: false as const, outcome: 'UNCONFIRMED' as const,
    executed: null, consumed: null, sharesOut: null, usdgPaid: null, warning: messages.UNCONFIRMED };
}

async function inspect(rpc: Rpc, order: Attempt, wait: boolean) {
  const { txHash, executor } = order;
  let receipt = await rpc.request('eth_getTransactionReceipt', [txHash]);
  for (const ms of [125, 250, 500, 1000]) {
    if (!wait || receipt !== null) break;
    await delay(ms);
    receipt = await rpc.request('eth_getTransactionReceipt', [txHash]);
  }
  check(receipt);
  const rc = receipt as Receipt;
  const tx = await rpc.request('eth_getTransactionByHash', [txHash]) as Transaction;
  check(tx && rc && tx.hash === txHash && rc.transactionHash === txHash && word(rc.blockHash) &&
    quantity(rc.blockNumber) > BigInt(order.blockNumber) && tx.blockHash === rc.blockHash &&
    tx.blockNumber === rc.blockNumber && tx.transactionIndex === rc.transactionIndex && Array.isArray(rc.logs) &&
    address(rc.from) === executor && address(tx.from) === executor && address(rc.to) === DELEGATE &&
    address(tx.to) === DELEGATE && tx.chainId === '0x1237' && (!('chainId' in rc) || rc.chainId === tx.chainId) &&
    tx.type === '0x2' && (!('type' in rc) || rc.type === tx.type) &&
    tx.value === '0x0' && quantity(tx.nonce) === BigInt(order.nonce) && tx.input === orderData(order.account,
      { sessionId: order.sessionId, grantId: order.grantId, choice: order.choice }) &&
    quantity(tx.gas) === BigInt(order.gasLimit) && quantity(tx.maxFeePerGas) === BigInt(order.maxFeePerGas) &&
    tx.maxPriorityFeePerGas === '0x0');
  const at = Number(quantity(rc.transactionIndex));
  const s = await snapshot(rpc, order.account, rc.blockNumber);
  const list = s.head.transactions;
  check(s.head.hash === rc.blockHash && Number.isSafeInteger(at) && Array.isArray(list) &&
    list[at] === txHash && list.indexOf(txHash) === list.lastIndexOf(txHash));
  const g = await status(s, BigInt(order.sessionId));
  const item = g.candidates[Number(order.choice)];
  check(g.owner === order.owner && g.grantId === order.grantId && g.revision === order.revision &&
    g.executor === executor && g.usdgIn === order.usdgIn && g.expiresAt === order.expiresAt &&
    item && item.minSharesOut === order.minSharesOut && item.stock === order.stock && item.poolRef === order.poolRef);
  let result;
  if (rc.status === '0x0') {
    check(!rc.logs.length);
    result = { outcome: 'REVERTED' as const, executed: false, consumed: false, halted: g.halted, reasonCode: null,
      gateIndex: null, sharesOut: '0', usdgPaid: '0', rebased: [] };
  } else {
    check(rc.status === '0x1');
    result = evidence(rc, order);
    check(g.sealed && g.consumed && g.choice === order.choice && g.sharesOut === result.sharesOut &&
      g.agent === DELEGATE && g.unlockAt === order.unlockAt && g.halted === result.halted &&
      s.now < BigInt(order.expiresAt) && s.now < BigInt(order.unlockAt));
  }
  return stable(s, { ...context(order), ...result, confirmed: true as const, txStatus: Number(rc.status),
    blockNumber: g.blockNumber, blockHash: s.head.hash, transactionIndex: at, grantConsumedAtBlockEnd: g.consumed });
}

export async function confirm(rpc: Rpc, order: Attempt, wait = false) {
  try { return await inspect(rpc, order, wait); } catch { return uncertain(order); }
}

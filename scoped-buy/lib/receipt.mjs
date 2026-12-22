import { decodeEventLog, encodeAbiParameters, encodeEventTopics } from 'viem';
import { isDeepStrictEqual } from 'node:util';
import { accountABI, address, binding, canonical, delegate, FACTORY, hash, quantity,
  read, requireThat } from './chain.mjs';
import { identity, orderData, sessionNumber, verifiedId } from './order.mjs';

function event(log, abi) {
  const { eventName, args } = decodeEventLog({ abi, topics: log.topics, data: log.data, strict: true });
  const def = abi.find(e => e.type === 'event' && e.name === eventName);
  const fields = def.inputs.filter(x => !x.indexed);
  requireThat(isDeepStrictEqual(encodeEventTopics({ abi, eventName, args }), log.topics) &&
    encodeAbiParameters(fields, fields.map(f => args[f.name])) === log.data, 'Malformed event');
  return { eventName, args };
}

export function evidence(receipt, order) {
  const { account, delegate: target, grantId, executor, stock, poolRef, choice } = order;
  const sessionId = BigInt(order.session);
  let fill, halt, used, previous = -1n;
  for (const log of receipt.logs) {
    requireThat(!log.removed && quantity(log.logIndex) && BigInt(log.logIndex) > previous &&
      log.transactionHash === receipt.transactionHash && log.transactionIndex === receipt.transactionIndex &&
      log.blockHash === receipt.blockHash && log.blockNumber === receipt.blockNumber, 'Unrelated receipt event');
    previous = BigInt(log.logIndex);
    const emitter = address(log.address);
    if (emitter !== account && emitter !== target) continue;
    const { eventName, args } = event(log, emitter === target ? delegate.abi : accountABI);
    requireThat(!used && args.sessionId === sessionId, 'Unexpected session or event order');
    if (emitter === target) {
      requireThat(eventName === 'GrantConsumed' && args.account === account &&
        args.executor === executor && args.grantId === grantId && args.choice === choice, 'Wrong consumption');
      used = args;
    } else if (eventName === 'BuyExecuted') {
      requireThat(!fill && !halt && args.caller === target && args.stock === stock && args.poolRef === poolRef &&
        args.usdgPaid <= BigInt(order.usdgIn) && args.sharesOut >= BigInt(order.minSharesOut), 'Wrong fill');
      fill = args;
    } else if (eventName === 'LockoutTriggered') {
      requireThat(!halt && args.reasonCode >= 1 && args.reasonCode <= 4, 'Unexpected halt');
      halt = args;
    } else {
      requireThat(eventName === 'CostRebased' && !fill && !halt, 'Unexpected account event');
    }
  }
  requireThat(used && (fill ? used.sharesOut === fill.sharesOut && used.sharesOut > 0n :
    used.sharesOut === 0n && halt?.reasonCode === 2), 'Incomplete buy evidence');
  return {
    outcome: fill ? 'EXECUTED' : 'HALT_LATCHED', executed: !!fill, consumed: true,
    halted: !!halt, reasonCode: halt?.reasonCode ?? null, gateIndex: fill ? null : 5,
    account, session: order.session, grantId, choice, executor, caller: target, stock, poolRef,
    usdgIn: String(order.usdgIn), usdgPaid: String(fill?.usdgPaid ?? 0n), sharesOut: String(used.sharesOut),
  };
}

export async function inspect(rpc, pin, order, txHash) {
  requireThat(hash(txHash), 'Missing transaction hash');
  const { account, grantId, executor, choice, tx } = order;
  const session = sessionNumber(order.session);
  const [rc, actual] = await Promise.all([
    rpc('eth_getTransactionReceipt', [txHash]), rpc('eth_getTransactionByHash', [txHash]),
  ]);
  requireThat(rc && actual && actual.hash === txHash && rc.transactionHash === txHash &&
    address(actual.from) === executor && address(rc.from) === executor && tx.from === executor &&
    address(actual.to) === pin.address && address(rc.to) === pin.address && tx.to === pin.address &&
    order.delegate === pin.address && order.deployment === pin.transactionHash && order.codeHash === pin.codeHash &&
    order.factory === FACTORY && order.chainId === pin.chainId && actual.chainId === '0x1237' &&
    actual.input === tx.data && actual.input === orderData(account, session, grantId, choice) &&
    actual.nonce === tx.nonce && actual.value === '0x0' && quantity(rc.blockNumber) && hash(rc.blockHash) &&
    actual.blockHash === rc.blockHash && actual.blockNumber === rc.blockNumber && quantity(rc.transactionIndex) &&
    actual.transactionIndex === rc.transactionIndex && Array.isArray(rc.logs), 'Unconfirmed transaction');

  const block = await canonical(rpc, rc.blockNumber, rc.blockHash);
  requireThat(block.transactions[Number(rc.transactionIndex)] === txHash, 'Missing block transaction');
  await binding(rpc, pin, block.number);
  const owner = await identity(rpc, block.number, account);
  requireThat(owner === order.owner, 'Account owner mismatch');
  let result;
  if (rc.status === '0x0') {
    requireThat(rc.logs.length === 0, 'Revert with events');
    result = { outcome: 'REVERTED', executed: false, consumed: false };
  } else {
    requireThat(rc.status === '0x1', 'Unknown transaction status');
    result = evidence(rc, order);
    const g = await read(rpc, block.number, pin.address, delegate.abi, 'grant', [account, session]);
    const item = g.terms.candidates[choice];
    requireThat(verifiedId(pin, account, session, owner, g) === grantId && g.consumed && g.choice === choice &&
      g.sharesOut === BigInt(result.sharesOut) && g.terms.executor === executor &&
      g.terms.usdgIn === BigInt(order.usdgIn) && item.stock === order.stock && item.poolRef === order.poolRef &&
      item.minSharesOut === BigInt(order.minSharesOut), 'Mismatch with consumed grant');
  }
  await canonical(rpc, block.number, block.hash);
  return { ...result, txHash, block: block.number, blockHash: block.hash };
}

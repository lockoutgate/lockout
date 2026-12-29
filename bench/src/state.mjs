import assert from 'node:assert/strict';
import { actors } from './anvil.mjs';
import { BOND, CASH } from './chain.mjs';
import { ZERO, returned } from './abi.mjs';

export const reasons = [null, 'REALIZED_LOSS', 'MTM_LOSS', 'LOSS_STREAK', 'MAX_TRADES', 'MANUAL_HALT', 'EMERGENCY_BROKEN'];
const scaled = 10n ** 20n;
const ceil = (a, b) => (a + b - 1n) / b;
const add = (o, k, n) => { o[k] = String(BigInt(o[k]) + n); };
const accountFields = ['sealed_', 'halted', 'sessionBroken', 'sessionId', 'unlockAt', 'cooldownUntil', 'bondAmount',
  'trackedUsdg', 'totalOpenCostBasisUsdg', 'realizedPnlUsdg', 'consecutiveLosses', 'sessionTradeCount'];

export async function inspect(chain) {
  const { account, stock, plain } = chain.at;
  const specs = {
    ...Object.fromEntries(accountFields.map(k => [k, ['account', k]])),
    rules: ['account', 'sessionRules'], unrealized: ['account', 'currentUnrealizedLossUsdg'],
    effectiveLoss: ['account', 'effectiveTotalLossUsdg'],
    stockShares: ['account', 'trackedShares', [stock]], stockCost: ['account', 'costBasisUsdg', [stock]],
    plainShares: ['account', 'trackedShares', [plain]], plainCost: ['account', 'costBasisUsdg', [plain]],
    cash: ['cash', 'balanceOf', [account]], stockBalance: ['stock', 'balanceOf', [account]],
    plainBalance: ['plain', 'balanceOf', [account]], ownerCash: ['cash', 'balanceOf', [actors.owner]],
    ownerBond: ['bond', 'balanceOf', [actors.owner]], heldBond: ['bond', 'balanceOf', [account]],
    supply: ['bond', 'totalSupply'], price: ['feed', 'price'], age: ['feed', 'age'],
    ask: ['pool', 'ask'], bid: ['pool', 'bid'], blocked: ['directory', 'isBlocked', [account]],
    paused: ['stock', 'paused'], oraclePaused: ['stock', 'oraclePaused'],
  };
  const s = await chain.read('state', specs);
  assert.equal(s.cash, s.trackedUsdg);
  assert.equal(s.stockBalance, s.stockShares);
  assert.equal(s.plainBalance, s.plainShares);
  assert.equal(s.heldBond, s.bondAmount);
  assert.equal(BigInt(s.stockCost) + BigInt(s.plainCost), BigInt(s.totalOpenCostBasisUsdg));
  const price = BigInt(s.price), mark = BigInt(s.stockShares) * price / scaled;
  const loss = price > 0n && mark < BigInt(s.stockCost) ? BigInt(s.stockCost) - mark : 0n;
  const effective = loss - BigInt(s.realizedPnlUsdg);
  assert.equal(BigInt(s.unrealized), loss);
  assert.equal(BigInt(s.effectiveLoss), effective > 0n ? effective : 0n);
  return s;
}

export function initial(state) {
  assert.equal(state.sessionId, '0');
  assert.equal(state.sealed_, false);
  assert.equal(state.halted, false);
  assert.equal(state.sessionBroken, false);
  assert.equal(state.trackedUsdg, CASH);
  assert.equal(state.totalOpenCostBasisUsdg, '0');
  assert.equal(state.stockShares, '0');
  assert.equal(state.plainShares, '0');
  assert.equal(state.price, '10000000000');
  assert.equal(state.ask, '100000000');
  assert.equal(state.bid, state.ask);
  assert.equal(state.age, '0');
  assert.equal(state.heldBond, '0');
  assert.equal(state.ownerBond, state.supply);
  assert(!state.paused && !state.oraclePaused && !state.blocked);
}

function tighten(old, next) {
  for (const [k, x] of Object.entries(old)) {
    const y = next[k];
    if (typeof x === 'boolean') assert(!x || y);
    else if (k === 'cooldownSec') assert(BigInt(y) >= BigInt(x));
    else if (x === '0' && k !== 'maxSlippageBps') continue;
    else assert(BigInt(y) <= BigInt(x) && (x === '0' || y !== '0'));
  }
}

// A buy is the only event at which the three M3 predicates are evaluated.
// The cost ledger spans sessions. Repricing alone can put it above the limit.
export function checkBuy(state, args, tx, logIndex) {
  const paid = BigInt(args.usdgPaid);
  const before = BigInt(state.totalOpenCostBasisUsdg);
  const after = before + paid;
  const { maxPerTradeUsdg, maxOpenCostBasisUsdg } = state.rules;
  const proof = { sessionId: args.sessionId, tx: tx.hash, logIndex, paid: args.usdgPaid,
    before: String(before), after: String(after), maxPerTradeUsdg, maxOpenCostBasisUsdg,
    priorHalt: state.halted, violation: state.halted || paid > BigInt(maxPerTradeUsdg) ||
      after > BigInt(maxOpenCostBasisUsdg) };
  assert(!proof.violation, 'M3 violation at buy log ' + logIndex);
  return proof;
}

export function accountEvents(tx) {
  return tx.events.filter(event => event.emitter === 'account');
}

function requireEvents(actual, expected) {
  assert.deepEqual(actual.map(e => e.name), expected, 'Unexpected account receipt sequence');
}

function transfers(tx, expected) {
  assert.deepEqual(tx.events.filter(e => e.emitter !== 'account').map(e => {
    assert.equal(e.name, 'Transfer');
    return [e.emitter, e.args.from, e.args.to, e.args.value];
  }), expected, 'Token transfers differ from account receipt');
}

function checkHalt(a, before, after, action) {
  const reason = Number(a.reasonCode);
  assert.equal(a.realizedPnlUsdg, after.realizedPnlUsdg);
  assert.equal(a.unrealizedLossUsdg, after.unrealized);
  const cap = BigInt(after.rules.maxDailyLossUsdg);
  let expected;
  if (action.op === 'break') expected = 6;
  else if (action.op === 'buy' && BigInt(before.effectiveLoss) >= cap) expected = 2;
  else if (BigInt(after.realizedPnlUsdg) <= -cap) expected = 1;
  else if (BigInt(after.effectiveLoss) >= cap) expected = 2;
  else if (+after.rules.maxConsecutiveLosses && +after.consecutiveLosses >= +after.rules.maxConsecutiveLosses) expected = 3;
  else if (+after.rules.maxTradesPerSession && +after.sessionTradeCount >= +after.rules.maxTradesPerSession) expected = 4;
  assert.equal(reason, expected, 'Latch reason differs from effective loss, streak or count');
}

// Compare the ordered receipt with both sides of the actual state transition.
export function reconcile(chain, before, after, action, tx, preview) {
  const at = chain.at, events = accountEvents(tx);
  const s = structuredClone(before);
  const proofs = [];
  if (tx.status === 'revert') {
    assert.equal(preview.verdict, 'REVERT');
    assert.equal(tx.output.slice(0, 10), preview.errorSelector);
    assert.deepEqual(before, after);
    return proofs;
  }
  if (preview) assert.notEqual(preview.verdict, 'REVERT');
  const asset = action.asset;
  const pool = asset === 'plain' ? at.plainPool : at.pool;
  const nextId = String(BigInt(s.sessionId) + 1n);
  const halt = events.find(e => e.name === 'LockoutTriggered');
  const atEnd = halt ? ['LockoutTriggered'] : [];
  const rebases = events.filter(e => e.name === 'CostRebased').map(e => e.name);
  switch (action.op) {
    case 'seal':
      requireEvents(events, [...(before.stockShares !== '0' && BigInt(before.price) > 0n ? ['CostRebased'] : []), 'SessionSealed']);
      transfers(tx, [['bond', actors.owner, at.account, BOND]]);
      break;
    case 'tighten': requireEvents(events, [...rebases, 'RulesTightened', ...atEnd]); transfers(tx, []); break;
    case 'release':
      requireEvents(events, ['SessionReleased']);
      transfers(tx, s.sessionBroken ? [] : [['bond', at.account, actors.owner, BOND]]);
      break;
    case 'break':
      requireEvents(events, [...rebases, 'SessionBrokenAndBurned', 'LockoutTriggered', 'Withdrawn']);
      transfers(tx, [['bond', at.account, ZERO, BOND], ['cash', at.account, actors.owner, action.amount]]);
      break;
    case 'buy': {
      const out = returned(chain.artifact('account'), 'buy', tx.output);
      assert.equal(out, preview.sharesOut);
      assert.equal(preview.reasonCode, halt?.args.reasonCode ?? '0');
      if (preview.verdict === 'HALT_LATCHED') {
        assert.equal(out, '0');
        assert.equal(preview.gateIndex, 5);
        requireEvents(events, [...rebases, 'LockoutTriggered']);
        transfers(tx, []);
      } else {
        requireEvents(events, [...rebases, 'BuyExecuted', ...atEnd]);
        transfers(tx, [[asset, pool, at.account, out], ['cash', at.account, pool, action.amount]]);
      }
      break;
    }
    case 'sell': {
      const out = returned(chain.artifact('account'), 'sell', tx.output);
      assert.equal(out, preview.usdgOut);
      requireEvents(events, [...rebases, ...atEnd, 'SellExecuted']);
      transfers(tx, [['cash', pool, at.account, out], [asset, at.account, pool, action.amount]]);
      break;
    }
    case 'price': s.price = action.price; s.age = action.age; break;
    case 'quote': s.ask = action.ask; s.bid = action.bid; break;
    case 'flags': s.paused = action.paused; s.oraclePaused = action.oracle; break;
    case 'block': s.blocked = true; break;
    default: throw new Error('Unsupported transition');
  }
  if (tx.kind.split('.')[0] !== 'account') assert.deepEqual(tx.events, []);
  for (const { name, args: a, logIndex } of events) {
    if (name !== 'Withdrawn') {
      assert.equal(a.sessionId, action.op === 'seal' ? nextId : s.sessionId, 'Wrong event session');
      if (action.op !== 'seal') assert(s.sealed_);
    }
    switch (name) {
      case 'CostRebased': {
        assert.equal(a.stock, at.stock);
        assert.equal(a.oldCost, s.stockCost);
        const cost = ceil(BigInt(s.stockShares) * BigInt(s.price), scaled);
        assert.equal(a.newCost, String(cost));
        add(s, 'totalOpenCostBasisUsdg', cost - BigInt(s.stockCost));
        s.stockCost = a.newCost;
        break;
      }
      case 'SessionSealed':
        assert(!s.sealed_ && +a.unlockAt >= tx.timestamp + 3600 && +a.unlockAt <= tx.timestamp + 604800);
        assert.equal(+a.unlockAt, action.bell);
        assert.equal(a.bondAmount, BOND);
        assert.deepEqual(a.rules, action.rules);
        Object.assign(s, { sealed_: true, sessionBroken: false, halted: false, sessionId: nextId, unlockAt: a.unlockAt,
          rules: a.rules, bondAmount: BOND, heldBond: BOND, realizedPnlUsdg: '0', consecutiveLosses: '0',
          sessionTradeCount: '0', cooldownUntil: '0' });
        add(s, 'ownerBond', -BigInt(BOND));
        break;
      case 'RulesTightened':
        assert.deepEqual(a.rules, action.rules);
        tighten(s.rules, a.rules);
        s.rules = a.rules;
        break;
      case 'BuyExecuted': {
        proofs.push(checkBuy(s, a, tx, logIndex));
        assert(tx.timestamp < +s.unlockAt && tx.timestamp >= +s.cooldownUntil);
        assert.equal(a.caller, actors[action.actor]);
        assert.equal(a.stock, at[asset]);
        assert.equal(a.poolRef, tx.args[3]);
        assert.equal(a.usdgPaid, action.amount, 'Buy payment differs from the settled order');
        assert.equal(a.sharesOut, preview.sharesOut);
        assert(BigInt(a.sharesOut) > 0n && BigInt(a.sharesOut) >= BigInt(action.minOut));
        add(s, 'trackedUsdg', -BigInt(a.usdgPaid));
        add(s, 'totalOpenCostBasisUsdg', BigInt(a.usdgPaid));
        add(s, asset + 'Cost', BigInt(a.usdgPaid));
        add(s, asset + 'Shares', BigInt(a.sharesOut));
        add(s, 'sessionTradeCount', 1n);
        break;
      }
      case 'SellExecuted': {
        assert.equal(a.caller, actors[action.actor]);
        assert.equal(a.stock, at[asset]);
        assert.equal(a.poolRef, tx.args[3]);
        assert.equal(a.sharesPaid, action.amount);
        assert.equal(a.usdgOut, preview.usdgOut);
        assert(BigInt(a.usdgOut) >= BigInt(action.minOut));
        const shares = BigInt(s[asset + 'Shares']), paid = BigInt(a.sharesPaid);
        assert(paid > 0n && paid <= shares);
        const removed = ceil(BigInt(s[asset + 'Cost']) * paid, shares);
        const pnl = BigInt(a.usdgOut) - removed;
        assert.equal(a.tradePnl, String(pnl));
        assert.equal(a.tradePnl, preview.tradePnl);
        add(s, 'totalOpenCostBasisUsdg', -removed);
        add(s, asset + 'Cost', -removed);
        add(s, asset + 'Shares', -paid);
        add(s, 'trackedUsdg', BigInt(a.usdgOut));
        add(s, 'realizedPnlUsdg', pnl);
        if (pnl < -1n) {
          add(s, 'consecutiveLosses', 1n);
          if (+s.rules.cooldownSec) s.cooldownUntil = String(Math.max(+s.cooldownUntil, tx.timestamp + +s.rules.cooldownSec));
        } else if (pnl >= 0n) s.consecutiveLosses = '0';
        break;
      }
      case 'LockoutTriggered':
        assert(!s.halted || s.sessionBroken);
        checkHalt(a, before, after, action);
        s.halted = true;
        break;
      case 'SessionReleased':
        assert(tx.timestamp >= +s.unlockAt);
        assert.equal(a.refundedBond, s.heldBond);
        assert.equal(a.finalRealizedPnl, s.realizedPnlUsdg);
        assert.equal(a.wasHalted, s.halted);
        add(s, 'ownerBond', BigInt(s.heldBond));
        Object.assign(s, { sealed_: false, sessionBroken: false, halted: false, bondAmount: '0', heldBond: '0' });
        break;
      case 'SessionBrokenAndBurned':
        assert(!s.sessionBroken && tx.timestamp < +s.unlockAt);
        assert.equal(a.burnedBond, s.heldBond);
        add(s, 'supply', -BigInt(s.heldBond));
        Object.assign(s, { sessionBroken: true, bondAmount: '0', heldBond: '0' });
        break;
      case 'Withdrawn':
        assert.equal(a.token, at.cash);
        assert.equal(a.amount, action.amount);
        add(s, 'trackedUsdg', -BigInt(a.amount));
        add(s, 'ownerCash', BigInt(a.amount));
        break;
      default: throw new Error('Unexpected account event');
    }
  }
  // These five reads were independently checked against the ledger in inspect.
  for (const field of ['cash', 'stockBalance', 'plainBalance', 'unrealized', 'effectiveLoss']) s[field] = after[field];
  assert.deepEqual(s, after, 'Receipt reconstruction differs from on-chain state');
  return proofs;
}

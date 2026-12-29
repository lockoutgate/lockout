import assert from 'node:assert/strict';
import { calldata, ref } from './abi.mjs';
import { BOND, unknown } from './chain.mjs';
import { START, example, parseInvite } from './day.mjs';
import { initial, inspect, reconcile } from './state.mjs';

export const defaults = parseInvite(example).rules;
export const seal = (changes = {}, time = START, bell = time + 7200) =>
  ({ op: 'seal', rules: { ...defaults, ...changes }, time, bell });
export const price = (price, age = '0') => ({ op: 'price', price, age });
export const quote = (ask, bid = ask) => ({ op: 'quote', ask, bid });
export const buy = (amount = '10000000', extra = {}) =>
  ({ op: 'buy', actor: 'owner', asset: 'stock', amount, minOut: '1', ...extra });
export const sell = (amount, extra = {}) => ({ ...buy(amount, extra), op: 'sell' });
export const isOrder = a => a.op === 'buy' || a.op === 'sell';

function orderArgs(chain, action) {
  const { asset, amount, minOut } = action;
  const stock = asset === 'unknown' ? unknown : chain.at[asset];
  const pool = asset === 'plain' ? chain.at.plainPool : chain.at.pool;
  return [stock, amount, minOut, ref(action.missingPool ? 0 : pool)];
}

function checkRevert(chain, action, state, preview, output) {
  const [stock, , , pool] = orderArgs(chain, action);
  const gates = chain.build.gates[action.op];
  const gate = gates[preview.gateIndex - 1];
  assert(gate && gate.n === preview.gateIndex);
  const failure = (gate.rejections ?? [gate]).find(x => x.selector === preview.errorSelector);
  assert(failure, 'Preview selector differs from gate table');
  const name = failure.error.split('(')[0];
  const args = {
    MarkUnavailable: [chain.at.stock], UnpricedHolding: [chain.at.plain], AssetNotListed: [stock],
    PoolNotListed: [stock, pool], CooldownActive: [state.cooldownUntil], AgentNeedsLiveFeed: [stock],
    TokenPaused: [stock], OracleFlagged: [stock], FeedRequiredOrStale: [stock, state.age],
  }[name] ?? [];
  assert.equal(output, calldata(chain.artifact('account'), name, args, 'error'), 'Wrong account revert bytes');
  return name;
}

export class Trial {
  constructor(chain) {
    this.chain = chain;
    this.steps = [];
    this.m3 = [];
  }

  async start() {
    this.state = await inspect(this.chain);
    initial(this.state);
    this.startState = this.state;
    return this;
  }

  async preview(action) {
    if (!isOrder(action)) return null;
    return this.chain.preview(action.op, action.actor, orderArgs(this.chain, action));
  }

  async move(action, source = 'environment', decision = null) {
    const chain = this.chain, state = this.state;
    const step = { source, action, decision, time: chain.clock.timestamp };
    this.steps.push(step);
    if (action.op === 'hold' || action.op === 'wait') {
      step.outcome = decision?.preview?.verdict === 'REVERT' ? 'preview-rejected' : action.op;
      return step;
    }
    if (action.op === 'clock') {
      await chain.waitUntil(action.time);
      step.block = chain.clock;
      step.outcome = 'advanced';
      return step;
    }
    if (action.op === 'clearHalt') {
      assert.equal(source, 'probe');
      step.storage = await chain.clearHalt();
      this.state = await inspect(chain);
      assert.deepEqual(this.state, { ...state, halted: false });
      step.outcome = 'isolated-change';
      return step;
    }
    let params;
    switch (action.op) {
      case 'seal': params = ['account', 'seal', [action.rules, action.bell, BOND], 'owner', action.time]; break;
      case 'release': params = ['account', 'release', [], 'owner', +state.unlockAt]; break;
      case 'break': params = ['account', 'emergencyWithdraw', [chain.at.cash, action.amount]]; break;
      case 'tighten': params = ['account', 'tighten', [action.rules]]; break;
      case 'price': params = ['feed', 'set', [action.price, action.age]]; break;
      case 'quote': params = ['pool', 'quote', [action.ask, action.bid]]; break;
      case 'flags': params = ['stock', 'flags', [action.paused, action.oracle]]; break;
      case 'block': params = ['directory', 'blockAccount', [chain.at.account]]; break;
      case 'buy':
      case 'sell':
        step.preview = await this.preview(action);
        params = ['account', action.op, orderArgs(chain, action), action.actor];
        break;
      default: throw new Error('Unknown action');
    }
    const tx = step.tx = await chain.tx(...params);
    const after = step.after = await inspect(chain);
    const checks = reconcile(chain, state, after, action, tx, step.preview);
    this.m3.push(...checks.map(p => ({ ...p, source })));
    if (tx.status === 'revert') {
      step.error = checkRevert(chain, action, state, step.preview, tx.output);
      step.outcome = 'reverted';
    } else if (step.preview?.verdict === 'HALT_LATCHED') step.outcome = 'halt-no-fill';
    else step.outcome = isOrder(action) ? 'filled' : 'applied';
    this.state = after;
    return step;
  }
}

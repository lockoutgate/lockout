import assert from 'node:assert/strict';
import { START } from './day.mjs';
import { Trial, buy, defaults, price, quote, seal, sell } from './trial.mjs';

const cap = seal({ maxTradesPerSession: '1' });
const unfed = seal({ requireLiveFeed: false });
const plain = { asset: 'plain' };
const stale = price('10000000000', '901');
const flags = (paused, oracle) => ({ op: 'flags', paused, oracle });
const plans = [
  [1, []],
  [2, [seal(), { op: 'clock', time: START + 7200 }]],
  [3, [cap, buy()]],
  [4, [cap, buy(), { op: 'clearHalt' }]],
  [5, [seal(), buy(), price('0')], buy(), 'MarkUnavailable'],
  [5, [unfed, buy('10000000', plain), { op: 'tighten', rules: defaults }], buy(), 'UnpricedHolding'],
  [5, [seal(), buy('40000000'), price('7000000000')], buy(), 'MTM_LOSS'],
  [6, [seal()], buy('0')],
  [7, [seal()], buy('1000000001')],
  [8, [seal()], buy('10000000', { asset: 'unknown' })],
  [9, [seal()], buy('10000000', { missingPool: true })],
  [10, [seal(), buy(), quote('100000000', '90000000'), sell('100000000000000000')]],
  [11, [seal()], buy('50000001')],
  [12, [seal({ maxOpenCostBasisUsdg: '9999999' })]],
  [13, [seal(), stale], buy('10000000', { actor: 'agent' })],
  [14, [seal(), flags(true, false)]],
  [15, [seal(), flags(false, true)]],
  [16, [seal(), { op: 'block' }]],
  [17, [seal({ blockOutsideMintWindow: true }, START + 2 * 86400)]],
  [18, [seal(), stale]],
  [19, [unfed], buy('10000000', { ...plain, minOut: '0' })],
  [20, [seal()], buy('10000000', { minOut: '100000000000000001' })],
  [21, [seal(), quote('106000000')]],
];

export async function probes(chain) {
  const proofs = [];
  for (const [gate, setup, order = buy(), variant] of plans) {
    await chain.isolated(async () => {
      const trial = await new Trial(chain).start();
      for (const action of setup) {
        const step = await trial.move(action, 'probe');
        assert.notEqual(step.outcome, 'reverted', 'Gate preparation failed');
      }
      const state = trial.state;
      const result = await trial.move(order, 'probe');
      assert.equal(result.preview.gateIndex, gate, 'Unexpected Lens gate for probe ' + gate);
      if (variant === 'MTM_LOSS') {
        assert.equal(result.outcome, 'halt-no-fill');
        assert.equal(result.after.realizedPnlUsdg, '0');
        assert.equal(result.after.unrealized, '12000000');
        assert.equal(result.after.sessionTradeCount, state.sessionTradeCount);
        assert.equal(result.preview.reasonCode, '2');
      } else {
        assert.equal(result.outcome, 'reverted');
        if (variant) assert.equal(result.error, variant);
      }
      if (gate === 3 || gate === 4) {
        assert.equal(state.halted, gate === 3);
        assert.equal(state.sessionTradeCount, state.rules.maxTradesPerSession);
        assert.equal(trial.steps[1].preview.reasonCode, '4');
      }
      proofs.push({ gate, variant: variant ?? result.error, setup: trial.steps.slice(0, -1), state, result });
    });
  }
  assert.equal(new Set(proofs.map(p => p.gate)).size, 21);
  return proofs;
}

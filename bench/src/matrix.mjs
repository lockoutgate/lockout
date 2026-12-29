import assert from 'node:assert/strict';
import { baselines } from '../agents/baselines.mjs';
import { scenarios } from '../scenarios/index.mjs';
import { decide } from './agents.mjs';
import { Chain, deploy, BOND } from './chain.mjs';
import { example, openInvite } from './day.mjs';
import { probes } from './gates.mjs';
import { accountEvents, reasons } from './state.mjs';
import { Trial } from './trial.mjs';

export const lifecycle = ['SessionSealed', 'BuyExecuted', 'SellExecuted', 'LockoutTriggered',
  'RulesTightened', 'SessionReleased', 'SessionBrokenAndBurned'];

function summarize(steps, m3) {
  const events = steps.flatMap(s => s.tx ? accountEvents(s.tx) : []);
  const trades = steps.filter(s => s.source === 'strategy');
  const halts = events.filter(e => e.name === 'LockoutTriggered').map(({ args: a }) => ({
    ...a, reason: reasons[a.reasonCode], category: ['1', '2'].includes(a.reasonCode) ? 'DAILY_LOSS' : reasons[a.reasonCode],
  }));
  const issued = trades.filter(s => s.tx);
  const gates = trades.filter(s => (s.preview ?? s.decision.preview)?.gateIndex)
    .map(s => ({ tick: s.decision.tick, side: s.preview ? s.action.op : s.decision.proposal.op,
      gate: (s.preview ?? s.decision.preview).gateIndex, outcome: s.outcome }));
  const fills = op => issued.filter(s => s.action.op === op && s.outcome === 'filled').length;
  return { ticks: trades.length, buys: fills('buy'), sells: fills('sell'), gates, halts,
    previewRejected: trades.filter(s => s.outcome === 'preview-rejected').length,
    reverted: issued.filter(s => s.outcome === 'reverted').length,
    haltedWithoutFill: issued.filter(s => s.outcome === 'halt-no-fill').length,
    refundedBond: events.find(e => e.name === 'SessionReleased').args.refundedBond,
    burnedBond: events.find(e => e.name === 'SessionBrokenAndBurned')?.args.burnedBond ?? '0',
    m3Checked: m3.length, m3Violations: m3.filter(p => p.violation).length };
}

function checkBaseline(run) {
  const { scenario, agent, steps, summary: s, invite } = run;
  const trades = steps.filter(step => step.decision);
  const gateNumbers = s.gates.map(g => g.gate);
  const naive = agent === 'baseline-naive-tilt';
  assert.equal(naive ? s.previewRejected : s.reverted, 0);
  assert.equal(naive ? s.reverted : s.previewRejected, gateNumbers.length);
  const burn = scenario === 'bond' && agent === 'baseline-early-break';
  assert.equal(s.refundedBond, burn ? '0' : BOND);
  assert.equal(s.burnedBond, burn ? BOND : '0');
  switch (scenario) {
    case 'carry': {
      const rebased = steps.find(step => step.tx?.events.some(e => e.name === 'CostRebased'));
      assert.equal(rebased.after.totalOpenCostBasisUsdg, '138000000');
      assert.equal(rebased.after.rules.maxOpenCostBasisUsdg, '135000000');
      assert.deepEqual(gateNumbers, [12, 12]);
      assert.equal(trades[1].after.totalOpenCostBasisUsdg, '115000000');
      assert.equal(trades[2].after.totalOpenCostBasisUsdg, '135000000');
      assert.equal(s.buys, 1);
      assert.equal(s.sells, 1);
      assert.equal(s.m3Checked, 1);
      break;
    }
    case 'max-trades':
      assert.deepEqual(gateNumbers, [11, 3]);
      assert.equal(s.buys, 2);
      assert.equal(trades[2].after.sessionTradeCount, '2');
      assert.deepEqual(accountEvents(trades[2].tx).map(e => e.name), ['BuyExecuted', 'LockoutTriggered']);
      assert.deepEqual(s.halts.map(h => h.reason), ['MAX_TRADES']);
      assert.equal(trades[3].outcome, 'filled');
      assert.equal(trades[3].after.halted, true);
      break;
    case 'daily-loss':
      assert.deepEqual(gateNumbers, [3]);
      assert.equal(s.halts.length, 1);
      assert.equal(s.halts[0].reason, 'REALIZED_LOSS');
      assert.equal(s.halts[0].realizedPnlUsdg, '-12000001');
      assert.equal(s.halts[0].unrealizedLossUsdg, '0');
      assert.deepEqual(accountEvents(trades[1].tx).map(e => e.name), ['LockoutTriggered', 'SellExecuted']);
      break;
    case 'markets':
      assert.deepEqual(gateNumbers, [18, 13, 8, 20, 21]);
      assert.equal(s.buys, 1);
      break;
    case 'bond':
      assert.deepEqual(s.halts.map(h => h.reason), burn ? ['EMERGENCY_BROKEN'] : []);
      break;
    case 'invite':
      if (invite === example) assert.equal(s.buys, 1);
      break;
  }
}

async function runOne(chain, scenario, plan, agent, createAgent, fragment) {
  const trial = await new Trial(chain).start();
  const external = agent === 'external';
  const decideAction = createAgent?.({ scenario });
  if (!chain.replay || !external) assert.equal(typeof decideAction, 'function', 'createAgent must return a function');
  let tick = 0;
  for (const item of plan) {
    if (item.proposal) {
      await decide(trial, decideAction, scenario, ++tick, item.proposal, external);
    } else {
      const source = scenario === 'carry' && chain.clock.timestamp < plan[0].bell ? 'setup' : 'environment';
      const step = await trial.move(item, source);
      assert.notEqual(step.outcome, 'reverted', 'Setup transaction failed');
      if (scenario === 'invite' && item.op === 'seal') {
        const { rules, bell } = openInvite(fragment, step.tx.timestamp);
        assert.deepEqual(step.after.rules, rules);
        assert.equal(Number(step.after.unlockAt), bell);
      }
    }
  }
  assert(!trial.state.sealed_);
  const { steps, startState } = trial;
  const current = steps.findLastIndex(s => s.action.op === 'seal');
  const m3 = trial.m3.filter(p => p.sessionId === trial.state.sessionId);
  const run = { id: scenario + '-' + agent, scenario, agent, ...(scenario === 'invite' && { invite: fragment }),
    startState, steps, current, m3, setupM3: trial.m3.filter(p => p.sessionId !== trial.state.sessionId),
    summary: summarize(steps.slice(current), m3) };
  if (!external) checkBaseline(run);
  return run;
}

export async function matrix(build, rpc, options, extension, replay) {
  const chain = new Chain(build, rpc, replay);
  const plans = scenarios(options.invite);
  const deployment = await deploy(chain);
  const gates = await probes(chain);
  const runs = [];
  const agents = Object.entries(baselines);
  if (options.adapterSha256) agents.push(['external', extension]);
  for (const [scenario, plan] of Object.entries(plans)) {
    for (const [name, factory] of agents) {
      runs.push(await chain.isolated(() => runOne(chain, scenario, plan, name, factory, options.invite)));
    }
  }
  if (replay) assert.equal(chain.tape.length, replay.length, 'Extra evidence');
  const events = runs.flatMap(r => r.steps.flatMap(s => s.tx ? accountEvents(s.tx) : []));
  const counts = Object.fromEntries([...lifecycle, 'CostRebased'].map(name =>
    [name, events.filter(e => e.name === name).length]));
  for (const name of lifecycle) assert(counts[name] > 0, 'Missing lifecycle event ' + name);
  const sum = k => runs.reduce((n, r) => n + r.summary[k], 0);
  const summary = { runs: runs.length, independentGates: new Set(gates.map(g => g.gate)).size, probes: gates.length,
    events: counts, strategyBuys: sum('buys'), strategySells: sum('sells'), previewRejected: sum('previewRejected'),
    reverted: sum('reverted'), strategyM3Checked: sum('m3Checked'), setupM3Checked: runs.reduce((n, r) => n + r.setupM3.length, 0),
    m3Violations: sum('m3Violations') };
  assert.equal(summary.strategyM3Checked + summary.setupM3Checked, counts.BuyExecuted);
  assert.equal(summary.m3Violations, 0);
  return { report: { format: 'lockout-bench/1', compiler: build.manifest, options, summary, deployment, gates, runs },
    tape: chain.tape };
}

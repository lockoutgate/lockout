import assert from 'node:assert/strict';
import { accountEvents } from './state.mjs';

const message = (role, timestamp, payload, more = {}) => ({ type: 'message',
  message: { role, timestamp, content: typeof payload === 'string' ? payload : JSON.stringify(payload), ...more } });
const lines = rows => rows.map(row => JSON.stringify(row) + '\n').join('');
const has = (step, name) => step.tx && accountEvents(step.tx).some(e => e.name === name);

function rowsFor(run, account) {
  const { id, agent: model } = run;
  const steps = run.steps.slice(run.current);
  const seal = steps[0], release = steps.at(-1), latch = steps.find(s => has(s, 'LockoutTriggered'));
  assert(has(seal, 'SessionSealed') && has(release, 'SessionReleased'));
  const sessionId = seal.after.sessionId;
  const header = { type: 'session', harness: 'lockout-bench', id, name: run.scenario + ' / ' + model, chainId: 4663,
    account, model, sessionId, sealTx: seal.tx.hash, latchTx: latch?.tx.hash ?? null, releaseTx: release.tx.hash,
    refundedBondLockout: run.summary.refundedBond, burnedBondLockout: run.summary.burnedBond,
    finalRealizedPnlUsdg: release.after.realizedPnlUsdg, m3Violations: run.summary.m3Violations };
  const rows = [header];
  let state;
  for (const { source, action, decision, time, tx, outcome, preview, after } of steps) {
    const timestamp = (tx?.timestamp ?? time) * 1000;
    const receipt = tx && { transactionHash: tx.hash, receiptHash: tx.receiptHash, block: tx.number,
      status: tx.status, output: tx.output, events: accountEvents(tx) };
    if (source !== 'strategy') {
      rows.push(message('system', timestamp, { source, action, receipt }));
    } else {
      const { tick, proposal } = decision;
      rows.push(message('user', timestamp, { scenario: run.scenario, tick, timestamp: time, state, proposal }));
      const calls = [];
      if (decision.preview) calls.push(['preview_' + proposal.op, proposal, decision.preview]);
      calls.push([action.op, action, { outcome, preview: preview ?? null, receipt: receipt ?? null }]);
      const toolCalls = calls.map(([name, args], i) => ({ id: id + '-t' + tick + '-c' + (i + 1),
        function: { name, arguments: JSON.stringify(args) } }));
      rows.push(message('assistant', timestamp, '', { model, toolCalls }));
      calls.forEach(([name, , result], i) => {
        rows.push(message('tool', timestamp, result, { name, toolCallId: toolCalls[i].id }));
      });
      if (receipt?.events.some(e => e.name === 'LockoutTriggered')) {
        rows.push(message('system', timestamp, { source, receipt }));
      }
    }
    state = after ?? state;
  }
  return rows;
}

export function verifyTrace(bytes, run, account) {
  const rows = bytes.trimEnd().split('\n').map(s => JSON.parse(s));
  const [header, ...messages] = rows;
  assert(header.type === 'session' && header.harness === 'lockout-bench' && header.id === run.id &&
    header.account === account && header.chainId === 4663 && header.model === run.agent, 'Invalid STS header');
  let last = 0, tick = 0, count = 0, next = 'user';
  const used = new Set(), pending = [];
  for (const { type, message: m } of messages) {
    assert(type === 'message' && typeof m.content === 'string' && Number.isSafeInteger(m.timestamp) &&
      m.timestamp >= last, 'Invalid STS message time');
    if (m.role === 'system') {
      assert(next === 'user' && !pending.length, 'Unexpected system receipt');
    } else {
      assert.equal(m.role, next, 'Wrong STS role order');
      if (next === 'user') {
        assert.equal(JSON.parse(m.content).tick, ++tick);
        next = 'assistant';
      } else if (next === 'assistant') {
        assert.equal(m.model, run.agent);
        assert.equal(m.timestamp, last);
        assert(m.toolCalls.length > 0);
        for (const call of m.toolCalls) {
          assert(call.id && !used.has(call.id), 'Duplicate STS call');
          JSON.parse(call.function.arguments);
          used.add(call.id);
          pending.push(call);
        }
        next = 'tool';
      } else {
        const call = pending.shift();
        assert.equal(m.timestamp, last);
        assert(call && m.toolCallId === call.id && m.name === call.function.name, 'Unmatched STS result');
        JSON.parse(m.content);
        count++;
        if (!pending.length) next = 'user';
      }
    }
    last = m.timestamp;
  }
  assert(next === 'user' && !pending.length && tick === run.summary.ticks && count === used.size, 'Incomplete STS trace');
  assert.equal(bytes, lines(rowsFor(run, account)), 'STS actions or receipts differ from the run');
  return count;
}

export function trace(run, account) {
  return lines(rowsFor(run, account));
}

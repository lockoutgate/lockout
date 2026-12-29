import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { receiptProof, word } from '../src/abi.mjs';
import { openInvite, START } from '../src/day.mjs';
import { BOND } from '../src/chain.mjs';
import { verifyTrace } from '../src/traces.mjs';
import { lifecycle, matrix } from '../src/matrix.mjs';

export const custom = '#lock?invite=4663.v2.18000007.10000001.155000006.1.1.90.60.200.false.true.1797526800';
const json = (dir, file) => JSON.parse(readFileSync(join(dir, file), 'utf8'));
const get = (report, scenario, agent = 'baseline-disciplined') =>
  report.runs.find(r => r.scenario === scenario && r.agent === agent);

export function compare(first, second, extra) {
  const files = dir => readdirSync(dir, { recursive: true, withFileTypes: true })
    .filter(x => x.isFile()).map(x => join(x.parentPath.slice(dir.length + 1), x.name)).sort();
  const names = files(first);
  assert.deepEqual(names, files(second));
  assert.equal(names.length, 22);
  for (const name of names) {
    assert(readFileSync(join(first, name)).equals(readFileSync(join(second, name))), 'Different output ' + name);
  }
  const report = json(first, 'report.json'), ext = json(extra, 'report.json');
  assert.equal(report.runs.length, 18);
  assert.equal(ext.runs.length, 24);
  assert.equal(new Set(report.runs.map(r => r.id)).size, 18);
  assert.equal(new Set(report.gates.map(g => g.gate)).size, 21);
  assert.equal(report.gates.filter(g => g.result.outcome === 'reverted').length, 22);
  assert.equal(report.gates.filter(g => g.result.outcome === 'halt-no-fill').length, 1);
  const gate = n => report.gates.find(g => g.gate === n);
  for (const [a, b] of [[3, 4], [19, 20]]) {
    assert.equal(gate(a).result.tx.output, gate(b).result.tx.output);
    assert.notEqual(gate(a).result.preview.gateIndex, gate(b).result.preview.gateIndex);
  }
  const { offset, before, after } = gate(4).setup.at(-1).storage;
  assert.equal(BigInt(before) ^ BigInt(after), 1n << BigInt(8 * offset));
  for (const run of report.runs) {
    assert(!run.steps.some(step => step.storage));
    assert(run.steps.at(-1).after.sealed_ === false);
    assert(run.m3.every(x => !x.violation && x.source === 'strategy'));
  }
  for (const name of lifecycle) assert(report.summary.events[name] > 0);
  assert.equal(get(report, 'bond', 'baseline-early-break').summary.burnedBond, BOND);
  assert.equal(get(report, 'bond').summary.refundedBond, BOND);
  const expected = openInvite(custom, START);
  for (const r of ext.runs.filter(r => r.scenario === 'invite')) {
    const seal = r.steps[0];
    assert.equal(seal.tx.timestamp, START);
    assert.deepEqual(seal.after.rules, expected.rules);
    assert.equal(seal.after.unlockAt, String(expected.bell));
  }
  assert.equal(get(ext, 'carry', 'external').summary.sells, 0);
  assert.equal(get(ext, 'carry').summary.sells, 1);
  const paid = who => get(ext, 'invite', who).m3[0].paid;
  assert.equal(paid('external'), '1000000');
  assert.equal(paid('baseline-disciplined'), '10000000');
  const traces = Object.values(report.traces);
  assert.equal(traces.length, 18);
  assert(traces.every(t => t.calls === t.results && t.calls > 0));
  return { files: names.length, calls: traces.reduce((n, t) => n + t.calls, 0), summary: report.summary };
}

// Rebuild even the receipt trie leaf after changing logs. The event, transfer,
// state and M3 checks still have to reject each inconsistent history.
export function corrupt(report, evidence, problem) {
  const carry = get(report, 'carry'), max = get(report, 'max-trades');
  const step = problem === 'per-buy' ? max.steps.findLast(s => s.action.op === 'buy' && s.outcome === 'filled')
    : carry.steps.findLast(s => s.action.op === 'buy' && s.outcome === 'filled');
  const tx = evidence.tape[step.tx.observation].value;
  const logs = tx.receipt.logs;
  const index = step.tx.events.find(e => e.name === 'BuyExecuted').logIndex;
  if (problem === 'omit') logs.splice(index, 1);
  else {
    const log = logs[index], paid = BigInt(log.data.slice(0, 66));
    const delta = problem === 'understate' ? -1n : 1n;
    log.data = '0x' + word(paid + delta) + log.data.slice(66);
  }
  tx.block.receiptsRoot = receiptProof(tx.receipt).receiptsRoot;
  return evidence;
}

export async function negatives(dir, build) {
  const report = json(dir, 'report.json');
  const evidence = json(dir, 'evidence.json');
  for (const [problem, message] of [
    ['omit', /receipt sequence/], ['per-buy', /M3 violation/], ['open-cost', /M3 violation/], ['understate', /Buy payment/],
  ]) {
    const { tape, options } = corrupt(report, structuredClone(evidence), problem);
    await assert.rejects(matrix(build, null, options, null, tape), message);
  }
  const { tape, options } = structuredClone(evidence);
  tape[report.gates[0].result.tx.observation].value.output = '0x00000000';
  await assert.rejects(matrix(build, null, options, null, tape), /equal/);
  const run = get(report, 'max-trades');
  const bytes = readFileSync(join(dir, 'traces', run.id + '.sts.jsonl'), 'utf8');
  for (const problem of ['header', 'time', 'duplicate', 'result', 'argument', 'evidence', 'missing']) {
    const rows = bytes.trimEnd().split('\n').map(s => JSON.parse(s));
    const messages = rows.slice(1).map(x => x.message);
    const calls = messages.find(m => m.role === 'assistant').toolCalls;
    const tool = messages.find(m => m.role === 'tool');
    if (problem === 'header') rows[0].harness = 'other';
    if (problem === 'time') messages.at(-1).timestamp = 0;
    if (problem === 'duplicate') calls[1].id = calls[0].id;
    if (problem === 'result') tool.toolCallId = 'wrong';
    if (problem === 'argument') calls[1].function.arguments = '{}';
    if (problem === 'evidence') tool.content = '{}';
    if (problem === 'missing') rows.splice(messages.indexOf(tool) + 1, 1);
    const changed = rows.map(r => JSON.stringify(r) + '\n').join('');
    assert.throws(() => verifyTrace(changed, run, rows[0].account));
  }
}

import assert from 'node:assert/strict';
import { lstatSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { sha256 } from './abi.mjs';
import { chainInfo } from './anvil.mjs';
import { matrix } from './matrix.mjs';
import { trace, verifyTrace } from './traces.mjs';

const json = value => JSON.stringify(value) + '\n';
const read = (dir, file) => readFileSync(join(dir, file), 'utf8');
const traceName = run => 'traces/' + run.id + '.sts.jsonl';

export function table({ summary: s, runs }) {
  const cells = [['Scenario', 'Strategy', 'Buys', 'Sells', 'Skip', 'Fail', 'Gates', 'Halt', 'Bond', 'M3']];
  for (const { scenario, agent, summary: row } of runs) {
    cells.push([scenario, agent, row.buys, row.sells, row.previewRejected, row.reverted,
      row.gates.map(g => (g.side === 'sell' ? 'S' : '') + g.gate).join(',') || '.', row.halts.map(h => h.reason).join(',') || '.',
      row.burnedBond === '0' ? 'returned' : 'burned', row.m3Violations].map(String));
  }
  const widths = cells[0].map((_, i) => Math.max(...cells.map(row => row[i].length)));
  const lines = cells.map(row => row.map((field, i) => field.padEnd(widths[i])).join('  ').trimEnd());
  lines.splice(1, 0, widths.map(w => '-'.repeat(w)).join('  '));
  return ['lockout-bench    Local chain 4663    ' + s.runs + ' runs',
    s.independentGates + ' buy gates / ' + s.probes + ' independent probes', '', ...lines, '',
    'Skip counts preview refusals without a transaction. Fail counts mined reverts.',
    'Plain numbers denote buy gates. S denotes a sell gate.',
    'M3 violations ' + s.m3Violations + ' / ' + s.strategyM3Checked + ' strategy buys. ' +
      s.setupM3Checked + ' earlier buys checked separately.', ''].join('\n');
}

function outputs(report, evidence, getTrace) {
  const files = { 'evidence.json': json(evidence) };
  const account = report.deployment.code.account.address;
  const traces = {};
  for (const run of report.runs) {
    const name = traceName(run);
    const bytes = getTrace ? getTrace(name) : trace(run, account);
    const calls = verifyTrace(bytes, run, account);
    traces[name] = { calls, results: calls, sha256: sha256(bytes) };
    files[name] = bytes;
  }
  files['report.json'] = json({ ...report, chain: evidence.chain, evidenceSha256: sha256(files['evidence.json']), traces });
  files['summary.txt'] = table(report);
  files['sha256.txt'] = Object.keys(files).sort().map(name => sha256(files[name]) + '  ' + name + '\n').join('');
  return files;
}

export function prepare(dir) {
  mkdirSync(dir, { recursive: true });
  assert(lstatSync(dir).isDirectory() && !readdirSync(dir).length, 'Choose an empty output directory');
}

export function save(dir, result, chain) {
  const files = outputs(result.report, { chain, options: result.report.options, tape: result.tape });
  mkdirSync(join(dir, 'traces'));
  for (const [file, bytes] of Object.entries(files)) writeFileSync(join(dir, file), bytes, { flag: 'wx' });
  return files['summary.txt'];
}

export async function verify(dir, build) {
  const evidence = JSON.parse(read(dir, 'evidence.json'));
  const { chain, options, tape } = evidence;
  assert.deepEqual(chain, chainInfo(chain.client));
  assert.deepEqual(Object.keys(options).sort(), ['adapterSha256', 'invite']);
  if (options.adapterSha256 !== null) assert.match(options.adapterSha256, /^[0-9a-f]{64}$/);
  assert(Array.isArray(tape));
  const result = await matrix(build, null, options, null, tape);
  const files = outputs(result.report, { chain, options, tape: result.tape }, name => read(dir, name));
  assert.equal(readdirSync(join(dir, 'traces')).length, result.report.runs.length, 'Unexpected trace count');
  for (const [file, bytes] of Object.entries(files)) {
    assert(read(dir, file) === bytes, 'Verification mismatch in ' + file);
  }
  return result.report.summary;
}

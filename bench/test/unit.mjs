import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { runInNewContext } from 'node:vm';
import { example, fields, START, encodeInvite, parseInvite, openInvite, dayStatus } from '../src/day.mjs';
import { validate } from '../src/agents.mjs';
import { buy } from '../src/trial.mjs';
import { checkBuy } from '../src/state.mjs';
import { selector } from '../src/abi.mjs';

const [lib, day] = process.argv.slice(2);
assert.equal(!!lib, !!day, 'Supply both optional compatibility scripts');
const reference = day && runInNewContext(
  readFileSync(lib, 'utf8') + '\n' + readFileSync(day, 'utf8') + '\nLKDay',
  { URLSearchParams, TextEncoder, TextDecoder },
);
const replacePart = (index, v) => example.split('.').with(index, String(v)).join('.');
const largest = (2n ** 256n - 1n).toString();
const valid = [example, replacePart(2, 2n ** 255n - 1n), replacePart(3, largest), replacePart(4, largest),
  replacePart(5, 4294967295), replacePart(6, 0), replacePart(7, 0), replacePart(8, 0), replacePart(9, 1000),
  replacePart(10, false), replacePart(11, true), replacePart(12, 253402300799)];
for (const fragment of valid) {
  const x = parseInvite(fragment);
  assert.equal(encodeInvite(x), fragment);
  assert.deepEqual(Object.keys(x.rules), fields);
  if (reference) {
    const { invite } = reference.route(fragment, '');
    assert.equal(reference.hash(invite), fragment);
    assert.deepEqual(JSON.parse(JSON.stringify(invite, (_, v) => typeof v === 'bigint' ? String(v) : v)), x);
    const rules = Object.fromEntries(fields.map((k, i) => [k, i < 8 ? BigInt(x.rules[k]) : x.rules[k]]));
    assert.equal(reference.hash({ rules, bell: x.bell }), fragment);
  }
}
const invalid = [
  example.replace('4663', '1'), replacePart(1, 'v1'), replacePart(2, 0), replacePart(3, 0), replacePart(4, 0),
  replacePart(2, 2n ** 255n), replacePart(3, 2n ** 256n), replacePart(4, 2n ** 256n), replacePart(5, 4294967296),
  replacePart(6, '-1'), replacePart(7, '01'), replacePart(8, '9e2'), replacePart(9, 1001),
  replacePart(10, 'True'), replacePart(11, 0), example + '.extra', example.split('.').slice(0, -1).join('.'),
  replacePart(12, 0), replacePart(12, 253402300800), replacePart(12, '01797523200'), example + '?x',
  example + '&sessions=x', example + '\n', example.replace('12000000', '120%30'), example + '.'.repeat(361),
];
for (const fragment of invalid) {
  assert.throws(() => parseInvite(fragment));
  if (reference) assert(!reference.route(fragment, '')?.invite);
}
for (const [seconds, expected] of [[-86400, 'past'], [0, 'ended'], [3599, 'late'], [3600, 'open'], [86400, 'future']]) {
  const bell = START + seconds;
  assert.equal(dayStatus(bell, START), expected);
  if (reference) assert.equal(reference.quote(bell, { ts: START, rate: 1n }).status, expected);
  if (expected === 'open') assert.equal(openInvite(replacePart(12, bell), START).bell, bell);
  else assert.throws(() => openInvite(replacePart(12, bell), START));
}
assert.throws(() => openInvite(example, START + 1));
assert.equal(selector('AccountHalted()'), '0x59fab0b3');

const trade = { proposal: buy() }, exit = { proposal: { op: 'wait' }, state: { trackedUsdg: '3' } };
for (const invalidOrder of [null, [], {}, { op: 'break', amount: '1' }, { op: 'wait' }, { op: 'seal' },
  { ...buy(), actor: 'anyone' }, { ...buy(), method: 'send' }, buy('01'), buy(100), buy('-1'),
  buy(String(2n ** 256n)), buy('1', { minOut: '0x1' }), buy('1', { asset: 'outside' })]) {
  assert.throws(() => validate(invalidOrder, trade));
}
for (const invalidExit of [buy(), { op: 'break', amount: '4' }, { op: 'break', amount: '0' }, { op: 'hold' }]) {
  assert.throws(() => validate(invalidExit, exit));
}
assert.deepEqual(validate(buy(largest), trade), buy(largest));
assert.equal(validate({ op: 'break', amount: '3' }, exit).amount, '3');

// Balances here differ by just one unit above Number's integer precision.
const large = 2n ** 96n, state = { halted: false, totalOpenCostBasisUsdg: String(large),
  rules: { maxPerTradeUsdg: '2', maxOpenCostBasisUsdg: String(large + 2n) } };
const proof = (s, n) => checkBuy(s, { sessionId: '1', usdgPaid: n }, { hash: 'fixture' }, 7);
assert.equal(proof(state, '2').after, String(large + 2n));
assert.throws(() => proof({ ...state, totalOpenCostBasisUsdg: '0' }, '3'), /M3/);
assert.throws(() => proof({ ...state, totalOpenCostBasisUsdg: String(large + 1n) }, '2'), /M3/);
assert.throws(() => proof({ ...state, halted: true }, '1'), /M3/);
console.log('OK. Invite round trips ' + valid.length + ', malformed inputs ' + invalid.length +
  ', clock cases 5, adapter validation and three M3 violations. Reference scripts ' + (reference ? 'checked.' : 'omitted.'));

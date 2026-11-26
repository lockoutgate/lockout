import assert from 'node:assert/strict';
import test from 'node:test';
import { readFile } from 'node:fs/promises';
import { encodeAbiParameters, encodeEventTopics, toFunctionSelector } from 'viem';
import { accountAbi } from '../dist/contracts.js';
import { classifyReceipt, errorInfo, gateName, verdict } from '../dist/verdict.js';
import { defaultMinOut } from '../dist/tools/preview.js';
import { deviation, parseAmount, shares, usd } from '../dist/tools/read.js';

const account = '0x0000000000000000000000000000000000000001';
const other = '0x0000000000000000000000000000000000000002';
const stock = '0x0000000000000000000000000000000000000003';
const ref = '0x' + '01'.repeat(32);
const tx = '0x' + '02'.repeat(32);
const newLog = (eventName, args, fields, logIndex, address = account) => ({
  address, logIndex, topics: encodeEventTopics({ abi: accountAbi, eventName, args }),
  data: encodeAbiParameters(accountAbi.find((item) => item.type === 'event' && item.name === eventName).inputs
    .filter((input) => !input.indexed), fields),
});
const tradeArgs = { sessionId: 1n, caller: other, stock };
const buy = newLog('BuyExecuted', tradeArgs, [50n, 100n, ref], '0x1');
const sell = newLog('SellExecuted', tradeArgs, [100n, 90n, -10n, ref], '0x1');
const noFill = newLog('SellExecuted', tradeArgs, [0n, 0n, 0n, ref], '0x1');
const latch = newLog('LockoutTriggered', { sessionId: 1n, reasonCode: 2 }, [-2n, 100n], '0x2');
const rebase = newLog('CostRebased', { sessionId: 1n, stock }, [99n, 100n], '0x0');
const receipt = (status, logs) => ({ transactionHash: tx, status, logs, blockNumber: '0x9' });

test('buy receipt classifies execution, post-fill latch, and zero-fill latch independently', () => {
  const regular = classifyReceipt('buy', account, receipt('0x1', [buy]), false);
  assert.equal(regular.outcome, 'EXECUTED');
  assert.equal(regular.usdgPaid, '50');
  assert.equal(regular.sharesOut, '100');
  assert(!regular.halted);
  const post = classifyReceipt('buy', account, receipt('0x1', [buy, latch]), true);
  assert(post.executed && post.halted);
  assert.equal(post.reason, 'REASON_MTM_LOSS');
  const rejected = classifyReceipt('buy', account, receipt('0x1', [rebase, latch, { ...buy, address: other }]), true);
  assert.equal(rejected.outcome, 'REJECTED_HALT_LATCHED');
  assert.equal(rejected.gateIndex, 5);
  assert.equal(rejected.txStatus, 1);
  assert.equal(rejected.sharesOut, '0');
  assert.equal(rejected.executed, false);
  assert.throws(() => classifyReceipt('buy', account, receipt('0x1', [{ ...buy, address: other }]), false), /Unexpected/);
  assert.throws(() => classifyReceipt('buy', account, receipt('0x1', [rebase]), false), /Unexpected/);
});

test('sell receipt reads fill, zero fill, and existing or newly triggered halt', () => {
  const passed = classifyReceipt('sell', account, receipt('0x1', [sell]), true);
  assert(passed.executed && passed.halted);
  assert.equal(passed.tradePnl, '-10');
  const newHalt = classifyReceipt('sell', account, receipt('0x1', [latch, sell]), true);
  assert.equal(newHalt.reason, 'REASON_MTM_LOSS');
  const empty = classifyReceipt('sell', account, receipt('0x1', [noFill]), false);
  assert.equal(empty.outcome, 'EXECUTED');
  assert(!empty.executed);
  assert.throws(() => classifyReceipt('sell', account, receipt('0x1', [latch, { ...sell, address: other }]), true), /Unexpected/);
});

test('zero status takes its gate only from a rejecting predecessor replay', () => {
  for (const side of ['buy', 'sell']) {
    const replay = verdict(side, 'REJECTED_REVERT', false, 0, 3, errorInfo(toFunctionSelector('AccountHalted()')));
    const matched = classifyReceipt(side, account, receipt('0x0', []), true, replay);
    assert(matched.replayMatched && matched.halted);
    assert.equal(matched.gateIndex, 3);
    assert.equal(matched.txStatus, 0);
    assert.equal(matched.errorName, 'AccountHalted');
    const missed = classifyReceipt(side, account, receipt('0x0', []), true, verdict(side, 'EXECUTED', false, 0, null));
    assert(!missed.replayMatched && !missed.executed);
    assert.equal(missed.gateIndex, null);
  }
});

test('all gate names come from their frozen table and selectors preserve unknown errors', async () => {
  const frozen = JSON.parse(await readFile(new URL('../src/contracts/gate-lines.json', import.meta.url), 'utf8'));
  assert.equal(frozen.buy.length, 21);
  assert.equal(frozen.sell.length, 7);
  for (const side of ['buy', 'sell']) {
    for (const row of frozen[side]) assert.equal(gateName(side, row.n), row.cond);
    assert(gateName(side, 0) && gateName(side, 255));
  }
  assert.equal(errorInfo('0x12345678').errorName, '0x12345678');
});

test('amounts and default minima retain uint256 precision', () => {
  assert.equal(parseAmount('200.0', 6), 200_000_000n);
  assert.equal(parseAmount('200', 6), 200n);
  assert.equal(parseAmount('0.000000000000000001', 18), 1n);
  assert.throws(() => parseAmount('0.0000001', 6));
  assert.throws(() => parseAmount(String(2n ** 256n), 18));
  assert.deepEqual(usd(-1234567n), { raw: '-1234567', formatted: '-1.234567 USDG' });
  assert.equal(shares(1n).formatted, '0.000000000000000001 shares');
  assert.equal(defaultMinOut(101n, 200), 98n);
  assert.equal(defaultMinOut(0n, 10_000), 1n);
  assert.equal(deviation(101_000_000n, 10n ** 18n, 100n * 10n ** 8n), '100');
});

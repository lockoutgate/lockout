import { env } from 'node:process';
import { closeSync, constants, fstatSync, fsyncSync, lstatSync, mkdirSync, openSync, readFileSync,
  realpathSync, unlinkSync, writeFileSync } from 'node:fs';
import { dirname, isAbsolute, join } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { keccak256, type Address, type Hex } from 'viem';
import { privateKeyToAccount } from 'viem/accounts';
import { address, CHAIN_ID, check, choice, decimal, DELEGATE, fields, identifier, LockoutError, quantity } from './checks.js';
import { canonical, snapshot, stable, type Block } from './chain.js';
import { simulate, type Attempt, type Order } from './grant.js';
import { confirm, uncertain } from './receipt.js';
import { parseJson, type Rpc } from './rpc.js';

export type Ticket = { id: string; order: Order; head: Block };
export type Executor = { path: string; address: Address };

function privateFile(path: string, limit: number) {
  check(isAbsolute(path) && realpathSync.native(path) === path && lstatSync(path).isFile(), 'KEY');
  const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const st = fstatSync(fd);
    check(st.isFile() && st.uid === process.getuid?.() && st.nlink === 1 && st.size > 0 && st.size <= limit &&
      [0o400, 0o600].includes(st.mode & 0o7777), 'KEY');
    const data = readFileSync(fd);
    check(data.length === st.size, 'KEY');
    return data;
  } finally { closeSync(fd); }
}

function signer(path: string) {
  try {
    const data = privateFile(path, 68);
    try {
      const value = data.toString('latin1');
      check(/^0x[0-9a-fA-F]{64}(?:\r?\n)?$/.test(value), 'KEY');
      return privateKeyToAccount(value.slice(0, 66) as Hex);
    } finally { data.fill(0); }
  } catch { throw new LockoutError('KEY'); }
}
export function localExecutor(): Executor {
  const path = env.LOCKOUT_EXECUTOR_KEY_FILE;
  check(path, 'KEY');
  return { path, address: signer(path).address };
}

function ledger(executor: Executor, create: boolean) {
  const dir = join(dirname(executor.path), '.lockout-guard');
  if (create) mkdirSync(dir, { mode: 0o700, recursive: true });
  const stat = lstatSync(dir);
  check(realpathSync.native(dir) === dir && stat.isDirectory() && stat.uid === process.getuid?.() &&
    (stat.mode & 0o7777) === 0o700, 'ATTEMPT');
  return dir;
}

export function recorded(executor: Executor, account: Address, hash: Hex): Attempt {
  try {
    const dir = ledger(executor, false);
    const row = parseJson(privateFile(join(dir, hash + '.json'), 4096).toString('utf8'));
    fields(row, ['txHash', 'nonce', 'gasLimit', 'maxFeePerGas', 'blockNumber', 'account', 'owner', 'executor',
      'sessionId', 'revision', 'grantId', 'expiresAt', 'unlockAt', 'usdgIn', 'choice', 'stock', 'poolRef',
      'minSharesOut', 'expectedSharesOut']);
    check(row.txHash === hash && row.account === account && row.executor === executor.address);
    address(row.owner); address(row.stock); identifier(row.grantId); identifier(row.poolRef); choice(row.choice);
    for (const k of ['sessionId', 'revision', 'expiresAt', 'unlockAt']) decimal(row[k], 64, true);
    for (const k of ['gasLimit', 'maxFeePerGas', 'blockNumber', 'usdgIn', 'minSharesOut', 'expectedSharesOut']) {
      decimal(row[k], 256, true);
    }
    decimal(row.nonce, 64);
    return row as Attempt;
  } catch { throw new LockoutError('ATTEMPT'); }
}

function writeOnce(path: string, text: string) {
  const fd = openSync(path, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600);
  try { writeFileSync(fd, text); fsyncSync(fd); } finally { closeSync(fd); }
}

// The nonce and grant reservations are shared by both runtimes in this directory.
// An interruption leaves them closed. Only a pre-send failure can release our own reservations.
const active = new Set<Address>();
const attempts = new Set<string>();

export function reserved(ex: Executor, grantId: Hex) {
  const name = 'grant-' + grantId;
  if (attempts.has(name)) return true;
  try {
    lstatSync(join(ledger(ex, false), name));
    return true;
  } catch (e) {
    return (e as NodeJS.ErrnoException).code !== 'ENOENT';
  }
}

async function sign(ex: Executor, order: Order, data: Hex, blockNumber: string, nonce: bigint,
  gas: bigint, maxFeePerGas: bigint) {
  const files: string[] = [];
  try {
    const dir = ledger(ex, true);
    const account = signer(ex.path);
    check(account.address === ex.address && order.executor === ex.address, 'KEY');
    const nonceName = 'nonce-' + ex.address.toLowerCase() + '-' + nonce;
    for (const name of ['grant-' + order.grantId, nonceName]) {
      check(!attempts.has(name), 'ATTEMPT');
      const path = join(dir, name);
      writeOnce(path, blockNumber + '\n');
      files.push(path);
    }
    const raw = await account.signTransaction({ type: 'eip1559', chainId: CHAIN_ID, to: DELEGATE, value: 0n,
      data, gas, nonce: Number(nonce), maxFeePerGas, maxPriorityFeePerGas: 0n });
    const txHash = keccak256(raw);
    const record = { ...order, blockNumber, nonce: String(nonce), gasLimit: String(gas),
      maxFeePerGas: String(maxFeePerGas), txHash };
    writeOnce(join(dir, txHash + '.json'), JSON.stringify(record) + '\n');
    const fd = openSync(dir, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
    try { fsyncSync(fd); } finally { closeSync(fd); }
    attempts.add('grant-' + order.grantId);
    attempts.add(nonceName);
    return { record, raw };
  } catch (e) {
    for (const path of files) { try { unlinkSync(path); } catch { /* Leave closed. */ } }
    throw new LockoutError(e instanceof LockoutError && e.code === 'KEY' ? 'KEY' : 'ATTEMPT');
  }
}

async function submit(rpc: Rpc, ex: Executor, ticket: Ticket) {
  const { order } = ticket;
  const { account, executor, sessionId, grantId, choice } = order;
  check(executor === ex.address && ![order.owner, account, DELEGATE].includes(executor), 'KEY');
  const input = { sessionId, grantId, choice };
  const initial = await snapshot(rpc, account);
  check(BigInt(initial.block) >= BigInt(ticket.head.number) && initial.now >= BigInt(ticket.head.timestamp), 'BLOCK');
  await canonical(rpc, ticket.head.number, ticket.head);
  const first = await simulate(initial, input);
  check(isDeepStrictEqual(first.order, order) && first.prediction.outcome === 'BUY', 'CHANGED');
  const [estimate, price, count] = await rpc.batch([['eth_estimateGas', [first.call, initial.block]],
    ['eth_gasPrice', []], ['eth_getTransactionCount', [executor, initial.block]]]);
  const gas = (quantity(estimate) * 125n + 99n) / 100n;
  const fee = 2n * quantity(price);
  const nonce = quantity(count);
  check(quantity(estimate) >= 21_000n && gas <= 1_500_000n && fee > 0n && fee < 1n << 256n, 'GAS');
  check(Number.isSafeInteger(Number(nonce)), 'NONCE');
  await stable(initial, true);

  const s = await snapshot(rpc, account);
  check(s.now >= initial.now && BigInt(s.block) >= BigInt(initial.block) &&
    (s.block !== initial.block || initial.head.hash === s.head.hash), 'BLOCK');
  const [fixed, pending, current, balance, available] = await rpc.batch([
    ...[s.block, 'pending', 'latest'].map(tag => ['eth_getTransactionCount', [executor, tag]] as const),
    ['eth_getBalance', [executor, s.block]], ['eth_getBalance', [executor, 'pending']],
  ]);
  check(fixed === count && pending === count && current === count, 'NONCE');
  check(quantity(balance) >= gas * fee && quantity(available) >= gas * fee, 'GAS');
  const last = await stable(s, await simulate(s, input));
  check(last.prediction.outcome === 'BUY' && isDeepStrictEqual(last.order, order) &&
    isDeepStrictEqual(last.call, first.call) && last.call.data.length === 266, 'CHANGED');
  const { record, raw } = await sign(ex, last.order, last.call.data, s.identity.blockNumber, nonce, gas, fee);
  try {
    const returned = await rpc.request('eth_sendRawTransaction', [raw]);
    if (returned !== record.txHash) return uncertain(record);
    return await confirm(rpc, record, true);
  } catch { return uncertain(record); }
}

export async function execute(rpc: Rpc, ex: Executor, ticket: Ticket) {
  check(!active.has(ex.address), 'ATTEMPT');
  active.add(ex.address);
  try { return await submit(rpc, ex, ticket); }
  finally { active.delete(ex.address); }
}

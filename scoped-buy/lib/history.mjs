import { existsSync, mkdirSync, readdirSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { hash, json, MAINNET, readJSON, requireThat, verifyMainnet } from './chain.mjs';
import { confirmation } from './order.mjs';
import { inspect } from './receipt.mjs';

export const pending = txHash => ({ outcome: 'UNCONFIRMED', txHash: txHash || null, executed: null, consumed: null });
export const record = (file, value) => writeFileSync(file, json(value) + '\n', { flag: 'wx', mode: 0o600, flush: true });

export function history(pin, account, session, home = homedir()) {
  // A single slot covers every candidate and executor in this account session.
  const dir = join(home, '.lockout-scoped-buy', pin.genesis, pin.address, account, String(session));
  const attempts = existsSync(dir) ? readdirSync(dir).filter(x => /^[1-9][0-9]*$/.test(x)).length : 0;
  return { dir, last: attempts && join(dir, String(attempts)), next: join(dir, String(attempts + 1)) };
}

export async function resolve(rpc, pin, slot, account, session, supplied) {
  const request = readJSON(join(slot, 'request.json'));
  const { review } = request;
  requireThat(request.confirmation === confirmation(review) && review.account === account &&
    review.session === String(session), 'Invalid pending request');
  const hashFile = join(slot, 'hash.json');
  const known = existsSync(hashFile) ? readJSON(hashFile) : null;
  requireThat(!supplied || (hash(supplied) && (!known || known === supplied)), 'Transaction hash mismatch');
  const txHash = known || supplied;
  if (!txHash) return pending();
  if (pin === MAINNET && !known) record(hashFile, txHash);
  try {
    if (pin === MAINNET) await verifyMainnet(rpc);
    const result = await inspect(rpc, pin, review, txHash);
    if (!known && pin !== MAINNET) record(hashFile, txHash);
    const file = join(slot, 'result.json');
    if (!existsSync(file)) record(file, result);
    return result;
  } catch {
    return pending(txHash);
  }
}

export async function available(rpc, pin, last, account, session) {
  if (last) {
    requireThat(existsSync(join(last, 'result.json')) &&
      (await resolve(rpc, pin, last, account, session)).outcome === 'REVERTED',
    'An earlier request exists. Use check for this account and session');
  }
}

export function reserve({ dir, next }, intent) {
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  mkdirSync(next, { mode: 0o700 });
  record(join(next, 'request.json'), intent);
}

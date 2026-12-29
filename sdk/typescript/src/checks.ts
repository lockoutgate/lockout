import { getAddress, zeroAddress, zeroHash, type Address, type Hex } from 'viem';

export const FACTORY = '0x0d0Ec8F1FcE3b6c24dF96EaE6e321d170be90Ca2';
export const LENS = '0xc45C06d6241bd4A6AF90cEa61B4eaAf6DD90B334';
export const DELEGATE = '0xbF3E441f45BC29cf946052fD3FC574F9e1538c7b';
export const CODE_HASH = '0x32a6ecd51a4d62c39d792b89dabc7285298e3d3aab851d46f74a7fdfc2a5bf6f';
export const CHAIN_ID = 4663;

export const messages = {
  INPUT: 'Check the required fields, types and units. Do not add fields.',
  ACCOUNT: 'Use an account created by the lockout v2 factory on chain 4663.',
  CHAIN: 'The chain, contract or account identity could not be verified.',
  BLOCK: 'The block changed or was unavailable. Read the state again.',
  RPC: 'The RPC did not return a verifiable response.',
  DATA: 'The contract data did not match the expected state.',
  TICKER: 'Use one unique listed ASCII ticker from markets.',
  POOL: 'Use a listed pool for this stock.',
  GRANT: 'Check the current session, grant ID and candidate in scoped buy status.',
  PREVIEW: 'Obtain a new positive One buy preview on this client before executing.',
  CHANGED: 'The order or expected share amount changed. Preview the choice again.',
  KEY: 'Use the separate local executor file for this grant.',
  DISABLED: 'This client can only read and simulate.',
  GAS: 'Check the gas estimate and executor ETH balance.',
  NONCE: 'Resolve earlier executor transactions before signing.',
  ATTEMPT: 'A send may already exist or the local record is unavailable. Check the record before taking any action.',
  UNCONFIRMED: 'Check this transaction hash again. Do not resend.',
  HALT: 'Gate 05 would stop buys and consume the grant for zero shares.',
  STOP: 'Gate 05 would stop buys without a fill.',
} as const;
export type ErrorCode = keyof typeof messages;
export class LockoutError extends Error {
  constructor(readonly code: ErrorCode) {
    super(messages[code]);
    this.name = 'LockoutError';
  }
}
export function check(ok: unknown, code: ErrorCode = 'DATA'): asserts ok {
  if (!ok) throw new LockoutError(code);
}
export function failure(e: unknown, fallback: ErrorCode = 'DATA') {
  return new LockoutError(e instanceof LockoutError && Object.hasOwn(messages, e.code) ? e.code : fallback);
}
export async function safe<T>(work: () => Promise<T>): Promise<T> {
  try { return await work(); } catch (e) { throw failure(e); }
}

export function fields(value: unknown, required: string[], optional: string[] = []): asserts value is Record<string, unknown> {
  check(value && typeof value === 'object' && [Object.prototype, null].includes(Object.getPrototypeOf(value)), 'INPUT');
  const keys = Reflect.ownKeys(value);
  check(required.every(k => keys.includes(k)) && keys.every(k => {
    const d = Object.getOwnPropertyDescriptor(value, k)!;
    return typeof k === 'string' && (required.includes(k) || optional.includes(k)) &&
      d.enumerable && 'value' in d && d.value !== undefined;
  }), 'INPUT');
}
export function address(value: unknown, code: ErrorCode = 'DATA'): Address {
  check(typeof value === 'string' && /^0x[0-9a-fA-F]{40}$/.test(value) && value !== zeroAddress, code);
  const a = getAddress(value);
  check(a === value || /^0x(?:[a-f0-9]{40}|[A-F0-9]{40})$/.test(value), code);
  return a;
}
export function bytes(x: unknown): x is Hex {
  return typeof x === 'string' && /^0x(?:[0-9a-f]{2})*$/.test(x);
}
export function word(x: unknown): x is Hex {
  return typeof x === 'string' && /^0x[0-9a-f]{64}$/.test(x);
}
export function identifier(x: unknown): Hex {
  check(word(x) && x !== zeroHash, 'INPUT');
  return x;
}
export function quantity(x: unknown): bigint {
  check(typeof x === 'string' && /^0x(?:0|[1-9a-f][0-9a-f]{0,63})$/.test(x), 'RPC');
  return BigInt(x);
}
export function decimal(x: unknown, bits = 256, positive = false): bigint {
  check(typeof x === 'string' && /^(?:0|[1-9][0-9]{0,77})$/.test(x), 'INPUT');
  const n = BigInt(x);
  check(n < (1n << BigInt(bits)) && (!positive || n > 0n), 'INPUT');
  return n;
}
export function ticker(x: unknown): x is string {
  return typeof x === 'string' && /^(?!0[xX])[A-Za-z0-9][A-Za-z0-9._-]{0,31}$/.test(x);
}
export type Choice = '0' | '1' | '2';
export function choice(x: unknown): asserts x is Choice {
  check(x === '0' || x === '1' || x === '2', 'INPUT');
}
export function unique<T>(xs: readonly T[]) {
  check(new Set(xs).size === xs.length);
}
export const units = { usdgDecimals: 6, shareDecimals: 18, priceDecimals: 8 } as const;

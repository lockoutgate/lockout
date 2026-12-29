import { encodeAbiParameters, getAbiItem, keccak256, parseAbiParameters, zeroAddress, zeroHash,
  type Address, type Hex } from 'viem';
import { abi } from './abi.js';
import { address, check, CHAIN_ID, choice, decimal, DELEGATE, FACTORY, fields, identifier, messages,
  unique, word, type Choice } from './checks.js';
import { poolInfo, type Snapshot } from './chain.js';
import { encode, many, Revert, type Result } from './rpc.js';

export type Selection = { sessionId: string; grantId: string; choice: Choice };
export type StatusInput = { sessionId?: string | null };
export function selection(value: Selection) {
  fields(value, ['sessionId', 'grantId', 'choice']);
  decimal(value.sessionId, 64, true);
  choice(value.choice);
  return { sessionId: value.sessionId, grantId: identifier(value.grantId), choice: value.choice };
}
export function session(input: StatusInput) {
  fields(input, [], ['sessionId']);
  return input.sessionId == null ? undefined : decimal(input.sessionId, 64, true);
}

const terms = getAbiItem({ abi, name: 'grant' }).outputs[0].components[6];
function checkGrant(s: Snapshot, session: bigint, g: Result<'grant'>) {
  const { executor, expiresAt, usdgIn, candidates } = g.terms;
  if (!g.revision) {
    check(g.id === zeroHash && !g.cancelled && !g.consumed && !g.choice && !g.sharesOut &&
      executor === zeroAddress && !expiresAt && !usdgIn && !candidates.length);
    return 'NONE';
  }
  // Cancellation keeps the last configured ID and increments the stored revision.
  const revision = g.revision - BigInt(g.cancelled);
  const scope = keccak256(encodeAbiParameters(parseAbiParameters('uint256, address, address, address, uint64'),
    [BigInt(CHAIN_ID), FACTORY, s.owner, s.account, session]));
  check(revision > 0n && g.id !== zeroHash && g.id === keccak256(encodeAbiParameters(
    [{ type: 'address' }, { type: 'bytes32' }, { type: 'uint64' }, terms], [DELEGATE, scope, revision, g.terms])));
  check(![zeroAddress, s.owner, s.account, DELEGATE].includes(executor) && expiresAt > 0n &&
    usdgIn > 0n && usdgIn < 1n << 255n && candidates.length > 0 && candidates.length <= 3);
  unique(candidates.map(c => address(c.stock)));
  check(candidates.every(c => c.poolRef !== zeroHash && c.minSharesOut > 0n));
  const selected = candidates[g.choice];
  check(g.consumed ? !g.cancelled && selected && (!g.sharesOut || g.sharesOut >= selected.minSharesOut) :
    !g.choice && !g.sharesOut);
  return g.cancelled ? 'CANCELLED' : g.consumed ? 'CONSUMED' : 'CONFIGURED';
}

export async function status(s: Snapshot, requested?: bigint) {
  const id = requested ?? s.sessionId + (s.sealed ? 0n : 1n);
  check(id > 0n && id < 1n << 64n, 'INPUT');
  const session = id < s.sessionId || (id === s.sessionId && !s.sealed) ? 'past' :
    id === s.sessionId ? 'current' : id === s.sessionId + 1n ? 'next' : 'future';
  const [g] = await many(s.rpc, s.block, [[DELEGATE, 'grant', [s.account, id]]]);
  const state = checkGrant(s, id, g);
  const empty = state === 'NONE';
  const current = session === 'current';
  check((session !== 'future' || empty) && (session !== 'next' || (!g.consumed && (!s.sealed || empty))) &&
    (!current || !g.consumed || g.sharesOut > 0n || s.halted));
  const { executor, usdgIn, expiresAt, candidates } = g.terms;
  const listed = await many(s.rpc, s.block, candidates.map(c => [FACTORY, 'isListed', [c.stock]] as const));
  const pools = await many(s.rpc, s.block, candidates.map(c => [FACTORY, 'pools', [c.poolRef]] as const));
  check(listed.every(Boolean));
  const reason = empty ? 'NO_GRANT' : g.cancelled ? 'CANCELLED' : g.consumed ? 'CONSUMED' :
    session === 'past' ? 'RELEASED' : !current ? 'NOT_SEALED' : s.broken ? 'SESSION_BROKEN' :
    s.halted ? 'HALTED' : s.agent !== DELEGATE ? 'WRONG_AGENT' : s.now >= s.bell ? 'BELL_REACHED' :
    s.now >= expiresAt ? 'EXPIRED' : null;
  return { ...s.identity, accountState: s.current, sessionId: String(id), session, state, available: !reason, reason,
    sealed: current, released: session === 'past', halted: current ? s.halted : null,
    sessionBroken: current ? s.broken : null, agent: current ? s.agent : null, unlockAt: current ? String(s.bell) : null,
    grantId: empty ? null : g.id, revision: String(g.revision), executor: empty ? null : executor,
    usdgIn: empty ? null : String(usdgIn), expiresAt: empty ? null : String(expiresAt),
    expired: empty ? null : s.now >= expiresAt, cancelled: g.cancelled, consumed: g.consumed,
    choice: g.consumed ? String(g.choice) as Choice : null, sharesOut: g.consumed ? String(g.sharesOut) : null,
    candidates: candidates.map((c, i) => ({ choice: String(i) as Choice, stock: c.stock, minSharesOut: String(c.minSharesOut),
      ...poolInfo(c.stock, c.poolRef, pools[i]!) })) };
}

export function orderData(account: Address, input: Selection) {
  const { sessionId, grantId, choice } = selection(input);
  const data = encode('executeBuy', [account, BigInt(sessionId), grantId, Number(choice)]);
  check(data.length === 266);
  return data;
}

export async function simulate(s: Snapshot, input: Selection) {
  const grant = await status(s, BigInt(input.sessionId));
  const { grantId, executor, usdgIn, expiresAt, unlockAt } = grant;
  const candidate = grant.candidates[Number(input.choice)];
  check(grant.available && grantId && grantId === input.grantId && executor && usdgIn && expiresAt && unlockAt &&
    candidate && candidate.choice === input.choice, 'GRANT');
  const call = { from: executor, to: DELEGATE, value: '0x0' as const, data: orderData(s.account, input) };
  let shares: bigint | null;
  try {
    const raw = await s.rpc.request('eth_call', [call, s.block], true);
    check(word(raw));
    shares = BigInt(raw);
    check(!shares || shares >= BigInt(candidate.minSharesOut));
  } catch (e) {
    if (!(e instanceof Revert)) throw e;
    shares = null;
  }
  const outcome = shares === null ? 'REVERTED' : shares ? 'BUY' : 'HALT_LATCHED';
  const expectedSharesOut = shares === null ? null : String(shares);
  const prediction = { ...grant, ...candidate, grantId, executor, usdgIn, expiresAt, unlockAt, simulated: true,
    executed: false, outcome, expectedSharesOut, wouldConsume: shares !== null, gateIndex: shares === 0n ? 5 : null,
    warning: shares === 0n ? messages.HALT : null };
  // Only immutable scalar fields enter the private ticket. The ID commits to every candidate, in order.
  const order = { account: s.account, owner: s.owner, executor, sessionId: grant.sessionId, revision: grant.revision,
    grantId, expiresAt, unlockAt, usdgIn, choice: candidate.choice, stock: candidate.stock,
    poolRef: candidate.poolRef, minSharesOut: candidate.minSharesOut, expectedSharesOut };
  return { prediction, order, call };
}
export type Order = Awaited<ReturnType<typeof simulate>>['order'];
export type Attempt = Order & { txHash: Hex; nonce: string; blockNumber: string; gasLimit: string; maxFeePerGas: string };

import {
  decodeFunctionResult, encodeAbiParameters, encodeFunctionData, encodeFunctionResult, getAddress,
  isAddress, keccak256, parseAbi, parseAbiParameters, zeroAddress, zeroHash, type Abi, type Address, type Hex,
} from 'viem';
import { ToolError } from '../config.js';
import { contractsFor, type Chain, type Head, type Pool } from '../contracts.js';
import { RpcError } from '../rpc.js';
import { scanCreations } from '../identity.mjs';

export const FACTORY = '0x0d0Ec8F1FcE3b6c24dF96EaE6e321d170be90Ca2';
export const DELEGATE = '0xbF3E441f45BC29cf946052fD3FC574F9e1538c7b';
export const CODE_HASH = '0x32a6ecd51a4d62c39d792b89dabc7285298e3d3aab851d46f74a7fdfc2a5bf6f';
export const DEPLOYED_AT = 144273818n;
export const delegateAbi = parseAbi([
  'struct Candidate { address stock; bytes32 poolRef; uint256 minSharesOut; }',
  'struct Terms { address executor; uint64 expiresAt; uint256 usdgIn; Candidate[] candidates; }',
  'struct Grant { bytes32 id; uint64 revision; bool cancelled; bool consumed; uint8 choice; uint256 sharesOut; Terms terms; }',
  'function FACTORY() view returns (address)',
  'function grant(address account, uint64 sessionId) view returns (Grant)',
  'function executeBuy(address account, uint64 sessionId, bytes32 grantId, uint8 choice) returns (uint256 sharesOut)',
  'event GrantConsumed(address indexed account, uint64 indexed sessionId, address indexed executor, bytes32 grantId, uint8 choice, uint256 sharesOut)',
]);

export const descriptions = {
  status: 'Read one v2 session’s One buy grant, executor, ordered candidates, limits and usage. Availability checks the grant window and account state. Preview a choice to check the trade.',
  preview: 'Simulate one exact v2 One buy choice as the named executor. No transaction is sent. A gate 05 halt would use the grant for zero shares.',
  session: 'Positive uint64 session ID as decimal text. Copy it from scoped_buy_status.',
  optionalSession: 'Positive uint64 session ID as decimal text. Omit for the sealed session or, while unsealed, the next session.',
  grant: 'The exact nonzero 0x-prefixed 32-byte grantId from scoped_buy_status for this session.',
  choice: 'Zero-based integer position in the owner’s candidate list. Only a listed position can be used.',
};
export const sessionPattern = /^[1-9][0-9]{0,19}$/;
export const grantPattern = /^0x(?!0{64}$)[a-fA-F0-9]{64}$/;
export const uint64 = (value: string) => sessionPattern.test(value) && BigInt(value) < 1n << 64n;
export type Selection = { sessionId: string; grantId: string; choice: number };
export type Candidate = { stock: Address; poolRef: Hex; minSharesOut: bigint };
type Terms = { executor: Address; expiresAt: bigint; usdgIn: bigint; candidates: readonly Candidate[] };
type Grant = { id: Hex; revision: bigint; cancelled: boolean; consumed: boolean; choice: number;
  sharesOut: bigint; terms: Terms };

export class ScopedFault extends ToolError {
  constructor(readonly kind: 'input' | 'account' | 'binding' | 'read', message: string) { super(message); }
}
function requireInput(ok: unknown, message: string): asserts ok {
  if (!ok) throw new ScopedFault('input', message);
}
export function checkRead(ok: unknown, message = 'Inconsistent One buy data'): asserts ok {
  if (!ok) throw new ScopedFault('read', message);
}
export function checkSelection(input: Selection) {
  requireInput(typeof input.sessionId === 'string' && uint64(input.sessionId), 'Use a positive uint64 session ID');
  requireInput(typeof input.grantId === 'string' && grantPattern.test(input.grantId), 'Invalid grant ID');
  requireInput(Number.isInteger(input.choice) && input.choice >= 0 && input.choice < 3, 'Invalid candidate index');
}
export const hash = (x: unknown): x is Hex => typeof x === 'string' && /^0x[0-9a-f]{64}$/.test(x);
export const quantity = (x: unknown): x is Hex => typeof x === 'string' && /^0x(?:0|[1-9a-f][0-9a-f]{0,63})$/.test(x);
export function nonzeroAddress(x: unknown): Address {
  checkRead(typeof x === 'string' && isAddress(x) && x !== zeroAddress, 'Expected a nonzero address');
  return getAddress(x);
}

type Call = [Address, Abi, string, (readonly unknown[])?];
type Row = [string, unknown[]];

async function readMany(chain: Chain, block: Hex, calls: Call[]) {
  const rows: Row[] = calls.map(([to, abi, functionName, args]) =>
    ['eth_call', [{ to, data: encodeFunctionData({ abi, functionName, args }) }, block]]);
  const rpc = chain.rpc as Chain['rpc'] & { batch?: (rows: Row[]) => Promise<unknown[]> };
  const results = rpc.batch ? await rpc.batch(rows) :
    await Promise.all(rows.map(([method, params]) => rpc.request(method, params)));
  checkRead(results.length === calls.length);
  return calls.map(([, abi, functionName], i) => {
    const data = results[i];
    checkRead(typeof data === 'string' && data.length <= 2048 && /^0x(?:[\da-f]{64})+$/.test(data),
      'Invalid One buy response');
    try {
      const result = decodeFunctionResult({ abi, functionName, data: data as Hex });
      if (encodeFunctionResult({ abi, functionName, result }) === data) return result;
    } catch { /* Reject noncanonical words, offsets and truncated tuples. */ }
    throw new ScopedFault('read', 'Invalid One buy response');
  });
}

export async function canonical(chain: Chain, tag: Hex | 'latest', expected?: Head) {
  const block = await chain.rpc.request<Head & { transactions: Hex[] }>('eth_getBlockByNumber', [tag, false]);
  checkRead(quantity(block?.number) && (tag === 'latest' || tag === block.number) &&
    hash(block.hash) && block.hash !== zeroHash && quantity(block.timestamp) &&
    BigInt(block.timestamp) > 0n && BigInt(block.timestamp) < 1n << 64n &&
    (!expected || (block.hash === expected.hash && block.timestamp === expected.timestamp)), 'Block changed or unavailable');
  if (BigInt(block.number) < DEPLOYED_AT) throw new ScopedFault('binding', 'Block predates One buy');
  return block;
}

const { accountAbi, factoryAbi, lensAbi } = contractsFor('v2');
async function identity(chain: Chain, block: Hex) {
  const { account, version } = chain.config;
  const deployment = chain.registry.deployments.find(d => d.version === 'v2');
  if (!deployment || deployment.factory !== FACTORY || (version && version !== 'v2')) {
    throw new ScopedFault('binding', 'One buy requires the official v2 factory');
  }
  requireInput(isAddress(account) && account !== zeroAddress && account !== DELEGATE && account !== FACTORY,
    'Enter a v2 account address');
  if (await chain.rpc.request('eth_chainId') !== '0x1237') throw new ScopedFault('binding', 'RPC chain ID must be 4663');
  const code = await chain.rpc.request<Hex>('eth_getCode', [DELEGATE, block]);
  if (typeof code !== 'string' || !/^0x[0-9a-f]{12636}$/.test(code) || keccak256(code) !== CODE_HASH) {
    throw new ScopedFault('binding', 'One buy delegate code does not match');
  }
  const [factory, registered, lensFactory] = await readMany(chain, block, [
    [DELEGATE, delegateAbi, 'FACTORY'], [FACTORY, factoryAbi, 'isAccount', [account]],
    [deployment.lens, lensAbi, 'factory'],
  ]);
  if (factory !== FACTORY || lensFactory !== FACTORY) throw new ScopedFault('binding', 'One buy factory mismatch');
  if (!registered) throw new ScopedFault('account', 'Account is outside the v2 factory');
  const [registry, owner] = await readMany(chain, block, [[account, accountAbi, 'factory'], [account, accountAbi, 'owner']]);
  if (registry !== FACTORY) throw new ScopedFault('binding', 'Account factory mismatch');
  // Bound the allocation of 10-million-block log filters to one 32-item batch.
  checkRead(BigInt(block) - BigInt(deployment.factoryBlock) < 32n * 10_000_000n, 'Factory history exceeds the read limit');
  const creation = (await scanCreations(chain, deployment, block)).get(account);
  checkRead(creation && creation.owner === owner, 'Account creation record does not match');
  return nonzeroAddress(owner);
}

// Cancellation keeps the old ID and terms but advances the stored revision once.
export function grantId(account: Address, owner: Address, session: bigint, revision: bigint, terms: Terms) {
  const scope = keccak256(encodeAbiParameters(parseAbiParameters('uint256, address, address, address, uint64'),
    [4663n, FACTORY, owner, account, session]));
  const termType = delegateAbi[1].outputs[0].components[6];
  return keccak256(encodeAbiParameters([{ type: 'address' }, { type: 'bytes32' }, { type: 'uint64' }, termType],
    [DELEGATE, scope, revision, terms]));
}

export function checkGrant(account: Address, owner: Address, session: bigint, g: Grant) {
  const { executor, expiresAt, usdgIn, candidates } = g.terms;
  if (g.revision === 0n) {
    checkRead(g.id === zeroHash && !g.cancelled && !g.consumed && g.choice === 0 && g.sharesOut === 0n &&
      executor === zeroAddress && expiresAt === 0n && usdgIn === 0n && candidates.length === 0);
    return 'NONE';
  }
  const revision = g.revision - BigInt(g.cancelled);
  checkRead(g.id !== zeroHash && revision > 0n && g.id === grantId(account, owner, session, revision, g.terms),
    'Grant ID does not match its terms');
  checkRead(![owner, account, DELEGATE, zeroAddress].includes(executor) && expiresAt > 0n &&
    usdgIn > 0n && usdgIn < 1n << 255n && candidates.length > 0 && candidates.length <= 3,
    'Invalid One buy terms');
  checkRead(new Set(candidates.map(c => c.stock)).size === candidates.length &&
    candidates.every(c => c.stock !== zeroAddress && c.poolRef !== zeroHash && c.minSharesOut > 0n),
    'Invalid One buy candidates');
  const chosen = candidates[g.choice];
  checkRead(g.consumed ? !g.cancelled && chosen && (g.sharesOut === 0n || g.sharesOut >= chosen.minSharesOut) :
    g.choice === 0 && g.sharesOut === 0n, 'Inconsistent grant consumption');
  return g.cancelled ? 'CANCELLED' : g.consumed ? 'CONSUMED' : 'CONFIGURED';
}

type Current = [bigint, boolean, boolean, boolean, Address, bigint];
export async function readGrant(chain: Chain, head: Head, requested?: string) {
  const { account } = chain.config;
  const block = head.number;
  const owner = await identity(chain, block);
  const [latest, sealed, halted, broken, agent, bell] = await readMany(chain, block,
    ['sessionId', 'sealed_', 'halted', 'sessionBroken', 'agent', 'unlockAt'].map(name =>
      [account, accountAbi, name])) as Current;
  const now = BigInt(head.timestamp);
  checkRead(agent !== owner && (!sealed || latest !== 0n) && (!broken || halted) &&
    (sealed || (!halted && !broken && bell <= now)) && ((latest === 0n) === (bell === 0n)), 'Invalid account state');
  const session = requested === undefined ? latest + (sealed ? 0n : 1n) : BigInt(requested);
  requireInput(session > 0n && session < 1n << 64n, 'Session ID is outside uint64');
  const relation = session < latest || (session === latest && !sealed) ? 'past' :
    session === latest ? 'current' : session === latest + 1n ? 'next' : 'future';
  const [g] = await readMany(chain, block, [[DELEGATE, delegateAbi, 'grant', [account, session]]]) as [Grant];
  const state = checkGrant(account, owner, session, g);
  checkRead(relation !== 'future' || state === 'NONE');
  checkRead(relation !== 'next' || (!g.consumed && (!sealed || state === 'NONE')));
  checkRead(relation !== 'current' || !g.consumed || g.sharesOut > 0n || halted);
  const { executor, expiresAt, usdgIn, candidates } = g.terms;
  const listed = await readMany(chain, block, candidates.flatMap<Call>(c => [
    [FACTORY, factoryAbi, 'isListed', [c.stock]], [FACTORY, factoryAbi, 'pools', [c.poolRef]],
  ]));
  checkRead(candidates.every((c, i) => listed[2 * i] && (listed[2 * i + 1] as Pool).stock === c.stock),
    'Candidate stock or pool does not match the v2 listing');

  const current = relation === 'current';
  const empty = state === 'NONE';
  const reason = empty ? 'NO_GRANT' : g.cancelled ? 'CANCELLED' : g.consumed ? 'CONSUMED' :
    relation === 'past' ? 'RELEASED' : !current ? 'NOT_SEALED' : broken ? 'SESSION_BROKEN' :
    halted ? 'HALTED' : agent !== DELEGATE ? 'WRONG_AGENT' : now >= bell ? 'BELL_REACHED' :
    now >= expiresAt ? 'EXPIRED' : null;
  return {
    chainId: 4663, version: 'v2', factory: FACTORY, delegate: DELEGATE, account, owner,
    blockNumber: String(BigInt(block)), blockHash: head.hash, timestamp: String(now),
    sessionId: String(session), session: relation, sealed: current, released: relation === 'past',
    halted: current ? halted : null, sessionBroken: current ? broken : null,
    agent: current ? agent : null, unlockAt: current ? String(bell) : null,
    accountState: { sessionId: String(latest), sealed, halted, sessionBroken: broken, agent, unlockAt: String(bell) },
    state, available: !reason, reason, revision: String(g.revision), grantId: empty ? null : g.id,
    executor: empty ? null : executor, expiresAt: empty ? null : String(expiresAt), usdgIn: empty ? null : String(usdgIn),
    cancelled: g.cancelled, consumed: g.consumed, choice: g.consumed ? g.choice : null,
    sharesOut: g.consumed ? String(g.sharesOut) : null, usdgDecimals: 6, shareDecimals: 18,
    candidates: candidates.map((c, choice) => ({ ...c, choice, minSharesOut: String(c.minSharesOut) })),
  };
}

export async function scopedStatus(chain: Chain, requested?: string) {
  requireInput(requested === undefined || (typeof requested === 'string' && uint64(requested)),
    'Use a positive uint64 session ID');
  const head = await canonical(chain, 'latest');
  const status = await readGrant(chain, head, requested);
  await canonical(chain, head.number, head);
  return status;
}

export function orderData(account: Address, input: Selection) {
  checkSelection(input);
  const data = encodeFunctionData({ abi: delegateAbi, functionName: 'executeBuy',
    args: [account, BigInt(input.sessionId), input.grantId as Hex, input.choice] });
  checkRead(data.length === 266);
  return data;
}

export async function previewGrant(chain: Chain, input: Selection) {
  checkSelection(input);
  const head = await canonical(chain, 'latest');
  const status = await readGrant(chain, head, input.sessionId);
  const { account, executor, grantId, usdgIn } = status;
  requireInput(status.available && executor && usdgIn && grantId && grantId === input.grantId.toLowerCase(),
    status.reason ? 'Grant unavailable: ' + status.reason : 'Grant ID changed');
  const candidate = status.candidates[input.choice];
  requireInput(candidate, 'Candidate is outside the grant');
  const data = orderData(account, input);
  const call = { from: executor, to: DELEGATE, data, value: '0x0' as const };
  let shares: bigint | null;
  try {
    const raw = await chain.rpc.request<Hex>('eth_call', [call, head.number]);
    checkRead(hash(raw), 'Invalid One buy simulation');
    shares = BigInt(raw);
    checkRead(shares === 0n || shares >= BigInt(candidate.minSharesOut), 'Output below the grant minimum');
  } catch (error) {
    if (!(error instanceof RpcError) || !(error.code === 3 ||
        (error.code === -32000 && error.revertData && error.revertData.length >= 10))) throw error;
    shares = null;
  }
  await canonical(chain, head.number, head);
  const latch = shares === 0n;
  const prediction = {
    ...status, ...candidate, grantId, executor, usdgIn, simulated: true, executed: false,
    outcome: shares === null ? 'REVERTED' : latch ? 'HALT_LATCHED' : 'BUY',
    wouldConsume: shares !== null, expectedSharesOut: shares === null ? null : String(shares),
    gateIndex: latch ? 5 : null,
    warning: latch ? 'Gate 05 would halt buys and consume the grant for zero shares.' : null,
  };
  return { head, call, prediction };
}

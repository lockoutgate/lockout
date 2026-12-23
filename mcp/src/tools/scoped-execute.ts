import { constants } from 'node:fs';
import { open } from 'node:fs/promises';
import { setTimeout as delay } from 'node:timers/promises';
import { keccak256, numberToHex, type Address, type Hex } from 'viem';
import { privateKeyToAccount } from 'viem/accounts';
import { CHAIN_ID, ToolError } from '../config.js';
import { Chain } from '../contracts.js';
import { journal } from '../journal.js';
import { RpcError } from '../rpc.js';
import { canonical, checkRead, DELEGATE, orderData, previewGrant, quantity, type Selection } from './scoped.js';
import { inspect, type ScopedReceipt } from './scoped-receipt.js';

export class SubmissionError extends ToolError {
  constructor(message: string, hash: Hex, readonly submitted: boolean | null) { super(message, hash); }
}

async function readExecutor(path: string) {
  try {
    const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    try {
      const info = await file.stat();
      if (!info.isFile() || info.size > 68 || (info.mode & 0o077) !== 0) throw new Error();
      const raw = await file.readFile('utf8');
      if (!/^0x[\da-fA-F]{64}(?:\r?\n)?$/.test(raw)) throw new Error();
      return privateKeyToAccount(raw.trim() as Hex);
    } finally { await file.close(); }
  } catch { throw new ToolError('Use a private, readable executor key file'); }
}

async function receipt(chain: Chain, hash: Hex) {
  const end = Date.now() + 30_000;
  while (Date.now() < end) {
    try {
      const rc = await chain.rpc.request<ScopedReceipt | null>('eth_getTransactionReceipt', [hash], end);
      if (rc !== null) return rc;
    } catch (error) {
      if (!(error instanceof RpcError && error.retryable)) throw error;
    }
    await delay(Math.max(0, Math.min(450, end - Date.now())));
  }
  throw new ToolError('Receipt unavailable', hash);
}

type Serialize = <T>(task: () => Promise<T>) => Promise<T>;
export function makeScopedExecutor(serialize: Serialize) {
  let active = false;
  const unresolved = new Map<Address, { hash: Hex; nonce: bigint }>();

  async function send(source: Chain, input: Selection, keyFile: string) {
    // All signing checks must be answered by the endpoint that will receive the transaction.
    const chain = new Chain({ ...source.config, urls: source.config.urls.slice(0, 1) });
    const preview = await previewGrant(chain, input);
    const { call, prediction, head } = preview;
    if (prediction.outcome !== 'BUY') throw new ToolError(prediction.warning ?? 'One buy simulation reverted');
    const signer = await readExecutor(keyFile);
    const { executor, account, owner } = prediction;
    if (signer.address !== executor || [account, owner, DELEGATE].includes(signer.address)) {
      throw new ToolError('Key does not match the grant executor');
    }
    const { rpc, config } = chain;
    const [estimate, price, balance, nonce] = await Promise.all([
      rpc.request<Hex>('eth_estimateGas', [call, head.number]),
      rpc.request<Hex>('eth_gasPrice'),
      rpc.request<Hex>('eth_getBalance', [executor, 'pending']),
      rpc.request<Hex>('eth_getTransactionCount', [executor, head.number]),
    ]);
    if (!quantity(estimate) || BigInt(estimate) < 21_000n || !quantity(price) || !BigInt(price) ||
        !quantity(balance) || !quantity(nonce) || !Number.isSafeInteger(Number(nonce))) {
      throw new ToolError('Invalid gas, balance or nonce response');
    }
    const gas = (BigInt(estimate) * 125n + 99n) / 100n;
    const maxFeePerGas = 2n * BigInt(price);
    if (gas > 1_500_000n || maxFeePerGas >= 1n << 256n) throw new ToolError('Gas estimate outside signing bounds');
    if (BigInt(balance) < gas * maxFeePerGas) throw new ToolError('Insufficient ETH for transaction gas');
    const prior = unresolved.get(executor);
    if (prior && BigInt(nonce) <= prior.nonce) {
      throw new SubmissionError('Check the earlier executor transaction before submitting again', prior.hash, null);
    }
    const [pending, current] = await Promise.all([
      rpc.request('eth_getTransactionCount', [executor, 'pending']),
      rpc.request('eth_getTransactionCount', [executor, 'latest']),
    ]);
    if (pending !== nonce || current !== nonce) throw new ToolError('Executor nonce changed or remains unresolved');
    await canonical(chain, head.number, head);
    const data = orderData(account, input);
    checkRead(call.from === signer.address && call.to === DELEGATE && data === call.data && data.length === 266);
    const raw = await signer.signTransaction({ type: 'eip1559', chainId: CHAIN_ID, to: DELEGATE, value: 0n,
      data, gas, nonce: Number(nonce), maxFeePerGas, maxPriorityFeePerGas: 0n });
    const hash = keccak256(raw);
    const record = (status: string, result?: Awaited<ReturnType<typeof inspect>>, code?: number) =>
      journal(config, 'scoped_buy_execute', input, hash, status, result, code);
    try { await record('submitting'); }
    catch { throw new SubmissionError('Transaction journal write failed before submission', hash, false); }

    unresolved.set(executor, { hash, nonce: BigInt(nonce) });
    let accepted = false;
    try {
      const returned = await rpc.request('eth_sendRawTransaction', [raw]);
      checkRead(returned === hash);
      accepted = true;
      const verified = await inspect(chain, preview, nonce, hash, await receipt(chain, hash));
      await record('confirmed', verified);
      unresolved.delete(executor);
      return { ...verified, nonce: String(BigInt(nonce)), gasLimit: numberToHex(gas) };
    } catch (error) {
      try {
        await record(accepted ? 'outcome_unavailable' : 'submission_error', undefined,
          error instanceof RpcError && Number.isSafeInteger(error.code) ? error.code : undefined);
      } catch { throw new SubmissionError('Transaction journal write failed. Check the transaction hash', hash, accepted || null); }
      throw new SubmissionError('One buy unconfirmed. Check the transaction hash. Do not resend', hash, accepted || null);
    }
  }

  return async (chain: Chain, input: Selection, keyFile: string) => {
    if (active) throw new ToolError('Another One buy request is in progress');
    active = true;
    try { return await serialize(() => send(chain, input, keyFile)); }
    finally { active = false; }
  };
}

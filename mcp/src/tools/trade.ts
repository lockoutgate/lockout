import { setTimeout as delay } from 'node:timers/promises';
import { keccak256, numberToHex, type Address, type Hex } from 'viem';
import { Chain, contractsFor, blockTag, encode } from '../contracts.js';
import { CHAIN_ID, readSigner, ToolError } from '../config.js';
import { RpcError } from '../rpc.js';
import { journal } from '../journal.js';
import { classifyReceipt, type Receipt, type Side, type Verdict } from '../verdict.js';
import { evaluate, prepare, type Order } from './preview.js';
import { identity, tradeAmounts } from './read.js';
import { makeScopedExecutor } from './scoped-execute.js';

export const FIXED_GAS = 1_500_000n;
const SUBMISSION_LOOKUP_MS = 5_000;
const RECEIPT_WAIT_MS = 30_000;

async function acceptedDespiteError(chain: Chain, hash: Hex): Promise<boolean> {
  const deadline = Date.now() + SUBMISSION_LOOKUP_MS;
  while (Date.now() < deadline) {
    if (await chain.rpc.transactionVisible(hash, deadline)) return true;
    const remaining = deadline - Date.now();
    if (remaining > 0) await delay(Math.min(250, remaining));
  }
  return false;
}

async function waitForReceipt(chain: Chain, hash: Hex, deadline: number): Promise<Receipt> {
  while (Date.now() < deadline) {
    try {
      const receipt = await chain.rpc.request<Receipt | null>('eth_getTransactionReceipt', [hash], deadline);
      if (receipt?.transactionHash.toLowerCase() === hash.toLowerCase()) return receipt;
    } catch (error) {
      if (!(error instanceof RpcError) || !error.retryable) throw new ToolError('Receipt lookup failed', hash);
    }
    const remaining = deadline - Date.now();
    if (remaining > 0) await delay(Math.min(450, remaining));
  }
  throw new ToolError('Transaction receipt was unavailable within 30 seconds', hash);
}

export function makeTrader() {
  let queue = Promise.resolve();
  function serialize<T>(task: () => Promise<T>) {
    const work = queue.then(task);
    queue = work.then(() => undefined, () => undefined);
    return work;
  }
  const trade = (chain: Chain, side: Side, input: Order) => serialize(() => execute(chain, side, input));
  return Object.assign(trade, { scoped: makeScopedExecutor(serialize) });
}

async function execute(chain: Chain, side: Side, input: Order) {
  const head = await chain.check();
  const { account, version } = chain.config;
  const { accountAbi } = contractsFor(version);
  const signer = await readSigner(chain.config.keyFile);
  const state = await chain.state(head.number);
  const owner = await chain.call<Address>(account, accountAbi, 'owner', [], head.number);
  const isAgent = (agent: Address) => signer.address.toLowerCase() === agent.toLowerCase()
    && signer.address.toLowerCase() !== owner.toLowerCase();
  if (!isAgent(state.agent)) throw new ToolError('This key is not the agent of this account');

  const { order, prediction } = await prepare(chain, head, side, input, state);
  if (prediction.gateIndex === 0) throw new ToolError('The agent or account is unauthorized');
  const data = encode(accountAbi, side, [order.stock, order.amount, order.minOut, order.poolRef]);
  const tx = { to: account, from: signer.address, data };
  let gas = FIXED_GAS;
  if (prediction.outcome === 'EXECUTED') {
    try {
      const estimate = BigInt(await chain.rpc.request<Hex>('eth_estimateGas', [tx]));
      gas = (estimate * 125n + 99n) / 100n;
    } catch (error) {
      // State can move from pass to reject between prediction and estimation.
      if (!(error instanceof RpcError) || error.retryable || !error.revertData) throw error;
    }
  }
  const maxFeePerGas = 2n * BigInt(await chain.rpc.request<Hex>('eth_gasPrice'));
  const balance = BigInt(await chain.rpc.request<Hex>('eth_getBalance', [signer.address, 'pending']));
  if (balance < gas * maxFeePerGas) throw new ToolError('Insufficient ETH for transaction gas');
  const nonce = Number(await chain.rpc.request<Hex>('eth_getTransactionCount', [signer.address, 'pending']));
  const currentAgent = await chain.call<Address>(account, accountAbi, 'agent');
  if (!isAgent(currentAgent)) throw new ToolError('This key is not the agent of this account');

  const signed = await signer.signTransaction({ type: 'eip1559', chainId: CHAIN_ID, to: account, data, gas, nonce,
    maxFeePerGas, maxPriorityFeePerGas: 0n });
  const hash = keccak256(signed);
  await journal(chain.config, side, order, hash, 'submitting');
  try {
    const accepted = await chain.rpc.request<Hex>('eth_sendRawTransaction', [signed]);
    if (accepted.toLowerCase() !== hash.toLowerCase()) throw new ToolError('RPC returned an unexpected transaction hash', hash);
  } catch (error) {
    if (!(error instanceof RpcError)) throw error;
    const ambiguous = error.retryable || error.code === -32000 || error.code === -32003;
    if (!ambiguous || !await acceptedDespiteError(chain, hash)) {
      const rpcCode = Number.isSafeInteger(error.code) ? error.code : -1;
      await journal(chain.config, side, order, hash, 'submission_error', undefined, rpcCode);
      throw new ToolError('RPC did not accept the transaction', hash);
    }
  }
  try {
    const receipt = await waitForReceipt(chain, hash, Date.now() + RECEIPT_WAIT_MS);
    const halted = await chain.call<boolean>(account, accountAbi, 'halted', [], receipt.blockNumber);
    let replay: Verdict | undefined;
    const previous = BigInt(receipt.blockNumber) - 1n;
    if (Number(receipt.status) === 0 && previous >= 0n) {
      try { replay = await evaluate(chain, side, { agent: signer.address, halted }, order, blockTag(previous)); }
      catch { /* A replay failure cannot change the receipt outcome. */ }
    }
    const result = classifyReceipt(side, account, receipt, halted, replay, version);
    await journal(chain.config, side, order, hash, 'confirmed', result);
    return {
      ...identity(chain), ...result, amounts: tradeAmounts(side, result), poolRef: order.poolRef, minOut: String(order.minOut),
      minOutAmount: prediction.minOutAmount, venue: prediction.venue, selection: prediction.selection, gasLimit: numberToHex(gas), prediction,
      predictionMatched: result.outcome === prediction.outcome && result.executed === prediction.executed
        && result.gateIndex === prediction.gateIndex && result.reason === prediction.reason
        && result.errorSelector === prediction.errorSelector
        && result.sharesOut === prediction.sharesOut && result.usdgPaid === prediction.usdgPaid
        && result.sharesPaid === prediction.sharesPaid && result.usdgOut === prediction.usdgOut
        && result.tradePnl === prediction.tradePnl,
    };
  } catch (error) {
    await journal(chain.config, side, order, hash, 'outcome_unavailable');
    if (error instanceof ToolError && error.txHash) throw error;
    throw new ToolError('Could not determine the transaction outcome', hash);
  }
}

import { randomBytes } from 'node:crypto';
import type { Address } from 'viem';
import { address, check, DELEGATE, FACTORY, failure, fields, identifier, LENS, safe } from './checks.js';
import { snapshot, stable, type Snapshot } from './chain.js';
import { execute, localExecutor, recorded, reserved, type Executor, type Ticket } from './executor.js';
import { session, selection, simulate, status, type Selection, type StatusInput } from './grant.js';
import { account, buyInput, markets, preview, type BuyInput } from './read.js';
import { confirm } from './receipt.js';
import { Rpc } from './rpc.js';

export { CHAIN_ID, FACTORY, LENS, DELEGATE, LockoutError, type ErrorCode, type Choice } from './checks.js';
export type { BuyInput, Selection, StatusInput };
export type LockoutOptions = { account: string; localPort?: number; executor?: boolean };
export type ExecuteInput = { previewId: string };
export type ConfirmInput = { txHash: string };

export class Lockout {
  readonly #account: Address;
  readonly #rpc: Rpc;
  readonly #executor?: Executor;
  #ticket?: Ticket;
  #sequence = 0;

  constructor(options: LockoutOptions) {
    try {
      fields(options, ['account'], ['localPort', 'executor']);
      check(arguments.length === 1 && (options.executor === undefined || typeof options.executor === 'boolean'), 'INPUT');
      this.#account = address(options.account, 'ACCOUNT');
      check(![FACTORY, DELEGATE, LENS].includes(this.#account), 'ACCOUNT');
      this.#rpc = new Rpc(options.localPort);
      if (options.executor) this.#executor = localExecutor();
    } catch (e) { throw failure(e, 'INPUT'); }
  }

  get executionEnabled() { return !!this.#executor; }

  #read<T>(read: (s: Snapshot) => Promise<T>) {
    return safe(async () => {
      const s = await snapshot(this.#rpc, this.#account);
      return stable(s, await read(s));
    });
  }

  async markets() {
    check(!arguments.length, 'INPUT');
    return this.#read(markets);
  }

  async accountState() {
    check(!arguments.length, 'INPUT');
    return this.#read(async s => (await account(s)).summary);
  }

  async previewBuy(input: BuyInput) {
    check(arguments.length === 1, 'INPUT');
    const order = buyInput(input);
    return this.#read(s => preview(s, order));
  }

  async scopedBuyStatus(input: StatusInput = {}) {
    check(arguments.length <= 1, 'INPUT');
    const requested = session(input);
    return this.#read(s => status(s, requested));
  }

  async scopedBuyPreview(input: Selection) {
    this.#ticket = undefined;
    const seq = ++this.#sequence;
    check(arguments.length === 1, 'INPUT');
    const picked = selection(input);
    const { prediction, order, head } = await this.#read(async s =>
      ({ ...await simulate(s, picked), head: s.head }));
    const executorMatches = this.#executor ? this.#executor.address === order.executor : null;
    const executionBlocker = !this.#executor ? 'READ_ONLY' : !executorMatches ? 'WRONG_EXECUTOR' :
      prediction.outcome !== 'BUY' ? prediction.outcome : seq !== this.#sequence ? 'SUPERSEDED' :
      reserved(this.#executor, order.grantId) ? 'ATTEMPT' : null;
    const canExecute = executionBlocker === null;
    const previewId = canExecute ? 'p_' + randomBytes(32).toString('base64url') : null;
    if (previewId) this.#ticket = { id: previewId, order, head };
    return { ...prediction, executorMatches, executionBlocker, canExecute, previewId };
  }

  async executeScopedBuy(input: ExecuteInput) {
    const ticket = this.#ticket;
    this.#ticket = undefined;
    ++this.#sequence;
    check(this.#executor, 'DISABLED');
    fields(input, ['previewId']);
    check(arguments.length === 1 && ticket && ticket.id === input.previewId, 'PREVIEW');
    return safe(() => execute(this.#rpc, this.#executor!, ticket));
  }

  async confirmScopedBuy(input: ConfirmInput) {
    check(this.#executor, 'DISABLED');
    fields(input, ['txHash']);
    check(arguments.length === 1, 'INPUT');
    const record = recorded(this.#executor, this.#account, identifier(input.txHash));
    return confirm(this.#rpc, record);
  }
}

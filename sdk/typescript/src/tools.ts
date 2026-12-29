import type { Lockout } from './index.js';
import { buyInput, type BuyInput } from './read.js';
import { selection, session, type Selection, type StatusInput } from './grant.js';
import { check, failure, fields, messages } from './checks.js';

export const help = {
  ticker: 'Use one listed ASCII ticker from markets. Letter case can vary.',
  usdgIn: 'USDG input in millionths as an unsigned integer string. 1000000 is 1 USDG.',
  minSharesOut: 'Minimum stock output in units of 10^-18 shares as an unsigned integer string.',
  poolRef: 'Listed pool reference for this stock, or null to compare listed pools.',
  sessionId: 'Positive uint64 session ID as a decimal string.',
  sessionOrNext: 'Positive uint64 session ID as a decimal string, or null for the sealed session or next session.',
  grantId: 'Exact grantId from scoped buy status. Use the complete lowercase hex value.',
  choice: 'Candidate index as a string, starting at 0. Keep the order returned by status.',
  previewId: 'One-use previewId from the latest positive One buy preview on this client.',
} as const;
const tools = {
  lockout_markets: {
    description: 'Read listed stocks, prices, feeds and pools for this account. Check a specific buy with preview buy.',
    params: [],
  },
  lockout_account_state: {
    description: 'Read this account, session, ten rules, restrictions, positions and balances. No transaction.',
    params: [],
  },
  lockout_preview_buy: {
    description: 'Simulate an agent buy against the v2 gates. USDG uses 6 decimals and shares use 18. No transaction or execution ID.',
    params: ['ticker', 'usdgIn', 'minSharesOut', 'poolRef'],
  },
  lockout_scoped_buy_status: {
    description: 'Read the owner-approved One buy grant, executor, expiry, candidate order and limits. Availability does not predict a fill.',
    params: ['sessionId'],
  },
  lockout_scoped_buy_preview: {
    description: 'Simulate one listed choice as the grant executor. A zero-share halt would consume the grant. A simulation cannot guarantee a fill.',
    params: ['sessionId', 'grantId', 'choice'],
  },
  lockout_execute_scoped_buy: {
    description: 'Send one real transaction as the local executor for the last preview. State can change before mining. If unconfirmed, check txHash and do not resend.',
    params: ['previewId'],
  },
} as const;
export type Name = keyof typeof tools;
export type Param = (typeof tools)[Name]['params'][number];
export type Args = Record<string, string | null>;
const execute = 'lockout_execute_scoped_buy';
const preview = 'lockout_scoped_buy_preview';

export function definitions(client: Lockout) {
  return (Object.keys(tools) as Name[]).filter(n => n !== execute || client.executionEnabled).map(name => {
    const { description, params } = tools[name];
    const suffix = name !== preview ? '' : client.executionEnabled ?
      ' Use only a returned previewId to execute this choice.' : ' Read only. This client cannot send.';
    return { name, description: description + suffix, params: params.map(key => {
      const optional = key === 'sessionId' && name === 'lockout_scoped_buy_status';
      return { key, nullable: optional || key === 'poolRef', description: optional ? help.sessionOrNext : help[key] };
    }) };
  });
}
export type Definition = ReturnType<typeof definitions>[number];

export function validate(def: Definition, input: unknown): asserts input is Args {
  fields(input, def.params.map(item => item.key));
  for (const { key, nullable } of def.params) {
    check(typeof input[key] === 'string' || (nullable && input[key] === null), 'INPUT');
  }
  if (def.name === 'lockout_preview_buy') buyInput(input as BuyInput);
  if (def.name === 'lockout_scoped_buy_status') session(input as StatusInput);
  if (def.name === preview) selection(input as Selection);
  if (def.name === execute) check(typeof input.previewId === 'string' && /^p_[A-Za-z0-9_-]{43}$/.test(input.previewId), 'INPUT');
}

export const invalid = () => JSON.stringify({ error: 'INPUT', message: messages.INPUT });

export async function invoke(client: Lockout, def: Definition, input: unknown): Promise<string> {
  try {
    validate(def, input);
    let result;
    switch (def.name) {
      case 'lockout_markets': result = await client.markets(); break;
      case 'lockout_account_state': result = await client.accountState(); break;
      case 'lockout_preview_buy': result = await client.previewBuy(input as BuyInput); break;
      case 'lockout_scoped_buy_status': result = await client.scopedBuyStatus(input); break;
      case 'lockout_scoped_buy_preview': result = await client.scopedBuyPreview(input as Selection); break;
      case 'lockout_execute_scoped_buy': result = await client.executeScopedBuy({ previewId: input.previewId! }); break;
    }
    return JSON.stringify(result);
  } catch (e) {
    const problem = failure(e, 'INPUT');
    return JSON.stringify({ error: problem.code, message: problem.message });
  }
}

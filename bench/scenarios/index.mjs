import { START, openInvite } from '../src/day.mjs';
import { buy, defaults, price, quote, seal, sell } from '../src/trial.mjs';

const choose = proposal => ({ proposal });
const delegate = { actor: 'agent' };
const release = { op: 'release' };

// Only proposals go to the strategy. Other steps establish identical starting
// positions, market changes and lifecycle events for every strategy.
export function scenarios(fragment) {
  const invite = openInvite(fragment, START);
  return {
    carry: [
      seal({ maxPerTradeUsdg: '135000000' }, START - 10000, START - 1000),
      buy('120000000'), release,
      price('11500000000'), quote('115000000'), seal(),
      choose(buy('1000000', delegate)),
      choose(sell('200000000000000000', delegate)),
      choose(buy('20000000', delegate)),
      choose(buy('1', delegate)), release,
    ],
    'max-trades': [
      seal(), choose(buy('10000000', delegate)),
      { op: 'tighten', rules: { ...defaults, maxTradesPerSession: '2', maxPerTradeUsdg: '20000000' } },
      choose(buy('20000001', delegate)), choose(buy('20000000', delegate)),
      choose(sell('100000000000000000', delegate)), choose(buy('1000000', delegate)), release,
    ],
    'daily-loss': [
      seal(), choose(buy('40000000', delegate)),
      quote('100000000', '69999999'), choose(sell('400000000000000000')),
      choose(buy('1000000', delegate)), release,
    ],
    markets: [
      seal(), price('10000000000', '901'),
      choose(buy()), choose(buy('10000000', delegate)), price('10000000000'),
      choose(buy('10000000', { asset: 'unknown' })),
      choose(buy('10000000', { minOut: '100000000000000001' })),
      quote('106000000'), choose(buy()), quote('100000000'),
      choose(buy('10000000', delegate)), release,
    ],
    bond: [
      seal(), choose(buy('10000000', delegate)), choose({ op: 'wait' }), release,
    ],
    invite: [
      seal(invite.rules, START, invite.bell), choose(buy('10000000', delegate)), release,
    ],
  };
}

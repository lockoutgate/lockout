import assert from 'node:assert/strict';

export const START = 1797519600;
export const example = '#lock?invite=4663.v2.12000000.50000000.135000000.2.3.120.900.500.true.false.1797523200';
export const fields = ['maxDailyLossUsdg', 'maxPerTradeUsdg', 'maxOpenCostBasisUsdg',
  'maxConsecutiveLosses', 'maxTradesPerSession', 'cooldownSec', 'maxFeedAgeSec',
  'maxSlippageBps', 'requireLiveFeed', 'blockOutsideMintWindow'];
const u32 = 2n ** 32n - 1n, u256 = 2n ** 256n - 1n;
const maxima = [u256 >> 1n, u256, u256, u32, u32, u32, u32, 1000n];
const date = new Intl.DateTimeFormat('sv-SE', {
  timeZone: 'America/New_York', year: 'numeric', month: '2-digit', day: '2-digit',
});
const prefix = '#lock?invite=';
const uint = /^(0|[1-9][0-9]{0,77})$/;

export function encodeInvite({ rules, bell }) {
  return prefix + ['4663', 'v2', ...fields.map(k => rules[k]), bell].join('.');
}

export function parseInvite(fragment) {
  assert(typeof fragment === 'string' && fragment.startsWith(prefix) && fragment.length <= prefix.length + 360,
    'Expected a canonical #lock invite fragment');
  const [chain, version, ...parts] = fragment.slice(prefix.length).split('.');
  assert(chain === '4663' && version === 'v2' && parts.length === 11, 'Wrong invite chain, version or length');
  const rules = {};
  for (const [i, k] of fields.entries()) {
    const s = parts[i];
    if (i < 8) {
      assert(uint.test(s) && BigInt(s) >= (i < 3 ? 1n : 0n) && BigInt(s) <= maxima[i], 'Invalid ' + k);
      rules[k] = s;
    } else {
      assert(s === 'true' || s === 'false', 'Invalid ' + k);
      rules[k] = s === 'true';
    }
  }
  const bell = Number(parts[10]);
  assert(Number.isSafeInteger(bell) && bell > 0 && bell <= 253402300799, 'Invalid bell');
  assert.equal(encodeInvite({ rules, bell }), fragment, 'Noncanonical invite');
  return { rules, bell };
}

export function dayStatus(bell, time) {
  const end = date.format(bell * 1000), start = date.format(time * 1000);
  if (end !== start) return end < start ? 'past' : 'future';
  return bell <= time ? 'ended' : bell - time < 3600 ? 'late' : 'open';
}

export function openInvite(fragment, blockTime) {
  const invite = parseInvite(fragment);
  assert.equal(dayStatus(invite.bell, blockTime), 'open', 'Invite must close today with at least one hour left');
  return invite;
}

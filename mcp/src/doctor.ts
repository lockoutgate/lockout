import { readFile } from 'node:fs/promises';
import { formatUnits, isAddressEqual, zeroAddress, type Hex } from 'viem';
import { privateKeyToAddress } from 'viem/accounts';
import { ToolError } from './config.js';
import { contractsFor, type State } from './contracts.js';
import { chainId, cliAddress, readChain, registeredHead, safeError } from './read-cli.js';
import { accountHeadroom, agentMaxAge, amount, marketRows, usd } from './tools/read.js';

const eastern = new Intl.DateTimeFormat('en-CA', {
  timeZone: 'America/New_York', dateStyle: 'medium', timeStyle: 'long', hourCycle: 'h23',
});
const date = (timestamp: bigint) => new Date(Number(timestamp) * 1000);
const utc = (timestamp: bigint) => date(timestamp).toISOString();
function status(s: State) {
  if (s.sessionBroken) return 'BROKEN';
  if (s.sealed_ && s.halted) return 'LATCHED';
  if (s.sealed_) return 'SEALED';
  return s.sessionId > 0n ? 'RELEASED' : 'OPEN';
}

export async function doctor(args: string[]) {
  let json = false;
  let override: string | undefined;
  let account;
  try {
    for (let i = 0; i < args.length; i++) {
      const arg = args[i];
      if (arg === '--json' && !json) json = true;
      else if (arg === '--account' && override === undefined && args[i + 1]) override = args[++i];
      else throw new ToolError('Usage: lockout-mcp doctor [--account <address>] [--json]');
    }
    account = cliAddress(override ?? process.env.LOCKOUT_ACCOUNT, 'Account');
  } catch (error) { console.error(safeError(error)); return 2; }

  let secret: string | undefined;
  let section = 'rpc';
  try {
    const chain = readChain(account);
    const start = performance.now();
    const id = await chainId(chain);
    const latencyMs = Math.round(performance.now() - start);
    section = 'account';
    const head = await registeredHead(chain);
    const { factory, lens, version } = chain.config;
    const { accountAbi, lensAbi } = contractsFor(version);
    const block = head.number;
    const state = await chain.state(block);
    const now = BigInt(head.timestamp);
    const phase = status(state);
    section = 'agent';
    let keyMatch;
    const keyPath = process.env.LOCKOUT_AGENT_KEY_FILE;
    if (keyPath) {
      try {
        const key = (await readFile(keyPath, 'utf8')).trim();
        if (!/^0x[0-9a-fA-F]{64}$/.test(key)) throw new Error();
        secret = key.slice(2).toLowerCase();
        keyMatch = isAddressEqual(privateKeyToAddress(key as Hex), state.agent) ? 'matches' : 'does not match';
      } catch { throw new ToolError('Agent key file is unreadable or invalid'); }
    }
    const balance = BigInt(await chain.rpc.request<Hex>('eth_getBalance', [state.agent, block]));
    section = 'feeds';
    const [markets, ageCap] = await Promise.all([
      marketRows(chain, state, block),
      chain.call<bigint>(account, accountAbi, 'AGENT_MAX_FEED_AGE', [], block),
    ]);
    const maxFeedAge = agentMaxAge(state, Number(ageCap));
    const fresh = markets.filter(({ feed, answer, age }) => feed !== zeroAddress && answer > 0n && age <= maxFeedAge).length;
    section = 'mint window';
    const [outside, next] = await chain.call<[boolean, bigint]>(lens, lensAbi, 'mintWindow', [now], block);
    const unlockAt = state.unlockAt ? { utc: utc(state.unlockAt), et: eastern.format(date(state.unlockAt)) } : null;
    const limits = accountHeadroom(state, now, version);
    const gate17Applies = limits.cost !== null && state.rules.blockOutsideMintWindow;
    const headroom = !state.sealed_ ? undefined : limits.cost === null ? { message: 'bell reached' }
      : state.halted || state.sessionBroken ? { message: 'buys closed until the bell' } : {
        gate12: usd(limits.cost), gate05: usd(limits.loss), buyRestrictions: limits.buyRestrictions,
      };
    const snapshot = {
      rpc: { chainId: id, block: Number(block), time: utc(now), latencyMs },
      account: { address: account, factory, lens, version, status: phase, sessionId: String(state.sessionId), unlockAt,
        unpricedHoldings: limits.unpricedHoldings, unavailable: state.unavailable, gate05: limits.gate05 },
      agent: { address: state.agent, balance: amount(balance, 18, 'ETH'), key: keyMatch },
      feeds: { fresh, listed: markets.length, maxAgeSeconds: maxFeedAge },
      mintWindow: { open: !outside, next: next ? utc(next) : null, gate17Applies },
      headroom,
    };
    const lines = [
      'rpc · chain ' + id + ' · block ' + Number(block) + ' · ' + snapshot.rpc.time + ' · ' + latencyMs + ' ms',
      'account · ' + account + ' · ' + version + ' · ' + phase + ' · session ' + state.sessionId +
        (unlockAt ? ' · bell ' + unlockAt.utc + ' / ' + unlockAt.et : ''),
      'agent · ' + state.agent + ' · ' + formatUnits(balance, 18) + ' ETH' + (keyMatch ? ' · key ' + keyMatch : ''),
      'feeds · ' + fresh + ' of ' + markets.length + ' listed stocks · age ≤ ' + maxFeedAge + ' s',
      'mint window · ' + (outside ? 'closed' : 'open') + (next ? ' · next ' + utc(next) : '') +
        (gate17Applies ? ' · gate 17 applies' : ''),
    ];
    if (limits.gate05?.stock) lines.push('gate 05 · ' + limits.gate05.reason + ' · ' + limits.gate05.stock);
    if (headroom) lines.push('headroom · ' + ('message' in headroom ? headroom.message :
      'gate 12 ' + headroom.gate12.formatted + ' · gate 05 ' + headroom.gate05.formatted +
      (headroom.buyRestrictions.length ? ' · ' + headroom.buyRestrictions.join(', ') : '')));
    const output = json ? JSON.stringify(snapshot) : lines.join('\n');
    if (secret && output.toLowerCase().includes(secret)) throw new ToolError('Could not print the account report');
    console.log(output);
    return keyMatch === 'does not match' ? 1 : 0;
  } catch (error) {
    const message = safeError(error);
    if (json) console.log(JSON.stringify({ error: { section, message } }));
    else console.error(section + ' · ' + message);
    return 1;
  }
}

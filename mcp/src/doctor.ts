import { readFile } from 'node:fs/promises';
import { formatUnits, isAddressEqual, zeroAddress, type Hex } from 'viem';
import { privateKeyToAddress } from 'viem/accounts';
import { ToolError } from './config.js';
import { accountAbi, lensAbi, type Market, type State } from './contracts.js';
import { chainId, cliAddress, readChain, registeredHead, safeError } from './read-cli.js';
import { amount, remaining } from './tools/read.js';

const eastern = new Intl.DateTimeFormat('en-CA', {
  timeZone: 'America/New_York', dateStyle: 'medium', timeStyle: 'long', hourCycle: 'h23',
});
const date = (timestamp: bigint) => new Date(Number(timestamp) * 1000);
const utc = (timestamp: bigint) => date(timestamp).toISOString();
function usdg(value: bigint) {
  const cents = (value + 5000n) / 10000n;
  return { raw: value.toString(), formatted: (cents / 100n) + '.' + (cents % 100n).toString().padStart(2, '0') + ' USDG' };
}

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
    const { factory, lens } = chain.config;
    const block = head.number;
    const lensFactory = await chain.call<typeof factory>(lens, lensAbi, 'factory', [], block);
    if (!isAddressEqual(lensFactory, factory)) throw new ToolError('Lens factory does not match');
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
    const [markets, maxFeedAge] = await Promise.all([
      chain.call<Market[]>(lens, lensAbi, 'markets', state.sealed_ ? [state.rules] : [], block),
      chain.call<bigint>(account, accountAbi, 'AGENT_MAX_FEED_AGE', [], block),
    ]);
    const fresh = markets.filter(({ feed, gates }) => feed !== zeroAddress && gates.answer > 0n && gates.age <= maxFeedAge).length;
    section = 'mint window';
    const [outside, next] = await chain.call<[boolean, bigint]>(lens, lensAbi, 'mintWindow', [now], block);
    const unlockAt = state.unlockAt ? { utc: utc(state.unlockAt), et: eastern.format(date(state.unlockAt)) } : null;
    const gate17Applies = state.rules.blockOutsideMintWindow;
    const headroom = phase === 'LATCHED' ? { message: 'buys closed until the bell' } : state.sealed_ ? {
      gate12: usdg(remaining(state.rules.maxOpenCostBasisUsdg, state.positions.reduce((sum, p) => sum + p.cost, 0n))),
      gate05: usdg(remaining(state.rules.maxDailyLossUsdg, state.effectiveTotalLossUsdg)),
    } : undefined;
    const snapshot = {
      rpc: { chainId: id, block: Number(block), time: utc(now), latencyMs },
      account: { address: account, factory, lens, status: phase, sessionId: String(state.sessionId), unlockAt },
      agent: { address: state.agent, balance: amount(balance, 18, 'ETH'), key: keyMatch },
      feeds: { fresh, listed: markets.length, maxAgeSeconds: Number(maxFeedAge) },
      mintWindow: { open: !outside, next: next ? utc(next) : null, gate17Applies },
      headroom,
    };
    const lines = [
      'rpc · chain ' + id + ' · block ' + Number(block) + ' · ' + snapshot.rpc.time + ' · ' + latencyMs + ' ms',
      'account · ' + account + ' · ' + phase + ' · session ' + state.sessionId +
        (unlockAt ? ' · bell ' + unlockAt.utc + ' / ' + unlockAt.et : ''),
      'agent · ' + state.agent + ' · ' + formatUnits(balance, 18) + ' ETH' + (keyMatch ? ' · key ' + keyMatch : ''),
      'feeds · ' + fresh + ' of ' + markets.length + ' listed stocks · age ≤ ' + maxFeedAge + ' s',
      'mint window · ' + (outside ? 'closed' : 'open') + (next ? ' · next ' + utc(next) : '') +
        (gate17Applies ? ' · gate 17 applies' : ''),
    ];
    if (headroom) lines.push('headroom · ' + ('message' in headroom ? headroom.message :
      'gate 12 ' + headroom.gate12.formatted + ' · gate 05 ' + headroom.gate05.formatted));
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

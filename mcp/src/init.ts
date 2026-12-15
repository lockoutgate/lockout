import { closeSync, constants, fstatSync, mkdirSync, mkdtempSync, openSync, readFileSync, renameSync, rmSync,
  writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { getAddress, isAddress, type Hex } from 'viem';
import { generatePrivateKey, privateKeyToAccount } from 'viem/accounts';

import { selection } from './config.js';
import { readChain, safeError } from './read-cli.js';

const clients = ['claude-code', 'claude-desktop', 'codex', 'cursor'] as const;
export const usage = 'Usage: lockout-mcp init [--key-file <path>] [--account <address>] ' +
  '[--client claude-code|claude-desktop|codex|cursor|all] [--force] [--help|-h]';
type Client = typeof clients[number];

class InvalidKey extends Error {}
const code = (error: unknown) => (error as NodeJS.ErrnoException).code;
const json = (value: string) => JSON.stringify(value).replace(/\x7f/g, '\\u007f');
const shell = (value: string) => "'" + value.replaceAll("'", "'\"'\"'") + "'";

function options(args: string[]) {
  let file = join(homedir(), '.lockout', 'agent.key');
  let account = '<your-lockout-account>';
  let client: Client | 'all' = 'all';
  let force = false;
  let help = false;
  for (let i = 0; i < args.length; i++) {
    const name = args[i];
    if (name === '--force') { force = true; continue; }
    if (name === '--help' || name === '-h') { help = true; continue; }
    if (name !== '--key-file' && name !== '--account' && name !== '--client') throw new Error('Unknown option.');
    const value = args[++i];
    if (!value || value.startsWith('--') || value === '-h') throw new Error(name + ' requires a value.');
    if (name === '--key-file') file = value;
    if (name === '--account') {
      if (!isAddress(value)) throw new Error('Invalid account address.');
      account = getAddress(value);
    }
    if (name === '--client') {
      if (value !== 'all' && !clients.includes(value as Client)) throw new Error('Invalid client.');
      client = value as Client | 'all';
    }
  }
  return { file: resolve(file), account, client, force, help };
}

function readKey(file: string) {
  const fd = openSync(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    if (!fstatSync(fd).isFile()) throw new Error();
    const key = readFileSync(fd, 'utf8').trim();
    if (!/^0x[0-9a-f]{64}$/i.test(key) || !key.startsWith('0x')) throw new InvalidKey();
    return key as Hex;
  } finally { closeSync(fd); }
}

function keyFile(file: string, force: boolean) {
  if (!force) {
    try { return readKey(file); }
    catch (error) { if (code(error) !== 'ENOENT') throw error; }
  }
  const parent = dirname(file);
  mkdirSync(parent, { recursive: true, mode: 0o700 });
  const key = generatePrivateKey();
  try { writeFileSync(file, key + '\n', { flag: 'wx', mode: 0o600 }); }
  catch (error) {
    if (code(error) !== 'EEXIST') throw error;
    if (!force) return readKey(file);
    const temp = mkdtempSync(join(parent, '.lockout-key-'));
    try {
      const replacement = join(temp, 'agent.key');
      writeFileSync(replacement, key + '\n', { flag: 'wx', mode: 0o600 });
      renameSync(replacement, file);
    } finally { rmSync(temp, { recursive: true, force: true }); }
  }
  return key;
}

export async function init(args: string[]) {
  let parsed: ReturnType<typeof options>;
  try { parsed = options(args); }
  catch (error) {
    console.error(error instanceof Error ? error.message : 'Invalid options.');
    return 2;
  }
  const { file, account, client, force, help } = parsed;
  if (help) { console.log(usage); return 0; }
  let factory, lens;
  try {
    if (isAddress(account)) {
      const chain = readChain(account);
      await chain.check();
      ({ factory, lens } = chain.config);
    } else ({ factory, lens } = selection());
  } catch (error) {
    console.error(safeError(error));
    return 1;
  }
  let key: Hex;
  let address: string;
  try {
    key = keyFile(file, force);
    try { address = privateKeyToAccount(key).address; }
    catch { throw new InvalidKey(); }
  } catch (error) {
    console.error(error instanceof InvalidKey ? 'Invalid agent key file: ' + json(file) : 'Could not access the agent key file.');
    return 1;
  }

  const env = { LOCKOUT_FACTORY: factory, LOCKOUT_LENS: lens, LOCKOUT_ACCOUNT: account, LOCKOUT_AGENT_KEY_FILE: file };
  const command = 'npx';
  const argsForServer = ['-y', 'lockout-mcp'];
  const pairs = Object.entries(env);
  const desktop = JSON.stringify({ mcpServers: { lockout: { command, args: argsForServer, env } } }, null, 2);
  const settings: Record<Client, string> = {
    'claude-code': 'Claude Code:\nclaude mcp add lockout ' +
      pairs.map(([name, value]) => '-e ' + shell(name + '=' + value)).join(' ') + ' -- npx -y lockout-mcp',
    'claude-desktop': 'Claude Desktop:\n' + desktop,
    codex: 'Codex:\n[mcp_servers.lockout]\ncommand = "npx"\nargs = ["-y", "lockout-mcp"]\nenv = { ' +
      pairs.map(([name, value]) => name + ' = ' + json(value)).join(', ') + ' }',
    cursor: 'Cursor:\n' + desktop,
  };
  const sections = (client === 'all' ? clients : [client]).map((name) => settings[name]);
  const text = ['Agent address: ' + address + '\nKey file: ' + json(file), ...sections,
    'Open the lock page to set this address as the agent.\nhttps://lockout.exchange/#lock?agent=' + address].join('\n\n');
  if (text.toLowerCase().includes(key.slice(2).toLowerCase())) {
    console.error('Could not print the agent configuration.');
    return 1;
  }
  console.log(text);
  return 0;
}

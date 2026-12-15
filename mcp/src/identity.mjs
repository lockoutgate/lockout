import { decodeEventLog, encodeEventTopics, getAddress, numberToHex, zeroAddress } from 'viem';

const lower = value => String(value).toLowerCase();
const same = (left, right) => lower(left) === lower(right);
const quantity = value => typeof value === 'string' && /^0x[0-9a-f]+$/i.test(value);
const hash = value => typeof value === 'string' && /^0x[0-9a-f]{64}$/i.test(value);
const maxWindow = 10_000_000n;

export class MembershipError extends Error {
  constructor(message, missing = false) {
    super(message);
    this.missing = missing;
  }
}

function mismatch(message = 'Account creation record does not match') {
  throw new MembershipError(message);
}

export function logKey(log, start, end, address) {
  if (!same(log.address, address) || !quantity(log.blockNumber) || !quantity(log.logIndex) ||
      !hash(log.transactionHash) || BigInt(log.blockNumber) < start || BigInt(log.blockNumber) > end) {
    mismatch('Log outside the requested range');
  }
  return lower(address) + ':' + lower(log.transactionHash) + ':' + BigInt(log.logIndex);
}

export function uniqueLogs(logs, address, start, end) {
  const unique = new Map();
  for (const log of logs) {
    if (log?.removed) continue;
    const key = logKey(log, start, end, address);
    const previous = unique.get(key);
    if (previous && (BigInt(previous.blockNumber) !== BigInt(log.blockNumber) ||
      lower(previous.data) !== lower(log.data) || lower(previous.topics) !== lower(log.topics))) mismatch();
    unique.set(key, log);
  }
  return [...unique.values()].sort((a, b) =>
    Number(BigInt(a.blockNumber) - BigInt(b.blockNumber) || BigInt(a.logIndex) - BigInt(b.logIndex)));
}

export function logWindows(address, start, end) {
  const filters = [];
  for (let from = BigInt(start); from <= BigInt(end); from += maxWindow) {
    const last = from + maxWindow - 1n;
    filters.push({ address, fromBlock: numberToHex(from), toBlock: numberToHex(last < BigInt(end) ? last : BigInt(end)) });
  }
  return filters;
}

export function creationRows(deployment, factoryAbi, logs, block) {
  const { chainId, version, factory, factoryBlock } = deployment;
  const topic = encodeEventTopics({ abi: factoryAbi, eventName: 'AccountCreated' })[0];
  const rows = new Map();
  for (const log of uniqueLogs(logs, factory, BigInt(factoryBlock), BigInt(block))) {
    if (!same(log.topics?.[0], topic)) continue;
    const { owner, account, agent } = decodeEventLog({ abi: factoryAbi, topics: log.topics, data: log.data }).args;
    if (owner === zeroAddress || account === zeroAddress || rows.has(account) || log.topics.length !== 3 ||
        !hash(log.data) || !hash(log.topics[1]) || !hash(log.topics[2])) mismatch();
    rows.set(account, { chainId, version, factory, owner, account, agent, blockNumber: Number(log.blockNumber),
      transactionHash: log.transactionHash, logIndex: Number(log.logIndex) });
  }
  return rows;
}

export async function scanCreations(chain, deployment, block) {
  const filters = logWindows(deployment.factory, deployment.factoryBlock, block);
  const groups = await chain.logs(filters);
  if (groups.length !== filters.length) mismatch();
  const logs = groups.flatMap((rows, i) => {
    const { address, fromBlock, toBlock } = filters[i];
    if (!Array.isArray(rows) || rows.length >= 10_000) throw new Error('Incomplete factory logs');
    return uniqueLogs(rows, address, BigInt(fromBlock), BigInt(toBlock));
  });
  return creationRows(deployment, chain.contractsFor(deployment.version).factoryAbi, logs, block);
}

export function knownCreation(chain, deployment, block, account) {
  const records = chain.creations;
  if (!records || records.chainId !== deployment.chainId || records.version !== deployment.version ||
      records.factoryBlock !== deployment.factoryBlock) return;
  const logs = records.logs.filter(log => same(log.address, deployment.factory) && BigInt(log.blockNumber) <= BigInt(block));
  return creationRows(deployment, chain.contractsFor(deployment.version).factoryAbi, logs, block).get(getAddress(account));
}

export function linkChecks(chain, deployment, account, block) {
  const { factory, lens, version } = deployment;
  const { factoryAbi, lensAbi, accountAbi } = chain.contractsFor(version);
  return [
    [factory, factoryAbi, 'isAccount', [account], block],
    [lens, lensAbi, 'factory', [], block],
    [account, accountAbi, 'factory', [], block],
    [account, accountAbi, 'owner', [], block],
  ];
}

export function verifyLinks(deployment, creation, [registered, lensFactory, accountFactory, owner]) {
  if (!registered) mismatch('Account registration does not match');
  if (!same(lensFactory, deployment.factory)) mismatch('Lens factory does not match');
  if (!same(accountFactory, deployment.factory)) mismatch('Account factory does not match');
  if (!creation || !same(owner, creation.owner)) mismatch();
}

// Select a registered account before reading it. A failure at an unrelated
// factory cannot substitute for or invalidate the verified account's links.
export async function identifyAccount(chain, block, account, expectedVersion) {
  if (!quantity(block)) throw new Error('Invalid block');
  const choices = chain.registry.deployments.filter(row => BigInt(row.factoryBlock) <= BigInt(block));
  const known = choices.map(row => ({ row, creation: knownCreation(chain, row, block, account) }))
    .filter(match => match.creation);
  if (known.length > 1) mismatch('Ambiguous factory registration');
  let deployment = known[0]?.row;
  let creation = known[0]?.creation;
  if (!deployment) {
    const answers = await Promise.allSettled(choices.map(row =>
      chain.call(row.factory, chain.contractsFor(row.version).factoryAbi, 'isAccount', [account], block)));
    const found = choices.filter((_, i) => answers[i].status === 'fulfilled' && answers[i].value === true);
    if (found.length > 1) mismatch('Ambiguous factory registration');
    if (!found.length) {
      const failure = answers.find(item => item.status === 'rejected');
      if (failure) throw failure.reason;
      throw new MembershipError('Account is outside the configured factory', true);
    }
    deployment = found[0];
  }
  if (expectedVersion && deployment.version !== expectedVersion) mismatch('Account deployment does not match');
  const links = await chain.verifyCalls(linkChecks(chain, deployment, account, block));
  if (!creation) creation = (await scanCreations(chain, deployment, block)).get(getAddress(account));
  verifyLinks(deployment, creation, links);
  return { deployment, creation };
}

import { getAddress, isAddress, zeroAddress } from 'viem';

const common = ['token', 'usdg', 'registry', 'uniV3Factory', 'metadexFactory', 'poolManager'];
const unique = ['factory', 'lens', 'implementation'];
const addresses = [...unique, 'timelock', ...common];
const fields = ['version', 'chainId', 'factoryBlock', ...addresses];

// Only build inputs may supply this list. Runtime options select from it.
export function validateRegistry(input) {
  const { deployments, creationVersion } = input ?? {};
  const invalid = () => { throw new Error('Invalid contract deployment list'); };
  if (!Array.isArray(deployments) || !deployments.length || deployments.length > 2 ||
    Object.keys(input).some(k => k !== 'deployments' && k !== 'creationVersion')) invalid();
  const versions = new Set(), contracts = new Set();
  const rows = deployments.map(row => {
    if (!row || !['v1', 'v2'].includes(row.version) || versions.has(row.version) ||
      row.chainId !== 4663 || !Number.isSafeInteger(row.factoryBlock) || row.factoryBlock < 1 ||
      Object.keys(row).some(k => !fields.includes(k))) invalid();
    versions.add(row.version);
    const value = { ...row };
    for (const field of addresses) {
      if (typeof row[field] !== 'string' || !isAddress(row[field]) || row[field] === zeroAddress) invalid();
      value[field] = getAddress(row[field]);
    }
    if (new Set(addresses.map(key => value[key])).size !== addresses.length) invalid();
    for (const field of unique) {
      if (contracts.has(value[field])) invalid();
      contracts.add(value[field]);
    }
    return Object.freeze(value);
  });
  if (!versions.has('v1') || !versions.has(creationVersion) ||
    rows.some(row => common.some(key => row[key] !== rows[0][key]) || contracts.has(row.timelock))) invalid();
  return Object.freeze({ deployments: Object.freeze(rows), creationVersion });
}

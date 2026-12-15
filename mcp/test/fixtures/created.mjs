import { encodeAbiParameters, encodeEventTopics, numberToHex, zeroAddress } from 'viem';
import { factoryAbi } from '../../dist/contracts.js';
import { FACTORY, FACTORY_BLOCK, registry } from '../../dist/mainnet.js';

export const owner = '0x0000000000000000000000000000000000000001';
export const height = numberToHex(FACTORY_BLOCK + 63n);
export const isFactory = address => registry.deployments.some(row => row.factory === address);
export const factoryReads = registry.deployments.filter(row => BigInt(row.factoryBlock) <= BigInt(height)).length;
export function created(account, block = FACTORY_BLOCK + 1n, agent = zeroAddress) {
  return {
    address: FACTORY, blockNumber: numberToHex(block), transactionHash: '0x' + 'ab'.repeat(32), logIndex: '0x1',
    topics: encodeEventTopics({ abi: factoryAbi, eventName: 'AccountCreated', args: { owner, account } }),
    data: encodeAbiParameters([{ type: 'address' }], [agent]),
  };
}

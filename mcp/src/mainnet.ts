import { createRequire } from 'node:module';
import type { Address } from 'viem';
import { validateRegistry } from './deployments.mjs';

export type Version = 'v1' | 'v2';
export type Deployment = {
  chainId: 4663; version: Version; factoryBlock: number;
  factory: Address; lens: Address; implementation: Address; timelock: Address;
  token: Address; usdg: Address; registry: Address; uniV3Factory: Address; metadexFactory: Address; poolManager: Address;
};
export type Registry = { creationVersion: Version; deployments: readonly Deployment[] };
const load = createRequire(import.meta.url);
export const registry: Registry = validateRegistry(load('./contracts/deployments.json'));
export const creations = load('./contracts/creations.json');
export const primary = registry.deployments.find(d => d.version === 'v1')!;
export const FACTORY = primary.factory;
export const LENS = primary.lens;
export const FACTORY_BLOCK = BigInt(primary.factoryBlock);

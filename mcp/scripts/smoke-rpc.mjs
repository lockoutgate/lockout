import { decodeFunctionResult, encodeFunctionData, parseAbi } from 'viem';
import { CHAIN_ID, rpcUrls } from '../dist/config.js';
import { Rpc } from '../dist/rpc.js';

const rpc = new Rpc(rpcUrls());
const abi = parseAbi([
  'function latestRoundData() view returns (uint80,int256,uint256,uint256,uint80)',
  'function oraclePaused() view returns (bool)',
]);
const chainId = Number(await rpc.request('eth_chainId'));
if (chainId !== CHAIN_ID) throw new Error('Expected chain ID 4663');
const head = await rpc.request('eth_getBlockByNumber', ['latest', false]);
async function read(to, functionName) {
  const data = encodeFunctionData({ abi, functionName });
  const result = await rpc.request('eth_call', [{ to, data }, head.number]);
  return decodeFunctionResult({ abi, functionName, data: result });
}
const [, answer, , updatedAt] = await read('0x379ec4f7c378f34a1b47e4f3cbeBCbAC3E8E9F15', 'latestRoundData');
const paused = await read('0xd0601ce157db5bdc3162bbac2a2c8af5320d9eec', 'oraclePaused');
if (answer <= 0n || updatedAt === 0n) throw new Error('Invalid feed response');
console.log(JSON.stringify({
  chainId, blockNumber: Number(head.number), timestamp: new Date(Number(head.timestamp) * 1000).toISOString(),
  answer: String(answer), updatedAt: String(updatedAt), oraclePaused: paused,
}));

// Local fixture only. Start a fresh Anvil fork for each run.
import { request } from "node:http"
import {
  decodeEventLog, encodeFunctionData, getAddress, numberToHex, parseAbi,
  zeroAddress, type Address, type Hex
} from "viem"
import { DELEGATE, FACTORY } from "lockout-sdk"
import { address, anvil } from "../src/chain.ts"
import { writeResult } from "../src/output.ts"
import { check, hash, json, port, record, text } from "../src/strict.ts"

const block = 148185670
const blockHash = "0x35031dc2c2835f93a4623af114c9fc6eabc577259f32bc0764738a26dcebc63d"
const owner = getAddress(numberToHex(0x72002, { size: 20 }))
const token = "0xD9902f39FDAB33fc237156F2e5e48D2799Fa7fEA"
const cash = "0x5fc5360D0400a0Fd4f2af552ADD042D716F1d168"
const stock = "0xaF3D76f1834A1d425780943C99Ea8A608f8a93f9"
const pool = "0x000000000000000000000000aae0d815ee56e4092a5e5c2911e676fea50b2d6d"
const bond = 766000n * 10n ** 18n
const deposit = 20000000n
const abi = parseAbi([
  "event AccountCreated(address indexed owner,address indexed account,address agent)",
  "function balanceOf(address) view returns (uint256)",
  "function approve(address,uint256) returns (bool)",
  "function createAccount(address) returns (address)",
  "function depositUsdg(uint256)",
  "function configureGrant(address,uint64,uint64,(address,uint64,uint256,(address,bytes32,uint256)[]))",
  "function setAgent(address)",
  "function seal((uint256,uint256,uint256,uint32,uint32,uint32,uint32,uint16,bool,bool),uint64,uint256)"
])

async function prepare(args: string[]) {
  check(args.length === 1 || (args.length === 3 && args[1] === "--executor"))
  const localPort = port(args[0])
  const executor = args.length === 3 ? address(args[2]) : getAddress(numberToHex(0x72003, { size: 20 }))
  check(executor !== owner && await anvil(localPort) === block)
  function rpc(method: string, params: unknown[] = []): Promise<unknown> {
    return new Promise((resolve, reject) => {
      const req = request({
        hostname: "127.0.0.1", family: 4, port: localPort, path: "/", method: "POST",
        headers: { "content-type": "application/json" }, signal: AbortSignal.timeout(20_000), agent: false
      }, res => {
        const parts: Buffer[] = []
        let n = 0
        res.on("data", (chunk: Buffer) => {
          if ((n += chunk.length) > 2_097_152) req.destroy(new Error())
          else parts.push(chunk)
        })
        res.on("error", reject)
        res.on("end", () => {
          try {
            check(res.complete && res.statusCode === 200)
            const item = record(json(text(Buffer.concat(parts))), ["jsonrpc", "id", "result"])
            check(item.id === 1 && item.jsonrpc === "2.0")
            resolve(item.result)
          } catch { reject(new Error()) }
        })
      })
      req.on("error", reject)
      req.end(JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }))
    })
  }
  const head = async () => record(await rpc("eth_getBlockByNumber", ["latest", false]))
  const start = await head()
  check(start.number === numberToHex(block) && start.hash === blockHash)
  const accounts = await rpc("eth_accounts")
  check(Array.isArray(accounts) && accounts.length === 0)
  async function send(to: Address, data: Hex) {
    const tx = hash(await rpc("eth_sendTransaction", [{ from: owner, to, gas: numberToHex(12000000), data }]))
    let mined = await rpc("eth_getTransactionReceipt", [tx])
    for (let n = 0; mined === null && n < 200; n++) {
      await new Promise(resolve => setTimeout(resolve, 50))
      mined = await rpc("eth_getTransactionReceipt", [tx])
    }
    const receipt = record(mined)
    check(receipt.transactionHash === tx && receipt.status === "0x1")
    return receipt
  }
  // Credit only the synthetic owner's balance slot, reverting each unsuccessful probe.
  async function credit(to: Address, amount: bigint) {
    const data = encodeFunctionData({ abi, functionName: "balanceOf", args: [owner] })
    const call = { from: owner, to, data }
    const balance = async () => BigInt(hash(await rpc("eth_call", [call, "latest"])))
    check(await balance() === 0n)
    const { accessList } = record(await rpc("eth_createAccessList", [call, "latest"]))
    check(Array.isArray(accessList))
    const { storageKeys } = accessList.find(x => getAddress(x.address) === to)
    check(Array.isArray(storageKeys) && storageKeys.length < 32)
    for (const slot of storageKeys) {
      if (BigInt(hash(await rpc("eth_getStorageAt", [to, hash(slot), "latest"])))) continue
      const snapshot = await rpc("evm_snapshot")
      await rpc("anvil_setStorageAt", [to, slot, numberToHex(amount, { size: 32 })])
      await rpc("evm_mine")
      if (await balance() === amount) return
      check(await rpc("evm_revert", [snapshot]))
    }
    throw new Error()
  }

  await rpc("anvil_impersonateAccount", [owner])
  try {
    await rpc("anvil_setBalance", [owner, numberToHex(10n ** 19n)])
    await rpc("evm_mine")
    await credit(cash, deposit)
    await credit(token, bond)
    const creation = await send(FACTORY, encodeFunctionData({ abi, functionName: "createAccount", args: [zeroAddress] }))
    check(Array.isArray(creation.logs) && getAddress(creation.logs[0].address) === FACTORY)
    const { topics, data } = creation.logs[0]
    const event = decodeEventLog({ abi, topics, data, eventName: "AccountCreated" })
    check(event.eventName === "AccountCreated" && event.args.owner === owner)
    const account = address(event.args.account)
    await send(cash, encodeFunctionData({ abi, functionName: "approve", args: [account, deposit] }))
    await send(account, encodeFunctionData({ abi, functionName: "depositUsdg", args: [deposit] }))
    await rpc("anvil_setBalance", [executor, numberToHex(10n ** 19n)])
    await rpc("evm_mine")
    const time = BigInt(String((await head()).timestamp))
    await send(DELEGATE, encodeFunctionData({ abi, functionName: "configureGrant", args: [
      account, 1n, 0n, [executor, time + 3600n, 2000000n, [[stock, pool, 5476152507637044n]]]
    ] }))
    await send(account, encodeFunctionData({ abi, functionName: "setAgent", args: [DELEGATE] }))
    await send(token, encodeFunctionData({ abi, functionName: "approve", args: [account, bond] }))
    const bell = BigInt(String((await head()).timestamp)) + 4200n
    await send(account, encodeFunctionData({ abi, functionName: "seal", args: [
      [10000000n, 500000000n, 10000000000n, 0, 0, 0, 90000, 500, false, false], bell, bond
    ] }))
    return account
  } finally { await rpc("anvil_stopImpersonatingAccount", [owner]) }
}

try {
  const account = await prepare(process.argv.slice(2))
  writeResult({ outcome: "PREPARED", account })
} catch {
  writeResult({ outcome: "STOPPED" })
  process.exitCode = 1
}

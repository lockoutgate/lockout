import { test } from "node:test"
import assert from "node:assert/strict"
import { DELEGATE, FACTORY } from "lockout-sdk"
import { encodeFunctionData, getAddress, numberToHex, parseAbi } from "viem"
import type { Preview } from "../src/chain.ts"
import { writerPolicy } from "../src/writer.ts"

const addr = (n: number) => getAddress(numberToHex(n, { size: 20 }))
const account = addr(21), executor = addr(22)
const grantId = numberToHex(23, { size: 32 })
const order = {
  account, executor, grantId, sessionId: "1", choice: "0",
  candidates: [{ stock: addr(24), poolRef: numberToHex(25, { size: 32 }) }]
} as Preview
const data = encodeFunctionData({
  abi: parseAbi(["function executeBuy(address,uint64,bytes32,uint8)"]),
  functionName: "executeBuy", args: [account, 1n, grantId, 0]
})
const buy = { from: executor, to: DELEGATE, data, value: "0x0" }
const rpc = (id: number, method: string, ...params: unknown[]) => ({ id, method, params, jsonrpc: "2.0" })

test("The writer accepts only the selected grant and one gas estimate", async () => {
  const policy = writerPolicy(order)
  assert.equal(await policy.validate(rpc(1, "eth_call", buy, "0x1")), false)
  policy.authorize()
  await policy.validate(rpc(2, "eth_estimateGas", buy, "0x1"))
  assert.equal(await policy.validate([
    rpc(3, "eth_chainId"), rpc(4, "eth_getBlockByNumber", "0x1", false)
  ]), true)
  policy.verified()
  await assert.rejects(policy.validate(rpc(5, "eth_estimateGas", buy, "0x1")))
  assert.throws(() => policy.authorize())
})

test("Other calls, replayed IDs and unapproved sends stop at the listener", async () => {
  for (const change of [
    { from: account }, { to: FACTORY }, { data: data.slice(0, -1) + "1" },
    { value: "0x1" }, { input: data }, { data: "0x" }
  ]) {
    const policy = writerPolicy(order)
    policy.authorize()
    await assert.rejects(policy.validate(rpc(1, "eth_call", { ...buy, ...change }, "0x1")))
  }
  for (const row of [
    rpc(1, "eth_sendRawTransaction", "0x02"), rpc(1, "eth_sendTransaction", buy),
    rpc(1, "eth_estimateGas", buy, "0x1"), rpc(1, "anvil_setCode", account, "0x"),
    rpc(1, "eth_getLogs", { address: DELEGATE, fromBlock: "0x1", toBlock: "0x2" }),
    [rpc(1, "eth_chainId"), rpc(1, "eth_chainId")], rpc(2, "eth_chainId")
  ]) await assert.rejects(writerPolicy(order).validate(row))
})

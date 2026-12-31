import {
  encodeFunctionData, getAddress, keccak256, parseAbi, parseTransaction, recoverTransactionAddress,
  toFunctionSelector
} from "viem"
import { CHAIN_ID, DELEGATE, FACTORY, LENS } from "lockout-sdk"
import type { Preview } from "./chain.ts"
import { check, match, record, same } from "./strict.ts"

const reads = parseAbi([
  "function isAccount(address)", "function isListed(address)", "function pools(bytes32)",
  "function grant(address,uint64)", "function executeBuy(address,uint64,bytes32,uint8)"
])

// The short-lived loopback listener accepts just the SDK sequence for this order.
export function writerPolicy(order: Preview) {
  const { account, executor, grantId } = order
  const session = BigInt(order.sessionId)
  const data = encodeFunctionData({ abi: reads, functionName: "executeBuy",
    args: [account, session, grantId, Number(order.choice)] })
  const buy = { from: executor, to: DELEGATE, data, value: "0x0" }
  const views = new Set([
    DELEGATE + toFunctionSelector("FACTORY()"),
    DELEGATE + encodeFunctionData({ abi: reads, functionName: "grant", args: [account, session] }),
    LENS + toFunctionSelector("factory()"),
    FACTORY + encodeFunctionData({ abi: reads, functionName: "isAccount", args: [account] }),
    ...["factory", "owner", "agent", "sessionId", "sealed_", "halted", "sessionBroken", "unlockAt"]
      .map(name => account + toFunctionSelector(name + "()")),
    ...order.candidates.flatMap(c => [
      FACTORY + encodeFunctionData({ abi: reads, functionName: "isListed", args: [c.stock] }),
      FACTORY + encodeFunctionData({ abi: reads, functionName: "pools", args: [c.poolRef] })
    ])
  ])
  let serial = 0, authorized = false, estimated = false, checked = false
  let sent: string | undefined
  const tag = (x: unknown) => match(x, /^0x[0-9a-f]{1,16}$/)

  async function allow(row: unknown, length: number) {
    const { jsonrpc, id, method, params: p } = record(row, ["jsonrpc", "id", "method", "params"])
    check(jsonrpc === "2.0" && id === ++serial && Array.isArray(p))
    switch (method) {
      case "eth_chainId": case "eth_gasPrice":
        check(!p.length)
        break
      case "eth_getBlockByNumber":
        check(p.length === 2 && p[1] === false && (p[0] === "latest" || tag(p[0])))
        return p[0] !== "latest" && authorized && !sent
      case "eth_getCode":
        check(p.length === 2 && p[0] === DELEGATE && tag(p[1]))
        break
      case "eth_getLogs": {
        const f = record(p[0], ["fromBlock", "toBlock", "address"])
        check(p.length === 1 && f.address === FACTORY && tag(f.fromBlock) && tag(f.toBlock))
        break
      }
      case "eth_call": case "eth_estimateGas": {
        check(p.length === 2 && tag(p[1]))
        const tx = record(p[0])
        if (tx.data === data) same(tx, buy)
        else {
          check(method === "eth_call" && typeof tx.to === "string" && typeof tx.data === "string")
          record(tx, ["to", "data"])
          check(views.has(tx.to + tx.data))
        }
        if (method === "eth_estimateGas") {
          check(authorized && !estimated)
          estimated = true
        }
        break
      }
      case "eth_getBalance": case "eth_getTransactionCount":
        check(p.length === 2 && p[0] === executor && (["latest", "pending"].includes(p[1]) || tag(p[1])))
        break
      case "eth_sendRawTransaction": {
        check(authorized && estimated && checked && !sent && length === 1 && p.length === 1)
        const serializedTransaction = match(p[0], /^0x02[a-f0-9]{2,2048}$/) as `0x02${string}`
        sent = keccak256(serializedTransaction)
        const tx = parseTransaction(serializedTransaction)
        check(tx.type === "eip1559" && tx.chainId === CHAIN_ID && tx.to && getAddress(tx.to) === DELEGATE &&
          !tx.value && !tx.accessList?.length && tx.data === data)
        check(await recoverTransactionAddress({ serializedTransaction }) === executor)
        break
      }
      case "eth_getTransactionReceipt": case "eth_getTransactionByHash":
        check(sent && p.length === 1 && p[0] === sent)
        break
      default: throw new Error()
    }
    return false
  }
  return {
    authorize() { check(!authorized); authorized = true },
    async validate(message: unknown) {
      const rows = Array.isArray(message) ? message : [message]
      check(rows.length > 0 && rows.length <= 32)
      let verify = false
      for (const row of rows) if (await allow(row, rows.length)) verify = true
      return verify
    },
    verified() { if (estimated) checked = true }
  }
}

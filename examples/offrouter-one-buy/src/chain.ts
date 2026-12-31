import { createServer, request } from "node:http"
import { once } from "node:events"
import { writerPolicy } from "./writer.ts"
import { createHash } from "node:crypto"
import {
  decodeFunctionResult, encodeFunctionData, encodeFunctionResult, getAddress,
  isAddress, keccak256, numberToHex, parseAbi, zeroAddress, type Address, type Hex
} from "viem"
import { CHAIN_ID, FACTORY, LENS, DELEGATE, type Lockout } from "lockout-sdk"
import { check, hash, json, match, port, record, text } from "./strict.ts"

export type Status = Awaited<ReturnType<Lockout["scopedBuyStatus"]>>
export type Preview = Awaited<ReturnType<Lockout["scopedBuyPreview"]>>
export type Local = { account: Address, localPort: number }

const implementation = "0x949Bba3D7B67785d30BEdB1d3d965C6d30Cea72b"
const runtimes = [
  [FACTORY, "0xb041affd8104cee3a81249afd206c690279f3b07a272da4459a15ec9e669a436"],
  [implementation, "0x01031b8f1bf7a1b23356491be8e00e470019fa4430ce62b92577ef7c449d7439"],
  [LENS, "0xa045dbc091663aa8f1957f92a80c1076a94a31dd3892e171a2e18d138670e388"],
  [DELEGATE, "0x32a6ecd51a4d62c39d792b89dabc7285298e3d3aab851d46f74a7fdfc2a5bf6f"]
] as const
const clone = "0x363d3d373d3d3d363d73" + implementation.slice(2).toLowerCase() + "5af43d82803e903d91602b57fd5bf3"
const abi = parseAbi([
  "function accountImplementation() view returns (address)",
  "function symbol() view returns (string)"
])

export function address(value: string) {
  check(isAddress(value) && getAddress(value) !== zeroAddress)
  return getAddress(value)
}

function post(localPort: number, payload: string, type = "content-type"): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const req = request({
      hostname: "127.0.0.1", family: 4, port: port(String(localPort)), method: "POST",
      path: "/", agent: false, signal: AbortSignal.timeout(12_000),
      headers: { [type]: "application/json", "content-length": Buffer.byteLength(payload) }
    }, res => {
      const fail = () => { res.destroy(); reject(new Error()) }
      res.on("error", fail).on("aborted", fail)
      if (res.statusCode !== 200 || res.headers["content-encoding"] || res.headers.location) return fail()
      let size = 0
      const chunks: Buffer[] = []
      res.on("data", (chunk: Buffer) => {
        if ((size += chunk.length) > 2_097_152) fail()
        else chunks.push(chunk)
      })
      res.on("end", () => {
        try {
          check(res.complete)
          resolve(Buffer.concat(chunks))
        } catch { fail() }
      })
    })
    req.on("error", reject)
    req.end(payload)
  })
}

async function read(localPort: number, method: string, params: unknown[] = []) {
  const payload = JSON.stringify({ jsonrpc: "2.0", id: 1, method, params })
  const reply = record(json(text(await post(localPort, payload))), ["id", "jsonrpc", "result"])
  check(reply.jsonrpc === "2.0" && reply.id === 1)
  return reply.result
}

export async function anvil(localPort: number) {
  check(CHAIN_ID === 4663 && await read(localPort, "eth_chainId") === "0x1237")
  match(await read(localPort, "web3_clientVersion"), /^anvil\//i)
  const info = record(await read(localPort, "anvil_nodeInfo"))
  const fork = record(info.forkConfig)
  check(record(info.environment).chainId === CHAIN_ID && typeof fork.forkUrl === "string")
  const height = Number(fork.forkBlockNumber)
  check(Number.isSafeInteger(height) && height >= 144273818)
  return height
}

async function value(localPort: number, to: string, block: string, fn: "symbol" | "accountImplementation") {
  const args = { abi, functionName: fn } as const
  const data = encodeFunctionData(args)
  const raw = match(await read(localPort, "eth_call", [{ to, data }, block]), /^0x[0-9a-f]+$/) as Hex
  const result = decodeFunctionResult({ ...args, data: raw })
  check(encodeFunctionResult({ ...args, result }) === raw)
  return result
}

export async function pins(local: Local, current?: Status) {
  const { localPort, account } = local
  const height = await anvil(localPort)
  const block = current ? numberToHex(BigInt(current.blockNumber)) : "latest"
  const code = (to: string) => read(localPort, "eth_getCode", [to, block])
  await Promise.all(runtimes.map(async ([to, expected]) => {
    const bytes = match(await code(to), /^0x(?:[a-f0-9]{2})+$/) as Hex
    check(keccak256(bytes) === expected)
  }))
  check(await code(account) === clone && await value(localPort, FACTORY, block, "accountImplementation") === implementation)
  if (current) {
    check(current.account === account && current.chainId === CHAIN_ID && current.version === "v2" &&
      current.factory === FACTORY && current.lens === LENS && current.delegate === DELEGATE)
    check(current.agent === DELEGATE && current.available && current.sealed && !current.halted &&
      current.session === "current" && current.state === "CONFIGURED" && !current.consumed && !current.cancelled &&
      current.grantId && current.expiresAt && current.unlockAt && current.executor && current.usdgIn)
    check(BigInt(current.timestamp) < BigInt(current.expiresAt) && BigInt(current.timestamp) < BigInt(current.unlockAt))
    const labels = await Promise.all(current.candidates.map(async (c, i) => {
      check(c.choice === String(i))
      const symbol = match(await value(localPort, c.stock, block, "symbol"), /^[A-Z][A-Z0-9.]{0,9}$/)
      return symbol + " " + c.venue
    }))
    const head = record(await read(localPort, "eth_getBlockByNumber", [block, false]))
    check(head.number === block && head.hash === hash(current.blockHash) && head.timestamp === numberToHex(BigInt(current.timestamp)))
    const { blockNumber, blockHash, timestamp, ...terms } = current
    const plan = createHash("sha256").update(JSON.stringify([height, terms, labels])).digest("hex")
    return { plan, labels }
  }
}

export function prediction(p: Preview) {
  const { executorMatches, executionBlocker, canExecute, previewId, ...order } = p
  return order
}

// Both SDKs end pre-sign simulation with a canonical block read. Recheck the
// current fork and pins before releasing that response to the signer.
export async function guarded<T>(
  local: Local, order: Preview, checkpoint: () => Promise<void>,
  run: (client: Local, authorize: () => void) => Promise<T>
) {
  const policy = writerPolicy(order)
  let busy = false
  const server = createServer(async (req, res) => {
    if (busy) { res.writeHead(409).end(); return }
    busy = true
    try {
      check(req.socket.remoteAddress === "127.0.0.1" && req.method === "POST" && req.url === "/")
      const type = req.rawHeaders.find((key, i) => i % 2 === 0 && key.toLowerCase() === "content-type")
      check(type && req.headers["content-type"] === "application/json")
      const parts: Buffer[] = []
      let size = 0
      for await (const chunk of req) {
        check((size += chunk.length) <= 65536)
        parts.push(chunk)
      }
      const payload = text(Buffer.concat(parts))
      const verify = await policy.validate(json(payload))
      const response = await post(local.localPort, payload, type)
      if (verify) {
        await checkpoint()
        policy.verified()
      }
      res.writeHead(200, { "content-type": "application/json", connection: "close" }).end(response)
    } catch { res.writeHead(502).end() }
    finally { busy = false }
  })
  server.requestTimeout = 12_000
  server.listen(0, "127.0.0.1")
  try {
    await once(server, "listening")
    const bound = server.address()
    check(bound && typeof bound !== "string")
    return await run({ ...local, localPort: bound.port }, policy.authorize)
  } finally {
    server.close()
    server.closeAllConnections()
  }
}

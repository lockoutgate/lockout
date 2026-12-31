import { createHash } from "node:crypto"
import { request } from "node:https"
import { check, json, match, receiptId, text } from "./strict.ts"

const host = "offrouter.org"
const vendor = "pccs.phala.network"
const paths = new Set([
  "/sgx/certification/v4/pckcrl?ca=platform&encoding=der",
  "/sgx/certification/v4/rootcacrl",
  "/tdx/certification/v4/qe/identity?update=standard",
  "/tdx/certification/v4/tcb?fmspc=20A06F000000"
])

export const receiptPath = (id: string) => "/v1/private/receipts/" + receiptId(id)

type Post = { body: Buffer, headers: Record<string, string> }
type Reply = { bytes: Buffer, headers: Headers }

function exchange(name: string, path: string, post?: Post): Promise<Reply> {
  const kind = post ? "text/event-stream" : "application/json"
  return new Promise((resolve, reject) => {
    const req = request({
      hostname: name, servername: name, family: 4, port: 443, path, method: post ? "POST" : "GET",
      agent: false, rejectUnauthorized: true, signal: AbortSignal.timeout(post ? 125_000 : 25_000),
      headers: {
        "accept-encoding": "identity", accept: name === vendor ? "*/*" : kind,
        ...(post && { "content-type": "application/json", "content-length": post.body.length, ...post.headers })
      }
    }, res => {
      const fail = () => { res.destroy(); reject(new Error()) }
      res.on("error", fail).on("aborted", fail)
      try {
        check(res.statusCode === 200 && !res.headers["content-encoding"] && !res.headers.location)
        const headers = new Headers()
        for (const [k, all] of Object.entries(res.headersDistinct)) {
          if (k === "content-type" || k.startsWith("x-e2ee-") || k.startsWith("x-offrouter-") || k.endsWith("issuer-chain")) {
            check(all && all.length === 1)
            headers.set(k, all[0])
          }
        }
        check(name === vendor || headers.get("content-type")?.split(";")[0].trim() === kind)
        let size = 0
        const parts: Buffer[] = []
        const cap = post ? 64 * 1024 : 2 * 1024 * 1024
        res.on("data", (chunk: Buffer) => {
          size += chunk.length
          if (size > cap) fail()
          else parts.push(chunk)
        })
        res.on("end", () => res.complete && size > 0 && size <= cap ?
          resolve({ bytes: Buffer.concat(parts), headers }) : fail())
      } catch { fail() }
    })
    req.on("error", reject)
    req.end(post?.body)
  })
}

const seen = new Set<string>()

async function document(path: string) {
  match(path, /^\/v1\/(demo|models|private\/attestation\?nonce=[0-9a-f]{64}|private\/receipts\/rcpt-[0-9a-f]{24})$/)
  check(!seen.has(path))
  seen.add(path)
  return (await exchange(host, path)).bytes
}

export async function get(path: string) {
  return json(text(await document(path)))
}

export async function history(id: string) {
  const bytes = await document(receiptPath(id))
  return { data: json(text(bytes)), receiptSha256: createHash("sha256").update(bytes).digest("hex") }
}

export function demo(body: Buffer, headers: Record<string, string>) {
  const path = "/v1/demo/chat"
  check(!seen.has(path))
  seen.add(path)
  return exchange(host, path, { body, headers })
}

// Installed in the short-lived verifier process only, before loading the quote verifier.
export function collateralOnly() {
  globalThis.fetch = async (input, options) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url
    check((options?.method ?? (input instanceof Request ? input.method : "GET")) === "GET")
    const path = url.slice(`https://${vendor}`.length)
    check(paths.has(path) && url === `https://${vendor}${path}` && !seen.has(path))
    seen.add(path)
    const { bytes, headers } = await exchange(vendor, path)
    return new Response(new Uint8Array(bytes), { headers, status: 200 })
  }
}

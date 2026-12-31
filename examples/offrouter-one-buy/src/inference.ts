import { randomBytes } from "node:crypto"
import { once } from "node:events"
import { encryptRequest } from "@offrouter/mcp/dist/e2ee.js"
import { alias, model, messages, requestBytes } from "./choice.ts"
import { collateralOnly, demo, get, history, receiptPath } from "./transport.ts"
import { check, match, now, receiptId, record, same } from "./strict.ts"
import { frames, openChoice } from "./stream.ts"

async function run(input: unknown) {
  collateralOnly()
  const { eligibility, attest, headerId, signedReceipt } = await import("./proof.ts")
  async function challenge() {
    const nonce = randomBytes(32).toString("hex")
    const report = await get("/v1/private/attestation?nonce=" + nonce)
    return attest(report, nonce)
  }

  if (Object.hasOwn(record(input), "receipt")) {
    const { receipt } = record(input, ["receipt"])
    const id = receiptId(receipt)
    const authority = await challenge()
    const { data, receiptSha256 } = await history(id)
    const servedAt = await signedReceipt(data, id, authority)
    return { servedAt, verifiedAt: now(), receiptSha256 }
  }

  const { labels } = record(input, ["labels"])
  check(Array.isArray(labels))
  const prompt = messages(labels)
  const limit = eligibility(await get("/v1/demo"), await get("/v1/models"))
  const issued = now()
  const authority = await challenge()
  const session = await encryptRequest({ model: alias, messages: prompt }, { key: authority.key, model })
  const { headers, body } = session
  same(Object.keys(headers).sort(), [
    "X-Client-Pub-Key", "X-E2EE-Nonce", "X-E2EE-Timestamp", "X-E2EE-Version", "X-Model-Pub-Key"
  ])
  check(headers["X-E2EE-Version"] === "2" && headers["X-Model-Pub-Key"] === authority.key.public_key)
  match(headers["X-Client-Pub-Key"], /^[0-9a-f]{64}$/)
  match(headers["X-E2EE-Nonce"], /^[0-9a-f]{64}$/)
  const content = match(body.messages[0].content, /^[0-9a-f]+$/)
  check(content.length === (60 + Buffer.byteLength(prompt[0].content)) * 2)
  same(body, { model: alias, messages: [{ role: "user", content }] })
  const bytes = Buffer.from(JSON.stringify(body))
  check(bytes.length <= limit)
  const start = now()
  const timestamp = Number(headers["X-E2EE-Timestamp"])
  check(start >= issued && start - issued < 90 && start < authority.keyset.not_after)
  check(timestamp >= start - 5 && timestamp <= start)
  const reply = await demo(bytes, headers)
  check(session.applied(reply.headers))
  const id = headerId(reply.headers)
  const stream = frames(reply.bytes, start)
  const receipt = await get(receiptPath(id))
  await signedReceipt(receipt, id, authority, {
    start, id: stream.id, created: stream.created, request: requestBytes(prompt)
  })
  return { choice: await openChoice(stream, session, labels.length), receipt: id }
}

// One request over private IPC. No CLI, file or environment input.
try {
  check(process.send && process.connected && process.argv.length === 2)
  const [input] = await once(process, "message")
  process.send(await run(input))
  process.disconnect()
} catch {
  process.exitCode = 1
  if (process.connected) process.disconnect()
}

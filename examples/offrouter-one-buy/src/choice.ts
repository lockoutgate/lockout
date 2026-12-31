import { randomBytes } from "node:crypto"
import type { Message } from "@offrouter/mcp/dist/e2ee.js"
import { check, match } from "./strict.ts"

export const alias = "gemma-4-31b"
export const model = "google/gemma-4-31b-it"
export const algorithm = "x25519-aes-256-gcm-hkdf-sha256"
export const maxTokens = 1536

export function messages(labels: unknown): Message[] {
  check(Array.isArray(labels) && labels.length >= 1 && labels.length <= 3)
  const rows = labels.map((label, index) =>
    `${index} ${match(label, /^[A-Z][A-Z0-9.]{0,9} (UNI_V3|METADEX_CL|UNI_V4)$/)}`)
  const id = randomBytes(32).toString("hex")
  const content = [
    "Pick one listed index or skip. Reply with exactly one compact JSON object on one line.",
    'Use {"choice":1} for index 1 if listed, or {"choice":"skip"} to pass.',
    "Use a listed integer from 0 to 2. Add no other fields, text, spaces or tools.",
    `Request ${id}`,
    ...rows
  ].join("\n")
  return [{ role: "user", content }]
}

export function requestBytes(input: Message[]) {
  return Buffer.from(JSON.stringify({
    model, messages: input, max_tokens: maxTokens, stream: true, stream_options: { include_usage: true }
  }))
}

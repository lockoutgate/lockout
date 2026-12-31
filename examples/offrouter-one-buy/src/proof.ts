import { createHash } from "node:crypto"
import { chooseKey } from "@offrouter/mcp/dist/e2ee.js"
import {
  verifyQuote, verifyReportBinding, verifyComposeMeasurement, verifyReceipt, checkRequestBodyHash,
  type AttestationReport, type ReceiptEnvelope
} from "@phala/aci-verifier/browser"
import { alias, algorithm, maxTokens, model } from "./choice.ts"
import { chatId, check, integer, match, now, receiptId, record, same } from "./strict.ts"
import { receiptPath } from "./transport.ts"

const compose = "9eb88e1681f6e177beb1fb61835f5d1bc4511970f5450798902df42082e057c6"
const commit = "6f5a0d9360b605ad134c4a002e575f80e4d23a67"
const hex32 = /^[a-f0-9]{64}$/

export function eligibility(quota: unknown, models: unknown) {
  const q = record(quota)
  check(q.enabled === true && integer(q.remaining, 1) <= integer(q.daily_per_ip, 1))
  check(q.max_tokens === maxTokens && Array.isArray(q.models) && q.models.includes(alias))
  check(Array.isArray(q.plain_models) && !q.plain_models.includes(alias))
  const list = record(models).data
  check(Array.isArray(list))
  const items = list.map(x => record(x)).filter(x => x.id === alias)
  check(items.length === 1 && items[0].private === true && items[0].privacy === "sealed" && items[0].type === "chat")
  same(items[0].e2ee, { version: "2", model })
  return integer(q.max_input_bytes, 1)
}

export async function attest(value: unknown, nonce: string) {
  match(nonce, hex32)
  const report = record(value) as AttestationReport
  const a = report.attestation
  const caps = report.service_capabilities
  check(report.api_version === "aci/1" && a.tee_type === "tdx" && caps?.tee_only === true &&
    Array.isArray(caps.supported_e2ee_versions) && caps.supported_e2ee_versions.includes("2"))
  const evidence = record(a.evidence)
  const spec = evidence.app_compose
  check(typeof spec === "string" && a.source_provenance?.repo_commit === commit && spec.includes(commit))
  check(createHash("sha256").update(spec).digest("hex") === compose)
  check(evidence.quote_report_data === match(a.report_data, hex32) + "0".repeat(64))

  // This gateway carries a PEM certificate chain with zero padding in the quote.
  const quoteBytes = match(evidence.quote, /^(?:[0-9a-f]{2}){600,16384}$/)
  check(/-----END CERTIFICATE-----\r?\n\x00*$/.test(Buffer.from(quoteBytes, "hex").toString("latin1")))
  const binding = await verifyReportBinding(report, nonce)
  const { keyset, workloadKeysetDigest: digest } = binding
  check(binding.ok && digest && digest === report.workload_keyset_digest && keyset)
  check(integer(keyset.not_after) > now())
  const boot = await verifyComposeMeasurement(report)
  check(boot.ok && boot.composeHash === compose)
  const quote = await verifyQuote(report)
  check(quote.ok && quote.status === "UpToDate")

  const keys = keyset.e2ee_public_keys
  check(Array.isArray(keys) && keys.filter(k => k.algo === algorithm).length === 1)
  const key = chooseKey(keys)
  check(key?.algo === algorithm && match(key.public_key, hex32) !== "0".repeat(64))
  const signers = keyset.receipt_signing_keys
  check(Array.isArray(signers) && signers.length > 0 && new Set(signers.map(k => k.key_id)).size === signers.length)
  for (const k of signers) {
    check(k.algo === "ed25519" && match(k.public_key, hex32) !== "0".repeat(64))
  }
  return { keyset, digest, key }
}

export function headerId(headers: Headers) {
  const id = receiptId(headers.get("x-offrouter-receipt"))
  check(headers.get("x-offrouter-receipt-url") === "https://offrouter.org" + receiptPath(id))
  check(headers.get("x-e2ee-applied") === "true" && headers.get("x-e2ee-version") === "2")
  return id
}

type Authority = Awaited<ReturnType<typeof attest>>
type Exchange = { start: number, id: string, created: number, request: Buffer }

export async function signedReceipt(data: unknown, id: string, authority: Authority, exchange?: Exchange) {
  const r = record(data) as ReceiptEnvelope
  match(r.signature, /^[0-9a-f]{128}$/)
  const { keyset, digest } = authority
  const signed = await verifyReceipt(r, keyset, digest)
  const p = signed.payload
  check(signed.ok && p && p.api_version === "aci/1" && p.workload_keyset_digest === digest)
  check(p.receipt_id === receiptId(id) && p.model === model && p.method === "POST" && p.endpoint === "/v1/chat/completions")
  const chat = chatId(p.chat_id)
  const current = now()
  check(integer(p.served_at, 1) <= current + 5 && p.served_at < keyset.not_after && current < keyset.not_after)
  const events = p.event_log
  check(Array.isArray(events))
  same(events.map(e => e.type), [
    "request.received", "middleware.forwarded", "route.selected", "request.forwarded",
    "upstream.verified", "response.received", "response.returned"
  ])
  for (const i of [0, 1, 3, 5, 6]) match(events[i].body_hash, /^sha256:[a-f0-9]{64}$/)
  const upstream = events[4]
  check(upstream.model_id === model && upstream.required === true && upstream.result === "verified")
  match(upstream.session_id, hex32)

  if (exchange) {
    check(chat === exchange.id && p.served_at >= exchange.start - 5 && p.served_at >= exchange.created - 5)
    check(await checkRequestBodyHash(p, exchange.request))
  }
  return p.served_at
}

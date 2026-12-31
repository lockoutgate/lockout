import { test } from "node:test"
import { spawnSync } from "node:child_process"
import assert from "node:assert/strict"
import { randomBytes } from "node:crypto"
import { encryptRequest, enclave } from "@offrouter/mcp/dist/e2ee.js"
import { alias, algorithm, maxTokens, messages, model, requestBytes } from "../src/choice.ts"
import { choice, json, now, port } from "../src/strict.ts"
import { eligibility, headerId } from "../src/proof.ts"
import { frames, openChoice } from "../src/stream.ts"

test("Only a listed integer or skip fits the reply", () => {
  for (const n of [0, 1, 2, "skip"]) assert.equal(choice(JSON.stringify({ choice: n }), 3), n)
  for (const s of [
    "", "0", "skip", "{}", "[]", "true", '{"choice":0', '{"choice":0}\n', '{"choice":1e0}',
    '{"choice":0}{}', '{"choice":2,"choice":0}', '{"choi\\u0063e":1,"choice":2}',
    '{"choice":true}', '{"choice":"0"}', '{"choice":-0}', '{"choice":0.0}', '{"choice":null}',
    '{"choice":1,"to":"x"}', '{"choice":1,"tool_calls":[]}', '{"choice":3}', ' {"choice":1}'
  ]) assert.throws(() => choice(s, 3))
  assert.throws(() => choice('{"choice":1}', 1))
  assert.throws(() => choice('{"choice":2}', 2))
  assert.throws(() => json('[{"a":{"x":1,"\\u0078":2}}]'))
  assert.throws(() => messages(["AAA UNI_V3\ntext"]))
  assert.throws(() => messages([]))
})

test("The local port and the free sealed route are explicit", () => {
  for (const raw of ["", "0", "-1", "1.5", "080", "65536", "127.0.0.1:18", "https://example.org", undefined])
    assert.throws(() => port(raw))
  assert.equal(port("65535"), 65535)
  const quota = { enabled: true, remaining: 1, daily_per_ip: 1, max_tokens: maxTokens, max_input_bytes: 16000,
    models: [alias], plain_models: [] }
  const item = { id: alias, type: "chat", private: true, privacy: "sealed", e2ee: { version: "2", model } }
  const models = { data: [item] }
  assert.equal(eligibility(quota, models), 16000)
  for (const change of [{ enabled: false }, { remaining: 0 }, { plain_models: [alias] }, { models: [] }])
    assert.throws(() => eligibility({ ...quota, ...change }, models))
  for (const change of [{ private: false }, { privacy: "plain" }, { e2ee: { version: "3", model } }])
    assert.throws(() => eligibility(quota, { data: [{ ...item, ...change }] }))
  assert.throws(() => eligibility(quota, { data: [item, item] }))
  const id = "rcpt-" + randomBytes(12).toString("hex")
  const h = new Headers({
    "x-offrouter-receipt": id, "x-offrouter-receipt-url": "https://offrouter.org/v1/private/receipts/" + id,
    "x-e2ee-applied": "true", "x-e2ee-version": "2"
  })
  assert.equal(headerId(h), id)
  for (const key of h.keys()) {
    const changed = new Headers(h)
    changed.delete(key)
    assert.throws(() => headerId(changed))
  }
  h.set("x-offrouter-receipt-url", "https://example.org/v1/private/receipts/" + id)
  assert.throws(() => headerId(h))
})

test("Fresh X25519 fields open only in the matching complete stream", async () => {
  const pair = enclave.keypair(algorithm)
  const input = messages(["AAA UNI_V3", "BBB UNI_V4"])
  const session = await encryptRequest({ model: alias, messages: input }, {
    key: { algo: algorithm, public_key: pair.public }, model
  })
  const nonce = session.headers["X-E2EE-Nonce"], ts = Number(session.headers["X-E2EE-Timestamp"])
  const opened = await enclave.openRequestField(algorithm, pair.secret, session.body.messages[0].content,
    "messages.0.content", model, nonce, ts)
  pair.secret.fill(0)
  assert.ok(opened === input[0].content)
  assert.deepEqual(Object.keys(JSON.parse(requestBytes(input).toString())),
    ["model", "messages", "max_tokens", "stream", "stream_options"])

  const id = "req_" + randomBytes(16).toString("hex")
  const seal = (s: string) => enclave.sealAnswerField(algorithm, session.headers["X-Client-Pub-Key"],
    s, "choices.0.delta.content", id, model, nonce, ts)
  const chunk = (delta: object, finish_reason: string | null = null) => "data: " + JSON.stringify({
    id, model: alias, created: ts, object: "chat.completion.chunk",
    choices: [{ index: 0, delta: { reasoning_content: null, ...delta }, logprobs: null, finish_reason }]
  })
  const parts = [
    chunk({ role: "assistant" }), chunk({ content: await seal('{"choice":') }),
    chunk({ content: await seal("1}") }), chunk({}, "stop"),
    "event: offrouter.forwarded\ndata: " + JSON.stringify({
      fields: ["model", "messages", "max_tokens", "stream", "stream_options"],
      max_tokens: maxTokens, stream_options: { include_usage: true }
    }),
    "event: offrouter.stored\ndata: " + JSON.stringify({
      at: new Date().toISOString(), model: alias, prompt_tokens: 32, completion_tokens: 6, charge_usd: 0,
      paid_by: "demo", kept: ["time", "model", "token counts", "charge", "who paid"], not_kept: ["prompt", "answer"]
    }),
    "data: [DONE]"
  ]
  const parse = (events: string[], tail = "") => frames(Buffer.from(events.join("\n\n") + "\n\n" + tail), ts)
  assert.equal(await openChoice(parse(parts), session, 2), 1)
  await assert.rejects(openChoice(parse(parts), session, 1))
  for (let i = 0; i < parts.length; i++) {
    await assert.rejects(async () => openChoice(parse(parts.toSpliced(i, 1)), session, 2))
    assert.throws(() => parse(parts.toSpliced(i, 0, parts[i])))
  }
  assert.throws(() => parse(parts, "\n"))
  for (const bad of [
    parts[1].replace(alias, model), parts[1].replace(id, "req_" + randomBytes(16).toString("hex")),
    chunk({ tool_calls: [] }), chunk({ content: "" }), chunk({ content: '{"choice":1}' }),
    chunk({ content: await seal('{"choice":0}') }), chunk({}, "length"),
    parts[1].replace(/"content":"([a-f0-9])/, (_, c) => '"content":"' + (c === "0" ? "1" : "0")),
    parts[1].replace('"index":0', '"index":0,"index":0')
  ]) await assert.rejects(async () => openChoice(parse(parts.with(1, bad)), session, 2))
})

test("A stopped command explains the limits without claiming verification", () => {
  for (const entry of ["src/cli.ts", "test/prepare.ts"]) {
    const run = spawnSync(process.execPath, [entry], {
      env: {}, cwd: new URL("../", import.meta.url), encoding: "utf8", timeout: 30000
    })
    assert.equal(run.status, 1)
    assert.equal(run.stderr, "")
    const result = JSON.parse(run.stdout)
    assert.equal(result.outcome, "STOPPED")
    assert.equal(result.responseReturnedWireBound, false)
    assert(!Object.hasOwn(result, "receipt") && !Object.hasOwn(result, "sessionAuthenticated"))
    const { wire, chunks, completion, contract } = result.proofScope
    assert.match(wire, /model alias.*offrouter\.forwarded.*offrouter\.stored/)
    assert.match(chunks, /cannot rule out every omission or truncation/)
    assert.match(completion, /one complete JSON object.*one final \[DONE\] and no tail/)
    assert.match(contract, /no inference hash.*cannot certify which model.*One buy.*21 buy gates/)
  }
})

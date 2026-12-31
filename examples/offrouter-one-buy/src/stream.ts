import type { Session } from "@offrouter/mcp/dist/e2ee.js"
import { alias, maxTokens } from "./choice.ts"
import { chatId, check, choice, integer, json, match, now, record, same, text } from "./strict.ts"

function metadata(frame: string, name: string) {
  const lines = frame.split("\n")
  check(lines.length === 2 && lines[0] === "event: offrouter." + name)
  return json(match(lines[1], /^data: \{.+\}$/).slice(6))
}

// The proxy adds two metadata events after the stop chunk. Neither is answer text.
export function frames(bytes: Uint8Array, start: number) {
  const parts = text(bytes).replaceAll("\r\n", "\n").split("\n\n")
  check(parts.length >= 7 && parts.length <= 70 && parts.pop() === "" && parts.pop() === "data: [DONE]")
  const stored = record(metadata(parts.pop()!, "stored"), [
    "at", "model", "prompt_tokens", "completion_tokens", "charge_usd", "paid_by", "kept", "not_kept"
  ])
  check(stored.model === alias && stored.paid_by === "demo")
  integer(stored.prompt_tokens, 1)
  check(integer(stored.completion_tokens, 1) <= maxTokens)
  check(typeof stored.charge_usd === "number" && Number.isFinite(stored.charge_usd) && stored.charge_usd >= 0)
  const at = Date.parse(match(stored.at, /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/))
  check(at >= (start - 5) * 1000 && at <= (now() + 5) * 1000)
  same(stored.kept, ["time", "model", "token counts", "charge", "who paid"])
  same(stored.not_kept, ["prompt", "answer"])
  same(metadata(parts.pop()!, "forwarded"), {
    fields: ["model", "messages", "max_tokens", "stream", "stream_options"],
    max_tokens: maxTokens, stream_options: { include_usage: true }
  })

  let id = "", created = 0
  const seen = new Set<string>()
  const chunks = parts.map((part, i) => {
    const chunk = record(json(match(part, /^data: \{[^\n\r]+\}$/).slice(6)),
      ["id", "object", "model", "created", "choices"])
    if (i === 0) {
      id = chatId(chunk.id)
      created = integer(chunk.created, 1)
      check(created >= start - 5 && created <= now() + 5)
    }
    check(chunk.id === id && chunk.created === created && chunk.model === alias &&
      chunk.object === "chat.completion.chunk" && Array.isArray(chunk.choices) && chunk.choices.length === 1)
    const item = record(chunk.choices[0], ["index", "finish_reason", "logprobs", "delta"])
    const last = i === parts.length - 1
    check(integer(item.index) === 0 && item.logprobs === null && item.finish_reason === (last ? "stop" : null))
    if (i === 0) same(item.delta, { role: "assistant", reasoning_content: null })
    else if (last) same(item.delta, { reasoning_content: null })
    else {
      const field = record(item.delta, ["reasoning_content", "content"])
      check(field.reasoning_content === null)
      const value = match(field.content, /^[a-f0-9]{122,1024}$/)
      check(value.length % 2 === 0 && !seen.has(value))
      seen.add(value)
    }
    return chunk
  })
  check(seen.size > 0)
  return { id, created, chunks }
}

export async function openChoice(stream: ReturnType<typeof frames>, session: Session, count: number) {
  let answer = ""
  for (const chunk of stream.chunks.slice(1, -1)) {
    const opened = await session.decryptChunk(chunk)
    const value = opened.choices[0].delta.content
    check(typeof value === "string" && value.length > 0)
    answer += value
    check(answer.length <= 32)
  }
  return choice(answer, count)
}

import { isDeepStrictEqual } from "node:util"

export function check(value: unknown): asserts value {
  if (!value) throw new Error()
}

export const same = (left: unknown, right: unknown) => check(isDeepStrictEqual(left, right))

export function text(bytes: Uint8Array) {
  return new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes)
}

// Parse the syntax first, then reject repeated names, including escaped spellings.
export function json(source: string): unknown {
  const value = JSON.parse(source)
  const stack: Set<string>[] = []
  for (const token of source.matchAll(/"(?:[^"\\]|\\.)*"|[{}[\]:]/g)) {
    const s = token[0]
    if (s === "{" || s === "[") {
      check(stack.length < 48)
      stack.push(new Set())
    } else if (s === "}" || s === "]") {
      stack.pop()
    } else if (s.startsWith('"')) {
      const field = JSON.parse(s) as string
      check(field.isWellFormed())
      let i = token.index + s.length
      while (i < source.length && /\s/.test(source[i])) i++
      if (source[i] === ":") {
        const keys = stack.at(-1)
        check(keys && !keys.has(field))
        keys.add(field)
      }
    }
  }
  return value
}

export function record(input: unknown, keys?: string[]) {
  check(input !== null && typeof input === "object" && !Array.isArray(input))
  if (keys) same(Object.keys(input).sort(), [...keys].sort())
  return input as Record<string, unknown>
}

export function match(input: unknown, pattern: RegExp): string {
  check(typeof input === "string" && pattern.test(input))
  return input
}

export function integer(input: unknown, min = 0): number {
  check(typeof input === "number" && Number.isSafeInteger(input) && input >= min && !Object.is(input, -0))
  return input
}

export function port(input: unknown) {
  const n = Number(match(input, /^[1-9]\d{0,4}$/))
  check(n <= 65535)
  return n
}

export const hash = (x: unknown) => match(x, /^0x[0-9a-f]{64}$/) as `0x${string}`
export const receiptId = (x: unknown) => match(x, /^rcpt-[0-9a-f]{24}$/)
export const chatId = (x: unknown) => match(x, /^req_[0-9a-f]{32}$/)
export const now = () => Math.floor(Date.now() / 1000)
export type Pick = 0 | 1 | 2 | "skip"

export function choice(source: string, size: number): Pick {
  check(size >= 1 && size <= 3 && Number.isInteger(size))
  const { choice: value } = record(json(source), ["choice"])
  check(source === JSON.stringify({ choice: value }))
  check(value === "skip" || ((value === 0 || value === 1 || value === 2) && value < size))
  return value
}

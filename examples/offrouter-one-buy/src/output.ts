import { writeSync } from "node:fs"

const proofScope = {
  wire: "In an observed 1,265-byte outer SSE response, the bytes differed from the signed response.returned hash. " +
    "The proxy uses a model alias and adds offrouter.forwarded and offrouter.stored events.",
  chunks: "Authenticated chunks cannot rule out every omission or truncation.",
  completion: "The live parser requires one complete JSON object, a stop frame, both metadata events, " +
    "one final [DONE] and no tail.",
  contract: "The contract takes no inference hash. It cannot certify which model made a decision. " +
    "One buy restricts the executor to the owner's grant. The account enforces its 21 buy gates independently."
}

export function writeResult(result: Record<string, unknown>) {
  writeSync(1, JSON.stringify({ responseReturnedWireBound: false, ...result, proofScope }) + "\n")
}

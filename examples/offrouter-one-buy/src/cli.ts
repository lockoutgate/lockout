import {
  closeSync, constants, fsyncSync, lstatSync, mkdirSync, openSync, realpathSync
} from "node:fs"
import { homedir } from "node:os"
import { isAbsolute, join } from "node:path"
import { Lockout, type Choice, type Selection } from "lockout-sdk"
import { address, guarded, pins, prediction, type Local, type Preview, type Status } from "./chain.ts"
import { infer, pyStatus, pyPreview, pyExecute, pyConfirm } from "./peer.ts"
import { writeResult } from "./output.ts"
import { check, choice, hash, integer, match, port, receiptId, record, same } from "./strict.ts"

const keyPath = process.env.LOCKOUT_EXECUTOR_KEY_FILE
delete process.env.LOCKOUT_EXECUTOR_KEY_FILE
let stage = "INPUT"

function signerPath() {
  check(keyPath && isAbsolute(keyPath))
  return keyPath
}

function enable(local: Local) {
  process.env.LOCKOUT_EXECUTOR_KEY_FILE = signerPath()
  try { return new Lockout({ ...local, executor: true }) }
  finally { delete process.env.LOCKOUT_EXECUTOR_KEY_FILE }
}

// Reserve across both runtimes even if the signer file is moved.
// A stopped or interrupted attempt stays closed.
function reserve(grantId: string) {
  const dir = join(homedir(), ".lockout-one-buy")
  mkdirSync(dir, { recursive: true, mode: 0o700 })
  const info = lstatSync(dir)
  check(realpathSync.native(dir) === dir && info.isDirectory() && info.uid === process.getuid?.() &&
    (info.mode & 0o7777) === 0o700)
  const parent = openSync(dir, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW)
  try {
    const fd = openSync(join(dir, hash(grantId)), "wx", 0o600)
    try { fsyncSync(fd) } finally { closeSync(fd) }
    fsyncSync(parent)
  } finally { closeSync(parent) }
}

function result(r: Awaited<ReturnType<Lockout["executeScopedBuy"]>>) {
  return {
    outcome: r.outcome, txHash: hash(r.txHash), confirmed: r.confirmed, consumed: r.consumed,
    executed: r.executed, sharesOut: r.sharesOut, usdgPaid: r.usdgPaid,
    halted: r.confirmed ? r.halted : null, gateIndex: r.confirmed ? r.gateIndex : null
  }
}

async function current(local: Local, sdk: Lockout) {
  const [status, second] = await Promise.all([sdk.scopedBuyStatus(), pyStatus(local)])
  same(status, second)
  const fixed = await pins(local, status)
  check(fixed && status.grantId)
  return { ...fixed, status, grantId: status.grantId }
}

function aligned(p: Omit<Preview, "previewId">, s: Status, i: number) {
  for (const k of Object.keys(s) as (keyof Status)[]) {
    if (k !== "choice") same(p[k], s[k])
  }
  const c = s.candidates[i]
  for (const k of Object.keys(c) as (keyof typeof c)[]) same(p[k], c[k])
  check(p.simulated && !p.executed)
}

async function run(args: string[]) {
  const [mode, rawPort, account, plan, arg] = args
  if (mode === "receipt") {
    check(args.length === 2)
    const receipt = receiptId(rawPort)
    stage = "RECEIPT"
    const proof = record(await infer({ receipt }), ["servedAt", "verifiedAt", "receiptSha256"])
    return {
      outcome: "SIGNED_HISTORY", servedAt: integer(proof.servedAt, 1), verifiedAt: integer(proof.verifiedAt, 1),
      receiptSha256: match(proof.receiptSha256, /^[0-9a-f]{64}$/), sessionAuthenticated: false
    }
  }

  const local: Local = { localPort: port(rawPort), account: address(account) }
  check(["inspect", "local", "live", "confirm"].includes(mode))
  if (mode === "confirm") {
    check(args.length === 5 && (arg === "ts" || arg === "python"))
    const txHash = hash(plan)
    stage = "FORK"
    await pins(local)
    stage = "CONFIRM"
    const reply = arg === "ts" ? await enable(local).confirmScopedBuy({ txHash }) :
      await pyConfirm(local, txHash, signerPath())
    check(reply.txHash === txHash)
    return result(reply)
  }

  const end = mode === "local" ? 5 : mode === "live" ? 4 : 3
  const extra = args.slice(end)
  const language = extra[1]
  check(args.length >= end && (extra.length === 0 || (mode !== "inspect" &&
    extra.length === 2 && extra[0] === "--execute" && (language === "ts" || language === "python"))))
  if (mode !== "inspect") match(plan, /^[0-9a-f]{64}$/)
  if (mode === "local") match(arg, /^(?:[012]|skip)$/)
  if (language) signerPath()

  stage = "FORK"
  await pins(local)
  const sdk = new Lockout(local)
  stage = "STATUS"
  const first = await current(local, sdk)
  const { labels, status, grantId } = first
  if (mode === "inspect") {
    return {
      outcome: "READY", plan: first.plan, sessionId: status.sessionId, revision: status.revision,
      usdgIn: status.usdgIn, expiresAt: status.expiresAt, unlockAt: status.unlockAt,
      candidates: labels.map((label, index) => ({ index, label, minSharesOut: status.candidates[index].minSharesOut }))
    }
  }
  stage = "PLAN"
  check(plan === first.plan)
  stage = mode === "live" ? "INFERENCE" : "CHOICE"
  let pick, receipt: string | undefined
  if (mode === "live") {
    const reply = record(await infer({ labels }), ["choice", "receipt"])
    receipt = receiptId(reply.receipt)
    pick = choice(JSON.stringify({ choice: reply.choice }), labels.length)
  } else {
    pick = choice(JSON.stringify({ choice: arg === "skip" ? arg : Number(arg) }), labels.length)
  }
  if (pick === "skip") return { outcome: "SKIP", receipt }

  stage = "RECHECK"
  const fresh = await current(local, sdk)
  check(fresh.plan === plan)
  const selection: Selection = { sessionId: status.sessionId, grantId, choice: String(pick) as Choice }
  stage = "PREVIEW"
  const [ts, py] = await Promise.all([sdk.scopedBuyPreview(selection), pyPreview(local, selection)])
  check(ts.previewId === null && ts.executionBlocker === "READ_ONLY" && !ts.canExecute)
  const { previewId, ...reading } = ts
  same(reading, py)
  aligned(ts, fresh.status, pick)
  const buy = ts.outcome === "BUY"
  if (buy) check(ts.wouldConsume && ts.expectedSharesOut && BigInt(ts.expectedSharesOut) > 0n)
  const summary = {
    choice: pick, canBuy: buy, expectedSharesOut: ts.expectedSharesOut, wouldConsume: ts.wouldConsume, receipt
  }
  if (!language || !buy) {
    return { ...summary, outcome: ts.outcome, gateIndex: ts.gateIndex, executed: false }
  }

  stage = "EXECUTOR"
  async function checkpoint() {
    // A previous block can remain canonical after the fork advances.
    const current = await sdk.scopedBuyStatus()
    const last = await pins(local, current)
    check(last?.plan === plan)
    const { blockNumber, blockHash, timestamp } = current
    if (blockNumber === ts.blockNumber) {
      check(blockHash === ts.blockHash && timestamp === ts.timestamp)
      return
    }
    check(BigInt(blockNumber) > BigInt(ts.blockNumber) && BigInt(timestamp) >= BigInt(ts.timestamp))
    same(await sdk.scopedBuyPreview(selection), { ...ts, blockNumber, blockHash, timestamp })
  }
  return guarded(local, ts, checkpoint, async (endpoint, authorize) => {
    async function approve(p: Omit<Preview, "previewId">) {
      check(p.canExecute && p.executorMatches && p.executionBlocker === null)
      same(prediction({ ...p, previewId: null }), prediction(ts))
      await checkpoint()
      stage = "ATTEMPT"
      reserve(grantId)
      authorize()
      stage = "EXECUTE"
    }
    if (language === "python") {
      return { ...summary, ...result(await pyExecute(endpoint, selection, signerPath(), approve)) }
    }
    const writer = enable(endpoint)
    const preview = await writer.scopedBuyPreview(selection)
    check(preview.previewId)
    await approve(preview)
    return { ...summary, ...result(await writer.executeScopedBuy({ previewId: preview.previewId })) }
  })
}

let output
try {
  output = await run(process.argv.slice(2))
} catch {
  output = { outcome: "STOPPED", stage }
  process.exitCode = 1
}
const path = process.argv[2]
const mode = ["inspect", "local", "live", "confirm", "receipt"].includes(path) ? path : null
writeResult({ mode, ...output })

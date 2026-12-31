import { spawn } from "node:child_process"
import { fileURLToPath } from "node:url"
import type { Duplex } from "node:stream"
import type { Lockout, Selection } from "lockout-sdk"
import type { Local, Preview, Status } from "./chain.ts"
import { check, json, record, text } from "./strict.ts"

const file = (name: string) => fileURLToPath(new URL(name, import.meta.url))
const cwd = file("../")

export function infer(input: { labels: string[] } | { receipt: string }): Promise<unknown> {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [file("inference.ts")], {
      env: {}, cwd, stdio: ["ignore", "ignore", "ignore", "ipc"], timeout: 240_000
    })
    let count = 0, output: unknown
    child.on("message", data => { count++; output = data })
    child.on("error", reject)
    child.on("close", code => {
      if (code === 0 && count === 1) resolve(output)
      else reject(new Error())
    })
    child.send(input)
  })
}

type Result = Awaited<ReturnType<Lockout["executeScopedBuy"]>>
type Reading = Omit<Preview, "previewId">

// The private socket carries the Python preview back before any send decision.
// The one-use SDK handle stays inside that process.
async function peer<T>(
  input: Local & { action: string, selection?: Selection, txHash?: string },
  executorPath?: string,
  approve?: (preview: Reading) => Promise<void>
): Promise<T> {
  const child = spawn(file("../.venv/bin/python"), ["-I", "-B", file("guard.py")], {
    cwd, env: executorPath ? { LOCKOUT_EXECUTOR_KEY_FILE: executorPath } : {},
    stdio: ["ignore", "ignore", "ignore", "pipe"], timeout: 90_000
  })
  const finished = new Promise<boolean>(resolve => {
    child.once("error", () => resolve(false))
    child.once("close", code => resolve(code === 0))
  })
  const channel = child.stdio[3] as Duplex
  try {
    const send = (x: unknown) => channel.write(JSON.stringify(x) + "\n")
    send(input)
    let buffer = Buffer.alloc(0), count = 0, output: unknown
    for await (const chunk of channel) {
      buffer = Buffer.concat([buffer, chunk])
      check(buffer.length <= 32768)
      let end
      while ((end = buffer.indexOf(10)) !== -1) {
        const data = record(json(text(buffer.subarray(0, end))))
        buffer = buffer.subarray(end + 1)
        if (++count === 1 && approve) {
          await approve(data as Reading)
          send("send")
        } else output = data
      }
    }
    check(await finished && buffer.length === 0 && count === (approve ? 2 : 1))
    return output as T
  } finally {
    channel.destroy()
    if (child.exitCode === null) child.kill()
  }
}

export const pyStatus = (local: Local) => peer<Status>({ ...local, action: "status" })
export const pyPreview = (local: Local, selection: Selection) =>
  peer<Reading>({ ...local, action: "preview", selection })
export const pyConfirm = (local: Local, txHash: string, path: string) =>
  peer<Result>({ ...local, action: "confirm", txHash }, path)
export const pyExecute = (local: Local, selection: Selection, path: string, approve: (p: Reading) => Promise<void>) =>
  peer<Result>({ ...local, action: "execute", selection }, path, approve)

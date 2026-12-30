/**
 * Worker-thread entry that runs `locateBodyTags` off the main thread.
 * `body-tag-parser.ts` starts it through `restartable-worker.ts`, which waits
 * for the `{ kind: "ready" }` the worker posts once loaded. The worker then
 * answers each `{ requestId, body }` with the tags or the parser's error message.
 */
import { parentPort } from "node:worker_threads"
import { locateBodyTags } from "../obsidian-markdown/body-tags.js"
import { describeError } from "../../utils/describe-error.js"

type ParseRequest = { requestId: number; body: string }

const isParseRequest = (message: unknown): message is ParseRequest => {
  if (typeof message !== "object" || message === null) return false
  if (!("requestId" in message) || typeof message.requestId !== "number") return false
  return "body" in message && typeof message.body === "string"
}

const port = parentPort

if (!port) throw new Error("body-tag-worker.ts must run as a worker thread")

port.on("message", (message: unknown) => {
  if (!isParseRequest(message)) return

  const { requestId, body } = message

  // A parser throw (a stack overflow on deep nesting, a defect) is reported
  // back, so the host can log it against the note and keep the worker.
  try {
    port.postMessage({ kind: "parsed", requestId, tags: locateBodyTags(body) })
  } catch (error) {
    port.postMessage({ kind: "failed", requestId, reason: describeError(error) })
  }
})

port.postMessage({ kind: "ready" })

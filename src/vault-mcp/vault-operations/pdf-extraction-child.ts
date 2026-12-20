import { writeFile } from "node:fs/promises"
import { describeError } from "../../utils/describe-error.js"
import {
  allowOnlyModelFormatLoaders,
  limitSharpMemoryUse,
} from "../../utils/fit-image-to-byte-budget.js"
import { pdfExtractionRequests } from "./pdf-extraction-requests.js"
import { capErrorText, pdfRequestSchema, type PdfReply } from "./pdf-extraction-protocol.js"

/**
 * The PDF extraction child process: it extracts PDF text, renders raw PDF pages and fits images,
 * the work that parses untrusted files. The parent (`pdf-extractor.ts`) spawns it, sends one
 * request at a time over IPC and waits for the reply before sending the next; this process hands
 * each request to `pdf-extraction-requests.ts` and sends back the reply. The parent discards this
 * process's stdout and stderr and sets `LOG_DIR=none`, so its logger writes nowhere; anything
 * worth logging travels in a reply for the parent to log.
 */

// Prefer the disposable child as a victim during host memory pressure.
const CHILD_OOM_SCORE_ADJUSTMENT = "1000"

/** Sends a reply to the parent. A parent that has gone has nothing to reply to, so this process
 *  exits instead, with 0 because no parent is left to read a crash. */
const sendReply = (reply: PdfReply): void => {
  if (!process.connected || !process.send) process.exit(0)
  process.send(reply, (error) => {
    if (error) process.exit(0)
  })
}

const requestOomPreference = async (): Promise<
  | { oomPreference: "applied" | "unsupported" }
  | { oomPreference: "unavailable"; oomPreferenceError: string }
> => {
  if (process.platform !== "linux") return { oomPreference: "unsupported" }
  try {
    await writeFile("/proc/self/oom_score_adj", CHILD_OOM_SCORE_ADJUSTMENT)
    return { oomPreference: "applied" }
  } catch (error) {
    // Reported through the ready reply, for the parent to log.
    return { oomPreference: "unavailable", oomPreferenceError: capErrorText(describeError(error)) }
  }
}

const main = async (): Promise<void> => {
  // Before the first request, so every image this process decodes runs with them.
  limitSharpMemoryUse()
  allowOnlyModelFormatLoaders()
  const preference = await requestOomPreference()
  // With the parent gone, nobody would kill this process at the parent's deadline, so it exits.
  process.on("disconnect", () => process.exit(0))
  // The parent sends one request at a time, so one handler runs at a time.
  process.on("message", async (message: unknown) => {
    const parsed = pdfRequestSchema.safeParse(message)

    // A message outside the protocol did not come from this module's parent; exit 1, and the
    // parent fails its active request on the exit.
    if (!parsed.success) process.exit(1)
    sendReply(await pdfExtractionRequests.serveRequest(parsed.data))
  })
  // Sent after the listeners exist, so a request that follows it at once is not missed.
  sendReply({ kind: "ready", ...preference })
}

await main()

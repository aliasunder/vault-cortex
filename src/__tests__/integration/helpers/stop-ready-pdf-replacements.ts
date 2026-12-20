import childProcess, { type ChildProcess } from "node:child_process"
import { existsSync } from "node:fs"
import { syncBuiltinESMExports } from "node:module"

const spawn = childProcess.spawn
// The test creates this file just before it stops the warmed child. A child started earlier,
// including one that replaced a child retired for its data use during setup, runs normally.
const armedMarkerPath = process.env.PDF_REPLACEMENTS_ARMED_MARKER
// The first three replacements after the marker stay stopped until their deadline.
const STOPPED_REPLACEMENT_COUNT = 3
// Counts across spawn calls, so a later replacement runs normally for recovery.
let stoppedReplacements = 0
childProcess.spawn = new Proxy(spawn, {
  apply: (target, _receiver: unknown, args: Parameters<typeof spawn>): ChildProcess => {
    const child = target(...args)
    const commandArgs = args[1]

    if (!Array.isArray(commandArgs)) return child
    if (!commandArgs.some((argument) => argument.includes("pdf-extraction-child"))) return child
    if (!armedMarkerPath || !existsSync(armedMarkerPath)) return child
    if (stoppedReplacements >= STOPPED_REPLACEMENT_COUNT) return child
    stoppedReplacements += 1

    // This listener precedes the extractor's listener, so no extraction can run before SIGSTOP.
    child.once("message", (message: unknown) => {
      if (typeof message !== "object" || !message || !("kind" in message)) return
      if (message.kind === "ready") child.kill("SIGSTOP")
    })
    return child
  },
})
// The server imports spawn as an ESM named binding, which only this call re-points at the
// replacement; without it the replacement children run unstopped and the deadline and
// queue-expiry tests wait out their real timers.
syncBuiltinESMExports()

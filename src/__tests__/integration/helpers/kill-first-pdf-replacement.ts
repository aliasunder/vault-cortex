import childProcess, { type ChildProcess } from "node:child_process"
import { existsSync } from "node:fs"
import { syncBuiltinESMExports } from "node:module"

const spawn = childProcess.spawn
// The test creates this file just before it stops the warmed child. The first child started
// after it dies before it can report ready, so the extractor reports a start failure; a child
// started earlier, or any later replacement, runs normally.
const armedMarkerPath = process.env.PDF_REPLACEMENTS_ARMED_MARKER
// Set once, when the spawn hook kills its one replacement; the hook runs per spawn call.
let replacementKilled = false
childProcess.spawn = new Proxy(spawn, {
  apply: (target, _receiver: unknown, args: Parameters<typeof spawn>): ChildProcess => {
    const child = target(...args)
    const commandArgs = args[1]

    if (!Array.isArray(commandArgs)) return child
    if (!commandArgs.some((argument) => argument.includes("pdf-extraction-child"))) return child
    if (!armedMarkerPath || !existsSync(armedMarkerPath) || replacementKilled) return child
    replacementKilled = true
    child.kill("SIGKILL")
    return child
  },
})
// The server imports spawn as an ESM named binding, which only this call re-points at the
// replacement; without it the replacement starts normally and the test's read succeeds.
syncBuiltinESMExports()

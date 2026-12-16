/** Reads the lines src/logger.ts writes while a test runs. */

import { onTestFinished, vi } from "vitest"
import { logger, type Logger } from "../../../../logger.js"

export type LogCall = {
  level: "debug" | "info" | "warn" | "error"
  message: string
  data: Record<string, unknown>
}

/** The shared logger, with every line it writes until the test ends added to
 *  `sink` without the fields that change on every run. */
export const recordingLogger = (sink: LogCall[]): Logger => {
  const captureLine = (chunk: string | Uint8Array): boolean => {
    const {
      timestamp: _timestamp,
      name: _name,
      source: _source,
      level,
      message,
      ...data
    } = JSON.parse(String(chunk))
    sink.push({ level, message, data })
    return true
  }
  const stdoutSpy = vi.spyOn(process.stdout, "write").mockImplementation(captureLine)
  const stderrSpy = vi.spyOn(process.stderr, "write").mockImplementation(captureLine)
  onTestFinished(() => {
    stdoutSpy.mockRestore()
    stderrSpy.mockRestore()
  })
  return logger
}

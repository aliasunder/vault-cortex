/** How long the CLI waits for a started server to answer, and what it says
 *  when the wait runs out or the container keeps exiting. */

import type { Mode } from "../adapters/docker.js"

/**
 * Health-poll budget by deployment mode. Remote gets a longer window because
 * the container's init chain runs the first vault sync to completion before
 * the server boots — /healthz can legitimately take minutes to appear on a
 * fresh deploy (matches the 180s container health start period plus boot
 * margin).
 */
export const healthPollTimeoutMs = (mode: Mode): number => {
  return mode === "remote" ? 240_000 : 120_000
}

/** Health-poll failure message with the duration derived from the actual
 *  timeout, so mode-specific budgets can't drift out of the copy. Remote
 *  adds a first-sync hint: the container's init chain retries the first
 *  sync with no upper time bound, so an expired poll does not mean the
 *  server failed — it may flip healthy after the CLI stops waiting. */
export const healthTimeoutMessage = (params: {
  mode: Mode
  timeoutMs: number
  instanceName: string
}): string => {
  const { mode, timeoutMs, instanceName } = params
  const baseMessage = `Server did not respond within ${timeoutMs / 60_000} minutes — check: docker logs ${instanceName}`

  if (mode === "remote") {
    return `${baseMessage} (a long first sync may still be running — the container keeps starting in the background)`
  }
  return baseMessage
}

/**
 * Matches the lines s6-overlay prints about its own services starting and
 * stopping in the :remote image. They fill a failed run's last lines and
 * say nothing about why it failed.
 */
const S6_BOOKKEEPING_PATTERN = /^(s6-rc: (info|warning):|\/run\/s6\/)/

/** How many of a failed run's last lines the CLI shows. */
const REASON_LINE_COUNT = 12

/**
 * The lines that say why a container exited: its earlier run's log without
 * s6's bookkeeping, last lines only. The image's own ERROR lines, and the
 * remedy lines after them, survive.
 */
export const selectExitReasonLines = (logLines: ReadonlyArray<string>): string[] => {
  return logLines.filter((line) => !S6_BOOKKEEPING_PATTERN.test(line)).slice(-REASON_LINE_COUNT)
}

/** Printed above the reason lines when the container first exits during the wait. */
export const FIRST_RESTART_LINE = "The container exited and Docker restarted it. Why:"

/** Printed above the reason lines when the container exits again and the wait ends. */
export const REPEAT_EXIT_LINE = "The container exited again. Why:"

/**
 * Printed after the reason lines at the first restart. Only the remote image
 * has exits designed to be retried, such as a first sync that has not
 * finished.
 */
export const stillWaitingLine = (mode: Mode): string => {
  if (mode === "local") return "Still waiting — Docker restarts it after each exit."
  return "Still waiting — some of these exits retry on their own."
}

/**
 * Printed in place of the reason lines when the log read failed or held no
 * line besides the init system's own.
 */
export const missingReasonLine = (instanceName: string): string => {
  return `Could not find why it exited in its log — see: docker logs ${instanceName}`
}

/**
 * The end of a wait cut short by a second restart. It names `restart` only
 * for a setting fixed in .env: re-creating a remote container that is
 * retrying on its own, a first sync included, would start that work over. A
 * local install has no Sync settings, and its server has no exits designed to
 * be retried.
 */
export const buildRestartLoopMessage = (params: {
  mode: Mode
  instanceName: string
  restartCommand: string
}): string => {
  const { mode, instanceName, restartCommand } = params

  if (mode === "local") {
    return (
      "The container keeps exiting. If the lines above name a setting, fix it in .env,\n" +
      "then apply it with:\n" +
      `  ${restartCommand}`
    )
  }
  return (
    "The container keeps exiting. If the lines above name a setting (the Sync token,\n" +
    "VAULT_NAME, the vault password), fix it in .env, then apply it with:\n" +
    `  ${restartCommand}\n` +
    "If they say the restart policy retries, it keeps retrying on its own:\n" +
    `  docker logs -f ${instanceName}`
  )
}

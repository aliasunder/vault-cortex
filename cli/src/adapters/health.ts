/** Asks a server's /healthz endpoint over HTTP whether it answers. */

/** Default bound on a single health request (shared by probe and poll). */
const PROBE_TIMEOUT_MS = 10_000

/**
 * One-shot health probe: true on an HTTP 2xx, false on any error, non-2xx,
 * or timeout — false IS the handled outcome for a boolean probe, so the
 * catch maps rather than logs. Unlike the localhost poll target (which fails
 * fast with ECONNREFUSED), a public URL behind a dropped firewall rule can
 * black-hole the TCP handshake for minutes — the abort timeout bounds every
 * caller.
 */
export const probeHealth = async (
  params: { url: string; timeoutMs?: number },
  fetchFn: typeof fetch,
): Promise<boolean> => {
  const { url, timeoutMs = PROBE_TIMEOUT_MS } = params
  try {
    const response = await fetchFn(url, {
      signal: AbortSignal.timeout(timeoutMs),
    })
    return response.ok
  } catch {
    return false
  }
}

/**
 * Polls the health endpoint until it responds OK or the timeout elapses.
 *
 * Native Date.now() rather than the server's Luxon convention: the published
 * CLI deliberately keeps its dependency set to two packages, and this is an
 * elapsed-time deadline, not date manipulation.
 */
export const pollHealth = async (
  params: { url: string; timeoutMs: number; intervalMs?: number },
  fetchFn: typeof fetch,
): Promise<boolean> => {
  const { url, timeoutMs, intervalMs = 2_000 } = params
  const deadline = Date.now() + timeoutMs

  // Each attempt is bounded by the per-request cap AND the remaining budget
  // (a bare remaining-budget bound would let one black-holed request consume
  // the whole window with no retries), and the pause never sleeps past the
  // deadline — so the loop can't overshoot timeoutMs and the caller's
  // "did not respond within N minutes" message stays accurate.
  while (Date.now() < deadline) {
    const attemptTimeoutMs = Math.min(PROBE_TIMEOUT_MS, deadline - Date.now())

    if (await probeHealth({ url, timeoutMs: attemptTimeoutMs }, fetchFn)) {
      return true
    }
    const pauseMs = Math.min(intervalMs, deadline - Date.now())

    if (pauseMs > 0) {
      await new Promise((resolvePause) => setTimeout(resolvePause, pauseMs))
    }
  }
  return false
}

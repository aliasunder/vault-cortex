/** Asks a server's /healthz endpoint over HTTP whether it answers. */

/** The longest one health request may take. */
export const PROBE_TIMEOUT_MS = 10_000

/**
 * What /healthz said:
 * - "down": no answer, an error, a timeout or a non-2xx status;
 * - "setup": the :remote image's setup mode, which answers `mode: "setup"`
 *   while it waits for an Obsidian Sync sign-in;
 * - "serving": any other 2xx answer, the full server's `{ ok: true }`
 *   included.
 */
export type HealthAnswer = "down" | "serving" | "setup"

/**
 * Reads a 2xx answer's body. An answer that is not JSON, or whose JSON has
 * no setup mode, counts as serving: an older image, or a proxy page in front
 * of the server, then gets the outcome a bare 2xx always had.
 */
const readAnswerBody = async (response: Response): Promise<HealthAnswer> => {
  try {
    const body: unknown = await response.json()
    const inSetupMode =
      typeof body === "object" && body !== null && "mode" in body && body.mode === "setup"
    return inSetupMode ? "setup" : "serving"
  } catch {
    // A body that fails to parse or to arrive still came with a 2xx status,
    // so the server answered; serving is the handled outcome.
    return "serving"
  }
}

/** The response, or undefined when the request failed or timed out. */
const fetchAnswer = async (
  params: { url: string; timeoutMs: number },
  fetchFn: typeof fetch,
): Promise<Response | undefined> => {
  const { url, timeoutMs } = params
  try {
    return await fetchFn(url, { signal: AbortSignal.timeout(timeoutMs) })
  } catch {
    // No answer is the handled outcome of a health request, so the failure
    // maps to undefined rather than being logged.
    return undefined
  }
}

/**
 * One health request. Unlike the localhost target (which fails fast with
 * ECONNREFUSED), a public URL behind a dropped firewall rule can black-hole
 * the TCP handshake for minutes, so the abort timeout bounds every caller.
 */
export const probeHealth = async (
  params: { url: string; timeoutMs?: number },
  fetchFn: typeof fetch,
): Promise<HealthAnswer> => {
  const { url, timeoutMs = PROBE_TIMEOUT_MS } = params
  const response = await fetchAnswer({ url, timeoutMs }, fetchFn)

  if (!response?.ok) return "down"
  return readAnswerBody(response)
}

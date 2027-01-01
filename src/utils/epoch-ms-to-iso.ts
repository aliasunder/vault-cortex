import { DateTime } from "luxon"

/** Formats a time in epoch milliseconds. It rounds a fraction, which a file's
 *  mtime can have, and rejects an invalid value. */
export const epochMsToIso = (epochMs: number): string => {
  const iso = DateTime.fromMillis(Math.round(epochMs)).toISO()

  if (iso === null) throw new Error(`invalid epoch milliseconds: ${epochMs}`)

  return iso
}

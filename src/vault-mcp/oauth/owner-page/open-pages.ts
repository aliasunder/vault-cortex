/** Remembers which copies of the sign-ins page MCP_AUTH_TOKEN opened, so the
 *  owner types the token once and not for each action. A copy is known by a
 *  random ID its forms send back, which no other page can read or guess. The IDs
 *  are kept in memory only, so a restart closes every page. */

import { randomUUID } from "node:crypto"
import { DateTime } from "luxon"

// Long enough to sign out a few apps and make a secret. Using the page does not
// extend it, so a page left open on a shared computer stops working.
export const OPEN_PAGE_MINUTES = 10

export type OpenPages = {
  /** Returns the new page's ID. */
  openPage: () => string
  isOpen: (pageId: string) => boolean
}

export const createOpenPages = (): OpenPages => {
  const closingTimes = new Map<string, DateTime>()

  const isOpen = (pageId: string): boolean => {
    const closesAt = closingTimes.get(pageId)
    return closesAt !== undefined && DateTime.now() < closesAt
  }

  return {
    openPage: () => {
      for (const pageId of closingTimes.keys()) {
        if (!isOpen(pageId)) closingTimes.delete(pageId)
      }
      const pageId = randomUUID()
      closingTimes.set(pageId, DateTime.now().plus({ minutes: OPEN_PAGE_MINUTES }))
      return pageId
    },
    isOpen,
  }
}

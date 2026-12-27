import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { createOpenPages } from "../open-pages.js"

const TEN_MINUTES_MS = 10 * 60 * 1000

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["Date"] })
})
afterEach(() => {
  vi.useRealTimers()
})

describe("open pages", () => {
  it("keeps a page open for ten minutes, however often it is used", () => {
    const openedAt = Date.now()
    const openPages = createOpenPages()
    const pageId = openPages.openPage()

    const uses = [0, TEN_MINUTES_MS / 2, TEN_MINUTES_MS - 1, TEN_MINUTES_MS].map((elapsedMs) => {
      vi.setSystemTime(openedAt + elapsedMs)
      return openPages.isOpen(pageId)
    })

    expect(uses).toEqual([true, true, true, false])
  })

  it("gives every page its own ID and closing time", () => {
    const openedAt = Date.now()
    const openPages = createOpenPages()
    const readBoth = (): boolean[] => {
      return [firstId, secondId].map((pageId) => openPages.isOpen(pageId))
    }
    const firstId = openPages.openPage()
    vi.setSystemTime(openedAt + TEN_MINUTES_MS / 2)
    const secondId = openPages.openPage()
    const whenSecondOpened = readBoth()
    vi.setSystemTime(openedAt + TEN_MINUTES_MS)
    const whenFirstCloses = readBoth()

    expect(secondId).not.toBe(firstId)
    expect({ whenSecondOpened, whenFirstCloses }).toEqual({
      whenSecondOpened: [true, true],
      whenFirstCloses: [false, true],
    })
  })

  it("knows no page it did not open", () => {
    const openPages = createOpenPages()
    openPages.openPage()

    expect(["", "made-up"].map((pageId) => openPages.isOpen(pageId))).toEqual([false, false])
  })
})

import { describe, expect, it, vi } from "vitest"
import { findFirstIndex } from "../find-first-index.js"

describe("findFirstIndex", () => {
  it.each([
    { label: "the first index", firstReached: 0 },
    { label: "an index in the middle", firstReached: 4 },
    { label: "the last index", firstReached: 6 },
    { label: "the count, when no index is accepted", firstReached: 7 },
  ])("returns $label", ({ firstReached }) => {
    expect(findFirstIndex(7, (index) => index >= firstReached)).toBe(firstReached)
  })

  it("returns 0 for an empty range without asking", () => {
    const isReached = vi.fn(() => true)

    expect(findFirstIndex(0, isReached)).toBe(0)
    expect(isReached).not.toHaveBeenCalled()
  })

  it("asks about at most 20 of a million indexes", () => {
    const isReached = vi.fn((index: number) => index >= 765_432)

    expect(findFirstIndex(1_000_000, isReached)).toBe(765_432)
    expect(isReached.mock.calls.length).toBeLessThanOrEqual(20)
  })
})

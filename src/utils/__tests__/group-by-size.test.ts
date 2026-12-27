import { describe, expect, it } from "vitest"
import { groupBySize } from "../group-by-size.js"

describe("groupBySize", () => {
  const groupSizes = (sizes: readonly number[], maxGroupItems = 10): number[][] => {
    return groupBySize({
      items: sizes,
      measureItem: (size) => size,
      maxGroupSize: 10,
      maxGroupItems,
    })
  }

  it("fills each group up to the size limit, in order", () => {
    expect(groupSizes([4, 6, 1, 9, 2])).toEqual([[4, 6], [1, 9], [2]])
  })

  it("gives an item over the size limit a group of its own", () => {
    expect(groupSizes([1, 25, 1])).toEqual([[1], [25], [1]])
  })

  it("starts a new group at the item limit", () => {
    expect(groupSizes([0, 0, 0], 2)).toEqual([[0, 0], [0]])
  })

  it("makes no group from no items", () => {
    expect(groupSizes([])).toEqual([])
  })
})

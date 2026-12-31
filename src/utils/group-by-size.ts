/** Splits items, in order, into groups that stay within a total size and a count. An item larger than
 *  the size limit makes a group of its own. */
export const groupBySize = <Item>(params: {
  items: readonly Item[]
  measureItem: (item: Item) => number
  maxGroupSize: number
  maxGroupItems: number
}): Item[][] => {
  const { items, measureItem, maxGroupSize, maxGroupItems } = params
  const groups: Item[][] = []
  // The size of the group being filled, the last one; each item goes in after the ones before it
  let groupSize = 0

  for (const item of items) {
    const itemSize = measureItem(item)
    const currentGroup = groups.at(-1)
    const fitsCurrentGroup =
      currentGroup && currentGroup.length < maxGroupItems && groupSize + itemSize <= maxGroupSize

    if (fitsCurrentGroup) {
      currentGroup.push(item)
      groupSize += itemSize
      continue
    }
    groups.push([item])
    groupSize = itemSize
  }
  return groups
}

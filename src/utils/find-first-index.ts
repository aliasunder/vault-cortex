/** The first index below `count` that `isReached` accepts, or `count` when it
 *  accepts none. It is a binary search, so once `isReached` accepts an index it
 *  must accept every later one. */
export const findFirstIndex = (count: number, isReached: (index: number) => boolean): number => {
  // The answer lies from `low` to `high`; each step halves the distance.
  let low = 0
  let high = count
  while (low < high) {
    const middle = Math.floor((low + high) / 2)

    if (isReached(middle)) high = middle
    else low = middle + 1
  }
  return low
}

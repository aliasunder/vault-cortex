/** Text whose lines never repeat, so a compressor finds little to save within it.
 *  - The words come from a linear congruential generator
 *    (https://en.wikipedia.org/wiki/Linear_congruential_generator).
 *  - Every run gets the same text. */
export const createPoorlyCompressibleText = (lineCount: number, firstSeed = 1): string => {
  // Each word follows from the one before it
  let seed = firstSeed
  const nextWord = (): string => {
    seed = (seed * 48_271) % 2_147_483_647
    return seed.toString(36)
  }
  const nextLine = (): string => `${nextWord()} ${nextWord()} ${nextWord()}`
  return Array.from({ length: lineCount }, nextLine).join("\n")
}

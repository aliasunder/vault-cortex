import { describe, expect, it } from "vitest"
import { toComposedUnicode } from "../to-composed-unicode.js"
import {
  assertLinearGrowth,
  measureCpuMedians,
  TIMING_FLOOR_MS,
} from "../../vault-mcp/obsidian-markdown/__tests__/helpers/linear-timing.js"

/** Two marks of different combining classes, in the order NFC swaps. */
const UNSORTED_MARK_PAIR = "\u0301\u0316"

describe("toComposedUnicode", () => {
  it.each([
    { label: "a letter and its accent", text: "Cafe\u0301.md", expected: "Caf\u00e9.md" },
    { label: "two accents on one letter", text: "Vie\u0323\u0302t", expected: "Vi\u1ec7t" },
    {
      label: "a Korean syllable stored as its letters",
      text: "\u1112\u1161\u11ab",
      expected: "\ud55c",
    },
    { label: "a letter with a one-character equivalent", text: "\u212b", expected: "\u00c5" },
  ])("composes $label", ({ text, expected }) => {
    expect(toComposedUnicode(text)).toBe(expected)
  })

  it("returns composed text, emoji and a lone surrogate as they are", () => {
    const text = `Caf\u00e9 \u{1f600} ${String.fromCharCode(0xd800)}`

    expect(toComposedUnicode(text)).toBe(text)
  })

  it("sorts a run of 30 marks, the longest Unicode's Stream-Safe Text Format allows", () => {
    const text = `x${UNSORTED_MARK_PAIR.repeat(15)}`

    expect(toComposedUnicode(text)).toBe(`x${"\u0316".repeat(15)}${"\u0301".repeat(15)}`)
  })

  it("keeps a block of 31 marks as written and composes the text around it, the run's last marks included", () => {
    const markBlock = `${UNSORTED_MARK_PAIR.repeat(15)}\u0301`

    expect(toComposedUnicode(`Cafe\u0301 x${markBlock}${UNSORTED_MARK_PAIR} e\u0301`)).toBe(
      `Caf\u00e9 x${markBlock}\u0316\u0301 \u00e9`,
    )
  })

  it("finds a block of 31 marks at every offset in a text", () => {
    const markBlock = `${UNSORTED_MARK_PAIR.repeat(15)}\u0301`
    const offsets = Array.from({ length: 62 }, (_, offset) => offset)

    // normalize alone would sort the block's marks at the offsets it missed.
    const changedOffsets = offsets.filter((offset) => {
      const text = `${"a".repeat(offset)}${markBlock}b`
      return toComposedUnicode(text) !== text
    })

    expect(changedOffsets).toEqual([])
  })

  it("takes linear time on one long run of marks that need sorting", () => {
    // normalize("NFC") on its own takes about 500 ms at the larger size, past
    // the 160 ms bound, and still ends within the test's time limit.
    const sizes = [2_000, 16_000]
    const medians = measureCpuMedians({
      sizes,
      prepareRun: (size) => {
        const text = `x${UNSORTED_MARK_PAIR.repeat(size)}`
        return () => toComposedUnicode(text)
      },
    })

    assertLinearGrowth({
      label: "one run of combining marks",
      sizes,
      medians,
      floorMs: TIMING_FLOOR_MS,
    })
  })
})

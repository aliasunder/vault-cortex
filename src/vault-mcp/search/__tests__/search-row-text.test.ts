import { describe, expect, it } from "vitest"

import {
  assertLinearGrowth,
  measureCpuMedians,
  TIMING_FLOOR_MS,
} from "../../obsidian-markdown/__tests__/helpers/linear-timing.js"
import { getUtf8BytePrefix } from "../../../utils/get-utf8-byte-prefix.js"
import { isHtmlOrScriptTooLargeToRead, splitDeepTextParts } from "../search-row-text.js"

describe("isHtmlOrScriptTooLargeToRead", () => {
  const limitBytes = 16 * 1024 * 1024

  it.each([
    {
      label: "reads a script of exactly 16 MiB",
      filePath: "big.py",
      fileBytes: limitBytes,
      expected: false,
    },
    {
      label: "skips a script one byte over 16 MiB",
      filePath: "big.py",
      fileBytes: limitBytes + 1,
      expected: true,
    },
    {
      label: "reads a page of exactly 16 MiB",
      filePath: "big.html",
      fileBytes: limitBytes,
      expected: false,
    },
    {
      label: "skips a page one byte over 16 MiB",
      filePath: "big.html",
      fileBytes: limitBytes + 1,
      expected: true,
    },
    {
      label: "never skips a text file, which is read by its first bytes",
      filePath: "big.log",
      fileBytes: limitBytes + 1,
      expected: false,
    },
  ])("$label", ({ filePath, fileBytes, expected }) => {
    expect(isHtmlOrScriptTooLargeToRead({ filePath, fileBytes })).toBe(expected)
  })
})

describe("splitDeepTextParts", () => {
  // Test-owned copies of the limits, so a changed constant fails these tests
  const searchRowBytes = 102_400
  const partMaxBytes = 102_400
  const keywordLimitBytes = 4 * 1024 * 1024

  const byteLengths = (parts: readonly string[]): number[] => {
    return parts.map((part) => Buffer.byteLength(part, "utf8"))
  }

  it("returns no parts for text that fits in the search row", () => {
    expect(splitDeepTextParts("a".repeat(searchRowBytes))).toEqual([])
  })

  it("cuts text with no line breaks at the search row's end and every 100 KiB after it", () => {
    const text = "a".repeat(250 * 1024)

    expect(splitDeepTextParts(text)).toEqual([
      text.slice(searchRowBytes, searchRowBytes + partMaxBytes),
      text.slice(searchRowBytes + partMaxBytes),
    ])
  })

  it("starts the first part at the line the search row cuts, when that line starts in the row's last quarter", () => {
    const text = `${"a".repeat(90_000)}\n${"b".repeat(50_000)}`

    expect(splitDeepTextParts(text)).toEqual(["b".repeat(50_000)])
  })

  it("starts the first part at the search row's end when the cut line starts before the row's last quarter", () => {
    const text = `${"a".repeat(10_000)}\n${"b".repeat(200_000)}`

    expect(splitDeepTextParts(text)).toEqual([
      text.slice(searchRowBytes, searchRowBytes + partMaxBytes),
      text.slice(searchRowBytes + partMaxBytes),
    ])
  })

  it("ends each part after the last line break in its last quarter, so no line is split", () => {
    const line = `${"x".repeat(999)}\n`
    const text = line.repeat(300)

    const parts = splitDeepTextParts(text)

    // The line holding the row's last byte starts at byte 102,000, and 102 lines fit in a part
    expect(byteLengths(parts)).toEqual([102_000, 96_000])
    expect(parts.join("")).toBe(text.slice(102_000))
    expect(parts.every((part) => part.endsWith("\n"))).toBe(true)
  })

  it("keeps a four-byte character whole across the search row's end and a part's end", () => {
    const emoji = "\u{1F600}"
    const rowEndPadding = "a".repeat(searchRowBytes - 2)
    const partEndPadding = "b".repeat(partMaxBytes - 4 - 2)
    const text = `${rowEndPadding}${emoji}${partEndPadding}${emoji}${"c".repeat(1_000)}`

    const parts = splitDeepTextParts(text)

    // Each emoji would straddle a cut, so the part before it ends just before it
    expect(parts).toEqual([`${emoji}${partEndPadding}`, `${emoji}${"c".repeat(1_000)}`])
  })

  // upsertFileContent cuts the search row with getUtf8BytePrefix, and the split finds the row's
  // end itself, so these pin the two cuts to one boundary: a gap between them would leave the
  // text at the boundary unsearchable
  it.each([
    { label: "a two-byte character", character: "é" },
    { label: "a three-byte character", character: "€" },
    { label: "a four-byte character", character: "\u{1F600}" },
  ])(
    "starts the first part where the search row's cut ends, with $label across byte 102,400",
    ({ character }) => {
      const text = `${"a".repeat(searchRowBytes - 1)}${character}${"z".repeat(10_000)}`

      const searchRow = getUtf8BytePrefix(text, searchRowBytes)

      expect(`${searchRow}${splitDeepTextParts(text).join("")}`).toBe(text)
    },
  )

  it("stops at the 4 MiB keyword limit", () => {
    const parts = splitDeepTextParts("a".repeat(5 * 1024 * 1024))

    const deepBytes = byteLengths(parts).reduce((total, partBytes) => total + partBytes, 0)
    expect(deepBytes).toBe(keywordLimitBytes - searchRowBytes)
  })

  it("never cuts a part shorter than three quarters of the maximum, so 4 MiB makes at most 55 parts", () => {
    // Every line's break sits at byte 76,800 of the part that starts with it, the earliest
    // line break a part may end after
    const line = `${"x".repeat(76_800)}\n`
    const parts = splitDeepTextParts(line.repeat(60))

    expect(byteLengths(parts.slice(0, -1)).every((partBytes) => partBytes === 76_801)).toBe(true)
    expect(parts.length).toBeLessThanOrEqual(55)
  })

  it("splits in time linear in the text's size", () => {
    const line = `${"y".repeat(99)}\n`
    const sizes = [512 * 1024, keywordLimitBytes]

    const medians = measureCpuMedians({
      sizes,
      prepareRun: (size) => {
        const text = line.repeat(size / line.length)
        return () => {
          splitDeepTextParts(text)
        }
      },
    })

    assertLinearGrowth({ label: "splitDeepTextParts", sizes, medians, floorMs: TIMING_FLOOR_MS })
  })
})

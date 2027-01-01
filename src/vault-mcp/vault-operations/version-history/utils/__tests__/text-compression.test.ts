import { describe, expect, it } from "vitest"
import {
  compressDifference,
  compressWhole,
  decompressDifference,
  decompressWhole,
} from "../text-compression.js"
import { createPoorlyCompressibleText } from "../../__tests__/helpers/create-poorly-compressible-text.js"

describe("text compression", () => {
  it.each([
    { label: "an empty text", bytes: Buffer.alloc(0) },
    { label: "one byte", bytes: Buffer.from("a") },
    { label: "bytes that are not UTF-8", bytes: Buffer.from([0xff, 0xfe, 0x00, 0x80, 0x0d, 0x0a]) },
  ])("returns $label as it was, whole and as a difference", ({ bytes }) => {
    const baseText = Buffer.from("another text")

    expect(decompressWhole(compressWhole(bytes))).toEqual(bytes)
    expect(
      decompressDifference({ difference: compressDifference({ text: bytes, baseText }), baseText }),
    ).toEqual(bytes)
  })

  it("makes a difference to an empty text", () => {
    const text = Buffer.from("# Plan\n")
    const baseText = Buffer.alloc(0)
    const difference = compressDifference({ text, baseText })

    expect(decompressDifference({ difference, baseText })).toEqual(text)
  })

  it("keeps the difference small when a large text gets one new line at its start", () => {
    const baseText = Buffer.from(createPoorlyCompressibleText(80_000))
    const text = Buffer.concat([Buffer.from("one new line\n"), baseText])
    const difference = compressDifference({ text, baseText })

    // zstd's default tables index only the end of so large a base text, and the
    // difference then takes more than 100 KB
    expect(baseText.length).toBeGreaterThan(1_500_000)
    expect(difference.length).toBeLessThan(2_000)
    expect(decompressDifference({ difference, baseText }).equals(text)).toBe(true)
  })
})

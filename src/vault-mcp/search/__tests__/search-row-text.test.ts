import { describe, expect, it } from "vitest"

import { isHtmlOrScriptTooLargeToRead } from "../search-row-text.js"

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

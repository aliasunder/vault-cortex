import { describe, expect, it, onTestFinished, vi } from "vitest"
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"

import {
  assertLinearGrowth,
  measureCpuMedians,
  TIMING_FLOOR_MS,
} from "../../obsidian-markdown/__tests__/helpers/linear-timing.js"
import { getUtf8BytePrefix } from "../../../utils/get-utf8-byte-prefix.js"
import { svgPathData } from "./helpers/svg-path-data.js"
import { MCP_JSON_BODY_LIMIT_BYTES } from "../../mcp-core/mcp-routes.js"
import {
  fileTextToIndexedText,
  isCanvasTooLargeToIndex,
  isHtmlOrScriptTooLargeToRead,
  readFileSearchText,
  splitDeepTextParts,
  splitFollowingTextParts,
} from "../search-row-text.js"

// Spy-wrapped with the real implementation, so a test can show a file was never read
vi.mock("node:fs/promises", { spy: true })

describe("readFileSearchText on an SVG", () => {
  // Test-owned copies of the limits, so a changed constant fails these tests
  const rebuildReadBytes = 102_400
  const svgSourceBytes = 4 * 1024 * 1024

  /** Writes the SVG to a temporary file and reads it as the rebuild does, with its 100 KiB
   *  read limit for text files. */
  const readSvgSearchText = async (content: string | Buffer) => {
    const folder = await mkdtemp(join(tmpdir(), "svg-reader-"))
    onTestFinished(() => rm(folder, { recursive: true }))
    const absolutePath = join(folder, "diagram.svg")
    await writeFile(absolutePath, content)

    return readFileSearchText({
      absolutePath,
      fileBytes: Buffer.byteLength(content),
      searchRowReader: "svg",
      maxTextFileBytes: rebuildReadBytes,
    })
  }

  it("returns a label that follows 3 MiB of path data, past the caller's read limit", async () => {
    const svg = `<svg>${svgPathData(3 * 1024 * 1024)}<text>lateamber</text></svg>`

    expect(await readSvgSearchText(svg)).toEqual({ status: "text", text: "lateamber" })
  })

  it("reads an SVG's source only to its first 4 MiB", async () => {
    // The first label ends about 150 bytes before the cut and the second starts about 250
    // bytes after it
    const beforeCut = `<svg>${svgPathData(svgSourceBytes - 200)}<text>beforecut</text>`
    const upToSecondLabel = `${beforeCut}${svgPathData(400)}`
    const svg = `${upToSecondLabel}<text>aftercut</text></svg>`

    expect(Buffer.byteLength(beforeCut)).toBeLessThan(svgSourceBytes)
    expect(Buffer.byteLength(upToSecondLabel)).toBeGreaterThan(svgSourceBytes)
    expect(await readSvgSearchText(svg)).toEqual({ status: "text", text: "beforecut" })
  })

  it("keeps the labels of an SVG with a byte that is not UTF-8", async () => {
    // 0xE9 is "é" in Latin-1 and never a complete UTF-8 sequence
    const svg = Buffer.concat([
      Buffer.from("<svg><text>caf"),
      Buffer.from([0xe9]),
      Buffer.from("</text><text>latinlabel</text></svg>"),
    ])

    expect(await readSvgSearchText(svg)).toEqual({ status: "text", text: "caf�\nlatinlabel" })
  })

  it("keeps the labels of an SVG with a NUL byte in its first 8,000 bytes", async () => {
    const svg = '<svg><rect fill="\0"/><text>nullabel</text></svg>'

    expect(await readSvgSearchText(svg)).toEqual({ status: "text", text: "nullabel" })
  })
})

describe("readFileSearchText on a canvas", () => {
  // Test-owned copy of the limit, so a changed constant fails these tests
  const canvasLimitBytes = 5 * 1024 * 1024
  const canvasJson = '{"nodes":[{"id":"a","type":"text","text":"amberlabel"}],"edges":[]}'

  /** Valid canvas JSON of exactly totalBytes, padded with ASCII. */
  const paddedCanvasJson = (totalBytes: number): string => {
    const emptyCanvasBytes = Buffer.byteLength('{"nodes":[],"edges":[],"pad":""}')

    return `{"nodes":[],"edges":[],"pad":"${"a".repeat(totalBytes - emptyCanvasBytes)}"}`
  }

  /** Writes the canvas to a temporary file and reads it as the watcher does, with fileBytes
   *  standing in for the size the watcher statted before the read. */
  const readCanvasSearchText = async (params: { content: string; fileBytes: number }) => {
    const folder = await mkdtemp(join(tmpdir(), "canvas-reader-"))
    onTestFinished(() => rm(folder, { recursive: true }))
    const absolutePath = join(folder, "board.canvas")
    await writeFile(absolutePath, params.content)

    return readFileSearchText({
      absolutePath,
      fileBytes: params.fileBytes,
      searchRowReader: "canvas",
      maxTextFileBytes: 4 * 1024 * 1024,
    })
  }

  it("reads a canvas at the limit whole", async () => {
    // Both the statted size and the bytes read sit exactly at the limit
    const canvasAtLimit = paddedCanvasJson(canvasLimitBytes)

    expect(Buffer.byteLength(canvasAtLimit)).toBe(canvasLimitBytes)
    expect(
      await readCanvasSearchText({ content: canvasAtLimit, fileBytes: canvasLimitBytes }),
    ).toEqual({ status: "text", text: canvasAtLimit })
  })

  it("keeps only the name of a canvas over the limit, without reading it", async () => {
    // The file on disk is small, so a read would succeed: no read at all shows the statted
    // size alone decided it
    vi.mocked(readFile).mockClear()

    expect(
      await readCanvasSearchText({ content: canvasJson, fileBytes: canvasLimitBytes + 1 }),
    ).toEqual({ status: "name-only", reason: "too-large" })
    expect(readFile).not.toHaveBeenCalled()
  })

  it("keeps only the name of a canvas that grew past the limit after its caller statted it", async () => {
    // Valid JSON one byte over the limit, read with a small statted size, so only the size of
    // the bytes read can refuse it
    const grownCanvasJson = paddedCanvasJson(canvasLimitBytes + 1)

    expect(Buffer.byteLength(grownCanvasJson)).toBe(canvasLimitBytes + 1)
    expect(
      await readCanvasSearchText({
        content: grownCanvasJson,
        fileBytes: Buffer.byteLength(canvasJson),
      }),
    ).toEqual({ status: "name-only", reason: "too-large" })
  })
})

describe("readFileSearchText on an HTML page or script", () => {
  // Test-owned copy of the limit, so a changed constant fails these tests
  const htmlLimitBytes = 16 * 1024 * 1024

  /** Writes the content to a temporary file named fileName and reads it with fileBytes
   *  standing in for the size its caller statted. */
  const readHtmlSearchText = async (params: {
    fileName: string
    content: string
    fileBytes: number
  }) => {
    const folder = await mkdtemp(join(tmpdir(), "html-reader-"))
    onTestFinished(() => rm(folder, { recursive: true }))
    const absolutePath = join(folder, params.fileName)
    await writeFile(absolutePath, params.content)

    return readFileSearchText({
      absolutePath,
      fileBytes: params.fileBytes,
      searchRowReader: "htmlOrScript",
      maxTextFileBytes: 4 * 1024 * 1024,
    })
  }

  it("reads a page at the limit", async () => {
    const page = `<p>amberlabel</p>${"a".repeat(htmlLimitBytes - 17)}`

    expect(Buffer.byteLength(page)).toBe(htmlLimitBytes)
    expect(
      await readHtmlSearchText({ fileName: "page.html", content: page, fileBytes: htmlLimitBytes }),
    ).toEqual({ status: "text", text: page })
  })

  it.each([
    { label: "page", fileName: "page.html", source: "<p>amberlabel</p>" },
    { label: "script", fileName: "tool.py", source: "print('amberlabel')\n" },
  ])(
    "keeps only the name of a $label that grew past the limit after its caller statted it",
    async ({ fileName, source }) => {
      // UTF-8 one byte over the limit, read with a small statted size, so only the size of the
      // bytes read can refuse it
      const content = `${source}${"a".repeat(htmlLimitBytes + 1 - Buffer.byteLength(source))}`

      expect(Buffer.byteLength(content)).toBe(htmlLimitBytes + 1)
      expect(await readHtmlSearchText({ fileName, content, fileBytes: 100 })).toEqual({
        status: "name-only",
        reason: "too-large",
      })
    },
  )
})

describe("isCanvasTooLargeToIndex", () => {
  it("indexes a canvas whole up to the largest text file a client can write, and no larger", () => {
    // Ties the two limits together: a client-written canvas must stay fully indexed
    expect(isCanvasTooLargeToIndex(MCP_JSON_BODY_LIMIT_BYTES)).toBe(false)
    expect(isCanvasTooLargeToIndex(MCP_JSON_BODY_LIMIT_BYTES + 1)).toBe(true)
  })
})

describe("fileTextToIndexedText on a canvas", () => {
  // Test-owned copy of the limit, so a changed constant fails these tests
  const canvasLimitBytes = 5 * 1024 * 1024
  const canvasJson = JSON.stringify({
    nodes: [{ id: "a", type: "text", text: "amberlabel", x: 0, y: 0, width: 100, height: 100 }],
    edges: [],
  })

  it("indexes a canvas at the limit by its outline", () => {
    expect(
      fileTextToIndexedText({
        filePath: "board.canvas",
        fileText: canvasJson,
        fileBytes: canvasLimitBytes,
      }),
    ).toBe("# Canvas: 1 node, 0 edges\n\n[text]\namberlabel")
  })

  it.each([
    { label: "its JSON", fileText: canvasJson },
    { label: "the empty text a name-only row passes", fileText: "" },
  ])("indexes no text for a canvas over the limit, passed $label", ({ fileText }) => {
    expect(
      fileTextToIndexedText({
        filePath: "board.canvas",
        fileText,
        fileBytes: canvasLimitBytes + 1,
      }),
    ).toBe("")
  })
})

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

  it("cuts text with no line or word breaks at the search row's end and every 100 KiB after it", () => {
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

  it("starts the first part at the search row's end when the row's only line or word break falls before its last quarter", () => {
    const text = `${"a".repeat(10_000)}\n${"b".repeat(200_000)}`

    expect(splitDeepTextParts(text)).toEqual([
      text.slice(searchRowBytes, searchRowBytes + partMaxBytes),
      text.slice(searchRowBytes + partMaxBytes),
    ])
  })

  it.each([
    {
      label: "starts the first part after a line break on the first byte of the row's last quarter",
      lineBreakAt: 76_800,
      expectedPartBytes: [75_599],
    },
    {
      label:
        "starts the first part at the search row's end when the row's only line or word break falls one byte before its last quarter",
      lineBreakAt: 76_799,
      expectedPartBytes: [50_000],
    },
  ])("$label", ({ lineBreakAt, expectedPartBytes }) => {
    // 152,400 bytes in all, 50,000 of them past the search row
    const text = `${"a".repeat(lineBreakAt)}\n${"b".repeat(152_400 - lineBreakAt - 1)}`

    expect(byteLengths(splitDeepTextParts(text))).toEqual(expectedPartBytes)
  })

  it("ends each part after the last line break in its last quarter, so no line is split", () => {
    const line = `${"x".repeat(999)}\n`
    const text = line.repeat(300)

    const parts = splitDeepTextParts(text)

    // The line holding the row's last byte starts at byte 102,000, and 102 lines fit in a part
    expect(parts).toEqual([text.slice(102_000, 204_000), text.slice(204_000)])
  })

  it.each([
    {
      label: "ends a part after a line break on the first byte of its last quarter",
      lineBytes: 76_800,
      expectedPartBytes: [76_801, 50_000],
    },
    {
      label: "ends a part at its maximum when its only line or word break falls one byte earlier",
      lineBytes: 76_799,
      expectedPartBytes: [102_400, 24_400],
    },
  ])("$label", ({ lineBytes, expectedPartBytes }) => {
    // The search row holds no line or word break, so the first part starts at its end
    const text = `${"a".repeat(searchRowBytes)}${"b".repeat(lineBytes)}\n${"c".repeat(50_000)}`

    expect(byteLengths(splitDeepTextParts(text))).toEqual(expectedPartBytes)
  })

  it("starts the first part at the word the search row's end cuts, in text with no line breaks", () => {
    const text = `${"a".repeat(searchRowBytes - 3)} ticket4417 ${"b ".repeat(30_000)}`

    expect(splitDeepTextParts(text)).toEqual([text.slice(searchRowBytes - 2)])
  })

  it("ends each part after a word in text with no line breaks, so no word is split between parts", () => {
    const text = "lorem ".repeat(50_000)

    const parts = splitDeepTextParts(text)

    // Bytes 102,400 and 204,796 each fall inside a "lorem", whose first letters are bytes
    // 102,396 and 204,792
    expect(parts).toEqual([text.slice(102_396, 204_792), text.slice(204_792)])
  })

  it("keeps a word with a non-ASCII letter whole when the search row's end cuts it", () => {
    // "résumé" starts at byte 102,395, and the row's end falls between its "u" and "m"
    const text = `${"a".repeat(searchRowBytes - 6)} résumé ${"b ".repeat(30_000)}`

    expect(splitDeepTextParts(text)).toEqual([text.slice(searchRowBytes - 5)])
  })

  it("starts the first part at the minified JSON value the search row's end cuts, counting capitals and digits as part of the word", () => {
    // "Ticket4417" starts at byte 102,392, and the row's end falls between its two 4s
    const text = `${"a".repeat(searchRowBytes - 9)}"Ticket4417",${'"k":"v",'.repeat(10_000)}`

    expect(splitDeepTextParts(text)).toEqual([text.slice(searchRowBytes - 8)])
  })

  it("ends a part after the line break in its last quarter, not after a later space on the next line", () => {
    // The search row holds no word break, so the first part starts at its end
    const text = `${"a".repeat(searchRowBytes)}${"b".repeat(80_000)}\n${"c ".repeat(30_000)}`

    expect(splitDeepTextParts(text)).toEqual([
      text.slice(searchRowBytes, searchRowBytes + 80_001),
      text.slice(searchRowBytes + 80_001),
    ])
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

    // The first part starts at the second line, which holds the search row's last byte, and the
    // last part ends at the 4 MiB limit
    expect(byteLengths(parts)).toEqual([...Array<number>(53).fill(76_801), 47_050])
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

describe("splitFollowingTextParts", () => {
  it("keeps text of up to 100 KiB in one part, from its first character", () => {
    expect(splitFollowingTextParts("late pages")).toEqual(["late pages"])
    expect(splitFollowingTextParts("x".repeat(102_400))).toEqual(["x".repeat(102_400)])
  })

  it("cuts longer text at a line break in a part's last quarter and loses nothing", () => {
    const firstLines = `${"a".repeat(90_000)}\n`
    const lastLine = "b".repeat(50_000)

    expect(splitFollowingTextParts(`${firstLines}${lastLine}`)).toEqual([firstLines, lastLine])
  })

  it("makes no part of empty text", () => {
    expect(splitFollowingTextParts("")).toEqual([])
  })
})

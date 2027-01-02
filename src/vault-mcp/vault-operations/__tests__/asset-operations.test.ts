import { describe, it, expect, vi, beforeEach, onTestFinished } from "vitest"
import {
  chmod,
  link,
  mkdir,
  readFile,
  readdir,
  readlink,
  rm,
  stat,
  symlink,
  writeFile,
} from "node:fs/promises"
import { createHash } from "node:crypto"
import { dirname, join } from "node:path"
import sharp from "sharp"
import {
  CHILD_DEADLINE_MS,
  runScriptInChild,
} from "../../../__tests__/helpers/run-script-in-child.js"
import { assetOperations, vaultFs } from "./helpers/writes-with-test-defaults.js"
import { getExtensionsOfKind } from "../../obsidian-markdown/file-kinds.js"
import type { PdfExtractor } from "../pdf-extractor.js"
import { logger } from "../../../logger.js"
import { permissionDeniedError } from "../../../__tests__/helpers/permission-denied-error.js"
import { runsAsRoot } from "../../../__tests__/runs-as-root.js"
import { tempDiskIgnoresLetterCase } from "../../../__tests__/helpers/temp-disk-ignores-letter-case.js"
import {
  colonNameMessage,
  controlCharacterNameMessage,
  deviceAdvisory,
  linkAdvisory,
} from "../../../__tests__/helpers/new-name-messages.js"

// Every vault-filesystem export becomes a pass-through spy: the read tests
// stub vaultFs, and the write tests run on a real temporary vault.
vi.mock("../vault-filesystem.js", { spy: true })
// The fs helpers are pass-through spies too, so one write test can delete a
// file between the write's existence check and its binary check.
vi.mock("../../../utils/fs.js", { spy: true })
// Pass-through spies too, so a test can stub the identity reads the path walk
// makes (helpers/stub-entry-identity.ts)
vi.mock("node:fs/promises", { spy: true })
import { createTempVault } from "./helpers/create-temp-vault.js"
import { stubFolderListing, stubLstatAliases } from "./helpers/stub-entry-identity.js"

import { atomicCreateFile } from "../vault-filesystem.js"
import { assetOperations as recordedAssetOperations } from "../asset-operations.js"
import { unrecordedChanges } from "../version-history/contract/change-recorder-contract.js"
import { createTestHistory } from "../version-history/__tests__/helpers/create-test-history.js"
import { readFileBytePrefixOrNull, statOrNull } from "../../../utils/fs.js"
import { withExclusiveFileLock } from "../../../utils/file-write-lock.js"
import {
  MALFORMED_GIF_BYTES,
  MINIMAL_PDF_TEXT,
} from "../../../__tests__/helpers/binary-file-fixtures.js"

const mockedReadAsset = vi.mocked(vaultFs.readAsset)
const mockedListAssets = vi.mocked(vaultFs.listAssets)
const mockedStatAssets = vi.mocked(vaultFs.statAssets)

// Every test sets the mock values it relies on, so none passes on values an
// earlier test left behind
beforeEach(() => {
  vi.resetAllMocks()
})

const mockReadPdfText = vi.fn<PdfExtractor["readText"]>()
const mockRenderPages = vi.fn<PdfExtractor["renderPages"]>()
const mockFitImage = vi.fn<PdfExtractor["fitImage"]>()
const pdfExtractor: PdfExtractor = {
  readText: mockReadPdfText,
  renderPages: mockRenderPages,
  fitImage: mockFitImage,
  extractForIndex: vi.fn(),
  startIndexing: vi.fn(),
  close: vi.fn(),
}

const defaultParams = {
  vaultPath: "/vault",
  maxFileBytes: 52_428_800,
  maxImageOutputBytes: 49_152,
  maxPdfRenderPages: 5,
  pdfExtractor,
}

describe("readAssetContent — isolated PDF text", () => {
  it("refuses a PDF that links to the data folder before extraction", async () => {
    const root = await createTempVault("linked-pdf-")
    const vaultPath = join(root, "vault")
    const data = join(root, "data")
    await mkdir(vaultPath)
    await mkdir(data)
    await writeFile(join(data, "state.pdf"), "server state")
    await symlink(join(data, "state.pdf"), join(vaultPath, "linked.pdf"))
    vi.stubEnv("INDEX_DB_PATH", join(data, "index.db"))
    onTestFinished(() => {
      vi.unstubAllEnvs()
    })
    await expect(
      assetOperations.readAssetContent(
        {
          ...defaultParams,
          vaultPath,
          path: "linked.pdf",
        },
        logger,
      ),
    ).rejects.toThrow(
      new Error('path traversal blocked: "linked.pdf" follows a link to the server\'s own files'),
    )
    expect(mockReadPdfText).not.toHaveBeenCalled()
  })

  it.each([
    { label: "default text", options: {} },
    { label: "explicit text", options: { raw: false } },
    { label: "line window", options: { startLine: 3, limit: 2 } },
    { label: "uppercase extension", options: {}, path: "papers/research.PDF" },
  ])("delegates $label without reading the PDF into the parent", async ({ options, path }) => {
    const pdfPath = path ?? "papers/research.pdf"
    const extractedResult = {
      kind: "text" as const,
      text: "# Introduction\nBody text.",
      path: pdfPath,
      lineWindow: { startLine: 3, endLine: 4, totalLines: 7 },
    }
    mockReadPdfText.mockResolvedValue(extractedResult)

    const result = await assetOperations.readAssetContent(
      { ...defaultParams, path: pdfPath, ...options },
      logger,
    )

    expect(result).toEqual(extractedResult)
    expect(mockReadPdfText).toHaveBeenCalledTimes(1)
    expect(mockReadPdfText).toHaveBeenCalledWith(
      { path: pdfPath, startLine: options.startLine, limit: options.limit },
      logger,
    )
    expect(mockedReadAsset).not.toHaveBeenCalled()
    expect(mockRenderPages).not.toHaveBeenCalled()
  })

  it("passes the isolated extractor's failure through unchanged", async () => {
    const failure = new Error("PDF extraction exceeded its resource limit")
    mockReadPdfText.mockRejectedValue(failure)

    await expect(
      assetOperations.readAssetContent({ ...defaultParams, path: "broken.pdf" }, logger),
    ).rejects.toBe(failure)

    expect(mockReadPdfText).toHaveBeenCalledTimes(1)
    expect(mockReadPdfText).toHaveBeenCalledWith(
      { path: "broken.pdf", startLine: undefined, limit: undefined },
      logger,
    )
    expect(mockedReadAsset).not.toHaveBeenCalled()
    expect(mockRenderPages).not.toHaveBeenCalled()
  })
})

describe("readAssetContent — a backslash in the path", () => {
  it("hands the PDF extractor the path with forward slashes", async () => {
    const extractedResult = { kind: "text" as const, text: "Body.", path: "papers/report.pdf" }
    mockReadPdfText.mockResolvedValue(extractedResult)

    const result = await assetOperations.readAssetContent(
      { ...defaultParams, path: "papers\\report.pdf" },
      logger,
    )

    expect(result).toEqual(extractedResult)
    expect(mockReadPdfText).toHaveBeenCalledTimes(1)
    expect(mockReadPdfText).toHaveBeenCalledWith(
      { path: "papers/report.pdf", startLine: undefined, limit: undefined },
      logger,
    )
  })

  it("reads any other file through the path with forward slashes", async () => {
    mockedReadAsset.mockResolvedValue({ buffer: Buffer.from("hello"), bytes: 5, extension: ".txt" })

    const result = await assetOperations.readAssetContent(
      { ...defaultParams, path: "Notes\\todo.txt" },
      logger,
    )

    expect(result).toEqual({ kind: "text", text: "hello", path: "Notes/todo.txt" })
    expect(mockedReadAsset).toHaveBeenCalledTimes(1)
    expect(mockedReadAsset).toHaveBeenCalledWith(
      { vaultPath: "/vault", path: "Notes/todo.txt", maxBytes: defaultParams.maxFileBytes },
      logger,
    )
  })
})

describe("readAssetContent — an over-long path", () => {
  it(
    "refuses a million-character padded path before resolving it",
    () => {
      const assetOperationsUrl = new URL("../asset-operations.ts", import.meta.url).href
      const loggerUrl = new URL("../../../logger.ts", import.meta.url).href

      // Without the length check placed first, collapsing the "b/.." pairs
      // stalls for minutes, and the deadline's SIGKILL fails the test.
      const output = runScriptInChild(`
        import { assetOperations } from ${JSON.stringify(assetOperationsUrl)};
        import { logger } from ${JSON.stringify(loggerUrl)};
        const path = "a".repeat(500000) + "/b/..".repeat(500000) + "/x.txt";
        const pdfExtractor = { readText: async () => { throw new Error("PDF extractor called") } };
        try {
          await assetOperations.readAssetContent(
            { vaultPath: "/vault", path, maxFileBytes: 1000, maxImageOutputBytes: 1000, maxPdfRenderPages: 1, pdfExtractor },
            logger,
          );
          process.stdout.write("not refused");
        } catch (error) {
          const refused = error.message === "ENAMETOOLONG: name too long, '" + path + "'";
          process.stdout.write(refused ? "refused" : "other error: " + error.message.slice(0, 200));
        }
      `)

      expect(output).toBe("refused")
    },
    CHILD_DEADLINE_MS + 5_000,
  )
})

describe("readAssetContent — an unsafe PDF path", () => {
  const overLongPdfPath = `${"a".repeat(4096)}.pdf`

  it.each([
    {
      label: "an over-long PDF path",
      path: overLongPdfPath,
      message: `ENAMETOOLONG: name too long, '${overLongPdfPath}'`,
    },
    {
      label: "a traversal PDF path",
      path: "../secret.pdf",
      message: 'path traversal blocked: "../secret.pdf" escapes vault root',
    },
  ])("refuses $label without handing it to the extractor", async ({ path, message }) => {
    await expect(
      assetOperations.readAssetContent({ ...defaultParams, path }, logger),
    ).rejects.toThrow(new Error(message))

    expect(mockReadPdfText).not.toHaveBeenCalled()
  })
})

describe("readAssetContent — a trailing dot segment", () => {
  it.each([
    { label: 'a trailing "/."', path: "papers/report.pdf/." },
    { label: 'a trailing "\\."', path: "papers\\report.pdf\\." },
  ])("routes a PDF path with $label as a PDF, the file it opens", async ({ path }) => {
    const extractedResult = { kind: "text" as const, text: "Body.", path: "papers/report.pdf/." }
    mockReadPdfText.mockResolvedValue(extractedResult)

    const result = await assetOperations.readAssetContent({ ...defaultParams, path }, logger)

    expect(result).toEqual(extractedResult)
    expect(mockReadPdfText).toHaveBeenCalledTimes(1)
    expect(mockReadPdfText).toHaveBeenCalledWith(
      { path: "papers/report.pdf/.", startLine: undefined, limit: undefined },
      logger,
    )
    expect(mockedReadAsset).not.toHaveBeenCalled()
  })
})

// ── PDF page rendering (raw: true) ────────────────────────────

/** Builds a fake FittedImage result for page rendering tests. */
const buildFittedImage = (overrides?: {
  width?: number
  height?: number
  dataLength?: number
}) => ({
  data: Buffer.alloc(overrides?.dataLength ?? 9_600),
  mimeType: "image/jpeg",
  width: overrides?.width ?? 800,
  height: overrides?.height ?? 1036,
  originalWidth: 1224,
  originalHeight: 1584,
  recompressed: true,
})

describe("readAssetContent — PDF page rendering (raw: true)", () => {
  it("delegates to the extraction child with the image budget and never reads the PDF itself", async () => {
    const fitted = buildFittedImage()
    mockRenderPages.mockResolvedValue({
      pages: [{ pageNumber: 1, fitted, originalBytes: 10_000 }],
      title: "Visual Doc",
      totalPages: 3,
      fileBytes: 50_000,
      pageFailures: [],
    })

    const result = await assetOperations.readAssetContent(
      {
        ...defaultParams,
        path: "doc.pdf",
        raw: true,
        maxPdfRenderPages: 4,
        maxImageOutputBytes: 40_000,
      },
      logger,
    )

    expect(result).toEqual({
      kind: "pages",
      pages: [{ pageNumber: 1, fitted, originalBytes: 10_000 }],
      title: "Visual Doc",
      totalPages: 3,
      pagesRendered: 1,
      path: "doc.pdf",
    })
    expect(mockRenderPages).toHaveBeenCalledExactlyOnceWith(
      { path: "doc.pdf", maxImageOutputBytes: 40_000, maxPdfRenderPages: 4 },
      logger,
    )
    expect(mockedReadAsset).not.toHaveBeenCalled()
    expect(mockReadPdfText).not.toHaveBeenCalled()
  })

  it("logs a failed page with its page number, error and cause", async () => {
    const fitted = buildFittedImage()
    mockRenderPages.mockResolvedValue({
      pages: [{ pageNumber: 2, fitted, originalBytes: 5_000 }],
      title: undefined,
      totalPages: 2,
      fileBytes: 50_000,
      pageFailures: [
        {
          pageNumber: 1,
          error: "[Error]: could not decode image",
          cause: "[Error]: Input image exceeds pixel limit",
        },
      ],
    })
    const warnSpy = vi.spyOn(logger, "warn").mockImplementation(() => {})
    onTestFinished(() => warnSpy.mockRestore())

    const result = await assetOperations.readAssetContent(
      { ...defaultParams, path: "huge-page.pdf", raw: true },
      logger,
    )

    expect(result).toEqual({
      kind: "pages",
      pages: [{ pageNumber: 2, fitted, originalBytes: 5_000 }],
      title: undefined,
      totalPages: 2,
      pagesRendered: 1,
      path: "huge-page.pdf",
    })
    expect(warnSpy).toHaveBeenCalledExactlyOnceWith("pdf_page_render_failed", {
      page: 1,
      error: "[Error]: could not decode image",
      cause: "[Error]: Input image exceeds pixel limit",
    })
  })

  it("logs every page's failure before refusing a PDF where no page rendered", async () => {
    mockRenderPages.mockResolvedValue({
      pages: [],
      title: undefined,
      totalPages: 2,
      fileBytes: 50_000,
      pageFailures: [
        { pageNumber: 1, error: "[Error]: render failed" },
        { pageNumber: 2, error: "[Error]: render failed again" },
      ],
    })
    const warnSpy = vi.spyOn(logger, "warn").mockImplementation(() => {})
    onTestFinished(() => warnSpy.mockRestore())

    await expect(
      assetOperations.readAssetContent({ ...defaultParams, path: "broken.pdf", raw: true }, logger),
    ).rejects.toThrow(
      new Error(
        'PDF page rendering failed: "broken.pdf" exists (50000 bytes, 2 pages) but no pages could be rendered',
      ),
    )
    expect(warnSpy).toHaveBeenCalledTimes(2)
    expect(warnSpy).toHaveBeenNthCalledWith(1, "pdf_page_render_failed", {
      page: 1,
      error: "[Error]: render failed",
    })
    expect(warnSpy).toHaveBeenNthCalledWith(2, "pdf_page_render_failed", {
      page: 2,
      error: "[Error]: render failed again",
    })
  })

  it("refuses a PDF that has no pages", async () => {
    mockRenderPages.mockResolvedValue({
      pages: [],
      title: undefined,
      totalPages: 0,
      fileBytes: 321,
      pageFailures: [],
    })

    await expect(
      assetOperations.readAssetContent({ ...defaultParams, path: "empty.pdf", raw: true }, logger),
    ).rejects.toThrow(
      new Error('PDF page rendering failed: "empty.pdf" exists (321 bytes) but has 0 pages'),
    )
  })

  it("marks a render that stopped for time and logs the stop as info", async () => {
    const fitted = buildFittedImage()
    mockRenderPages.mockResolvedValue({
      pages: [{ pageNumber: 1, fitted, originalBytes: 7_000 }],
      title: undefined,
      totalPages: 5,
      fileBytes: 50_000,
      pageFailures: [],
      stop: { reason: "time", afterPage: 1 },
    })
    const infoSpy = vi.spyOn(logger, "info").mockImplementation(() => {})
    onTestFinished(() => infoSpy.mockRestore())

    const result = await assetOperations.readAssetContent(
      { ...defaultParams, path: "slow.pdf", raw: true },
      logger,
    )

    expect(result).toEqual({
      kind: "pages",
      pages: [{ pageNumber: 1, fitted, originalBytes: 7_000 }],
      title: undefined,
      totalPages: 5,
      pagesRendered: 1,
      path: "slow.pdf",
      stoppedEarly: true,
    })
    expect(infoSpy).toHaveBeenCalledExactlyOnceWith("pdf_page_render_stopped", {
      reason: "time",
      afterPage: 1,
      totalPages: 5,
    })
  })

  it("marks a render that stopped after a cleanup refusal and logs the stop as a warning", async () => {
    const fitted = buildFittedImage()
    mockRenderPages.mockResolvedValue({
      pages: [{ pageNumber: 1, fitted, originalBytes: 7_000 }],
      title: undefined,
      totalPages: 3,
      fileBytes: 50_000,
      pageFailures: [],
      stop: {
        reason: "cleanup",
        afterPage: 1,
        error: "[Error]: startCleanup: Page 1 is currently rendering.",
      },
    })
    const warnSpy = vi.spyOn(logger, "warn").mockImplementation(() => {})
    onTestFinished(() => warnSpy.mockRestore())

    const result = await assetOperations.readAssetContent(
      { ...defaultParams, path: "stuck.pdf", raw: true },
      logger,
    )

    expect(result).toEqual({
      kind: "pages",
      pages: [{ pageNumber: 1, fitted, originalBytes: 7_000 }],
      title: undefined,
      totalPages: 3,
      pagesRendered: 1,
      path: "stuck.pdf",
      stoppedEarly: true,
    })
    expect(warnSpy).toHaveBeenCalledExactlyOnceWith("pdf_page_render_stopped", {
      reason: "cleanup",
      afterPage: 1,
      error: "[Error]: startCleanup: Page 1 is currently rendering.",
      totalPages: 3,
    })
  })

  it("passes the extraction child's failure through unchanged", async () => {
    const failure = new Error(
      'PDF page rendering stopped: "bomb.pdf" could not be completed; split or re-export the PDF',
    )
    mockRenderPages.mockRejectedValue(failure)

    await expect(
      assetOperations.readAssetContent({ ...defaultParams, path: "bomb.pdf", raw: true }, logger),
    ).rejects.toBe(failure)
  })
})

describe("readAssetContent — images", () => {
  it("fits an image in the extraction child and never reads it itself", async () => {
    const fitted = buildFittedImage()
    mockFitImage.mockResolvedValue({ fitted, fileBytes: 14 })

    const result = await assetOperations.readAssetContent(
      { ...defaultParams, path: "Scans/receipt.png" },
      logger,
    )

    expect(result).toEqual({ kind: "image", fitted, originalBytes: 14, path: "Scans/receipt.png" })
    expect(mockFitImage).toHaveBeenCalledExactlyOnceWith(
      { path: "Scans/receipt.png", maxImageOutputBytes: defaultParams.maxImageOutputBytes },
      logger,
    )
    expect(mockedReadAsset).not.toHaveBeenCalled()
  })

  it("passes the extraction child's failure through unchanged", async () => {
    const failure = new Error(
      'image decoding stopped: "bomb.gif" could not be completed; provide a smaller copy of the image',
    )
    mockFitImage.mockRejectedValue(failure)

    await expect(
      assetOperations.readAssetContent({ ...defaultParams, path: "bomb.gif" }, logger),
    ).rejects.toBe(failure)
  })
})

describe("readAssetContent — UTF-8 text decoding", () => {
  /** Stubs readAsset with the given bytes, reporting the extension lowercased
   *  as readAsset does. */
  const stubReadAsset = (params: { buffer: Buffer; extension: string }): void => {
    mockedReadAsset.mockResolvedValue({
      buffer: params.buffer,
      bytes: params.buffer.length,
      extension: params.extension,
    })
  }

  /** `length` bytes of ASCII "a" with a NUL byte at `nulIndex`. */
  const buildBufferWithNulAt = (params: { length: number; nulIndex: number }): Buffer => {
    const buffer = Buffer.alloc(params.length, "a")
    buffer[params.nulIndex] = 0
    return buffer
  }

  it.each([
    {
      label: "an HTML page's source",
      path: "runbooks/restart.html",
      extension: ".html",
      source: '<!doctype html>\n<p class="step">Restart &mdash; then wait</p>\n',
    },
    {
      label: "a Python script",
      path: "scripts/report.py",
      extension: ".py",
      source: "def get_user_name():\n    return 'café'\n",
    },
    {
      label: "a PowerShell script",
      path: "scripts/Backup.ps1",
      extension: ".ps1",
      source: "Get-ChildItem -Path $Home | Out-Null\r\n",
    },
    {
      label: "a file with no extension",
      path: "scripts/Makefile",
      extension: "",
      source: "build:\n\tnpm run build\n",
    },
  ])("returns $label byte-exact as text", async ({ path, extension, source }) => {
    stubReadAsset({ buffer: Buffer.from(source, "utf8"), extension })

    const result = await assetOperations.readAssetContent({ ...defaultParams, path }, logger)

    expect(result).toEqual({ kind: "text", text: source, path })
  })

  it("pages a script by line like the dedicated text formats", async () => {
    stubReadAsset({ buffer: Buffer.from("one\ntwo\nthree\nfour\n", "utf8"), extension: ".sh" })

    const result = await assetOperations.readAssetContent(
      { ...defaultParams, path: "deploy.sh", startLine: 2, limit: 2 },
      logger,
    )

    expect(result).toEqual({
      kind: "text",
      text: "two\nthree",
      path: "deploy.sh",
      lineWindow: { startLine: 2, endLine: 3, totalLines: 4 },
    })
  })

  it("refuses a file with a NUL byte in its first 8,000 bytes, naming the readable types", async () => {
    stubReadAsset({
      buffer: buildBufferWithNulAt({ length: 9_000, nulIndex: 7_999 }),
      extension: ".mp3",
    })

    await expect(
      assetOperations.readAssetContent({ ...defaultParams, path: "audio/song.mp3" }, logger),
    ).rejects.toThrow(
      new Error(
        'unsupported file type ".mp3": "audio/song.mp3" exists (9000 bytes) and holds a NUL ' +
          "byte in its first 8,000 bytes (binary data or UTF-16 text). Readable types: images " +
          "(.png/.jpg/.jpeg/.gif/.webp), .canvas, .pdf, and UTF-8 text files",
      ),
    )
  })

  it("names a binary file with no extension as type (none)", async () => {
    stubReadAsset({ buffer: buildBufferWithNulAt({ length: 40, nulIndex: 0 }), extension: "" })

    await expect(
      assetOperations.readAssetContent({ ...defaultParams, path: "bin/firmware" }, logger),
    ).rejects.toThrow(
      new Error(
        'unsupported file type (none): "bin/firmware" exists (40 bytes) and holds a NUL ' +
          "byte in its first 8,000 bytes (binary data or UTF-16 text). Readable types: images " +
          "(.png/.jpg/.jpeg/.gif/.webp), .canvas, .pdf, and UTF-8 text files",
      ),
    )
  })

  it("reads an HTML page whose first NUL byte sits just past the first 8,000 bytes", async () => {
    const buffer = buildBufferWithNulAt({ length: 8_001, nulIndex: 8_000 })
    stubReadAsset({ buffer, extension: ".html" })

    const result = await assetOperations.readAssetContent(
      { ...defaultParams, path: "padded.html" },
      logger,
    )

    expect(result).toEqual({ kind: "text", text: buffer.toString("utf8"), path: "padded.html" })
  })

  it("refuses an HTML page that is not UTF-8", async () => {
    // 0xE9 is "é" in Latin-1 and never a complete UTF-8 sequence
    stubReadAsset({ buffer: Buffer.from([0x3c, 0x70, 0x3e, 0xe9]), extension: ".html" })

    await expect(
      assetOperations.readAssetContent({ ...defaultParams, path: "latin1.html" }, logger),
    ).rejects.toThrow(new Error('not valid UTF-8: "latin1.html" cannot be returned as text'))
  })

  it("refuses a CSV file that is not UTF-8", async () => {
    // 0xE9 is "é" in Latin-1 and never a complete UTF-8 sequence
    stubReadAsset({ buffer: Buffer.from([0x61, 0x2c, 0xe9, 0x0a]), extension: ".csv" })

    await expect(
      assetOperations.readAssetContent({ ...defaultParams, path: "latin1.csv" }, logger),
    ).rejects.toThrow(new Error('not valid UTF-8: "latin1.csv" cannot be returned as text'))
  })

  // The JSON stays parseable, so a decoder that substituted U+FFFD would return
  // the Canvas instead of refusing
  it.each([
    { label: "an outline read", raw: false },
    { label: "a raw read", raw: true },
  ])("refuses a Canvas that is not UTF-8 on $label", async ({ raw }) => {
    // 0xE9 is "é" in Latin-1 and never a complete UTF-8 sequence
    const buffer = Buffer.concat([
      Buffer.from('{"nodes":[{"id":"t1","type":"text","text":"caf', "utf8"),
      Buffer.from([0xe9]),
      Buffer.from('","x":0,"y":0,"width":200,"height":100}],"edges":[]}', "utf8"),
    ])
    stubReadAsset({ buffer, extension: ".canvas" })

    await expect(
      assetOperations.readAssetContent({ ...defaultParams, path: "latin1.canvas", raw }, logger),
    ).rejects.toThrow(new Error('not valid UTF-8: "latin1.canvas" cannot be returned as text'))
  })

  it("returns an SVG's source byte-exact, its whitespace and a NUL byte included", async () => {
    const buffer = Buffer.from('<svg>\n  <rect fill="\0"/>\n  <text>label</text>\n</svg>\n', "utf8")
    stubReadAsset({ buffer, extension: ".svg" })

    const result = await assetOperations.readAssetContent(
      { ...defaultParams, path: "Blog/diagram.svg" },
      logger,
    )

    expect(result).toEqual({
      kind: "text",
      text: buffer.toString("utf8"),
      path: "Blog/diagram.svg",
    })
  })

  it("refuses an SVG that is not UTF-8", async () => {
    // 0xE9 is "é" in Latin-1 and never a complete UTF-8 sequence
    const buffer = Buffer.concat([
      Buffer.from("<svg><text>caf"),
      Buffer.from([0xe9]),
      Buffer.from("</text></svg>"),
    ])
    stubReadAsset({ buffer, extension: ".svg" })

    await expect(
      assetOperations.readAssetContent({ ...defaultParams, path: "latin1.svg" }, logger),
    ).rejects.toThrow(new Error('not valid UTF-8: "latin1.svg" cannot be returned as text'))
  })

  it("keeps reading a log that opens with NUL bytes, since the dedicated text formats skip the NUL check", async () => {
    const buffer = Buffer.concat([Buffer.alloc(4), Buffer.from("boot ok\n", "utf8")])
    stubReadAsset({ buffer, extension: ".log" })

    const result = await assetOperations.readAssetContent(
      { ...defaultParams, path: "server.log" },
      logger,
    )

    expect(result).toEqual({ kind: "text", text: buffer.toString("utf8"), path: "server.log" })
  })
})

// The tool text promises a byte-exact read, so every decode path is pinned:
// text formats, a raw Canvas, and every other UTF-8 file
describe("readAssetContent — byte-order mark", () => {
  const BYTE_ORDER_MARK = Buffer.from([0xef, 0xbb, 0xbf])
  const BYTE_ORDER_MARK_TEXT = String.fromCodePoint(0xfeff)

  it.each([
    { label: "a CSV file", path: "exports/data.csv", extension: ".csv", source: "name,qty\n" },
    {
      label: "a Canvas read raw",
      path: "Boards/Roadmap.canvas",
      extension: ".canvas",
      source: '{"nodes":[],"edges":[]}',
      raw: true,
    },
    { label: "an HTML page", path: "pages/home.html", extension: ".html", source: "<p>hi</p>\n" },
    { label: "a script", path: "tools/sync.py", extension: ".py", source: "import os\n" },
    { label: "an other-kind file", path: "config/app.ini", extension: ".ini", source: "a=1\n" },
  ])(
    "keeps a leading byte-order mark on $label, returning every byte",
    async ({ path, extension, source, raw }) => {
      const buffer = Buffer.concat([BYTE_ORDER_MARK, Buffer.from(source)])
      mockedReadAsset.mockResolvedValue({ buffer, bytes: buffer.length, extension })

      const result = await assetOperations.readAssetContent({ ...defaultParams, path, raw }, logger)

      expect(result).toEqual({ kind: "text", text: `${BYTE_ORDER_MARK_TEXT}${source}`, path })
    },
  )

  it("returns the outline of a Canvas that starts with a byte-order mark", async () => {
    const canvasSource = JSON.stringify({
      nodes: [{ id: "t1", type: "text", text: "Launch plan", x: 0, y: 0, width: 200, height: 100 }],
      edges: [],
    })
    const buffer = Buffer.concat([BYTE_ORDER_MARK, Buffer.from(canvasSource)])
    mockedReadAsset.mockResolvedValue({ buffer, bytes: buffer.length, extension: ".canvas" })

    const result = await assetOperations.readAssetContent(
      { ...defaultParams, path: "Boards/Roadmap.canvas" },
      logger,
    )

    expect(result).toEqual({
      kind: "text",
      text: "# Canvas: 1 node, 0 edges\n\n[text]\nLaunch plan",
      path: "Boards/Roadmap.canvas",
    })
  })
})

// Each stub reports the extension lowercased, as readAsset does, while the path
// keeps the caller's uppercase extension
describe("readAssetContent — uppercase extensions", () => {
  it("returns the outline of a canvas whose extension is uppercase", async () => {
    const canvasSource = JSON.stringify({
      nodes: [{ id: "t1", type: "text", text: "Launch plan", x: 0, y: 0, width: 200, height: 100 }],
      edges: [],
    })
    mockedReadAsset.mockResolvedValue({
      buffer: Buffer.from(canvasSource, "utf8"),
      bytes: Buffer.byteLength(canvasSource, "utf8"),
      extension: ".canvas",
    })

    const result = await assetOperations.readAssetContent(
      { ...defaultParams, path: "Boards/Roadmap.CANVAS" },
      logger,
    )

    expect(result).toEqual({
      kind: "text",
      text: "# Canvas: 1 node, 0 edges\n\n[text]\nLaunch plan",
      path: "Boards/Roadmap.CANVAS",
    })
  })

  it("fits an image whose extension is uppercase to the image budget", async () => {
    const fitted = buildFittedImage()
    mockFitImage.mockResolvedValue({ fitted, fileBytes: 14 })

    const result = await assetOperations.readAssetContent(
      { ...defaultParams, path: "Scans/Receipt.PNG" },
      logger,
    )

    expect(result).toEqual({
      kind: "image",
      fitted,
      originalBytes: 14,
      path: "Scans/Receipt.PNG",
    })
    expect(mockFitImage).toHaveBeenCalledExactlyOnceWith(
      { path: "Scans/Receipt.PNG", maxImageOutputBytes: defaultParams.maxImageOutputBytes },
      logger,
    )
  })
})

describe("readAssetContent — line paging", () => {
  /** Stubs readAsset with a UTF-8 text file of the given extension. */
  const stubReadAsset = (content: string, extension: string): void => {
    mockedReadAsset.mockResolvedValue({
      buffer: Buffer.from(content, "utf8"),
      bytes: Buffer.byteLength(content, "utf8"),
      extension,
    })
  }

  it("pages a text file to the requested window with 1-based metadata", async () => {
    stubReadAsset("line1\nline2\nline3\nline4\nline5\n", ".csv")

    const result = await assetOperations.readAssetContent(
      { ...defaultParams, path: "data.csv", startLine: 2, limit: 2 },
      logger,
    )

    expect(result).toEqual({
      kind: "text",
      text: "line2\nline3",
      path: "data.csv",
      lineWindow: { startLine: 2, endLine: 3, totalLines: 5 },
    })
  })

  it("returns the remaining lines when limit is omitted", async () => {
    stubReadAsset("line1\nline2\nline3\nline4\nline5\n", ".log")

    const result = await assetOperations.readAssetContent(
      { ...defaultParams, path: "server.log", startLine: 4 },
      logger,
    )

    expect(result).toEqual({
      kind: "text",
      text: "line4\nline5",
      path: "server.log",
      lineWindow: { startLine: 4, endLine: 5, totalLines: 5 },
    })
  })

  it("returns the first lines when the start line is omitted", async () => {
    stubReadAsset("line1\nline2\nline3\nline4\nline5\n", ".txt")

    const result = await assetOperations.readAssetContent(
      { ...defaultParams, path: "notes.txt", limit: 2 },
      logger,
    )

    expect(result).toEqual({
      kind: "text",
      text: "line1\nline2",
      path: "notes.txt",
      lineWindow: { startLine: 1, endLine: 2, totalLines: 5 },
    })
  })

  it("returns LF-joined lines for a CRLF file", async () => {
    stubReadAsset("alpha\r\nbeta\r\ngamma\r\n", ".csv")

    const result = await assetOperations.readAssetContent(
      { ...defaultParams, path: "windows.csv", startLine: 1, limit: 3 },
      logger,
    )

    expect(result).toEqual({
      kind: "text",
      text: "alpha\nbeta\ngamma",
      path: "windows.csv",
      lineWindow: { startLine: 1, endLine: 3, totalLines: 3 },
    })
  })

  it("does not count a trailing newline's empty final line", async () => {
    stubReadAsset("alpha\nbeta\n", ".txt")

    const result = await assetOperations.readAssetContent(
      { ...defaultParams, path: "trailing.txt", startLine: 1 },
      logger,
    )

    expect(result).toEqual({
      kind: "text",
      text: "alpha\nbeta",
      path: "trailing.txt",
      lineWindow: { startLine: 1, endLine: 2, totalLines: 2 },
    })
  })

  it("counts lines correctly for a file without a trailing newline", async () => {
    stubReadAsset("line1\nline2\nline3", ".csv")

    const result = await assetOperations.readAssetContent(
      { ...defaultParams, path: "no-trailing.csv", startLine: 2, limit: 2 },
      logger,
    )

    expect(result).toEqual({
      kind: "text",
      text: "line2\nline3",
      path: "no-trailing.csv",
      lineWindow: { startLine: 2, endLine: 3, totalLines: 3 },
    })
  })

  it("returns a zero-line window for an empty file", async () => {
    stubReadAsset("", ".csv")

    const result = await assetOperations.readAssetContent(
      { ...defaultParams, path: "empty.csv", startLine: 1 },
      logger,
    )

    expect(result).toEqual({
      kind: "text",
      text: "",
      path: "empty.csv",
      lineWindow: { startLine: 1, endLine: 0, totalLines: 0 },
    })
  })

  it("returns the empty window for a start line past an empty file", async () => {
    stubReadAsset("", ".log")

    const result = await assetOperations.readAssetContent(
      { ...defaultParams, path: "empty.log", startLine: 50 },
      logger,
    )

    // The window covers [startLine, endLine] and is empty when
    // endLine < startLine — an empty rendition has nothing to overshoot.
    expect(result).toEqual({
      kind: "text",
      text: "",
      path: "empty.log",
      lineWindow: { startLine: 50, endLine: 49, totalLines: 0 },
    })
  })

  it("rejects a start line below 1 instead of slicing from the end", async () => {
    stubReadAsset("alpha\nbeta\ngamma\n", ".csv")

    await expect(
      assetOperations.readAssetContent(
        { ...defaultParams, path: "data.csv", startLine: 0 },
        logger,
      ),
    ).rejects.toThrow(
      new Error('invalid line range: "data.csv" needs a start line and limit of at least 1'),
    )
  })

  it("rejects a limit below 1", async () => {
    stubReadAsset("alpha\nbeta\ngamma\n", ".csv")

    await expect(
      assetOperations.readAssetContent({ ...defaultParams, path: "data.csv", limit: 0 }, logger),
    ).rejects.toThrow(
      new Error('invalid line range: "data.csv" needs a start line and limit of at least 1'),
    )
  })

  it("rejects a start line past the end stating the total line count", async () => {
    stubReadAsset("alpha\nbeta\ngamma\n", ".csv")

    await expect(
      assetOperations.readAssetContent(
        { ...defaultParams, path: "data.csv", startLine: 4 },
        logger,
      ),
    ).rejects.toThrow(new Error('start line past the end: "data.csv" renders to 3 lines'))
  })

  it("rejects a paged window that still exceeds the output cap", async () => {
    const oversizedLine = "x".repeat(102_401)
    stubReadAsset(`${oversizedLine}\nshort line\n`, ".log")

    await expect(
      assetOperations.readAssetContent(
        { ...defaultParams, path: "big.log", startLine: 1, limit: 1 },
        logger,
      ),
    ).rejects.toThrow(
      new Error(
        'text output too large: "big.log" lines 1–1 render to 102401 bytes ' + "(cap 102400 bytes)",
      ),
    )
  })

  it("pages the raw canvas source", async () => {
    stubReadAsset('{\n  "nodes": [],\n  "edges": []\n}', ".canvas")

    const result = await assetOperations.readAssetContent(
      {
        ...defaultParams,
        path: "Boards/Roadmap.canvas",
        raw: true,
        startLine: 2,
        limit: 2,
      },
      logger,
    )

    expect(result).toEqual({
      kind: "text",
      text: '  "nodes": [],\n  "edges": []',
      path: "Boards/Roadmap.canvas",
      lineWindow: { startLine: 2, endLine: 3, totalLines: 4 },
    })
  })

  it.each([
    { label: "a start line", lineWindow: { startLine: 1 } },
    { label: "a line limit", lineWindow: { limit: 1 } },
  ])(
    "rejects $label combined with raw PDF page rendering before the file is read",
    async ({ lineWindow }) => {
      // The file is missing, so the refusal is the only error that can come back first
      mockRenderPages.mockRejectedValue(new Error('file not found: "doc.pdf"'))

      await expect(
        assetOperations.readAssetContent(
          { ...defaultParams, path: "doc.pdf", raw: true, ...lineWindow },
          logger,
        ),
      ).rejects.toThrow(
        new Error(
          'line range is not available for rendered PDF pages: "doc.pdf" ' +
            "delivers page images, not text",
        ),
      )
      expect(mockRenderPages).not.toHaveBeenCalled()
      expect(mockedReadAsset).not.toHaveBeenCalled()
    },
  )

  it("rejects paging for an image before the file is read", async () => {
    mockFitImage.mockRejectedValue(new Error('file not found: "pic.png"'))

    await expect(
      assetOperations.readAssetContent({ ...defaultParams, path: "pic.png", limit: 10 }, logger),
    ).rejects.toThrow(
      new Error(
        'line range is not available for images: "pic.png" is binary — ' +
          "its image block is the delivered form",
      ),
    )
    expect(mockFitImage).not.toHaveBeenCalled()
    expect(mockedReadAsset).not.toHaveBeenCalled()
  })

  it("rejects raw for an image before the file is read", async () => {
    mockFitImage.mockRejectedValue(new Error('file not found: "pic.png"'))

    await expect(
      assetOperations.readAssetContent({ ...defaultParams, path: "pic.png", raw: true }, logger),
    ).rejects.toThrow(
      new Error(
        'raw source is not available for images: "pic.png" is binary — ' +
          "its image block is the delivered form",
      ),
    )
    expect(mockFitImage).not.toHaveBeenCalled()
    expect(mockedReadAsset).not.toHaveBeenCalled()
  })
})

describe("buildAssetListing", () => {
  /**
   * Counting 10,000 distinct extensions in place takes about 12 ms of CPU time
   * on a development machine, and a fold that copies the counts for each file
   * took over 10 seconds. This ceiling sits far from both, and main-thread CPU
   * time leaves out the time other test workers hold the CPU.
   */
  const DISTINCT_EXTENSION_COUNT_CEILING_MS = 1_000

  it("counts quickly when every file has an extension of its own", async () => {
    // Dated backups give each file its own extension
    const fileCount = 10_000
    const assetPaths = Array.from({ length: fileCount }, (_, index) => `backups/vault.${index}`)
    mockedListAssets.mockResolvedValue(assetPaths)
    mockedStatAssets.mockResolvedValue([{ path: "backups/vault.0", bytes: 10 }])

    const startedAt = process.threadCpuUsage()
    const listing = await assetOperations.buildAssetListing(
      { vaultPath: "/vault", limit: 1 },
      logger,
    )
    const { user, system } = process.threadCpuUsage(startedAt)

    const expectedCounts = Object.fromEntries(
      assetPaths.map((_, index) => [`.${index}`, 1] as const),
    )
    expect(listing).toEqual({
      assets: [{ path: "backups/vault.0", extension: ".0", bytes: 10 }],
      extensionCounts: expectedCounts,
      total: fileCount,
      truncated: true,
    })
    expect((user + system) / 1000).toBeLessThan(DISTINCT_EXTENSION_COUNT_CEILING_MS)
  })

  describe("with a glob", () => {
    /** A vault whose files test the glob, the extension filter and the folder
     *  each on its own: a .jpg the extension filter drops, a .png the glob
     *  drops, a nested file "*" stops at, and a match outside the folder. */
    const makeGlobVault = async (): Promise<string> => {
      const vaultPath = await makeTempVault()
      const filePaths = [
        "attachments/Pasted image 1.png",
        "attachments/Pasted image 2.png",
        "attachments/Pasted image 3.jpg",
        "attachments/diagram.png",
        "attachments/sub/Pasted image 4.png",
        "other/Pasted image 5.png",
      ]
      for (const filePath of filePaths) {
        await mkdir(join(vaultPath, dirname(filePath)), { recursive: true })
        await writeFile(join(vaultPath, filePath), "1234")
      }
      return vaultPath
    }

    it("keeps files matching both the extensions and the glob, and counts only those", async () => {
      const vaultPath = await makeGlobVault()

      const listing = await assetOperations.buildAssetListing(
        {
          vaultPath,
          folder: "attachments",
          extensions: [".png"],
          glob: "Pasted image *",
          limit: 1,
        },
        logger,
      )

      expect(listing).toEqual({
        assets: [{ path: "attachments/Pasted image 1.png", extension: ".png", bytes: 4 }],
        extensionCounts: { ".png": 2 },
        total: 2,
        truncated: true,
      })
    })

    it("matches the glob against the same paths when the folder is spelled with a trailing slash or ./", async () => {
      const vaultPath = await makeGlobVault()

      const listPaths = async (folder: string): Promise<string[]> => {
        const listing = await assetOperations.buildAssetListing(
          { vaultPath, folder, glob: "Pasted image *", limit: 10 },
          logger,
        )
        return listing.assets.map((asset) => asset.path)
      }

      const expectedPaths = [
        "attachments/Pasted image 1.png",
        "attachments/Pasted image 2.png",
        "attachments/Pasted image 3.jpg",
      ]
      expect(await listPaths("attachments")).toEqual(expectedPaths)
      expect(await listPaths("attachments/")).toEqual(expectedPaths)
      expect(await listPaths("./attachments")).toEqual(expectedPaths)
    })

    it("matches the glob inside the folder a backslash spelling names", async () => {
      const vaultPath = await makeGlobVault()

      const listing = await assetOperations.buildAssetListing(
        { vaultPath, folder: "attachments\\sub", glob: "Pasted image *", limit: 10 },
        logger,
      )

      expect(listing.assets.map((asset) => asset.path)).toEqual([
        "attachments/sub/Pasted image 4.png",
      ])
    })

    it("matches the glob against vault-relative paths when no folder is given", async () => {
      const vaultPath = await makeGlobVault()

      const listing = await assetOperations.buildAssetListing(
        { vaultPath, glob: "**/Pasted image *.png", limit: 10 },
        logger,
      )

      expect(listing.assets.map((asset) => asset.path)).toEqual([
        "attachments/Pasted image 1.png",
        "attachments/Pasted image 2.png",
        "attachments/sub/Pasted image 4.png",
        "other/Pasted image 5.png",
      ])
    })

    it("keeps a single-star glob within one folder level", async () => {
      const vaultPath = await makeGlobVault()

      const listing = await assetOperations.buildAssetListing(
        { vaultPath, folder: "attachments", glob: "*.png", limit: 10 },
        logger,
      )

      expect(listing.assets.map((asset) => asset.path)).toEqual([
        "attachments/Pasted image 1.png",
        "attachments/Pasted image 2.png",
        "attachments/diagram.png",
      ])
    })

    it("matches case-sensitively, so a lowercase glob finds nothing", async () => {
      const vaultPath = await makeGlobVault()

      const listPaths = async (glob: string): Promise<string[]> => {
        const listing = await assetOperations.buildAssetListing(
          { vaultPath, folder: "attachments", glob, limit: 10 },
          logger,
        )
        return listing.assets.map((asset) => asset.path)
      }

      expect(await listPaths("pasted image *")).toEqual([])
      // The same glob in the files' own case matches, so the empty result
      // above comes from the case difference alone
      expect(await listPaths("Pasted image *")).toEqual([
        "attachments/Pasted image 1.png",
        "attachments/Pasted image 2.png",
        "attachments/Pasted image 3.jpg",
      ])
    })
  })
})

// ── writeAssetContent ─────────────────────────────────────────────

const actualVaultFilesystem =
  await vi.importActual<typeof import("../vault-filesystem.js")>("../vault-filesystem.js")
const mockedAtomicCreateFile = vi.mocked(atomicCreateFile)
const actualFs =
  await vi.importActual<typeof import("../../../utils/fs.js")>("../../../utils/fs.js")
const mockedReadFileBytePrefixOrNull = vi.mocked(readFileBytePrefixOrNull)
const mockedStatOrNull = vi.mocked(statOrNull)

const makeTempVault = (): Promise<string> => createTempVault("asset-write-test-")

/** Bytes that hold a NUL inside the read side's 8,000-byte binary window. */
const BINARY_BYTES = Buffer.from([0x89, 0x50, 0x00, 0x01, 0x02])

const writeDefaults = { overwrite: false, windowsBindMount: false }

/** The message an operation rejects with, or null when it succeeds. */
const findRejectionMessage = async (operation: Promise<unknown>): Promise<string | null> => {
  try {
    await operation
    return null
  } catch (error) {
    return String(error)
  }
}

describe("writeAssetContent — creating", () => {
  it("refuses creating a file while another write to the same path is in flight, creating nothing", async () => {
    const vaultPath = await makeTempVault()
    const { promise: inFlightWrite, resolve: finishInFlightWrite } =
      Promise.withResolvers<undefined>()
    const heldLock = withExclusiveFileLock(
      join(vaultPath, "Boards/new.canvas"),
      () => inFlightWrite,
    )
    onTestFinished(async () => {
      finishInFlightWrite(undefined)
      await heldLock
    })

    await expect(
      assetOperations.writeAssetContent(
        { ...writeDefaults, vaultPath, path: "Boards/new.canvas", content: "{}" },
        logger,
      ),
    ).rejects.toThrow(new Error("concurrent write in progress"))
    expect(await readdir(vaultPath)).toEqual([])
  })

  it("creates a file with the exact content, making its parent folders", async () => {
    const vaultPath = await makeTempVault()
    const content = '{"nodes":[],"edges":[]}'

    await assetOperations.writeAssetContent(
      { ...writeDefaults, vaultPath, path: "Boards/Q4/plan.canvas", content },
      logger,
    )

    expect(await readFile(join(vaultPath, "Boards/Q4/plan.canvas"), "utf8")).toBe(content)
  })

  it("keeps a byte-order mark and CRLF line endings byte for byte", async () => {
    const vaultPath = await makeTempVault()
    const content = `${String.fromCodePoint(0xfeff)}views:\r\n  - type: table\r\n`

    await assetOperations.writeAssetContent(
      { ...writeDefaults, vaultPath, path: "Bases/books.base", content },
      logger,
    )

    expect(await readFile(join(vaultPath, "Bases/books.base"))).toEqual(
      Buffer.from(content, "utf8"),
    )
  })

  it("refuses an existing file without overwrite and leaves it unchanged", async () => {
    const vaultPath = await makeTempVault()
    await writeFile(join(vaultPath, "notes.txt"), "original", "utf8")

    await expect(
      assetOperations.writeAssetContent(
        { ...writeDefaults, vaultPath, path: "notes.txt", content: "replacement" },
        logger,
      ),
    ).rejects.toThrow(new Error('file already exists: "notes.txt"'))
    expect(await readFile(join(vaultPath, "notes.txt"), "utf8")).toBe("original")
  })

  it.each([
    {
      label: "a create with hard links",
      overwrite: false,
      windowsBindMount: false,
      hardLinksSupported: true,
    },
    {
      label: "a create on a Windows bind mount",
      overwrite: false,
      windowsBindMount: true,
      hardLinksSupported: false,
    },
    {
      label: "an overwrite of a path that was missing",
      overwrite: true,
      windowsBindMount: false,
      hardLinksSupported: true,
    },
  ])(
    "never replaces a file that appears after the existence check ($label)",
    async ({ overwrite, windowsBindMount, hardLinksSupported }) => {
      const vaultPath = await makeTempVault()
      const filePath = join(vaultPath, "plan.canvas")
      // Stands in for Obsidian Sync writing the same path between the check and the save
      mockedAtomicCreateFile.mockImplementationOnce(async (params, saveLogger) => {
        await writeFile(filePath, "from sync", "utf8")
        return actualVaultFilesystem.atomicCreateFile(params, saveLogger)
      })

      await expect(
        assetOperations.writeAssetContent(
          { vaultPath, path: "plan.canvas", content: "{}", overwrite, windowsBindMount },
          logger,
        ),
      ).rejects.toThrow(new Error('file already exists: "plan.canvas"'))
      expect(await readFile(filePath, "utf8")).toBe("from sync")
      expect(await readdir(vaultPath)).toEqual(["plan.canvas"])
      // The save turns hard links off exactly on a Windows bind mount
      expect(mockedAtomicCreateFile).toHaveBeenCalledTimes(1)
      expect(mockedAtomicCreateFile).toHaveBeenCalledWith(
        { filePath, content: "{}", hardLinksSupported, changeRecorder: unrecordedChanges },
        logger,
      )
    },
  )

  it("creates a missing file when overwrite is set", async () => {
    const vaultPath = await makeTempVault()

    await assetOperations.writeAssetContent(
      { ...writeDefaults, vaultPath, path: "Scratch/new.json", content: "[]", overwrite: true },
      logger,
    )

    expect(await readFile(join(vaultPath, "Scratch/new.json"), "utf8")).toBe("[]")
  })

  it("refuses a folder at the path", async () => {
    const vaultPath = await makeTempVault()
    await mkdir(join(vaultPath, "exports.json"))

    await expect(
      assetOperations.writeAssetContent(
        { ...writeDefaults, vaultPath, path: "exports.json", content: "{}", overwrite: true },
        logger,
      ),
    ).rejects.toThrow(new Error('cannot write file "exports.json": that path is not a file'))
  })

  it.each([
    { label: "a create", overwrite: false },
    { label: "an overwrite", overwrite: true },
  ])(
    "refuses a broken symlink at the path and leaves it in place ($label)",
    async ({ overwrite }) => {
      const vaultPath = await makeTempVault()
      const missingTarget = join(vaultPath, "missing.json")
      await symlink(missingTarget, join(vaultPath, "broken.json"))

      await expect(
        assetOperations.writeAssetContent(
          { ...writeDefaults, vaultPath, path: "broken.json", content: "{}", overwrite },
          logger,
        ),
      ).rejects.toThrow(new Error('cannot write file "broken.json": that path is not a file'))
      expect(await readlink(join(vaultPath, "broken.json"))).toBe(missingTarget)
      expect(await readdir(vaultPath)).toEqual(["broken.json"])
    },
  )

  it("refuses a file that appears between the existence check and the link check as existing", async () => {
    const vaultPath = await makeTempVault()
    await writeFile(join(vaultPath, "plan.json"), "from sync", "utf8")
    // Stands in for Obsidian Sync writing the path just after the existence check missed it
    mockedStatOrNull.mockResolvedValueOnce(null)

    await expect(
      assetOperations.writeAssetContent(
        { ...writeDefaults, vaultPath, path: "plan.json", content: "{}", overwrite: true },
        logger,
      ),
    ).rejects.toThrow(new Error('file already exists: "plan.json"'))
    expect(await readFile(join(vaultPath, "plan.json"), "utf8")).toBe("from sync")
    expect(await readdir(vaultPath)).toEqual(["plan.json"])
    expect(mockedStatOrNull).toHaveBeenCalledTimes(1)
    expect(mockedStatOrNull).toHaveBeenCalledWith(join(vaultPath, "plan.json"))
  })

  it("refuses a symlink to a folder and leaves the link in place", async () => {
    const vaultPath = await makeTempVault()
    await mkdir(join(vaultPath, "real-folder"))
    await symlink(join(vaultPath, "real-folder"), join(vaultPath, "linked.json"))

    await expect(
      assetOperations.writeAssetContent(
        { ...writeDefaults, vaultPath, path: "linked.json", content: "{}", overwrite: true },
        logger,
      ),
    ).rejects.toThrow(new Error('cannot write file "linked.json": that path is not a file'))
    expect(await readlink(join(vaultPath, "linked.json"))).toBe(join(vaultPath, "real-folder"))
  })
})

describe("writeAssetContent — refusals before any file is written", () => {
  it("refuses a file write through a link to the data folder", async () => {
    const root = await createTempVault("linked-file-write-")
    const vaultPath = join(root, "vault")
    const data = join(root, "data")
    await mkdir(vaultPath)
    await mkdir(data)
    await writeFile(join(data, "state.txt"), "server state")
    await symlink(data, join(vaultPath, "linked"))
    vi.stubEnv("INDEX_DB_PATH", join(data, "index.db"))
    onTestFinished(() => {
      vi.unstubAllEnvs()
    })
    await expect(
      assetOperations.writeAssetContent(
        {
          vaultPath,
          path: "linked/state.txt",
          content: "replacement",
          overwrite: true,
          windowsBindMount: false,
        },
        logger,
      ),
    ).rejects.toThrow(
      new Error(
        'path traversal blocked: "linked/state.txt" follows a link to the server\'s own files',
      ),
    )
    expect(await readFile(join(data, "state.txt"), "utf8")).toBe("server state")
  })

  it.each([
    {
      label: "a markdown note",
      path: "Projects/plan.md",
      content: "# Plan",
      message: 'not a file: "Projects/plan.md" is a markdown note',
    },
    {
      label: "a markdown note named in another letter case",
      path: "Projects/Plan.MD",
      content: "# Plan",
      message: 'not a file: "Projects/Plan.MD" is a markdown note',
    },
    {
      label: "a markdown note named with a trailing slash",
      path: "Projects/plan.md/",
      content: "# Plan",
      message: 'not a file: "Projects/plan.md/" is a markdown note',
    },
    {
      label: "a markdown note named with a trailing backslash",
      path: "Projects/plan.md\\",
      content: "# Plan",
      message: 'not a file: "Projects/plan.md\\" is a markdown note',
    },
    {
      label: 'text sent for an image named with a trailing "/."',
      path: "attachments/diagram.png/.",
      content: "<svg/>",
      message: 'content for "attachments/diagram.png/." is not valid base64',
    },
    {
      label: 'a canvas named with a trailing "/." that is not an object',
      path: "Boards/plan.canvas/.",
      content: "[]",
      message: "invalid .canvas JSON: the top level must be an object",
    },
    {
      label: "text sent for an image",
      path: "attachments/diagram.png",
      content: "<svg/>",
      message: 'content for "attachments/diagram.png" is not valid base64',
    },
    {
      label: "text that decodes as base64 sent for a PDF",
      path: "papers/report.PDF",
      content: "text",
      message: 'content for "papers/report.PDF" is not a PDF file',
    },
    {
      label: "content with a control character",
      path: "notes/todo.txt",
      content: "a\u0007b",
      message:
        "content contains a control character (U+0007 at position 1) — control characters other than tab, LF, and CR are not allowed",
    },
    {
      label: "a canvas that is not an object",
      path: "Boards/plan.canvas",
      content: "[]",
      message: "invalid .canvas JSON: the top level must be an object",
    },
  ])("refuses $label", async ({ path, content, message }) => {
    const vaultPath = await makeTempVault()

    await expect(
      assetOperations.writeAssetContent({ ...writeDefaults, vaultPath, path, content }, logger),
    ).rejects.toThrow(new Error(message))
    expect(await readdir(vaultPath)).toEqual([])
  })

  it("refuses a hidden path before checking the content", async () => {
    const vaultPath = await makeTempVault()

    await expect(
      assetOperations.writeAssetContent(
        { ...writeDefaults, vaultPath, path: ".obsidian/app.json", content: "not json" },
        logger,
      ),
    ).rejects.toThrow(
      new Error('hidden path blocked: ".obsidian/app.json" targets a hidden file or folder'),
    )
    expect(await readdir(vaultPath)).toEqual([])
  })

  it.skipIf(tempDiskIgnoresLetterCase).each([
    { label: "without overwrite", overwrite: false },
    { label: "with overwrite", overwrite: true },
  ])("refuses a second spelling of an existing file $label", async ({ overwrite }) => {
    const vaultPath = await makeTempVault()
    await writeFile(join(vaultPath, "Data.csv"), "first\n", "utf8")

    await expect(
      assetOperations.writeAssetContent(
        { ...writeDefaults, vaultPath, path: "data.csv", content: "second\n", overwrite },
        logger,
      ),
    ).rejects.toThrow(
      new Error(
        'EEXIST: a device that ignores letter case can\'t keep "data.csv" apart from the existing "Data.csv"; use that spelling, or a name that differs in more than letter case',
      ),
    )
    expect(await readdir(vaultPath)).toEqual(["Data.csv"])
    expect(await readFile(join(vaultPath, "Data.csv"), "utf8")).toBe("first\n")
  })

  it("refuses a new name holding a colon and creates no folder", async () => {
    const vaultPath = await makeTempVault()

    await expect(
      assetOperations.writeAssetContent(
        { ...writeDefaults, vaultPath, path: "exports/run 10:30.json", content: "{}" },
        logger,
      ),
    ).rejects.toThrow(new Error(colonNameMessage("exports/run 10:30.json")))
    expect(await readdir(vaultPath)).toEqual([])
  })

  it("replaces an existing file whose name holds a colon and a pipe, with no advisory", async () => {
    const vaultPath = await makeTempVault()
    await writeFile(join(vaultPath, "run 10:30 | a.csv"), "first\n", "utf8")

    const result = await assetOperations.writeAssetContent(
      {
        ...writeDefaults,
        vaultPath,
        path: "run 10:30 | a.csv",
        content: "second\n",
        overwrite: true,
      },
      logger,
    )

    expect(result).toEqual({ kind: "text", advisories: [] })
    expect(await readFile(join(vaultPath, "run 10:30 | a.csv"), "utf8")).toBe("second\n")
  })

  it("reports what a new name's character limits", async () => {
    const vaultPath = await makeTempVault()

    const result = await assetOperations.writeAssetContent(
      { ...writeDefaults, vaultPath, path: "C#/build.log", content: "ok\n" },
      logger,
    )

    expect(result).toEqual({
      kind: "text",
      advisories: [linkAdvisory({ quotedCharacter: '"#"', addedPath: "C#/build.log" })],
    })
    expect(await readFile(join(vaultPath, "C#/build.log"), "utf8")).toBe("ok\n")
  })
})

// A small noise image, so a cut at half its length lands inside pixel data
const pngBytes = await sharp({
  create: {
    width: 24,
    height: 16,
    channels: 3,
    background: { r: 40, g: 120, b: 200 },
    noise: { type: "gaussian", mean: 128, sigma: 40 },
  },
})
  .png()
  .toBuffer()
const jpegBytes = await sharp(pngBytes).jpeg().toBuffer()
const pdfBytes = Buffer.from(MINIMAL_PDF_TEXT, "latin1")

const sha256Of = (bytes: Uint8Array): string => createHash("sha256").update(bytes).digest("hex")

describe("writeAssetContent — images and PDFs", () => {
  it.each([
    { label: "a PNG", path: "attachments/chart.png", bytes: pngBytes },
    { label: "a JPEG with the .jpeg extension", path: "attachments/photo.jpeg", bytes: jpegBytes },
    { label: "a PDF", path: "papers/report.pdf", bytes: pdfBytes },
  ])(
    "saves $label from base64 byte for byte and reports its size and SHA-256",
    async ({ path, bytes }) => {
      const vaultPath = await makeTempVault()

      const result = await assetOperations.writeAssetContent(
        { ...writeDefaults, vaultPath, path, content: bytes.toString("base64") },
        logger,
      )

      expect(result).toEqual({
        kind: "binary",
        bytes: bytes.length,
        sha256: sha256Of(bytes),
        advisories: [],
      })
      expect(await readFile(join(vaultPath, path))).toEqual(bytes)
    },
  )

  it("accepts base64 with line breaks inside a group of four", async () => {
    const vaultPath = await makeTempVault()
    const breakEveryFiveCharacters = pngBytes.toString("base64").replace(/(.{5})/g, "$1\n")

    await assetOperations.writeAssetContent(
      { ...writeDefaults, vaultPath, path: "chart.png", content: breakEveryFiveCharacters },
      logger,
    )

    expect(await readFile(join(vaultPath, "chart.png"))).toEqual(pngBytes)
  })

  it("accepts a data: URL prefix and base64 wrapped at 76 columns", async () => {
    const vaultPath = await makeTempVault()
    const wrappedBase64 = pngBytes.toString("base64").replace(/(.{76})/g, "$1\n")

    await assetOperations.writeAssetContent(
      {
        ...writeDefaults,
        vaultPath,
        path: "chart.png",
        content: `data:image/png;base64,${wrappedBase64}`,
      },
      logger,
    )

    expect(await readFile(join(vaultPath, "chart.png"))).toEqual(pngBytes)
  })

  it("replaces an existing image with overwrite", async () => {
    const vaultPath = await makeTempVault()
    await writeFile(join(vaultPath, "chart.jpg"), jpegBytes)
    const replacement = await sharp(pngBytes).jpeg({ quality: 40 }).toBuffer()

    await assetOperations.writeAssetContent(
      {
        ...writeDefaults,
        vaultPath,
        path: "chart.jpg",
        content: replacement.toString("base64"),
        overwrite: true,
      },
      logger,
    )

    expect(await readFile(join(vaultPath, "chart.jpg"))).toEqual(replacement)
  })

  it.each(
    [...getExtensionsOfKind("image"), ...getExtensionsOfKind("pdf")].map((extension) => ({
      extension,
    })),
  )(
    "takes base64 content at a $extension path, which the read side files as an image or PDF",
    async ({ extension }) => {
      const vaultPath = await makeTempVault()
      const path = `attachments/file${extension}`

      await expect(
        assetOperations.writeAssetContent(
          { ...writeDefaults, vaultPath, path, content: "<svg/>" },
          logger,
        ),
      ).rejects.toThrow(new Error(`content for "${path}" is not valid base64`))
    },
  )

  it("saves base64-looking content for a text file as the text itself", async () => {
    const vaultPath = await makeTempVault()
    const content = pngBytes.toString("base64")

    const result = await assetOperations.writeAssetContent(
      { ...writeDefaults, vaultPath, path: "notes/encoded.txt", content },
      logger,
    )

    expect(result).toEqual({ kind: "text", advisories: [] })
    expect(await readFile(join(vaultPath, "notes/encoded.txt"), "utf8")).toBe(content)
  })

  it.each([
    {
      label: "base64 with a character outside the alphabet",
      path: "chart.png",
      content: `${pngBytes.toString("base64").slice(0, 40)}*${pngBytes.toString("base64").slice(40)}`,
      message: 'content for "chart.png" is not valid base64',
    },
    {
      label: "base64 missing its padding",
      path: "report.pdf",
      content: pdfBytes.toString("base64").replace(/=+$/, ""),
      message: 'content for "report.pdf" is not valid base64',
    },
    {
      label: "a JPEG sent for a .png path",
      path: "chart.png",
      content: jpegBytes.toString("base64"),
      message: 'content for "chart.png" is not a PNG file: it is a JPEG file',
    },
    {
      label: "an HTML error page sent for an image",
      path: "chart.webp",
      content: Buffer.from("<!doctype html><title>404</title>").toString("base64"),
      message: 'content for "chart.webp" is not a WebP file',
    },
    {
      label: "a PNG cut off halfway",
      path: "chart.png",
      content: pngBytes.subarray(0, Math.floor(pngBytes.length / 2)).toString("base64"),
      message: '"chart.png" ends early: the PNG data stops before its end',
    },
    {
      label: "a PDF missing its end marker",
      path: "report.pdf",
      content: pdfBytes.subarray(0, pdfBytes.length - 7).toString("base64"),
      message: '"report.pdf" ends early: the PDF data stops before its end',
    },
    {
      label: "a GIF with an unknown block",
      path: "anim.gif",
      content: MALFORMED_GIF_BYTES.toString("base64"),
      message: 'content for "anim.gif" is not a valid GIF file',
    },
  ])("refuses $label and writes nothing", async ({ path, content, message }) => {
    const vaultPath = await makeTempVault()

    await expect(
      assetOperations.writeAssetContent({ ...writeDefaults, vaultPath, path, content }, logger),
    ).rejects.toThrow(new Error(message))
    expect(await readdir(vaultPath)).toEqual([])
  })

  it("refuses an image whose stored name is of another format and leaves the file", async () => {
    const vaultPath = await makeTempVault()
    await writeFile(join(vaultPath, "photo.jpg"), jpegBytes)
    stubLstatAliases(
      new Map([[join(vaultPath, "alias-of-photo.png"), join(vaultPath, "photo.jpg")]]),
    )

    await expect(
      assetOperations.writeAssetContent(
        {
          ...writeDefaults,
          vaultPath,
          path: "alias-of-photo.png",
          content: pngBytes.toString("base64"),
          overwrite: true,
        },
        logger,
      ),
    ).rejects.toThrow(
      new Error(
        'cannot write "alias-of-photo.png" as PNG: the name it is stored under has another extension',
      ),
    )
    expect(await readdir(vaultPath)).toEqual(["photo.jpg"])
    expect(await readFile(join(vaultPath, "photo.jpg"))).toEqual(jpegBytes)
  })

  it("refuses an image whose stored name is a text file and leaves the file", async () => {
    const vaultPath = await makeTempVault()
    await writeFile(join(vaultPath, "data.dat"), "plain text")
    stubLstatAliases(new Map([[join(vaultPath, "alias-of-data.png"), join(vaultPath, "data.dat")]]))

    await expect(
      assetOperations.writeAssetContent(
        {
          ...writeDefaults,
          vaultPath,
          path: "alias-of-data.png",
          content: pngBytes.toString("base64"),
          overwrite: true,
        },
        logger,
      ),
    ).rejects.toThrow(
      new Error(
        'cannot write "alias-of-data.png" as PNG: the name it is stored under has another extension',
      ),
    )
    expect(await readdir(vaultPath)).toEqual(["data.dat"])
    expect(await readFile(join(vaultPath, "data.dat"), "utf8")).toBe("plain text")
  })
})

describe("writeAssetBytes", () => {
  it("saves an image's bytes as received and reports its size and SHA-256", async () => {
    const vaultPath = await makeTempVault()

    const result = await assetOperations.writeAssetBytes(
      { ...writeDefaults, vaultPath, path: "attachments/chart.png", bytes: pngBytes },
      logger,
    )

    expect(result).toEqual({
      kind: "binary",
      bytes: pngBytes.length,
      sha256: sha256Of(pngBytes),
      advisories: [],
    })
    expect(await readFile(join(vaultPath, "attachments/chart.png"))).toEqual(pngBytes)
  })

  it("saves a text file's UTF-8 bytes as received, byte-order mark included", async () => {
    const vaultPath = await makeTempVault()
    const csvBytes = Buffer.from("\uFEFFa,b\r\n1,2\r\n", "utf8")

    const result = await assetOperations.writeAssetBytes(
      { ...writeDefaults, vaultPath, path: "data/rows.csv", bytes: csvBytes },
      logger,
    )

    expect(result).toEqual({ kind: "text", advisories: [] })
    expect(await readFile(join(vaultPath, "data/rows.csv"))).toEqual(csvBytes)
  })

  it("refuses a new name holding a control character and writes nothing", async () => {
    const vaultPath = await makeTempVault()

    await expect(
      assetOperations.writeAssetBytes(
        { ...writeDefaults, vaultPath, path: "chart\n1.png", bytes: pngBytes },
        logger,
      ),
    ).rejects.toThrow(new Error(controlCharacterNameMessage("U+000A")))
    expect(await readdir(vaultPath)).toEqual([])
  })

  it("reports what a new image's name limits beside its size and SHA-256", async () => {
    const vaultPath = await makeTempVault()

    const result = await assetOperations.writeAssetBytes(
      { ...writeDefaults, vaultPath, path: "What is it?.png", bytes: pngBytes },
      logger,
    )

    expect(result).toEqual({
      kind: "binary",
      bytes: pngBytes.length,
      sha256: sha256Of(pngBytes),
      advisories: [deviceAdvisory({ quotedCharacter: '"?"', addedPath: "What is it?.png" })],
    })
  })

  it("refuses a text file whose bytes are not UTF-8 and writes nothing", async () => {
    const vaultPath = await makeTempVault()

    const rejectionMessage = await findRejectionMessage(
      assetOperations.writeAssetBytes(
        {
          ...writeDefaults,
          vaultPath,
          path: "data/latin1.csv",
          bytes: Buffer.from([0x63, 0x61, 0x66, 0xe9]),
        },
        logger,
      ),
    )

    expect(rejectionMessage).toBe('Error: content for "data/latin1.csv" is not valid UTF-8 text')
    expect(await readdir(vaultPath)).toEqual([])
  })

  it("refuses UTF-8 text bytes that hold a NUL and writes nothing", async () => {
    const vaultPath = await makeTempVault()

    const rejectionMessage = await findRejectionMessage(
      assetOperations.writeAssetBytes(
        { ...writeDefaults, vaultPath, path: "data/padded.csv", bytes: Buffer.from("a,b\u0000\n") },
        logger,
      ),
    )

    expect(rejectionMessage).toBe(
      "Error: content contains a control character (U+0000 at position 3) — control characters other than tab, LF, and CR are not allowed",
    )
    expect(await readdir(vaultPath)).toEqual([])
  })

  it("runs a text format's syntax check on uploaded bytes", async () => {
    const vaultPath = await makeTempVault()

    const rejectionMessage = await findRejectionMessage(
      assetOperations.writeAssetBytes(
        { ...writeDefaults, vaultPath, path: "Boards/Plan.canvas", bytes: Buffer.from("[]") },
        logger,
      ),
    )

    expect(rejectionMessage).toBe("Error: invalid .canvas JSON: the top level must be an object")
    expect(await readdir(vaultPath)).toEqual([])
  })

  it("refuses an image cut short, with the base64 write's message", async () => {
    const vaultPath = await makeTempVault()

    const rejectionMessage = await findRejectionMessage(
      assetOperations.writeAssetBytes(
        { ...writeDefaults, vaultPath, path: "chart.png", bytes: pngBytes.subarray(0, 40) },
        logger,
      ),
    )

    expect(rejectionMessage).toBe(
      'Error: "chart.png" ends early: the PNG data stops before its end',
    )
    expect(await readdir(vaultPath)).toEqual([])
  })

  it("refuses a markdown note path, in any letter case", async () => {
    const vaultPath = await makeTempVault()

    const rejectionMessage = await findRejectionMessage(
      assetOperations.writeAssetBytes(
        { ...writeDefaults, vaultPath, path: "Plan.MD", bytes: Buffer.from("text") },
        logger,
      ),
    )

    expect(rejectionMessage).toBe('Error: not a file: "Plan.MD" is a markdown note')
    expect(await readdir(vaultPath)).toEqual([])
  })
})

describe("writeAssetContent — overwriting", () => {
  it("replaces an existing file with overwrite", async () => {
    const vaultPath = await makeTempVault()
    await writeFile(join(vaultPath, "data.csv"), "a,b\n1,2\n", "utf8")

    await assetOperations.writeAssetContent(
      { ...writeDefaults, vaultPath, path: "data.csv", content: "a,b\n3,4\n", overwrite: true },
      logger,
    )

    expect(await readFile(join(vaultPath, "data.csv"), "utf8")).toBe("a,b\n3,4\n")
    expect(await readdir(vaultPath)).toEqual(["data.csv"])
  })

  it("refuses a write while another write to the same file is in flight, leaving it unchanged", async () => {
    const vaultPath = await makeTempVault()
    await writeFile(join(vaultPath, "data.csv"), "a,b\n1,2\n", "utf8")
    const { promise: inFlightWrite, resolve: finishInFlightWrite } =
      Promise.withResolvers<undefined>()
    const heldLock = withExclusiveFileLock(join(vaultPath, "data.csv"), () => inFlightWrite)
    onTestFinished(async () => {
      finishInFlightWrite(undefined)
      await heldLock
    })

    await expect(
      assetOperations.writeAssetContent(
        { ...writeDefaults, vaultPath, path: "data.csv", content: "a,b\n3,4\n", overwrite: true },
        logger,
      ),
    ).rejects.toThrow(new Error("concurrent write in progress"))
    expect(await readFile(join(vaultPath, "data.csv"), "utf8")).toBe("a,b\n1,2\n")
  })

  it.each([
    { label: "an extensionless file", path: "backups/vault" },
    { label: "an HTML page", path: "exports/page.html" },
    { label: "a script", path: "scripts/run.py" },
  ])("refuses to replace $label that holds binary data", async ({ path }) => {
    const vaultPath = await makeTempVault()
    await mkdir(join(vaultPath, dirname(path)), { recursive: true })
    await writeFile(join(vaultPath, path), BINARY_BYTES)

    await expect(
      assetOperations.writeAssetContent(
        { ...writeDefaults, vaultPath, path, content: "text", overwrite: true },
        logger,
      ),
    ).rejects.toThrow(
      new Error(
        `cannot overwrite "${path}": it holds binary data (a NUL byte in its first 8,000 bytes). ` +
          "Replace or remove it outside the server, or write to another path",
      ),
    )
    expect(await readFile(join(vaultPath, path))).toEqual(BINARY_BYTES)
  })

  it.each([
    { label: "a NUL-padded log", path: "logs/app.log", content: "fresh log\n" },
    { label: "a canvas holding a NUL", path: "Boards/plan.canvas", content: "{}" },
  ])(
    "replaces $label, which vault_read_file does not refuse as binary",
    async ({ path, content }) => {
      const vaultPath = await makeTempVault()
      await mkdir(join(vaultPath, dirname(path)), { recursive: true })
      await writeFile(join(vaultPath, path), Buffer.from("old\u0000\u0000\u0000", "utf8"))

      await assetOperations.writeAssetContent(
        { ...writeDefaults, vaultPath, path, content, overwrite: true },
        logger,
      )

      expect(await readFile(join(vaultPath, path), "utf8")).toBe(content)
    },
  )

  it("replaces an extensionless file whose first NUL byte sits past the 8,000-byte window", async () => {
    const vaultPath = await makeTempVault()
    const lateNulBytes = Buffer.concat([Buffer.alloc(8_000, 0x61), Buffer.from([0x00])])
    await writeFile(join(vaultPath, "notes"), lateNulBytes)

    await assetOperations.writeAssetContent(
      { ...writeDefaults, vaultPath, path: "notes", content: "short", overwrite: true },
      logger,
    )

    expect(await readFile(join(vaultPath, "notes"), "utf8")).toBe("short")
  })

  it("refuses to replace an extensionless file whose NUL byte is the window's last byte", async () => {
    const vaultPath = await makeTempVault()
    const edgeNulBytes = Buffer.concat([Buffer.alloc(7_999, 0x61), Buffer.from([0x00])])
    await writeFile(join(vaultPath, "notes"), edgeNulBytes)

    await expect(
      assetOperations.writeAssetContent(
        { ...writeDefaults, vaultPath, path: "notes", content: "short", overwrite: true },
        logger,
      ),
    ).rejects.toThrow(
      new Error(
        'cannot overwrite "notes": it holds binary data (a NUL byte in its first 8,000 bytes). ' +
          "Replace or remove it outside the server, or write to another path",
      ),
    )
    expect(await readFile(join(vaultPath, "notes"))).toEqual(edgeNulBytes)
  })

  it("writes the file when it is deleted between the existence check and the binary check", async () => {
    const vaultPath = await makeTempVault()
    const filePath = join(vaultPath, "exports/page.html")
    await mkdir(join(vaultPath, "exports"))
    await writeFile(filePath, BINARY_BYTES)
    // Stands in for Obsidian Sync deleting the file after the write found it
    mockedReadFileBytePrefixOrNull.mockImplementationOnce(async (params) => {
      await rm(filePath)
      return actualFs.readFileBytePrefixOrNull(params)
    })

    await assetOperations.writeAssetContent(
      {
        ...writeDefaults,
        vaultPath,
        path: "exports/page.html",
        content: "<p>new</p>",
        overwrite: true,
      },
      logger,
    )

    expect(mockedReadFileBytePrefixOrNull).toHaveBeenCalledTimes(1)
    expect(await readFile(filePath, "utf8")).toBe("<p>new</p>")
  })

  it.each([
    { kind: "text", path: "logs/app.log", readRefusesAsBinary: false },
    { kind: "canvas", path: "Boards/plan.canvas", readRefusesAsBinary: false },
    { kind: "html", path: "exports/page.html", readRefusesAsBinary: true },
    { kind: "script", path: "scripts/run.sh", readRefusesAsBinary: true },
    { kind: "other", path: "backups/vault", readRefusesAsBinary: true },
  ])(
    "refuses to replace a $kind file exactly when vault_read_file refuses it as binary",
    async ({ path, readRefusesAsBinary }) => {
      const vaultPath = await makeTempVault()
      await mkdir(join(vaultPath, dirname(path)), { recursive: true })
      await writeFile(join(vaultPath, path), BINARY_BYTES)
      // The read stub serves the same bytes the write inspects on disk
      mockedReadAsset.mockResolvedValue({
        buffer: BINARY_BYTES,
        bytes: BINARY_BYTES.length,
        extension: "",
      })

      const readRefusal = await findRejectionMessage(
        assetOperations.readAssetContent({ ...defaultParams, vaultPath, path, raw: true }, logger),
      )
      const writeRefusal = await findRejectionMessage(
        assetOperations.writeAssetContent(
          { ...writeDefaults, vaultPath, path, content: "{}", overwrite: true },
          logger,
        ),
      )

      expect({
        readRefusesAsBinary: readRefusal?.includes("unsupported file type") ?? false,
        writeRefusesAsBinary: writeRefusal?.includes("it holds binary data") ?? false,
      }).toEqual({
        readRefusesAsBinary,
        writeRefusesAsBinary: readRefusesAsBinary,
      })
    },
  )
})

describe("guards on the entry a path opens", () => {
  // Each alias is a spelling no folder lists, whose lstat the stub answers
  // with another entry's identity, as a mount that opens one entry under two
  // spellings would. Nothing exists at an alias for any other call.
  const makeAliasedVault = async (): Promise<string> => {
    const vaultPath = await makeTempVault()
    await mkdir(join(vaultPath, ".obsidian"), { recursive: true })
    await writeFile(join(vaultPath, ".obsidian", "app.json"), "{}", "utf8")
    await writeFile(join(vaultPath, ".obsidian", "guide.pdf"), "%PDF-1.4", "utf8")
    await mkdir(join(vaultPath, "Open"), { recursive: true })
    await writeFile(join(vaultPath, "Open", "note.md"), "note", "utf8")
    stubLstatAliases(
      new Map([
        [join(vaultPath, "alias-of-obsidian"), join(vaultPath, ".obsidian")],
        [join(vaultPath, "Open", "alias-of-note"), join(vaultPath, "Open", "note.md")],
      ]),
    )
    return vaultPath
  }

  const hiddenAliasError = (path: string): Error => {
    return new Error(`hidden path blocked: "${path}" targets a hidden file or folder`)
  }

  it("readAssetContent refuses an alias of a hidden folder before reading", async () => {
    const vaultPath = await makeAliasedVault()

    await expect(
      assetOperations.readAssetContent(
        { ...defaultParams, vaultPath, path: "alias-of-obsidian/app.json" },
        logger,
      ),
    ).rejects.toThrow(hiddenAliasError("alias-of-obsidian/app.json"))
    expect(mockedReadAsset).not.toHaveBeenCalled()
  })

  it("readAssetContent refuses an alias of a hidden folder before the PDF extractor runs", async () => {
    const vaultPath = await makeAliasedVault()

    await expect(
      assetOperations.readAssetContent(
        { ...defaultParams, vaultPath, path: "alias-of-obsidian/guide.pdf" },
        logger,
      ),
    ).rejects.toThrow(hiddenAliasError("alias-of-obsidian/guide.pdf"))
    expect(mockReadPdfText).not.toHaveBeenCalled()
  })

  it("readAssetContent refuses an alias of a note before reading", async () => {
    const vaultPath = await makeAliasedVault()

    await expect(
      assetOperations.readAssetContent(
        { ...defaultParams, vaultPath, path: "Open/alias-of-note" },
        logger,
      ),
    ).rejects.toThrow(new Error('not a file: "Open/alias-of-note" is a markdown note'))
    expect(mockedReadAsset).not.toHaveBeenCalled()
  })

  it("writeAssetContent refuses an alias of a hidden folder and writes nothing", async () => {
    const vaultPath = await makeAliasedVault()
    const entriesBefore = await readdir(vaultPath)

    await expect(
      assetOperations.writeAssetContent(
        {
          ...writeDefaults,
          vaultPath,
          path: "alias-of-obsidian/app.json",
          content: '{"changed":true}',
          overwrite: true,
        },
        logger,
      ),
    ).rejects.toThrow(hiddenAliasError("alias-of-obsidian/app.json"))
    expect(await readdir(vaultPath)).toEqual(entriesBefore)
    expect(await readFile(join(vaultPath, ".obsidian", "app.json"), "utf8")).toBe("{}")
  })

  it("writeAssetContent refuses an alias of a note and leaves the note", async () => {
    const vaultPath = await makeAliasedVault()

    await expect(
      assetOperations.writeAssetContent(
        {
          ...writeDefaults,
          vaultPath,
          path: "Open/alias-of-note",
          content: "replaced",
          overwrite: true,
        },
        logger,
      ),
    ).rejects.toThrow(new Error('not a file: "Open/alias-of-note" is a markdown note'))
    expect(await readdir(join(vaultPath, "Open"))).toEqual(["note.md"])
    expect(await readFile(join(vaultPath, "Open", "note.md"), "utf8")).toBe("note")
  })

  it("writeAssetContent refuses an alias of a PDF and leaves the PDF", async () => {
    const vaultPath = await makeTempVault()
    await writeFile(join(vaultPath, "report.pdf"), "%PDF-1.4", "utf8")
    stubLstatAliases(new Map([[join(vaultPath, "alias-of-report"), join(vaultPath, "report.pdf")]]))

    await expect(
      assetOperations.writeAssetContent(
        { ...writeDefaults, vaultPath, path: "alias-of-report", content: "text", overwrite: true },
        logger,
      ),
    ).rejects.toThrow(
      new Error(
        'cannot write "alias-of-report" as text: the name it is stored under is an image or PDF',
      ),
    )
    expect(await readdir(vaultPath)).toEqual(["report.pdf"])
    expect(await readFile(join(vaultPath, "report.pdf"), "utf8")).toBe("%PDF-1.4")
  })

  it("writeAssetContent judges an existing file's binary data by its stored name and leaves the file", async () => {
    const vaultPath = await makeTempVault()
    const binaryContent = Buffer.from([0x62, 0x69, 0x6e, 0x00, 0x01])
    await writeFile(join(vaultPath, "data.dat"), binaryContent)
    // A hard link the listing leaves out stands in for a spelling no folder
    // lists that opens the same file, with an extension of the text kind.
    await link(join(vaultPath, "data.dat"), join(vaultPath, "alias-of-data.txt"))
    stubFolderListing({ folderPath: vaultPath, listedNames: ["data.dat"] })

    await expect(
      assetOperations.writeAssetContent(
        {
          ...writeDefaults,
          vaultPath,
          path: "alias-of-data.txt",
          content: "text",
          overwrite: true,
        },
        logger,
      ),
    ).rejects.toThrow(
      new Error(
        'cannot overwrite "alias-of-data.txt": it holds binary data (a NUL byte in its first ' +
          "8,000 bytes). Replace or remove it outside the server, or write to another path",
      ),
    )
    expect(await readFile(join(vaultPath, "data.dat"))).toEqual(binaryContent)
    expect(await readFile(join(vaultPath, "alias-of-data.txt"))).toEqual(binaryContent)
  })

  it("writeAssetContent checks an existing file for binary data when the spelling sent reads as a checked kind", async () => {
    const vaultPath = await makeTempVault()
    const binaryContent = Buffer.from([0x62, 0x69, 0x6e, 0x00, 0x01])
    await writeFile(join(vaultPath, "data.dat"), binaryContent)
    // The file also has a listed name of the text kind, which the walk returns
    // first. A third link the listing leaves out stands in for a spelling no
    // folder lists that opens the same file.
    await link(join(vaultPath, "data.dat"), join(vaultPath, "data-copy.txt"))
    await link(join(vaultPath, "data.dat"), join(vaultPath, "alias-of-data"))
    stubFolderListing({ folderPath: vaultPath, listedNames: ["data-copy.txt", "data.dat"] })

    await expect(
      assetOperations.writeAssetContent(
        { ...writeDefaults, vaultPath, path: "alias-of-data", content: "text", overwrite: true },
        logger,
      ),
    ).rejects.toThrow(
      new Error(
        'cannot overwrite "alias-of-data": it holds binary data (a NUL byte in its first ' +
          "8,000 bytes). Replace or remove it outside the server, or write to another path",
      ),
    )
    expect(await readFile(join(vaultPath, "data.dat"))).toEqual(binaryContent)
    expect(await readFile(join(vaultPath, "alias-of-data"))).toEqual(binaryContent)
  })

  it("writeAssetContent checks an alias of a canvas against the canvas format and leaves the canvas", async () => {
    const vaultPath = await makeTempVault()
    await writeFile(join(vaultPath, "plan.canvas"), '{"nodes":[]}', "utf8")
    stubLstatAliases(new Map([[join(vaultPath, "alias-of-plan"), join(vaultPath, "plan.canvas")]]))

    await expect(
      assetOperations.writeAssetContent(
        { ...writeDefaults, vaultPath, path: "alias-of-plan", content: "[]", overwrite: true },
        logger,
      ),
    ).rejects.toThrow(new Error("invalid .canvas JSON: the top level must be an object"))
    expect(await readdir(vaultPath)).toEqual(["plan.canvas"])
    expect(await readFile(join(vaultPath, "plan.canvas"), "utf8")).toBe('{"nodes":[]}')
  })

  it.each([
    { label: "lowercase", path: "x.md." },
    { label: "uppercase", path: "x.MD." },
  ])(
    "writeAssetContent refuses a new $label name a FAT drive would save as a note",
    async ({ path }) => {
      const vaultPath = await makeTempVault()

      await expect(
        assetOperations.writeAssetContent(
          { ...writeDefaults, vaultPath, path, content: "x" },
          logger,
        ),
      ).rejects.toThrow(
        new Error(
          `EINVAL: "${path}" would be saved as a note on FAT and exFAT drives; name the file without .md`,
        ),
      )
      expect(await readdir(vaultPath)).toEqual([])
    },
  )

  it("writeAssetContent replaces an existing file whose name a FAT drive would save as a note", async () => {
    const vaultPath = await makeTempVault()
    await writeFile(join(vaultPath, "x.md."), "old", "utf8")

    await assetOperations.writeAssetContent(
      { ...writeDefaults, vaultPath, path: "x.md.", content: "new", overwrite: true },
      logger,
    )

    expect(await readFile(join(vaultPath, "x.md."), "utf8")).toBe("new")
  })
})

describe("version history", () => {
  /** What both writes take besides the content. */
  type FileWrite = Omit<Parameters<typeof recordedAssetOperations.writeAssetContent>[0], "content">

  it.each([
    {
      label: "writeAssetContent",
      write: (params: FileWrite) => {
        return recordedAssetOperations.writeAssetContent(
          { ...params, content: '{"nodes":[],"edges":[]}' },
          logger,
        )
      },
    },
    {
      label: "writeAssetBytes",
      write: (params: FileWrite) => {
        return recordedAssetOperations.writeAssetBytes(
          { ...params, bytes: Buffer.from('{"nodes":[],"edges":[]}') },
          logger,
        )
      },
    },
  ])("$label records a new file, and keeps the text of one it replaces", async ({ write }) => {
    const {
      describeHistory,
      isUnchangedSinceLastRecord,
      startCall,
      vaultPath,
      writeOutsideServer,
    } = await createTestHistory()
    await writeOutsideServer("Old.canvas", '{"nodes":[]}')
    const writeFileAt = (path: string): Promise<unknown> => {
      const changeRecorder = startCall("the_write_tool")
      return write({ vaultPath, path, overwrite: true, windowsBindMount: false, changeRecorder })
    }

    await writeFileAt("Old.canvas")
    await writeFileAt("New.canvas")

    expect(describeHistory("Old.canvas")).toEqual([
      {
        changeKind: "edited",
        path: "Old.canvas",
        tool: "the_write_tool",
        earlierText: '{"nodes":[]}',
      },
    ])
    expect(describeHistory("New.canvas")).toEqual([
      { changeKind: "created", path: "New.canvas", tool: "the_write_tool", earlierText: null },
    ])
    expect(await isUnchangedSinceLastRecord("Old.canvas")).toBe(true)
    expect(await isUnchangedSinceLastRecord("New.canvas")).toBe(true)
  })

  it.skipIf(runsAsRoot).each([
    {
      label: "writeAssetContent over a .csv",
      path: "private.csv",
      write: (params: FileWrite) => {
        return recordedAssetOperations.writeAssetContent({ ...params, content: "c,d" }, logger)
      },
    },
    {
      label: "writeAssetContent over a .canvas",
      path: "Private.canvas",
      write: (params: FileWrite) => {
        return recordedAssetOperations.writeAssetContent(
          { ...params, content: '{"nodes":[],"edges":[]}' },
          logger,
        )
      },
    },
    {
      label: "writeAssetBytes over a .csv",
      path: "private.csv",
      write: (params: FileWrite) => {
        return recordedAssetOperations.writeAssetBytes(
          { ...params, bytes: Buffer.from("c,d") },
          logger,
        )
      },
    },
  ])(
    "$label the server may not read is refused and leaves the file as it is",
    async ({ path, write }) => {
      const { describeHistory, startCall, vaultPath, writeOutsideServer } =
        await createTestHistory()
      const fullPath = join(vaultPath, path)
      await writeOutsideServer(path, "earlier text")
      await chmod(fullPath, 0o000)

      await expect(
        write({
          vaultPath,
          path,
          overwrite: true,
          windowsBindMount: false,
          changeRecorder: startCall("the_write_tool"),
        }),
      ).rejects.toThrow(permissionDeniedError({ syscall: "open", path: fullPath }))

      expect((await stat(fullPath)).mode & 0o777).toBe(0o000)
      await chmod(fullPath, 0o600)
      expect(await readFile(fullPath, "utf8")).toBe("earlier text")
      expect(await readdir(vaultPath)).toEqual([path])
      expect(describeHistory(path)).toEqual([])
    },
  )
})

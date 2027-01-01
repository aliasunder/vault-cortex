import { ChildProcess, spawn } from "node:child_process"
import { chmod, mkdir, mkdtemp, readFile, writeFile, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { fileURLToPath } from "node:url"
import { DateTime } from "luxon"
import sharp from "sharp"
import { afterEach, describe, expect, it, onTestFinished, vi } from "vitest"
import { logger } from "../../../logger.js"
import { buildMinimalPdf } from "../../obsidian-markdown/__tests__/pdf-fixture.js"
import { pdfRequestSchema } from "../pdf-extraction-protocol.js"
import { createPdfExtractor, type PdfExtractor } from "../pdf-extractor.js"
import { createSafeHandlers } from "../../mcp-core/tools/tool-helpers.js"
import {
  buildInterlacedRgba16Png,
  buildManyOperatorPdf,
  buildOversizedFrameGif,
  buildPdfFromPages,
} from "./helpers/crafted-media.js"

vi.mock("node:child_process", { spy: true })
vi.mock("node:fs/promises", { spy: true })

afterEach(() => {
  vi.restoreAllMocks()
  vi.useRealTimers()
})

const createControlledChild = (pid = 1234) => {
  return Object.assign(new ChildProcess(), {
    pid,
    // A spawned IPC child reports an open channel until it disconnects or exits.
    connected: true,
    send: vi.fn<(message: unknown) => boolean>(() => true),
    kill: vi.fn(() => true),
  })
}

const startControlledExtractor = () => {
  // Controlled children exercise lifecycle events without accessing a real Linux PID.
  const descriptor = Object.getOwnPropertyDescriptor(process, "platform")

  if (!descriptor) throw new Error("process.platform has no descriptor")
  Object.defineProperty(process, "platform", { value: "darwin" })
  onTestFinished(() => {
    Object.defineProperty(process, "platform", descriptor)
  })
  const child = createControlledChild()
  const children = [child]
  vi.mocked(spawn).mockReturnValue(child)
  const extractor = createPdfExtractor({ vaultPath: "/vault", maxFileBytes: 1_000_000 })
  extractor.startIndexing()
  onTestFinished(async () => {
    const closing = extractor.close()
    for (const controlledChild of children) controlledChild.emit("exit", null, "SIGKILL")
    await closing
  })
  return { extractor, child, children }
}

/** Lets the extractor act on events emitted so far. IPC delivers each message and exit in its
 *  own turn of the event loop, so a test that emits two in a row waits between them. */
const settleEvents = async (): Promise<void> => {
  if (vi.isFakeTimers()) {
    await vi.advanceTimersByTimeAsync(0)
    return
  }
  await new Promise((resolve) => setTimeout(resolve, 0))
}

const ready = async (child: ChildProcess): Promise<void> => {
  child.emit("message", { kind: "ready", oomPreference: "unsupported" })
  await settleEvents()
}

const captureChildLaunch = (child: ChildProcess) => {
  const launch = vi.fn()
  vi.mocked(spawn).mockImplementation((command, args, options) => {
    // Capture only child-owned settings so a failed assertion never prints the ambient environment.
    launch({
      command,
      args,
      stdio: options?.stdio,
      envNames: Object.keys(options?.env ?? {}).toSorted(),
      logDir: options?.env?.LOG_DIR,
      nodeOptions: options?.env?.NODE_OPTIONS,
      esbuildWorkerThreads: options?.env?.ESBUILD_WORKER_THREADS,
      mallocArenaMax: options?.env?.MALLOC_ARENA_MAX,
      vaultPath: options?.env?.VAULT_PATH,
    })
    return child
  })
  return launch
}

const finishIndex = (child: ChildProcess, requestId: number, text = "indexed"): void => {
  child.emit("message", { kind: "index-result", requestId, result: { text, totalPages: 1 } })
}

const finishRead = (child: ChildProcess, requestId: number, path: string): void => {
  child.emit("message", {
    kind: "read-result",
    requestId,
    result: { kind: "text", path, text: "read text" },
  })
}

const stoppedMessage = (path: string): string => {
  return `PDF text extraction stopped: "${path}" could not be completed; split or re-export the PDF, or provide a text copy`
}

const pdfFailureError = (message: string, code: string): Error => {
  return Object.assign(new Error(message), { pdfFailure: code })
}

const errorRecord = (error: unknown) => {
  if (!(error instanceof Error)) throw error
  return { ...error, name: error.name, message: error.message, cause: error.cause }
}

/** An image or raw-page tool read, as the request a test starts. */
type ImageOrPagesRead =
  | Readonly<{ kind: "image"; path: string; maxImageOutputBytes: number }>
  | Readonly<{
      kind: "pages"
      path: string
      maxImageOutputBytes: number
      maxPdfRenderPages: number
    }>

const startImageOrPagesRead = (extractor: PdfExtractor, read: ImageOrPagesRead) => {
  switch (read.kind) {
    case "image":
      return extractor.fitImage(
        { path: read.path, maxImageOutputBytes: read.maxImageOutputBytes },
        logger,
      )
    case "pages":
      return extractor.renderPages(
        {
          path: read.path,
          maxImageOutputBytes: read.maxImageOutputBytes,
          maxPdfRenderPages: read.maxPdfRenderPages,
        },
        logger,
      )
  }
}

const IMAGE_READ: ImageOrPagesRead = { kind: "image", path: "photo.png", maxImageOutputBytes: 3 }
const PAGES_READ: ImageOrPagesRead = {
  kind: "pages",
  path: "scan.pdf",
  maxImageOutputBytes: 3,
  maxPdfRenderPages: 2,
}

// "hello" in base64: eight characters, the most one image may carry for a three-byte budget
// (four characters per three bytes, plus four of padding).
const BASE64_AT_BUDGET = "aGVsbG8="
// "hello!!" in base64: twelve characters, four past that budget.
const BASE64_OVER_BUDGET = "aGVsbG8hIQ=="

const fittedImageReply = (data: string) => {
  return {
    data,
    mimeType: "image/png",
    width: 4,
    height: 3,
    originalWidth: 8,
    originalHeight: 6,
    recompressed: true,
  }
}

/** How a test ends the image or pages request the child holds. */
type ActiveRequestFailure =
  "exit before readiness" | "exit after readiness" | "reply outside the protocol" | "close"

const failActiveRequest = async (params: {
  failure: ActiveRequestFailure
  extractor: PdfExtractor
  child: ChildProcess
}): Promise<void> => {
  const { failure, extractor, child } = params

  switch (failure) {
    case "exit before readiness":
      child.emit("exit", 1, null)
      return
    case "exit after readiness":
      await ready(child)
      child.emit("exit", 1, null)
      return
    case "reply outside the protocol":
      await ready(child)
      child.emit("message", { kind: "image-result", requestId: 0, result: "invalid" })
      return
    case "close":
      await ready(child)
      // close() settles once the child exits, which the test's cleanup emits.
      void extractor.close()
      return
  }
}

// Above the crafted files the real-child tests write, which reach a few megabytes.
const CRAFTED_FILE_CAP_BYTES = 50_000_000
// Large enough that a small PNG passes through untouched.
const IMAGE_BUDGET_BYTES = 200_000
const DATA_LIMIT_LOG = "PDF child data limit applied"

/** Starts a real extractor over a fresh temporary vault. Its caller logger reports each child's
 *  data-limit line into `dataLimitLogs`, which on Linux names every child that served a request. */
const startRealExtractor = async (prefix: string) => {
  const vaultPath = await mkdtemp(join(tmpdir(), prefix))
  const extractor = createPdfExtractor({ vaultPath, maxFileBytes: CRAFTED_FILE_CAP_BYTES })
  onTestFinished(async () => {
    await extractor.close()
    await rm(vaultPath, { recursive: true, force: true })
  })
  // Filled by the logger as each child's limit is applied, in the order the children start.
  const dataLimitLogs: Array<{ childPid: number; startupDataKiB: number }> = []
  const info = vi.fn((message: string, data?: Record<string, unknown>) => {
    if (message !== DATA_LIMIT_LOG) return
    const { childPid, startupDataKiB } = data ?? {}

    if (typeof childPid !== "number" || typeof startupDataKiB !== "number") {
      throw new Error("PDF data limit log is missing numeric fields")
    }
    dataLimitLogs.push({ childPid, startupDataKiB })
  })
  const requestLogger = { ...logger, info }
  const callerLogger = { ...logger, child: () => requestLogger }
  return { vaultPath, extractor, callerLogger, dataLimitLogs }
}

/** Answers every read of a child's proc status with that child's first one, so
 *  the extractor sees no data use beyond the child's startup. A child run from
 *  source loads pdfjs through the TypeScript loader, which leaves it around the
 *  limit at which the extractor replaces a child, while a compiled child stays
 *  far below it. */
const freezeChildDataUse = async (): Promise<void> => {
  const actualFs = await vi.importActual<typeof import("node:fs/promises")>("node:fs/promises")
  const firstReads = new Map<string, ReturnType<typeof readFile>>()
  // vi.restoreAllMocks keeps this implementation, so later tests would read
  // through it.
  onTestFinished(() => {
    vi.mocked(readFile).mockReset()
  })
  // In a test that calls this, the extractor's proc status reads are the only
  // file reads in this process.
  vi.mocked(readFile).mockImplementation((path, options) => {
    const firstRead = firstReads.get(String(path)) ?? actualFs.readFile(path, options)
    firstReads.set(String(path), firstRead)
    return firstRead
  })
}

const writeSmallPng = async (vaultPath: string): Promise<Buffer> => {
  const png = await sharp({
    create: { width: 40, height: 30, channels: 3, background: { r: 10, g: 20, b: 30 } },
  })
    .png()
    .toBuffer()
  await writeFile(join(vaultPath, "small.png"), png)
  return png
}

/** The small PNG fits the budget, so its bytes pass through untouched. */
const smallPngFit = (png: Buffer) => {
  return {
    fitted: {
      data: png,
      mimeType: "image/png",
      width: 40,
      height: 30,
      originalWidth: 40,
      originalHeight: 30,
      recompressed: false,
    },
    fileBytes: png.length,
  }
}

// A black rectangle over about half of a US Letter page.
const FILLED_RECTANGLE_CONTENT = "0 0 0 rg 100 100 400 600 re f"

/** A rendered US Letter page, fitted down to the 1568-pixel long edge as WebP (the canvas's PNG
 *  has an alpha channel). */
const renderedLetterPage = (pageNumber: number) => {
  return {
    pageNumber,
    fitted: {
      data: expect.any(Buffer),
      mimeType: "image/webp",
      width: 1212,
      height: 1568,
      originalWidth: 1224,
      originalHeight: 1584,
      recompressed: true,
    },
    originalBytes: expect.any(Number),
  }
}

describe("PDF extraction child", () => {
  it.skipIf(process.platform !== "linux")(
    "sets both Linux data limits to startup data plus 512 MiB",
    async () => {
      const vaultPath = await mkdtemp(join(tmpdir(), "probe-pdf-data-limit-"))
      const extractor = createPdfExtractor({ vaultPath, maxFileBytes: 1_000_000 })
      onTestFinished(async () => {
        await extractor.close()
        await rm(vaultPath, { recursive: true, force: true })
      })
      const appliedLimit = Promise.withResolvers<{
        childPid: number
        startupDataKiB: number
        dataLimitKiB: number
      }>()
      const info = vi.fn((message: string, data?: Record<string, unknown>) => {
        if (message !== "PDF child data limit applied") return
        const { childPid, startupDataKiB, dataLimitKiB } = data ?? {}

        if (
          typeof childPid !== "number" ||
          typeof startupDataKiB !== "number" ||
          typeof dataLimitKiB !== "number"
        ) {
          throw new Error("PDF data limit log is missing numeric fields")
        }
        appliedLimit.resolve({ childPid, startupDataKiB, dataLimitKiB })
      })
      const requestLogger = { ...logger, info }
      const callerLogger = { ...logger, child: () => requestLogger }
      await writeFile(join(vaultPath, "good.pdf"), buildMinimalPdf())

      expect(await extractor.readText({ path: "good.pdf" }, callerLogger)).toEqual({
        kind: "text",
        path: "good.pdf",
        text: "Title: (untitled) | Pages: 1\n\nHello PDF",
      })
      const { childPid, startupDataKiB, dataLimitKiB } = await appliedLimit.promise
      expect(startupDataKiB).toBeGreaterThan(0)
      expect(dataLimitKiB).toBe(startupDataKiB + 512 * 1024)
      expect(info).toHaveBeenCalledExactlyOnceWith("PDF child data limit applied", {
        childPid,
        startupDataKiB,
        dataLimitKiB,
      })
      const limits = await readFile(`/proc/${childPid}/limits`, "utf8")
      /** Matches the kernel's soft and hard data limits in bytes. */
      const dataLimitsPattern = /^Max data size\s+(?<soft>\d+)\s+(?<hard>\d+)\s+bytes[ \t]*$/m
      const dataLimits = dataLimitsPattern.exec(limits)?.groups
      expect(dataLimits).toEqual({
        soft: String(dataLimitKiB * 1024),
        hard: String(dataLimitKiB * 1024),
      })
      expect(spawn).toHaveBeenCalledTimes(1)
    },
    15_000,
  )

  it.skipIf(process.platform !== "linux")(
    "rejects startup and replaces the child when prlimit is unavailable",
    async () => {
      const vaultPath = await mkdtemp(join(tmpdir(), "probe-pdf-no-prlimit-"))
      const emptyPath = join(vaultPath, "empty-path")
      await mkdir(emptyPath)
      const extractor = createPdfExtractor({ vaultPath, maxFileBytes: 1_000_000 })
      onTestFinished(async () => {
        vi.unstubAllEnvs()
        await extractor.close()
        await rm(vaultPath, { recursive: true, force: true })
      })
      await writeFile(join(vaultPath, "good.pdf"), buildMinimalPdf())
      const failedLimit = Promise.withResolvers<Record<string, unknown> | undefined>()
      const error = vi.fn((_message: string, data?: Record<string, unknown>) => {
        failedLimit.resolve(data)
      })
      const requestLogger = { ...logger, error }
      const callerLogger = { ...logger, child: () => requestLogger }
      vi.stubEnv("PATH", emptyPath)

      await expect(extractor.readText({ path: "good.pdf" }, callerLogger)).rejects.toThrow(
        pdfFailureError('PDF reader could not start: "good.pdf"; retry later', "pdf-start"),
      )
      await failedLimit.promise
      expect(error).toHaveBeenCalledExactlyOnceWith("PDF child data limit could not be applied", {
        childPid: expect.any(Number),
        error: "[Error]: spawn prlimit ENOENT",
      })
      vi.unstubAllEnvs()
      expect(await extractor.readText({ path: "good.pdf" }, callerLogger)).toEqual({
        kind: "text",
        path: "good.pdf",
        text: "Title: (untitled) | Pages: 1\n\nHello PDF",
      })
      expect(spawn).toHaveBeenCalledTimes(2)
    },
    15_000,
  )

  it("reuses a real child after a successful read and a damaged-file error", async () => {
    // The extractor's own data-use tests cover when it replaces a child.
    await freezeChildDataUse()
    const vaultPath = await mkdtemp(join(tmpdir(), "probe-pdf-extractor-"))
    const extractor = createPdfExtractor({ vaultPath, maxFileBytes: 1_000_000 })
    extractor.startIndexing()
    onTestFinished(async () => {
      await extractor.close()
      await rm(vaultPath, { recursive: true, force: true })
    })
    await writeFile(join(vaultPath, "good.pdf"), buildMinimalPdf())
    await writeFile(join(vaultPath, "bad.pdf"), "not a PDF")
    const expected = {
      kind: "text",
      path: "good.pdf",
      text: "Title: (untitled) | Pages: 1\n\nHello PDF",
    }

    expect(await extractor.readText({ path: "good.pdf" }, logger)).toEqual(expected)
    const requestLogger = { ...logger, warn: vi.fn() }
    const { safeHandler } = createSafeHandlers({
      vaultPath,
      isToolEnabled: () => false,
      hasWriteLimit: false,
    })
    expect(
      await safeHandler(
        requestLogger,
        () => extractor.readText({ path: "bad.pdf" }, logger),
        (result) => result.text,
      ),
    ).toEqual({
      content: [
        {
          type: "text",
          text: '[Error]: PDF is damaged or not a PDF: "bad.pdf" exists (9 bytes) but cannot be parsed',
        },
      ],
      isError: true,
    })
    expect(requestLogger.warn).toHaveBeenCalledExactlyOnceWith("tool_error", {
      error:
        '[Error]: PDF is damaged or not a PDF: "bad.pdf" exists (9 bytes) but cannot be parsed',
      cause: "[InvalidPDFException]: Invalid PDF structure.",
    })
    expect(await extractor.readText({ path: "good.pdf" }, logger)).toEqual(expected)
    expect(await extractor.extractForIndex({ path: "good.pdf", firstPage: 1 }, logger)).toEqual({
      status: "extracted",
      result: { text: "Title: (untitled) | Pages: 1\n\nHello PDF", totalPages: 1 },
    })
    expect(spawn).toHaveBeenCalledTimes(1)
  }, 15_000)

  it("preserves the real child's selected text window and total line count", async () => {
    const vaultPath = await mkdtemp(join(tmpdir(), "probe-pdf-window-"))
    const extractor = createPdfExtractor({ vaultPath, maxFileBytes: 1_000_000 })
    onTestFinished(async () => {
      await extractor.close()
      await rm(vaultPath, { recursive: true, force: true })
    })
    await writeFile(join(vaultPath, "good.pdf"), buildMinimalPdf())

    expect(await extractor.readText({ path: "good.pdf", startLine: 3, limit: 1 }, logger)).toEqual({
      kind: "text",
      path: "good.pdf",
      text: "Hello PDF",
      lineWindow: { startLine: 3, endLine: 3, totalLines: 3 },
    })
  }, 15_000)

  it("refuses an over-long path with the filesystem error's remedy before starting a child", async () => {
    const vaultPath = await mkdtemp(join(tmpdir(), "probe-pdf-long-path-"))
    const extractor = createPdfExtractor({ vaultPath, maxFileBytes: 1_000_000 })
    onTestFinished(async () => {
      await extractor.close()
      await rm(vaultPath, { recursive: true, force: true })
    })
    // The path is 4,096 bytes, one more than any Linux filesystem accepts.
    const longPath = `${"a".repeat(4092)}.pdf`
    const requestLogger = { ...logger, warn: vi.fn() }
    const { safeHandler } = createSafeHandlers({
      vaultPath,
      isToolEnabled: () => false,
      hasWriteLimit: false,
    })

    expect(
      await safeHandler(
        requestLogger,
        () => extractor.readText({ path: longPath }, logger),
        (result) => result.text,
      ),
    ).toEqual({
      content: [
        {
          type: "text",
          text: `[Error]: ENAMETOOLONG: name too long, '${longPath}'. The path is too long for the filesystem, so nothing can exist at it; check the path, or shorten it for a new file.`,
        },
      ],
      isError: true,
    })
    expect(spawn).not.toHaveBeenCalled()
  }, 15_000)

  it("indexes the file whose stored name holds a backslash, not the folder file it would name", async () => {
    const vaultPath = await mkdtemp(join(tmpdir(), "probe-pdf-stored-backslash-"))
    const extractor = createPdfExtractor({ vaultPath, maxFileBytes: 1_000_000 })
    extractor.startIndexing()
    onTestFinished(async () => {
      await extractor.close()
      await rm(vaultPath, { recursive: true, force: true })
    })
    // A Linux tool can store "\" inside a name. The folder file is not a PDF, so
    // reading the "\" as a separator fails the extraction.
    await writeFile(join(vaultPath, "a\\b.pdf"), buildMinimalPdf())
    await mkdir(join(vaultPath, "a"))
    await writeFile(join(vaultPath, "a/b.pdf"), "not a PDF")

    expect(await extractor.extractForIndex({ path: "a\\b.pdf", firstPage: 1 }, logger)).toEqual({
      status: "extracted",
      result: { text: "Title: (untitled) | Pages: 1\n\nHello PDF", totalPages: 1 },
    })
  }, 15_000)

  it("keeps the absolute-path refusal for an over-long absolute path, before starting a child", async () => {
    const vaultPath = await mkdtemp(join(tmpdir(), "probe-pdf-absolute-long-path-"))
    const extractor = createPdfExtractor({ vaultPath, maxFileBytes: 1_000_000 })
    onTestFinished(async () => {
      await extractor.close()
      await rm(vaultPath, { recursive: true, force: true })
    })
    // 4,097 bytes, over the length limit and absolute
    const absoluteLongPath = `/${"a".repeat(4092)}.pdf`

    await expect(extractor.readText({ path: absoluteLongPath }, logger)).rejects.toThrow(
      new Error(`absolute path blocked: "${absoluteLongPath}" must be vault-relative`),
    )
    expect(spawn).not.toHaveBeenCalled()
  }, 15_000)

  it("fits a small PNG in a real child, keeping its size, type and bytes", async () => {
    const { vaultPath, extractor } = await startRealExtractor("probe-pdf-child-image-")
    const png = await writeSmallPng(vaultPath)

    expect(
      await extractor.fitImage(
        { path: "small.png", maxImageOutputBytes: IMAGE_BUDGET_BYTES },
        logger,
      ),
    ).toEqual(smallPngFit(png))
  }, 15_000)

  it("renders a PDF page that draws a filled rectangle as a non-blank image in a real child", async () => {
    const { vaultPath, extractor } = await startRealExtractor("probe-pdf-child-pages-")
    const pdf = buildPdfFromPages([{ content: FILLED_RECTANGLE_CONTENT }])
    await writeFile(join(vaultPath, "rectangle.pdf"), pdf)

    const rendered = await extractor.renderPages(
      { path: "rectangle.pdf", maxImageOutputBytes: IMAGE_BUDGET_BYTES, maxPdfRenderPages: 5 },
      logger,
    )
    expect(rendered).toEqual({
      pages: [renderedLetterPage(1)],
      title: undefined,
      totalPages: 1,
      fileBytes: pdf.length,
      pageFailures: [],
    })
    const pageImage = rendered.pages[0]?.fitted.data

    if (!pageImage) throw new Error("the rendered page has no image")
    const { channels } = await sharp(pageImage).stats()
    const colourMeans = channels.slice(0, 3).map((channel) => channel.mean)
    // A blank white page has a mean of 255 in each colour channel.
    expect(Math.max(...colourMeans)).toBeLessThan(250)
  }, 15_000)

  it("skips a page whose image exceeds the canvas pixel cap and renders the next page", async () => {
    const { vaultPath, extractor } = await startRealExtractor("probe-pdf-child-canvas-cap-")
    // 6000 × 6000 is 36 million pixels, just over unpdf's default cap of 2^25 canvas pixels.
    const pdf = buildPdfFromPages([
      { content: "q 400 0 0 400 72 200 cm /Im1 Do Q", image: { width: 6000, height: 6000 } },
      { content: FILLED_RECTANGLE_CONTENT },
    ])
    await writeFile(join(vaultPath, "large-image.pdf"), pdf)

    expect(
      await extractor.renderPages(
        { path: "large-image.pdf", maxImageOutputBytes: IMAGE_BUDGET_BYTES, maxPdfRenderPages: 5 },
        logger,
      ),
    ).toEqual({
      pages: [renderedLetterPage(2)],
      title: undefined,
      totalPages: 2,
      fileBytes: pdf.length,
      pageFailures: [
        {
          pageNumber: 1,
          error:
            "[Error]: Rendering would hold more than 33554432 canvas pixels at once, the maxCanvasPixels of the renders running on the document.",
        },
      ],
    })
  }, 15_000)

  it.skipIf(process.platform !== "linux")(
    "stops decoding a GIF frame that outgrows the data limit and serves the next image on a new child",
    async () => {
      const { vaultPath, extractor, callerLogger, dataLimitLogs } = await startRealExtractor(
        "probe-pdf-child-gif-frame-",
      )
      const png = await writeSmallPng(vaultPath)
      await writeFile(join(vaultPath, "frame.gif"), buildOversizedFrameGif(16383))
      const imageRead = { maxImageOutputBytes: IMAGE_BUDGET_BYTES }

      await expect(
        extractor.fitImage({ path: "frame.gif", ...imageRead }, callerLogger),
      ).rejects.toThrow(
        pdfFailureError(
          'image decoding stopped: "frame.gif" could not be completed; provide a smaller copy of the image',
          "pdf-resource",
        ),
      )
      expect(await extractor.fitImage({ path: "small.png", ...imageRead }, callerLogger)).toEqual(
        smallPngFit(png),
      )
      expect(spawn).toHaveBeenCalledTimes(2)
      const childPids = dataLimitLogs.map((dataLimitLog) => dataLimitLog.childPid)
      expect(new Set(childPids).size).toBe(2)
    },
    60_000,
  )

  it.skipIf(process.platform !== "linux")(
    "returns sharp's out-of-memory error for an interlaced 16-bit PNG and keeps the child",
    async () => {
      const { vaultPath, extractor, callerLogger, dataLimitLogs } =
        await startRealExtractor("probe-pdf-child-png-")
      const png = await writeSmallPng(vaultPath)
      await writeFile(
        join(vaultPath, "interlaced.png"),
        await buildInterlacedRgba16Png({ width: 16383, height: 16383 }),
      )
      const imageRead = { maxImageOutputBytes: IMAGE_BUDGET_BYTES }

      // The data limit fails libvips' allocation for the decode, which libvips reports as an
      // error, so the child lives.
      const interlacedRead = extractor.fitImage(
        { path: "interlaced.png", ...imageRead },
        callerLogger,
      )
      expect(await interlacedRead.catch(errorRecord)).toEqual({
        name: "Error",
        message: "vips_tracked: out of memory -- size == 2047MB",
        cause: undefined,
      })
      expect(await extractor.fitImage({ path: "small.png", ...imageRead }, callerLogger)).toEqual(
        smallPngFit(png),
      )
      expect(spawn).toHaveBeenCalledTimes(1)
      expect(dataLimitLogs).toEqual([
        { childPid: expect.any(Number), startupDataKiB: expect.any(Number) },
      ])
    },
    60_000,
  )

  it("refuses an SVG saved under an image name and serves the next image on the same child", async () => {
    const { vaultPath, extractor, callerLogger } = await startRealExtractor("probe-pdf-child-svg-")
    const png = await writeSmallPng(vaultPath)
    await writeFile(
      join(vaultPath, "drawing.png"),
      '<svg xmlns="http://www.w3.org/2000/svg" width="300" height="200"><rect width="300" height="200" fill="red"/></svg>',
    )
    const imageRead = { maxImageOutputBytes: IMAGE_BUDGET_BYTES }

    const svgRead = extractor.fitImage({ path: "drawing.png", ...imageRead }, callerLogger)
    expect(await svgRead.catch(errorRecord)).toEqual({
      name: "Error",
      message:
        "could not decode image (the file is empty, damaged, not a JPEG, PNG, GIF or WebP image, or over about 268 million pixels)",
      cause: "[Error]: Input buffer contains unsupported image format",
    })
    expect(await extractor.fitImage({ path: "small.png", ...imageRead }, callerLogger)).toEqual(
      smallPngFit(png),
    )
    expect(spawn).toHaveBeenCalledTimes(1)
  }, 60_000)

  it("refuses a TIFF saved under an image name instead of re-encoding it", async () => {
    const { vaultPath, extractor, callerLogger } = await startRealExtractor("probe-pdf-child-tiff-")
    // Without the child's loader allowlist, sharp reads this TIFF and the fit re-encodes it as a
    // JPEG, so only the allowlist can refuse it.
    const tiff = await sharp({
      create: { width: 40, height: 30, channels: 3, background: { r: 10, g: 20, b: 30 } },
    })
      .tiff()
      .toBuffer()
    await writeFile(join(vaultPath, "scan.png"), tiff)

    const tiffRead = extractor.fitImage(
      { path: "scan.png", maxImageOutputBytes: IMAGE_BUDGET_BYTES },
      callerLogger,
    )
    expect(await tiffRead.catch(errorRecord)).toEqual({
      name: "Error",
      message:
        "could not decode image (the file is empty, damaged, not a JPEG, PNG, GIF or WebP image, or over about 268 million pixels)",
      cause: "[Error]: Input buffer contains unsupported image format",
    })
  }, 60_000)

  it.each([
    { label: "JPEG", format: "jpeg" as const, mimeType: "image/jpeg" },
    { label: "WebP", format: "webp" as const, mimeType: "image/webp" },
    { label: "GIF", format: "gif" as const, mimeType: "image/gif" },
  ])(
    "fits a small $label image in a real child, keeping its size, type and bytes",
    async ({ format, mimeType }) => {
      const { vaultPath, extractor } = await startRealExtractor(`probe-pdf-child-${format}-`)
      const image = await sharp({
        create: { width: 40, height: 30, channels: 3, background: { r: 10, g: 20, b: 30 } },
      })
        .toFormat(format)
        .toBuffer()
      await writeFile(join(vaultPath, `small.${format}`), image)

      expect(
        await extractor.fitImage(
          { path: `small.${format}`, maxImageOutputBytes: IMAGE_BUDGET_BYTES },
          logger,
        ),
      ).toEqual({
        fitted: {
          data: image,
          mimeType,
          width: 40,
          height: 30,
          originalWidth: 40,
          originalHeight: 30,
          recompressed: false,
        },
        fileBytes: image.length,
      })
    },
    60_000,
  )

  it.skipIf(process.platform !== "linux")(
    "stops rendering a page of two million drawing operators and renders the next PDF on a new child",
    async () => {
      const { vaultPath, extractor, callerLogger, dataLimitLogs } = await startRealExtractor(
        "probe-pdf-child-operators-",
      )
      await writeFile(join(vaultPath, "operators.pdf"), buildManyOperatorPdf(2_000_000))
      const rectanglePdf = buildPdfFromPages([{ content: FILLED_RECTANGLE_CONTENT }])
      await writeFile(join(vaultPath, "rectangle.pdf"), rectanglePdf)
      const pagesRead = { maxImageOutputBytes: IMAGE_BUDGET_BYTES, maxPdfRenderPages: 5 }

      await expect(
        extractor.renderPages({ path: "operators.pdf", ...pagesRead }, callerLogger),
      ).rejects.toThrow(
        pdfFailureError(
          'PDF page rendering stopped: "operators.pdf" could not be completed; split or re-export the PDF',
          "pdf-resource",
        ),
      )
      expect(
        await extractor.renderPages({ path: "rectangle.pdf", ...pagesRead }, callerLogger),
      ).toEqual({
        pages: [renderedLetterPage(1)],
        title: undefined,
        totalPages: 1,
        fileBytes: rectanglePdf.length,
        pageFailures: [],
      })
      expect(spawn).toHaveBeenCalledTimes(2)
      const childPids = dataLimitLogs.map((dataLimitLog) => dataLimitLog.childPid)
      expect(new Set(childPids).size).toBe(2)
    },
    60_000,
  )

  it.skipIf(process.platform !== "linux")(
    "fits a 48-megapixel progressive JPEG through several decodes within the data limit",
    async () => {
      const { vaultPath, extractor } = await startRealExtractor("probe-pdf-child-progressive-")
      // Decoding it keeps every coefficient of the image. The budget is one no 1568-pixel encode
      // fits, so the fit decodes it again for each smaller size; with libvips' operation cache on,
      // earlier decodes stay alive and pass the data limit, so this read succeeds only when the
      // child turned the cache off before it.
      const smallBudgetBytes = 5_000
      const jpeg = await sharp({
        create: { width: 8000, height: 6000, channels: 3, background: { r: 200, g: 100, b: 50 } },
      })
        .jpeg({ progressive: true })
        .toBuffer()
      await writeFile(join(vaultPath, "progressive.jpg"), jpeg)

      expect(
        await extractor.fitImage(
          { path: "progressive.jpg", maxImageOutputBytes: smallBudgetBytes },
          logger,
        ),
      ).toEqual({
        fitted: {
          data: expect.any(Buffer),
          mimeType: "image/jpeg",
          width: 1097,
          height: 823,
          originalWidth: 8000,
          originalHeight: 6000,
          recompressed: true,
        },
        fileBytes: jpeg.length,
      })
      expect(spawn).toHaveBeenCalledTimes(1)
    },
    60_000,
  )

  it.skipIf(process.platform !== "linux")(
    "starts a child whose data footprint stays below 1,200 MiB",
    async () => {
      const { vaultPath, extractor, callerLogger, dataLimitLogs } = await startRealExtractor(
        "probe-pdf-child-footprint-",
      )
      const png = await writeSmallPng(vaultPath)

      expect(
        await extractor.fitImage(
          { path: "small.png", maxImageOutputBytes: IMAGE_BUDGET_BYTES },
          callerLogger,
        ),
      ).toEqual(smallPngFit(png))
      expect(dataLimitLogs).toEqual([
        { childPid: expect.any(Number), startupDataKiB: expect.any(Number) },
      ])
      // Loading the PDF canvas before the limit is applied would add about 1 GiB of reserved data
      // to this footprint, and the limit is set above it.
      expect(dataLimitLogs[0]?.startupDataKiB).toBeLessThan(1200 * 1024)
    },
    15_000,
  )
})

describe("PDF extraction ownership", () => {
  it("preserves system error metadata for the caller's repair guidance", async () => {
    const { extractor, child } = startControlledExtractor()
    const request = extractor.readText({ path: "locked.pdf" }, logger)
    const rejected = expect(request.catch(errorRecord)).resolves.toEqual({
      name: "Error",
      message: "permission denied",
      code: "EACCES",
      syscall: "open",
      cause: undefined,
    })
    await ready(child)
    child.emit("message", {
      kind: "failure",
      requestId: 0,
      name: "Error",
      message: "permission denied",
      systemError: { code: "EACCES", syscall: "open" },
    })
    await rejected
    expect(child.kill).not.toHaveBeenCalled()
  })
  it("rebuilds a library failure under its own name, then reuses the reader", async () => {
    const { extractor, child } = startControlledExtractor()
    const request = extractor.extractForIndex({ path: "one.pdf", firstPage: 1 }, logger)
    const rejected = expect(request.catch(errorRecord)).resolves.toEqual({
      name: "UnknownErrorException",
      message: "controlled parser failure",
      cause: "[Error]: inner reason",
    })
    await ready(child)
    child.emit("message", {
      kind: "failure",
      requestId: 0,
      name: "UnknownErrorException",
      message: "controlled parser failure",
      cause: "[Error]: inner reason",
    })
    await rejected
    expect(child.kill).not.toHaveBeenCalled()
    const recovery = extractor.extractForIndex({ path: "next.pdf", firstPage: 1 }, logger)
    await vi.waitFor(() => expect(child.send).toHaveBeenCalledTimes(2))
    finishIndex(child, 1)
    expect(await recovery).toEqual({
      status: "extracted",
      result: { text: "indexed", totalPages: 1 },
    })
    expect(spawn).toHaveBeenCalledTimes(1)
  })
  it("starts a fresh child when the idle reader's IPC channel has closed", async () => {
    const { extractor, child, children } = startControlledExtractor()
    const first = extractor.readText({ path: "first.pdf" }, logger)
    await ready(child)
    finishRead(child, 0, "first.pdf")
    expect(await first).toEqual({ kind: "text", path: "first.pdf", text: "read text" })
    // The channel closed between jobs; the exit event that marks the reader ended is still to come.
    Object.assign(child, { connected: false })
    const replacement = createControlledChild(5678)
    children.push(replacement)
    vi.mocked(spawn).mockReturnValueOnce(replacement)
    const second = extractor.readText({ path: "second.pdf" }, logger)
    await vi.waitFor(() => expect(spawn).toHaveBeenCalledTimes(2))
    await ready(replacement)
    finishRead(replacement, 1, "second.pdf")
    expect(await second).toEqual({ kind: "text", path: "second.pdf", text: "read text" })
    expect(child.send).toHaveBeenCalledTimes(1)
  })
  it("rejects the job and logs the cause when spawn itself throws", async () => {
    const { extractor, child, children } = startControlledExtractor()
    const spawnError = Object.assign(new Error("spawn ENOMEM"), { code: "ENOMEM" })
    vi.mocked(spawn).mockImplementationOnce(() => {
      throw spawnError
    })
    const callerLogger = { ...logger, error: vi.fn() }

    await expect(extractor.readText({ path: "first.pdf" }, callerLogger)).rejects.toThrow(
      pdfFailureError('PDF reader could not start: "first.pdf"; retry later', "pdf-start"),
    )
    expect(callerLogger.error).toHaveBeenCalledExactlyOnceWith(
      "PDF extraction child could not be spawned",
      { path: "first.pdf", error: "[Error]: spawn ENOMEM" },
    )
    const replacement = createControlledChild(5678)
    children.push(replacement)
    vi.mocked(spawn).mockReturnValueOnce(replacement)
    const recovery = extractor.readText({ path: "second.pdf" }, callerLogger)
    await vi.waitFor(() => expect(spawn).toHaveBeenCalledTimes(2))
    await ready(replacement)
    finishRead(replacement, 1, "second.pdf")
    expect(await recovery).toEqual({ kind: "text", path: "second.pdf", text: "read text" })
    expect(child.send).not.toHaveBeenCalled()
  })
  it("starts the child with this process's Node flags, its own heap limit last, and a minimal environment", async () => {
    vi.stubEnv("VAULT_PATH", "/other-vault")
    vi.stubEnv("INDEX_DB_PATH", "/other-data/index.db")
    vi.stubEnv("OBSIDIAN_SYNC", "true")
    vi.stubEnv("XDG_CONFIG_HOME", "/other-config")
    vi.stubEnv("NODE_OPTIONS", "--inspect=127.0.0.1:0 --max-old-space-size=128")
    vi.stubEnv("ESBUILD_WORKER_THREADS", "1")
    vi.stubEnv("MCP_AUTH_TOKEN", "test-token-that-must-not-reach-the-child")
    vi.stubEnv("VAULT_PASSWORD", "test-password-that-must-not-reach-the-child")
    onTestFinished(() => {
      vi.unstubAllEnvs()
    })
    const execArgvDescriptor = Object.getOwnPropertyDescriptor(process, "execArgv")

    if (!execArgvDescriptor) throw new Error("process.execArgv has no descriptor")
    // A server run with a larger heap than the child's, so the child's own limit must come last.
    Object.defineProperty(process, "execArgv", {
      value: ["--enable-source-maps", "--max-old-space-size=4096"],
    })
    onTestFinished(() => {
      Object.defineProperty(process, "execArgv", execArgvDescriptor)
    })
    const { extractor, child } = startControlledExtractor()
    const launch = captureChildLaunch(child)
    const result = extractor.extractForIndex({ path: "one.pdf", firstPage: 1 }, logger)
    await ready(child)
    finishIndex(child, 0)
    await result

    expect(spawn).toHaveBeenCalledTimes(1)
    // The child receives the extractor's vault path rather than an ambient vault setting.
    const inheritedNames = [
      "HOME",
      "INDEX_DB_PATH",
      "LANG",
      "OBSIDIAN_SYNC",
      "PATH",
      "TMPDIR",
      "TZ",
      "XDG_CONFIG_HOME",
    ].filter((name) => process.env[name] !== undefined)
    expect(launch).toHaveBeenCalledExactlyOnceWith({
      command: process.execPath,
      args: [
        "--enable-source-maps",
        "--max-old-space-size=4096",
        "--max-old-space-size=512",
        fileURLToPath(new URL("../pdf-extraction-child.ts", import.meta.url)),
      ],
      stdio: ["ignore", "ignore", "ignore", "ipc"],
      envNames: [
        ...inheritedNames,
        "ESBUILD_WORKER_THREADS",
        "LOG_DIR",
        "MALLOC_ARENA_MAX",
        "VAULT_PATH",
      ].toSorted(),
      logDir: "none",
      nodeOptions: undefined,
      esbuildWorkerThreads: "0",
      mallocArenaMax: "2",
      vaultPath: "/vault",
    })
  })

  it("logs unavailable OOM preference once across reader reuse", async () => {
    const { extractor, child } = startControlledExtractor()
    const requestLogger = { ...logger, warn: vi.fn() }
    const callerLogger = { ...logger, child: vi.fn(() => requestLogger) }
    const first = extractor.readText({ path: "first.pdf" }, callerLogger)
    child.emit("message", {
      kind: "ready",
      oomPreference: "unavailable",
      oomPreferenceError: "[Error]: EACCES: permission denied, open '/proc/self/oom_score_adj'",
    })
    finishRead(child, 0, "first.pdf")
    expect(await first).toEqual({ kind: "text", path: "first.pdf", text: "read text" })
    const second = extractor.readText({ path: "second.pdf" }, callerLogger)
    await vi.waitFor(() => expect(child.send).toHaveBeenCalledTimes(2))
    finishRead(child, 1, "second.pdf")
    expect(await second).toEqual({ kind: "text", path: "second.pdf", text: "read text" })
    expect(requestLogger.warn).toHaveBeenCalledExactlyOnceWith(
      "PDF child OOM preference unavailable",
      {
        childPid: 1234,
        error: "[Error]: EACCES: permission denied, open '/proc/self/oom_score_adj'",
      },
    )
    expect(spawn).toHaveBeenCalledTimes(1)
  })

  it("reuses a reader with applied OOM preference without warning", async () => {
    const { extractor, child } = startControlledExtractor()
    const requestLogger = { ...logger, warn: vi.fn() }
    const callerLogger = { ...logger, child: vi.fn(() => requestLogger) }
    const first = extractor.readText({ path: "first.pdf" }, callerLogger)
    child.emit("message", { kind: "ready", oomPreference: "applied" })
    finishRead(child, 0, "first.pdf")
    expect(await first).toEqual({ kind: "text", path: "first.pdf", text: "read text" })
    const second = extractor.readText({ path: "second.pdf" }, callerLogger)
    await vi.waitFor(() => expect(child.send).toHaveBeenCalledTimes(2))
    finishRead(child, 1, "second.pdf")
    expect(await second).toEqual({ kind: "text", path: "second.pdf", text: "read text" })
    expect(requestLogger.warn).not.toHaveBeenCalled()
    expect(spawn).toHaveBeenCalledTimes(1)
  })

  it.each([
    { signal: "SIGABRT" as const },
    { signal: "SIGTRAP" as const },
    { signal: "SIGKILL" as const },
  ])(
    "records $signal in two log lines without diagnosing its cause and replaces the child",
    async ({ signal }) => {
      const { extractor, child, children } = startControlledExtractor()
      const replacement = createControlledChild(1235)
      children.push(replacement)
      const requestLogger = { ...logger, warn: vi.fn() }
      const callerLogger = { ...logger, child: vi.fn(() => requestLogger) }
      const request = extractor.readText({ path: "failed.pdf" }, callerLogger)
      vi.mocked(spawn).mockReturnValueOnce(replacement)
      const rejected = expect(request).rejects.toThrow(
        pdfFailureError(stoppedMessage("failed.pdf"), "pdf-resource"),
      )
      await ready(child)
      Object.assign(child, { signalCode: signal })
      child.emit("exit", null, signal)
      await rejected
      await vi.waitFor(() => expect(requestLogger.warn).toHaveBeenCalledTimes(2))
      expect(requestLogger.warn).toHaveBeenNthCalledWith(1, "PDF extraction child failed", {
        path: "failed.pdf",
        kind: "read",
        reason: "exit",
        exitCode: null,
        signal,
      })
      expect(requestLogger.warn).toHaveBeenNthCalledWith(2, "PDF extraction reader discarded", {
        path: "failed.pdf",
        kind: "read",
        exitCode: null,
        signal,
      })
      const recovery = extractor.readText({ path: "recovered.pdf" }, callerLogger)
      await vi.waitFor(() => expect(spawn).toHaveBeenCalledTimes(2))
      await ready(replacement)
      finishRead(replacement, 1, "recovered.pdf")
      expect(await recovery).toEqual({ kind: "text", path: "recovered.pdf", text: "read text" })
    },
  )

  it("fails the request as a start failure when the child's startup footprint cannot be read", async () => {
    const descriptor = Object.getOwnPropertyDescriptor(process, "platform")

    if (!descriptor) throw new Error("process.platform has no descriptor")
    const { extractor, child } = startControlledExtractor()
    Object.defineProperty(process, "platform", { value: "linux" })
    onTestFinished(() => {
      Object.defineProperty(process, "platform", descriptor)
    })
    const requestLogger = { ...logger, error: vi.fn(), warn: vi.fn() }
    const callerLogger = { ...logger, child: vi.fn(() => requestLogger) }
    // A proc status without a VmData line, so no footprint can be measured.
    vi.mocked(readFile).mockResolvedValueOnce("Name:\tnode\nVmRSS:\t  40000 kB\n")
    const request = extractor.readText({ path: "one.pdf" }, callerLogger)
    const rejection = expect(request).rejects.toThrow(
      pdfFailureError('PDF reader could not start: "one.pdf"; retry later', "pdf-start"),
    )
    await ready(child)
    await rejection
    expect(requestLogger.error).toHaveBeenCalledExactlyOnceWith(
      "PDF child data limit could not be applied",
      { childPid: 1234, error: "[Error]: PDF child data footprint is unavailable" },
    )
    expect(child.send).not.toHaveBeenCalled()
    expect(child.kill).toHaveBeenCalledExactlyOnceWith("SIGKILL")
    child.emit("exit", null, "SIGKILL")
  })

  describe("retiring a child by its data use after a reply", () => {
    // Above the kernel's largest process ID, so a prlimit that escaped its mock reaches no process.
    const UNUSED_PID = 4_194_400
    const STARTUP_DATA_KIB = 100_000
    const RETIRE_ABOVE_KIB = 384 * 1024

    const procStatus = (vmDataKiB: number): string => {
      return `Name:\tnode\nVmData:\t  ${vmDataKiB} kB\nVmRSS:\t  40000 kB\n`
    }

    /** Puts a `prlimit` that succeeds without acting first on PATH, so the limit step passes for
     *  a controlled child that has no real process. */
    const stubPrlimit = async (): Promise<void> => {
      const binPath = await mkdtemp(join(tmpdir(), "probe-pdf-prlimit-stub-"))
      onTestFinished(() => rm(binPath, { recursive: true, force: true }))
      await writeFile(join(binPath, "prlimit"), "#!/bin/sh\nexit 0\n")
      await chmod(join(binPath, "prlimit"), 0o755)
      vi.stubEnv("PATH", [binPath, process.env.PATH].filter(Boolean).join(":"))
      onTestFinished(() => {
        vi.unstubAllEnvs()
      })
    }

    /** A controlled Linux child whose limit step succeeds, and which reads `afterReply` as its
     *  proc status once it has replied: the status text, or the error its read fails with. */
    const startLinuxChild = async (afterReply: string | Error) => {
      const descriptor = Object.getOwnPropertyDescriptor(process, "platform")

      if (!descriptor) throw new Error("process.platform has no descriptor")
      await stubPrlimit()
      const { extractor, child, children } = startControlledExtractor()
      Object.assign(child, { pid: UNUSED_PID })
      Object.defineProperty(process, "platform", { value: "linux" })
      onTestFinished(() => {
        Object.defineProperty(process, "platform", descriptor)
      })
      vi.mocked(readFile).mockResolvedValueOnce(procStatus(STARTUP_DATA_KIB))
      if (afterReply instanceof Error) {
        vi.mocked(readFile).mockRejectedValueOnce(afterReply)
      } else {
        vi.mocked(readFile).mockResolvedValueOnce(afterReply)
      }
      const requestLogger = { ...logger, info: vi.fn(), warn: vi.fn() }
      const callerLogger = { ...logger, child: vi.fn(() => requestLogger) }
      return { extractor, child, children, requestLogger, callerLogger }
    }

    it("replaces a child that a reply leaves above three quarters of its data budget", async () => {
      const { extractor, child, children, requestLogger, callerLogger } = await startLinuxChild(
        procStatus(STARTUP_DATA_KIB + RETIRE_ABOVE_KIB + 1),
      )
      const replacement = createControlledChild(UNUSED_PID + 1)
      children.push(replacement)

      const read = extractor.readText({ path: "held.pdf" }, callerLogger)
      await ready(child)
      finishRead(child, 0, "held.pdf")
      expect(await read).toEqual({ kind: "text", path: "held.pdf", text: "read text" })
      await vi.waitFor(() => expect(child.kill).toHaveBeenCalledExactlyOnceWith("SIGKILL"))
      expect(requestLogger.info).toHaveBeenCalledWith("PDF child retired", {
        childPid: UNUSED_PID,
        dataUseKiB: RETIRE_ABOVE_KIB + 1,
        retireAboveKiB: RETIRE_ABOVE_KIB,
      })
      child.emit("exit", null, "SIGKILL")
      vi.mocked(spawn).mockReturnValue(replacement)
      vi.mocked(readFile)
        .mockResolvedValueOnce(procStatus(STARTUP_DATA_KIB))
        .mockResolvedValueOnce(procStatus(STARTUP_DATA_KIB))
      const next = extractor.readText({ path: "next.pdf" }, callerLogger)
      await vi.waitFor(() => expect(spawn).toHaveBeenCalledTimes(2))
      await ready(replacement)
      finishRead(replacement, 1, "next.pdf")
      expect(await next).toEqual({ kind: "text", path: "next.pdf", text: "read text" })
    })

    it("keeps a child that a reply leaves at three quarters of its data budget", async () => {
      const { extractor, child, requestLogger, callerLogger } = await startLinuxChild(
        procStatus(STARTUP_DATA_KIB + RETIRE_ABOVE_KIB),
      )

      const read = extractor.readText({ path: "kept.pdf" }, callerLogger)
      await ready(child)
      finishRead(child, 0, "kept.pdf")
      expect(await read).toEqual({ kind: "text", path: "kept.pdf", text: "read text" })
      const next = extractor.readText({ path: "next.pdf" }, callerLogger)
      await vi.waitFor(() => expect(child.send).toHaveBeenCalledTimes(2))
      finishRead(child, 1, "next.pdf")
      expect(await next).toEqual({ kind: "text", path: "next.pdf", text: "read text" })
      expect(spawn).toHaveBeenCalledTimes(1)
      expect(child.kill).not.toHaveBeenCalled()
      // The only info line is the limit step's, so no retirement was logged.
      expect(requestLogger.info).toHaveBeenCalledExactlyOnceWith("PDF child data limit applied", {
        childPid: UNUSED_PID,
        startupDataKiB: STARTUP_DATA_KIB,
        dataLimitKiB: STARTUP_DATA_KIB + 512 * 1024,
      })
    })

    it("replaces a child whose data use cannot be read after a reply", async () => {
      const { extractor, child, requestLogger, callerLogger } = await startLinuxChild(
        Object.assign(new Error("ENOENT: no such file"), { code: "ENOENT" }),
      )

      const read = extractor.readText({ path: "unread.pdf" }, callerLogger)
      await ready(child)
      finishRead(child, 0, "unread.pdf")
      expect(await read).toEqual({ kind: "text", path: "unread.pdf", text: "read text" })
      await vi.waitFor(() => expect(child.kill).toHaveBeenCalledExactlyOnceWith("SIGKILL"))
      expect(requestLogger.warn).toHaveBeenCalledExactlyOnceWith(
        "PDF child data use could not be read",
        { childPid: UNUSED_PID, error: "[Error]: ENOENT: no such file" },
      )
      child.emit("exit", null, "SIGKILL")
    })

    it("replaces a child whose proc status has no data line after a reply", async () => {
      const { extractor, child, requestLogger, callerLogger } = await startLinuxChild(
        "Name:\tnode\nVmRSS:\t  40000 kB\n",
      )

      const read = extractor.readText({ path: "unmeasured.pdf" }, callerLogger)
      await ready(child)
      finishRead(child, 0, "unmeasured.pdf")
      expect(await read).toEqual({ kind: "text", path: "unmeasured.pdf", text: "read text" })
      await vi.waitFor(() => expect(child.kill).toHaveBeenCalledExactlyOnceWith("SIGKILL"))
      expect(requestLogger.info).toHaveBeenCalledWith("PDF child retired", {
        childPid: UNUSED_PID,
        dataUseKiB: undefined,
        retireAboveKiB: RETIRE_ABOVE_KIB,
      })
      expect(requestLogger.warn).not.toHaveBeenCalled()
      child.emit("exit", null, "SIGKILL")
    })

    it("replaces a child that a failure reply leaves above three quarters of its data budget", async () => {
      const { extractor, child, requestLogger, callerLogger } = await startLinuxChild(
        procStatus(STARTUP_DATA_KIB + RETIRE_ABOVE_KIB + 1),
      )

      const read = extractor.readText({ path: "failed.pdf" }, callerLogger)
      const rejected = expect(read.catch(errorRecord)).resolves.toEqual({
        name: "Error",
        message: "controlled parser failure",
        cause: undefined,
      })
      await ready(child)
      child.emit("message", {
        kind: "failure",
        requestId: 0,
        name: "Error",
        message: "controlled parser failure",
      })
      await rejected
      await vi.waitFor(() => expect(child.kill).toHaveBeenCalledExactlyOnceWith("SIGKILL"))
      expect(requestLogger.info).toHaveBeenCalledWith("PDF child retired", {
        childPid: UNUSED_PID,
        dataUseKiB: RETIRE_ABOVE_KIB + 1,
        retireAboveKiB: RETIRE_ABOVE_KIB,
      })
      child.emit("exit", null, "SIGKILL")
    })
  })

  it("rejects the job but logs no limit error when close() lands during the Linux limit step", async () => {
    const descriptor = Object.getOwnPropertyDescriptor(process, "platform")

    if (!descriptor) throw new Error("process.platform has no descriptor")
    const { extractor, child } = startControlledExtractor()
    Object.defineProperty(process, "platform", { value: "linux" })
    onTestFinished(() => {
      Object.defineProperty(process, "platform", descriptor)
    })
    const requestLogger = { ...logger, error: vi.fn(), warn: vi.fn() }
    const callerLogger = { ...logger, child: vi.fn(() => requestLogger) }
    const procStatusRead = Promise.withResolvers<string>()
    vi.mocked(readFile).mockReturnValueOnce(procStatusRead.promise)
    const request = extractor.readText({ path: "one.pdf" }, callerLogger)
    const rejection = expect(request).rejects.toThrow(
      pdfFailureError(
        'PDF text extraction stopped: "one.pdf" could not be completed; retry later',
        "pdf-closed",
      ),
    )
    await ready(child)
    await vi.waitFor(() => {
      expect(readFile).toHaveBeenCalledWith("/proc/1234/status", {
        encoding: "utf8",
        signal: expect.any(AbortSignal),
      })
    })
    const closing = extractor.close()
    // The read fails before the killed child's exit arrives, while close() still waits for it.
    procStatusRead.reject(Object.assign(new Error("ENOENT: no such file"), { code: "ENOENT" }))
    await settleEvents()
    child.emit("exit", null, "SIGKILL")
    await closing
    await rejection
    await vi.waitFor(() => expect(requestLogger.warn).toHaveBeenCalledTimes(1))
    expect(requestLogger.warn).toHaveBeenCalledExactlyOnceWith("PDF extraction reader discarded", {
      path: "one.pdf",
      kind: "read",
      exitCode: null,
      signal: null,
    })
    expect(requestLogger.error).not.toHaveBeenCalled()
    expect(child.send).not.toHaveBeenCalled()
  })

  it("holds index requests until startIndexing and serves reads meanwhile", async () => {
    const descriptor = Object.getOwnPropertyDescriptor(process, "platform")

    if (!descriptor) throw new Error("process.platform has no descriptor")
    Object.defineProperty(process, "platform", { value: "darwin" })
    onTestFinished(() => {
      Object.defineProperty(process, "platform", descriptor)
    })
    const child = createControlledChild()
    vi.mocked(spawn).mockReturnValue(child)
    const extractor = createPdfExtractor({ vaultPath: "/vault", maxFileBytes: 1_000_000 })
    onTestFinished(async () => {
      const closing = extractor.close()
      child.emit("exit", null, "SIGKILL")
      await closing
    })
    const held = extractor.extractForIndex({ path: "held.pdf", firstPage: 1 }, logger)
    const read = extractor.readText({ path: "read.pdf" }, logger)
    await ready(child)
    await vi.waitFor(() => expect(child.send).toHaveBeenCalledTimes(1))
    expect(child.send).toHaveBeenLastCalledWith(
      {
        kind: "read",
        path: "read.pdf",
        startLine: undefined,
        limit: undefined,
        vaultPath: "/vault",
        maxFileBytes: 1_000_000,
        requestId: 1,
        deadlineAt: expect.any(Number),
      },
      expect.any(Function),
    )
    finishRead(child, 1, "read.pdf")
    expect(await read).toEqual({ kind: "text", path: "read.pdf", text: "read text" })
    // The index request stays queued after the read, until indexing starts.
    await vi.waitFor(() => expect(child.send).toHaveBeenCalledTimes(1))
    extractor.startIndexing()
    await vi.waitFor(() => expect(child.send).toHaveBeenCalledTimes(2))
    expect(child.send).toHaveBeenLastCalledWith(
      {
        kind: "index",
        firstPage: 1,
        path: "held.pdf",
        vaultPath: "/vault",
        maxFileBytes: 1_000_000,
        requestId: 0,
        deadlineAt: expect.any(Number),
      },
      expect.any(Function),
    )
    finishIndex(child, 0, "held")
    expect(await held).toEqual({ status: "extracted", result: { text: "held", totalPages: 1 } })
  })

  it("runs a queued read before queued indexing after the current extraction", async () => {
    const { extractor, child } = startControlledExtractor()
    const active = extractor.extractForIndex({ path: "active.pdf", firstPage: 1 }, logger)
    const queued = extractor.extractForIndex({ path: "queued.pdf", firstPage: 1 }, logger)
    const read = extractor.readText({ path: "read.pdf", startLine: 2, limit: 3 }, logger)
    await ready(child)
    expect(child.send).toHaveBeenCalledTimes(1)
    finishIndex(child, 0)
    await active
    await vi.waitFor(() => expect(child.send).toHaveBeenCalledTimes(2))
    expect(child.send).toHaveBeenLastCalledWith(
      {
        kind: "read",
        path: "read.pdf",
        startLine: 2,
        limit: 3,
        vaultPath: "/vault",
        maxFileBytes: 1_000_000,
        requestId: 2,
        deadlineAt: expect.any(Number),
      },
      expect.any(Function),
    )
    finishRead(child, 2, "read.pdf")
    expect(await read).toEqual({ kind: "text", path: "read.pdf", text: "read text" })
    await vi.waitFor(() => expect(child.send).toHaveBeenCalledTimes(3))
    finishIndex(child, 1, "queued")
    expect(await queued).toEqual({ status: "extracted", result: { text: "queued", totalPages: 1 } })
  })

  it("serves a tool read, then a PDF's first index read, then later pages in the order they arrived", async () => {
    const { extractor, child } = startControlledExtractor()
    const served: string[] = []
    vi.mocked(child.send).mockImplementation((message) => {
      const { kind, path, requestId } = pdfRequestSchema.parse(message)
      served.push(path)
      setImmediate(() => {
        if (kind === "read") finishRead(child, requestId, path)
        else finishIndex(child, requestId)
      })
      return true
    })

    const requests = [
      extractor.extractForIndex({ path: "active.pdf", firstPage: 1 }, logger),
      extractor.extractForIndex({ path: "later pages of a.pdf", firstPage: 14 }, logger),
      extractor.extractForIndex({ path: "later pages of b.pdf", firstPage: 20 }, logger),
      extractor.extractForIndex({ path: "first read.pdf", firstPage: 1 }, logger),
      extractor.readText({ path: "tool read.pdf" }, logger),
    ]
    await ready(child)
    await Promise.all(requests)

    expect(served).toEqual([
      "active.pdf",
      "tool read.pdf",
      "first read.pdf",
      "later pages of a.pdf",
      "later pages of b.pdf",
    ])
  })

  it("keeps a queued index job past sixty seconds behind reads", async () => {
    vi.useFakeTimers()
    const { extractor, child } = startControlledExtractor()
    const active = extractor.readText({ path: "active.pdf" }, logger)
    const queued = extractor.extractForIndex({ path: "queued.pdf", firstPage: 1 }, logger)
    const first = extractor.readText({ path: "first.pdf" }, logger)
    const second = extractor.readText({ path: "second.pdf" }, logger)
    const third = extractor.readText({ path: "third.pdf" }, logger)
    await ready(child)
    await vi.advanceTimersByTimeAsync(19_000)
    finishRead(child, 0, "active.pdf")
    await active
    await vi.advanceTimersByTimeAsync(19_000)
    finishRead(child, 2, "first.pdf")
    await first
    await vi.advanceTimersByTimeAsync(19_000)
    finishRead(child, 3, "second.pdf")
    await second
    await vi.advanceTimersByTimeAsync(19_000)
    finishRead(child, 4, "third.pdf")
    await third
    await vi.advanceTimersByTimeAsync(0)
    expect(child.send).toHaveBeenCalledTimes(5)
    expect(child.send).toHaveBeenLastCalledWith(
      {
        kind: "index",
        firstPage: 1,
        path: "queued.pdf",
        vaultPath: "/vault",
        maxFileBytes: 1_000_000,
        requestId: 1,
        deadlineAt: expect.any(Number),
      },
      expect.any(Function),
    )
    finishIndex(child, 1, "late index")
    expect(await queued).toEqual({
      status: "extracted",
      result: { text: "late index", totalPages: 1 },
    })
  })

  it("cancels a changed PDF's queued read of later pages and serves the change", async () => {
    const { extractor, child } = startControlledExtractor()
    const active = extractor.extractForIndex({ path: "active.pdf", firstPage: 1 }, logger)
    const laterPages = extractor.extractForIndex({ path: "changed.pdf", firstPage: 14 }, logger)
    const changedFile = extractor.extractForIndex(
      { path: "changed.pdf", firstPage: 1, coalesce: true },
      logger,
    )

    expect(await laterPages).toEqual({ status: "cancelled" })
    await ready(child)
    finishIndex(child, 0, "active")
    expect(await active).toEqual({ status: "extracted", result: { text: "active", totalPages: 1 } })
    await vi.waitFor(() => expect(child.send).toHaveBeenCalledTimes(2))
    finishIndex(child, 2, "changed file")
    expect(await changedFile).toEqual({
      status: "extracted",
      result: { text: "changed file", totalPages: 1 },
    })
  })

  it("coalesces only the queued index update for the same PDF", async () => {
    const { extractor, child } = startControlledExtractor()
    const active = extractor.extractForIndex({ path: "same.pdf", firstPage: 1 }, logger)
    const otherPath = extractor.extractForIndex({ path: "other.pdf", firstPage: 1 }, logger)
    const samePathRead = extractor.readText({ path: "same.pdf" }, logger)
    const oldUpdate = extractor.extractForIndex(
      { path: "same.pdf", firstPage: 1, coalesce: true },
      logger,
    )
    const oldCancellation = expect(oldUpdate).resolves.toEqual({ status: "cancelled" })
    const latestUpdate = extractor.extractForIndex(
      { path: "same.pdf", firstPage: 1, coalesce: true },
      logger,
    )
    // Observe rejected decoys immediately if a regression settles the wrong queued job.
    const queuedResults = Promise.allSettled([otherPath, samePathRead, latestUpdate])
    await oldCancellation
    await ready(child)
    finishIndex(child, 0, "active")
    expect(await active).toEqual({ status: "extracted", result: { text: "active", totalPages: 1 } })
    await vi.waitFor(() => expect(child.send).toHaveBeenCalledTimes(2))
    expect(child.send).toHaveBeenLastCalledWith(
      {
        kind: "read",
        path: "same.pdf",
        startLine: undefined,
        limit: undefined,
        vaultPath: "/vault",
        maxFileBytes: 1_000_000,
        requestId: 2,
        deadlineAt: expect.any(Number),
      },
      expect.any(Function),
    )
    finishRead(child, 2, "same.pdf")
    expect(await samePathRead).toEqual({ kind: "text", path: "same.pdf", text: "read text" })
    await vi.waitFor(() => expect(child.send).toHaveBeenCalledTimes(3))
    expect(child.send).toHaveBeenLastCalledWith(
      {
        kind: "index",
        firstPage: 1,
        path: "other.pdf",
        vaultPath: "/vault",
        maxFileBytes: 1_000_000,
        requestId: 1,
        deadlineAt: expect.any(Number),
      },
      expect.any(Function),
    )
    finishIndex(child, 1, "other path")
    expect(await otherPath).toEqual({
      status: "extracted",
      result: { text: "other path", totalPages: 1 },
    })
    await vi.waitFor(() => expect(child.send).toHaveBeenCalledTimes(4))
    expect(child.send).toHaveBeenLastCalledWith(
      {
        kind: "index",
        firstPage: 1,
        path: "same.pdf",
        vaultPath: "/vault",
        maxFileBytes: 1_000_000,
        requestId: 4,
        deadlineAt: expect.any(Number),
      },
      expect.any(Function),
    )
    finishIndex(child, 4, "latest")
    expect(await latestUpdate).toEqual({
      status: "extracted",
      result: { text: "latest", totalPages: 1 },
    })
    await queuedResults
  })

  it("reaps a reader after an IPC send failure before dispatching queued recovery", async () => {
    const { extractor, child, children } = startControlledExtractor()
    const send = vi.fn((_request: unknown, callback: (error: Error) => void) => {
      callback(new Error("controlled IPC send failure"))
      return false
    })
    Object.assign(child, { send })
    const replacement = createControlledChild(5678)
    children.push(replacement)
    const failed = extractor.readText({ path: "failed.pdf" }, logger)
    vi.mocked(spawn).mockReturnValueOnce(replacement)
    // The request never reached the child, so the caller is told to retry, not to split the PDF.
    const rejection = expect(failed).rejects.toThrow(
      pdfFailureError('PDF reader could not start: "failed.pdf"; retry later', "pdf-start"),
    )
    const recovery = extractor.readText({ path: "recovered.pdf" }, logger)
    await ready(child)
    await rejection
    expect(send).toHaveBeenCalledTimes(1)
    expect(child.kill).toHaveBeenCalledExactlyOnceWith("SIGKILL")
    expect(spawn).toHaveBeenCalledTimes(1)
    child.emit("exit", null, "SIGKILL")
    await vi.waitFor(() => expect(spawn).toHaveBeenCalledTimes(2))
    await ready(replacement)
    finishRead(replacement, 1, "recovered.pdf")
    expect(await recovery).toEqual({ kind: "text", path: "recovered.pdf", text: "read text" })
  })

  it("recovers from a spawn error with no PID without waiting for an exit event", async () => {
    const { extractor, child, children } = startControlledExtractor()
    Object.assign(child, { pid: undefined })
    const failed = extractor.readText({ path: "failed.pdf" }, logger)
    const rejection = expect(failed).rejects.toThrow(
      pdfFailureError('PDF reader could not start: "failed.pdf"; retry later', "pdf-start"),
    )
    const replacement = createControlledChild(5678)
    children.push(replacement)
    vi.mocked(spawn).mockReturnValueOnce(replacement)
    const recovery = extractor.readText({ path: "recovered.pdf" }, logger)
    child.emit("error", Object.assign(new Error("spawn failed"), { code: "ENOENT" }))
    await rejection
    expect(child.kill).not.toHaveBeenCalled()
    expect(child.send).not.toHaveBeenCalled()
    await vi.waitFor(() => expect(spawn).toHaveBeenCalledTimes(2))
    await ready(replacement)
    finishRead(replacement, 1, "recovered.pdf")
    expect(await recovery).toEqual({ kind: "text", path: "recovered.pdf", text: "read text" })
  })

  it("replaces a child that already exited without overlapping it", async () => {
    const { extractor, child, children } = startControlledExtractor()
    const failed = extractor.readText({ path: "broken.pdf" }, logger)
    const replacement = createControlledChild(5678)
    children.push(replacement)
    vi.mocked(spawn).mockReturnValueOnce(replacement)
    const rejection = expect(failed).rejects.toThrow(
      pdfFailureError(stoppedMessage("broken.pdf"), "pdf-resource"),
    )
    const recovery = extractor.readText({ path: "recovered.pdf" }, logger)
    await ready(child)
    child.emit("exit", 1, null)
    await rejection
    await vi.waitFor(() => expect(spawn).toHaveBeenCalledTimes(2))
    await ready(replacement)
    finishRead(replacement, 1, "recovered.pdf")
    expect(await recovery).toEqual({ kind: "text", path: "recovered.pdf", text: "read text" })
  })

  it.each([
    { label: "disconnect", event: "disconnect", args: [] },
    { label: "process error", event: "error", args: [new Error("reader failed")] },
  ])("reaps an active child's $label before starting its replacement", async ({ event, args }) => {
    const { extractor, child, children } = startControlledExtractor()
    const failed = extractor.readText({ path: "broken.pdf" }, logger)
    const replacement = createControlledChild(5678)
    children.push(replacement)
    vi.mocked(spawn).mockReturnValueOnce(replacement)
    const rejection = expect(failed).rejects.toThrow(
      pdfFailureError(stoppedMessage("broken.pdf"), "pdf-resource"),
    )
    const recovery = extractor.readText({ path: "recovered.pdf" }, logger)
    await ready(child)
    child.emit(event, ...args)
    await rejection
    expect(spawn).toHaveBeenCalledTimes(1)
    expect(child.kill).toHaveBeenCalledWith("SIGKILL")
    child.emit("exit", null, "SIGKILL")
    await vi.waitFor(() => expect(spawn).toHaveBeenCalledTimes(2))
    await ready(replacement)
    finishRead(replacement, 1, "recovered.pdf")
    expect(await recovery).toEqual({ kind: "text", path: "recovered.pdf", text: "read text" })
  })

  it("retains the reader-start diagnosis when the child fails before readiness", async () => {
    const { extractor, child } = startControlledExtractor()
    const request = extractor.readText({ path: "one.pdf" }, logger)
    const rejection = expect(request).rejects.toThrow(
      pdfFailureError('PDF reader could not start: "one.pdf"; retry later', "pdf-start"),
    )
    child.emit("exit", 1, null)
    await rejection
    expect(child.send).not.toHaveBeenCalled()
  })

  it.each([
    {
      label: "an invalid message",
      reply: { kind: "read-result", requestId: 0, result: "invalid" },
    },
    {
      label: "another request's result",
      reply: {
        kind: "read-result",
        requestId: 99,
        result: { kind: "text", path: "one.pdf", text: "wrong request" },
      },
    },
    {
      label: "an index result for a read",
      reply: {
        kind: "index-result",
        requestId: 0,
        result: { text: "wrong operation", totalPages: 1 },
      },
    },
    { label: "duplicate readiness", reply: { kind: "ready", oomPreference: "unsupported" } },
  ])("discards a reader that sends $label and tells the caller to retry", async ({ reply }) => {
    const { extractor, child } = startControlledExtractor()
    const request = extractor.readText({ path: "one.pdf" }, logger)
    // A protocol break says nothing about the PDF, so the caller is not told to split it.
    const rejection = expect(request).rejects.toThrow(
      pdfFailureError(
        'PDF text extraction stopped: "one.pdf" could not be completed; retry later',
        "pdf-protocol",
      ),
    )
    await ready(child)
    child.emit("message", reply)
    await rejection
    expect(child.kill).toHaveBeenCalledTimes(1)
    expect(child.kill).toHaveBeenCalledWith("SIGKILL")
    child.emit("exit", null, "SIGKILL")
  })

  it.each([
    { label: "the page the read began at", nextPage: 5 },
    { label: "a page before it", nextPage: 4 },
    { label: "a page past the last one search reads", nextPage: 2_001 },
  ])("discards a reader whose index result goes on from $label", async ({ nextPage }) => {
    const { extractor, child } = startControlledExtractor()
    const request = extractor.extractForIndex({ path: "long.pdf", firstPage: 5 }, logger)
    const rejection = expect(request).rejects.toThrow(
      pdfFailureError(
        'PDF text extraction stopped: "long.pdf" could not be completed; retry later',
        "pdf-protocol",
      ),
    )
    await ready(child)
    child.emit("message", {
      kind: "index-result",
      requestId: 0,
      result: { text: "page text", totalPages: 3_000, nextPage },
    })
    await rejection
    expect(child.kill).toHaveBeenCalledTimes(1)
    expect(child.kill).toHaveBeenCalledWith("SIGKILL")
    child.emit("exit", null, "SIGKILL")
  })

  it.each([
    { label: "the page right after the one the read began at", nextPage: 6 },
    { label: "the last page search reads", nextPage: 2_000 },
  ])("accepts an index result that goes on from $label", async ({ nextPage }) => {
    const { extractor, child } = startControlledExtractor()
    const request = extractor.extractForIndex({ path: "long.pdf", firstPage: 5 }, logger)
    await ready(child)
    child.emit("message", {
      kind: "index-result",
      requestId: 0,
      result: { text: "page text", totalPages: 3_000, nextPage },
    })
    expect(await request).toEqual({
      status: "extracted",
      result: { text: "page text", totalPages: 3_000, nextPage },
    })
    expect(child.kill).not.toHaveBeenCalled()
  })

  it("terminates an active extraction at the deadline and settles it once", async () => {
    vi.useFakeTimers()
    const { extractor, child } = startControlledExtractor()
    const request = extractor.readText({ path: "slow.pdf" }, logger)
    const rejection = expect(request).rejects.toThrow(
      pdfFailureError(stoppedMessage("slow.pdf"), "pdf-resource"),
    )
    await ready(child)
    await vi.advanceTimersByTimeAsync(19_999)
    expect(child.kill).not.toHaveBeenCalled()
    await vi.advanceTimersByTimeAsync(1)
    await rejection
    child.emit("message", {
      kind: "read-result",
      requestId: 0,
      result: { kind: "text", text: "late", path: "slow.pdf" },
    })
    child.emit("disconnect")
    child.emit("exit", null, "SIGKILL")
    expect(child.kill).toHaveBeenCalledTimes(1)
    await vi.advanceTimersByTimeAsync(60_000)
    expect(spawn).toHaveBeenCalledTimes(1)
  })

  it("gives the caller a reply that was waiting unread when the deadline fired", async () => {
    vi.useFakeTimers()
    const { extractor, child } = startControlledExtractor()
    const request = extractor.readText({ path: "waited.pdf" }, logger)
    await ready(child)

    // Both happen in one turn of the event loop, as after a blocked main
    // thread: the deadline timer runs first, then the reply is read
    vi.advanceTimersByTime(20_000)
    finishRead(child, 0, "waited.pdf")

    expect(await request).toEqual({ kind: "text", path: "waited.pdf", text: "read text" })
    await vi.advanceTimersByTimeAsync(1)
    expect(child.kill).not.toHaveBeenCalled()
  })

  it("classifies a deadline before readiness as a reader-start failure", async () => {
    vi.useFakeTimers()
    const { extractor, child } = startControlledExtractor()
    const request = extractor.readText({ path: "slow-start.pdf" }, logger)
    const rejection = expect(request.catch(errorRecord)).resolves.toEqual({
      name: "Error",
      message: 'PDF reader could not start: "slow-start.pdf"; retry later',
      pdfFailure: "pdf-start",
      cause: undefined,
    })
    await vi.advanceTimersByTimeAsync(19_999)
    expect(child.kill).not.toHaveBeenCalled()
    await vi.advanceTimersByTimeAsync(1)
    await rejection
    expect(child.send).not.toHaveBeenCalled()
    expect(child.kill).toHaveBeenCalledExactlyOnceWith("SIGKILL")
    child.emit("exit", null, "SIGKILL")
  })

  it("classifies readiness that was waiting unread at the deadline as a reader-start failure", async () => {
    vi.useFakeTimers()
    const { extractor, child } = startControlledExtractor()
    const request = extractor.readText({ path: "late-start.pdf" }, logger)
    const rejection = expect(request.catch(errorRecord)).resolves.toEqual({
      name: "Error",
      message: 'PDF reader could not start: "late-start.pdf"; retry later',
      pdfFailure: "pdf-start",
      cause: undefined,
    })

    // Both happen in one turn of the event loop, as after a blocked main
    // thread: the deadline timer runs first, then `ready` is read
    vi.advanceTimersByTime(20_000)
    child.emit("message", { kind: "ready", oomPreference: "unsupported" })

    await rejection
    // The late readiness did reach the extractor, which sent the request
    expect(child.send).toHaveBeenCalledTimes(1)
    child.emit("exit", null, "SIGKILL")
  })

  it("expires a read that waits sixty seconds behind earlier reads", async () => {
    vi.useFakeTimers()
    const { extractor, child } = startControlledExtractor()
    const active = extractor.extractForIndex({ path: "active.pdf", firstPage: 1 }, logger)
    const first = extractor.readText({ path: "first.pdf" }, logger)
    const second = extractor.readText({ path: "second.pdf" }, logger)
    const third = extractor.readText({ path: "third.pdf" }, logger)
    const expired = extractor.readText({ path: "expired.pdf" }, logger)
    const rejection = expect(expired).rejects.toThrow(
      pdfFailureError(
        'PDF text extraction stopped: "expired.pdf" could not be completed; retry later',
        "pdf-queue",
      ),
    )
    await ready(child)
    await vi.advanceTimersByTimeAsync(19_000)
    finishIndex(child, 0)
    await active
    await vi.advanceTimersByTimeAsync(19_000)
    finishRead(child, 1, "first.pdf")
    await first
    await vi.advanceTimersByTimeAsync(19_000)
    finishRead(child, 2, "second.pdf")
    await second
    await vi.advanceTimersByTimeAsync(3_000)
    await rejection
    finishRead(child, 3, "third.pdf")
    await third
    await vi.advanceTimersByTimeAsync(0)
    expect(child.send).toHaveBeenCalledTimes(4)
    expect(child.kill).not.toHaveBeenCalled()
  })

  it("rejects active, queued and future work during shutdown", async () => {
    const { extractor, child } = startControlledExtractor()
    const active = extractor.readText({ path: "active.pdf" }, logger)
    const queued = extractor.readText({ path: "queued.pdf" }, logger)
    const activeRejection = expect(active).rejects.toThrow(
      pdfFailureError(
        'PDF text extraction stopped: "active.pdf" could not be completed; retry later',
        "pdf-closed",
      ),
    )
    const queuedRejection = expect(queued).rejects.toThrow(
      pdfFailureError(
        'PDF text extraction stopped: "queued.pdf" could not be completed; retry later',
        "pdf-closed",
      ),
    )
    await ready(child)
    const closing = extractor.close()
    const closed = vi.fn()
    // Observe settlement without awaiting it before the child's exit event.
    const observedClose = closing.then(closed)
    await activeRejection
    await queuedRejection
    expect(child.kill).toHaveBeenCalledTimes(1)
    expect(closed).not.toHaveBeenCalled()
    child.emit("exit", null, "SIGKILL")
    await observedClose
    expect(closed).toHaveBeenCalledTimes(1)
    await expect(extractor.readText({ path: "later.pdf" }, logger)).rejects.toThrow(
      pdfFailureError(
        'PDF text extraction stopped: "later.pdf" could not be completed; retry later',
        "pdf-closed",
      ),
    )
    expect(spawn).toHaveBeenCalledTimes(1)
  })
})

describe("image and raw page requests", () => {
  it("serves an image read queued behind an active index request before a queued index request", async () => {
    const { extractor, child } = startControlledExtractor()
    const active = extractor.extractForIndex({ path: "active.pdf", firstPage: 1 }, logger)
    const queuedIndex = extractor.extractForIndex({ path: "queued.pdf", firstPage: 1 }, logger)
    const image = startImageOrPagesRead(extractor, IMAGE_READ)
    await ready(child)
    expect(child.send).toHaveBeenCalledTimes(1)
    finishIndex(child, 0)
    await active
    await vi.waitFor(() => expect(child.send).toHaveBeenCalledTimes(2))
    expect(child.send).toHaveBeenLastCalledWith(
      {
        kind: "image",
        path: "photo.png",
        vaultPath: "/vault",
        maxFileBytes: 1_000_000,
        maxImageOutputBytes: 3,
        requestId: 2,
        deadlineAt: expect.any(Number),
      },
      expect.any(Function),
    )
    child.emit("message", {
      kind: "image-result",
      requestId: 2,
      result: { fitted: fittedImageReply(BASE64_AT_BUDGET), fileBytes: 5 },
    })
    expect(await image).toEqual({
      fitted: { ...fittedImageReply(BASE64_AT_BUDGET), data: Buffer.from("hello") },
      fileBytes: 5,
    })
    await vi.waitFor(() => expect(child.send).toHaveBeenCalledTimes(3))
    expect(child.send).toHaveBeenLastCalledWith(
      {
        kind: "index",
        firstPage: 1,
        path: "queued.pdf",
        vaultPath: "/vault",
        maxFileBytes: 1_000_000,
        requestId: 1,
        deadlineAt: expect.any(Number),
      },
      expect.any(Function),
    )
    finishIndex(child, 1, "queued")
    expect(await queuedIndex).toEqual({
      status: "extracted",
      result: { text: "queued", totalPages: 1 },
    })
  })

  it.each([
    {
      label: "page rendering",
      read: { ...PAGES_READ, path: "expired.pdf" },
      message: 'PDF page rendering stopped: "expired.pdf" could not be completed; retry later',
    },
    {
      label: "image",
      read: { ...IMAGE_READ, path: "expired.png" },
      message: 'image decoding stopped: "expired.png" could not be completed; retry later',
    },
  ])(
    "expires a $label request that waits sixty seconds behind earlier reads",
    async ({ read, message }) => {
      vi.useFakeTimers()
      const { extractor, child } = startControlledExtractor()
      const active = extractor.extractForIndex({ path: "active.pdf", firstPage: 1 }, logger)
      const first = extractor.readText({ path: "first.pdf" }, logger)
      const second = extractor.readText({ path: "second.pdf" }, logger)
      const third = extractor.readText({ path: "third.pdf" }, logger)
      const expired = startImageOrPagesRead(extractor, read)
      const rejection = expect(expired).rejects.toThrow(pdfFailureError(message, "pdf-queue"))
      await ready(child)
      await vi.advanceTimersByTimeAsync(19_000)
      finishIndex(child, 0)
      await active
      await vi.advanceTimersByTimeAsync(19_000)
      finishRead(child, 1, "first.pdf")
      await first
      await vi.advanceTimersByTimeAsync(19_000)
      finishRead(child, 2, "second.pdf")
      await second
      await vi.advanceTimersByTimeAsync(3_000)
      await rejection
      finishRead(child, 3, "third.pdf")
      await third
      await vi.advanceTimersByTimeAsync(0)
      expect(child.send).toHaveBeenCalledTimes(4)
      expect(child.kill).not.toHaveBeenCalled()
    },
  )

  it.each([
    {
      label: "an image read whose ready child exits",
      read: IMAGE_READ,
      failure: "exit after readiness" as const,
      message:
        'image decoding stopped: "photo.png" could not be completed; provide a smaller copy of the image',
      code: "pdf-resource",
    },
    {
      label: "a page rendering whose ready child exits",
      read: PAGES_READ,
      failure: "exit after readiness" as const,
      message:
        'PDF page rendering stopped: "scan.pdf" could not be completed; split or re-export the PDF',
      code: "pdf-resource",
    },
    {
      label: "an image read whose child exits before readiness",
      read: IMAGE_READ,
      failure: "exit before readiness" as const,
      message: 'image reader could not start: "photo.png"; retry later',
      code: "pdf-start",
    },
    {
      label: "a page rendering whose child exits before readiness",
      read: PAGES_READ,
      failure: "exit before readiness" as const,
      message: 'PDF reader could not start: "scan.pdf"; retry later',
      code: "pdf-start",
    },
    {
      label: "an image read answered outside the protocol",
      read: IMAGE_READ,
      failure: "reply outside the protocol" as const,
      message: 'image decoding stopped: "photo.png" could not be completed; retry later',
      code: "pdf-protocol",
    },
    {
      label: "a page rendering answered outside the protocol",
      read: PAGES_READ,
      failure: "reply outside the protocol" as const,
      message: 'PDF page rendering stopped: "scan.pdf" could not be completed; retry later',
      code: "pdf-protocol",
    },
    {
      label: "an image read active at close",
      read: IMAGE_READ,
      failure: "close" as const,
      message: 'image decoding stopped: "photo.png" could not be completed; retry later',
      code: "pdf-closed",
    },
    {
      label: "a page rendering active at close",
      read: PAGES_READ,
      failure: "close" as const,
      message: 'PDF page rendering stopped: "scan.pdf" could not be completed; retry later',
      code: "pdf-closed",
    },
  ])("rejects $label with that kind's message", async ({ read, failure, message, code }) => {
    const { extractor, child } = startControlledExtractor()
    const request = startImageOrPagesRead(extractor, read)
    const rejection = expect(request).rejects.toThrow(pdfFailureError(message, code))
    await failActiveRequest({ failure, extractor, child })
    await rejection
  })

  // 4,096 bytes, one more than any Linux filesystem accepts.
  const OVER_LONG_PNG_PATH = `${"a".repeat(4092)}.png`
  const OVER_LONG_PDF_PATH = `${"a".repeat(4092)}.pdf`

  it.each([
    {
      label: "an image read of an absolute path",
      read: { ...IMAGE_READ, path: "/photo.png" },
      message: 'absolute path blocked: "/photo.png" must be vault-relative',
    },
    {
      label: "a page rendering of an absolute path",
      read: { ...PAGES_READ, path: "/scan.pdf" },
      message: 'absolute path blocked: "/scan.pdf" must be vault-relative',
    },
    {
      label: "an image read of an over-long path",
      read: { ...IMAGE_READ, path: OVER_LONG_PNG_PATH },
      message: `ENAMETOOLONG: name too long, '${OVER_LONG_PNG_PATH}'`,
    },
    {
      label: "a page rendering of an over-long path",
      read: { ...PAGES_READ, path: OVER_LONG_PDF_PATH },
      message: `ENAMETOOLONG: name too long, '${OVER_LONG_PDF_PATH}'`,
    },
  ])("refuses $label before starting a child", async ({ read, message }) => {
    const { extractor } = startControlledExtractor()

    const request = startImageOrPagesRead(extractor, read)
    const rejection = expect(request).rejects.toThrow(new Error(message))
    await settleEvents()
    expect(spawn).not.toHaveBeenCalled()
    await rejection
  })

  it("stamps each request's deadline twenty seconds after it is dispatched, not queued", async () => {
    vi.useFakeTimers()
    const queuedAt = DateTime.fromISO("2026-03-02T09:00:00Z").toMillis()
    vi.setSystemTime(queuedAt)
    const { extractor, child } = startControlledExtractor()
    const active = extractor.readText({ path: "active.pdf" }, logger)
    const pages = startImageOrPagesRead(extractor, PAGES_READ)
    // The test closes the extractor while the pages request is still in the child.
    const closedRejection = expect(pages).rejects.toThrow(
      pdfFailureError(
        'PDF page rendering stopped: "scan.pdf" could not be completed; retry later',
        "pdf-closed",
      ),
    )
    await ready(child)
    await vi.advanceTimersByTimeAsync(5_000)
    finishRead(child, 0, "active.pdf")
    await active
    await vi.advanceTimersByTimeAsync(0)

    expect(child.send).toHaveBeenCalledTimes(2)
    expect(child.send).toHaveBeenNthCalledWith(
      1,
      {
        kind: "read",
        path: "active.pdf",
        startLine: undefined,
        limit: undefined,
        vaultPath: "/vault",
        maxFileBytes: 1_000_000,
        requestId: 0,
        deadlineAt: queuedAt + 20_000,
      },
      expect.any(Function),
    )
    expect(child.send).toHaveBeenNthCalledWith(
      2,
      {
        kind: "pages",
        path: "scan.pdf",
        vaultPath: "/vault",
        maxFileBytes: 1_000_000,
        maxImageOutputBytes: 3,
        maxPdfRenderPages: 2,
        requestId: 1,
        deadlineAt: queuedAt + 5_000 + 20_000,
      },
      expect.any(Function),
    )
    const closing = extractor.close()
    child.emit("exit", null, "SIGKILL")
    await closing
    await closedRejection
  })

  it.each([
    {
      label: "an image reply over the byte budget",
      read: IMAGE_READ,
      reply: {
        kind: "image-result",
        requestId: 0,
        result: { fitted: fittedImageReply(BASE64_OVER_BUDGET), fileBytes: 7 },
      },
      message: 'image decoding stopped: "photo.png" could not be completed; retry later',
    },
    {
      label: "a pages reply over the byte budget",
      read: PAGES_READ,
      reply: {
        kind: "pages-result",
        requestId: 0,
        result: {
          // Each page is at the one-image allowance, but two pages share one budget.
          pages: [1, 2].map((pageNumber) => {
            return { pageNumber, fitted: fittedImageReply(BASE64_AT_BUDGET), originalBytes: 90 }
          }),
          totalPages: 2,
          fileBytes: 700,
          pageFailures: [],
        },
      },
      message: 'PDF page rendering stopped: "scan.pdf" could not be completed; retry later',
    },
    {
      label: "a pages reply with more pages than requested",
      // A budget the two pages' bytes fit, so only their count is over.
      read: { ...PAGES_READ, maxImageOutputBytes: 30, maxPdfRenderPages: 1 },
      reply: {
        kind: "pages-result",
        requestId: 0,
        result: {
          pages: [1, 2].map((pageNumber) => {
            return { pageNumber, fitted: fittedImageReply(BASE64_AT_BUDGET), originalBytes: 90 }
          }),
          totalPages: 2,
          fileBytes: 700,
          pageFailures: [],
        },
      },
      message: 'PDF page rendering stopped: "scan.pdf" could not be completed; retry later',
    },
    {
      label: "a pages reply to an image read",
      read: IMAGE_READ,
      reply: {
        kind: "pages-result",
        requestId: 0,
        result: { pages: [], totalPages: 1, fileBytes: 700, pageFailures: [] },
      },
      message: 'image decoding stopped: "photo.png" could not be completed; retry later',
    },
    {
      label: "an image reply to a page rendering",
      read: PAGES_READ,
      reply: {
        kind: "image-result",
        requestId: 0,
        result: { fitted: fittedImageReply(BASE64_AT_BUDGET), fileBytes: 700 },
      },
      message: 'PDF page rendering stopped: "scan.pdf" could not be completed; retry later',
    },
  ])(
    "discards a child that sends $label and starts a new one for the next request",
    async ({ read, reply, message }) => {
      const { extractor, child, children } = startControlledExtractor()
      const replacement = createControlledChild(5678)
      children.push(replacement)
      const request = startImageOrPagesRead(extractor, read)
      const rejection = expect(request).rejects.toThrow(pdfFailureError(message, "pdf-protocol"))
      await ready(child)
      child.emit("message", reply)
      await rejection
      expect(child.kill).toHaveBeenCalledExactlyOnceWith("SIGKILL")
      vi.mocked(spawn).mockReturnValueOnce(replacement)
      child.emit("exit", null, "SIGKILL")
      const recovery = extractor.readText({ path: "next.pdf" }, logger)
      await vi.waitFor(() => expect(spawn).toHaveBeenCalledTimes(2))
      await ready(replacement)
      finishRead(replacement, 1, "next.pdf")
      expect(await recovery).toEqual({ kind: "text", path: "next.pdf", text: "read text" })
    },
  )

  it("decodes an image reply at the byte budget into the image's bytes", async () => {
    const { extractor, child } = startControlledExtractor()
    const image = startImageOrPagesRead(extractor, IMAGE_READ)
    await ready(child)
    child.emit("message", {
      kind: "image-result",
      requestId: 0,
      result: { fitted: fittedImageReply(BASE64_AT_BUDGET), fileBytes: 5 },
    })

    expect(await image).toEqual({
      fitted: { ...fittedImageReply(BASE64_AT_BUDGET), data: Buffer.from("hello") },
      fileBytes: 5,
    })
    expect(child.kill).not.toHaveBeenCalled()
  })

  it("decodes each page of a pages reply and keeps its failures and stop", async () => {
    const { extractor, child } = startControlledExtractor()
    const pages = startImageOrPagesRead(extractor, PAGES_READ)
    await ready(child)
    child.emit("message", {
      kind: "pages-result",
      requestId: 0,
      result: {
        pages: [{ pageNumber: 1, fitted: fittedImageReply(BASE64_AT_BUDGET), originalBytes: 90 }],
        title: "Scan",
        totalPages: 4,
        fileBytes: 700,
        pageFailures: [
          { pageNumber: 2, error: "[Error]: page failed", cause: "[Error]: inner reason" },
        ],
        stop: { reason: "time", afterPage: 2 },
      },
    })

    expect(await pages).toEqual({
      pages: [
        {
          pageNumber: 1,
          fitted: { ...fittedImageReply(BASE64_AT_BUDGET), data: Buffer.from("hello") },
          originalBytes: 90,
        },
      ],
      title: "Scan",
      totalPages: 4,
      fileBytes: 700,
      pageFailures: [
        { pageNumber: 2, error: "[Error]: page failed", cause: "[Error]: inner reason" },
      ],
      stop: { reason: "time", afterPage: 2 },
    })
    expect(child.kill).not.toHaveBeenCalled()
  })
})

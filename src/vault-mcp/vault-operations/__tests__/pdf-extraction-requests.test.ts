import { mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { describe, expect, it, onTestFinished, vi } from "vitest"
import { buildMinimalPdf } from "../../obsidian-markdown/__tests__/pdf-fixture.js"
import { extractPdfIndexText } from "../../obsidian-markdown/pdf.js"
import { pdfExtractionRequests } from "../pdf-extraction-requests.js"
import { pdfPageImages } from "../pdf-page-images.js"
import type { PdfRequest } from "../pdf-extraction-protocol.js"
import { vaultFs } from "../vault-filesystem.js"
import { stubLstatAliases } from "./helpers/stub-entry-identity.js"

// The stored-path stubs replace lstat for the module the request handling's checks import, and
// the readAsset spy shows whether a request got past them.
vi.mock("node:fs/promises", { spy: true })
vi.mock("../vault-filesystem.js", { spy: true })
// One test replaces an extraction with a result no real page could give
vi.mock("../../obsidian-markdown/pdf.js", { spy: true })

// The parent's deadline is far off, so no page rendering stops for time.
const DISTANT_DEADLINE_MS = 60_000

describe("tool reads re-check the entry a path opens", () => {
  // Each alias is a spelling no folder lists, whose lstat the stub answers with another entry's
  // identity, as a mount that opens one entry under two spellings would.
  const makeAliasedVault = async (): Promise<string> => {
    const vaultPath = await mkdtemp(join(tmpdir(), "probe-pdf-child-alias-"))
    onTestFinished(async () => {
      vi.mocked(vaultFs.readAsset).mockClear()
      await rm(vaultPath, { recursive: true, force: true })
    })
    await mkdir(join(vaultPath, ".obsidian"))
    await writeFile(join(vaultPath, ".obsidian", "guide.pdf"), buildMinimalPdf())
    await mkdir(join(vaultPath, "Open"))
    await writeFile(join(vaultPath, "Open", "note.md"), "note")
    stubLstatAliases(
      new Map([
        [join(vaultPath, "alias-of-obsidian"), join(vaultPath, ".obsidian")],
        [join(vaultPath, "Open", "alias-of-note"), join(vaultPath, "Open", "note.md")],
      ]),
    )
    return vaultPath
  }

  const HIDDEN_ALIAS_PATH = "alias-of-obsidian/guide.pdf"
  const NOTE_ALIAS_PATH = "Open/alias-of-note"

  const buildRequest = (params: {
    kind: PdfRequest["kind"]
    vaultPath: string
    path: string
  }): PdfRequest => {
    const { kind, vaultPath, path } = params
    const requestFields = {
      requestId: 4,
      vaultPath,
      path,
      maxFileBytes: 1_000_000,
      deadlineAt: Date.now() + DISTANT_DEADLINE_MS,
    }

    switch (kind) {
      case "index":
        return { kind, ...requestFields, firstPage: 1 }
      case "read":
        return { kind, ...requestFields }
      case "image":
        return { kind, ...requestFields, maxImageOutputBytes: 100_000 }
      case "pages":
        return { kind, ...requestFields, maxImageOutputBytes: 100_000, maxPdfRenderPages: 2 }
    }
  }

  it.each([
    {
      label: "a text read of a hidden folder's alias",
      kind: "read" as const,
      path: HIDDEN_ALIAS_PATH,
      message: `hidden path blocked: "${HIDDEN_ALIAS_PATH}" targets a hidden file or folder`,
    },
    {
      label: "an image read of a hidden folder's alias",
      kind: "image" as const,
      path: HIDDEN_ALIAS_PATH,
      message: `hidden path blocked: "${HIDDEN_ALIAS_PATH}" targets a hidden file or folder`,
    },
    {
      label: "a page rendering of a hidden folder's alias",
      kind: "pages" as const,
      path: HIDDEN_ALIAS_PATH,
      message: `hidden path blocked: "${HIDDEN_ALIAS_PATH}" targets a hidden file or folder`,
    },
    {
      label: "a text read of a note's alias",
      kind: "read" as const,
      path: NOTE_ALIAS_PATH,
      message: `not a file: "${NOTE_ALIAS_PATH}" is a markdown note`,
    },
    {
      label: "an image read of a note's alias",
      kind: "image" as const,
      path: NOTE_ALIAS_PATH,
      message: `not a file: "${NOTE_ALIAS_PATH}" is a markdown note`,
    },
    {
      label: "a page rendering of a note's alias",
      kind: "pages" as const,
      path: NOTE_ALIAS_PATH,
      message: `not a file: "${NOTE_ALIAS_PATH}" is a markdown note`,
    },
  ])("refuses $label before reading the file", async ({ kind, path, message }) => {
    const vaultPath = await makeAliasedVault()

    expect(
      await pdfExtractionRequests.serveRequest(buildRequest({ kind, vaultPath, path })),
    ).toEqual({
      kind: "failure",
      requestId: 4,
      name: "Error",
      message,
    })
    expect(vaultFs.readAsset).not.toHaveBeenCalled()
  })

  it("reads an index request's path without re-checking its stored names", async () => {
    const vaultPath = await makeAliasedVault()

    // The alias exists only for lstat, so the read finds no file at it.
    expect(
      await pdfExtractionRequests.serveRequest(
        buildRequest({ kind: "index", vaultPath, path: HIDDEN_ALIAS_PATH }),
      ),
    ).toEqual({
      kind: "failure",
      requestId: 4,
      name: "Error",
      message: `file not found: "${HIDDEN_ALIAS_PATH}"`,
    })
    expect(vaultFs.readAsset).toHaveBeenCalledExactlyOnceWith(
      { vaultPath, path: HIDDEN_ALIAS_PATH, maxBytes: 1_000_000 },
      expect.anything(),
    )
  })
})

describe("a PDF that became a link while its index read waited", () => {
  const serveIndexRead = async (linkTarget: "data" | "outside") => {
    const root = await mkdtemp(join(tmpdir(), "probe-pdf-child-link-"))
    const vaultPath = join(root, "vault")
    onTestFinished(async () => {
      vi.unstubAllEnvs()
      vi.mocked(vaultFs.readAsset).mockClear()
      await rm(root, { recursive: true, force: true })
    })
    for (const folder of ["vault", "data", "outside"]) await mkdir(join(root, folder))
    vi.stubEnv("VAULT_PATH", vaultPath)
    vi.stubEnv("INDEX_DB_PATH", join(root, "data", "index.db"))
    await writeFile(join(root, linkTarget, "paper.pdf"), buildMinimalPdf())
    await symlink(join(root, linkTarget, "paper.pdf"), join(vaultPath, "paper.pdf"))
    return pdfExtractionRequests.serveRequest({
      kind: "index",
      requestId: 4,
      vaultPath,
      path: "paper.pdf",
      maxFileBytes: 1_000_000,
      deadlineAt: Date.now() + DISTANT_DEADLINE_MS,
      firstPage: 1,
    })
  }

  it("is refused before it is read when the link leads to the server's data folder", async () => {
    expect(await serveIndexRead("data")).toEqual({
      kind: "failure",
      requestId: 4,
      name: "Error",
      message: 'path traversal blocked: "paper.pdf" follows a link to the server\'s own files',
    })
    expect(vaultFs.readAsset).not.toHaveBeenCalled()
  })

  it("is read when the link leads anywhere else", async () => {
    const reply = await serveIndexRead("outside")

    expect(reply.kind).toBe("index-result")
    expect(vaultFs.readAsset).toHaveBeenCalledTimes(1)
  })
})

describe("failure replies", () => {
  it("cuts an error's name, message and cause past 4,096 code points before they are sent", async () => {
    const error = new Error("x".repeat(10_000), { cause: new Error("c".repeat(10_000)) })
    error.name = "N".repeat(10_000)
    vi.mocked(vaultFs.readAsset).mockRejectedValueOnce(error)
    onTestFinished(() => {
      vi.mocked(vaultFs.readAsset).mockReset()
    })
    const request: PdfRequest = {
      kind: "index",
      firstPage: 1,
      requestId: 9,
      vaultPath: "/vault",
      path: "crafted.pdf",
      maxFileBytes: 1_000_000,
      deadlineAt: Date.now() + DISTANT_DEADLINE_MS,
    }

    expect(await pdfExtractionRequests.serveRequest(request)).toEqual({
      kind: "failure",
      requestId: 9,
      name: `${"N".repeat(4095)}…`,
      message: `${"x".repeat(4095)}…`,
      // The cause is described as "[Error]: …" before the cut, so its first 4,095 code points
      // hold the 9-code-point prefix and 4,086 of the cause's own.
      cause: `[Error]: ${"c".repeat(4086)}…`,
    })
  })
})

describe("page replies", () => {
  it("cuts a page failure's and a render stop's error text past 4,096 code points", async () => {
    const vaultPath = await mkdtemp(join(tmpdir(), "probe-pdf-requests-page-errors-"))
    onTestFinished(() => rm(vaultPath, { recursive: true, force: true }))
    await writeFile(join(vaultPath, "doc.pdf"), buildMinimalPdf())
    const renderSpy = vi.spyOn(pdfPageImages, "renderPdfPageImages").mockResolvedValueOnce({
      pages: [],
      title: undefined,
      totalPages: 3,
      pageFailures: [{ pageNumber: 1, error: "y".repeat(10_000), cause: "z".repeat(10_000) }],
      stop: { reason: "cleanup", afterPage: 1, error: "w".repeat(10_000) },
    })
    onTestFinished(() => {
      renderSpy.mockRestore()
    })
    const request: PdfRequest = {
      kind: "pages",
      requestId: 10,
      vaultPath,
      path: "doc.pdf",
      maxFileBytes: 1_000_000,
      maxImageOutputBytes: 49_152,
      maxPdfRenderPages: 5,
      deadlineAt: Date.now() + DISTANT_DEADLINE_MS,
    }

    expect(await pdfExtractionRequests.serveRequest(request)).toEqual({
      kind: "pages-result",
      requestId: 10,
      result: {
        pages: [],
        title: undefined,
        totalPages: 3,
        fileBytes: buildMinimalPdf().length,
        pageFailures: [
          { pageNumber: 1, error: `${"y".repeat(4095)}…`, cause: `${"z".repeat(4095)}…` },
        ],
        stop: { reason: "cleanup", afterPage: 1, error: `${"w".repeat(4095)}…` },
      },
    })
  })

  it("sends a render stop for time as the renderer gave it", async () => {
    const vaultPath = await mkdtemp(join(tmpdir(), "probe-pdf-requests-time-stop-"))
    onTestFinished(() => rm(vaultPath, { recursive: true, force: true }))
    await writeFile(join(vaultPath, "doc.pdf"), buildMinimalPdf())
    const renderSpy = vi.spyOn(pdfPageImages, "renderPdfPageImages").mockResolvedValueOnce({
      pages: [],
      title: "Report",
      totalPages: 3,
      pageFailures: [],
      stop: { reason: "time", afterPage: 2 },
    })
    onTestFinished(() => {
      renderSpy.mockRestore()
    })
    const request: PdfRequest = {
      kind: "pages",
      requestId: 11,
      vaultPath,
      path: "doc.pdf",
      maxFileBytes: 1_000_000,
      maxImageOutputBytes: 49_152,
      maxPdfRenderPages: 5,
      deadlineAt: Date.now() + DISTANT_DEADLINE_MS,
    }

    expect(await pdfExtractionRequests.serveRequest(request)).toEqual({
      kind: "pages-result",
      requestId: 11,
      result: {
        pages: [],
        title: "Report",
        totalPages: 3,
        fileBytes: buildMinimalPdf().length,
        pageFailures: [],
        stop: { reason: "time", afterPage: 2 },
      },
    })
  })
})

describe("index reads", () => {
  it("cuts a page that expands past 4 MiB on a whole code point and names no next page", async () => {
    const vaultPath = await mkdtemp(join(tmpdir(), "probe-pdf-index-cut-"))
    onTestFinished(() => rm(vaultPath, { recursive: true, force: true }))
    await writeFile(join(vaultPath, "wide.pdf"), buildMinimalPdf())
    // The three-byte bullet starts one byte before the cut, so none of it is kept
    const textBeforeBullet = "x".repeat(4_194_303)
    vi.mocked(extractPdfIndexText).mockResolvedValueOnce({
      text: `${textBeforeBullet}•after`,
      totalPages: 90,
      nextPage: 41,
    })

    const reply = await pdfExtractionRequests.serveRequest({
      kind: "index",
      requestId: 4,
      vaultPath,
      path: "wide.pdf",
      firstPage: 40,
      maxFileBytes: 1_000_000,
      deadlineAt: Date.now() + DISTANT_DEADLINE_MS,
    })

    expect(reply).toEqual({
      kind: "index-result",
      requestId: 4,
      result: { text: textBeforeBullet, totalPages: 90 },
    })
    expect(extractPdfIndexText).toHaveBeenCalledExactlyOnceWith({
      pdfData: new Uint8Array(buildMinimalPdf()),
      firstPage: 40,
    })
  })
})

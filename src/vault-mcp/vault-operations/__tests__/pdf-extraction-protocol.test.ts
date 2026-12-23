import { describe, expect, it } from "vitest"
import { capErrorText, pdfReplySchema, pdfRequestSchema } from "../pdf-extraction-protocol.js"

const requestFields = {
  requestId: 7,
  vaultPath: "/vault",
  path: "paper.pdf",
  maxFileBytes: 1_000_000,
  deadlineAt: 1_700_000_020_000,
}

const fittedImage = {
  data: Buffer.from("fitted").toString("base64"),
  mimeType: "image/webp",
  width: 245,
  height: 317,
  originalWidth: 1224,
  originalHeight: 1584,
  recompressed: true,
}

describe("PDF extraction protocol", () => {
  it("keeps safe filesystem metadata while discarding unrelated system error fields", () => {
    const reply = {
      kind: "failure",
      requestId: 7,
      name: "Error",
      message: "permission denied",
      systemError: {
        code: "EACCES",
        syscall: "open",
        path: "/private/host/path",
        stack: "internal stack",
      },
    }
    expect(pdfReplySchema.parse(reply)).toEqual({
      kind: "failure",
      requestId: 7,
      name: "Error",
      message: "permission denied",
      systemError: { code: "EACCES", syscall: "open" },
    })
  })
  it("preserves the library's error name across serialization", () => {
    const reply = {
      kind: "failure",
      requestId: 7,
      name: "UnknownErrorException",
      message: "controlled parser failure",
    }
    const serialized: unknown = JSON.parse(JSON.stringify(reply))
    expect(pdfReplySchema.parse(serialized)).toEqual(reply)
  })
  it("carries the reason an OOM preference is unavailable", () => {
    const reply = {
      kind: "ready",
      oomPreference: "unavailable",
      oomPreferenceError: "[Error]: EACCES: permission denied, open '/proc/self/oom_score_adj'",
    }
    expect(pdfReplySchema.parse(reply)).toEqual(reply)
  })
  it.each([
    { label: "that names a next page", continuation: { nextPage: 51 } },
    { label: "that names none", continuation: {} },
  ])("keeps an index reply $label", ({ continuation }) => {
    const reply = {
      kind: "index-result",
      requestId: 7,
      result: { text: "page text", totalPages: 120, ...continuation },
    }
    const serialized: unknown = JSON.parse(JSON.stringify(reply))

    expect(pdfReplySchema.parse(serialized)).toEqual(reply)
  })
  it("preserves the read window and file admission budget across serialization", () => {
    const request = { ...requestFields, kind: "read", startLine: 10, limit: 20 }
    const serialized: unknown = JSON.parse(JSON.stringify(request))

    expect(pdfRequestSchema.parse(serialized)).toEqual(request)
  })

  it.each([
    {
      label: "an unknown operation",
      request: { ...requestFields, kind: "raw" },
      rejectedPath: ["kind"],
    },
    {
      label: "a missing budget",
      request: {
        kind: "index",
        firstPage: 1,
        requestId: 0,
        vaultPath: "/vault",
        path: "paper.pdf",
        deadlineAt: 1_700_000_020_000,
      },
      rejectedPath: ["maxFileBytes"],
    },
    {
      label: "a negative budget",
      request: { ...requestFields, kind: "index", firstPage: 1, maxFileBytes: -1 },
      rejectedPath: ["maxFileBytes"],
    },
    {
      label: "a fractional request identity",
      request: { ...requestFields, kind: "index", firstPage: 1, requestId: 0.5 },
      rejectedPath: ["requestId"],
    },
    {
      label: "an index read before the first page",
      request: { ...requestFields, kind: "index", firstPage: 0 },
      rejectedPath: ["firstPage"],
    },
    {
      label: "a nonnumeric window",
      request: { ...requestFields, kind: "read", startLine: "10" },
      rejectedPath: ["startLine"],
    },
    {
      label: "a request with no deadline",
      request: {
        kind: "read",
        requestId: 0,
        vaultPath: "/vault",
        path: "paper.pdf",
        maxFileBytes: 1,
      },
      rejectedPath: ["deadlineAt"],
    },
    {
      label: "an image request with no output budget",
      request: { ...requestFields, kind: "image" },
      rejectedPath: ["maxImageOutputBytes"],
    },
    {
      label: "a page request with no page cap",
      request: { ...requestFields, kind: "pages", maxImageOutputBytes: 49_152 },
      rejectedPath: ["maxPdfRenderPages"],
    },
  ])("rejects $label before the child can dispatch it", ({ request, rejectedPath }) => {
    const parsed = pdfRequestSchema.safeParse(request)

    expect(parsed.error?.issues.map((issue) => issue.path)).toEqual([rejectedPath])
  })

  it.each([
    {
      label: "an index payload marked as a read",
      reply: { kind: "read-result", requestId: 7, result: { text: "index", totalPages: 1 } },
      rejectedPaths: [
        ["result", "kind"],
        ["result", "path"],
      ],
    },
    {
      label: "a read payload marked as an index",
      reply: {
        kind: "index-result",
        requestId: 7,
        result: { kind: "text", path: "paper.pdf", text: "read" },
      },
      rejectedPaths: [["result", "totalPages"]],
    },
    {
      label: "a malformed line window",
      reply: {
        kind: "read-result",
        requestId: 7,
        result: {
          kind: "text",
          path: "paper.pdf",
          text: "read",
          lineWindow: { startLine: 3, endLine: 4 },
        },
      },
      rejectedPaths: [["result", "lineWindow", "totalLines"]],
    },
    {
      label: "a fractional reply identity",
      reply: { kind: "index-result", requestId: 7.5, result: { text: "index", totalPages: 1 } },
      rejectedPaths: [["requestId"]],
    },
    {
      label: "a failure without the error's name",
      reply: { kind: "failure", requestId: 7, message: "failed" },
      rejectedPaths: [["name"]],
    },
    {
      label: "an exception object as a message",
      reply: {
        kind: "failure",
        requestId: 7,
        name: "Error",
        message: { message: "failed", stack: "/host/private/path" },
      },
      rejectedPaths: [["message"]],
    },
    {
      label: "a failure message longer than the error text limit",
      reply: { kind: "failure", requestId: 7, name: "Error", message: "x".repeat(8193) },
      rejectedPaths: [["message"]],
    },
    {
      label: "a page failure longer than the error text limit",
      reply: {
        kind: "pages-result",
        requestId: 7,
        result: {
          pages: [],
          totalPages: 1,
          fileBytes: 50_000,
          pageFailures: [{ pageNumber: 1, error: "x".repeat(8193) }],
        },
      },
      rejectedPaths: [["result", "pageFailures", 0, "error"]],
    },
    {
      label: "a failure name longer than the error text limit",
      reply: { kind: "failure", requestId: 7, name: "x".repeat(8193), message: "failed" },
      rejectedPaths: [["name"]],
    },
    {
      label: "a failure cause longer than the error text limit",
      reply: {
        kind: "failure",
        requestId: 7,
        name: "Error",
        message: "failed",
        cause: "x".repeat(8193),
      },
      rejectedPaths: [["cause"]],
    },
    {
      label: "a page failure cause longer than the error text limit",
      reply: {
        kind: "pages-result",
        requestId: 7,
        result: {
          pages: [],
          totalPages: 1,
          fileBytes: 50_000,
          pageFailures: [{ pageNumber: 1, error: "failed", cause: "x".repeat(8193) }],
        },
      },
      rejectedPaths: [["result", "pageFailures", 0, "cause"]],
    },
    {
      label: "a render stop error longer than the error text limit",
      reply: {
        kind: "pages-result",
        requestId: 7,
        result: {
          pages: [],
          totalPages: 2,
          fileBytes: 50_000,
          pageFailures: [],
          stop: { reason: "cleanup", afterPage: 1, error: "x".repeat(8193) },
        },
      },
      rejectedPaths: [["result", "stop", "error"]],
    },
    {
      label: "an OOM preference error longer than the error text limit",
      reply: { kind: "ready", oomPreference: "unavailable", oomPreferenceError: "x".repeat(8193) },
      rejectedPaths: [["oomPreferenceError"]],
    },
    {
      label: "an unknown OOM preference",
      reply: { kind: "ready", oomPreference: "assumed" },
      rejectedPaths: [["oomPreference"]],
    },
    {
      label: "an image whose bytes are not a string",
      reply: {
        kind: "image-result",
        requestId: 7,
        result: { fitted: { ...fittedImage, data: [1, 2, 3] }, fileBytes: 14 },
      },
      rejectedPaths: [["result", "fitted", "data"]],
    },
    {
      label: "a render stop with an unknown reason",
      reply: {
        kind: "pages-result",
        requestId: 7,
        result: {
          pages: [],
          totalPages: 2,
          fileBytes: 50_000,
          pageFailures: [],
          stop: { reason: "memory", afterPage: 1 },
        },
      },
      rejectedPaths: [["result", "stop", "reason"]],
    },
  ])("rejects $label instead of accepting another result shape", ({ reply, rejectedPaths }) => {
    const parsed = pdfReplySchema.safeParse(reply)

    expect(parsed.error?.issues.map((issue) => issue.path)).toEqual(rejectedPaths)
  })

  it("keeps error text within 4,096 code points as it is", () => {
    expect(capErrorText("😀".repeat(4096))).toBe("😀".repeat(4096))
  })

  it("cuts error text past 4,096 code points to 4,095 and an ellipsis", () => {
    expect(capErrorText("😀".repeat(4097))).toBe(`${"😀".repeat(4095)}…`)
  })

  it("accepts a failure message at the error text limit, cut by capErrorText", () => {
    const message = capErrorText("😀".repeat(10_000))
    const reply = { kind: "failure", requestId: 7, name: "Error", message }

    expect(pdfReplySchema.parse(reply)).toEqual(reply)
  })

  it("carries image and page requests with their output budgets across serialization", () => {
    const imageRequest = { ...requestFields, kind: "image", maxImageOutputBytes: 49_152 }
    const pagesRequest = {
      ...requestFields,
      kind: "pages",
      maxImageOutputBytes: 49_152,
      maxPdfRenderPages: 5,
    }

    expect(pdfRequestSchema.parse(JSON.parse(JSON.stringify(imageRequest)))).toEqual(imageRequest)
    expect(pdfRequestSchema.parse(JSON.parse(JSON.stringify(pagesRequest)))).toEqual(pagesRequest)
  })

  it("carries a page result's pages, failures and stop across serialization", () => {
    const reply = {
      kind: "pages-result",
      requestId: 7,
      result: {
        pages: [{ pageNumber: 2, fitted: fittedImage, originalBytes: 508_679 }],
        title: "Visual Doc",
        totalPages: 5,
        fileBytes: 50_000,
        pageFailures: [
          { pageNumber: 1, error: "[Error]: render failed", cause: "[Error]: bad image" },
        ],
        stop: { reason: "cleanup", afterPage: 2, error: "[Error]: page 2 is still rendering" },
      },
    }

    expect(pdfReplySchema.parse(JSON.parse(JSON.stringify(reply)))).toEqual(reply)
  })

  it("keeps only controlled failure fields when the child adds internal details", () => {
    const reply = {
      kind: "failure",
      requestId: 7,
      name: "Error",
      message: 'file not found: "paper.pdf"',
      stack: "/private/server/path",
      command: "internal command",
    }

    expect(pdfReplySchema.parse(reply)).toEqual({
      kind: "failure",
      requestId: 7,
      name: "Error",
      message: 'file not found: "paper.pdf"',
    })
  })
})

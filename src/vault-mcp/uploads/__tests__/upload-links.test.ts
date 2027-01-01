import { DateTime } from "luxon"
import { describe, expect, it, onTestFinished, vi } from "vitest"
import { createUploadLinks, type ClaimedUpload, type UploadLinks } from "../upload-links.js"
import { uploadCodeHash, uploadLinkId } from "./helpers/upload-code-hash.js"
import {
  recordingLogger,
  type LogCall,
} from "../../mcp-core/prompts/__tests__/prompt-test-harness.js"
import { logger } from "../../../logger.js"

const UPLOAD_URL = "https://vault.example.com/upload"
// The default MAX_FILE_BYTES, 50 MiB.
const TEST_MAX_FILE_BYTES = 52_428_800
// 5 MiB, the request limit on /mcp that a text upload keeps.
const TEXT_UPLOAD_MAX_BYTES = 5_242_880
// 10 MiB, the largest body API Gateway passes on.
const PROXY_BODY_LIMIT_BYTES = 10_485_760
const CLOCK_START_MS = DateTime.fromISO("2026-12-19T12:00:00.000Z").toMillis()
// How long a link stays usable: 3 minutes.
const LINK_TTL_MS = 3 * 60 * 1000
// How many links may be open at once, waiting or being uploaded.
const MAX_OPEN_LINKS = 10

const createTestLinks = ({
  maxFileBytes = TEST_MAX_FILE_BYTES,
  proxyMaxBodyBytes,
}: { maxFileBytes?: number; proxyMaxBodyBytes?: number } = {}): UploadLinks => {
  return createUploadLinks({
    vaultPath: "/test-vault",
    uploadUrl: UPLOAD_URL,
    maxFileBytes,
    proxyMaxBodyBytes,
    mcpJsonBodyLimitBytes: TEXT_UPLOAD_MAX_BYTES,
  })
}

const createTestLink = (uploadLinks: UploadLinks, path = "attachments/scan.pdf"): string => {
  return uploadLinks.createLink(
    { path, overwrite: false, approvedBy: undefined, clientName: undefined },
    logger,
  ).code
}

/** Claims a code and fails the test unless the claim succeeds. */
const requireClaim = (uploadLinks: UploadLinks, code: string): ClaimedUpload => {
  const claim = uploadLinks.claimUpload(code)

  if (claim.status !== "claimed") throw new Error(`expected a claim, got ${claim.status}`)
  return claim.upload
}

/** Fakes only Date, which Luxon's clock reads, from a fixed start. */
const useFakeClock = (): void => {
  vi.useFakeTimers({ now: CLOCK_START_MS, toFake: ["Date"] })
  onTestFinished(() => {
    vi.useRealTimers()
  })
}

describe("limits", () => {
  it("gives every link 3 minutes, 3 refusals, MAX_FILE_BYTES for an image or PDF and 5 MiB for a text file", () => {
    expect(createTestLinks().limits).toEqual({
      ttlMinutes: 3,
      maxAttempts: 3,
      maxImageOrPdfBytes: TEST_MAX_FILE_BYTES,
      maxTextBytes: TEXT_UPLOAD_MAX_BYTES,
    })
  })

  it("holds a text file to MAX_FILE_BYTES when that is under 5 MiB", () => {
    expect(createTestLinks({ maxFileBytes: 1_000_000 }).limits.maxTextBytes).toBe(1_000_000)
  })

  it("keeps 5 MiB for a text file when the proxy passes less, lowering only the image or PDF limit", () => {
    expect(createTestLinks({ proxyMaxBodyBytes: 1_000_000 }).limits).toEqual({
      ttlMinutes: 3,
      maxAttempts: 3,
      maxImageOrPdfBytes: 1_000_000,
      maxTextBytes: TEXT_UPLOAD_MAX_BYTES,
    })
  })
})

describe("createLink", () => {
  it("returns a 43-character base64url code, and the upload address, expiring in 3 minutes", () => {
    useFakeClock()
    const uploadLinks = createTestLinks()

    const link = uploadLinks.createLink(
      {
        path: "attachments/scan.pdf",
        overwrite: false,
        approvedBy: undefined,
        clientName: undefined,
      },
      logger,
    )

    expect({ ...link, expiresAt: link.expiresAt.toUTC().toISO() }).toEqual({
      code: expect.stringMatching(/^[A-Za-z0-9_-]{43}$/),
      url: UPLOAD_URL,
      maxBytes: TEST_MAX_FILE_BYTES,
      expiresAt: "2026-12-19T12:03:00.000Z",
    })
  })

  it.each([
    { label: "a PDF", path: "attachments/scan.pdf", maxBytes: TEST_MAX_FILE_BYTES },
    // A trailing "\" is a folder separator the path check drops, so the limit
    // follows the resolved name; the sent spelling's extension is ".pdf\"
    {
      label: "a PDF whose spelling ends in a backslash",
      path: "attachments/scan.pdf\\",
      maxBytes: TEST_MAX_FILE_BYTES,
    },
    {
      label: "an image in upper case",
      path: "attachments/photo.JPG",
      maxBytes: TEST_MAX_FILE_BYTES,
    },
    { label: "a canvas", path: "boards/plan.canvas", maxBytes: TEXT_UPLOAD_MAX_BYTES },
    { label: "an SVG", path: "attachments/diagram.svg", maxBytes: TEXT_UPLOAD_MAX_BYTES },
    { label: "a CSV", path: "data/export.csv", maxBytes: TEXT_UPLOAD_MAX_BYTES },
  ])("limits a link for $label to $maxBytes bytes", ({ path, maxBytes }) => {
    const uploadLinks = createTestLinks()

    const link = uploadLinks.createLink(
      { path, overwrite: false, approvedBy: undefined, clientName: undefined },
      logger,
    )

    expect(link.maxBytes).toBe(maxBytes)
  })

  it("limits a text link to MAX_FILE_BYTES when that is under 5 MiB", () => {
    const uploadLinks = createTestLinks({ maxFileBytes: 1_000_000 })

    const link = uploadLinks.createLink(
      {
        path: "boards/plan.canvas",
        overwrite: false,
        approvedBy: undefined,
        clientName: undefined,
      },
      logger,
    )

    expect(link.maxBytes).toBe(1_000_000)
  })

  it.each([
    { label: "a PDF", path: "attachments/scan.pdf", maxBytes: PROXY_BODY_LIMIT_BYTES },
    { label: "an image", path: "attachments/photo.jpg", maxBytes: PROXY_BODY_LIMIT_BYTES },
    { label: "a canvas", path: "boards/plan.canvas", maxBytes: TEXT_UPLOAD_MAX_BYTES },
  ])(
    "limits a link for $label to $maxBytes bytes behind a proxy that passes 10 MiB",
    ({ path, maxBytes }) => {
      const uploadLinks = createTestLinks({ proxyMaxBodyBytes: PROXY_BODY_LIMIT_BYTES })

      const link = uploadLinks.createLink(
        { path, overwrite: false, approvedBy: undefined, clientName: undefined },
        logger,
      )

      expect(link.maxBytes).toBe(maxBytes)
    },
  )

  it("limits a PDF link to MAX_FILE_BYTES when the proxy passes more", () => {
    const uploadLinks = createTestLinks({
      maxFileBytes: 8_000_000,
      proxyMaxBodyBytes: PROXY_BODY_LIMIT_BYTES,
    })

    const link = uploadLinks.createLink(
      {
        path: "attachments/scan.pdf",
        overwrite: false,
        approvedBy: undefined,
        clientName: undefined,
      },
      logger,
    )

    expect(link.maxBytes).toBe(8_000_000)
  })

  it("gives each link a different code", () => {
    const uploadLinks = createTestLinks()

    expect(createTestLink(uploadLinks)).not.toBe(createTestLink(uploadLinks))
  })

  it("refuses a markdown note path, in any letter case, and records nothing", () => {
    const uploadLinks = createTestLinks()

    expect(() => createTestLink(uploadLinks, "Projects/Plan.MD")).toThrow(
      new Error('not a file: "Projects/Plan.MD" is a markdown note'),
    )
    // Had the refused call recorded a link, the last link below would find
    // the store full.
    for (let linkNumber = 1; linkNumber <= MAX_OPEN_LINKS; linkNumber += 1) {
      createTestLink(uploadLinks, `attachments/${linkNumber}.png`)
    }
  })

  it("refuses a path outside the vault", () => {
    const uploadLinks = createTestLinks()

    expect(() => createTestLink(uploadLinks, "../outside.png")).toThrow(
      new Error('path traversal blocked: "../outside.png" escapes vault root'),
    )
  })

  it("refuses a path inside a hidden folder", () => {
    const uploadLinks = createTestLinks()

    expect(() => createTestLink(uploadLinks, ".obsidian/plugin.json")).toThrow(
      new Error('hidden path blocked: ".obsidian/plugin.json" targets a hidden file or folder'),
    )
  })

  it("refuses a link past the 10 already open", () => {
    const uploadLinks = createTestLinks()

    for (let linkIndex = 0; linkIndex < MAX_OPEN_LINKS; linkIndex += 1) {
      createTestLink(uploadLinks, `attachments/file-${linkIndex}.png`)
    }

    expect(() => createTestLink(uploadLinks)).toThrow(
      new Error(
        "10 upload links are already waiting or being uploaded; use one, or wait for one to expire",
      ),
    )
  })

  it("does not count used links toward the cap of 10", () => {
    const uploadLinks = createTestLinks()
    const firstCode = createTestLink(uploadLinks, "attachments/first.png")

    for (let linkIndex = 1; linkIndex < MAX_OPEN_LINKS; linkIndex += 1) {
      createTestLink(uploadLinks, `attachments/file-${linkIndex}.png`)
    }
    uploadLinks.settleUpload({ upload: requireClaim(uploadLinks, firstCode), outcome: "written" })

    expect(createTestLink(uploadLinks)).toMatch(/^[A-Za-z0-9_-]{43}$/)
  })

  it("does not count expired links toward the cap of 10", () => {
    useFakeClock()
    const uploadLinks = createTestLinks()

    for (let linkIndex = 0; linkIndex < MAX_OPEN_LINKS; linkIndex += 1) {
      createTestLink(uploadLinks, `attachments/file-${linkIndex}.png`)
    }
    vi.advanceTimersByTime(LINK_TTL_MS)

    expect(createTestLink(uploadLinks)).toMatch(/^[A-Za-z0-9_-]{43}$/)
  })

  it("counts a link being uploaded toward the cap of 10, since a refusal returns it to waiting", () => {
    const uploadLinks = createTestLinks()
    const firstCode = createTestLink(uploadLinks, "attachments/first.png")

    for (let linkIndex = 1; linkIndex < MAX_OPEN_LINKS; linkIndex += 1) {
      createTestLink(uploadLinks, `attachments/file-${linkIndex}.png`)
    }
    requireClaim(uploadLinks, firstCode)

    expect(() => createTestLink(uploadLinks)).toThrow(
      new Error(
        "10 upload links are already waiting or being uploaded; use one, or wait for one to expire",
      ),
    )
  })

  it("logs the link's path, overwrite and approver under an ID that is not the code", () => {
    const logs: LogCall[] = []
    const uploadLinks = createTestLinks()

    const { code } = uploadLinks.createLink(
      {
        path: "attachments/scan.pdf",
        overwrite: true,
        approvedBy: "Robin",
        clientName: "Test App",
      },
      recordingLogger(logs),
    )

    expect(logs).toEqual([
      {
        level: "info",
        message: "upload_link_created",
        data: {
          linkId: uploadLinkId(code),
          path: "attachments/scan.pdf",
          overwrite: true,
          approvedBy: "Robin",
        },
      },
    ])
    expect(JSON.stringify(logs)).not.toContain(code)
  })
})

describe("claimUpload", () => {
  it("claims a pending link for the path, overwrite and approver it was made for", () => {
    const uploadLinks = createTestLinks()
    const { code } = uploadLinks.createLink(
      {
        path: "attachments/photo.jpg",
        overwrite: true,
        approvedBy: "Robin",
        clientName: "Test App",
      },
      logger,
    )

    expect(uploadLinks.claimUpload(code)).toEqual({
      status: "claimed",
      upload: {
        codeHash: uploadCodeHash(code),
        linkId: uploadLinkId(code),
        path: "attachments/photo.jpg",
        maxBytes: TEST_MAX_FILE_BYTES,
        overwrite: true,
        approvedBy: "Robin",
        clientName: "Test App",
      },
    })
  })

  it("does not find an unknown code", () => {
    const uploadLinks = createTestLinks()
    createTestLink(uploadLinks)

    expect(uploadLinks.claimUpload("not-a-code")).toEqual({ status: "not_found" })
  })

  it("does not find a code another request holds", () => {
    const uploadLinks = createTestLinks()
    const code = createTestLink(uploadLinks)
    requireClaim(uploadLinks, code)

    expect(uploadLinks.claimUpload(code)).toEqual({ status: "not_found" })
  })

  it("does not find a code once its upload is written", () => {
    const uploadLinks = createTestLinks()
    const code = createTestLink(uploadLinks)

    uploadLinks.settleUpload({ upload: requireClaim(uploadLinks, code), outcome: "written" })

    expect(uploadLinks.claimUpload(code)).toEqual({ status: "not_found" })
  })

  it("does not find a code at its expiry", () => {
    useFakeClock()
    const uploadLinks = createTestLinks()
    const code = createTestLink(uploadLinks)

    vi.advanceTimersByTime(LINK_TTL_MS)

    expect(uploadLinks.claimUpload(code)).toEqual({ status: "not_found" })
  })

  it("claims a code a second before its expiry", () => {
    useFakeClock()
    const uploadLinks = createTestLinks()
    const code = createTestLink(uploadLinks)

    vi.advanceTimersByTime(LINK_TTL_MS - 1000)

    expect(uploadLinks.claimUpload(code).status).toBe("claimed")
  })

  it("answers busy for a third upload while two are claimed, and charges it no attempt", () => {
    const uploadLinks = createTestLinks()
    const firstUpload = requireClaim(uploadLinks, createTestLink(uploadLinks, "a.png"))
    requireClaim(uploadLinks, createTestLink(uploadLinks, "b.png"))
    const thirdCode = createTestLink(uploadLinks, "c.png")

    const busyClaim = uploadLinks.claimUpload(thirdCode)
    uploadLinks.settleUpload({ upload: firstUpload, outcome: "written" })
    // Three refusals end a link; had the busy answer counted, the third
    // claim below would find nothing.
    for (let attempt = 1; attempt <= 2; attempt += 1) {
      uploadLinks.settleUpload({ upload: requireClaim(uploadLinks, thirdCode), outcome: "refused" })
    }

    expect(busyClaim).toEqual({ status: "busy" })
    expect(uploadLinks.claimUpload(thirdCode).status).toBe("claimed")
  })

  it("frees a slot when an upload settles", () => {
    const uploadLinks = createTestLinks()
    const firstUpload = requireClaim(uploadLinks, createTestLink(uploadLinks, "a.png"))
    requireClaim(uploadLinks, createTestLink(uploadLinks, "b.png"))
    const thirdCode = createTestLink(uploadLinks, "c.png")

    uploadLinks.settleUpload({ upload: firstUpload, outcome: "refused" })

    expect(uploadLinks.claimUpload(thirdCode).status).toBe("claimed")
  })
})

describe("settleUpload", () => {
  it("returns a link to pending after a refused upload", () => {
    const uploadLinks = createTestLinks()
    const code = createTestLink(uploadLinks)

    uploadLinks.settleUpload({ upload: requireClaim(uploadLinks, code), outcome: "refused" })

    expect(uploadLinks.claimUpload(code).status).toBe("claimed")
  })

  it("ends a link at its third refused upload", () => {
    const uploadLinks = createTestLinks()
    const code = createTestLink(uploadLinks)

    for (let attempt = 1; attempt <= 3; attempt += 1) {
      uploadLinks.settleUpload({ upload: requireClaim(uploadLinks, code), outcome: "refused" })
    }

    expect(uploadLinks.claimUpload(code)).toEqual({ status: "not_found" })
  })

  it("charges no attempt when the server itself fails", () => {
    const uploadLinks = createTestLinks()
    const code = createTestLink(uploadLinks)

    for (let attempt = 1; attempt <= 3; attempt += 1) {
      uploadLinks.settleUpload({ upload: requireClaim(uploadLinks, code), outcome: "failed" })
    }

    expect(uploadLinks.claimUpload(code).status).toBe("claimed")
  })

  it("ends a link whose upload was refused after it expired", () => {
    useFakeClock()
    const uploadLinks = createTestLinks()
    const code = createTestLink(uploadLinks)
    const upload = requireClaim(uploadLinks, code)

    vi.advanceTimersByTime(LINK_TTL_MS)
    uploadLinks.settleUpload({ upload, outcome: "refused" })
    vi.setSystemTime(CLOCK_START_MS)

    // With the clock back inside the window, only a deleted record can answer
    // not_found here.
    expect(uploadLinks.claimUpload(code)).toEqual({ status: "not_found" })
  })

  it("ends the link and frees its slot when an upload admitted before expiry is written after it", () => {
    useFakeClock()
    const uploadLinks = createTestLinks()
    const code = createTestLink(uploadLinks, "a.png")
    const upload = requireClaim(uploadLinks, code)
    requireClaim(uploadLinks, createTestLink(uploadLinks, "b.png"))

    vi.advanceTimersByTime(8 * 60 * 1000)
    uploadLinks.settleUpload({ upload, outcome: "written" })
    const laterCode = createTestLink(uploadLinks, "c.png")
    vi.setSystemTime(CLOCK_START_MS)

    // With the clock back inside the window, a claimed or pending record would
    // not answer not_found; only a deleted one does.
    expect(uploadLinks.claimUpload(code)).toEqual({ status: "not_found" })
    // b.png still holds one of the two slots, so this claim needs the slot the
    // settle released.
    expect(uploadLinks.claimUpload(laterCode).status).toBe("claimed")
  })
})

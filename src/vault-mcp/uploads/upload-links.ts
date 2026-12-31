/** Holds the one-time upload links vault_get_upload_link hands out, in memory
 *  only, so a restart ends them. A link's code is the only credential PUT
 *  /upload takes, so the store keeps its SHA-256, never the code, and logs name
 *  a link by the first characters of that hash. */

import { createHash, randomBytes } from "node:crypto"
import { DateTime } from "luxon"
import type { Logger } from "../../logger.js"
import { assetOperations } from "../vault-operations/asset-operations.js"
import { readWritableStoredPath } from "../vault-operations/writable-folders.js"
import type { WriteLimit } from "../vault-operations/writable-folders.js"

// The code is a credential on its own and sits in the agent's transcript and
// shell history, so its window is short: the agent prepares the file before it
// asks for a link, and 3 minutes covers running the returned command after a
// person approves it. Expiry decides only whether an upload is admitted, so a
// slow upload begun in time still finishes.
const UPLOAD_LINK_TTL_MINUTES = 3
// A refused upload (a wrong format, a cut file, a body over the limit, a body
// that stops early) can be sent again after a fix; the third refusal ends the
// link. A failure of the server's own disk is not counted: curl's --retry
// re-sends after a 500, so the retries cannot use the link up, and the last
// answer curl prints names the failure.
const MAX_UPLOAD_ATTEMPTS = 3
// Bodies are held in memory while they arrive, and joining a body's pieces
// briefly holds a second copy, so the uploads running at once hold at most
// 2 × MAX_CONCURRENT_UPLOADS × MAX_FILE_BYTES bytes.
const MAX_CONCURRENT_UPLOADS = 2
// Each open link, waiting or being uploaded, is a live credential, so few may be
// open at once: 10 covers a batch of files across two or three agents, and keeps
// a looping client from growing the map. A link being uploaded counts, because a
// refused upload returns it to waiting.
const MAX_OPEN_LINKS = 10
// 32 random bytes cannot be guessed, so the route needs no rate limit.
const CODE_BYTES = 32
// Long enough to tell links apart in a log, too short to rebuild a code from.
const LINK_ID_HEX_CHARS = 12

type UploadLinkRecord = {
  path: string
  maxBytes: number
  overwrite: boolean
  approvedBy: string | undefined
  expiresAt: DateTime<true>
  refusedAttempts: number
  state: "pending" | "uploading"
}

/** What an upload may write, handed to the route once its code is claimed. */
export type ClaimedUpload = Readonly<{
  codeHash: string
  linkId: string
  path: string
  /** The most bytes the body may hold, by the path's kind. */
  maxBytes: number
  overwrite: boolean
  approvedBy: string | undefined
}>

/** How a claimed upload ended: the file was saved, the upload was refused (its
 *  content, its size, or a body that stopped early), or the server failed. */
export type UploadOutcome = "written" | "refused" | "failed"

/** The result of presenting a code: claimed for this request, unknown (or used,
 *  expired, or claimed by another request that is still running), or valid with
 *  every upload slot busy. */
type ClaimOutcome =
  | Readonly<{ status: "claimed"; upload: ClaimedUpload }>
  | Readonly<{ status: "not_found" }>
  | Readonly<{ status: "busy" }>

export type UploadLink = Readonly<{
  code: string
  /** The address PUT /upload answers at, on this server's PUBLIC_URL. */
  url: string
  /** The most bytes the upload may hold: `limits.maxImageOrPdfBytes` for an
   *  image or a PDF, `limits.maxTextBytes` for any other file. */
  maxBytes: number
  /** Typed as a valid date, so its toISO() never returns null. */
  expiresAt: DateTime<true>
}>

/** The limits every link carries, for the link tool's description. */
type UploadLimits = Readonly<{
  ttlMinutes: number
  maxAttempts: number
  /** MAX_FILE_BYTES, or the proxy's body limit when that is lower: the proxy
   *  refuses a larger body before the server sees it, so a link that promised
   *  more would send the agent into that refusal. */
  maxImageOrPdfBytes: number
  /** Any file but an image or a PDF is text the server parses whole when it
   *  indexes or reads it, so it keeps the size of a /mcp request (or
   *  MAX_FILE_BYTES, when that is lower). */
  maxTextBytes: number
}>

export type UploadLinks = {
  limits: UploadLimits
  createLink: (
    params: { path: string; overwrite: boolean; approvedBy: string | undefined },
    logger: Logger,
  ) => Promise<UploadLink>
  claimUpload: (code: string) => ClaimOutcome
  settleUpload: (params: { upload: ClaimedUpload; outcome: UploadOutcome }) => void
}

const hashUploadCode = (code: string): string => {
  return createHash("sha256").update(code).digest("hex")
}

export const createUploadLinks = ({
  vaultPath,
  uploadUrl,
  maxFileBytes,
  proxyMaxBodyBytes,
  mcpJsonBodyLimitBytes,
  writableFolders,
}: {
  vaultPath: string
  uploadUrl: string
  maxFileBytes: number
  /** The largest body the proxy in front of the server passes on; undefined
   *  when no limit is known. */
  proxyMaxBodyBytes: number | undefined
  /** The largest body POST /mcp parses, so a link writes no larger text file
   *  than a client could already send. */
  mcpJsonBodyLimitBytes: number
} & WriteLimit): UploadLinks => {
  const limits: UploadLimits = {
    ttlMinutes: UPLOAD_LINK_TTL_MINUTES,
    maxAttempts: MAX_UPLOAD_ATTEMPTS,
    maxImageOrPdfBytes: Math.min(maxFileBytes, proxyMaxBodyBytes ?? maxFileBytes),
    // The proxy's limit does not lower this one, because vault_move_file also
    // uses it to refuse giving a larger image or PDF another kind's extension.
    maxTextBytes: Math.min(maxFileBytes, mcpJsonBodyLimitBytes),
  }

  const records = new Map<string, UploadLinkRecord>()

  const isExpired = (record: UploadLinkRecord): boolean => record.expiresAt <= DateTime.now()

  /** Each claim holds its slot until settleUpload takes its record out of
   *  "uploading"; nothing else deletes such a record. The store holds at most
   *  MAX_OPEN_LINKS records, so the count stays cheap. */
  const countActiveUploads = (): number => {
    return [...records.values()].filter((record) => record.state === "uploading").length
  }

  /** Deletes expired records that no request holds. A record being uploaded
   *  stays: its upload was admitted before expiry and finishes. */
  const purgeExpiredLinks = (): void => {
    for (const [codeHash, record] of records) {
      if (record.state === "pending" && isExpired(record)) records.delete(codeHash)
    }
  }

  /** Records a link for one write of a path, after the path checks a write
   *  runs before it has content (resolveFileWritePath refuses a traversing,
   *  hidden or over-long path and a note). The stored path is checked here, so
   *  the agent hears of a refusal before it sends the file, and again by the
   *  save, because the folder can change in between. */
  const createLink: UploadLinks["createLink"] = async ({ path, overwrite, approvedBy }, logger) => {
    const fullPath = assetOperations.resolveFileWritePath({ vaultPath, path })

    // Awaited before the open links are counted: a wait between the count and
    // the new record would let parallel calls pass MAX_OPEN_LINKS.
    await readWritableStoredPath({ vaultPath, fullPath, writableFolders })

    const maxBytes = assetOperations.isImageOrPdfPath(fullPath)
      ? limits.maxImageOrPdfBytes
      : limits.maxTextBytes

    purgeExpiredLinks()

    if (records.size >= MAX_OPEN_LINKS) {
      throw new Error(
        `${MAX_OPEN_LINKS} upload links are already waiting or being uploaded; use one, or wait for one to expire`,
      )
    }

    const code = randomBytes(CODE_BYTES).toString("base64url")
    const codeHash = hashUploadCode(code)
    const expiresAt = DateTime.now().plus({ minutes: UPLOAD_LINK_TTL_MINUTES })

    records.set(codeHash, {
      path,
      maxBytes,
      overwrite,
      approvedBy,
      expiresAt,
      refusedAttempts: 0,
      state: "pending",
    })
    logger.info("upload_link_created", {
      linkId: codeHash.slice(0, LINK_ID_HEX_CHARS),
      path,
      overwrite,
      approvedBy,
    })
    return { code, url: uploadUrl, maxBytes, expiresAt }
  }

  /** Looks a code up and claims it in one synchronous step, so two requests
   *  with one code cannot both be admitted. Expiry decides admission only here:
   *  an admitted upload finishes even when its link expires while the body
   *  arrives. A valid code that finds every slot busy is not admitted and
   *  costs no attempt. */
  const claimUpload: UploadLinks["claimUpload"] = (code) => {
    const codeHash = hashUploadCode(code)
    const record = records.get(codeHash)

    if (!record || record.state === "uploading") return { status: "not_found" }
    if (isExpired(record)) {
      records.delete(codeHash)
      return { status: "not_found" }
    }
    if (countActiveUploads() >= MAX_CONCURRENT_UPLOADS) return { status: "busy" }

    record.state = "uploading"
    return {
      status: "claimed",
      upload: {
        codeHash,
        linkId: codeHash.slice(0, LINK_ID_HEX_CHARS),
        path: record.path,
        maxBytes: record.maxBytes,
        overwrite: record.overwrite,
        approvedBy: record.approvedBy,
      },
    }
  }

  /** Ends a claimed upload. A written file uses the link up. A refusal counts
   *  one attempt; a refused or failed upload returns the link to pending while
   *  it has attempts left and has not expired. The route calls it once per
   *  claim, in a finally after the save has resolved, so a save still running
   *  never frees the link for another request. */
  const settleUpload: UploadLinks["settleUpload"] = ({ upload, outcome }) => {
    const record = records.get(upload.codeHash)

    if (!record) return
    if (outcome === "refused") record.refusedAttempts += 1

    const linkUsable =
      outcome !== "written" && record.refusedAttempts < MAX_UPLOAD_ATTEMPTS && !isExpired(record)

    if (!linkUsable) {
      records.delete(upload.codeHash)
      return
    }
    record.state = "pending"
  }

  return { limits, createLink, claimUpload, settleUpload }
}

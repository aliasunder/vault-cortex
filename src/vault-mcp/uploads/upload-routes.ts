/** PUT /upload: writes one file to the vault with a code from
 *  vault_get_upload_link, so an agent with a shell sends a file's bytes
 *  without them passing through its context. The route takes no bearer token:
 *  the code is the credential, so it answers every error itself and nothing
 *  about an upload reaches the shared error handler, which logs paths. */

import { Router } from "express"
import type { Request, Response } from "express"
import type { Logger } from "../../logger.js"
import type { ClientIpResolver } from "../../client-ip.js"
import { describeErrorForLog, describeErrorRelativeTo } from "../../utils/describe-error.js"
import { isErrnoException } from "../../utils/is-errno-exception.js"
import { assetOperations } from "../vault-operations/asset-operations.js"
import type { AssetWriteResult } from "../vault-operations/asset-operations.js"
import type { ClaimedUpload, UploadLinks } from "./upload-links.js"

export const UPLOAD_ROUTE_PATH = "/upload"

// Tells a client that found both upload slots busy when to send again; curl's
// --retry honours it. One upload of the default 50 MiB limit at a slow
// connection takes longer, but most uploads are small images.
const BUSY_RETRY_AFTER_S = 5

const BEARER_PREFIX = "Bearer "

type BodyReadOutcome =
  | Readonly<{ status: "read"; bytes: Uint8Array }>
  | Readonly<{ status: "too_large" }>
  | Readonly<{ status: "aborted" }>

/** The code a request carries in `Authorization: Bearer <code>`, or undefined. */
const readUploadCode = (req: Request): string | undefined => {
  const authorization = req.get("authorization")

  if (!authorization?.startsWith(BEARER_PREFIX)) return undefined
  return authorization.slice(BEARER_PREFIX.length).trim() || undefined
}

/** Reads the request body into memory, stopping at maxBytes so an oversized
 *  body is never held whole. A body that stops before its end (the client
 *  disconnects, or Node's request timeout ends it) reads as aborted. */
const readRequestBody = (req: Request, maxBytes: number): Promise<BodyReadOutcome> => {
  const declaredLength = Number(req.get("content-length"))

  if (declaredLength > maxBytes) return Promise.resolve({ status: "too_large" })

  return new Promise((resolve) => {
    const chunks: Buffer[] = []
    // Both change as chunks arrive: the running size, and whether the
    // promise has already resolved, since "close" follows "end" and "error".
    let receivedBytes = 0
    let settled = false

    const finish = (outcome: BodyReadOutcome): void => {
      if (settled) return
      settled = true
      req.off("data", onData)
      resolve(outcome)
    }
    const onData = (chunk: Buffer): void => {
      receivedBytes += chunk.length

      if (receivedBytes > maxBytes) {
        // Paused, not destroyed: destroying the request would close the
        // socket before the 413 reaches the client.
        req.pause()
        finish({ status: "too_large" })
        return
      }
      chunks.push(chunk)
    }

    req.on("data", onData)
    req.once("end", () => finish({ status: "read", bytes: Buffer.concat(chunks) }))
    req.once("error", () => finish({ status: "aborted" }))
    req.once("close", () => finish({ status: "aborted" }))
  })
}

const sendText = (res: Response, status: number, text: string): void => {
  res.status(status).set("Cache-Control", "no-store").type("text/plain").send(`${text}\n`)
}

const formatUploadResult = (path: string, result: AssetWriteResult): string => {
  switch (result.kind) {
    case "text":
      return `Wrote ${path}`
    case "binary":
      return `Wrote ${path} (${result.bytes} bytes, SHA-256 ${result.sha256})`
  }
}

/** Builds PUT /upload. Mounted only when the link tool is enabled. */
export const createUploadRoutes = (params: {
  vaultPath: string
  maxFileBytes: number
  windowsBindMount: boolean
  uploadLinks: UploadLinks
  resolveClientIp: ClientIpResolver
  logger: Logger
}): Router => {
  const { vaultPath, maxFileBytes, windowsBindMount, uploadLinks, resolveClientIp } = params
  const router = Router()

  /** Writes a claimed upload's body. Returns whether the file was written:
   *  once the save resolves the file is published, so the link is used even
   *  when the answer never reaches the client. */
  const writeClaimedUpload = async (
    upload: ClaimedUpload,
    req: Request,
    res: Response,
    uploadLogger: Logger,
  ): Promise<boolean> => {
    const body = await readRequestBody(req, maxFileBytes)

    if (body.status === "too_large") {
      uploadLogger.warn("upload_received", { outcome: "too_large" })
      res.set("Connection", "close")
      sendText(res, 413, `the file is larger than this server's limit of ${maxFileBytes} bytes`)
      return false
    }
    if (body.status === "aborted") {
      uploadLogger.warn("upload_received", { outcome: "aborted" })
      return false
    }

    const writeParams = {
      vaultPath,
      path: upload.path,
      bytes: body.bytes,
      overwrite: upload.overwrite,
      windowsBindMount,
    }

    try {
      const result = await assetOperations.writeAssetBytes(writeParams, uploadLogger)
      uploadLogger.info("upload_received", { outcome: "written", bytes: body.bytes.length })
      sendText(res, 200, formatUploadResult(upload.path, result))
      return true
    } catch (error) {
      // An error the server throws itself is a refusal of this upload (a
      // wrong format, a cut file, an existing file); a coded Node error is a
      // failure of the server's own disk.
      const refused = !isErrnoException(error)
      uploadLogger.warn("upload_received", {
        outcome: refused ? "refused" : "failed",
        bytes: body.bytes.length,
        ...describeErrorForLog(error),
      })
      sendText(res, refused ? 400 : 500, describeErrorRelativeTo({ error, directory: vaultPath }))
      return false
    }
  }

  router.put(UPLOAD_ROUTE_PATH, async (req, res) => {
    const code = readUploadCode(req)
    const claim = code ? uploadLinks.claimUpload(code) : { status: "not_found" as const }

    switch (claim.status) {
      case "not_found":
        sendText(res, 404, "upload link not found: it is unknown, used, expired, or in use")
        return
      case "busy":
        res.set("Retry-After", String(BUSY_RETRY_AFTER_S))
        sendText(res, 503, "two uploads are already running; send again shortly")
        return
      case "claimed":
        break
    }

    const { upload } = claim
    const uploadLogger = params.logger.child({
      linkId: upload.linkId,
      path: upload.path,
      approvedBy: upload.approvedBy,
      clientIp: resolveClientIp(req),
    })

    // writeClaimedUpload answers its own errors; this catch is for a fault in
    // that answer itself, and the finally settles the claim whatever happens,
    // so a slot is never held and a link never stays claimed.
    let written = false

    try {
      written = await writeClaimedUpload(upload, req, res, uploadLogger)
    } catch (error) {
      uploadLogger.error("upload_failed", describeErrorForLog(error))
      if (!res.headersSent) sendText(res, 500, "the upload failed on the server")
    } finally {
      uploadLinks.settleUpload({ upload, written })
    }
  })

  return router
}

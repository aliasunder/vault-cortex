/** PUT /upload: writes one file to the vault with a code from
 *  vault_get_upload_link, so an agent with a shell sends a file's bytes
 *  without them passing through its context. The route takes no bearer token:
 *  the code is the credential, so it answers every error itself and nothing
 *  about an upload reaches the shared error handler, which logs paths. */

import { Router } from "express"
import type { Request, Response } from "express"
import type { Logger } from "../../logger.js"
import type { ClientIpResolver } from "../../client-ip.js"
import { parseBearer } from "../../auth.js"
import { describeErrorForLog, describeErrorRelativeTo } from "../../utils/describe-error.js"
import { isErrnoException } from "../../utils/is-errno-exception.js"
import { assetOperations } from "../vault-operations/asset-operations.js"
import { formatAssetWriteResult } from "../mcp-core/tools/tool-helpers.js"
import { appendRemedy, remedyForCodedError } from "../mcp-core/utils/coded-error-remedy.js"
import type { ClaimedUpload, UploadLinks, UploadOutcome } from "./upload-links.js"

export const UPLOAD_ROUTE_PATH = "/upload"

// Tells a client that found both upload slots busy when to send again; curl's
// --retry honours it. One upload of the default 50 MiB limit at a slow
// connection takes longer, but most uploads are small images.
const BUSY_RETRY_AFTER_S = 5

type BodyReadOutcome =
  | Readonly<{ status: "read"; bytes: Uint8Array }>
  | Readonly<{ status: "too_large" }>
  | Readonly<{ status: "aborted" }>

/** Reads the request body into memory, stopping at maxBytes so an oversized
 *  body is never held whole. A body that stops before its end (the client
 *  disconnects, or Node's request timeout ends it) reads as aborted. */
const readRequestBody = (req: Request, maxBytes: number): Promise<BodyReadOutcome> => {
  const declaredLength = req.get("content-length")

  if (declaredLength && Number(declaredLength) > maxBytes) {
    return Promise.resolve({ status: "too_large" })
  }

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

/** Builds PUT /upload. Mounted only when the link tool is enabled. */
export const createUploadRoutes = ({
  vaultPath,
  windowsBindMount,
  uploadLinks,
  resolveClientIp,
  logger,
}: {
  vaultPath: string
  windowsBindMount: boolean
  uploadLinks: UploadLinks
  resolveClientIp: ClientIpResolver
  logger: Logger
}): Router => {
  const router = Router()

  /** Writes a claimed upload's body and answers the request. Once the save
   *  resolves the file is published, so the outcome is "written" even when the
   *  answer never reaches the client. */
  const writeClaimedUpload = async (
    upload: ClaimedUpload,
    req: Request,
    res: Response,
    uploadLogger: Logger,
  ): Promise<UploadOutcome> => {
    const body = await readRequestBody(req, upload.maxBytes)

    if (body.status === "too_large") {
      uploadLogger.warn("upload_received", { outcome: "too_large" })
      res.set("Connection", "close")
      sendText(res, 413, `the file is larger than this link's limit of ${upload.maxBytes} bytes`)
      return "refused"
    }
    if (body.status === "aborted") {
      uploadLogger.warn("upload_received", { outcome: "aborted" })
      return "refused"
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
      sendText(res, 200, formatAssetWriteResult({ path: upload.path, writeResult: result }))
      return "written"
    } catch (error) {
      // An error the server throws itself is a refusal of this upload (a
      // wrong format, a cut file, an existing file); a coded Node error is a
      // failure of the server's own disk. Either answer carries the remedy
      // vault_write_file gives for the same error.
      const outcome = isErrnoException(error) ? "failed" : "refused"
      const message = describeErrorRelativeTo({ error, directory: vaultPath })

      uploadLogger.warn("upload_received", {
        outcome,
        bytes: body.bytes.length,
        ...describeErrorForLog(error),
      })
      sendText(
        res,
        outcome === "failed" ? 500 : 400,
        appendRemedy({ message, remedy: remedyForCodedError(error) }),
      )
      return outcome
    }
  }

  router.put(UPLOAD_ROUTE_PATH, async (req, res) => {
    const code = parseBearer(req.get("authorization"))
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
    const uploadLogger = logger.child({
      linkId: upload.linkId,
      path: upload.path,
      approvedBy: upload.approvedBy,
      clientIp: resolveClientIp(req),
    })

    // writeClaimedUpload answers its own errors; this catch is for a fault in
    // that answer itself, a failure of the server's, and the finally settles
    // the claim whatever happens, so a slot is never held and a link never
    // stays claimed.
    let outcome: UploadOutcome = "failed"

    try {
      outcome = await writeClaimedUpload(upload, req, res, uploadLogger)
    } catch (error) {
      uploadLogger.error("upload_failed", describeErrorForLog(error))
      if (!res.headersSent) sendText(res, 500, "the upload failed on the server")
    } finally {
      uploadLinks.settleUpload({ upload, outcome })
    }
  })

  return router
}

/** PUT /upload: writes one file to the vault with a code from
 *  vault_get_upload_link, so an agent with a shell sends a file's bytes
 *  without them passing through its context. The route takes no MCP access
 *  token: the link's one-time code, sent as a bearer token, is the credential.
 *  The route answers every error itself, with the text and remedy
 *  vault_write_file gives. */

import { Router } from "express"
import type { Request, Response } from "express"
import type { Logger } from "../../logger.js"
import type { ClientIpResolver } from "../http/client-ip.js"
import { parseBearer } from "../../auth.js"
import { describeErrorForLog, describeErrorRelativeTo } from "../../utils/describe-error.js"
import { isErrnoException } from "../../utils/is-errno-exception.js"
import { assetOperations } from "../vault-operations/asset-operations.js"
import type { AssetWriteResult } from "../vault-operations/asset-operations.js"
import { appendRemedy, remedyForCodedError } from "../mcp-core/utils/coded-error-remedy.js"
import { formatAssetWriteResult } from "../mcp-core/utils/write-result-text.js"
import type { VersionHistory } from "../vault-operations/version-history/version-history.js"
import { TOOL_NAMES } from "../mcp-core/tool-registry.js"
import type { ClaimedUpload, UploadLinks, UploadOutcome } from "./upload-links.js"

export const UPLOAD_ROUTE_PATH = "/upload"

// Tells a client that found every upload slot busy when to send again; curl's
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
    // The running size grows as each chunk arrives.
    let receivedBytes = 0

    // "close" follows "end" and "error", so finish can run twice; the promise
    // keeps the first outcome.
    const finish = (outcome: BodyReadOutcome): void => {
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

type UploadAnswer = Readonly<{ status: number; text: string; closeConnection: boolean }>

/** How a claimed upload ended, which settles its link, and what to answer:
 *  nothing when the client is gone. */
type UploadResult = Readonly<{ outcome: UploadOutcome; answer: UploadAnswer | undefined }>

/** How a save ended: the file was written, or the error's text to answer with. */
type SaveResult =
  | Readonly<{ outcome: "written"; writeResult: AssetWriteResult }>
  | Readonly<{ outcome: "refused" | "failed"; message: string }>

const SERVER_FAULT_RESULT: UploadResult = {
  outcome: "failed",
  answer: { status: 500, text: "the upload failed on the server", closeConnection: false },
}

/** Error codes a save gets from the path the link names, not from the
 *  server, so every send to that link fails the same way: a parent that is a
 *  file (EEXIST, ENOTDIR), a folder at the path (EISDIR), a name too long
 *  (ENAMETOOLONG) or a symlink loop (ELOOP). */
const PATH_ERROR_CODES: ReadonlySet<string> = new Set([
  "EEXIST",
  "ENOTDIR",
  "EISDIR",
  "ENAMETOOLONG",
  "ELOOP",
])

/** True for a coded Node error the path does not cause, such as a full disk.
 *  The server's own refusals carry no `code`, even one whose text starts with
 *  "EINVAL:". An EarlierTextNotKeptError carries one, because the server failed
 *  and not the upload. */
const isServerFailure = (error: unknown): boolean => {
  return isErrnoException(error) && !PATH_ERROR_CODES.has(error.code)
}

/** Builds PUT /upload. Mounted only when the link tool is enabled. */
export const createUploadRoutes = ({
  vaultPath,
  windowsBindMount,
  uploadLinks,
  versionHistory,
  resolveClientIp,
  logger,
}: {
  vaultPath: string
  windowsBindMount: boolean
  uploadLinks: UploadLinks
  versionHistory: Pick<VersionHistory, "runOperation">
  resolveClientIp: ClientIpResolver
  logger: Logger
}): Router => {
  const router = Router()

  /** Saves an upload's bytes. An error without a `code`, or one the path causes,
   *  is a refusal of this upload (a wrong format, a cut file, an existing file, a
   *  parent that is a file), so it counts an attempt; any other coded error is a
   *  failure of the server. Either answer carries
   *  the remedy vault_write_file gives for the same error. */
  const saveUploadBytes = async (
    upload: ClaimedUpload,
    bytes: Uint8Array,
    uploadLogger: Logger,
  ): Promise<SaveResult> => {
    const writeParams = {
      vaultPath,
      path: upload.path,
      bytes,
      overwrite: upload.overwrite,
      windowsBindMount,
    }
    // The tool that made the link is the one a reader of the history knows
    const source = {
      tool: TOOL_NAMES.VAULT_GET_UPLOAD_LINK,
      member: upload.approvedBy,
      app: upload.clientName,
    }

    try {
      const writeResult = await versionHistory.runOperation(source, (changeRecorder) => {
        return assetOperations.writeAssetBytes({ ...writeParams, changeRecorder }, uploadLogger)
      })
      return { outcome: "written", writeResult }
    } catch (error) {
      const outcome = isServerFailure(error) ? "failed" : "refused"
      const message = describeErrorRelativeTo({ error, directory: vaultPath })

      uploadLogger.warn("upload_received", {
        outcome,
        bytes: bytes.length,
        ...describeErrorForLog(error),
      })
      return { outcome, message: appendRemedy({ message, remedy: remedyForCodedError(error) }) }
    }
  }

  /** Reads and saves a claimed upload's body. Once the save resolves the file
   *  is published, so the outcome is "written" whatever then happens to the
   *  answer. */
  const receiveUpload = async (
    upload: ClaimedUpload,
    req: Request,
    uploadLogger: Logger,
  ): Promise<UploadResult> => {
    const body = await readRequestBody(req, upload.maxBytes)

    switch (body.status) {
      case "too_large":
        uploadLogger.warn("upload_received", { outcome: "too_large" })
        return {
          outcome: "refused",
          // The rest of the body is never read, so the connection closes
          // after the 413 instead of staying open for it.
          answer: {
            status: 413,
            text: `the file is larger than this link's limit of ${upload.maxBytes} bytes`,
            closeConnection: true,
          },
        }
      case "aborted":
        uploadLogger.warn("upload_received", { outcome: "aborted" })
        return { outcome: "refused", answer: undefined }
      case "read":
        break
    }

    const saved = await saveUploadBytes(upload, body.bytes, uploadLogger)

    if (saved.outcome !== "written") {
      const status = saved.outcome === "failed" ? 500 : 400
      return {
        outcome: saved.outcome,
        answer: { status, text: saved.message, closeConnection: false },
      }
    }
    uploadLogger.info("upload_received", { outcome: "written", bytes: body.bytes.length })
    return {
      outcome: "written",
      answer: {
        status: 200,
        text: formatAssetWriteResult(upload.path, saved.writeResult),
        closeConnection: false,
      },
    }
  }

  /** Receives a claimed upload, settles its claim, then answers. Settling
   *  comes first and in a finally, so no upload slot stays taken, no link
   *  stays claimed, and a written file uses its link up even when sending
   *  the answer fails. */
  const answerClaimedUpload = async (
    upload: ClaimedUpload,
    req: Request,
    res: Response,
  ): Promise<void> => {
    const uploadLogger = logger.child({
      linkId: upload.linkId,
      path: upload.path,
      approvedBy: upload.approvedBy,
      clientIp: resolveClientIp(req),
    })
    // Replaced by receiveUpload's result; stays the server-fault result when
    // receiveUpload throws, so the finally always has an outcome to settle.
    let result = SERVER_FAULT_RESULT

    try {
      result = await receiveUpload(upload, req, uploadLogger)
    } catch (error) {
      uploadLogger.error("upload_failed", describeErrorForLog(error))
    } finally {
      uploadLinks.settleUpload({ upload, outcome: result.outcome })
    }

    if (!result.answer) return
    if (result.answer.closeConnection) res.set("Connection", "close")
    sendText(res, result.answer.status, result.answer.text)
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
        sendText(res, 503, "the server is busy with other uploads; send again shortly")
        return
      case "claimed":
        await answerClaimedUpload(claim.upload, req, res)
        return
    }
  })

  return router
}

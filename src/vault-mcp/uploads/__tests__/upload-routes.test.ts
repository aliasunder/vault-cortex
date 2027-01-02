import { createHash } from "node:crypto"
import { request, type ClientRequest, type IncomingMessage } from "node:http"
import type { AddressInfo } from "node:net"
import { mkdir, mkdtemp, readdir, readFile, rm, symlink, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import express from "express"
import sharp from "sharp"
import { describe, expect, it, onTestFinished, vi } from "vitest"
import { createUploadLinks, type ClaimedUpload, type UploadLinks } from "../upload-links.js"
import { createUploadRoutes } from "../upload-routes.js"
import { uploadCodeHash, uploadLinkId } from "./helpers/upload-code-hash.js"
import { assetOperations } from "../../vault-operations/asset-operations.js"
import {
  recordingLogger,
  type LogCall,
} from "../../mcp-core/prompts/__tests__/prompt-test-harness.js"
import { unusedVersionHistory } from "../../../__tests__/helpers/version-history.js"
import type { VersionHistory } from "../../vault-operations/version-history/contract/version-history-contract.js"
import { createTestHistory } from "../../vault-operations/version-history/__tests__/helpers/create-test-history.js"
import {
  createRefusingRecorder,
  textNotKeptMessage,
} from "../../vault-operations/version-history/__tests__/helpers/create-refusing-recorder.js"
import { logger } from "../../../logger.js"
import { deviceAdvisory } from "../../../__tests__/helpers/new-name-messages.js"

// Small enough that a test body can pass it without a large fixture.
const TEST_MAX_FILE_BYTES = 4096
const NOT_FOUND_TEXT = "upload link not found: it is unknown, used, expired, or in use\n"

const pngBytes = await sharp({
  create: { width: 4, height: 4, channels: 3, background: { r: 200, g: 40, b: 40 } },
})
  .png()
  .toBuffer()

const sha256Of = (bytes: Uint8Array): string => createHash("sha256").update(bytes).digest("hex")

/** The claim a link made by startUploadServer's createLink settles. */
const claimedUploadFor = (params: {
  code: string
  path: string
  overwrite?: boolean
}): ClaimedUpload => ({
  codeHash: uploadCodeHash(params.code),
  linkId: uploadLinkId(params.code),
  path: params.path,
  maxBytes: TEST_MAX_FILE_BYTES,
  overwrite: params.overwrite ?? false,
  approvedBy: undefined,
  clientName: undefined,
})

type UploadServer = {
  vaultPath: string
  uploadLinks: UploadLinks
  logs: LogCall[]
  port: number
  createLink: (path: string, overwrite?: boolean) => string
}

const createUploadVault = async (): Promise<string> => {
  const vaultPath = await mkdtemp(join(tmpdir(), "upload-routes-"))
  onTestFinished(() => rm(vaultPath, { recursive: true, force: true }))
  return vaultPath
}

const startUploadServer = async (
  options: {
    maxFileBytes?: number
    vaultPath?: string
    versionHistory?: Pick<VersionHistory, "startRecorder">
  } = {},
): Promise<UploadServer> => {
  const { maxFileBytes = TEST_MAX_FILE_BYTES, versionHistory = unusedVersionHistory } = options
  const vaultPath = options.vaultPath ?? (await createUploadVault())
  const logs: LogCall[] = []
  const uploadLinks = createUploadLinks({
    vaultPath,
    uploadUrl: "http://localhost/upload",
    maxFileBytes,
    proxyMaxBodyBytes: undefined,
    mcpJsonBodyLimitBytes: 5_242_880,
  })
  const app = express()

  app.use(
    createUploadRoutes({
      vaultPath,
      windowsBindMount: false,
      uploadLinks,
      versionHistory,
      resolveClientIp: () => "203.0.113.7",
      logger: recordingLogger(logs),
    }),
  )
  const httpServer = app.listen(0)
  await new Promise<void>((resolve) => httpServer.once("listening", () => resolve()))
  onTestFinished(() => {
    return new Promise<void>((resolve) => {
      httpServer.closeAllConnections()
      httpServer.close(() => resolve())
    })
  })
  const address: AddressInfo | string | null = httpServer.address()

  if (!address || typeof address === "string") throw new Error("server has no port")

  const createLink = (path: string, overwrite = false): string => {
    return uploadLinks.createLink(
      { path, overwrite, approvedBy: undefined, clientName: undefined },
      logger,
    ).code
  }
  return { vaultPath, uploadLinks, logs, port: address.port, createLink }
}

type UploadAnswer = { status: number; text: string; headers: IncomingMessage["headers"] }

const readAnswer = (response: IncomingMessage): Promise<UploadAnswer> => {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = []

    response.on("data", (chunk: Buffer) => chunks.push(chunk))
    response.once("end", () => {
      resolve({
        status: response.statusCode ?? 0,
        text: Buffer.concat(chunks).toString("utf8"),
        headers: response.headers,
      })
    })
    response.once("error", reject)
  })
}

/** Opens a PUT /upload and returns the request, whose body the test writes,
 *  and its answer. */
const openUpload = (params: {
  port: number
  code: string | undefined
  headers?: Record<string, string | number>
}): { clientRequest: ClientRequest; answer: Promise<UploadAnswer> } => {
  const clientRequest = request({
    host: "127.0.0.1",
    port: params.port,
    method: "PUT",
    path: "/upload",
    headers: {
      ...(params.code ? { Authorization: `Bearer ${params.code}` } : {}),
      ...params.headers,
    },
  })
  const responseArrived = new Promise<IncomingMessage>((resolve, reject) => {
    clientRequest.once("response", resolve)
    clientRequest.once("error", reject)
  })
  const readUploadAnswer = async (): Promise<UploadAnswer> => readAnswer(await responseArrived)
  return { clientRequest, answer: readUploadAnswer() }
}

const upload = (params: {
  port: number
  code: string | undefined
  body: Uint8Array
  headers?: Record<string, string | number>
}): Promise<UploadAnswer> => {
  const { clientRequest, answer } = openUpload({
    port: params.port,
    code: params.code,
    headers: { "Content-Length": params.body.length, ...params.headers },
  })
  clientRequest.end(params.body)
  return answer
}

const listVault = (vaultPath: string): Promise<string[]> => readdir(vaultPath, { recursive: true })

describe("PUT /upload", () => {
  it("writes a PNG byte-exact and answers with its size and SHA-256", async () => {
    const server = await startUploadServer()
    const code = server.createLink("attachments/dot.png")

    const answer = await upload({ port: server.port, code, body: pngBytes })

    expect({ status: answer.status, text: answer.text }).toEqual({
      status: 200,
      text: `Wrote attachments/dot.png (${pngBytes.length} bytes, SHA-256 ${sha256Of(pngBytes)})\n`,
    })
    expect(await readFile(join(server.vaultPath, "attachments/dot.png"))).toEqual(pngBytes)
  })

  it("adds what a new name's character limits to the answer", async () => {
    const server = await startUploadServer()
    const code = server.createLink("data/What is it?.csv")

    const answer = await upload({ port: server.port, code, body: Buffer.from("a,b\n1,2\n") })

    expect({ status: answer.status, text: answer.text }).toEqual({
      status: 200,
      text: `Wrote data/What is it?.csv. ${deviceAdvisory({ quotedCharacter: '"?"', addedPath: "data/What is it?.csv" })}\n`,
    })
  })

  it("writes a file sent with no Content-Type", async () => {
    const server = await startUploadServer()
    const code = server.createLink("data/rows.csv")
    const csvBytes = Buffer.from("a,b\n1,2\n")

    const answer = await upload({ port: server.port, code, body: csvBytes })

    expect({ status: answer.status, text: answer.text }).toEqual({
      status: 200,
      text: "Wrote data/rows.csv\n",
    })
    expect(await readFile(join(server.vaultPath, "data/rows.csv"))).toEqual(csvBytes)
  })

  it("answers a second upload with the same code with the not-found 404", async () => {
    const server = await startUploadServer()
    const code = server.createLink("attachments/dot.png")
    await upload({ port: server.port, code, body: pngBytes })

    const secondAnswer = await upload({ port: server.port, code, body: pngBytes })

    expect({ status: secondAnswer.status, text: secondAnswer.text }).toEqual({
      status: 404,
      text: NOT_FOUND_TEXT,
    })
  })

  it("answers an unknown code and a missing header with the same 404, uncached", async () => {
    const server = await startUploadServer()
    server.createLink("attachments/dot.png")

    const unknownAnswer = await upload({ port: server.port, code: "not-a-code", body: pngBytes })
    const missingAnswer = await upload({ port: server.port, code: undefined, body: pngBytes })

    expect(
      [unknownAnswer, missingAnswer].map((answer) => ({
        status: answer.status,
        text: answer.text,
        cacheControl: answer.headers["cache-control"],
      })),
    ).toEqual([
      { status: 404, text: NOT_FOUND_TEXT, cacheControl: "no-store" },
      { status: 404, text: NOT_FOUND_TEXT, cacheControl: "no-store" },
    ])
    expect(await listVault(server.vaultPath)).toEqual([])
  })

  it("answers an expired link with the 404", async () => {
    vi.useFakeTimers({ now: new Date("2026-12-19T12:00:00.000Z"), toFake: ["Date"] })
    onTestFinished(() => {
      vi.useRealTimers()
    })
    const server = await startUploadServer()
    const code = server.createLink("attachments/dot.png")

    vi.advanceTimersByTime(5 * 60 * 1000)
    const answer = await upload({ port: server.port, code, body: pngBytes })

    expect({ status: answer.status, text: answer.text }).toEqual({
      status: 404,
      text: NOT_FOUND_TEXT,
    })
    expect(await listVault(server.vaultPath)).toEqual([])
  })

  it("writes an upload admitted before expiry whose body arrives after it", async () => {
    vi.useFakeTimers({ now: new Date("2026-12-19T12:00:00.000Z"), toFake: ["Date"] })
    onTestFinished(() => {
      vi.useRealTimers()
    })
    const server = await startUploadServer()
    const claimUpload = vi.spyOn(server.uploadLinks, "claimUpload")
    const code = server.createLink("attachments/dot.png")
    const { clientRequest, answer } = openUpload({
      port: server.port,
      code,
      headers: { "Content-Length": pngBytes.length },
    })

    clientRequest.write(pngBytes.subarray(0, 10))
    await vi.waitFor(() => expect(claimUpload).toHaveBeenCalledTimes(1))
    vi.advanceTimersByTime(6 * 60 * 1000)
    clientRequest.end(pngBytes.subarray(10))

    expect((await answer).status).toBe(200)
    expect(await readFile(join(server.vaultPath, "attachments/dot.png"))).toEqual(pngBytes)
  })

  it("admits one of two overlapping uploads with one code and writes once", async () => {
    const server = await startUploadServer()
    const claimUpload = vi.spyOn(server.uploadLinks, "claimUpload")
    const writeAssetBytes = vi.spyOn(assetOperations, "writeAssetBytes")
    onTestFinished(() => writeAssetBytes.mockRestore())
    const code = server.createLink("attachments/dot.png")
    const first = openUpload({
      port: server.port,
      code,
      headers: { "Content-Length": pngBytes.length },
    })

    first.clientRequest.write(pngBytes.subarray(0, 10))
    await vi.waitFor(() => expect(claimUpload).toHaveBeenCalledTimes(1))
    const secondAnswer = await upload({ port: server.port, code, body: pngBytes })
    first.clientRequest.end(pngBytes.subarray(10))
    const firstAnswer = await first.answer

    expect(
      [firstAnswer, secondAnswer].map((answer) => ({ status: answer.status, text: answer.text })),
    ).toEqual([
      {
        status: 200,
        text: `Wrote attachments/dot.png (${pngBytes.length} bytes, SHA-256 ${sha256Of(pngBytes)})\n`,
      },
      { status: 404, text: NOT_FOUND_TEXT },
    ])
    expect(writeAssetBytes).toHaveBeenCalledTimes(1)
  })

  it("answers a 404 to a request with the code while that code's save is running", async () => {
    const server = await startUploadServer()
    const code = server.createLink("attachments/dot.png")
    const realWrite = assetOperations.writeAssetBytes
    const { promise: saveMayFinish, resolve: letSaveFinish } = Promise.withResolvers<undefined>()
    const { promise: saveStarted, resolve: markSaveStarted } = Promise.withResolvers<undefined>()
    const writeAssetBytes = vi
      .spyOn(assetOperations, "writeAssetBytes")
      .mockImplementationOnce(async (params, writeLogger) => {
        markSaveStarted(undefined)
        await saveMayFinish
        return realWrite(params, writeLogger)
      })
    onTestFinished(() => writeAssetBytes.mockRestore())

    const firstAnswer = upload({ port: server.port, code, body: pngBytes })
    await saveStarted
    const secondAnswer = await upload({ port: server.port, code, body: pngBytes })
    letSaveFinish(undefined)

    expect({ status: secondAnswer.status, text: secondAnswer.text }).toEqual({
      status: 404,
      text: NOT_FOUND_TEXT,
    })
    expect((await firstAnswer).status).toBe(200)
  })

  it("answers a third concurrent upload with 503 and Retry-After, and takes it once a slot frees", async () => {
    const server = await startUploadServer()
    const claimUpload = vi.spyOn(server.uploadLinks, "claimUpload")
    const slowUploads = ["a.png", "b.png"].map((path) =>
      openUpload({
        port: server.port,
        code: server.createLink(path),
        headers: { "Content-Length": pngBytes.length },
      }),
    )
    const thirdCode = server.createLink("c.png")

    for (const slowUpload of slowUploads) slowUpload.clientRequest.write(pngBytes.subarray(0, 10))
    await vi.waitFor(() => expect(claimUpload).toHaveBeenCalledTimes(2))
    const busyAnswer = await upload({ port: server.port, code: thirdCode, body: pngBytes })
    for (const slowUpload of slowUploads) slowUpload.clientRequest.end(pngBytes.subarray(10))
    await Promise.all(slowUploads.map((slowUpload) => slowUpload.answer))
    const laterAnswer = await upload({ port: server.port, code: thirdCode, body: pngBytes })

    expect({
      status: busyAnswer.status,
      retryAfter: busyAnswer.headers["retry-after"],
      text: busyAnswer.text,
    }).toEqual({
      status: 503,
      retryAfter: "5",
      text: "the server is busy with other uploads; send again shortly\n",
    })
    expect(laterAnswer.status).toBe(200)
  })

  it("leaves a refused upload's link usable until its third refusal", async () => {
    const server = await startUploadServer()
    const code = server.createLink("attachments/dot.png")
    const jpegBytes = await sharp(pngBytes).jpeg().toBuffer()

    const refusals = []
    for (let attempt = 1; attempt <= 3; attempt += 1) {
      refusals.push(await upload({ port: server.port, code, body: jpegBytes }))
    }
    const fourthAnswer = await upload({ port: server.port, code, body: pngBytes })

    expect(refusals.map((answer) => ({ status: answer.status, text: answer.text }))).toEqual(
      Array.from({ length: 3 }, () => ({
        status: 400,
        text: '[Error]: content for "attachments/dot.png" is not a PNG file: it is a JPEG file\n',
      })),
    )
    expect(fourthAnswer.status).toBe(404)
    expect(await listVault(server.vaultPath)).toEqual([])
  })

  it("answers 413 to a body declared larger than the limit, writes nothing and counts one attempt", async () => {
    const server = await startUploadServer()
    const code = server.createLink("data/big.csv")
    const oversizedBody = Buffer.alloc(TEST_MAX_FILE_BYTES + 1, "a")

    const tooLargeAnswer = await upload({ port: server.port, code, body: oversizedBody })
    const laterAnswers = []
    for (let attempt = 2; attempt <= 4; attempt += 1) {
      laterAnswers.push(await upload({ port: server.port, code, body: Buffer.from("\u0001") }))
    }

    expect({
      status: tooLargeAnswer.status,
      text: tooLargeAnswer.text,
      connection: tooLargeAnswer.headers.connection,
    }).toEqual({
      status: 413,
      text: `the file is larger than this link's limit of ${TEST_MAX_FILE_BYTES} bytes\n`,
      connection: "close",
    })
    // The 413 was attempt 1, so two refusals end the link and the third answer is a 404.
    expect(laterAnswers.map((answer) => answer.status)).toEqual([400, 400, 404])
    expect(await listVault(server.vaultPath)).toEqual([])
  })

  it("holds a text upload to 5 MiB while an image link reads past it", async () => {
    const server = await startUploadServer({ maxFileBytes: 6 * 1024 * 1024 })
    const overTextLimit = Buffer.alloc(5 * 1024 * 1024 + 1, "a")

    // Only the headers are sent. The server refuses a declared size without
    // reading the body and closes the connection, and on macOS a client still
    // writing 5 MiB then can fail before it reads the 413.
    const { clientRequest, answer } = openUpload({
      port: server.port,
      code: server.createLink("boards/plan.canvas"),
      headers: { "Content-Length": overTextLimit.length },
    })
    clientRequest.flushHeaders()
    const canvasAnswer = await answer
    const imageAnswer = await upload({
      port: server.port,
      code: server.createLink("attachments/photo.png"),
      body: overTextLimit,
    })

    expect([
      { status: canvasAnswer.status, text: canvasAnswer.text },
      { status: imageAnswer.status, text: imageAnswer.text },
    ]).toEqual([
      { status: 413, text: "the file is larger than this link's limit of 5242880 bytes\n" },
      { status: 400, text: '[Error]: content for "attachments/photo.png" is not a PNG file\n' },
    ])
    expect(await listVault(server.vaultPath)).toEqual([])
  })

  it("answers 413 to a chunked body that grows past the limit", async () => {
    const server = await startUploadServer()
    const code = server.createLink("data/big.csv")
    const { clientRequest, answer } = openUpload({
      port: server.port,
      code,
      headers: { "Transfer-Encoding": "chunked" },
    })

    clientRequest.write(Buffer.alloc(TEST_MAX_FILE_BYTES, "a"))
    clientRequest.end(Buffer.alloc(16, "a"))
    const tooLargeAnswer = await answer

    expect({
      status: tooLargeAnswer.status,
      text: tooLargeAnswer.text,
      connection: tooLargeAnswer.headers.connection,
    }).toEqual({
      status: 413,
      text: `the file is larger than this link's limit of ${TEST_MAX_FILE_BYTES} bytes\n`,
      connection: "close",
    })
    expect(await listVault(server.vaultPath)).toEqual([])
  })

  it("writes a body of exactly the link's limit", async () => {
    const server = await startUploadServer()
    const code = server.createLink("data/full.csv")
    const fullBody = Buffer.alloc(TEST_MAX_FILE_BYTES, "a")

    const answer = await upload({ port: server.port, code, body: fullBody })

    expect({ status: answer.status, text: answer.text }).toEqual({
      status: 200,
      text: "Wrote data/full.csv\n",
    })
    expect(await readFile(join(server.vaultPath, "data/full.csv"))).toEqual(fullBody)
  })

  it("counts an aborted body as one attempt and writes nothing", async () => {
    const server = await startUploadServer()
    const claimUpload = vi.spyOn(server.uploadLinks, "claimUpload")
    const settleUpload = vi.spyOn(server.uploadLinks, "settleUpload")
    const code = server.createLink("attachments/dot.png")
    const { clientRequest, answer } = openUpload({
      port: server.port,
      code,
      headers: { "Content-Length": pngBytes.length },
    })
    // Attached now, so the rejection the destroy below causes is never unhandled.
    const answerRejected = expect(answer).rejects.toMatchObject({
      message: "socket hang up",
      code: "ECONNRESET",
    })

    clientRequest.write(pngBytes.subarray(0, 10))
    // The route claims the code and starts reading the body in one step.
    await vi.waitFor(() => expect(claimUpload).toHaveBeenCalledTimes(1))
    clientRequest.destroy()
    await vi.waitFor(() => expect(settleUpload).toHaveBeenCalledTimes(1))
    const jpegBytes = await sharp(pngBytes).jpeg().toBuffer()
    const laterAnswers = []
    for (let attempt = 2; attempt <= 4; attempt += 1) {
      laterAnswers.push(await upload({ port: server.port, code, body: jpegBytes }))
    }

    await answerRejected
    expect(settleUpload).toHaveBeenCalledWith({
      upload: claimedUploadFor({ code, path: "attachments/dot.png" }),
      outcome: "refused",
    })
    expect(laterAnswers.map((laterAnswer) => laterAnswer.status)).toEqual([400, 400, 404])
    expect(await listVault(server.vaultPath)).toEqual([])
  })

  it.each([
    { label: "a new file", existingBytes: undefined },
    { label: "an overwrite", existingBytes: Buffer.from("old") },
  ])(
    "uses the link once $label is written, even when the client never hears back",
    async ({ existingBytes }) => {
      const server = await startUploadServer()
      const path = "data/rows.csv"
      const settleUpload = vi.spyOn(server.uploadLinks, "settleUpload")

      if (existingBytes) {
        await mkdir(join(server.vaultPath, "data"))
        await writeFile(join(server.vaultPath, path), existingBytes)
      }
      const csvBytes = Buffer.from("a,b\n1,2\n")
      const code = server.createLink(path, Boolean(existingBytes))
      const realWrite = assetOperations.writeAssetBytes
      const { clientRequest, answer } = openUpload({
        port: server.port,
        code,
        headers: { "Content-Length": csvBytes.length },
      })
      // Attached now, so the rejection the destroy below causes is never unhandled.
      const answerRejected = expect(answer).rejects.toMatchObject({
        message: "socket hang up",
        code: "ECONNRESET",
      })
      const writeAssetBytes = vi
        .spyOn(assetOperations, "writeAssetBytes")
        .mockImplementationOnce(async (params, writeLogger) => {
          const result = await realWrite(params, writeLogger)
          clientRequest.destroy()
          return result
        })
      onTestFinished(() => writeAssetBytes.mockRestore())

      clientRequest.end(csvBytes)
      await vi.waitFor(() => expect(settleUpload).toHaveBeenCalledTimes(1))
      const retryAnswer = await upload({ port: server.port, code, body: csvBytes })

      await answerRejected
      expect(settleUpload).toHaveBeenCalledWith({
        upload: claimedUploadFor({ code, path, overwrite: Boolean(existingBytes) }),
        outcome: "written",
      })
      expect(retryAnswer.status).toBe(404)
      expect(await readFile(join(server.vaultPath, path))).toEqual(csvBytes)
    },
  )

  it("refuses to replace an existing file through a link made without overwrite", async () => {
    const server = await startUploadServer()
    const existingBytes = Buffer.from("old")
    await mkdir(join(server.vaultPath, "data"))
    await writeFile(join(server.vaultPath, "data/rows.csv"), existingBytes)
    const code = server.createLink("data/rows.csv")

    const answer = await upload({ port: server.port, code, body: Buffer.from("a,b\n") })

    expect({ status: answer.status, text: answer.text }).toEqual({
      status: 400,
      text: '[Error]: file already exists: "data/rows.csv"\n',
    })
    expect(await readFile(join(server.vaultPath, "data/rows.csv"))).toEqual(existingBytes)
  })

  it("uses the link once the file is written, even when sending the answer throws", async () => {
    const server = await startUploadServer()
    const settleUpload = vi.spyOn(server.uploadLinks, "settleUpload")
    const code = server.createLink("attachments/dot.png")
    const send = vi.spyOn(express.response, "send").mockImplementationOnce(() => {
      throw new Error("the answer could not be sent")
    })
    onTestFinished(() => send.mockRestore())

    await upload({ port: server.port, code, body: pngBytes })
    const retryAnswer = await upload({ port: server.port, code, body: pngBytes })

    expect(settleUpload).toHaveBeenCalledWith({
      upload: claimedUploadFor({ code, path: "attachments/dot.png" }),
      outcome: "written",
    })
    expect(retryAnswer.status).toBe(404)
    expect(await readFile(join(server.vaultPath, "attachments/dot.png"))).toEqual(pngBytes)
  })

  it("checks a .canvas upload's JSON", async () => {
    const server = await startUploadServer()
    const code = server.createLink("Boards/Plan.canvas")

    const answer = await upload({ port: server.port, code, body: Buffer.from("[]") })

    expect({ status: answer.status, text: answer.text }).toEqual({
      status: 400,
      text: "[Error]: invalid .canvas JSON: the top level must be an object\n",
    })
    expect(await listVault(server.vaultPath)).toEqual([])
  })

  it("refuses a text file whose bytes are not UTF-8", async () => {
    const server = await startUploadServer()
    const code = server.createLink("data/latin1.csv")

    const answer = await upload({
      port: server.port,
      code,
      body: Buffer.from([0x63, 0x61, 0x66, 0xe9]),
    })

    expect({ status: answer.status, text: answer.text }).toEqual({
      status: 400,
      text: '[Error]: content for "data/latin1.csv" is not valid UTF-8 text\n',
    })
    expect(await listVault(server.vaultPath)).toEqual([])
  })

  it("answers 500 with the remedy to a failure of the server's own disk, charging no attempt", async () => {
    const server = await startUploadServer()
    const code = server.createLink("attachments/dot.png")
    const diskError = Object.assign(new Error("ENOSPC: no space left on device, write"), {
      code: "ENOSPC",
      syscall: "write",
    })
    const writeAssetBytes = vi.spyOn(assetOperations, "writeAssetBytes")
    onTestFinished(() => writeAssetBytes.mockRestore())
    for (let failure = 1; failure <= 3; failure += 1)
      writeAssetBytes.mockRejectedValueOnce(diskError)

    const failedAnswers = []
    for (let attempt = 1; attempt <= 3; attempt += 1) {
      failedAnswers.push(await upload({ port: server.port, code, body: pngBytes }))
    }
    const laterAnswer = await upload({ port: server.port, code, body: pngBytes })

    expect(failedAnswers.map((answer) => ({ status: answer.status, text: answer.text }))).toEqual(
      Array.from({ length: 3 }, () => ({
        status: 500,
        text: "[Error]: ENOSPC: no space left on device, write. The disk is full; ask the vault's owner to free space.\n",
      })),
    )
    // Three refusals would have ended the link; three failures leave it usable.
    expect(laterAnswer.status).toBe(200)
  })

  it("refuses an upload whose parent folder is a file, and the third such refusal ends the link", async () => {
    const server = await startUploadServer()
    const code = server.createLink("attachments/dot.png")
    await writeFile(join(server.vaultPath, "attachments"), "a file, not a folder")

    const refusedAnswers = []
    for (let attempt = 1; attempt <= 3; attempt += 1) {
      refusedAnswers.push(await upload({ port: server.port, code, body: pngBytes }))
    }
    const laterAnswer = await upload({ port: server.port, code, body: pngBytes })

    expect(refusedAnswers.map((answer) => ({ status: answer.status, text: answer.text }))).toEqual(
      Array.from({ length: 3 }, () => ({
        status: 400,
        text: "[Error]: EEXIST: file already exists, mkdir 'attachments'. A folder in the path is an existing file; choose a path whose folders are folders.\n",
      })),
    )
    // A failure of the server would leave the link usable; three refusals end it.
    expect(laterAnswer.status).toBe(404)
  })

  it.each([
    {
      label: "a grandparent folder that is a file",
      path: "attachments/2026/dot.png",
      breakPath: async (vaultPath: string): Promise<void> => {
        await writeFile(join(vaultPath, "attachments"), "a file, not a folder")
      },
      text: "[Error]: ENOTDIR: not a directory, mkdir 'attachments/2026'. A folder in the path is an existing file; choose a path whose folders are folders.\n",
    },
    {
      label: "a symlink loop",
      path: "loop/dot.png",
      breakPath: async (vaultPath: string): Promise<void> => {
        await symlink("loop", join(vaultPath, "loop"))
      },
      text: "[Error]: ELOOP: too many symbolic links encountered, lstat 'loop/dot.png'. The path goes through a symbolic-link loop; ask the vault's owner to fix the link.\n",
    },
  ])(
    "refuses an upload through $label, and the third such refusal ends the link",
    async ({ path, breakPath, text }) => {
      const server = await startUploadServer()
      const code = server.createLink(path)
      await breakPath(server.vaultPath)

      const refusedAnswers = []
      for (let attempt = 1; attempt <= 3; attempt += 1) {
        refusedAnswers.push(await upload({ port: server.port, code, body: pngBytes }))
      }
      const laterAnswer = await upload({ port: server.port, code, body: pngBytes })

      expect(
        refusedAnswers.map((answer) => ({ status: answer.status, text: answer.text })),
      ).toEqual(Array.from({ length: 3 }, () => ({ status: 400, text })))
      expect(laterAnswer.status).toBe(404)
    },
  )

  it("takes the Bearer scheme in any letter case", async () => {
    const server = await startUploadServer()
    const code = server.createLink("attachments/dot.png")

    const answer = await upload({
      port: server.port,
      code: undefined,
      body: pngBytes,
      headers: { Authorization: `bearer ${code}` },
    })

    expect(answer.status).toBe(200)
  })

  it("logs an upload under its link ID, path, approver and client IP", async () => {
    const server = await startUploadServer()
    const { code } = server.uploadLinks.createLink(
      {
        path: "attachments/dot.png",
        overwrite: false,
        approvedBy: "Robin",
        clientName: "Test App",
      },
      logger,
    )

    await upload({ port: server.port, code, body: pngBytes })

    expect(server.logs.filter((logCall) => logCall.message === "upload_received")).toEqual([
      {
        level: "info",
        message: "upload_received",
        data: {
          linkId: uploadLinkId(code),
          path: "attachments/dot.png",
          approvedBy: "Robin",
          clientIp: "203.0.113.7",
          outcome: "written",
          bytes: pngBytes.length,
        },
      },
    ])
  })

  it("logs no upload code, for a write, a 413, an aborted body or a disk failure", async () => {
    const server = await startUploadServer()
    const claimUpload = vi.spyOn(server.uploadLinks, "claimUpload")
    const settleUpload = vi.spyOn(server.uploadLinks, "settleUpload")
    const codes = ["a.png", "b.csv", "c.png", "d.png"].map((path) => server.createLink(path))
    const [writtenCode, tooLargeCode, abortedCode, failedCode] = codes
    const writeAssetBytes = vi.spyOn(assetOperations, "writeAssetBytes")
    onTestFinished(() => writeAssetBytes.mockRestore())

    await upload({ port: server.port, code: writtenCode, body: pngBytes })
    await upload({
      port: server.port,
      code: tooLargeCode,
      body: Buffer.alloc(TEST_MAX_FILE_BYTES + 1, "a"),
    })
    const aborted = openUpload({
      port: server.port,
      code: abortedCode,
      headers: { "Content-Length": pngBytes.length },
    })
    // Attached now, so the rejection the destroy below causes is never unhandled.
    const abortedRejected = expect(aborted.answer).rejects.toMatchObject({
      message: "socket hang up",
      code: "ECONNRESET",
    })
    aborted.clientRequest.write(pngBytes.subarray(0, 10))
    await vi.waitFor(() => expect(claimUpload).toHaveBeenCalledTimes(3))
    aborted.clientRequest.destroy()
    await vi.waitFor(() => expect(settleUpload).toHaveBeenCalledTimes(3))
    await abortedRejected
    writeAssetBytes.mockRejectedValueOnce(
      Object.assign(new Error("ENOSPC: no space left on device"), { code: "ENOSPC" }),
    )
    await upload({ port: server.port, code: failedCode, body: pngBytes })
    const loggedText = JSON.stringify(server.logs)

    const uploadOutcomes = server.logs
      .filter((logCall) => logCall.message === "upload_received")
      .map((logCall) => logCall.data.outcome)

    expect(uploadOutcomes).toEqual(["written", "too_large", "aborted", "failed"])
    expect(codes.filter((code) => code && loggedText.includes(code))).toEqual([])
  })
})

describe("version history", () => {
  it("records an upload under the link's tool, member and app, with the text it replaces", async () => {
    const { describeHistory, history, vaultPath, writeOutsideServer } = await createTestHistory()
    await writeOutsideServer("Map.canvas", '{"nodes":[]}')
    const server = await startUploadServer({ vaultPath, versionHistory: history })
    const { code } = server.uploadLinks.createLink(
      { path: "Map.canvas", overwrite: true, approvedBy: "Robin", clientName: "Test App" },
      logger,
    )

    const answer = await upload({ port: server.port, code, body: Buffer.from("{}") })

    expect(answer.status).toBe(200)
    expect(describeHistory("Map.canvas")).toEqual([
      {
        changeKind: "edited",
        path: "Map.canvas",
        tool: "vault_get_upload_link",
        earlierText: '{"nodes":[]}',
      },
    ])
    expect(history.listFileVersions("Map.canvas", logger)[0]?.operation).toMatchObject({
      member: "Robin",
      app: "Test App",
    })
  })

  it("keeps a link's attempts when the earlier text cannot be kept", async () => {
    const { vaultPath, writeOutsideServer } = await createTestHistory()
    await writeOutsideServer("Map.canvas", '{"nodes":[]}')
    const server = await startUploadServer({
      vaultPath,
      versionHistory: { startRecorder: () => createRefusingRecorder() },
    })
    const code = server.createLink("Map.canvas", true)
    const answers: UploadAnswer[] = []

    // One more than the refusals that end a link
    for (const _attempt of Array.from({ length: 4 })) {
      answers.push(await upload({ port: server.port, code, body: Buffer.from("{}") }))
    }

    expect(answers.map(({ status, text }) => ({ status, text }))).toEqual(
      Array.from({ length: 4 }, () => ({
        status: 500,
        text: `[Error]: ${textNotKeptMessage("Map.canvas")}\n`,
      })),
    )
    expect(await readFile(join(vaultPath, "Map.canvas"), "utf8")).toBe('{"nodes":[]}')
  })
})

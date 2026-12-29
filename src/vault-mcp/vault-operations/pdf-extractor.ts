import { execFile, spawn, type ChildProcess } from "node:child_process"
import { on as iterateEvents } from "node:events"
import { readFile } from "node:fs/promises"
import { env as inheritedEnvironment } from "node:process"
import { setImmediate as setImmediateAsync } from "node:timers/promises"
import { fileURLToPath } from "node:url"
import { promisify } from "node:util"
import { DateTime } from "luxon"
import type { Logger } from "../../logger.js"
import { assertPathWithinMaxLength } from "../../utils/assert-path-within-max-length.js"
import { assertRelativePath } from "./vault-filesystem.js"
import { describeErrorForLog } from "../../utils/describe-error.js"
import type { FittedImage } from "../../utils/fit-image-to-byte-budget.js"
import { siblingModuleUrl } from "../../utils/sibling-module-url.js"
import type { AssetTextResult } from "./asset-text.js"
import { MAX_INDEXED_PDF_PAGES, type PdfIndexRead } from "../obsidian-markdown/pdf.js"
import type { PdfPageImages } from "./pdf-page-images.js"
import {
  isToolRead,
  pdfReplySchema,
  type FittedImageReply,
  type PdfReply,
  type PdfRequest,
  type QueuedPdfRequest,
} from "./pdf-extraction-protocol.js"

/**
 * Runs every PDF text extraction, raw PDF page rendering and image fit in one child process that
 * the server can limit, replace and outlive, because pdfjs and libvips parse untrusted input and
 * one crafted file can exhaust or stall a process.
 *
 * A request's journey:
 * 1. A tool read (`readText`, `renderPages`, `fitImage`) or the index (`extractForIndex`) queues
 *    it.
 * 2. The queue serves one request at a time and never interrupts the one already in the child.
 *    Tool reads go first, then a PDF's first index read, then reads of later pages, each kind in
 *    the order it arrived. Index requests wait until `startIndexing` is called, which the server
 *    does after it listens.
 * 3. When no child is alive, one is started. It sends `ready`; on Linux its memory limit is then
 *    applied with prlimit, and only after that does the child count as ready.
 * 4. The request is sent with its deadline, and the child answers with a result or a failure
 *    reply.
 * 5. A child that exits, loses its IPC channel, breaks the protocol or has not answered by the
 *    deadline is killed, and so is one that a reply leaves holding most of its data limit; the
 *    next request starts a fresh one.
 *
 * The module-level functions below start the child and ready it (step 3), serve one request
 * (step 4) and report the failures of step 5. The queue (steps 1 and 2) and the kill in step 5
 * live inside `createPdfExtractor`.
 */

// One page can keep expanding inside pdfjs, so the child gets a wall-clock bound beside its
// memory bounds. The deadline also covers the child's start.
const ACTIVE_TIMEOUT_MS = 20_000
// Reads go ahead of queued index requests, so this expires only a read stuck behind a stream of
// other reads.
const QUEUE_TIMEOUT_MS = 60_000
// A page that expands past the child's V8 heap aborts the child, never the server.
const CHILD_HEAP_LIMIT_MIB = 512
// On Linux the child also gets an RLIMIT_DATA memory limit, which counts its data segment and
// its mmap regions. The limit is this budget above the child's own footprint at startup, not a
// fixed total, because the footprint differs by architecture (V8 maps a 512 MiB code region on
// x64 that RLIMIT_DATA counts). A text-heavy 3,000-page PDF needs about 400 MiB of the budget.
const LINUX_DATA_BUDGET_MIB = 512
// A child that a reply leaves using more than this much of its budget is replaced before the next
// request. A crafted PDF can leave nearly the whole budget held after its read, and every read on
// that child then runs out. A run of legitimate reads leaves a child at about 270 MiB, and it keeps
// serving them.
const RETIRE_DATA_USE_MIB = (LINUX_DATA_BUDGET_MIB * 3) / 4
/** Matches a process's current data allocation (VmData) in its Linux proc status. */
const VM_DATA_PATTERN = /^VmData:\s+(?<vmDataKiB>\d+)\s+kB$/m
const execFileAsync = promisify(execFile)
const CHILD_ENTRY = fileURLToPath(
  siblingModuleUrl({ name: "pdf-extraction-child", besideModule: import.meta.url }),
)
// The child gets what Node and tsx need to run, and the settings its link check reads beside the
// vault's path. The server's tokens never enter the process that parses untrusted PDFs.
const CHILD_ENVIRONMENT_NAMES = [
  "PATH",
  "HOME",
  "TMPDIR",
  "TZ",
  "LANG",
  "INDEX_DB_PATH",
  "OBSIDIAN_SYNC",
  "XDG_CONFIG_HOME",
] as const

const childEnvironment = (): Record<string, string> => {
  return Object.fromEntries(
    CHILD_ENVIRONMENT_NAMES.flatMap((name) => {
      const value = inheritedEnvironment[name]
      // An empty value is a set variable, so only an unset one is left out.
      return value === undefined ? [] : [[name, value]]
    }),
  )
}

export type PdfIndexExtraction =
  | { status: "extracted"; result: PdfIndexRead }
  /** A newer request for the same path replaced this one, or the extractor closed. */
  | { status: "cancelled" }

export type PdfExtractor = {
  /** Reads one stretch of a PDF for search, from `firstPage`; its result's `nextPage` is where the
   *  next request goes on. */
  extractForIndex: (
    params: {
      path: string
      firstPage: number
      /** Replaces and cancels a queued same-path index request; an active one keeps running. */
      coalesce?: boolean
    },
    logger: Logger,
  ) => Promise<PdfIndexExtraction>
  readText: (
    params: { path: string; startLine?: number | undefined; limit?: number | undefined },
    logger: Logger,
  ) => Promise<AssetTextResult>
  /** Renders the PDF's first pages as images fitted to the budget, for a raw read. */
  renderPages: (
    params: { path: string; maxImageOutputBytes: number; maxPdfRenderPages: number },
    logger: Logger,
  ) => Promise<RenderedPdf>
  fitImage: (
    params: { path: string; maxImageOutputBytes: number },
    logger: Logger,
  ) => Promise<FittedImageFile>
  /** Lets queued index requests reach the child. Reads are never held. */
  startIndexing: () => void
  close: () => Promise<void>
}

export type RenderedPdf = PdfPageImages & Readonly<{ fileBytes: number }>
type FittedImageFile = Readonly<{ fitted: FittedImage; fileBytes: number }>

/** Why a request failed, which picks the caller's message:
 *  - `pdf-start`: the child was not ready when it failed or when the deadline passed, or the
 *    request never reached it;
 *  - `pdf-resource`: a ready child died or missed the deadline on this file, so the file itself
 *    is suspect;
 *  - `pdf-protocol`: a ready child answered outside the protocol, which says nothing about
 *    the file;
 *  - `pdf-queue`: a tool read waited QUEUE_TIMEOUT_MS behind other tool reads;
 *  - `pdf-closed`: the extractor closed; `pdf-superseded`: a newer index request for the same
 *    path replaced this queued one. */
type FailureCode =
  "pdf-resource" | "pdf-start" | "pdf-protocol" | "pdf-queue" | "pdf-closed" | "pdf-superseded"

type RequestKind = QueuedPdfRequest["kind"]

type FailureMessages = Readonly<{ start: string; resource: string; retry: string }>

const failureMessagesFor = (request: QueuedPdfRequest): FailureMessages => {
  const { path } = request

  switch (request.kind) {
    case "index":
    case "read":
      return {
        start: `PDF reader could not start: "${path}"; retry later`,
        resource: `PDF text extraction stopped: "${path}" could not be completed; split or re-export the PDF, or provide a text copy`,
        retry: `PDF text extraction stopped: "${path}" could not be completed; retry later`,
      }
    case "pages":
      return {
        start: `PDF reader could not start: "${path}"; retry later`,
        resource: `PDF page rendering stopped: "${path}" could not be completed; split or re-export the PDF`,
        retry: `PDF page rendering stopped: "${path}" could not be completed; retry later`,
      }
    case "image":
      return {
        start: `image reader could not start: "${path}"; retry later`,
        resource: `image decoding stopped: "${path}" could not be completed; provide a smaller copy of the image`,
        retry: `image decoding stopped: "${path}" could not be completed; retry later`,
      }
  }
}

const extractionFailureMessage = (request: QueuedPdfRequest, code: FailureCode): string => {
  const failureMessages = failureMessagesFor(request)

  switch (code) {
    case "pdf-start":
      return failureMessages.start
    case "pdf-resource":
      return failureMessages.resource
    case "pdf-protocol":
    case "pdf-queue":
    case "pdf-closed":
    case "pdf-superseded":
      return failureMessages.retry
  }
}

const extractionError = (request: QueuedPdfRequest, code: FailureCode): Error => {
  const message = extractionFailureMessage(request, code)
  return Object.assign(new Error(message), { pdfFailure: code })
}

const isCancelledExtraction = (error: unknown): boolean => {
  return (
    error instanceof Error &&
    "pdfFailure" in error &&
    (error.pdfFailure === "pdf-superseded" || error.pdfFailure === "pdf-closed")
  )
}

type QueuedRequest = {
  request: QueuedPdfRequest
  logger: Logger
  reply: PromiseWithResolvers<PdfReply>
  /** For a tool read, the timer that rejects it when it is still queued after QUEUE_TIMEOUT_MS. */
  queueExpiry?: ReturnType<typeof setTimeout>
}

/** Why the child process stopped serving, named by the event that reported it. Any exit
 *  counts, because a serving child never exits on its own. */
type ChildFailure = { reason: "exit" | "process error" | "IPC disconnected"; error?: Error }

type ExtractionChild = {
  process: ChildProcess
  /** Every IPC message the child sends, buffered in order until a request reads it. Closing
   *  the iterator (in stopChild) also releases a read still waiting on it. */
  messages: AsyncIterator<unknown[]>
  /** True once the child sent `ready` and, on Linux, its data limit is applied. */
  ready: boolean
  hasExited: boolean
  /** The first failure the process reported, kept for a request that starts after it. */
  failure: ChildFailure | undefined
  /** Set while a request is served on this child, and called with each failure reported. */
  onFailure: ((failure: ChildFailure) => void) | undefined
  /** Settles once the process has exited; a spawn that never got a process ID settles on its error. */
  exited: Promise<void>
  /** The child's data use when its Linux data limit was applied; unset elsewhere. */
  startupDataKiB: number | undefined
}

/** How one request ended, whichever of the child, the deadline or close() ended it. */
type RequestOutcome =
  | { kind: "reply"; reply: PdfReply }
  | { kind: "failed"; reason: string; failureCode: FailureCode; error?: unknown }
  | { kind: "deadline"; failureCode: FailureCode }
  | { kind: "closed" }

/** A child whose process exited or whose IPC channel closed cannot take a request. */
const isAlive = (child: ExtractionChild | undefined): child is ExtractionChild => {
  if (!child) return false
  return !child.hasExited && child.process.connected
}

/** A child that never became ready failed to start; a ready one failed on this PDF. */
const failureCodeFor = (child: ExtractionChild): FailureCode => {
  return child.ready ? "pdf-resource" : "pdf-start"
}

/**
 * Spawns the child and wires up the events this module reads from it. Nothing is awaited here,
 * so the `ready` message the child sends on start lands in `messages` instead of being missed.
 */
const startChild = (vaultPath: string): ExtractionChild => {
  // The child takes this process's Node flags, as Node's fork() does, so a run from source passes
  // on the TypeScript loader the .ts child needs. The heap flag comes last, so it wins over one
  // this process runs with.
  const nodeArgs = [
    ...process.execArgv,
    `--max-old-space-size=${CHILD_HEAP_LIMIT_MIB}`,
    CHILD_ENTRY,
  ]
  const childProcess = spawn(process.execPath, nodeArgs, {
    // The environment is the allowlist above, so NODE_OPTIONS is dropped.
    env: {
      ...childEnvironment(),
      VAULT_PATH: vaultPath,
      // The child's logger writes nowhere; it reports failures over IPC and this process logs them.
      LOG_DIR: "none",
      // A run from source loads esbuild in the child, and esbuild's worker isolate would count
      // against the Linux data limit. Nothing loads esbuild in a compiled child.
      ESBUILD_WORKER_THREADS: "0",
      // Caps glibc's malloc arenas, which libvips' and the canvas's threads otherwise multiply
      // inside the data limit; the child pins sharp to one thread, which this setting would raise.
      MALLOC_ARENA_MAX: "2",
    },
    stdio: ["ignore", "ignore", "ignore", "ipc"],
  })
  const exit = Promise.withResolvers<undefined>()
  const child: ExtractionChild = {
    process: childProcess,
    messages: iterateEvents(childProcess, "message"),
    ready: false,
    hasExited: false,
    failure: undefined,
    onFailure: undefined,
    exited: exit.promise,
    startupDataKiB: undefined,
  }
  const markExited = (): void => {
    child.hasExited = true
    exit.resolve(undefined)
  }
  const reportFailure = (failure: ChildFailure): void => {
    if (child.failure) return
    child.failure = failure
    child.onFailure?.(failure)
  }

  childProcess.once("exit", () => {
    markExited()
    reportFailure({ reason: "exit" })
  })
  childProcess.once("error", (error) => {
    // A failed spawn emits error with no exit, so the error marks the child exited; a child that
    // has a process ID gets its exit event later.
    if (!childProcess.pid) markExited()
    reportFailure({ reason: "process error", error })
  })
  childProcess.once("disconnect", () => reportFailure({ reason: "IPC disconnected" }))
  return child
}

/** The child's next IPC message, parsed; undefined when it does not fit the protocol. */
const nextReply = async (child: ExtractionChild): Promise<PdfReply | undefined> => {
  // A closed iterator yields no message, which fails the parse like a protocol break would. The
  // outcome is never read then, because stopChild closes the iterator only after the request
  // reading it has settled.
  const nextEvent = await child.messages.next()
  const [message]: unknown[] = nextEvent.value ?? []
  const parsed = pdfReplySchema.safeParse(message)

  return parsed.success ? parsed.data : undefined
}

/** A process's current data allocation from its Linux proc status, or undefined when the status
 *  has no readable VmData line. */
const readVmDataKiB = async (pid: number, signal?: AbortSignal): Promise<number | undefined> => {
  const processStatus = await readFile(`/proc/${pid}/status`, { encoding: "utf8", signal })
  const vmDataKiB = Number(VM_DATA_PATTERN.exec(processStatus)?.groups?.vmDataKiB)

  return Number.isSafeInteger(vmDataKiB) && vmDataKiB > 0 ? vmDataKiB : undefined
}

/**
 * Sets the child's RLIMIT_DATA to its own startup footprint plus LINUX_DATA_BUDGET_MIB, and
 * returns that footprint. The footprint is read from proc status, and prlimit comes with
 * util-linux. Without either, the limit cannot be applied, and the request fails as a start
 * failure rather than running unbounded.
 */
const applyLinuxDataLimit = async (
  childProcess: ChildProcess,
  signal: AbortSignal,
  logger: Logger,
): Promise<number> => {
  if (!childProcess.pid) throw new Error("PDF child has no process ID")
  const startupDataKiB = await readVmDataKiB(childProcess.pid, signal)

  if (!startupDataKiB) throw new Error("PDF child data footprint is unavailable")

  const dataLimitKiB = startupDataKiB + LINUX_DATA_BUDGET_MIB * 1024
  const dataLimitBytes = dataLimitKiB * 1024
  await execFileAsync("prlimit", ["--pid", String(childProcess.pid), `--data=${dataLimitBytes}`], {
    signal,
  })
  logger.info("PDF child data limit applied", {
    childPid: childProcess.pid,
    startupDataKiB,
    dataLimitKiB,
  })
  return startupDataKiB
}

/** Waits for the child's `ready` message, then on Linux applies its memory limit. */
const waitUntilReady = async (
  child: ExtractionChild,
  signal: AbortSignal,
  logger: Logger,
): Promise<RequestOutcome | { kind: "ready" }> => {
  const reply = await nextReply(child)

  if (reply?.kind !== "ready") {
    return { kind: "failed", reason: "protocol", failureCode: "pdf-start" }
  }
  // The child asks the kernel to pick it, never the server, when host memory runs out.
  if (reply.oomPreference === "unavailable") {
    logger.warn("PDF child OOM preference unavailable", {
      childPid: child.process.pid,
      error: reply.oomPreferenceError,
    })
  }
  if (process.platform === "linux") {
    try {
      child.startupDataKiB = await applyLinuxDataLimit(child.process, signal, logger)
    } catch (error) {
      // A deadline or close() that killed the child meanwhile has already settled the request,
      // so this value is never read.
      if (signal.aborted) return { kind: "closed" }
      logger.error("PDF child data limit could not be applied", {
        childPid: child.process.pid,
        ...describeErrorForLog(error),
      })
      return { kind: "failed", reason: "data limit", failureCode: "pdf-start" }
    }
  }
  child.ready = true
  return { kind: "ready" }
}

/**
 * Sends the request over IPC. Settles only when the send fails: the PDF was not read, so the
 * caller's retry reaches a fresh child. A sent request is answered through `messages` instead.
 */
const sendRequest = (child: ExtractionChild, request: PdfRequest): Promise<RequestOutcome> => {
  return new Promise((resolve) => {
    child.process.send(request, (error) => {
      if (error) resolve({ kind: "failed", reason: "send", failureCode: "pdf-start", error })
    })
  })
}

const EXPECTED_REPLY_KIND = {
  index: "index-result",
  read: "read-result",
  image: "image-result",
  pages: "pages-result",
} as const satisfies Record<RequestKind, PdfReply["kind"]>

/** The base64 characters that `imageCount` images within `outputBytes` in total can take: four
 *  per three bytes, plus up to four characters of padding per image. */
const maxBase64Characters = (params: { outputBytes: number; imageCount: number }): number => {
  return 4 * Math.ceil(params.outputBytes / 3) + 4 * params.imageCount
}

/** True when a result carries more than its request allows: more pages than requested, or more
 *  image bytes than the output budget. Only a misbehaving child sends one. */
const isOversizedResult = (reply: PdfReply, request: PdfRequest): boolean => {
  if (reply.kind === "image-result" && request.kind === "image") {
    const allowed = maxBase64Characters({
      outputBytes: request.maxImageOutputBytes,
      imageCount: 1,
    })
    return reply.result.fitted.data.length > allowed
  }
  if (reply.kind === "pages-result" && request.kind === "pages") {
    const { pages } = reply.result
    const base64Characters = pages.reduce((total, page) => total + page.fitted.data.length, 0)
    const allowed = maxBase64Characters({
      outputBytes: request.maxImageOutputBytes,
      imageCount: pages.length,
    })
    return pages.length > request.maxPdfRenderPages || base64Characters > allowed
  }
  return false
}

/** True when an index result's next page is not after the page the read began at, or is past the
 *  last page search reads. Only a misbehaving child sends one. Indexing reads on from that page, so
 *  without this check the reads of one PDF might never end. */
const isNextPageOutOfRange = (reply: PdfReply, request: PdfRequest): boolean => {
  if (reply.kind !== "index-result" || request.kind !== "index") return false
  const { nextPage } = reply.result

  if (!nextPage) return false
  return nextPage <= request.firstPage || nextPage > MAX_INDEXED_PDF_PAGES
}

/** Reads the child's reply to the request and checks that it answers that request. */
const awaitReply = async (child: ExtractionChild, request: PdfRequest): Promise<RequestOutcome> => {
  const reply = await nextReply(child)

  if (!reply) return { kind: "failed", reason: "protocol", failureCode: "pdf-protocol" }
  if (reply.kind === "ready") {
    return { kind: "failed", reason: "duplicate readiness", failureCode: "pdf-protocol" }
  }
  if (reply.requestId !== request.requestId) {
    return { kind: "failed", reason: "unexpected request ID", failureCode: "pdf-protocol" }
  }
  // A failure reply means the child caught the error itself and can take the next request.
  if (reply.kind === "failure") return { kind: "reply", reply }
  if (reply.kind !== EXPECTED_REPLY_KIND[request.kind]) {
    return { kind: "failed", reason: "unexpected result", failureCode: "pdf-protocol" }
  }
  if (isOversizedResult(reply, request)) {
    return { kind: "failed", reason: "oversized result", failureCode: "pdf-protocol" }
  }
  if (isNextPageOutOfRange(reply, request)) {
    return { kind: "failed", reason: "next page out of range", failureCode: "pdf-protocol" }
  }
  return { kind: "reply", reply }
}

/**
 * Readies the child when it is new, then sends the request and reads the reply. The caller
 * aborts `signal` once the request has settled another way, which stops the memory limit step.
 */
const serveOnChild = async (
  child: ExtractionChild,
  request: PdfRequest,
  signal: AbortSignal,
  logger: Logger,
): Promise<RequestOutcome> => {
  if (!child.ready) {
    const readiness = await waitUntilReady(child, signal, logger)

    if (readiness.kind !== "ready") return readiness
  }
  logger.debug("PDF extraction dispatched", {
    path: request.path,
    kind: request.kind,
    childPid: child.process.pid,
  })
  // sendRequest settles only on a send failure, so this is the reply unless the send failed.
  return Promise.race([sendRequest(child, request), awaitReply(child, request)])
}

/** Refuses a tool read's path before it is queued. The absolute-path check comes first, as in
 *  resolveSafePath, so an absolute path gets that refusal whatever its length. The child would
 *  refuse an over-long path too, but its refusal comes back as a plain Error, which gets no remedy
 *  at the tool boundary. extractForIndex skips the checks: its paths name files already in the
 *  vault, and its failures go to the log, not to a client. */
const assertToolReadPath = (path: string): void => {
  assertRelativePath(path)
  assertPathWithinMaxLength(path)
}

const toFittedImage = (fitted: FittedImageReply): FittedImage => {
  return { ...fitted, data: Buffer.from(fitted.data, "base64") }
}

/** The error the MCP tool handler would have seen had the extraction run in this process. */
const errorFromFailureReply = (reply: Extract<PdfReply, { kind: "failure" }>): Error => {
  // The error keeps its library name, and a Node error keeps its code and syscall, so the tool
  // handler describes it exactly as an in-process failure.
  const errorOptions = reply.cause ? { cause: reply.cause } : undefined

  return Object.assign(new Error(reply.message, errorOptions), {
    name: reply.name,
    ...reply.systemError,
  })
}

/** One process does every PDF and image read; a failed or retired child is reaped before the
 *  queue resumes. */
export const createPdfExtractor = (params: {
  vaultPath: string
  maxFileBytes: number
}): PdfExtractor => {
  const { vaultPath, maxFileBytes } = params
  // The queue is edited in place: a request leaves it when served, expired, superseded or closed.
  const queue: QueuedRequest[] = []
  // The queue loop runs once at a time; index requests wait in the queue until startIndexing.
  let queueRunning = false
  let indexingStarted = false
  let closed = false
  let nextRequestId = 0
  // Settles the active request when close() is called, so it ends at once instead of at its
  // deadline. Set per request: a promise that outlived the requests it was raced against would
  // keep every request's outcome, PDF text included, in memory.
  let interruptActiveRequest: ((outcome: RequestOutcome) => void) | undefined
  // The child's lifecycle. One child serves every request until it fails or a reply leaves it over
  // RETIRE_DATA_USE_MIB; stopChild then kills it and records its exit, which the queue and close()
  // both await before moving on.
  let currentChild: ExtractionChild | undefined
  let childStopped: Promise<void> = Promise.resolve()

  const enqueue = (
    { request, coalesce = false }: { request: QueuedPdfRequest; coalesce?: boolean | undefined },
    logger: Logger,
  ): Promise<PdfReply> => {
    if (closed) return Promise.reject(extractionError(request, "pdf-closed"))
    if (coalesce) supersedeQueuedIndexRequests(request.path)
    const queued: QueuedRequest = { request, logger, reply: Promise.withResolvers<PdfReply>() }

    if (isToolRead(request)) {
      queued.queueExpiry = setTimeout(() => expireQueuedRead(queued), QUEUE_TIMEOUT_MS)
    }
    queue.push(queued)
    logger.debug("PDF extraction queued", {
      path: request.path,
      kind: request.kind,
      extractionRequestId: request.requestId,
    })
    void runQueue()
    return queued.reply.promise
  }

  /** Removes every queued index request for the path and settles each as superseded. */
  const supersedeQueuedIndexRequests = (path: string): void => {
    const superseded = queue.filter((queued) => {
      return queued.request.kind === "index" && queued.request.path === path
    })

    for (const supersededRequest of superseded) {
      queue.splice(queue.indexOf(supersededRequest), 1)
      supersededRequest.reply.reject(extractionError(supersededRequest.request, "pdf-superseded"))
    }
  }

  const expireQueuedRead = (queued: QueuedRequest): void => {
    const position = queue.indexOf(queued)

    if (position < 0) return
    queue.splice(position, 1)
    queued.logger.warn("PDF extraction queue wait expired", {
      path: queued.request.path,
      extractionRequestId: queued.request.requestId,
    })
    queued.reply.reject(extractionError(queued.request, "pdf-queue"))
  }

  const runQueue = async (): Promise<void> => {
    if (queueRunning) return
    queueRunning = true
    try {
      while (!closed) {
        const queued = takeNextRequest()

        if (!queued) break
        clearTimeout(queued.queueExpiry)
        try {
          await serveQueuedRequest(queued)
        } catch (error) {
          // Everything else in serveQueuedRequest settles through an outcome, so a throw is
          // spawn's: it throws some failures (E2BIG, ENOMEM) instead of emitting them, before any
          // listener or timer exists, so the request has no other way to settle.
          queued.logger.error("PDF extraction child could not be spawned", {
            path: queued.request.path,
            ...describeErrorForLog(error),
          })
          queued.reply.reject(extractionError(queued.request, "pdf-start"))
        }
      }
    } finally {
      queueRunning = false
    }
  }

  /** A queued tool read, else, once indexing has started, a PDF's first index read, else a read of
   *  later pages; the oldest of its kind each time. */
  const takeNextRequest = (): QueuedRequest | undefined => {
    const toolReadPosition = queue.findIndex((queued) => isToolRead(queued.request))

    if (toolReadPosition >= 0) return queue.splice(toolReadPosition, 1)[0]
    if (!indexingStarted) return undefined

    // A first read makes a PDF searchable, so it goes ahead of PDFs that already are
    const firstReadPosition = queue.findIndex(({ request }) => {
      return request.kind === "index" && request.firstPage === 1
    })

    if (firstReadPosition >= 0) return queue.splice(firstReadPosition, 1)[0]
    return queue.shift()
  }

  /** Serves one request on the current child, or on a new one when none is alive. */
  const serveQueuedRequest = async (queued: QueuedRequest): Promise<void> => {
    const { request } = queued
    const logger = queued.logger.child({ extractionRequestId: request.requestId })
    const child = isAlive(currentChild) ? currentChild : replaceChild()
    // Settled by the deadline, a child failure or close(), whichever comes first.
    const interruption = Promise.withResolvers<RequestOutcome>()

    const passDeadline = async (): Promise<void> => {
      // Taken before the wait, because a child whose `ready` is read during the wait had no time
      // to work on this PDF.
      const failureCode = failureCodeFor(child)

      // A search's vector query can block the server past the deadline. This timer then fires
      // before the child's waiting reply is read, so one turn of the event loop lets that reply
      // answer the request first.
      await setImmediateAsync()

      interruption.resolve({ kind: "deadline", failureCode })
    }

    const deadlineTimer = setTimeout(() => void passDeadline(), ACTIVE_TIMEOUT_MS)
    // The time the deadline timer is due. It travels with the request, so page rendering can stop
    // starting pages it would not finish.
    const deadlineAt = DateTime.now().plus({ milliseconds: ACTIVE_TIMEOUT_MS }).toMillis()
    const requestAbort = new AbortController()
    const failRequest = ({ reason, error }: ChildFailure): void => {
      interruption.resolve({ kind: "failed", reason, failureCode: failureCodeFor(child), error })
    }

    if (child.failure) failRequest(child.failure)
    child.onFailure = failRequest
    interruptActiveRequest = interruption.resolve
    try {
      const outcome = await Promise.race([
        serveOnChild(child, { ...request, deadlineAt }, requestAbort.signal, logger),
        interruption.promise,
      ])
      // Aborted before settleRequest awaits the child's exit, so a memory limit step that fails
      // on the killed child returns without logging an error.
      requestAbort.abort()
      await settleRequest({ queued, child, outcome }, logger)
    } finally {
      clearTimeout(deadlineTimer)
      requestAbort.abort()
      child.onFailure = undefined
      interruptActiveRequest = undefined
    }
  }

  /** Answers the caller, then keeps a child that replied within its data use and reaps the rest. */
  const settleRequest = async (
    params: { queued: QueuedRequest; child: ExtractionChild; outcome: RequestOutcome },
    logger: Logger,
  ): Promise<void> => {
    const { queued, child, outcome } = params
    const { request } = queued

    if (outcome.kind === "reply") {
      logger.debug("PDF extraction finished", { path: request.path, outcome: outcome.reply.kind })
      if (outcome.reply.kind === "failure") {
        queued.reply.reject(errorFromFailureReply(outcome.reply))
      } else {
        queued.reply.resolve(outcome.reply)
      }
      await retireIfOverDataUse(child, logger)
      return
    }

    switch (outcome.kind) {
      case "closed":
        queued.reply.reject(extractionError(request, "pdf-closed"))
        break
      case "deadline":
        logger.warn("PDF extraction deadline exceeded", {
          path: request.path,
          kind: request.kind,
          timeoutMs: ACTIVE_TIMEOUT_MS,
        })
        queued.reply.reject(extractionError(request, outcome.failureCode))
        break
      case "failed":
        logger.warn("PDF extraction child failed", {
          path: request.path,
          kind: request.kind,
          reason: outcome.reason,
          exitCode: child.process.exitCode,
          signal: child.process.signalCode,
          ...(outcome.error ? describeErrorForLog(outcome.error) : {}),
        })
        queued.reply.reject(extractionError(request, outcome.failureCode))
        break
    }
    // The caller already has its error. The queue waits for the child to be gone, so the next
    // request's replacement never overlaps it. stopChild stops this request's `child`, because only
    // the next request replaces the current one. After close(), this awaits the stop close() began.
    await stopChild()
    logger.warn("PDF extraction reader discarded", {
      path: request.path,
      kind: request.kind,
      exitCode: child.process.exitCode,
      signal: child.process.signalCode,
    })
  }

  /** After a reply, replaces a child whose data use is over RETIRE_DATA_USE_MIB, or cannot be
   *  read, so the next request starts with the whole budget. A child with no Linux data limit
   *  is kept. */
  const retireIfOverDataUse = async (child: ExtractionChild, logger: Logger): Promise<void> => {
    const { startupDataKiB } = child
    const childPid = child.process.pid

    if (!startupDataKiB || !childPid) return
    try {
      const currentDataKiB = await readVmDataKiB(childPid)
      const dataUseKiB = currentDataKiB ? currentDataKiB - startupDataKiB : undefined
      const retireAboveKiB = RETIRE_DATA_USE_MIB * 1024
      // A data use of 0 or below is within the limit, so this tests for undefined, not falsiness.
      const isWithinRetireLimit = dataUseKiB !== undefined && dataUseKiB <= retireAboveKiB

      logger.debug("PDF child data use", { childPid, dataUseKiB, retireAboveKiB })
      if (isWithinRetireLimit) return
      logger.info("PDF child retired", { childPid, dataUseKiB, retireAboveKiB })
    } catch (error) {
      logger.warn("PDF child data use could not be read", {
        childPid,
        ...describeErrorForLog(error),
      })
    }

    // The queue waits for the old child to be gone, as after a failure, so the next request's
    // child never overlaps it.
    await stopChild()
  }

  /** Starts a fresh child, after clearing a current one that is no longer alive. */
  const replaceChild = (): ExtractionChild => {
    // A current child here has exited or lost its IPC channel (a live one is reused). One that
    // only lost its channel is still exiting, and nothing waits for it: it can take no request.
    void stopChild()
    const child = startChild(vaultPath)
    currentChild = child
    return child
  }

  /** Kills the current child, if any, and resolves once it has exited. With no current child
   *  it resolves with the last stop, so a second caller waits for the same exit. */
  const stopChild = (): Promise<void> => {
    const child = currentChild
    currentChild = undefined

    if (!child) return childStopped
    // Ends the message iterator, which also releases a nextReply still waiting on it.
    void child.messages.return?.()
    if (!child.hasExited) child.process.kill("SIGKILL")
    childStopped = child.exited
    return childStopped
  }

  return {
    extractForIndex: async ({ path, firstPage, coalesce }, logger) => {
      const request: QueuedPdfRequest = {
        kind: "index",
        vaultPath,
        maxFileBytes,
        path,
        firstPage,
        requestId: nextRequestId++,
      }
      try {
        const reply = await enqueue({ request, coalesce }, logger)

        // awaitReply already matched the kind to the request; this narrows the type.
        if (reply.kind !== "index-result") throw new Error("unexpected PDF index result")
        return { status: "extracted", result: reply.result }
      } catch (error) {
        if (isCancelledExtraction(error)) return { status: "cancelled" }
        throw error
      }
    },
    readText: async ({ path, startLine, limit }, logger) => {
      assertToolReadPath(path)

      const request: QueuedPdfRequest = {
        kind: "read",
        vaultPath,
        maxFileBytes,
        path,
        startLine,
        limit,
        requestId: nextRequestId++,
      }
      const reply = await enqueue({ request }, logger)

      if (reply.kind !== "read-result") throw new Error("unexpected PDF text result")
      // The parsed reply carries lineWindow as an explicit undefined, which the result type's
      // optional property does not admit under exactOptionalPropertyTypes.
      const { lineWindow, ...result } = reply.result
      return lineWindow ? { ...result, lineWindow } : result
    },
    renderPages: async ({ path, maxImageOutputBytes, maxPdfRenderPages }, logger) => {
      assertToolReadPath(path)

      const request: QueuedPdfRequest = {
        kind: "pages",
        vaultPath,
        maxFileBytes,
        path,
        maxImageOutputBytes,
        maxPdfRenderPages,
        requestId: nextRequestId++,
      }
      const reply = await enqueue({ request }, logger)

      if (reply.kind !== "pages-result") throw new Error("unexpected PDF pages result")
      // The parsed reply's title is optional, and RenderedPdf requires the key, so title is set
      // by name.
      const { title, pages, ...result } = reply.result
      const renderedPages = pages.map((page) => ({ ...page, fitted: toFittedImage(page.fitted) }))
      return { ...result, title, pages: renderedPages }
    },
    fitImage: async ({ path, maxImageOutputBytes }, logger) => {
      assertToolReadPath(path)

      const request: QueuedPdfRequest = {
        kind: "image",
        vaultPath,
        maxFileBytes,
        path,
        maxImageOutputBytes,
        requestId: nextRequestId++,
      }
      const reply = await enqueue({ request }, logger)

      if (reply.kind !== "image-result") throw new Error("unexpected image result")
      return { fitted: toFittedImage(reply.result.fitted), fileBytes: reply.result.fileBytes }
    },
    startIndexing: () => {
      indexingStarted = true
      void runQueue()
    },
    close: async () => {
      closed = true
      for (const queued of queue.splice(0)) {
        clearTimeout(queued.queueExpiry)
        queued.reply.reject(extractionError(queued.request, "pdf-closed"))
      }
      interruptActiveRequest?.({ kind: "closed" })
      await stopChild()
    },
  }
}

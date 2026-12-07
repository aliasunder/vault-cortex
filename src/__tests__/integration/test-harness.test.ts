import { spawn } from "node:child_process"
import type { ChildProcess } from "node:child_process"
import { existsSync } from "node:fs"
import { lstat, mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises"
import { createConnection } from "node:net"
import { tmpdir } from "node:os"
import { join, relative } from "node:path"

import { describe, expect, it, onTestFinished } from "vitest"

import { freePort, killChild, startServer, stopChild } from "./test-harness.js"

/** Resolves true when a TCP connection to the port succeeds and false when
 *  the port refuses it; any other socket error rejects. */
const acceptsConnections = (port: number): Promise<boolean> =>
  new Promise((resolveAccepted, reject) => {
    const socket = createConnection({ port, host: "127.0.0.1" })
    socket.once("connect", () => {
      socket.destroy()
      resolveAccepted(true)
    })
    socket.once("error", (connectError) => {
      const refused = "code" in connectError && connectError.code === "ECONNREFUSED"

      if (refused) {
        resolveAccepted(false)
        return
      }
      reject(connectError)
    })
  })

/** Polls until the port refuses connections, giving up at the deadline.
 *  Resolves whether the port was refusing them by then. */
const waitForPortToRefuse = async (port: number, timeoutMs: number): Promise<boolean> => {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (!(await acceptsConnections(port))) return true
    await new Promise((resolveDelay) => setTimeout(resolveDelay, 100))
  }
  return false
}

/** A fresh temp folder, removed when the test finishes. */
const makeTempFolder = async (prefix: string, parentFolder = tmpdir()): Promise<string> => {
  const folder = await mkdtemp(join(parentFolder, prefix))
  onTestFinished(() => rm(folder, { recursive: true, force: true }))
  return folder
}

/** Resolves with the first line the child writes to stdout. The listener
 *  keeps the stream flowing, so the child can still close. */
const firstLineFrom = (child: ChildProcess): Promise<string> =>
  new Promise((resolveLine) => {
    // let: chunks append until the first line is complete.
    let output = ""
    child.stdout?.on("data", (chunk: Buffer) => {
      output += chunk.toString()
      const lineEnd = output.indexOf("\n")

      if (lineEnd >= 0) resolveLine(output.slice(0, lineEnd))
    })
  })

describe("startServer", () => {
  it("stops the server on cleanup, so its port refuses connections", async () => {
    const server = await startServer(await freePort())
    // Registered first so a failed assertion still stops the server; a
    // second cleanup after the one under test finds nothing left to do.
    onTestFinished(() => server.cleanup())

    const acceptedBeforeCleanup = await acceptsConnections(server.port)
    await server.cleanup()
    const refusedAfterCleanup = await waitForPortToRefuse(server.port, 5_000)

    expect({ acceptedBeforeCleanup, refusedAfterCleanup }).toEqual({
      acceptedBeforeCleanup: true,
      refusedAfterCleanup: true,
    })
  }, 45_000)

  it("copies the given fixture vault instead of the integration fixture vault", async () => {
    const fixtureVault = await makeTempFolder("vc-harness-fixture-")
    await writeFile(join(fixtureVault, "Only Here.md"), "# Only here\n")
    const server = await startServer(await freePort(), {}, { fixtureVault })
    onTestFinished(() => server.cleanup())

    const copiedNote = await readFile(join(server.vaultPath, "Only Here.md"), "utf8")
    const defaultFixtureNoteCopied = existsSync(join(server.vaultPath, "Projects/alpha.md"))

    expect({ copiedNote, defaultFixtureNoteCopied }).toEqual({
      copiedNote: "# Only here\n",
      defaultFixtureNoteCopied: false,
    })
  }, 45_000)

  it("creates a missing model folder and links it in as the server's models folder", async () => {
    const modelCacheDir = join(await makeTempFolder("vc-harness-models-"), "not-yet-created")
    const server = await startServer(await freePort(), {}, { modelCacheDir })
    onTestFinished(() => server.cleanup())

    const linkPath = join(server.dataDir, "models")
    const linkIsSymlink = (await lstat(linkPath)).isSymbolicLink()
    const linkTarget = await realpath(linkPath)

    expect({ linkIsSymlink, linkTarget }).toEqual({
      linkIsSymlink: true,
      linkTarget: await realpath(modelCacheDir),
    })
  }, 45_000)

  it("links a model folder given relative to the working directory", async () => {
    // The folder sits inside the working directory, so its relative path has
    // no "..". A path out to the OS temp folder climbs to the filesystem root,
    // so it reaches the same folder from the server's data folder too.
    const cacheParent = join(process.cwd(), "node_modules", ".cache")
    await mkdir(cacheParent, { recursive: true })
    const modelCacheDir = await makeTempFolder("vc-harness-models-", cacheParent)
    await writeFile(join(modelCacheDir, "model.onnx"), "weights")
    const server = await startServer(
      await freePort(),
      {},
      { modelCacheDir: relative(process.cwd(), modelCacheDir) },
    )
    onTestFinished(() => server.cleanup())

    const modelThroughLink = await readFile(join(server.dataDir, "models", "model.onnx"), "utf8")

    expect(modelThroughLink).toBe("weights")
  }, 45_000)

  it("leaves the shared model folder and its files in place after cleanup", async () => {
    const modelCacheDir = await makeTempFolder("vc-harness-models-")
    await writeFile(join(modelCacheDir, "model.onnx"), "weights")
    const server = await startServer(await freePort(), {}, { modelCacheDir })
    onTestFinished(() => server.cleanup())

    // Read through the link first, so the test fails if no link was made
    // rather than passing because cleanup had nothing to follow.
    const modelThroughLink = await readFile(join(server.dataDir, "models", "model.onnx"), "utf8")

    await server.cleanup()

    expect({
      modelThroughLink,
      dataDirRemoved: !existsSync(server.dataDir),
      cachedModel: await readFile(join(modelCacheDir, "model.onnx"), "utf8"),
    }).toEqual({ modelThroughLink: "weights", dataDirRemoved: true, cachedModel: "weights" })
  }, 45_000)
})

describe("stopChild", () => {
  it("SIGKILLs a child that ignores SIGTERM and resolves once the child has closed", async () => {
    const child = spawn(
      process.execPath,
      ["-e", 'process.on("SIGTERM", () => {}); console.log("ready"); setInterval(() => {}, 1_000)'],
      { stdio: ["ignore", "pipe", "pipe"] },
    )
    onTestFinished(() => {
      child.kill("SIGKILL")
    })
    // let: the close listener sets it.
    let closed = false
    child.once("close", () => {
      closed = true
    })
    // "ready" comes after the SIGTERM handler is installed.
    await firstLineFrom(child)

    await stopChild(child)

    expect({ closed, signalCode: child.signalCode }).toEqual({
      closed: true,
      signalCode: "SIGKILL",
    })
  }, 10_000)
})

describe("killChild", () => {
  it("stops waiting for a close that never comes 2 s after SIGKILL", async () => {
    // The background sleep inherits the stdout pipe and outlives the shell, so
    // the shell's process never closes.
    const child = spawn("sh", ["-c", "sleep 30 & echo $!; wait"], {
      stdio: ["ignore", "pipe", "pipe"],
    })
    onTestFinished(() => {
      child.kill("SIGKILL")
    })
    const sleepPid = Number(await firstLineFrom(child))
    onTestFinished(() => {
      process.kill(sleepPid, "SIGKILL")
    })
    // let: the close listener sets it.
    let closed = false
    child.once("close", () => {
      closed = true
    })

    await killChild(child)

    expect({ closed, signalCode: child.signalCode }).toEqual({
      closed: false,
      signalCode: "SIGKILL",
    })
  }, 10_000)
})

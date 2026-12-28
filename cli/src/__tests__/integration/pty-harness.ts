// PTY test harness — simulates a user running the CLI in a real terminal,
// watching for prompts and sending keystrokes in response.

import { createRequire } from "node:module"
import {
  chmodSync,
  cpSync,
  mkdtempSync,
  mkdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs"
import { createServer as createNetServer } from "node:net"
import { tmpdir } from "node:os"
import { dirname, join, resolve } from "node:path"
import { fileURLToPath } from "node:url"
import { onTestFinished } from "vitest"

const require = createRequire(import.meta.url)

const pty: typeof import("node-pty") = require("node-pty")

const EXECUTABLE_FILE_MODE = 0o755

/** node-pty 1.1.0's npm package holds its macOS spawn-helper without execute
 *  permission, so after a clean install every spawn there fails with
 *  "posix_spawnp failed" (https://github.com/microsoft/node-pty/issues/919). */
const makeSpawnHelperExecutable = (): void => {
  if (process.platform !== "darwin") return

  const packageFolder = dirname(require.resolve("node-pty/package.json"))
  const helperPath = join(packageFolder, "prebuilds", `darwin-${process.arch}`, "spawn-helper")
  chmodSync(helperPath, EXECUTABLE_FILE_MODE)
}

makeSpawnHelperExecutable()

const thisDir = fileURLToPath(new URL(".", import.meta.url))
const FIXTURES_DIR = resolve(thisDir, "fixtures")
const CLI_BIN = resolve(thisDir, "../../bin.ts")
// Resolved here because the CLI runs in a temp folder, where a bare "tsx" is
// not found and npx would ask to download it.
const TSX_LOADER = import.meta.resolve("tsx")

type PtyPrompt = { match: string; send: string; label: string }

type PtyOptions = {
  args: string[]
  workDir: string
  timeoutMs?: number
  prompts: PtyPrompt[]
  env?: Record<string, string>
}

type PtyResult = {
  exitCode: number
  promptsAnswered: number
  totalPrompts: number
  transcript: string
}

const stripAnsi = (text: string): string =>
  text.replace(
    // eslint-disable-next-line no-control-regex -- terminal escape sequences start with ESC (\x1B), and OSC ones end with BEL (\x07)
    /\x1B\[[0-9;]*[A-Za-z]|\x1B\][^\x07]*\x07|\x1B\[[?]?[0-9;]*[a-zA-Z]/g,
    "",
  )

/**
 * Produce a readable transcript from raw PTY output. Clack redraws
 * on every keystroke ("/█ /p█ /pa█ …") — we keep only the text
 * after the last cursor. Spinner animations (◒◐◓◑) get collapsed
 * to one frame.
 */
const SPINNER_GLYPHS = /(?=[◒◐◓◑⠋⠙⠹⠸⠼⠴⠦⠧⠇⠏])/
const cleanTranscript = (strippedOutput: string): string => {
  const cleanedLines = strippedOutput.split("\n").flatMap((line) => {
    // Per-keystroke echo: everything before the last block cursor is a
    // stale partial render — the final state follows it.
    const cursorTrimmed = line.includes("█") ? line.slice(line.lastIndexOf("█") + 1) : line

    if (line.includes("█") && cursorTrimmed.trim() === "") return []
    // Spinner frames: identical text re-rendered behind a rotating
    // glyph — keep the first of each consecutive identical fragment.
    const fragments = cursorTrimmed.split(SPINNER_GLYPHS)
    const withoutRepeats = fragments.filter(
      (fragment, index) =>
        index === 0 || fragment.slice(1).trim() !== fragments[index - 1]?.slice(1).trim(),
    )
    return [withoutRepeats.join("")]
  })
  return cleanedLines.join("\n")
}

/** The variables that let the CLI find a clipboard on Linux. */
const CLIPBOARD_VARIABLES: ReadonlySet<string> = new Set([
  "DISPLAY",
  "WAYLAND_DISPLAY",
  "WSL_DISTRO_NAME",
])

const sleep = (ms: number): Promise<void> =>
  new Promise((resolveSleep) => setTimeout(resolveSleep, ms))

/**
 * Run the CLI in a real PTY with the fake docker shim on PATH,
 * answering prompts in order as they appear on screen.
 */
const drivePty = (options: PtyOptions): Promise<PtyResult> => {
  const { args, workDir, timeoutMs = 30_000, prompts, env: extraEnv = {} } = options

  return new Promise<PtyResult>((resolvePromise) => {
    let fullOutput = ""
    let buffer = ""
    let promptIndex = 0
    let settled = false
    let exited = false

    const envEntries = Object.entries(process.env).filter(
      (entry): entry is [string, string] =>
        entry[1] !== undefined && !CLIPBOARD_VARIABLES.has(entry[0]),
    )
    const childEnv: Record<string, string> = {
      ...Object.fromEntries(envEntries),
      // Fake docker shim first on PATH so the CLI finds it
      PATH: `${FIXTURES_DIR}:${process.env.PATH}`,
      // init's text depends on whether it finds a clipboard program. Without
      // the variables above, Linux has none, and over SSH macOS has none, so a
      // test sees the same text on both and never writes a real clipboard.
      SSH_CONNECTION: "203.0.113.7 50000 203.0.113.8 22",
      ...extraEnv,
    }

    const child = pty.spawn(process.execPath, ["--import", TSX_LOADER, CLI_BIN, ...args], {
      name: "xterm-256color",
      cols: 120,
      rows: 40,
      cwd: workDir,
      env: childEnv,
    })

    const finish = (exitCode: number): void => {
      if (exited) return
      exited = true
      clearTimeout(timeoutHandle)
      const strippedOutput = stripAnsi(fullOutput)
      resolvePromise({
        exitCode,
        promptsAnswered: promptIndex,
        totalPrompts: prompts.length,
        transcript: cleanTranscript(strippedOutput),
      })
    }

    // Watch terminal output for the next expected prompt. Prompts are
    // matched in order; after answering one we clear the buffer and
    // look for the next. The settled flag prevents double-answering
    // while we wait for the prompt to finish rendering.
    child.onData(async (data: string) => {
      fullOutput += data
      buffer += data
      if (promptIndex >= prompts.length || settled) return
      const cleanBuffer = stripAnsi(buffer)
      const currentPrompt = prompts[promptIndex]

      if (currentPrompt && cleanBuffer.includes(currentPrompt.match)) {
        settled = true
        // Wait for the prompt UI to fully render before sending keys
        await sleep(400)
        child.write(currentPrompt.send)
        promptIndex++
        buffer = ""
        settled = false
      }
    })

    child.onExit(({ exitCode }: { exitCode: number }) => {
      finish(exitCode)
    })

    // Kill the process if it hangs waiting for a prompt we didn't expect
    const timeoutHandle = setTimeout(() => {
      if (!exited) {
        child.kill()
        finish(1)
      }
    }, timeoutMs)
  })
}

/**
 * Fresh workspace: a vault with .obsidian/ (so the CLI recognizes
 * it) and a config dir for the CLI's output files.
 */
const createPtyWorkDir = (): { vaultDir: string; configDir: string } => {
  const tempDir = mkdtempSync(join(tmpdir(), "pty-cli-"))
  const vaultDir = join(tempDir, "vault")
  const configDir = join(tempDir, "config")

  cpSync(join(FIXTURES_DIR, ".obsidian"), join(vaultDir, ".obsidian"), {
    recursive: true,
  })

  onTestFinished(() => {
    rmSync(tempDir, { recursive: true, force: true })
  })

  return { vaultDir, configDir }
}

/**
 * Simulate an already-initialized deployment for lifecycle commands. The
 * vault folder must exist, because start refuses a VAULT_PATH that names none.
 */
const seedEnv = (params: {
  configDir: string
  vaultDir: string
  port?: number
  /** A member's secret needs one of 32 characters or more. */
  authToken?: string
}): void => {
  const { configDir, vaultDir, port = 8000, authToken = "test-token" } = params
  mkdirSync(configDir, { recursive: true })
  writeFileSync(
    join(configDir, ".env"),
    `MCP_AUTH_TOKEN=${authToken}\nVAULT_PATH=${vaultDir}\nPORT=${port}\nPUBLIC_URL=http://localhost:${port}\n`,
  )
}

/**
 * A port nothing on this machine holds right now. Start, restart and upgrade
 * test their host port before they run, so each scenario that starts the
 * fake server takes its own, and a server on 8000 cannot refuse it.
 */
const findFreePort = async (): Promise<number> => {
  const server = createNetServer()
  await new Promise<void>((resolveListen) => {
    server.listen({ host: "127.0.0.1", port: 0 }, resolveListen)
  })
  const serverAddress = server.address()
  await new Promise((resolveClose) => server.close(resolveClose))

  if (typeof serverAddress !== "object" || !serverAddress) throw new Error("no port assigned")
  return serverAddress.port
}

/** Stop the fake health server the docker shim starts on "docker run". */
const killHealthServer = (pidFile: string): void => {
  try {
    const pid = parseInt(readFileSync(pidFile, "utf8").trim(), 10)

    if (!Number.isNaN(pid)) {
      process.kill(pid, "SIGTERM")
    }
  } catch (error: unknown) {
    const hasCode = typeof error === "object" && error !== null && "code" in error

    if (hasCode && error.code !== "ENOENT" && error.code !== "ESRCH") throw error
    if (!hasCode) throw error
  }
}

export { drivePty, createPtyWorkDir, seedEnv, findFreePort, killHealthServer }
export type { PtyPrompt }

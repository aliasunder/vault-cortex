import { spawnSync, type SpawnSyncReturns } from "node:child_process"
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { delimiter, join, relative } from "node:path"
import { afterEach, describe, expect, it, onTestFinished, vi } from "vitest"

import { createClipboard } from "../clipboard.js"

vi.mock("node:child_process", () => ({ spawnSync: vi.fn() }))

afterEach(() => {
  vi.resetAllMocks()
})

const EXECUTABLE_FILE_MODE = 0o755
const PLAIN_FILE_MODE = 0o644

const programExit = (status: number | null, error?: Error): SpawnSyncReturns<string> => {
  return { pid: 1, output: [], stdout: "", stderr: "", status, signal: null, error }
}

/** The options every program must run with: the text on standard input, its output ignored, and a time limit. */
const expectedOptions = (text: string) => {
  return { input: text, stdio: ["pipe", "ignore", "ignore"], timeout: 5000 }
}

/** A folder for PATH that holds an executable file under each name. */
const makePathFolder = (programNames: ReadonlyArray<string>, mode = EXECUTABLE_FILE_MODE) => {
  const folder = mkdtempSync(join(tmpdir(), "vault-cli-clipboard-"))
  onTestFinished(() => {
    rmSync(folder, { recursive: true, force: true })
  })

  for (const programName of programNames) {
    writeFileSync(join(folder, programName), "")
    chmodSync(join(folder, programName), mode)
  }
  return folder
}

const ALL_LINUX_PROGRAMS = ["clip.exe", "wl-copy", "xclip", "xsel"]

describe("clipboard on each system", () => {
  it.each([
    {
      label: "pbcopy on macOS",
      platform: "darwin" as const,
      env: {},
      command: "/usr/bin/pbcopy",
      args: [],
    },
    {
      label: "the system folder's clip.exe on Windows",
      platform: "win32" as const,
      env: { SystemRoot: "C:\\Windows" },
      command: "C:\\Windows\\System32\\clip.exe",
      args: [],
    },
  ])("copies with $label", ({ platform, env, command, args }) => {
    vi.mocked(spawnSync).mockReturnValue(programExit(0))
    const clipboard = createClipboard({ platform, env })

    expect(clipboard.hasProgram()).toBe(true)
    expect(clipboard.write("token-text")).toBe(true)
    expect(spawnSync).toHaveBeenCalledTimes(1)
    expect(spawnSync).toHaveBeenCalledWith(command, args, expectedOptions("token-text"))
  })

  it.each([
    {
      label: "clip.exe in WSL, before Linux programs",
      env: { WSL_DISTRO_NAME: "Ubuntu", WAYLAND_DISPLAY: "wayland-0", DISPLAY: ":0" },
      programName: "clip.exe",
      args: [],
    },
    {
      label: "wl-copy on Wayland, before X programs",
      env: { WAYLAND_DISPLAY: "wayland-0", DISPLAY: ":0" },
      programName: "wl-copy",
      args: [],
    },
    {
      label: "xclip on an X screen",
      env: { DISPLAY: ":0" },
      programName: "xclip",
      args: ["-selection", "clipboard"],
    },
    {
      label: "xclip, not wl-copy, over SSH",
      env: {
        SSH_CONNECTION: "203.0.113.7 50000 203.0.113.8 22",
        WSL_DISTRO_NAME: "Ubuntu",
        WAYLAND_DISPLAY: "wayland-0",
        DISPLAY: "localhost:10.0",
      },
      programName: "xclip",
      args: ["-selection", "clipboard"],
    },
  ])("copies with $label", ({ env, programName, args }) => {
    vi.mocked(spawnSync).mockReturnValue(programExit(0))
    const pathFolder = makePathFolder(ALL_LINUX_PROGRAMS)
    const clipboard = createClipboard({ platform: "linux", env: { PATH: pathFolder, ...env } })

    expect(clipboard.hasProgram()).toBe(true)
    expect(clipboard.write("token-text")).toBe(true)
    expect(spawnSync).toHaveBeenCalledTimes(1)
    expect(spawnSync).toHaveBeenCalledWith(
      join(pathFolder, programName),
      args,
      expectedOptions("token-text"),
    )
  })

  it.each([
    {
      label: "macOS over SSH",
      platform: "darwin" as const,
      env: { SSH_CONNECTION: "203.0.113.7 50000 203.0.113.8 22" },
    },
    {
      label: "Windows over SSH",
      platform: "win32" as const,
      env: { SSH_CONNECTION: "203.0.113.7 50000 203.0.113.8 22", SystemRoot: "C:\\Windows" },
    },
    { label: "Windows without SystemRoot", platform: "win32" as const, env: {} },
    { label: "Linux without a screen", platform: "linux" as const, env: {} },
    { label: "a system the CLI knows no program for", platform: "freebsd" as const, env: {} },
  ])("finds and runs no program on $label", ({ platform, env }) => {
    vi.mocked(spawnSync).mockReturnValue(programExit(0))
    const clipboard = createClipboard({
      platform,
      env: { PATH: makePathFolder(ALL_LINUX_PROGRAMS), ...env },
    })

    expect(clipboard.hasProgram()).toBe(false)
    expect(clipboard.write("token-text")).toBe(false)
    expect(spawnSync).not.toHaveBeenCalled()
  })
})

describe("clipboard programs on a Linux PATH", () => {
  it("finds a program in a later folder of PATH", () => {
    vi.mocked(spawnSync).mockReturnValue(programExit(0))
    const xselFolder = makePathFolder(["xsel"])
    const searchPath = [makePathFolder([]), xselFolder].join(delimiter)
    const clipboard = createClipboard({
      platform: "linux",
      env: { PATH: searchPath, DISPLAY: ":0" },
    })

    expect(clipboard.hasProgram()).toBe(true)
    expect(clipboard.write("token-text")).toBe(true)
    expect(spawnSync).toHaveBeenCalledTimes(1)
    expect(spawnSync).toHaveBeenCalledWith(
      join(xselFolder, "xsel"),
      ["--clipboard", "--input"],
      expectedOptions("token-text"),
    )
  })

  it.each([
    { label: "no PATH", env: { DISPLAY: ":0" } },
    { label: "no clipboard program on PATH", env: { DISPLAY: ":0", PATH: "/nonexistent" } },
  ])("finds no program with $label", ({ env }) => {
    const clipboard = createClipboard({ platform: "linux", env })

    expect(clipboard.hasProgram()).toBe(false)
    expect(clipboard.write("token-text")).toBe(false)
    expect(spawnSync).not.toHaveBeenCalled()
  })

  it("passes over a file that can't be run", () => {
    const clipboard = createClipboard({
      platform: "linux",
      env: { PATH: makePathFolder(["xclip"], PLAIN_FILE_MODE), DISPLAY: ":0" },
    })

    expect(clipboard.hasProgram()).toBe(false)
  })

  it("runs no program from a PATH folder that depends on the current folder", () => {
    const relativeFolder = relative(process.cwd(), makePathFolder(["xclip"]))
    const clipboard = createClipboard({
      platform: "linux",
      env: { PATH: relativeFolder, DISPLAY: ":0" },
    })

    expect(clipboard.hasProgram()).toBe(false)
    expect(clipboard.write("token-text")).toBe(false)
    expect(spawnSync).not.toHaveBeenCalled()
  })

  it("passes over a folder that has a program's name", () => {
    vi.mocked(spawnSync).mockReturnValue(programExit(0))
    const folderWithXclipFolder = makePathFolder([])
    mkdirSync(join(folderWithXclipFolder, "xclip"))
    const xclipFolder = makePathFolder(["xclip"])
    const clipboard = createClipboard({
      platform: "linux",
      env: { PATH: [folderWithXclipFolder, xclipFolder].join(delimiter), DISPLAY: ":0" },
    })

    expect(clipboard.write("token-text")).toBe(true)
    expect(spawnSync).toHaveBeenCalledTimes(1)
    expect(spawnSync).toHaveBeenCalledWith(
      join(xclipFolder, "xclip"),
      ["-selection", "clipboard"],
      expectedOptions("token-text"),
    )
  })
})

describe("clipboard after a program fails", () => {
  it("tries the next program", () => {
    vi.mocked(spawnSync).mockReturnValueOnce(programExit(1)).mockReturnValueOnce(programExit(0))
    const pathFolder = makePathFolder(ALL_LINUX_PROGRAMS)
    const clipboard = createClipboard({
      platform: "linux",
      env: { PATH: pathFolder, DISPLAY: ":0" },
    })

    expect(clipboard.write("token-text")).toBe(true)
    expect(spawnSync).toHaveBeenCalledTimes(2)
    expect(spawnSync).toHaveBeenNthCalledWith(
      1,
      join(pathFolder, "xclip"),
      ["-selection", "clipboard"],
      expectedOptions("token-text"),
    )
    expect(spawnSync).toHaveBeenNthCalledWith(
      2,
      join(pathFolder, "xsel"),
      ["--clipboard", "--input"],
      expectedOptions("token-text"),
    )
  })

  it.each([
    { label: "every program exits with an error", exit: programExit(1) },
    {
      label: "a program is stopped at the time limit",
      exit: programExit(null, new Error("ETIMEDOUT")),
    },
    // Node reports the time limit beside exit code 0 when the program ends well on SIGTERM.
    { label: "an error comes with exit code 0", exit: programExit(0, new Error("ETIMEDOUT")) },
  ])("reports that nothing was copied when $label", ({ exit }) => {
    vi.mocked(spawnSync).mockReturnValue(exit)
    const clipboard = createClipboard({
      platform: "linux",
      env: { PATH: makePathFolder(ALL_LINUX_PROGRAMS), DISPLAY: ":0" },
    })

    expect(clipboard.write("token-text")).toBe(false)
    expect(spawnSync).toHaveBeenCalledTimes(2)
  })
})

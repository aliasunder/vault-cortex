import { spawnSync, type SpawnSyncReturns } from "node:child_process"
import { afterEach, describe, expect, it, vi } from "vitest"

import { createClipboard } from "../clipboard.js"

vi.mock("node:child_process", () => ({ spawnSync: vi.fn() }))

afterEach(() => {
  vi.resetAllMocks()
})

const programExit = (status: number | null, error?: Error): SpawnSyncReturns<string> => {
  return { pid: 1, output: [], stdout: "", stderr: "", status, signal: null, error }
}

/** The options every program must run with: the text on standard input, its output ignored, and a time limit. */
const expectedOptions = (text: string) => {
  return { input: text, stdio: ["pipe", "ignore", "ignore"], timeout: 5000 }
}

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
      label: "xclip, not clip.exe or wl-copy, over SSH",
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
    const clipboard = createClipboard({ platform: "linux", env })

    expect(clipboard.write("token-text")).toBe(true)
    expect(spawnSync).toHaveBeenCalledTimes(1)
    expect(spawnSync).toHaveBeenCalledWith(programName, args, expectedOptions("token-text"))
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
  ])("runs no program on $label", ({ platform, env }) => {
    vi.mocked(spawnSync).mockReturnValue(programExit(0))
    const clipboard = createClipboard({ platform, env })

    expect(clipboard.write("token-text")).toBe(false)
    expect(spawnSync).not.toHaveBeenCalled()
  })
})

describe("clipboard after a program fails", () => {
  it("tries the next program", () => {
    vi.mocked(spawnSync).mockReturnValueOnce(programExit(1)).mockReturnValueOnce(programExit(0))
    const clipboard = createClipboard({ platform: "linux", env: { DISPLAY: ":0" } })

    expect(clipboard.write("token-text")).toBe(true)
    expect(spawnSync).toHaveBeenCalledTimes(2)
    expect(spawnSync).toHaveBeenNthCalledWith(
      1,
      "xclip",
      ["-selection", "clipboard"],
      expectedOptions("token-text"),
    )
    expect(spawnSync).toHaveBeenNthCalledWith(
      2,
      "xsel",
      ["--clipboard", "--input"],
      expectedOptions("token-text"),
    )
  })

  it.each([
    { label: "every program exits with an error", exit: programExit(1) },
    { label: "no program is installed", exit: programExit(null, new Error("spawnSync ENOENT")) },
    {
      label: "a program is stopped at the time limit",
      exit: programExit(null, new Error("ETIMEDOUT")),
    },
    // Node reports the time limit beside exit code 0 when the program ends well on SIGTERM.
    { label: "an error comes with exit code 0", exit: programExit(0, new Error("ETIMEDOUT")) },
  ])("reports that nothing was copied when $label", ({ exit }) => {
    vi.mocked(spawnSync).mockReturnValue(exit)
    const clipboard = createClipboard({ platform: "linux", env: { DISPLAY: ":0" } })

    expect(clipboard.write("token-text")).toBe(false)
    expect(spawnSync).toHaveBeenCalledTimes(2)
  })
})

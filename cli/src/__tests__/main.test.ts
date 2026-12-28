import { afterEach, describe, expect, it, onTestFinished, vi } from "vitest"

import { runGetAuthToken } from "../commands/get-auth-token.js"
import { runGetSyncToken } from "../commands/get-sync-token.js"
import { runInit } from "../commands/init.js"
import { runStart } from "../commands/lifecycle.js"
import { runMemberAdd, runMemberGetSecret } from "../commands/member.js"
import { run } from "../main.js"

// Each command's own test file covers what it does with its deps; these mocks only record what the entry point passes.
vi.mock("../commands/init.js", () => ({ runInit: vi.fn(async () => 0) }))
vi.mock("../commands/lifecycle.js", () => ({
  runStart: vi.fn(async () => 0),
  runRestart: vi.fn(async () => 0),
  runLogs: vi.fn(async () => 0),
  runDown: vi.fn(async () => 0),
}))
vi.mock("../commands/get-auth-token.js", () => ({ runGetAuthToken: vi.fn(async () => 0) }))
vi.mock("../commands/get-sync-token.js", () => ({ runGetSyncToken: vi.fn(async () => 0) }))
vi.mock("../commands/member.js", () => ({
  runMemberAdd: vi.fn(async () => 0),
  runMemberGetSecret: vi.fn(async () => 0),
  runMemberRemove: vi.fn(async () => 0),
  runMemberList: vi.fn(async () => 0),
}))

afterEach(() => {
  vi.clearAllMocks()
})

/** Runs the CLI's entry point with these arguments and stdout's isTTY set to `isTTY`. */
const runCliWithStdout = async (
  cliArguments: ReadonlyArray<string>,
  isTTY: boolean | undefined,
): Promise<void> => {
  const originalArgv = process.argv
  const originalIsTTY = Object.getOwnPropertyDescriptor(process.stdout, "isTTY")
  onTestFinished(() => {
    process.argv = originalArgv
    process.exitCode = undefined

    if (originalIsTTY) {
      Object.defineProperty(process.stdout, "isTTY", originalIsTTY)
      return
    }
    Reflect.deleteProperty(process.stdout, "isTTY")
  })

  process.argv = ["node", "vault-cortex", ...cliArguments]
  Object.defineProperty(process.stdout, "isTTY", { value: isTTY, configurable: true })
  await run("0.0.0-test")
}

const MEMBER_ADD_ARGUMENTS = ["member", "add", "alex", "--dir", "/srv/vc"]

const clipboardShape = { hasProgram: expect.any(Function), write: expect.any(Function) }

describe("run", () => {
  it("tells member add that stdout is a terminal, and gives it the clipboard", async () => {
    await runCliWithStdout(MEMBER_ADD_ARGUMENTS, true)

    expect(runMemberAdd).toHaveBeenCalledTimes(1)
    expect(runMemberAdd).toHaveBeenCalledWith(
      "alex",
      { dir: "/srv/vc", clipboard: true },
      {
        prompts: expect.any(Object),
        docker: expect.any(Object),
        fetchFn: fetch,
        clipboard: clipboardShape,
        outputIsTerminal: true,
      },
    )
  })

  // Node leaves isTTY undefined on a pipe or a file, so a check for "not false" would let --show print the secret there.
  it("tells member add that stdout is not a terminal when isTTY is undefined, as on redirected output", async () => {
    await runCliWithStdout(MEMBER_ADD_ARGUMENTS, undefined)

    expect(runMemberAdd).toHaveBeenCalledTimes(1)
    expect(runMemberAdd).toHaveBeenCalledWith(
      "alex",
      { dir: "/srv/vc", clipboard: true },
      {
        prompts: expect.any(Object),
        docker: expect.any(Object),
        fetchFn: fetch,
        clipboard: clipboardShape,
        outputIsTerminal: false,
      },
    )
  })

  it.each([
    { label: "a terminal", isTTY: true, outputIsTerminal: true },
    {
      label: "a pipe or a file (isTTY undefined)",
      isTTY: undefined,
      outputIsTerminal: false,
    },
  ])(
    "tells init and start that stdout is $label, and gives them the clipboard",
    async (stdoutCase) => {
      await runCliWithStdout(["init", "--dir", "/srv/vc"], stdoutCase.isTTY)
      await runCliWithStdout(["start", "--dir", "/srv/vc"], stdoutCase.isTTY)

      const flags = { dir: "/srv/vc", clipboard: true }
      const deps = {
        prompts: expect.any(Object),
        docker: expect.any(Object),
        fetchFn: fetch,
        clipboard: clipboardShape,
        outputIsTerminal: stdoutCase.outputIsTerminal,
      }
      expect(runInit).toHaveBeenCalledTimes(1)
      expect(runInit).toHaveBeenCalledWith(flags, deps)
      expect(runStart).toHaveBeenCalledTimes(1)
      expect(runStart).toHaveBeenCalledWith(flags, deps)
    },
  )

  it.each([
    { label: "a terminal", isTTY: true, outputIsTerminal: true },
    {
      label: "a pipe or a file (isTTY undefined), where --show must be refused",
      isTTY: undefined,
      outputIsTerminal: false,
    },
  ])(
    "gives each get command the clipboard and tells it that stdout is $label",
    async (stdoutCase) => {
      await runCliWithStdout(["get-auth-token", "--dir", "/srv/vc"], stdoutCase.isTTY)
      await runCliWithStdout(["get-sync-token"], stdoutCase.isTTY)
      await runCliWithStdout(["member", "get-secret", "alex", "--dir", "/srv/vc"], stdoutCase.isTTY)

      const deps = {
        prompts: expect.any(Object),
        docker: expect.any(Object),
        fetchFn: fetch,
        clipboard: clipboardShape,
        outputIsTerminal: stdoutCase.outputIsTerminal,
      }
      expect(runGetAuthToken).toHaveBeenCalledTimes(1)
      expect(runGetAuthToken).toHaveBeenCalledWith({ dir: "/srv/vc" }, deps)
      expect(runGetSyncToken).toHaveBeenCalledTimes(1)
      expect(runGetSyncToken).toHaveBeenCalledWith({}, deps)
      expect(runMemberGetSecret).toHaveBeenCalledTimes(1)
      expect(runMemberGetSecret).toHaveBeenCalledWith("alex", { dir: "/srv/vc" }, deps)
    },
  )
})

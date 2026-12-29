import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from "vitest"

import { runGetAuthToken } from "../commands/get-auth-token.js"
import { runGetSyncToken } from "../commands/get-sync-token.js"
import { runInit } from "../commands/init.js"
import { runMemberAdd, runMemberGetSecret } from "../commands/member.js"
import { run } from "../main.js"
import { clearAgentVariables } from "./helpers/agent-variables.js"

// Each command's own test file covers what it does with its deps; these mocks only record what the entry point passes.
vi.mock("../commands/init.js", () => ({ runInit: vi.fn(async () => 0) }))
vi.mock("../commands/get-auth-token.js", () => ({ runGetAuthToken: vi.fn(async () => 0) }))
vi.mock("../commands/get-sync-token.js", () => ({ runGetSyncToken: vi.fn(async () => 0) }))
vi.mock("../commands/member.js", () => ({
  runMemberAdd: vi.fn(async () => 0),
  runMemberGetSecret: vi.fn(async () => 0),
  runMemberRemove: vi.fn(async () => 0),
  runMemberList: vi.fn(async () => 0),
}))

beforeEach(() => {
  // An agent that runs these tests has its own variables set.
  clearAgentVariables()
})

afterEach(() => {
  vi.clearAllMocks()
  vi.unstubAllEnvs()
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

const baseDeps = { prompts: expect.any(Object), docker: expect.any(Object), fetchFn: fetch }
const clipboard = { write: expect.any(Function) }

describe("run", () => {
  it.each([
    {
      label: "undefined for a person at a terminal",
      isTTY: true,
      agentVariable: undefined,
      hiddenSecretReason: undefined,
    },
    {
      // Node leaves isTTY undefined on a pipe or a file, so a check for "not false" would show the secret there.
      label: "the missing terminal when isTTY is undefined, as on redirected output",
      isTTY: undefined,
      agentVariable: undefined,
      hiddenSecretReason: { kind: "not-a-terminal" },
    },
    {
      label: "the agent when one runs the command in a terminal of its own",
      isTTY: true,
      agentVariable: "GEMINI_CLI",
      hiddenSecretReason: { kind: "agent", variable: "GEMINI_CLI" },
    },
  ])("gives every command that can show a secret $label", async (runCase) => {
    const { isTTY, agentVariable, hiddenSecretReason } = runCase

    if (agentVariable) vi.stubEnv(agentVariable, "1")
    await runCliWithStdout(["init", "--dir", "/srv/vc"], isTTY)
    await runCliWithStdout(["get-auth-token", "--dir", "/srv/vc"], isTTY)
    await runCliWithStdout(["get-sync-token"], isTTY)
    await runCliWithStdout(["member", "add", "alex", "--dir", "/srv/vc"], isTTY)
    await runCliWithStdout(["member", "get-secret", "alex", "--dir", "/srv/vc"], isTTY)

    const flags = { dir: "/srv/vc" }
    const deps = { ...baseDeps, hiddenSecretReason }
    expect(runInit).toHaveBeenCalledTimes(1)
    expect(runInit).toHaveBeenCalledWith(flags, deps)
    expect(runGetAuthToken).toHaveBeenCalledTimes(1)
    expect(runGetAuthToken).toHaveBeenCalledWith(flags, { ...deps, clipboard })
    expect(runGetSyncToken).toHaveBeenCalledTimes(1)
    expect(runGetSyncToken).toHaveBeenCalledWith({}, deps)
    expect(runMemberAdd).toHaveBeenCalledTimes(1)
    expect(runMemberAdd).toHaveBeenCalledWith("alex", flags, deps)
    expect(runMemberGetSecret).toHaveBeenCalledTimes(1)
    expect(runMemberGetSecret).toHaveBeenCalledWith("alex", flags, { ...deps, clipboard })
  })

  it.each([
    { label: "get-auth-token", cliArguments: ["get-auth-token"], command: runGetAuthToken },
    { label: "get-sync-token", cliArguments: ["get-sync-token"], command: runGetSyncToken },
    {
      label: "member get-secret",
      cliArguments: ["member", "get-secret", "alex"],
      command: runMemberGetSecret,
    },
  ])("exits 1 when $label refuses to show the secret", async ({ cliArguments, command }) => {
    vi.mocked(command).mockResolvedValueOnce(1)

    await runCliWithStdout(cliArguments, true)

    expect(process.exitCode).toBe(1)
  })

  it("prints the help to stdout and exits 0 without a command", async () => {
    const stdoutWrite = vi.spyOn(process.stdout, "write").mockReturnValue(true)
    const stderrWrite = vi.spyOn(process.stderr, "write").mockReturnValue(true)
    onTestFinished(() => {
      stdoutWrite.mockRestore()
      stderrWrite.mockRestore()
    })

    await runCliWithStdout([], undefined)

    expect(stdoutWrite).toHaveBeenCalledTimes(1)
    expect(stdoutWrite).toHaveBeenCalledWith(
      expect.stringMatching(/^Usage: npx vault-cortex@latest \[options\] \[command\]\n/),
    )
    expect(stderrWrite).not.toHaveBeenCalled()
    expect(process.exitCode).toBeUndefined()
  })
})

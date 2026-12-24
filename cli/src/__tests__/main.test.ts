import { afterEach, describe, expect, it, onTestFinished, vi } from "vitest"

import { runMemberAdd } from "../commands/member.js"
import { run } from "../main.js"

// member.test.ts covers what member add does with its deps; this mock only records what the entry point passes.
vi.mock("../commands/member.js", () => ({
  runMemberAdd: vi.fn(async () => 0),
  runMemberRemove: vi.fn(async () => 0),
  runMemberList: vi.fn(async () => 0),
}))

afterEach(() => {
  vi.clearAllMocks()
})

/** Runs the CLI's entry point for `member add alex` with stdout's isTTY set to `isTTY`. */
const runMemberAddWithStdout = async (isTTY: boolean | undefined): Promise<void> => {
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

  process.argv = ["node", "vault-cortex", "member", "add", "alex", "--dir", "/srv/vc"]
  Object.defineProperty(process.stdout, "isTTY", { value: isTTY, configurable: true })
  await run("0.0.0-test")
}

describe("run", () => {
  it("lets member add print the secret when stdout is a terminal", async () => {
    await runMemberAddWithStdout(true)

    expect(runMemberAdd).toHaveBeenCalledTimes(1)
    expect(runMemberAdd).toHaveBeenCalledWith(
      "alex",
      { dir: "/srv/vc" },
      {
        prompts: expect.any(Object),
        docker: expect.any(Object),
        fetchFn: fetch,
        outputIsTerminal: true,
      },
    )
  })

  // Node leaves isTTY undefined on a pipe or a file, so a check for "not false" would print the secret there.
  it("keeps member add's secret off stdout when isTTY is undefined, as on redirected output", async () => {
    await runMemberAddWithStdout(undefined)

    expect(runMemberAdd).toHaveBeenCalledTimes(1)
    expect(runMemberAdd).toHaveBeenCalledWith(
      "alex",
      { dir: "/srv/vc" },
      {
        prompts: expect.any(Object),
        docker: expect.any(Object),
        fetchFn: fetch,
        outputIsTerminal: false,
      },
    )
  })
})

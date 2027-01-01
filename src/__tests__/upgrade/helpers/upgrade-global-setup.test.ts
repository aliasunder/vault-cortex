import { afterEach, describe, expect, it, vi } from "vitest"
import { printLine } from "../../docker/helpers/image-boot-global-setup.js"
import { releasedImage, suppliedImage } from "./upgrade-global-setup.js"

const { execFileMock } = vi.hoisted(() => {
  return {
    execFileMock:
      vi.fn<
        (
          command: string,
          args: ReadonlyArray<string>,
          options: unknown,
          callback: (error: Error | null, stdout: string, stderr: string) => void,
        ) => void
      >(),
  }
})

vi.mock("node:child_process", async (importOriginal) => {
  return {
    ...(await importOriginal<typeof import("node:child_process")>()),
    execFile: execFileMock,
  }
})
vi.mock("node:timers/promises", () => ({ setTimeout: vi.fn().mockResolvedValue(undefined) }))
vi.mock("../../docker/helpers/image-boot-global-setup.js", { spy: true })

afterEach(() => {
  vi.resetAllMocks()
  vi.unstubAllEnvs()
})

describe("suppliedImage", () => {
  it.each([
    { label: "unset", value: undefined },
    { label: "empty", value: "" },
  ])("refuses an $label image name with the build command", ({ value }) => {
    vi.stubEnv("LOCAL_IMAGE", value)

    expect(() => {
      return suppliedImage({
        variableName: "LOCAL_IMAGE",
        buildInstruction: "npm run build:local-image",
      })
    }).toThrow(new Error("LOCAL_IMAGE is required. Build it with npm run build:local-image"))
  })

  it("returns the caller's image name", () => {
    vi.stubEnv("REMOTE_IMAGE", "vault-cortex:candidate")

    expect(
      suppliedImage({
        variableName: "REMOTE_IMAGE",
        buildInstruction: "npm run build:remote-image",
      }),
    ).toBe("vault-cortex:candidate")
  })
})

describe("releasedImage", () => {
  it("returns the versioned image after a successful pull", async () => {
    vi.stubEnv("RELEASED_VERSION", "1.2.2")
    execFileMock.mockImplementation((_command, _args, _options, callback) => {
      callback(null, "", "")
    })

    await expect(
      releasedImage({ releaseVersion: "1.2.2", suffix: "-remote", fallbackTag: "remote" }),
    ).resolves.toBe("ghcr.io/aliasunder/vault-cortex:v1.2.2-remote")
    expect(execFileMock).toHaveBeenCalledTimes(1)
    expect(execFileMock).toHaveBeenCalledWith(
      "docker",
      ["pull", "ghcr.io/aliasunder/vault-cortex:v1.2.2-remote"],
      { timeout: 120_000 },
      expect.any(Function),
    )
  })

  it("exhausts retries and refuses to replace an explicitly named release", async () => {
    vi.stubEnv("RELEASED_VERSION", "99.0.0")
    vi.mocked(printLine).mockImplementation(() => undefined)
    const pullError = new Error("versioned image missing")
    execFileMock.mockImplementation((_command, _args, _options, callback) => {
      callback(pullError, "", "")
    })

    await expect(
      releasedImage({ releaseVersion: "99.0.0", suffix: "", fallbackTag: "latest" }),
    ).rejects.toThrow(pullError)
    expect(execFileMock).toHaveBeenCalledTimes(3)
    expect(execFileMock).toHaveBeenCalledWith(
      "docker",
      ["pull", "ghcr.io/aliasunder/vault-cortex:v99.0.0"],
      { timeout: 120_000 },
      expect.any(Function),
    )
    expect(printLine).toHaveBeenCalledTimes(2)
    expect(printLine).toHaveBeenNthCalledWith(
      1,
      "Pull 1 of 3 of ghcr.io/aliasunder/vault-cortex:v99.0.0 failed. Error: versioned image missing",
    )
    expect(printLine).toHaveBeenNthCalledWith(
      2,
      "Pull 2 of 3 of ghcr.io/aliasunder/vault-cortex:v99.0.0 failed. Error: versioned image missing",
    )
  })

  it("uses the moving tag and reports the failed version pull when no release is named", async () => {
    vi.stubEnv("RELEASED_VERSION", undefined)
    vi.mocked(printLine).mockImplementation(() => undefined)
    const pullError = new Error("versioned image missing")
    execFileMock.mockImplementation((_command, args, _options, callback) => {
      callback(args[1] === "ghcr.io/aliasunder/vault-cortex:remote" ? null : pullError, "", "")
    })

    await expect(
      releasedImage({ releaseVersion: "99.0.0", suffix: "-remote", fallbackTag: "remote" }),
    ).resolves.toBe("ghcr.io/aliasunder/vault-cortex:remote")
    expect(execFileMock).toHaveBeenCalledTimes(4)
    expect(execFileMock).toHaveBeenNthCalledWith(
      4,
      "docker",
      ["pull", "ghcr.io/aliasunder/vault-cortex:remote"],
      { timeout: 120_000 },
      expect.any(Function),
    )
    expect(printLine).toHaveBeenCalledTimes(3)
    expect(printLine).toHaveBeenNthCalledWith(
      1,
      "Pull 1 of 3 of ghcr.io/aliasunder/vault-cortex:v99.0.0-remote failed. Error: versioned image missing",
    )
    expect(printLine).toHaveBeenNthCalledWith(
      2,
      "Pull 2 of 3 of ghcr.io/aliasunder/vault-cortex:v99.0.0-remote failed. Error: versioned image missing",
    )
    expect(printLine).toHaveBeenNthCalledWith(
      3,
      "Could not pull ghcr.io/aliasunder/vault-cortex:v99.0.0-remote; falling back to ghcr.io/aliasunder/vault-cortex:remote. Error: versioned image missing",
    )
  })
})

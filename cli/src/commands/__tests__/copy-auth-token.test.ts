import { mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { describe, expect, it, onTestFinished } from "vitest"

import {
  createRecordingClipboard,
  createScriptedPrompts,
  noClipboard,
  noEnvFoundMessage,
} from "../../__tests__/command-stubs.js"
import { runCopyAuthToken } from "../copy-auth-token.js"

/** An install folder whose .env holds this text, or no .env at all. */
const makeInstallFolder = (envContent?: string): string => {
  const targetDir = mkdtempSync(join(tmpdir(), "vault-cli-copy-auth-token-"))
  onTestFinished(() => {
    rmSync(targetDir, { recursive: true, force: true })
  })

  if (envContent !== undefined) writeFileSync(join(targetDir, ".env"), envContent)
  return targetDir
}

/** Runs the command with a clipboard that takes the token, and returns everything it printed. */
const copyFrom = async (targetDir: string) => {
  const scripted = createScriptedPrompts()
  const { clipboard, copiedTexts } = createRecordingClipboard()
  const exitCode = await runCopyAuthToken(
    { dir: targetDir },
    { prompts: scripted.prompts, clipboard },
  )
  const { logs, successes, warnings, errors, prints, outros, spinnerMessages } = scripted
  const output = { logs, successes, warnings, errors, prints, outros, spinnerMessages }
  return { exitCode, copiedTexts, output }
}

describe("runCopyAuthToken", () => {
  it("copies the token and says so without showing it", async () => {
    const targetDir = makeInstallFolder(
      "MCP_AUTH_TOKEN=abc123deadbeef\nOBSIDIAN_AUTH_TOKEN=sync-token\nPUBLIC_URL=http://localhost:8000\n",
    )

    const { exitCode, copiedTexts, output } = await copyFrom(targetDir)

    expect(exitCode).toBe(0)
    expect(copiedTexts).toEqual(["abc123deadbeef"])
    expect(output).toEqual({
      logs: [],
      successes: [
        "Auth token copied to your clipboard.\nPaste it on the consent page that opens when you connect an app.",
      ],
      warnings: [],
      errors: [],
      prints: [],
      outros: ["Done."],
      spinnerMessages: [],
    })
  })

  it("copies a quoted token without its quotes and the spaces around it, as the server reads it", async () => {
    const targetDir = makeInstallFolder('MCP_AUTH_TOKEN=" abc123deadbeef "\n')

    const { exitCode, copiedTexts } = await copyFrom(targetDir)

    expect(exitCode).toBe(0)
    expect(copiedTexts).toEqual(["abc123deadbeef"])
  })

  it.each([
    {
      label: "with what the command needs on Linux",
      platform: "linux" as const,
      advice:
        "\nOn Linux, this command needs a desktop session and one of these programs:\nxclip or xsel, or on Wayland wl-copy (package wl-clipboard).",
    },
    { label: "and nothing more on macOS", platform: "darwin" as const, advice: "" },
  ])("says where the token is when no clipboard takes it, $label", async ({ platform, advice }) => {
    const targetDir = makeInstallFolder("MCP_AUTH_TOKEN=abc123deadbeef\n")
    const scripted = createScriptedPrompts()

    const exitCode = await runCopyAuthToken(
      { dir: targetDir },
      { prompts: scripted.prompts, clipboard: noClipboard, platform },
    )

    expect(exitCode).toBe(1)
    const { logs, successes, warnings, errors, prints, outros, spinnerMessages } = scripted
    expect({ logs, successes, warnings, errors, prints, outros, spinnerMessages }).toEqual({
      logs: [],
      successes: [],
      warnings: [],
      errors: [
        "No clipboard could be used from here, so nothing was copied.\n" +
          `The auth token is the text after MCP_AUTH_TOKEN= in ${targetDir}/.env.${advice}`,
      ],
      prints: [],
      outros: [],
      spinnerMessages: [],
    })
  })

  it.each([
    { label: "no MCP_AUTH_TOKEN line", envContent: "PUBLIC_URL=http://localhost:8000\n" },
    { label: "an empty MCP_AUTH_TOKEN", envContent: "MCP_AUTH_TOKEN=\n" },
  ])("copies nothing from a .env with $label", async ({ envContent }) => {
    const targetDir = makeInstallFolder(envContent)

    const { exitCode, copiedTexts, output } = await copyFrom(targetDir)

    expect(exitCode).toBe(1)
    expect(copiedTexts).toEqual([])
    expect(output).toEqual({
      logs: [],
      successes: [],
      warnings: [],
      errors: [
        `MCP_AUTH_TOKEN is empty or missing — the server requires it. Fix it in ${targetDir}/.env.`,
      ],
      prints: [],
      outros: [],
      spinnerMessages: [],
    })
  })

  it("copies nothing from a folder without a .env", async () => {
    const targetDir = makeInstallFolder()

    const { exitCode, copiedTexts, output } = await copyFrom(targetDir)

    expect(exitCode).toBe(1)
    expect(copiedTexts).toEqual([])
    expect(output).toEqual({
      logs: [],
      successes: [],
      warnings: [],
      errors: [noEnvFoundMessage(targetDir)],
      prints: [],
      outros: [],
      spinnerMessages: [],
    })
  })
})

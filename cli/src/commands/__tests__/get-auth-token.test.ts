import { mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { describe, expect, it, onTestFinished } from "vitest"

import {
  authTokenTexts,
  createRecordingClipboard,
  createScriptedPrompts,
  failingClipboard,
  noClipboard,
  noEnvFoundMessage,
  showNeedsTerminal,
} from "../../__tests__/command-stubs.js"
import { runGetAuthToken, type GetAuthTokenFlags } from "../get-auth-token.js"

/** An install folder whose .env holds this text, or no .env at all. */
const makeInstallFolder = (envContent?: string): string => {
  const targetDir = mkdtempSync(join(tmpdir(), "vault-cli-get-auth-token-"))
  onTestFinished(() => {
    rmSync(targetDir, { recursive: true, force: true })
  })

  if (envContent !== undefined) writeFileSync(join(targetDir, ".env"), envContent)
  return targetDir
}

/** Runs the command with a clipboard that takes the token, and returns everything it printed. */
const getFrom = async (
  targetDir: string,
  params: { flags?: GetAuthTokenFlags; outputIsTerminal?: boolean } = {},
) => {
  const { flags, outputIsTerminal = true } = params
  const scripted = createScriptedPrompts()
  const { clipboard, copiedTexts } = createRecordingClipboard()
  const exitCode = await runGetAuthToken(
    { dir: targetDir, ...flags },
    { prompts: scripted.prompts, clipboard, outputIsTerminal },
  )
  const { logs, successes, warnings, errors, prints, outros, spinnerMessages } = scripted
  const output = { logs, successes, warnings, errors, prints, outros, spinnerMessages }
  return { exitCode, copiedTexts, output }
}

/** The output of a run that printed nothing. */
const silentOutput = {
  logs: [],
  successes: [],
  warnings: [],
  errors: [],
  prints: [],
  outros: [],
  spinnerMessages: [],
}

describe("runGetAuthToken", () => {
  it.each([
    { label: "at a terminal", outputIsTerminal: true },
    { label: "with redirected output, as an agent runs it", outputIsTerminal: false },
  ])("copies the token and says so without showing it $label", async ({ outputIsTerminal }) => {
    const targetDir = makeInstallFolder(
      "MCP_AUTH_TOKEN=abc123deadbeef\nOBSIDIAN_AUTH_TOKEN=sync-token\nPUBLIC_URL=http://localhost:8000\n",
    )

    const { exitCode, copiedTexts, output } = await getFrom(targetDir, { outputIsTerminal })

    expect(exitCode).toBe(0)
    expect(copiedTexts).toEqual(["abc123deadbeef"])
    expect(output).toEqual({
      ...silentOutput,
      successes: ["Your auth token is on your clipboard."],
      outros: ["Done."],
    })
  })

  it("shows the token alone on its line with --show, and copies nothing", async () => {
    const targetDir = makeInstallFolder("MCP_AUTH_TOKEN=abc123deadbeef\n")

    const { exitCode, copiedTexts, output } = await getFrom(targetDir, { flags: { show: true } })

    expect(exitCode).toBe(0)
    expect(copiedTexts).toEqual([])
    expect(output).toEqual({
      ...silentOutput,
      prints: ["Nothing copied. Your auth token:\n  abc123deadbeef"],
      outros: ["Done."],
    })
  })

  it("refuses --show when the output is redirected", async () => {
    const targetDir = makeInstallFolder("MCP_AUTH_TOKEN=abc123deadbeef\n")

    const { exitCode, copiedTexts, output } = await getFrom(targetDir, {
      flags: { show: true },
      outputIsTerminal: false,
    })

    expect(exitCode).toBe(1)
    expect(copiedTexts).toEqual([])
    expect(output).toEqual({ ...silentOutput, errors: [showNeedsTerminal] })
  })

  it("copies a quoted token without its quotes and the spaces around it, as the server reads it", async () => {
    const targetDir = makeInstallFolder('MCP_AUTH_TOKEN=" abc123deadbeef "\n')

    const { exitCode, copiedTexts } = await getFrom(targetDir)

    expect(exitCode).toBe(0)
    expect(copiedTexts).toEqual(["abc123deadbeef"])
  })

  it.each([
    { label: "no clipboard program is found", clipboard: noClipboard },
    { label: "the clipboard program takes nothing", clipboard: failingClipboard },
  ])("exits 1 and names --show when $label", async ({ clipboard }) => {
    const targetDir = makeInstallFolder("MCP_AUTH_TOKEN=abc123deadbeef\n")
    const scripted = createScriptedPrompts()

    const exitCode = await runGetAuthToken(
      { dir: targetDir },
      { prompts: scripted.prompts, clipboard, outputIsTerminal: true },
    )

    expect(exitCode).toBe(1)
    const { logs, successes, warnings, errors, prints, outros, spinnerMessages } = scripted
    expect({ logs, successes, warnings, errors, prints, outros, spinnerMessages }).toEqual({
      ...silentOutput,
      errors: [authTokenTexts(targetDir).noClipboard],
    })
  })

  it.each([
    { label: "no MCP_AUTH_TOKEN line", envContent: "PUBLIC_URL=http://localhost:8000\n" },
    { label: "an empty MCP_AUTH_TOKEN", envContent: "MCP_AUTH_TOKEN=\n" },
  ])("copies nothing from a .env with $label", async ({ envContent }) => {
    const targetDir = makeInstallFolder(envContent)

    const { exitCode, copiedTexts, output } = await getFrom(targetDir)

    expect(exitCode).toBe(1)
    expect(copiedTexts).toEqual([])
    expect(output).toEqual({
      ...silentOutput,
      errors: [
        `MCP_AUTH_TOKEN is empty or missing — the server requires it. Fix it in ${targetDir}/.env.`,
      ],
    })
  })

  it("copies nothing from a folder without a .env", async () => {
    const targetDir = makeInstallFolder()

    const { exitCode, copiedTexts, output } = await getFrom(targetDir)

    expect(exitCode).toBe(1)
    expect(copiedTexts).toEqual([])
    expect(output).toEqual({
      ...silentOutput,
      errors: [noEnvFoundMessage(targetDir)],
    })
  })
})

import { mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { describe, expect, it, onTestFinished } from "vitest"

import {
  allOutput,
  authTokenTexts,
  createRecordingClipboard,
  createScriptedPrompts,
  failingClipboard,
  noClipboard,
  showAuthTokenQuestion,
  withoutInputTerminal,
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
  ])("asks when $label, and shows the token after a yes", async ({ clipboard }) => {
    const targetDir = makeInstallFolder("MCP_AUTH_TOKEN=abc123deadbeef\n")
    const scripted = createScriptedPrompts([true])

    const exitCode = await runGetAuthToken(
      { dir: targetDir },
      { prompts: scripted.prompts, clipboard, outputIsTerminal: true },
    )

    expect(exitCode).toBe(0)
    expect(scripted.confirmCalls).toEqual([{ message: showAuthTokenQuestion, initialValue: false }])
    const { logs, successes, warnings, errors, prints, outros, spinnerMessages } = scripted
    expect({ logs, successes, warnings, errors, prints, outros, spinnerMessages }).toEqual({
      ...silentOutput,
      prints: ["Nothing copied. Your auth token:\n  abc123deadbeef"],
      outros: ["Done."],
    })
  })

  it("shows no token after a no, exits 1 and names --show", async () => {
    const targetDir = makeInstallFolder("MCP_AUTH_TOKEN=abc123deadbeef\n")
    const scripted = createScriptedPrompts([false])

    const exitCode = await runGetAuthToken(
      { dir: targetDir },
      { prompts: scripted.prompts, clipboard: noClipboard, outputIsTerminal: true },
    )

    expect(exitCode).toBe(1)
    expect(scripted.errors).toEqual([authTokenTexts(targetDir).declined])
    expect(scripted.outros).toEqual([])
    expect(allOutput(scripted)).not.toContain("abc123deadbeef")
  })

  it.each([
    { label: "output", outputIsTerminal: false, inputIsTerminal: true },
    { label: "input", outputIsTerminal: true, inputIsTerminal: false },
  ])(
    "asks nothing without a clipboard when its $label is not a terminal, exits 1 and names --show",
    async ({ outputIsTerminal, inputIsTerminal }) => {
      const targetDir = makeInstallFolder("MCP_AUTH_TOKEN=abc123deadbeef\n")
      const scripted = createScriptedPrompts()
      const prompts = inputIsTerminal ? scripted.prompts : withoutInputTerminal(scripted)

      const exitCode = await runGetAuthToken(
        { dir: targetDir },
        { prompts, clipboard: noClipboard, outputIsTerminal },
      )

      expect(exitCode).toBe(1)
      expect(scripted.asked).toEqual([])
      expect(scripted.errors).toEqual([authTokenTexts(targetDir).noClipboard])
      expect(allOutput(scripted)).not.toContain("abc123deadbeef")
    },
  )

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

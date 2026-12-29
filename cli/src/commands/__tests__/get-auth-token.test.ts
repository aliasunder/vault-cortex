import { mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { describe, expect, it, onTestFinished } from "vitest"

import type { Clipboard } from "../../adapters/clipboard.js"
import type { HiddenSecretReason } from "../../rules/secret-visibility.js"
import {
  createRecordingClipboard,
  createScriptedPrompts,
  noClipboard,
  noEnvFoundMessage,
} from "../../__tests__/command-stubs.js"
import { runGetAuthToken } from "../get-auth-token.js"

/** An install folder whose .env holds this text, or no .env at all. */
const makeInstallFolder = (envContent?: string): string => {
  const targetDir = mkdtempSync(join(tmpdir(), "vault-cli-get-auth-token-"))
  onTestFinished(() => {
    rmSync(targetDir, { recursive: true, force: true })
  })

  if (envContent !== undefined) writeFileSync(join(targetDir, ".env"), envContent)
  return targetDir
}

const LOCAL_ENV = "MCP_AUTH_TOKEN=abc123deadbeef\nPUBLIC_URL=http://localhost:8000\n"

const agentReason: HiddenSecretReason = { kind: "agent", variable: "CLAUDECODE" }

/** Runs the command and returns its exit code, everything it printed and what it copied. */
const getFrom = async (
  targetDir: string,
  params: {
    copy?: boolean
    hiddenSecretReason?: HiddenSecretReason
    clipboard?: Clipboard
  } = {},
) => {
  const { copy, hiddenSecretReason } = params
  const scripted = createScriptedPrompts()
  const recording = createRecordingClipboard()
  const exitCode = await runGetAuthToken(
    { dir: targetDir, copy },
    {
      prompts: scripted.prompts,
      clipboard: params.clipboard ?? recording.clipboard,
      hiddenSecretReason,
    },
  )
  const { intros, logs, warnings, errors, prints, outros } = scripted
  return {
    exitCode,
    copiedTexts: recording.copiedTexts,
    output: { intros, logs, warnings, errors, prints, outros },
  }
}

const intros = ["vault-cortex get-auth-token"]

const seeCommand = (targetDir: string): string => {
  return (
    "A person can see it with this command, in a terminal window on the computer where the server runs:\n" +
    `  npx vault-cortex@latest get-auth-token --dir '${targetDir}'`
  )
}

describe("runGetAuthToken", () => {
  it("shows a person the address and the token, each alone on its line, and copies nothing", async () => {
    const targetDir = makeInstallFolder(LOCAL_ENV)

    expect(await getFrom(targetDir)).toEqual({
      exitCode: 0,
      copiedTexts: [],
      output: {
        intros,
        logs: [],
        warnings: [],
        errors: [],
        prints: [
          "Address:\n  http://localhost:8000/mcp\nAuth token:\n  abc123deadbeef\n\n" +
            "Add the address in an app, then paste the token on the page that opens.",
        ],
        outros: ["Done."],
      },
    })
  })

  it("tells an agent where the token is saved and exits 1, without the token", async () => {
    const targetDir = makeInstallFolder(LOCAL_ENV)

    expect(await getFrom(targetDir, { hiddenSecretReason: agentReason })).toEqual({
      exitCode: 1,
      copiedTexts: [],
      output: {
        intros,
        logs: [],
        warnings: [],
        errors: [
          `The auth token is saved in ${targetDir}/.env. It isn't shown here, because an AI agent ran this command (CLAUDECODE is set). Opening that file would put it in the agent's chat.\n` +
            `${seeCommand(targetDir)}\n` +
            "To copy it without showing it, add --copy.",
        ],
        prints: [],
        outros: [],
      },
    })
  })

  it.each([
    { label: "an agent", hiddenSecretReason: agentReason },
    { label: "a person", hiddenSecretReason: undefined },
  ])("copies the token for $label with --copy, without showing it", async (testCase) => {
    const { hiddenSecretReason } = testCase
    const targetDir = makeInstallFolder(LOCAL_ENV)

    expect(await getFrom(targetDir, { copy: true, hiddenSecretReason })).toEqual({
      exitCode: 0,
      copiedTexts: ["abc123deadbeef"],
      output: {
        intros,
        logs: ["Auth token copied. Paste it on the page that asks for it."],
        warnings: [],
        errors: [],
        prints: [],
        outros: ["Done."],
      },
    })
  })

  it("exits 1 when no clipboard takes the token, and says how a person sees it", async () => {
    const targetDir = makeInstallFolder(LOCAL_ENV)

    expect(await getFrom(targetDir, { copy: true, clipboard: noClipboard })).toEqual({
      exitCode: 1,
      copiedTexts: [],
      output: {
        intros,
        logs: [],
        warnings: [],
        errors: [
          `The auth token wasn't copied: the clipboard can't be reached from here.\n${seeCommand(targetDir)}`,
        ],
        prints: [],
        outros: [],
      },
    })
  })

  it("shows the token without the quotes and blanks around it in .env, which the server drops too", async () => {
    const targetDir = makeInstallFolder(
      'MCP_AUTH_TOKEN=" abc123deadbeef "\nPUBLIC_URL=http://localhost:8000\n',
    )

    const { output } = await getFrom(targetDir)

    expect(output.prints).toEqual([
      "Address:\n  http://localhost:8000/mcp\nAuth token:\n  abc123deadbeef\n\n" +
        "Add the address in an app, then paste the token on the page that opens.",
    ])
  })

  it.each([
    { label: "no PUBLIC_URL", publicUrlLine: "" },
    { label: "a PUBLIC_URL the server refuses", publicUrlLine: "PUBLIC_URL=localhost\n" },
  ])("shows the token alone with $label", async ({ publicUrlLine }) => {
    const targetDir = makeInstallFolder(`MCP_AUTH_TOKEN=abc123deadbeef\n${publicUrlLine}`)

    const { exitCode, output } = await getFrom(targetDir)

    expect(exitCode).toBe(0)
    expect(output.prints).toEqual(["Auth token:\n  abc123deadbeef"])
  })

  it.each([
    { label: "no MCP_AUTH_TOKEN line", envContent: "PUBLIC_URL=http://localhost:8000\n" },
    { label: "an empty MCP_AUTH_TOKEN", envContent: "MCP_AUTH_TOKEN=\n" },
  ])("names the missing setting for $label and copies nothing", async ({ envContent }) => {
    const targetDir = makeInstallFolder(envContent)

    const { exitCode, copiedTexts, output } = await getFrom(targetDir, { copy: true })

    expect(exitCode).toBe(1)
    expect(copiedTexts).toEqual([])
    expect(output.errors).toEqual([
      `MCP_AUTH_TOKEN is empty or missing — the server requires it. Fix it in ${targetDir}/.env.`,
    ])
  })

  it("says where it looked when the folder holds no .env", async () => {
    const targetDir = makeInstallFolder()

    const { exitCode, output } = await getFrom(targetDir)

    expect(exitCode).toBe(1)
    expect(output.errors).toEqual([noEnvFoundMessage(targetDir)])
  })
})

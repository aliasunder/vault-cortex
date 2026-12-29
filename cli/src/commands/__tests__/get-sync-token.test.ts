import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  unlinkSync,
  writeFileSync,
} from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join, relative } from "node:path"
import { describe, expect, it, onTestFinished } from "vitest"

import { runGetSyncToken, type GetSyncTokenFlags } from "../get-sync-token.js"
import type { Clipboard } from "../../adapters/clipboard.js"
import {
  allOutput,
  createRecordingClipboard,
  createScriptedPrompts,
  failingClipboard,
  fetchApiError,
  fetchNever,
  fetchSigninSuccess,
  noClipboard,
  noEnvFoundMessage,
  showNeedsTerminal,
  terminalWithoutClipboard,
  type ScriptedAnswer,
} from "../../__tests__/command-stubs.js"

// Creates a temp target dir and registers its removal at creation time, so
// the suite self-cleans even when an assertion throws mid-test.
const makeTempTargetDir = (): string => {
  const targetDir = mkdtempSync(join(tmpdir(), "vault-cli-sync-token-"))
  onTestFinished(() => {
    rmSync(targetDir, { recursive: true, force: true })
  })
  return targetDir
}

describe("runGetSyncToken without --dir", () => {
  const SIGN_IN_ANSWERS: ScriptedAnswer[] = ["user@example.com", "password"]
  const QUESTION = "No clipboard here. Show your Sync token on this screen?"
  const DECLINED =
    "Nothing copied or shown. To see your Sync token, run this in your own terminal:\n" +
    "  npx vault-cortex@latest get-sync-token --show"

  /** Runs the command on a terminal with a working clipboard and a sign-in that gives "my-sync-token". */
  const runWithoutDir = async (
    params: {
      answers?: ScriptedAnswer[]
      flags?: GetSyncTokenFlags
      clipboard?: Clipboard
      outputIsTerminal?: boolean
      fetchFn?: typeof fetch
    } = {},
  ) => {
    const { answers = SIGN_IN_ANSWERS, flags = {}, outputIsTerminal = true } = params
    const scripted = createScriptedPrompts(answers)
    const recording = createRecordingClipboard()
    const exitCode = await runGetSyncToken(flags, {
      prompts: scripted.prompts,
      fetchFn: params.fetchFn ?? fetchSigninSuccess("my-sync-token"),
      clipboard: params.clipboard ?? recording.clipboard,
      outputIsTerminal,
    })
    return {
      exitCode,
      scripted,
      output: allOutput(scripted),
      copiedTexts: recording.copiedTexts,
    }
  }

  it.each([
    { label: "at a terminal", outputIsTerminal: true },
    { label: "with redirected output", outputIsTerminal: false },
  ])(
    "copies the token, saying that nothing saves it, without showing it $label",
    async (runCase) => {
      const result = await runWithoutDir({ outputIsTerminal: runCase.outputIsTerminal })

      expect(result.exitCode).toBe(0)
      expect(result.copiedTexts).toEqual(["my-sync-token"])
      expect(result.scripted.successes).toEqual([
        "Your Sync token is on your clipboard. It isn't saved anywhere.\nPaste it before you copy anything else.",
      ])
      expect(result.scripted.outros).toEqual(["Done."])
      expect(result.output).not.toContain("my-sync-token")
    },
  )

  it("shows the token with --show, and copies nothing", async () => {
    const result = await runWithoutDir({ flags: { show: true } })

    expect(result.exitCode).toBe(0)
    expect(result.copiedTexts).toEqual([])
    expect(result.scripted.prints).toEqual(["Nothing copied. Your Sync token:\n  my-sync-token"])
  })

  it("asks before the sign-in when no clipboard program is found, and shows the token after a yes", async () => {
    const result = await runWithoutDir({
      clipboard: noClipboard,
      answers: [true, ...SIGN_IN_ANSWERS],
    })

    expect(result.exitCode).toBe(0)
    expect(result.scripted.confirmCalls).toEqual([{ message: QUESTION, initialValue: false }])
    expect(result.scripted.prints).toEqual(["Nothing copied. Your Sync token:\n  my-sync-token"])
  })

  it("asks for no password after a no", async () => {
    const result = await runWithoutDir({
      clipboard: noClipboard,
      answers: [false],
      fetchFn: fetchNever,
    })

    expect(result.exitCode).toBe(1)
    expect(result.scripted.asked).toEqual([QUESTION])
    expect(result.scripted.errors).toEqual([DECLINED])
  })

  it("asks after the sign-in when the clipboard takes nothing, so the token isn't lost", async () => {
    const result = await runWithoutDir({
      clipboard: failingClipboard,
      answers: [...SIGN_IN_ANSWERS, true],
    })

    expect(result.exitCode).toBe(0)
    expect(result.scripted.asked.at(-1)).toBe(QUESTION)
    expect(result.scripted.prints).toEqual(["Nothing copied. Your Sync token:\n  my-sync-token"])
  })

  it("shows no token when the clipboard takes nothing and the answer is no", async () => {
    const result = await runWithoutDir({
      clipboard: failingClipboard,
      answers: [...SIGN_IN_ANSWERS, false],
    })

    expect(result.exitCode).toBe(1)
    expect(result.scripted.errors).toEqual([DECLINED])
    expect(result.output).not.toContain("my-sync-token")
  })

  it("shows no token when the copy fails with redirected output, where nobody can answer", async () => {
    const result = await runWithoutDir({ clipboard: failingClipboard, outputIsTerminal: false })

    expect(result.exitCode).toBe(1)
    expect(result.scripted.confirmCalls).toEqual([])
    expect(result.scripted.errors).toEqual([
      "Nothing copied: no clipboard here. To see your Sync token, run this in your own terminal:\n" +
        "  npx vault-cortex@latest get-sync-token --show",
    ])
    expect(result.output).not.toContain("my-sync-token")
  })

  it("asks nothing with redirected output and no clipboard, and names --show", async () => {
    const result = await runWithoutDir({
      clipboard: noClipboard,
      outputIsTerminal: false,
      answers: [],
      fetchFn: fetchNever,
    })

    expect(result.exitCode).toBe(1)
    expect(result.scripted.asked).toEqual([])
    expect(result.scripted.errors).toEqual([
      "Nothing copied: no clipboard here. To see your Sync token, run this in your own terminal:\n" +
        "  npx vault-cortex@latest get-sync-token --show",
    ])
  })

  it("refuses --show with redirected output before the sign-in", async () => {
    const result = await runWithoutDir({
      flags: { show: true },
      outputIsTerminal: false,
      answers: [],
      fetchFn: fetchNever,
    })

    expect(result.exitCode).toBe(1)
    expect(result.scripted.errors).toEqual([showNeedsTerminal])
    expect(result.scripted.asked).toEqual([])
  })

  it("exits 1 when token capture fails", async () => {
    const result = await runWithoutDir({ fetchFn: fetchApiError("Invalid email or password") })

    expect(result.exitCode).toBe(1)
    expect(result.scripted.errors).toEqual(["Could not capture the Sync token."])
    expect(result.copiedTexts).toEqual([])
  })
})

describe("runGetSyncToken with --dir", () => {
  it("refuses --show, because the token is saved without being shown", async () => {
    const targetDir = makeTempTargetDir()
    writeFileSync(join(targetDir, ".env"), "MCP_AUTH_TOKEN=abc\nOBSIDIAN_AUTH_TOKEN=\n")
    const scripted = createScriptedPrompts()

    const exitCode = await runGetSyncToken(
      { dir: targetDir, show: true },
      { prompts: scripted.prompts, fetchFn: fetchNever, ...terminalWithoutClipboard },
    )

    expect(exitCode).toBe(1)
    expect(scripted.errors).toEqual([
      "--dir saves the token without showing it, so it can't be used with --show.",
    ])
    expect(scripted.asked).toEqual([])
  })

  it("copies nothing and shows no token, because .env holds it", async () => {
    const targetDir = makeTempTargetDir()
    writeFileSync(join(targetDir, ".env"), "MCP_AUTH_TOKEN=abc\nOBSIDIAN_AUTH_TOKEN=\n")
    const scripted = createScriptedPrompts(["user@example.com", "password"])
    const { clipboard, copiedTexts } = createRecordingClipboard()

    const exitCode = await runGetSyncToken(
      { dir: targetDir },
      {
        prompts: scripted.prompts,
        fetchFn: fetchSigninSuccess("new-sync-token"),
        clipboard,
        outputIsTerminal: true,
      },
    )

    expect(exitCode).toBe(0)
    expect(copiedTexts).toEqual([])
    expect(allOutput(scripted)).not.toContain("new-sync-token")
  })

  it("writes the token to the .env of a relative --dir and prints its absolute start command", async () => {
    const targetDir = makeTempTargetDir()
    writeFileSync(
      join(targetDir, ".env"),
      "MCP_AUTH_TOKEN=abc\nOBSIDIAN_AUTH_TOKEN=old-token\nVAULT_NAME=MyVault\n",
    )
    const scripted = createScriptedPrompts(["user@example.com", "password"])

    const exitCode = await runGetSyncToken(
      { dir: relative(process.cwd(), targetDir) },
      {
        prompts: scripted.prompts,
        fetchFn: fetchSigninSuccess("new-sync-token"),
        ...terminalWithoutClipboard,
      },
    )

    expect(exitCode).toBe(0)
    expect(readFileSync(join(targetDir, ".env"), "utf8")).toBe(
      "MCP_AUTH_TOKEN=abc\nOBSIDIAN_AUTH_TOKEN=new-sync-token\nVAULT_NAME=MyVault\n",
    )
    expect(scripted.logs).toEqual([
      `Sync token written to ${join(targetDir, ".env")}\n\n` +
        `Start the server:\n  npx vault-cortex@latest start --dir '${targetDir}'`,
    ])
  })

  it("gives Compose's start first in a folder that holds a Compose file, as the remote guide's does", async () => {
    const targetDir = makeTempTargetDir()
    writeFileSync(join(targetDir, ".env"), "MCP_AUTH_TOKEN=abc\nOBSIDIAN_AUTH_TOKEN=\n")
    writeFileSync(join(targetDir, "docker-compose.yml"), "services: {}\n")
    const scripted = createScriptedPrompts(["user@example.com", "password"])

    const exitCode = await runGetSyncToken(
      { dir: targetDir },
      {
        prompts: scripted.prompts,
        fetchFn: fetchSigninSuccess("new-sync-token"),
        ...terminalWithoutClipboard,
      },
    )

    expect(exitCode).toBe(0)
    expect(scripted.logs).toEqual([
      `Sync token written to ${join(targetDir, ".env")}\n\n` +
        "When .env has all its values, start the server:\n" +
        "  Compose install: docker compose up -d, with your Compose files and options\n" +
        `  CLI install:     npx vault-cortex@latest start --dir '${targetDir}'`,
    ])
  })

  it("exits 1 when --dir .env is deleted during the sign-in", async () => {
    const targetDir = makeTempTargetDir()
    const envPath = join(targetDir, ".env")
    writeFileSync(envPath, "MCP_AUTH_TOKEN=abc\nOBSIDIAN_AUTH_TOKEN=old-token\n")
    const signIn = fetchSigninSuccess("new-sync-token")
    const deleteEnvThenSignIn: typeof fetch = async (...fetchArgs) => {
      unlinkSync(envPath)
      return signIn(...fetchArgs)
    }
    const scripted = createScriptedPrompts(["user@example.com", "password"])

    const exitCode = await runGetSyncToken(
      { dir: targetDir },
      { prompts: scripted.prompts, fetchFn: deleteEnvThenSignIn, ...terminalWithoutClipboard },
    )

    expect(exitCode).toBe(1)
    expect(scripted.errors).toEqual([noEnvFoundMessage(dirname(envPath))])
    expect(existsSync(envPath)).toBe(false)
  })

  it("exits 1 before the sign-in when --dir holds a local install", async () => {
    const targetDir = makeTempTargetDir()
    writeFileSync(join(targetDir, ".env"), "MCP_AUTH_TOKEN=abc\n")
    const scripted = createScriptedPrompts(["user@example.com", "password"])

    const exitCode = await runGetSyncToken(
      { dir: targetDir },
      {
        prompts: scripted.prompts,
        fetchFn: fetchSigninSuccess("new-sync-token"),
        ...terminalWithoutClipboard,
      },
    )

    expect(exitCode).toBe(1)
    expect(scripted.errors).toEqual([
      `Could not patch ${join(targetDir, ".env")} — it holds a local install, which has no ` +
        "OBSIDIAN_AUTH_TOKEN line. --dir writes the token into a remote install's .env.",
    ])
    expect(scripted.asked).toEqual([])
    expect(readFileSync(join(targetDir, ".env"), "utf8")).toBe("MCP_AUTH_TOKEN=abc\n")
  })

  it("exits 1 before the sign-in when the --dir path holds a control character", async () => {
    const targetDir = join(makeTempTargetDir(), "notes\r")
    mkdirSync(targetDir)
    const remoteEnv = "MCP_AUTH_TOKEN=abc\nOBSIDIAN_AUTH_TOKEN=old-token\nVAULT_NAME=MyVault\n"
    writeFileSync(join(targetDir, ".env"), remoteEnv)
    const scripted = createScriptedPrompts(["user@example.com", "password"])

    const exitCode = await runGetSyncToken(
      { dir: targetDir },
      {
        prompts: scripted.prompts,
        fetchFn: fetchSigninSuccess("new-sync-token"),
        ...terminalWithoutClipboard,
      },
    )

    expect(exitCode).toBe(1)
    expect(scripted.errors).toEqual([
      "The install folder's path contains a control character, which a terminal cannot show. Choose another folder with --dir.",
    ])
    expect(scripted.asked).toEqual([])
    expect(readFileSync(join(targetDir, ".env"), "utf8")).toBe(remoteEnv)
  })

  it("exits 1 before the sign-in when every user can change the --dir folder", async () => {
    const targetDir = makeTempTargetDir()
    const remoteEnv = "MCP_AUTH_TOKEN=abc\nOBSIDIAN_AUTH_TOKEN=old-token\n"
    writeFileSync(join(targetDir, ".env"), remoteEnv)
    chmodSync(targetDir, 0o777)
    const scripted = createScriptedPrompts(["user@example.com", "password"])

    const exitCode = await runGetSyncToken(
      { dir: targetDir },
      {
        prompts: scripted.prompts,
        fetchFn: fetchSigninSuccess("new-sync-token"),
        ...terminalWithoutClipboard,
      },
    )

    expect(exitCode).toBe(1)
    expect(scripted.errors).toEqual([
      `Every user on this machine can change ${targetDir}, so the CLI won't use it. Remove other users' write permission from it, or choose another folder with --dir.`,
    ])
    expect(scripted.asked).toEqual([])
    expect(readFileSync(join(targetDir, ".env"), "utf8")).toBe(remoteEnv)
  })

  it("exits 1 before the sign-in when --dir names a file", async () => {
    const filePath = join(makeTempTargetDir(), "notes.md")
    writeFileSync(filePath, "# notes\n")
    const scripted = createScriptedPrompts(["user@example.com", "password"])

    const exitCode = await runGetSyncToken(
      { dir: filePath },
      {
        prompts: scripted.prompts,
        fetchFn: fetchSigninSuccess("new-sync-token"),
        ...terminalWithoutClipboard,
      },
    )

    expect(exitCode).toBe(1)
    expect(scripted.errors).toEqual([
      `${filePath} is a file, not a folder. Choose a folder with --dir.`,
    ])
    expect(scripted.asked).toEqual([])
  })

  it("exits 1 before the sign-in when --dir .env does not exist", async () => {
    const targetDir = join(makeTempTargetDir(), "nonexistent")
    const scripted = createScriptedPrompts(["user@example.com", "password"])

    const exitCode = await runGetSyncToken(
      { dir: targetDir },
      {
        prompts: scripted.prompts,
        fetchFn: fetchSigninSuccess("new-sync-token"),
        ...terminalWithoutClipboard,
      },
    )

    expect(exitCode).toBe(1)
    expect(scripted.errors).toEqual([noEnvFoundMessage(targetDir)])
    expect(scripted.asked).toEqual([])
  })
})

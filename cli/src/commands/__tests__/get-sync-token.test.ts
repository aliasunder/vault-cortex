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

import { runGetSyncToken } from "../get-sync-token.js"
import {
  allOutput,
  createScriptedPrompts,
  noEnvFoundMessage,
  fetchApiError,
  fetchSigninSuccess,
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

describe("runGetSyncToken subcommand", () => {
  it("shows a person the token when --dir is not set", async () => {
    const scripted = createScriptedPrompts(["user@example.com", "password"])

    const exitCode = await runGetSyncToken(
      {},
      {
        prompts: scripted.prompts,
        fetchFn: fetchSigninSuccess("my-sync-token"),
        hiddenSecretReason: undefined,
      },
    )

    expect(exitCode).toBe(0)
    expect(scripted.logs).toEqual([])
    expect(scripted.prints).toEqual(["Your Sync token (OBSIDIAN_AUTH_TOKEN):\n  my-sync-token"])
  })

  it("refuses an agent before the sign-in, because the token is saved nowhere, and gives both ways to get it", async () => {
    const scripted = createScriptedPrompts(["user@example.com", "password"])

    const exitCode = await runGetSyncToken(
      {},
      {
        prompts: scripted.prompts,
        fetchFn: fetchSigninSuccess("my-sync-token"),
        hiddenSecretReason: { kind: "agent", variable: "GEMINI_CLI" },
      },
    )

    expect(exitCode).toBe(1)
    expect(scripted.errors).toEqual([
      "The Sync token isn't shown here, because an AI agent ran this command (GEMINI_CLI is set).\n" +
        "A person can run this in a terminal window:\n" +
        "  npx vault-cortex@latest get-sync-token\n" +
        "To save the token in a .env without showing it, add --dir with that file's folder.",
    ])
    expect(scripted.asked).toEqual([])
    expect(scripted.prints).toEqual([])
  })

  it("saves the token with --dir for an agent too, without showing it", async () => {
    const targetDir = makeTempTargetDir()
    writeFileSync(join(targetDir, ".env"), "MCP_AUTH_TOKEN=abc\nOBSIDIAN_AUTH_TOKEN=\n")
    const scripted = createScriptedPrompts(["user@example.com", "password"])

    const exitCode = await runGetSyncToken(
      { dir: targetDir },
      {
        prompts: scripted.prompts,
        fetchFn: fetchSigninSuccess("my-sync-token"),
        hiddenSecretReason: { kind: "agent", variable: "GEMINI_CLI" },
      },
    )

    expect(exitCode).toBe(0)
    expect(readFileSync(join(targetDir, ".env"), "utf8")).toBe(
      "MCP_AUTH_TOKEN=abc\nOBSIDIAN_AUTH_TOKEN=my-sync-token\n",
    )
    expect(allOutput(scripted)).not.toContain("my-sync-token")
  })

  it("exits 1 when token capture fails", async () => {
    const scripted = createScriptedPrompts(["user@example.com", "wrong-password"])

    const exitCode = await runGetSyncToken(
      {},
      {
        prompts: scripted.prompts,
        fetchFn: fetchApiError("Invalid email or password"),
        hiddenSecretReason: undefined,
      },
    )

    expect(exitCode).toBe(1)
    expect(scripted.errors).toEqual(["Could not capture the Sync token."])
  })

  it("exits 1 and leaves the --dir .env as it was when token capture fails", async () => {
    const targetDir = makeTempTargetDir()
    const remoteEnv = "MCP_AUTH_TOKEN=abc\nOBSIDIAN_AUTH_TOKEN=old-token\n"
    writeFileSync(join(targetDir, ".env"), remoteEnv)
    const scripted = createScriptedPrompts(["user@example.com", "wrong-password"])

    const exitCode = await runGetSyncToken(
      { dir: targetDir },
      {
        prompts: scripted.prompts,
        fetchFn: fetchApiError("Invalid email or password"),
        hiddenSecretReason: undefined,
      },
    )

    expect(exitCode).toBe(1)
    expect(scripted.errors).toEqual(["Could not capture the Sync token."])
    expect(scripted.logs).toEqual([])
    expect(readFileSync(join(targetDir, ".env"), "utf8")).toBe(remoteEnv)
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
        hiddenSecretReason: undefined,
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
        hiddenSecretReason: undefined,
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
      { prompts: scripted.prompts, fetchFn: deleteEnvThenSignIn, hiddenSecretReason: undefined },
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
        hiddenSecretReason: undefined,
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
        hiddenSecretReason: undefined,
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
        hiddenSecretReason: undefined,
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
        hiddenSecretReason: undefined,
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
        hiddenSecretReason: undefined,
      },
    )

    expect(exitCode).toBe(1)
    expect(scripted.errors).toEqual([noEnvFoundMessage(targetDir)])
    expect(scripted.asked).toEqual([])
  })
})

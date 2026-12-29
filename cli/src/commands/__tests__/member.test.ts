import { appendFileSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { describe, expect, it, onTestFinished, vi } from "vitest"

import {
  runMemberAdd,
  runMemberGetSecret,
  runMemberList,
  runMemberRemove,
  type MemberAddFlags,
  type MemberGetSecretFlags,
} from "../member.js"
import { runStart } from "../lifecycle.js"
import type { Clipboard } from "../../adapters/clipboard.js"
import { envFile } from "../../adapters/env-file.js"
import {
  LOCAL_IMAGE,
  REMOTE_IMAGE,
  type ComposeProjectLookup,
  type DockerRunner,
  type InspectedMount,
  type InstallContainer,
  type InstallContainerLookup,
} from "../../adapters/docker.js"
import { buildDaemonUnavailableMessage, buildSetupModeMessage } from "../../rules/messages.js"
import {
  allOutput,
  createRecordingClipboard,
  createRecordingDocker,
  createScriptedPrompts,
  failingClipboard,
  fetchNever,
  fetchOk,
  noClipboard,
  noEnvFoundMessage,
  runOnFakeTimers,
  showNeedsTerminal,
  type ScriptedAnswer,
} from "../../__tests__/command-stubs.js"

// The port check listens on the host; these tests treat every port as free.
vi.mock("../../adapters/host-port.js", () => ({ hostPort: { isInUse: vi.fn(async () => false) } }))

// Made-up 64-character values: the secret `member add` generates in these tests,
// two members' secrets, and the owner's token.
const NEW_SECRET = "c".repeat(64)
const SECRET_A = "a".repeat(64)
const SECRET_B = "b".repeat(64)
const AUTH_TOKEN = "f".repeat(64)

vi.mock("../../adapters/token.js", () => ({ generateToken: () => "c".repeat(64) }))

// A restart refuses a VAULT_PATH that names no folder, so the fixtures point
// at a folder that always exists. The stub Docker never writes to it.
const FIXTURE_VAULT_PATH = tmpdir()

/** A local .env as init writes it, with the commented MEMBER_SECRETS template line. */
const localEnv = (memberLine = "# MEMBER_SECRETS=alex:<secret>,sam:<secret>"): string => {
  return (
    `MCP_AUTH_TOKEN=${AUTH_TOKEN}\nVAULT_PATH=${FIXTURE_VAULT_PATH}\n` +
    `PUBLIC_URL=http://localhost:8000\nPORT=8000\n${memberLine}\n`
  )
}

/**
 * A remote .env as init writes it: OBSIDIAN_AUTH_TOKEN makes the CLI read it
 * as remote, and it has no VAULT_PATH.
 */
const remoteEnv = (
  publicUrl: string,
  memberLine = "# MEMBER_SECRETS=alex:<secret>,sam:<secret>",
): string => {
  return (
    `MCP_AUTH_TOKEN=${AUTH_TOKEN}\nOBSIDIAN_AUTH_TOKEN=sync-token\nVAULT_NAME=MyVault\n` +
    `PUBLIC_URL=${publicUrl}\nPORT=8000\n${memberLine}\n`
  )
}

/** A temp install folder holding `envContent` as its .env, removed when the test ends. */
const makeInstall = (envContent: string): { targetDir: string; envFilePath: string } => {
  const targetDir = mkdtempSync(join(tmpdir(), "vault-cli-member-"))
  onTestFinished(() => {
    rmSync(targetDir, { recursive: true, force: true })
  })
  const envFilePath = join(targetDir, ".env")
  writeFileSync(envFilePath, envContent)
  return { targetDir, envFilePath }
}

/**
 * The install's container as the lookup reads it: a running container of the
 * local image, with no folder label and the mounts the CLI gives a local install.
 */
const installContainer = (overrides: Partial<InstallContainer> = {}): InstallContainer => {
  return {
    id: "vault-cortex",
    name: "vault-cortex",
    image: LOCAL_IMAGE,
    state: "running",
    hostPort: 8000,
    installFolder: undefined,
    mounts: [
      { type: "bind", name: "", destination: "/vault" },
      { type: "volume", name: "vault-cortex_mcp_data", destination: "/data" },
    ],
    ...overrides,
  }
}

const runningCli: InstallContainerLookup = { kind: "found", container: installContainer() }

const exitedCli: InstallContainerLookup = {
  kind: "found",
  container: installContainer({ state: "stopped" }),
}

/** The three named volumes the CLI mounts for a remote install named vault-cortex. */
const CLI_REMOTE_MOUNTS: ReadonlyArray<InspectedMount> = [
  { type: "volume", name: "vault-cortex_vault_data", destination: "/vault" },
  { type: "volume", name: "vault-cortex_mcp_data", destination: "/data" },
  { type: "volume", name: "vault-cortex_obsidian_config", destination: "/home/obsidian/.config" },
]

/** A running remote install, the only kind whose server can come up in setup mode, on the CLI's three volumes. */
const runningRemote: InstallContainerLookup = {
  kind: "found",
  container: installContainer({ image: REMOTE_IMAGE, mounts: [...CLI_REMOTE_MOUNTS] }),
}

/** The anonymous volumes Docker creates from the remote image's `VOLUME` paths when a run mounts nothing there. */
const ANONYMOUS_REMOTE_VOLUMES: ReadonlyArray<InspectedMount> = [
  { type: "volume", name: "1".repeat(64), destination: "/vault" },
  { type: "volume", name: "2".repeat(64), destination: "/data" },
  { type: "volume", name: "3".repeat(64), destination: "/home/obsidian/.config" },
]

/** A running container of the remote image with these mounts. */
const remoteContainerWith = (mounts: ReadonlyArray<InspectedMount>): InstallContainerLookup => {
  return {
    kind: "found",
    container: installContainer({ image: REMOTE_IMAGE, mounts: [...mounts] }),
  }
}

/** The refusal of a member change on a remote install's container that doesn't keep its data on the CLI's volumes. */
const remoteOtherStorageRefusal = (targetDir: string): string => {
  return (
    'The container named "vault-cortex" keeps its data somewhere other than the volumes the CLI uses. Re-creating it on those volumes would start the server without that data. ' +
    "The server was not changed.\n" +
    `To start or restart it as it is, use docker start or docker restart. To change a setting or a member, edit ${targetDir}/.env yourself; to apply that or a new image, remove the container and create it again with the command you first used.\n` +
    "Setup guide: https://github.com/aliasunder/vault-cortex/blob/main/deploy/remote/README.md"
  )
}

/** The same refusal for a local install, whose vault is a host folder. */
const localOtherStorageRefusal = (targetDir: string): string => {
  return (
    'The container named "vault-cortex" keeps its data somewhere other than the volumes the CLI uses. Re-creating it on those volumes would start the server without that data. ' +
    "The server was not changed.\n" +
    `To start or restart it as it is, use docker start or docker restart. To change a setting or a member, edit ${targetDir}/.env yourself; to apply that or a new image, remove the container and create it again with the command you first used.\n` +
    "Setup guide: https://github.com/aliasunder/vault-cortex/blob/main/deploy/local/README.md"
  )
}

/**
 * Containers a member change refuses to re-create, each with the .env the
 * folder holds and the refusal: every layout keeps its data off the CLI's
 * named volumes for the install.
 */
const OTHER_STORAGE_CASES = [
  {
    label: "the remote guide's single-volume docker run command, at /persist",
    envContent: remoteEnv("https://vault.example.com", `MEMBER_SECRETS=alex:${SECRET_A}`),
    lookup: remoteContainerWith([
      { type: "volume", name: "vault-cortex_storage", destination: "/persist" },
      ...ANONYMOUS_REMOTE_VOLUMES,
    ]),
    refusal: remoteOtherStorageRefusal,
  },
  {
    label: "a single volume mounted at another path",
    envContent: remoteEnv("https://vault.example.com", `MEMBER_SECRETS=alex:${SECRET_A}`),
    lookup: remoteContainerWith([
      { type: "volume", name: "vault-cortex_storage", destination: "/storage" },
      ...ANONYMOUS_REMOTE_VOLUMES,
    ]),
    refusal: remoteOtherStorageRefusal,
  },
  {
    label: "a host folder at /persist",
    envContent: remoteEnv("https://vault.example.com", `MEMBER_SECRETS=alex:${SECRET_A}`),
    lookup: remoteContainerWith([
      { type: "bind", name: "", destination: "/persist" },
      ...ANONYMOUS_REMOTE_VOLUMES,
    ]),
    refusal: remoteOtherStorageRefusal,
  },
  {
    label: "volumes named without the install's name",
    envContent: remoteEnv("https://vault.example.com", `MEMBER_SECRETS=alex:${SECRET_A}`),
    lookup: remoteContainerWith([
      { type: "volume", name: "vault_data", destination: "/vault" },
      { type: "volume", name: "mcp_data", destination: "/data" },
      { type: "volume", name: "obsidian_config", destination: "/home/obsidian/.config" },
    ]),
    refusal: remoteOtherStorageRefusal,
  },
  {
    label: "the install's volumes with one mounted at another path",
    envContent: remoteEnv("https://vault.example.com", `MEMBER_SECRETS=alex:${SECRET_A}`),
    lookup: remoteContainerWith([
      { type: "volume", name: "vault-cortex_vault_data", destination: "/vault" },
      { type: "volume", name: "vault-cortex_mcp_data", destination: "/data" },
      { type: "volume", name: "vault-cortex_obsidian_config", destination: "/obsidian-config" },
      { type: "volume", name: "3".repeat(64), destination: "/home/obsidian/.config" },
    ]),
    refusal: remoteOtherStorageRefusal,
  },
  {
    label: "no mounts Docker's answer could be read for",
    envContent: remoteEnv("https://vault.example.com", `MEMBER_SECRETS=alex:${SECRET_A}`),
    lookup: remoteContainerWith([]),
    refusal: remoteOtherStorageRefusal,
  },
  {
    label: "the CLI's local layout under a remote .env",
    envContent: remoteEnv("https://vault.example.com", `MEMBER_SECRETS=alex:${SECRET_A}`),
    lookup: runningCli,
    refusal: remoteOtherStorageRefusal,
  },
  {
    label: "a host folder at /data on a local install",
    envContent: localEnv(`MEMBER_SECRETS=alex:${SECRET_A}`),
    lookup: {
      kind: "found",
      container: installContainer({
        mounts: [
          { type: "bind", name: "", destination: "/vault" },
          { type: "bind", name: "", destination: "/data" },
        ],
      }),
    },
    refusal: localOtherStorageRefusal,
  },
] satisfies ReadonlyArray<{
  label: string
  envContent: string
  lookup: InstallContainerLookup
  refusal: (targetDir: string) => string
}>

/**
 * A recording Docker whose install-container lookups answer in order (the
 * last answer repeats), with the creation time given for the server image.
 */
const createMemberDocker = (params: {
  lookups: ReadonlyArray<InstallContainerLookup>
  imageCreatedAt?: string
  composeLookup?: ComposeProjectLookup
  overrides?: Partial<DockerRunner>
}) => {
  const recording = createRecordingDocker()
  const remainingLookups = [...params.lookups]
  const docker: DockerRunner = {
    ...recording.docker,
    lookUpInstallContainer: (instanceName) => {
      recording.calls.push(`lookup:${instanceName}`)
      const lookup = remainingLookups.length > 1 ? remainingLookups.shift() : remainingLookups[0]

      if (!lookup) throw new Error("createMemberDocker needs at least one lookup")
      return lookup
    },
    imageCreatedAt: () => params.imageCreatedAt,
    lookUpComposeProjectReading: (installDir) => {
      recording.calls.push(`compose-lookup:${installDir}`)
      return params.composeLookup ?? "none"
    },
    ...params.overrides,
  }
  return { docker, calls: recording.calls }
}

/** A Docker that does not answer, recording any call a command still makes. */
const createUnansweredDocker = () => {
  return createMemberDocker({
    lookups: [{ kind: "unknown" }],
    overrides: { daemonStatus: () => "not-running" },
  })
}

/** Puts a Compose file in an install folder, as the setup guides' Compose layout has. */
const addComposeFile = (targetDir: string): void => {
  writeFileSync(join(targetDir, "compose.yaml"), "services: {}\n")
}

/** What `member add` says after a copy: the address to send second, and the command for another copy. */
const secretCopied = (params: { name?: string; targetDir: string; address?: string }): string => {
  const { name = "alex", targetDir, address = "http://localhost:8000/mcp" } = params
  return (
    `${name}'s secret is on your clipboard.\n` +
    `Send it to ${name} first, then this address: ${address}\n` +
    "To copy the secret again:\n" +
    `  npx vault-cortex@latest member get-secret '${name}' --dir '${targetDir}'`
  )
}

/** What `member add` says when the member is saved and the server doesn't run with them yet. */
const savedNotReady = (params: {
  targetDir: string
  reason: string
  fix: string
  /** The command that applies the change, such as "restart --dir '/srv/vc'", or none. */
  fixCommand?: string
  clipboardFound?: boolean
}): string => {
  const { targetDir, reason, fix, fixCommand, clipboardFound = true } = params
  const fixLines = fixCommand ? `${fix}:\n  npx vault-cortex@latest ${fixCommand}` : `${fix}.`
  const getSecretCommand = `npx vault-cortex@latest member get-secret 'alex' --dir '${targetDir}'`
  const getSecretStep = clipboardFound
    ? `Then copy alex's secret:\n  ${getSecretCommand}`
    : `Then, to see alex's secret, run this in your own terminal:\n  ${getSecretCommand} --show`
  return `alex is saved. Nothing copied: ${reason}.\n${fixLines}\n${getSecretStep}`
}

/** The outcome of a restart that failed, with what is known of the old server. */
const restartFailed = (targetDir: string, reason = "the restart failed"): string => {
  return savedNotReady({
    targetDir,
    reason,
    fix: "Fix the problem above and restart",
    fixCommand: `restart --dir '${targetDir}'`,
  })
}

const OLD_SERVER_RUNS = "the restart failed, so the server still runs without them"

/** What `member add` tells the owner to do with the entry on a Compose install. */
const composeSteps = (params: {
  shownName?: string
  /** The name as the command quotes it, or its placeholder. */
  nameArgument?: string
  targetDir: string
  /** Only the folder's Compose file said Compose, which adds the CLI's start. */
  onlyComposeFile?: boolean
  clipboardFound?: boolean
}): string => {
  const {
    shownName = "alex",
    nameArgument = "'alex'",
    targetDir,
    onlyComposeFile = false,
    clipboardFound = true,
  } = params
  const getSecretCommand = `npx vault-cortex@latest member get-secret ${nameArgument} --dir '${targetDir}'`
  const getSecretStep = clipboardFound
    ? `Then copy ${shownName}'s secret:\n  ${getSecretCommand}`
    : `Then, to see ${shownName}'s secret, run this in your own terminal:\n  ${getSecretCommand} --show`
  const cliStart = onlyComposeFile
    ? "\nIf you run this install with the CLI instead (its folder holds a Compose file), start it, then run this command again:\n" +
      `  npx vault-cortex@latest start --dir '${targetDir}'`
    : ""
  return (
    "Add it to MEMBER_SECRETS in the .env your Compose project reads, after a comma if others are listed. Then apply it, with the Compose files and options you started it with:\n" +
    "  docker compose up -d\n" +
    getSecretStep +
    cliStart
  )
}

/** The lines the canonical-form refusal adds when no container holds the install's name. */
const noContainerRemedy = (targetDir: string): string => {
  return (
    "If you run this install with the CLI, start it, then run the command again:\n" +
    `  npx vault-cortex@latest start --dir '${targetDir}'\n` +
    "If Docker Compose runs it, edit MEMBER_SECRETS by hand, as its setup guide shows:\n" +
    "  https://github.com/aliasunder/vault-cortex/blob/main/deploy/local/README.md#sharing-a-vault-with-several-people"
  )
}

const countOccurrences = (text: string, part: string): number => text.split(part).length - 1

/** The start lines both ways to start print, for an install of `mode` in `targetDir`. */
const startWaysLines = (targetDir: string, mode: "local" | "remote" = "local"): string => {
  return (
    `  CLI install:     npx vault-cortex@latest start --dir '${targetDir}'\n` +
    `  Compose install: docker compose up -d in its folder, as its setup guide shows: https://github.com/aliasunder/vault-cortex/blob/main/deploy/${mode}/README.md#restart`
  )
}

/** The line another writer saves to .env while the command runs. */
const OTHER_WRITER_LINE = "TZ=UTC\n"

/**
 * Saves a line to .env right after the command's first read, the one it
 * starts from, as another writer would. The real compare before the write
 * then finds the change, so the command writes nothing.
 */
const changeEnvAfterFirstRead = (): void => {
  const realRead = envFile.read
  vi.spyOn(envFile, "read").mockImplementationOnce((envFilePath) => {
    const envContent = realRead(envFilePath)
    appendFileSync(envFilePath, OTHER_WRITER_LINE)
    return envContent
  })
  onTestFinished(() => {
    vi.restoreAllMocks()
  })
}

/** A .env line whose quotes start strips before docker run, so a start that reaches that step rewrites .env. */
const QUOTED_LINE = 'VAULT_NAME="My Vault"'

/** A health check answering as a server in setup mode does. */
const fetchSetup: typeof fetch = async () => {
  return new Response(JSON.stringify({ ok: true, mode: "setup" }), { status: 200 })
}

const LOOPBACK_NOTE =
  "http://localhost:8000/mcp works only on this computer. For another computer, give the server an https address:\n" +
  "  https://github.com/aliasunder/vault-cortex/blob/main/deploy/local/README.md#sharing-a-vault-with-several-people"

/** The warning start prints when the new container keeps exiting, naming the restart command for `targetDir`. */
const restartLoopWarning = (targetDir: string): string => {
  return (
    "The container keeps exiting. If the lines above name a setting, fix it in .env,\n" +
    "then apply it with:\n" +
    `  npx vault-cortex@latest restart --dir '${targetDir}'`
  )
}

/** A running Compose container under the install's name, as the lookup reads it. */
const runningCompose = (image = LOCAL_IMAGE): InstallContainerLookup => {
  return {
    kind: "found",
    container: installContainer({
      image,
      installFolder: { managedBy: "compose", path: "/srv/vault-cortex" },
    }),
  }
}

/**
 * Runs `member add` on a terminal with a working clipboard, and returns what it
 * printed and copied, and the .env it left.
 */
const runAdd = async (params: {
  envContent?: string
  docker: DockerRunner
  name?: string
  flags?: MemberAddFlags
  answers?: ScriptedAnswer[]
  clipboard?: Clipboard
  outputIsTerminal?: boolean
  withComposeFile?: boolean
  fetchFn?: typeof fetch
}) => {
  const { envContent = localEnv(), docker, name = "alex", flags, answers } = params
  const { outputIsTerminal = true, fetchFn = fetchNever } = params
  const { targetDir, envFilePath } = makeInstall(envContent)

  if (params.withComposeFile) addComposeFile(targetDir)
  const scripted = createScriptedPrompts(answers)
  const recording = createRecordingClipboard()
  const exitCode = await runMemberAdd(
    name,
    { dir: targetDir, ...flags },
    {
      prompts: scripted.prompts,
      docker,
      fetchFn,
      clipboard: params.clipboard ?? recording.clipboard,
      outputIsTerminal,
    },
  )
  const envContentAfter = readFileSync(envFilePath, "utf8")
  return {
    exitCode,
    targetDir,
    scripted,
    copiedTexts: recording.copiedTexts,
    envUnchanged: envContentAfter === envContent,
    envContent: envContentAfter,
  }
}

describe("runMemberAdd on a running install", () => {
  it("writes the entry over the template line, re-creates the container and then copies the secret", async () => {
    const { docker, calls } = createMemberDocker({ lookups: [runningCli] })
    const { clipboard, copiedTexts } = createRecordingClipboard()
    // Records the copy in Docker's call log, so the log shows that the restart came first.
    const clipboardInCallLog: Clipboard = {
      ...clipboard,
      write: (text) => {
        calls.push("copy")
        return clipboard.write(text)
      },
    }

    const added = await runAdd({ docker, fetchFn: fetchOk, clipboard: clipboardInCallLog })

    expect(added.exitCode).toBe(0)
    expect(added.envContent).toBe(localEnv(`MEMBER_SECRETS=alex:${NEW_SECRET}`))
    expect(calls).toEqual(["lookup:vault-cortex", "rm:vault-cortex", "run:vault-cortex", "copy"])
    expect(copiedTexts).toEqual([NEW_SECRET])
    expect(added.scripted.successes).toEqual([secretCopied({ targetDir: added.targetDir })])
    expect(added.scripted.warnings).toEqual([LOOPBACK_NOTE])
    expect(added.scripted.logs).toEqual(["Starting container..."])
    expect(added.scripted.outros).toEqual(["Member added."])
    expect(allOutput(added.scripted)).not.toContain(NEW_SECRET)
  })

  it.each([
    {
      label: "when its output is not a terminal, as an agent runs it",
      outputIsTerminal: false,
      text: "Nothing copied: not a terminal. To copy alex's secret:",
      showFlag: "",
    },
    {
      label: "with redirected output and no clipboard program, where a copy command would fail",
      outputIsTerminal: false,
      clipboard: noClipboard,
      text: "Nothing copied: no clipboard here. To see alex's secret, run this in your own terminal:",
      showFlag: " --show",
    },
    {
      label: "with --no-clipboard",
      flags: { clipboard: false },
      text: "Nothing copied. To copy alex's secret:",
      showFlag: "",
    },
    {
      label: "when no clipboard takes it and the answer is no",
      clipboard: failingClipboard,
      answers: [false],
      text: "Nothing copied or shown. To see alex's secret, run this in your own terminal:",
      showFlag: " --show",
    },
  ])("copies and shows nothing $label, and says how to get the secret", async (addCase) => {
    const { outputIsTerminal, flags, clipboard, answers, text, showFlag } = addCase
    const { docker } = createMemberDocker({ lookups: [runningCli] })

    const added = await runAdd({
      docker,
      fetchFn: fetchOk,
      outputIsTerminal,
      flags,
      clipboard,
      answers,
    })

    expect(added.exitCode).toBe(0)
    expect(added.copiedTexts).toEqual([])
    expect(added.scripted.successes).toEqual([])
    expect(added.scripted.warnings).toEqual([])
    expect(added.scripted.logs).toEqual([
      "Starting container...",
      `${text}\n  npx vault-cortex@latest member get-secret 'alex' --dir '${added.targetDir}'${showFlag}`,
    ])
    expect(added.scripted.outros).toEqual(["Member added."])
    expect(allOutput(added.scripted)).not.toContain(NEW_SECRET)
  })

  it.each([
    { label: "no clipboard program is found", clipboard: noClipboard },
    { label: "the clipboard program takes nothing", clipboard: failingClipboard },
  ])(
    "asks after the restart when $label, and shows the secret after a yes",
    async ({ clipboard }) => {
      const { docker, calls } = createMemberDocker({ lookups: [runningCli] })

      const added = await runAdd({ docker, fetchFn: fetchOk, clipboard, answers: [true] })

      expect(added.exitCode).toBe(0)
      expect(calls).toEqual(["lookup:vault-cortex", "rm:vault-cortex", "run:vault-cortex"])
      expect(added.scripted.confirmCalls).toEqual([
        {
          message: "alex is saved. No clipboard here. Show alex's secret on this screen?",
          initialValue: false,
        },
      ])
      expect(added.scripted.prints).toEqual([
        `Nothing copied. alex's secret:\n  ${NEW_SECRET}\nSend it to alex with this address: http://localhost:8000/mcp`,
      ])
      expect(added.scripted.warnings).toEqual([LOOPBACK_NOTE])
      expect(added.scripted.outros).toEqual(["Member added."])
    },
  )

  it("shows the secret once with --show, and copies nothing", async () => {
    const { docker } = createMemberDocker({ lookups: [runningCli] })

    const added = await runAdd({ docker, fetchFn: fetchOk, flags: { show: true } })

    expect(added.exitCode).toBe(0)
    expect(added.copiedTexts).toEqual([])
    expect(added.scripted.prints).toEqual([
      `Nothing copied. alex's secret:\n  ${NEW_SECRET}\nSend it to alex with this address: http://localhost:8000/mcp`,
    ])
    expect(added.scripted.logs).toEqual(["Starting container..."])
    expect(countOccurrences(allOutput(added.scripted), NEW_SECRET)).toBe(1)
  })

  it("refuses --show with redirected output before it writes or restarts anything", async () => {
    const { docker, calls } = createMemberDocker({ lookups: [runningCli] })

    const added = await runAdd({ docker, flags: { show: true }, outputIsTerminal: false })

    expect(added.exitCode).toBe(1)
    expect(added.scripted.errors).toEqual([showNeedsTerminal])
    expect(added.envUnchanged).toBe(true)
    expect(calls).toEqual([])
  })

  it("appends the line to a .env that has none", async () => {
    const { docker } = createMemberDocker({ lookups: [runningCli] })

    const added = await runAdd({ envContent: localEnv("TZ=UTC"), docker, fetchFn: fetchOk })

    expect(added.envContent).toBe(`${localEnv("TZ=UTC")}\nMEMBER_SECRETS=alex:${NEW_SECRET}\n`)
  })

  it("keeps the members already listed and adds a name with a space and accents", async () => {
    const { docker } = createMemberDocker({ lookups: [runningCli] })

    const added = await runAdd({
      envContent: localEnv(`MEMBER_SECRETS=sam:${SECRET_B}`),
      docker,
      name: "  María García ",
      fetchFn: fetchOk,
    })

    expect(added.exitCode).toBe(0)
    expect(added.envContent).toBe(
      localEnv(`MEMBER_SECRETS=sam:${SECRET_B},María García:${NEW_SECRET}`),
    )
    expect(added.copiedTexts).toEqual([NEW_SECRET])
    expect(added.scripted.successes).toEqual([
      secretCopied({ name: "María García", targetDir: added.targetDir }),
    ])
  })

  it("copies nothing while a remote server waits at its Obsidian Sync sign-in page", async () => {
    const { docker } = createMemberDocker({ lookups: [runningRemote] })

    const added = await runAdd({
      envContent: remoteEnv("https://vault.example.com"),
      docker,
      fetchFn: fetchSetup,
    })

    const { targetDir } = added
    expect(added.exitCode).toBe(0)
    expect(added.copiedTexts).toEqual([])
    expect(added.scripted.warnings).toEqual([
      buildSetupModeMessage({ publicUrl: "https://vault.example.com", targetDir }),
    ])
    expect(added.scripted.logs).toEqual([
      "Starting container...",
      savedNotReady({
        targetDir,
        reason: "the server waits for your Obsidian sign-in",
        fix: "Sign in",
      }),
    ])
    expect(added.scripted.outros).toEqual(["Member added."])
  })

  it("reads the age of the mode's server image and goes on when it is new enough", async () => {
    const imageCreatedAt = vi.fn(() => "2026-12-11T20:04:31.123456789Z")
    const { docker, calls } = createMemberDocker({
      lookups: [runningCli],
      overrides: { imageCreatedAt },
    })

    const added = await runAdd({ docker, fetchFn: fetchOk })

    expect(added.exitCode).toBe(0)
    expect(imageCreatedAt).toHaveBeenCalledTimes(1)
    expect(imageCreatedAt).toHaveBeenCalledWith(LOCAL_IMAGE)
    expect(added.envContent).toBe(localEnv(`MEMBER_SECRETS=alex:${NEW_SECRET}`))
    expect(calls).toEqual(["lookup:vault-cortex", "rm:vault-cortex", "run:vault-cortex"])
  })

  it("reads the age of the remote server image on a remote install", async () => {
    const imageCreatedAt = vi.fn(() => "2026-12-11T20:04:31.123456789Z")
    // The container runs the Docker Hub mirror's image, so only the mode's tag names REMOTE_IMAGE.
    const runningMirrorRemote: InstallContainerLookup = {
      kind: "found",
      container: installContainer({
        image: "aliasunder/vault-cortex:remote",
        mounts: [...CLI_REMOTE_MOUNTS],
      }),
    }
    const { docker } = createMemberDocker({
      lookups: [runningMirrorRemote],
      overrides: { imageCreatedAt },
    })

    const added = await runAdd({
      envContent: remoteEnv("https://vault.example.com"),
      docker,
      fetchFn: fetchOk,
    })

    expect(added.exitCode).toBe(0)
    expect(imageCreatedAt).toHaveBeenCalledTimes(1)
    expect(imageCreatedAt).toHaveBeenCalledWith(REMOTE_IMAGE)
    expect(added.envContent).toBe(
      remoteEnv("https://vault.example.com", `MEMBER_SECRETS=alex:${NEW_SECRET}`),
    )
  })

  it("exits 1 and copies nothing when the health wait runs out", async () => {
    const { docker } = createMemberDocker({ lookups: [runningCli] })

    const added = await runOnFakeTimers(() => runAdd({ docker }))

    const { targetDir } = added
    expect(added.exitCode).toBe(1)
    expect(added.copiedTexts).toEqual([])
    expect(added.scripted.warnings).toEqual([
      savedNotReady({
        targetDir,
        reason: "the server is still starting",
        fix: "Wait until it runs",
        fixCommand: `logs --dir '${targetDir}' --follow`,
      }),
    ])
    expect(added.scripted.outros).toEqual([])
  })

  it("exits 1 and copies nothing when the new container keeps restarting", async () => {
    const { docker } = createMemberDocker({
      lookups: [runningCli],
      overrides: {
        containerState: async () => ({
          running: false,
          restartCount: 2,
          startedAt: "2026-12-21T20:00:00Z",
          finishedAt: "2026-12-21T20:00:05Z",
        }),
        earlierRunLogLines: async () => ["boot failed"],
      },
    })

    const added = await runOnFakeTimers(() => runAdd({ docker }))

    expect(added.exitCode).toBe(1)
    expect(added.copiedTexts).toEqual([])
    expect(added.scripted.warnings).toEqual([
      restartLoopWarning(added.targetDir),
      restartFailed(added.targetDir, "the server keeps restarting"),
    ])
  })

  it.each([
    {
      label: "docker run fails after the old container's removal",
      lookups: [runningCli, { kind: "none" }],
      overrides: { dockerRun: () => false },
      calls: ["lookup:vault-cortex", "rm:vault-cortex", "lookup:vault-cortex"],
      reason: undefined,
    },
    {
      label: "a container docker run could not start holds the name",
      lookups: [
        runningCli,
        {
          kind: "found",
          container: installContainer({ id: "new-created-id", state: "stopped" }),
        },
      ],
      overrides: { dockerRun: () => false },
      calls: ["lookup:vault-cortex", "rm:vault-cortex", "lookup:vault-cortex"],
      reason: undefined,
    },
    {
      label: "the old container can't be read after it",
      lookups: [runningCli, { kind: "unknown" }],
      overrides: { dockerRun: () => false },
      calls: ["lookup:vault-cortex", "rm:vault-cortex", "lookup:vault-cortex"],
      reason: undefined,
    },
    {
      label: "the old container stopped by itself before it",
      lookups: [runningCli, exitedCli],
      overrides: { stopAndRemoveContainer: () => false },
      calls: ["lookup:vault-cortex", "lookup:vault-cortex"],
      reason: undefined,
    },
    {
      label: "the old container can't be removed and still runs",
      lookups: [runningCli],
      overrides: { stopAndRemoveContainer: () => false },
      calls: ["lookup:vault-cortex", "lookup:vault-cortex"],
      reason: OLD_SERVER_RUNS,
    },
  ] satisfies ReadonlyArray<{
    label: string
    lookups: ReadonlyArray<InstallContainerLookup>
    overrides: Partial<DockerRunner>
    calls: ReadonlyArray<string>
    reason: string | undefined
  }>)("exits 1 with the entry saved and nothing copied when $label", async (failedCase) => {
    const { docker, calls } = createMemberDocker({
      lookups: failedCase.lookups,
      overrides: failedCase.overrides,
    })

    const added = await runAdd({ docker, fetchFn: fetchOk })

    expect(added.exitCode).toBe(1)
    expect(added.envContent).toBe(localEnv(`MEMBER_SECRETS=alex:${NEW_SECRET}`))
    expect(calls).toEqual(failedCase.calls)
    expect(added.copiedTexts).toEqual([])
    expect(added.scripted.warnings).toEqual([restartFailed(added.targetDir, failedCase.reason)])
    expect(allOutput(added.scripted)).not.toContain(NEW_SECRET)
  })

  it("shows the saved secret with --show after a failed restart, and says that it doesn't work yet", async () => {
    const { docker } = createMemberDocker({
      lookups: [runningCli, { kind: "none" }],
      overrides: { dockerRun: () => false },
    })

    const added = await runAdd({ docker, fetchFn: fetchOk, flags: { show: true } })

    expect(added.exitCode).toBe(1)
    expect(added.scripted.warnings).toEqual([
      "alex is saved, but the restart failed.\n" +
        "Fix the problem above and restart:\n" +
        `  npx vault-cortex@latest restart --dir '${added.targetDir}'\n` +
        "The secret works after that.",
      LOOPBACK_NOTE,
    ])
    expect(added.scripted.prints).toEqual([
      `Nothing copied. alex's secret:\n  ${NEW_SECRET}\nSend it to alex with this address: http://localhost:8000/mcp`,
    ])
  })

  it("reports a start that throws, with the entry saved", async () => {
    const { docker } = createMemberDocker({
      lookups: [runningCli],
      overrides: {
        dockerRun: () => {
          // Start reports its own failures as a status; this stands in for a throw it doesn't foresee.
          throw new Error("unexpected failure")
        },
      },
    })

    const added = await runAdd({ docker, fetchFn: fetchOk })

    expect(added.exitCode).toBe(1)
    expect(added.envContent).toBe(localEnv(`MEMBER_SECRETS=alex:${NEW_SECRET}`))
    expect(added.copiedTexts).toEqual([])
    expect(added.scripted.warnings).toEqual([
      restartFailed(added.targetDir, "the restart failed: unexpected failure"),
    ])
  })

  it("says the old server still runs when the start can't rewrite .env without its quotes", async () => {
    const { docker, calls } = createMemberDocker({ lookups: [runningCli] })
    // The member write goes through replaceIfUnchanged, so this throws in the start's quote rewrite.
    vi.spyOn(envFile, "replace").mockImplementationOnce(() => {
      throw new Error("EACCES: permission denied")
    })
    onTestFinished(() => {
      vi.restoreAllMocks()
    })

    const added = await runAdd({
      envContent: localEnv(`# MEMBER_SECRETS=alex:<secret>,sam:<secret>\n${QUOTED_LINE}`),
      docker,
      fetchFn: fetchOk,
    })

    expect(added.exitCode).toBe(1)
    expect(added.envContent).toBe(localEnv(`MEMBER_SECRETS=alex:${NEW_SECRET}\n${QUOTED_LINE}`))
    expect(calls).toEqual(["lookup:vault-cortex", "lookup:vault-cortex"])
    expect(added.scripted.errors).toEqual([
      `Could not take the quotes off the values in ${added.targetDir}/.env: EACCES: permission denied\n` +
        "Nothing was stopped or removed, so your current server, if any, is still running.\n" +
        "Fix what the error names (a folder you can't write to, a full disk), then start the server with:\n" +
        `  npx vault-cortex@latest restart --dir '${added.targetDir}'`,
    ])
    expect(added.scripted.warnings).toEqual([restartFailed(added.targetDir, OLD_SERVER_RUNS)])
  })

  it("says the member is saved and the old server still runs when Docker can't list its ports", async () => {
    const { docker, calls } = createMemberDocker({
      lookups: [runningCli],
      overrides: { publishedHostPorts: () => undefined },
    })

    const added = await runAdd({ docker, fetchFn: fetchOk })

    expect(added.exitCode).toBe(1)
    expect(added.envContent).toBe(localEnv(`MEMBER_SECRETS=alex:${NEW_SECRET}`))
    expect(calls).toEqual(["lookup:vault-cortex", "lookup:vault-cortex"])
    expect(added.scripted.errors).toEqual([
      "Docker did not say which ports its containers publish, so the CLI can't tell whether port 8000 is free.\n" +
        "Your current server, if any, is still running.\n" +
        "Check that Docker is working, then run:\n" +
        `  npx vault-cortex@latest restart --dir '${added.targetDir}'`,
    ])
    expect(added.scripted.warnings).toEqual([restartFailed(added.targetDir, OLD_SERVER_RUNS)])
  })

  it("copies and prints no secret and restarts nothing when .env can't be written", async () => {
    const { targetDir, envFilePath } = makeInstall(localEnv())
    const { docker, calls } = createMemberDocker({ lookups: [runningCli] })
    const scripted = createScriptedPrompts()
    const { clipboard, copiedTexts } = createRecordingClipboard()
    vi.spyOn(envFile, "replaceIfUnchanged").mockImplementationOnce(() => {
      throw new Error("EACCES: permission denied")
    })
    onTestFinished(() => {
      vi.restoreAllMocks()
    })

    await expect(
      runMemberAdd(
        "alex",
        { dir: targetDir },
        { prompts: scripted.prompts, docker, fetchFn: fetchOk, clipboard, outputIsTerminal: true },
      ),
    ).rejects.toThrow(new Error("EACCES: permission denied"))
    expect(readFileSync(envFilePath, "utf8")).toBe(localEnv())
    expect(calls).toEqual(["lookup:vault-cortex"])
    expect(copiedTexts).toEqual([])
    expect(allOutput(scripted)).not.toContain(NEW_SECRET)
  })

  it("saves a name Compose would read differently when a running CLI container holds the name", async () => {
    const { docker, calls } = createMemberDocker({ lookups: [runningCli] })

    const added = await runAdd({ docker, name: "Sam #2", fetchFn: fetchOk })

    expect(added.exitCode).toBe(0)
    expect(added.envContent).toBe(localEnv(`MEMBER_SECRETS=Sam #2:${NEW_SECRET}`))
    expect(calls).toEqual(["lookup:vault-cortex", "rm:vault-cortex", "run:vault-cortex"])
  })

  it.each([
    {
      label: "the https address, with no note about this computer",
      publicUrlLine: "PUBLIC_URL=https://vault.example.com\n",
      address: "https://vault.example.com/mcp",
      warnings: [],
    },
    {
      label: "an https address that names this computer, with the note",
      publicUrlLine: "PUBLIC_URL=https://localhost:8443\n",
      address: "https://localhost:8443/mcp",
      warnings: [
        "https://localhost:8443/mcp works only on this computer. For another computer, give the server an https address:\n" +
          "  https://github.com/aliasunder/vault-cortex/blob/main/deploy/local/README.md#sharing-a-vault-with-several-people",
      ],
    },
  ])("gives $label", async ({ publicUrlLine, address, warnings }) => {
    const { docker } = createMemberDocker({ lookups: [runningCli] })

    const added = await runAdd({
      envContent: localEnv().replace("PUBLIC_URL=http://localhost:8000\n", publicUrlLine),
      docker,
      fetchFn: fetchOk,
    })

    expect(added.scripted.successes).toEqual([
      secretCopied({ targetDir: added.targetDir, address }),
    ])
    expect(added.scripted.warnings).toEqual(warnings)
  })

  it("links the remote guide in a remote install's note about this computer", async () => {
    const { docker } = createMemberDocker({ lookups: [runningRemote] })

    const added = await runAdd({
      envContent: remoteEnv("http://localhost:8000"),
      docker,
      fetchFn: fetchOk,
    })

    expect(added.exitCode).toBe(0)
    expect(added.scripted.warnings).toEqual([
      "http://localhost:8000/mcp works only on this computer. For another computer, give the server an https address:\n" +
        "  https://github.com/aliasunder/vault-cortex/blob/main/deploy/remote/README.md#sharing-a-vault-with-several-people",
    ])
  })

  it("prints PUBLIC_URL as written for a remote install, where a local install prints its origin", async () => {
    const { docker } = createMemberDocker({ lookups: [runningRemote] })

    const added = await runAdd({
      envContent: remoteEnv("https://vault.example.com:443"),
      docker,
      fetchFn: fetchOk,
    })

    expect(added.scripted.successes).toEqual([
      secretCopied({ targetDir: added.targetDir, address: "https://vault.example.com:443/mcp" }),
    ])
  })
})

/**
 * The hand-off from `member add` to `start` and back. A marker stands for what
 * the owner has copied, and the owner's token must never replace a secret they
 * are about to send.
 */
describe("member add on a server that isn't running, then start, then member get-secret", () => {
  it.each([
    {
      label: "stopped after an earlier run",
      lookup: exitedCli,
      volumeNames: ["vault-cortex_mcp_data"],
    },
    { label: "that never ran", lookup: { kind: "none" }, volumeNames: [] },
  ] satisfies ReadonlyArray<{
    label: string
    lookup: InstallContainerLookup
    volumeNames: string[]
  }>)("leaves the clipboard alone until the secret is asked for: $label", async (walkCase) => {
    const { targetDir } = makeInstall(localEnv(`MEMBER_SECRETS=sam:${SECRET_B}`))
    const { docker } = createMemberDocker({
      lookups: [walkCase.lookup],
      overrides: { listVolumeNames: () => walkCase.volumeNames },
    })
    const clipboardTexts = ["marker"]
    const clipboard: Clipboard = {
      hasProgram: () => true,
      write: (text) => {
        clipboardTexts.push(text)
        return true
      },
    }
    const deps = {
      prompts: createScriptedPrompts().prompts,
      docker,
      fetchFn: fetchOk,
      clipboard,
      outputIsTerminal: true,
    }

    const addExitCode = await runMemberAdd("alex", { dir: targetDir }, deps)
    expect({ addExitCode, clipboardText: clipboardTexts.at(-1) }).toEqual({
      addExitCode: 0,
      clipboardText: "marker",
    })

    const startExitCode = await runStart({ dir: targetDir }, deps)
    expect({ startExitCode, clipboardText: clipboardTexts.at(-1) }).toEqual({
      startExitCode: 0,
      clipboardText: "marker",
    })

    const getExitCode = await runMemberGetSecret("alex", { dir: targetDir }, deps)
    expect({ getExitCode, clipboardText: clipboardTexts.at(-1) }).toEqual({
      getExitCode: 0,
      clipboardText: NEW_SECRET,
    })
  })
})

describe("runMemberAdd on an install that does not run", () => {
  it("names --show for the secret when no clipboard program is found, as over SSH", async () => {
    const { docker } = createMemberDocker({ lookups: [exitedCli] })

    const added = await runAdd({ docker, clipboard: noClipboard })

    expect(added.scripted.logs).toEqual([
      savedNotReady({
        targetDir: added.targetDir,
        reason: "the server isn't running",
        fix: "Start it",
        fixCommand: `start --dir '${added.targetDir}'`,
        clipboardFound: false,
      }),
    ])
  })

  it("writes the entry, leaves a stopped container and copies nothing", async () => {
    const { docker, calls } = createMemberDocker({ lookups: [exitedCli] })

    const added = await runAdd({ docker })

    const { targetDir } = added
    expect(added.exitCode).toBe(0)
    expect(added.envContent).toBe(localEnv(`MEMBER_SECRETS=alex:${NEW_SECRET}`))
    expect(calls).toEqual(["lookup:vault-cortex"])
    expect(added.copiedTexts).toEqual([])
    expect(added.scripted.logs).toEqual([
      savedNotReady({
        targetDir,
        reason: "the server isn't running",
        fix: "Start it",
        fixCommand: `start --dir '${targetDir}'`,
      }),
    ])
    expect(added.scripted.warnings).toEqual([])
    expect(added.scripted.outros).toEqual(["Member added."])
    expect(allOutput(added.scripted)).not.toContain(NEW_SECRET)
  })

  it.each([
    { label: "local", envContent: localEnv },
    {
      label: "remote",
      envContent: (memberLine?: string) => remoteEnv("https://vault.example.com", memberLine),
    },
  ])(
    "writes the entry and starts nothing when no container holds a $label install's name",
    async ({ envContent }) => {
      const { docker, calls } = createMemberDocker({ lookups: [{ kind: "none" }] })

      const added = await runAdd({ envContent: envContent(), docker })

      const { targetDir } = added
      expect(added.exitCode).toBe(0)
      expect(added.envContent).toBe(envContent(`MEMBER_SECRETS=alex:${NEW_SECRET}`))
      expect(calls).toEqual(["lookup:vault-cortex", `compose-lookup:${targetDir}`])
      expect(added.copiedTexts).toEqual([])
      expect(added.scripted.logs).toEqual([
        savedNotReady({
          targetDir,
          reason: "the server isn't running",
          fix: "Start it (with Docker Compose, docker compose up -d)",
          fixCommand: `start --dir '${targetDir}'`,
        }),
      ])
    },
  )
})

describe("runMemberAdd refusals", () => {
  /** Runs `member add` and returns what it printed and whether the .env and Docker were left alone. */
  const runRefusedAdd = async (params: {
    name?: string
    envContent?: string
    docker: DockerRunner
    calls?: string[]
  }) => {
    const envContent = params.envContent ?? localEnv()
    const { targetDir, envFilePath } = makeInstall(envContent)
    const scripted = createScriptedPrompts()
    const { clipboard, copiedTexts } = createRecordingClipboard()
    const exitCode = await runMemberAdd(
      params.name ?? "alex",
      { dir: targetDir },
      {
        prompts: scripted.prompts,
        docker: params.docker,
        fetchFn: fetchNever,
        clipboard,
        outputIsTerminal: true,
      },
    )
    expect(copiedTexts).toEqual([])
    const changedCalls = (params.calls ?? []).filter((call) => !call.startsWith("lookup:"))
    return {
      exitCode,
      targetDir,
      errors: scripted.errors,
      envUnchanged: readFileSync(envFilePath, "utf8") === envContent,
      changedCalls,
      secretShown: allOutput(scripted).includes(NEW_SECRET),
    }
  }

  it("refuses a container of another image under the install's name", async () => {
    const { docker, calls } = createMemberDocker({
      lookups: [
        {
          kind: "found",
          container: installContainer({ id: "pg", image: "postgres:17" }),
        },
      ],
    })

    const refused = await runRefusedAdd({ docker, calls })

    expect(refused.errors).toEqual([
      'A container named "vault-cortex" runs postgres:17, not Vault Cortex, so this command leaves it alone.\n' +
        "To keep this install's data, rename that container: docker rename vault-cortex <new-name>\n" +
        `Or change INSTANCE_NAME in ${refused.targetDir}/.env: the install then starts on new, empty volumes.`,
    ])
    expect({ envUnchanged: refused.envUnchanged, changedCalls: refused.changedCalls }).toEqual({
      envUnchanged: true,
      changedCalls: [],
    })
  })

  it.each(OTHER_STORAGE_CASES)(
    "refuses a container on $label, which re-creating would leave without its data",
    async ({ envContent, lookup, refusal }) => {
      const { docker, calls } = createMemberDocker({ lookups: [lookup] })

      const refused = await runRefusedAdd({ envContent, docker, calls })

      expect(refused.exitCode).toBe(1)
      expect(refused.errors).toEqual([refusal(refused.targetDir)])
      expect({
        envUnchanged: refused.envUnchanged,
        changedCalls: refused.changedCalls,
        secretShown: refused.secretShown,
      }).toEqual({ envUnchanged: true, changedCalls: [], secretShown: false })
    },
  )

  it("refuses when Docker's answer about the container can't be read", async () => {
    const { docker, calls } = createMemberDocker({ lookups: [{ kind: "unknown" }] })

    const refused = await runRefusedAdd({ docker, calls })

    expect(refused.errors).toEqual([
      "Docker did not say which tool runs this install, so the server was not changed. Check that Docker is working, then run the command again.",
    ])
    expect(refused.envUnchanged).toBe(true)
  })

  it("refuses an image built before member secrets, and says to upgrade", async () => {
    const { docker, calls } = createMemberDocker({
      lookups: [runningCli],
      imageCreatedAt: "2026-12-10T20:30:00.123456789Z",
    })

    const refused = await runRefusedAdd({ docker, calls })

    expect(refused.errors).toEqual([
      "This install's server image was built on 2026-12-10, before member secrets (server 1.5.0), so its server would ignore a new member. Nothing was changed. Update it first, then add the member again:\n" +
        `  npx vault-cortex@latest upgrade --dir '${refused.targetDir}'`,
    ])
    expect({ envUnchanged: refused.envUnchanged, changedCalls: refused.changedCalls }).toEqual({
      envUnchanged: true,
      changedCalls: [],
    })
  })

  it("refuses a name already listed", async () => {
    const { docker, calls } = createMemberDocker({ lookups: [runningCli] })

    const refused = await runRefusedAdd({
      envContent: localEnv(`MEMBER_SECRETS=alex:${SECRET_A}`),
      docker,
      calls,
    })

    expect(refused.errors).toEqual([
      `"alex" already has a member secret in ${refused.targetDir}/.env. To copy it:\n` +
        `  npx vault-cortex@latest member get-secret 'alex' --dir '${refused.targetDir}'\n` +
        "To give them a new one:\n" +
        `  npx vault-cortex@latest member remove 'alex' --dir '${refused.targetDir}'\n` +
        `  npx vault-cortex@latest member add 'alex' --dir '${refused.targetDir}'`,
    ])
    expect({ envUnchanged: refused.envUnchanged, secretShown: refused.secretShown }).toEqual({
      envUnchanged: true,
      secretShown: false,
    })
  })

  it("names --show for a listed name's secret when no clipboard program is found, as over SSH", async () => {
    const { docker } = createMemberDocker({ lookups: [runningCli] })

    const added = await runAdd({
      envContent: localEnv(`MEMBER_SECRETS=alex:${SECRET_A}`),
      docker,
      clipboard: noClipboard,
    })

    expect(added.exitCode).toBe(1)
    expect(added.scripted.errors).toEqual([
      `"alex" already has a member secret in ${added.targetDir}/.env. To see it, run this in your own terminal:\n` +
        `  npx vault-cortex@latest member get-secret 'alex' --dir '${added.targetDir}' --show\n` +
        "To give them a new one:\n" +
        `  npx vault-cortex@latest member remove 'alex' --dir '${added.targetDir}'\n` +
        `  npx vault-cortex@latest member add 'alex' --dir '${added.targetDir}'`,
    ])
  })

  it("refuses a name with a comma before touching Docker", async () => {
    const { docker, calls } = createMemberDocker({ lookups: [runningCli] })

    const refused = await runRefusedAdd({ name: "alex,sam", docker, calls })

    expect(refused.errors).toEqual([
      "A member's name can't contain a comma, which separates members in MEMBER_SECRETS.",
    ])
    expect(calls).toEqual([])
  })

  it("refuses when the current MEMBER_SECRETS is one the server would refuse", async () => {
    const { docker, calls } = createMemberDocker({ lookups: [runningCli] })

    const refused = await runRefusedAdd({
      envContent: localEnv("MEMBER_SECRETS=sam:short"),
      docker,
      calls,
    })

    expect(refused.errors).toEqual([
      `MEMBER_SECRETS entry 1 has a secret shorter than 32 characters. Fix it in ${refused.targetDir}/.env.`,
    ])
    expect(refused.envUnchanged).toBe(true)
  })

  it("refuses while MCP_AUTH_TOKEN is too short for any member", async () => {
    const { docker, calls } = createMemberDocker({ lookups: [runningCli] })

    const refused = await runRefusedAdd({
      envContent: localEnv().replace(
        `MCP_AUTH_TOKEN=${AUTH_TOKEN}`,
        "MCP_AUTH_TOKEN=local-dev-token",
      ),
      docker,
      calls,
    })

    expect(refused.errors).toEqual([
      `MEMBER_SECRETS needs an MCP_AUTH_TOKEN of at least 32 characters. Fix it in ${refused.targetDir}/.env.`,
    ])
    expect(refused.envUnchanged).toBe(true)
  })

  it("refuses a .env that can't re-create a running container, after the container check", async () => {
    const envContent = localEnv().replace("PORT=8000", "PORT=99999")
    const { targetDir, envFilePath } = makeInstall(envContent)
    const { docker, calls } = createMemberDocker({ lookups: [runningCli] })
    const scripted = createScriptedPrompts()

    const exitCode = await runMemberAdd(
      "alex",
      { dir: targetDir },
      {
        prompts: scripted.prompts,
        docker,
        fetchFn: fetchNever,
        clipboard: createRecordingClipboard().clipboard,
        outputIsTerminal: true,
      },
    )

    expect(exitCode).toBe(1)
    expect(scripted.errors).toEqual([
      `PORT "99999" is not a valid port — use a whole number between 1 and 65535, with no leading zero. Fix it in ${targetDir}/.env.`,
    ])
    expect(calls).toEqual(["lookup:vault-cortex"])
    expect(readFileSync(envFilePath, "utf8")).toBe(envContent)
    expect(allOutput(scripted).includes(NEW_SECRET)).toBe(false)
  })

  it.each([
    { label: "no container holds the name", lookups: [{ kind: "none" as const }] },
    { label: "the server runs", lookups: [runningCli] },
  ])(
    "writes, copies, prints and re-creates nothing when .env changed while it ran and $label",
    async ({ lookups }) => {
      const { docker, calls } = createMemberDocker({ lookups })
      changeEnvAfterFirstRead()

      const added = await runAdd({ docker, fetchFn: fetchOk })

      expect(added.exitCode).toBe(1)
      expect(calls.filter((call) => /^(rm|run):/.test(call))).toEqual([])
      expect(added.scripted.errors).toEqual([
        `${added.targetDir}/.env changed while the command ran, so nothing was written. Run the command again.`,
      ])
      expect(added.envContent).toBe(`${localEnv()}${OTHER_WRITER_LINE}`)
      expect(added.copiedTexts).toEqual([])
      expect(allOutput(added.scripted)).not.toContain(NEW_SECRET)
    },
  )
})

describe("runMemberAdd on a Docker Compose install", () => {
  it("copies the entry to paste, saving nothing and touching no container", async () => {
    const { docker, calls } = createMemberDocker({ lookups: [runningCompose()] })

    const added = await runAdd({ docker })

    expect(added.exitCode).toBe(0)
    expect(added.envUnchanged).toBe(true)
    expect(calls).toEqual(["lookup:vault-cortex"])
    expect(added.copiedTexts).toEqual([`alex:${NEW_SECRET}`])
    expect(added.scripted.successes).toEqual([
      "alex's entry is on your clipboard. It isn't saved anywhere.\nPaste it before you copy anything else.",
    ])
    expect(added.scripted.logs).toEqual([composeSteps({ targetDir: added.targetDir })])
    expect(added.scripted.errors).toEqual([])
    expect(added.scripted.outros).toEqual(["Nothing saved."])
    expect(allOutput(added.scripted)).not.toContain(NEW_SECRET)
  })

  it("shows the entry once with --show, and copies nothing", async () => {
    const { docker } = createMemberDocker({ lookups: [runningCompose()] })

    const added = await runAdd({ docker, flags: { show: true } })

    expect(added.exitCode).toBe(0)
    expect(added.envUnchanged).toBe(true)
    expect(added.copiedTexts).toEqual([])
    expect(added.scripted.prints).toEqual([`Nothing copied. alex's entry:\n  alex:${NEW_SECRET}`])
    expect(added.scripted.logs).toEqual([composeSteps({ targetDir: added.targetDir })])
    expect(countOccurrences(allOutput(added.scripted), NEW_SECRET)).toBe(1)
  })

  it.each([
    { label: "no clipboard program is found", clipboard: noClipboard, clipboardFound: false },
    { label: "the clipboard takes nothing", clipboard: failingClipboard, clipboardFound: true },
  ])("asks before it shows the entry when $label", async ({ clipboard, clipboardFound }) => {
    const { docker } = createMemberDocker({ lookups: [runningCompose()] })

    const accepted = await runAdd({ docker, clipboard, answers: [true] })
    const declined = await runAdd({ docker, clipboard, answers: [false] })

    const question = {
      message: "No clipboard here. Show alex's entry on this screen?",
      initialValue: false,
    }
    expect(accepted.scripted.confirmCalls).toEqual([question])
    expect(accepted.exitCode).toBe(0)
    expect(accepted.scripted.prints).toEqual([
      `Nothing copied. alex's entry:\n  alex:${NEW_SECRET}`,
    ])
    expect(accepted.scripted.logs).toEqual([
      composeSteps({ targetDir: accepted.targetDir, clipboardFound }),
    ])
    expect(declined.scripted.confirmCalls).toEqual([question])
    expect(declined.exitCode).toBe(1)
    expect(declined.scripted.errors).toEqual([
      "Nothing copied or shown. To see alex's entry, run this in your own terminal:\n" +
        `  npx vault-cortex@latest member add 'alex' --dir '${declined.targetDir}' --show`,
    ])
    expect(allOutput(declined.scripted)).not.toContain(NEW_SECRET)
  })

  it("makes no secret visible when the copy fails with redirected output, where nobody can answer", async () => {
    const { docker } = createMemberDocker({ lookups: [runningCompose()] })

    const added = await runAdd({ docker, clipboard: failingClipboard, outputIsTerminal: false })

    expect(added.exitCode).toBe(1)
    expect(added.scripted.asked).toEqual([])
    expect(added.scripted.errors).toEqual([
      "Nothing copied: no clipboard here. To see alex's entry, run this in your own terminal:\n" +
        `  npx vault-cortex@latest member add 'alex' --dir '${added.targetDir}' --show`,
    ])
    expect(allOutput(added.scripted)).not.toContain(NEW_SECRET)
  })

  it("shows the entry with --show and --no-clipboard together", async () => {
    const { docker } = createMemberDocker({ lookups: [runningCompose()] })

    const added = await runAdd({ docker, flags: { show: true, clipboard: false } })

    expect(added.exitCode).toBe(0)
    expect(added.copiedTexts).toEqual([])
    expect(added.scripted.prints).toEqual([`Nothing copied. alex's entry:\n  alex:${NEW_SECRET}`])
  })

  it("refuses a list the server would refuse before it asks whether to show the entry", async () => {
    const { docker } = createMemberDocker({ lookups: [runningCompose()] })

    const added = await runAdd({
      envContent: localEnv("MEMBER_SECRETS=sam:short"),
      docker,
      clipboard: noClipboard,
    })

    expect(added.exitCode).toBe(1)
    expect(added.scripted.asked).toEqual([])
    expect(added.scripted.errors).toEqual([
      `MEMBER_SECRETS entry 1 has a secret shorter than 32 characters. Fix it in ${added.targetDir}/.env.`,
    ])
  })

  it("refuses an auth token too short for any member before it asks whether to show the entry", async () => {
    const { docker } = createMemberDocker({ lookups: [runningCompose()] })

    const added = await runAdd({
      envContent: localEnv().replace(
        `MCP_AUTH_TOKEN=${AUTH_TOKEN}`,
        "MCP_AUTH_TOKEN=local-dev-token",
      ),
      docker,
      clipboard: noClipboard,
    })

    expect(added.exitCode).toBe(1)
    expect(added.scripted.asked).toEqual([])
    expect(added.scripted.errors).toEqual([
      `MEMBER_SECRETS needs an MCP_AUTH_TOKEN of at least 32 characters. Fix it in ${added.targetDir}/.env.`,
    ])
  })

  it("adds the CLI's start to the --no-clipboard refusal when only a Compose file said Compose", async () => {
    const { docker } = createMemberDocker({ lookups: [{ kind: "none" }] })

    const added = await runAdd({ docker, flags: { clipboard: false }, withComposeFile: true })

    expect(added.exitCode).toBe(1)
    expect(added.scripted.errors).toEqual([
      "This install is managed by Docker Compose, so member add saves nothing. To see the new entry instead of copying it, run:\n" +
        `  npx vault-cortex@latest member add 'alex' --dir '${added.targetDir}' --show\n` +
        "If you run this install with the CLI instead (its folder holds a Compose file), start it, then run this command again:\n" +
        `  npx vault-cortex@latest start --dir '${added.targetDir}'`,
    ])
  })

  it.each([
    {
      label: "a list the server would refuse",
      envContent: localEnv("MEMBER_SECRETS=sam:short"),
      problem: "MEMBER_SECRETS entry 1 has a secret shorter than 32 characters.",
    },
    {
      label: "an auth token too short for any member",
      envContent: localEnv().replace(
        `MCP_AUTH_TOKEN=${AUTH_TOKEN}`,
        "MCP_AUTH_TOKEN=local-dev-token",
      ),
      problem: "MEMBER_SECRETS needs an MCP_AUTH_TOKEN of at least 32 characters.",
    },
  ])(
    "names $label with --no-clipboard, not the --show command it would refuse",
    async ({ envContent, problem }) => {
      const { docker } = createMemberDocker({ lookups: [runningCompose()] })

      const added = await runAdd({ envContent, docker, flags: { clipboard: false } })

      expect(added.exitCode).toBe(1)
      expect(added.scripted.errors).toEqual([`${problem} Fix it in ${added.targetDir}/.env.`])
    },
  )

  it("names --show when --no-clipboard leaves nowhere to put the entry", async () => {
    const { docker } = createMemberDocker({ lookups: [runningCompose()] })

    const added = await runAdd({ docker, flags: { clipboard: false } })

    expect(added.exitCode).toBe(1)
    expect(added.copiedTexts).toEqual([])
    expect(added.scripted.errors).toEqual([
      "This install is managed by Docker Compose, so member add saves nothing. To see the new entry instead of copying it, run:\n" +
        `  npx vault-cortex@latest member add 'alex' --dir '${added.targetDir}' --show`,
    ])
  })

  it("refuses, printing no secret or entry, when the current MEMBER_SECRETS is one the server would refuse", async () => {
    const { docker, calls } = createMemberDocker({ lookups: [runningCompose()] })

    const added = await runAdd({ envContent: localEnv("MEMBER_SECRETS=sam:short"), docker })

    expect(added.exitCode).toBe(1)
    expect(added.envUnchanged).toBe(true)
    expect(calls).toEqual(["lookup:vault-cortex"])
    expect(added.scripted.errors).toEqual([
      `MEMBER_SECRETS entry 1 has a secret shorter than 32 characters. Fix it in ${added.targetDir}/.env.`,
    ])
    expect(added.scripted.prints).toEqual([])
    expect(added.scripted.outros).toEqual([])
    expect(allOutput(added.scripted).includes(NEW_SECRET)).toBe(false)
  })

  it("copies the entry on a remote Compose install too", async () => {
    const { docker } = createMemberDocker({ lookups: [runningCompose(REMOTE_IMAGE)] })

    const added = await runAdd({ envContent: remoteEnv("https://vault.example.com"), docker })

    expect(added.copiedTexts).toEqual([`alex:${NEW_SECRET}`])
    expect(added.scripted.logs).toEqual([composeSteps({ targetDir: added.targetDir })])
  })

  it("takes the Compose path for a Compose container labelled with the folder when none holds the name", async () => {
    const { docker, calls } = createMemberDocker({
      lookups: [{ kind: "none" }],
      composeLookup: "found",
    })

    const added = await runAdd({ envContent: localEnv(), docker })

    expect(added.exitCode).toBe(0)
    expect(added.envUnchanged).toBe(true)
    expect(calls).toEqual(["lookup:vault-cortex", `compose-lookup:${added.targetDir}`])
    expect(added.scripted.logs).toEqual([composeSteps({ targetDir: added.targetDir })])
  })

  it("takes the Compose path for a folder holding a Compose file when no container reads it", async () => {
    const { docker, calls } = createMemberDocker({ lookups: [{ kind: "none" }] })

    const added = await runAdd({ envContent: localEnv(), docker, withComposeFile: true })

    expect(added.exitCode).toBe(0)
    expect(added.envUnchanged).toBe(true)
    expect(calls).toEqual(["lookup:vault-cortex", `compose-lookup:${added.targetDir}`])
    expect(added.scripted.logs).toEqual([
      composeSteps({ targetDir: added.targetDir, onlyComposeFile: true }),
    ])
  })

  it("takes the Compose path for a folder holding a Compose file while Docker does not answer", async () => {
    const { docker, calls } = createUnansweredDocker()

    const added = await runAdd({ envContent: localEnv(), docker, withComposeFile: true })

    expect(added.exitCode).toBe(0)
    expect(added.envUnchanged).toBe(true)
    expect(calls).toEqual([])
    expect(added.scripted.logs).toEqual([
      composeSteps({ targetDir: added.targetDir, onlyComposeFile: true }),
    ])
  })

  it("lets a CLI container under the name decide over a Compose file left in the folder", async () => {
    const { docker, calls } = createMemberDocker({ lookups: [runningCli] })

    const added = await runAdd({
      envContent: localEnv(),
      docker,
      withComposeFile: true,
      fetchFn: fetchOk,
    })

    expect(added.exitCode).toBe(0)
    expect(added.envContent).toBe(localEnv(`MEMBER_SECRETS=alex:${NEW_SECRET}`))
    expect(calls).toEqual(["lookup:vault-cortex", "rm:vault-cortex", "run:vault-cortex"])
  })

  it("refuses a name Compose's .env parser would change, printing no secret", async () => {
    const { docker } = createMemberDocker({ lookups: [runningCompose()] })

    const added = await runAdd({ envContent: localEnv(), docker, name: "Sam #2" })

    expect(added.exitCode).toBe(1)
    expect(added.envUnchanged).toBe(true)
    expect(added.scripted.errors).toEqual([
      'Docker Compose reads a $, a # after a space, or a quote at the start of the list in .env differently from the CLI, so it might not read "Sam #2" as written. Choose a name without them.',
    ])
    expect(allOutput(added.scripted).includes(NEW_SECRET)).toBe(false)
  })

  it("copies the entry with redirected output, as an agent runs it, without showing it", async () => {
    const { docker } = createMemberDocker({ lookups: [runningCompose()] })

    const added = await runAdd({ docker, outputIsTerminal: false })

    expect(added.exitCode).toBe(0)
    expect(added.copiedTexts).toEqual([`alex:${NEW_SECRET}`])
    expect(allOutput(added.scripted)).not.toContain(NEW_SECRET)
  })

  it("asks nobody and makes no secret with redirected output and no clipboard", async () => {
    const { docker } = createMemberDocker({ lookups: [runningCompose()] })

    const added = await runAdd({ docker, outputIsTerminal: false, clipboard: noClipboard })

    expect(added.exitCode).toBe(1)
    expect(added.envUnchanged).toBe(true)
    expect(added.scripted.asked).toEqual([])
    expect(added.scripted.errors).toEqual([
      "Nothing copied: no clipboard here. To see alex's entry, run this in your own terminal:\n" +
        `  npx vault-cortex@latest member add 'alex' --dir '${added.targetDir}' --show`,
    ])
    expect(allOutput(added.scripted)).not.toContain(NEW_SECRET)
  })

  it("accepts a name starting with a quote when the list has entries, since it goes after them", async () => {
    const { docker } = createMemberDocker({ lookups: [runningCompose()] })

    const added = await runAdd({
      envContent: localEnv(`MEMBER_SECRETS=alex:${SECRET_A}`),
      docker,
      name: "'Bo'",
    })

    expect(added.exitCode).toBe(0)
    expect(added.envUnchanged).toBe(true)
    expect(added.copiedTexts).toEqual([`'Bo':${NEW_SECRET}`])
    expect(added.scripted.logs).toEqual([
      composeSteps({ shownName: "'Bo'", nameArgument: "<name>", targetDir: added.targetDir }),
    ])
  })

  it.each([
    { label: "double", list: `"alex:${SECRET_A}"`, name: '"Bo"' },
    { label: "single", list: `'alex:${SECRET_A}'`, name: "'Bo'" },
  ])(
    "refuses a name starting with the $label quote the list is in, which it would close",
    async ({ list, name }) => {
      const { docker } = createMemberDocker({ lookups: [runningCompose()] })

      const added = await runAdd({ envContent: localEnv(`MEMBER_SECRETS=${list}`), docker, name })

      expect(added.exitCode).toBe(1)
      expect(added.scripted.errors).toEqual([
        `Docker Compose reads a $, a # after a space, or a quote at the start of the list in .env differently from the CLI, so it might not read "${name}" as written. Choose a name without them.`,
      ])
      expect(allOutput(added.scripted).includes(NEW_SECRET)).toBe(false)
    },
  )

  it.each([
    {
      label: "a name Compose's .env parser would change",
      name: "Sam #2",
      envContent: localEnv(),
      lead: 'Docker Compose reads a $, a # after a space, or a quote at the start of the list in .env differently from the CLI, so it might not read "Sam #2" as written. Choose a name without them.',
    },
    {
      label: "a name already listed",
      name: "alex",
      envContent: localEnv(`MEMBER_SECRETS=alex:${SECRET_A}`),
      lead: undefined,
    },
  ])(
    "refuses $label in a folder holding a Compose file, with the CLI's start for a CLI install",
    async ({ name, envContent, lead }) => {
      const { docker } = createMemberDocker({ lookups: [{ kind: "none" }] })

      const added = await runAdd({
        envContent,
        docker,
        name,
        withComposeFile: true,
      })
      const listedLead =
        `"alex" already has an entry in MEMBER_SECRETS in ${added.targetDir}/.env. To copy their secret:\n` +
        `  npx vault-cortex@latest member get-secret 'alex' --dir '${added.targetDir}'\n` +
        `To give them a new one, delete their entry where your Compose project reads it, apply that with docker compose up -d, then run member add again, as the setup guide shows:\n` +
        "  https://github.com/aliasunder/vault-cortex/blob/main/deploy/local/README.md#restart"

      expect(added.exitCode).toBe(1)
      expect(added.envUnchanged).toBe(true)
      expect(added.scripted.errors).toEqual([
        (lead ?? listedLead) +
          "\nIf you run this install with the CLI instead (its folder holds a Compose file), start it, then run this command again:\n" +
          `  npx vault-cortex@latest start --dir '${added.targetDir}'`,
      ])
      expect(allOutput(added.scripted).includes(NEW_SECRET)).toBe(false)
    },
  )

  it("refuses a name starting with a quote when it would start the list", async () => {
    const { docker } = createMemberDocker({ lookups: [runningCompose()] })

    const added = await runAdd({ envContent: localEnv(), docker, name: "'Bo'" })

    expect(added.exitCode).toBe(1)
    expect(added.scripted.errors).toEqual([
      `Docker Compose reads a $, a # after a space, or a quote at the start of the list in .env differently from the CLI, so it might not read "'Bo'" as written. Choose a name without them.`,
    ])
  })

  it("refuses a name already listed with the Compose way to replace its secret, printing no secret", async () => {
    const { docker } = createMemberDocker({ lookups: [runningCompose()] })

    const added = await runAdd({
      envContent: localEnv(`MEMBER_SECRETS=alex:${SECRET_A}`),
      docker,
    })

    expect(added.exitCode).toBe(1)
    expect(added.envUnchanged).toBe(true)
    expect(added.scripted.errors).toEqual([
      `"alex" already has an entry in MEMBER_SECRETS in ${added.targetDir}/.env. To copy their secret:\n` +
        `  npx vault-cortex@latest member get-secret 'alex' --dir '${added.targetDir}'\n` +
        `To give them a new one, delete their entry where your Compose project reads it, apply that with docker compose up -d, then run member add again, as the setup guide shows:\n` +
        "  https://github.com/aliasunder/vault-cortex/blob/main/deploy/local/README.md#restart",
    ])
    expect(allOutput(added.scripted).includes(NEW_SECRET)).toBe(false)
  })

  it("names --show for a listed name's secret when no clipboard program is found, as over SSH", async () => {
    const { docker } = createMemberDocker({ lookups: [runningCompose()] })

    const added = await runAdd({
      envContent: localEnv(`MEMBER_SECRETS=alex:${SECRET_A}`),
      docker,
      clipboard: noClipboard,
    })

    expect(added.scripted.errors).toEqual([
      `"alex" already has an entry in MEMBER_SECRETS in ${added.targetDir}/.env. To see their secret, run this in your own terminal:\n` +
        `  npx vault-cortex@latest member get-secret 'alex' --dir '${added.targetDir}' --show\n` +
        `To give them a new one, delete their entry where your Compose project reads it, apply that with docker compose up -d, then run member add again, as the setup guide shows:\n` +
        "  https://github.com/aliasunder/vault-cortex/blob/main/deploy/local/README.md#restart",
    ])
  })

  it("accepts a name with a quote inside it, which Compose reads as written", async () => {
    const { docker } = createMemberDocker({ lookups: [runningCompose()] })

    const added = await runAdd({ envContent: localEnv(), docker, name: "O'Brien" })

    expect(added.exitCode).toBe(0)
    expect(added.copiedTexts).toEqual([`O'Brien:${NEW_SECRET}`])
    expect(added.scripted.logs).toEqual([
      composeSteps({ shownName: "O'Brien", nameArgument: "<name>", targetDir: added.targetDir }),
    ])
  })

  it("refuses when Docker's answer about Compose projects reading the folder can't be read", async () => {
    const { docker } = createMemberDocker({ lookups: [{ kind: "none" }], composeLookup: "unknown" })

    const added = await runAdd({ envContent: localEnv(), docker })

    expect(added.exitCode).toBe(1)
    expect(added.envUnchanged).toBe(true)
    expect(added.scripted.errors).toEqual([
      "Docker did not say which tool runs this install, so the server was not changed. Check that Docker is working, then run the command again.",
    ])
  })
})

describe("runMemberAdd while Docker does not answer", () => {
  it("names --show for the secret when no clipboard program is found, as over SSH", async () => {
    const { docker } = createUnansweredDocker()

    const added = await runAdd({ envContent: localEnv(), docker, clipboard: noClipboard })

    expect(added.scripted.warnings).toEqual([
      savedNotReady({
        targetDir: added.targetDir,
        reason: "Docker did not answer",
        fix: "Once Docker answers, restart the server (upgrade one older than 1.5.0; with Docker Compose, docker compose up -d)",
        fixCommand: `restart --dir '${added.targetDir}'`,
        clipboardFound: false,
      }),
    ])
  })

  it("saves the entry, copies nothing and says how to apply it, reading no container", async () => {
    const { docker, calls } = createUnansweredDocker()

    const added = await runAdd({ envContent: localEnv(), docker })

    expect(added.exitCode).toBe(0)
    expect(added.envContent).toBe(localEnv(`MEMBER_SECRETS=alex:${NEW_SECRET}`))
    expect(calls).toEqual([])
    expect(added.copiedTexts).toEqual([])
    expect(added.scripted.warnings).toEqual([
      savedNotReady({
        targetDir: added.targetDir,
        reason: "Docker did not answer",
        fix: "Once Docker answers, restart the server (upgrade one older than 1.5.0; with Docker Compose, docker compose up -d)",
        fixCommand: `restart --dir '${added.targetDir}'`,
      }),
    ])
    expect(added.scripted.outros).toEqual(["Member added."])
  })

  it("shows the saved secret with --show, and says that it works after a restart", async () => {
    const { docker } = createUnansweredDocker()

    const added = await runAdd({ docker, flags: { show: true } })

    expect(added.exitCode).toBe(0)
    expect(added.envContent).toBe(localEnv(`MEMBER_SECRETS=alex:${NEW_SECRET}`))
    expect(added.copiedTexts).toEqual([])
    expect(added.scripted.warnings).toEqual([
      "alex is saved, but Docker did not answer.\n" +
        "Once Docker answers, restart the server (upgrade one older than 1.5.0; with Docker Compose, docker compose up -d):\n" +
        `  npx vault-cortex@latest restart --dir '${added.targetDir}'\n` +
        "The secret works after that.",
      LOOPBACK_NOTE,
    ])
    expect(added.scripted.prints).toEqual([
      `Nothing copied. alex's secret:\n  ${NEW_SECRET}\nSend it to alex with this address: http://localhost:8000/mcp`,
    ])
  })

  it("refuses a MEMBER_SECRETS line in a form the CLI doesn't read, and says to rewrite it", async () => {
    const { docker } = createUnansweredDocker()
    const envContent = localEnv(`export MEMBER_SECRETS=sam:${SECRET_A}`)

    const added = await runAdd({ envContent, docker })

    expect(added.exitCode).toBe(1)
    expect(added.envUnchanged).toBe(true)
    expect(added.scripted.errors).toEqual([
      `A line in ${added.targetDir}/.env could set MEMBER_SECRETS in a form the CLI doesn't read, and Docker Compose may read that line. The CLI reads only MEMBER_SECRETS= at the start of a line (spaces or tabs before it are fine), with no export before the name, no space or colon after it, no quote before it in a comment, and no carriage return or Unicode line break inside the value. Nothing was changed.\n` +
        "Rewrite that line to start with MEMBER_SECRETS=, or delete it, then run the command again.",
    ])
    expect(allOutput(added.scripted).includes(NEW_SECRET)).toBe(false)
  })

  it("refuses an existing entry Compose would read differently, naming it", async () => {
    const { docker } = createUnansweredDocker()
    const envContent = localEnv(`MEMBER_SECRETS=sam:${SECRET_A}$x`)

    const added = await runAdd({ envContent, docker })

    expect(added.exitCode).toBe(1)
    expect(added.envUnchanged).toBe(true)
    expect(added.scripted.errors).toEqual([
      'The entry for "sam" in MEMBER_SECRETS would hold a $, a # after a space, or a quote at the start of the list, which Docker Compose reads differently from the CLI. Nothing was changed.\n' +
        "Run the command again once Docker answers: the CLI can then see whether it or Docker Compose runs this install.",
    ])
  })
})

describe("runMemberAdd with no container under the install's name", () => {
  it("refuses a new name Compose would read differently, with both ways to fix it", async () => {
    const { docker } = createMemberDocker({ lookups: [{ kind: "none" }] })

    const added = await runAdd({ envContent: localEnv(), docker, name: "Sam #2" })

    expect(added.exitCode).toBe(1)
    expect(added.envUnchanged).toBe(true)
    expect(added.scripted.errors).toEqual([
      'The entry for "Sam #2" in MEMBER_SECRETS would hold a $, a # after a space, or a quote at the start of the list, which Docker Compose reads differently from the CLI. Nothing was changed.\n' +
        noContainerRemedy(added.targetDir),
    ])
    expect(allOutput(added.scripted).includes(NEW_SECRET)).toBe(false)
  })

  it("refuses a colon-form MEMBER_SECRETS line Compose would read instead of the CLI's", async () => {
    const { docker } = createMemberDocker({ lookups: [{ kind: "none" }] })
    const envContent = localEnv(`MEMBER_SECRETS: sam:${SECRET_A}`)

    const added = await runAdd({ envContent, docker })

    expect(added.exitCode).toBe(1)
    expect(added.envUnchanged).toBe(true)
    expect(added.scripted.errors).toEqual([
      `A line in ${added.targetDir}/.env could set MEMBER_SECRETS in a form the CLI doesn't read, and Docker Compose may read that line. The CLI reads only MEMBER_SECRETS= at the start of a line (spaces or tabs before it are fine), with no export before the name, no space or colon after it, no quote before it in a comment, and no carriage return or Unicode line break inside the value. Nothing was changed.\n` +
        "Rewrite that line to start with MEMBER_SECRETS=, or delete it, then run the command again.",
    ])
  })
})

describe("runMemberRemove", () => {
  it("refuses a blank name before reading Docker or writing .env", async () => {
    const envContent = localEnv(`MEMBER_SECRETS=alex:${SECRET_A}`)
    const { targetDir, envFilePath } = makeInstall(envContent)
    const { docker, calls } = createMemberDocker({ lookups: [runningCli] })
    const scripted = createScriptedPrompts()

    const exitCode = await runMemberRemove(
      "   ",
      { dir: targetDir },
      { prompts: scripted.prompts, docker, fetchFn: fetchNever },
    )

    expect(exitCode).toBe(1)
    expect(scripted.errors).toEqual(["A member's name can't be empty."])
    expect(calls).toEqual([])
    expect(readFileSync(envFilePath, "utf8")).toBe(envContent)
  })

  it("deletes the entry and re-creates a running container", async () => {
    const { targetDir, envFilePath } = makeInstall(
      localEnv(`MEMBER_SECRETS=alex:${SECRET_A},sam:${SECRET_B}`),
    )
    const { docker, calls } = createMemberDocker({ lookups: [runningCli] })
    const scripted = createScriptedPrompts()

    const exitCode = await runMemberRemove(
      "alex",
      { dir: targetDir },
      { prompts: scripted.prompts, docker, fetchFn: fetchOk },
    )

    expect(exitCode).toBe(0)
    expect(readFileSync(envFilePath, "utf8")).toBe(localEnv(`MEMBER_SECRETS=sam:${SECRET_B}`))
    expect(calls).toEqual(["lookup:vault-cortex", "rm:vault-cortex", "run:vault-cortex"])
    expect(scripted.logs).toEqual([
      "Starting container...",
      "Removed alex from .env, and the server restarted from it: the sign-ins approved with alex's secret ended at that start.",
    ])
    expect(scripted.outros).toEqual(["Member removed."])
  })

  it.each(OTHER_STORAGE_CASES)(
    "refuses a container on $label before writing .env or touching it",
    async ({ envContent, lookup, refusal }) => {
      const { targetDir, envFilePath } = makeInstall(envContent)
      const { docker, calls } = createMemberDocker({ lookups: [lookup] })
      const scripted = createScriptedPrompts()

      const exitCode = await runMemberRemove(
        "alex",
        { dir: targetDir },
        { prompts: scripted.prompts, docker, fetchFn: fetchNever },
      )

      expect(exitCode).toBe(1)
      expect(scripted.errors).toEqual([refusal(targetDir)])
      expect(calls).toEqual(["lookup:vault-cortex"])
      expect(readFileSync(envFilePath, "utf8")).toBe(envContent)
    },
  )

  it("re-creates a container on the CLI's volumes that has other mounts beside them", async () => {
    const envContent = remoteEnv("https://vault.example.com", `MEMBER_SECRETS=alex:${SECRET_A}`)
    const { targetDir, envFilePath } = makeInstall(envContent)
    const { docker, calls } = createMemberDocker({
      lookups: [
        remoteContainerWith([
          ...CLI_REMOTE_MOUNTS,
          { type: "bind", name: "", destination: "/etc/localtime" },
        ]),
      ],
    })
    const scripted = createScriptedPrompts()

    const exitCode = await runMemberRemove(
      "alex",
      { dir: targetDir },
      { prompts: scripted.prompts, docker, fetchFn: fetchOk },
    )

    expect(exitCode).toBe(0)
    expect(scripted.errors).toEqual([])
    expect(calls).toEqual(["lookup:vault-cortex", "rm:vault-cortex", "run:vault-cortex"])
    expect(readFileSync(envFilePath, "utf8")).toBe(
      remoteEnv("https://vault.example.com", "MEMBER_SECRETS="),
    )
  })

  it("re-creates a container on the volumes named for the INSTANCE_NAME in .env", async () => {
    const envContent = `${remoteEnv("https://vault.example.com", `MEMBER_SECRETS=alex:${SECRET_A}`)}INSTANCE_NAME=work\n`
    const { targetDir, envFilePath } = makeInstall(envContent)
    const { docker, calls } = createMemberDocker({
      lookups: [
        {
          kind: "found",
          container: installContainer({
            id: "work",
            name: "work",
            image: REMOTE_IMAGE,
            mounts: [
              { type: "volume", name: "work_vault_data", destination: "/vault" },
              { type: "volume", name: "work_mcp_data", destination: "/data" },
              {
                type: "volume",
                name: "work_obsidian_config",
                destination: "/home/obsidian/.config",
              },
            ],
          }),
        },
      ],
    })
    const scripted = createScriptedPrompts()

    const exitCode = await runMemberRemove(
      "alex",
      { dir: targetDir },
      { prompts: scripted.prompts, docker, fetchFn: fetchOk },
    )

    expect(exitCode).toBe(0)
    expect(scripted.errors).toEqual([])
    expect(calls).toEqual(["lookup:work", "rm:work", "run:work"])
    expect(readFileSync(envFilePath, "utf8")).toBe(
      `${remoteEnv("https://vault.example.com", "MEMBER_SECRETS=")}INSTANCE_NAME=work\n`,
    )
  })

  it("keeps an entry Compose would read differently when a running CLI container holds the name", async () => {
    const { docker, calls } = createMemberDocker({ lookups: [runningCli] })
    const envContent = localEnv(`MEMBER_SECRETS=alex:${SECRET_A},'Bo':${SECRET_B}`)

    const removed = await runRemove({ envContent, docker, fetchFn: fetchOk })

    expect(removed.exitCode).toBe(0)
    expect(removed.envContent).toBe(localEnv(`MEMBER_SECRETS='Bo':${SECRET_B}`))
    expect(calls).toEqual(["lookup:vault-cortex", "rm:vault-cortex", "run:vault-cortex"])
  })

  it("removes a stopped container before writing, and starts nothing", async () => {
    const { targetDir, envFilePath } = makeInstall(localEnv(`MEMBER_SECRETS=alex:${SECRET_A}`))
    const { docker, calls } = createMemberDocker({ lookups: [exitedCli] })
    const scripted = createScriptedPrompts()

    const exitCode = await runMemberRemove(
      "alex",
      { dir: targetDir },
      { prompts: scripted.prompts, docker, fetchFn: fetchNever },
    )

    expect(exitCode).toBe(0)
    expect(readFileSync(envFilePath, "utf8")).toBe(localEnv("MEMBER_SECRETS="))
    expect(calls).toEqual(["lookup:vault-cortex", "rm:vault-cortex"])
    expect(scripted.logs).toEqual([
      "Removed alex from .env, and removed the stopped container (its docker logs went with it), so Docker can't resume it with the old settings. The sign-ins approved with alex's secret end when the server next starts:\n" +
        `  npx vault-cortex@latest start --dir '${targetDir}'`,
    ])
  })

  it("says the container was already removed when .env changed after the removal", async () => {
    const envContent = localEnv(`MEMBER_SECRETS=alex:${SECRET_A}`)
    const { targetDir, envFilePath } = makeInstall(envContent)
    const { docker, calls } = createMemberDocker({ lookups: [exitedCli] })
    const scripted = createScriptedPrompts()
    changeEnvAfterFirstRead()

    const exitCode = await runMemberRemove(
      "alex",
      { dir: targetDir },
      { prompts: scripted.prompts, docker, fetchFn: fetchNever },
    )

    expect(exitCode).toBe(1)
    expect(calls).toEqual(["lookup:vault-cortex", "rm:vault-cortex"])
    expect(scripted.errors).toEqual([
      `${targetDir}/.env changed while the command ran, so nothing was written. The stopped container was already removed; the next start re-creates it from .env. Run the command again.`,
    ])
    expect(readFileSync(envFilePath, "utf8")).toBe(`${envContent}${OTHER_WRITER_LINE}`)
  })

  it("re-creates nothing and names no removed container when .env changed on a running install", async () => {
    const envContent = localEnv(`MEMBER_SECRETS=alex:${SECRET_A}`)
    const { targetDir, envFilePath } = makeInstall(envContent)
    const { docker, calls } = createMemberDocker({ lookups: [runningCli] })
    const scripted = createScriptedPrompts()
    changeEnvAfterFirstRead()

    const exitCode = await runMemberRemove(
      "alex",
      { dir: targetDir },
      { prompts: scripted.prompts, docker, fetchFn: fetchOk },
    )

    expect(exitCode).toBe(1)
    expect(calls).toEqual(["lookup:vault-cortex"])
    expect(scripted.errors).toEqual([
      `${targetDir}/.env changed while the command ran, so nothing was written. Run the command again.`,
    ])
    expect(readFileSync(envFilePath, "utf8")).toBe(`${envContent}${OTHER_WRITER_LINE}`)
  })

  it("refuses a .env that can't re-create a running container, writing nothing", async () => {
    const envContent = localEnv(`MEMBER_SECRETS=alex:${SECRET_A}`).replace(
      "PORT=8000",
      "PORT=99999",
    )
    const { targetDir, envFilePath } = makeInstall(envContent)
    const { docker, calls } = createMemberDocker({ lookups: [runningCli] })
    const scripted = createScriptedPrompts()

    const exitCode = await runMemberRemove(
      "alex",
      { dir: targetDir },
      { prompts: scripted.prompts, docker, fetchFn: fetchNever },
    )

    expect(exitCode).toBe(1)
    expect(scripted.errors).toEqual([
      `PORT "99999" is not a valid port — use a whole number between 1 and 65535, with no leading zero. Fix it in ${targetDir}/.env.`,
    ])
    expect(calls).toEqual(["lookup:vault-cortex"])
    expect(readFileSync(envFilePath, "utf8")).toBe(envContent)
  })

  it("deletes the entry and starts nothing when no container holds the name", async () => {
    const { targetDir, envFilePath } = makeInstall(localEnv(`MEMBER_SECRETS=alex:${SECRET_A}`))
    const { docker, calls } = createMemberDocker({ lookups: [{ kind: "none" }] })
    const scripted = createScriptedPrompts()

    const exitCode = await runMemberRemove(
      "alex",
      { dir: targetDir },
      { prompts: scripted.prompts, docker, fetchFn: fetchNever },
    )

    expect(exitCode).toBe(0)
    expect(readFileSync(envFilePath, "utf8")).toBe(localEnv("MEMBER_SECRETS="))
    expect(calls).toEqual(["lookup:vault-cortex", `compose-lookup:${targetDir}`])
    expect(scripted.logs).toEqual([
      "Removed alex from .env. The sign-ins approved with alex's secret end when the server next starts:\n" +
        startWaysLines(targetDir),
    ])
    expect(scripted.outros).toEqual(["Member removed."])
  })

  it("prints the sign-in steps when a remote server comes up in setup mode", async () => {
    const { targetDir } = makeInstall(
      remoteEnv("https://vault.example.com", `MEMBER_SECRETS=alex:${SECRET_A}`),
    )
    const { docker } = createMemberDocker({ lookups: [runningRemote] })
    const scripted = createScriptedPrompts()

    const exitCode = await runMemberRemove(
      "alex",
      { dir: targetDir },
      { prompts: scripted.prompts, docker, fetchFn: fetchSetup },
    )

    expect(exitCode).toBe(0)
    expect(scripted.warnings).toEqual([
      buildSetupModeMessage({ publicUrl: "https://vault.example.com", targetDir }),
    ])
    expect(scripted.logs).toEqual([
      "Starting container...",
      "Removed alex from .env. No one can use the vault until the Obsidian Sync sign-in above is done; the sign-ins approved with alex's secret end when the server starts after it.",
    ])
    expect(scripted.outros).toEqual(["Member removed."])
  })

  it("exits 1 and says when the sign-ins end if the health wait runs out", async () => {
    const { targetDir } = makeInstall(localEnv(`MEMBER_SECRETS=alex:${SECRET_A}`))
    const { docker } = createMemberDocker({ lookups: [runningCli] })
    const scripted = createScriptedPrompts()

    const exitCode = await runOnFakeTimers(() => {
      return runMemberRemove(
        "alex",
        { dir: targetDir },
        { prompts: scripted.prompts, docker, fetchFn: fetchNever },
      )
    })

    expect(exitCode).toBe(1)
    expect(scripted.warnings).toEqual([
      "Removed alex from .env, but the health wait ran out; the server may still be starting from it. If it starts, the sign-ins approved with alex's secret end before it accepts any request.\n" +
        `Watch it with: npx vault-cortex@latest logs --dir '${targetDir}' --follow`,
    ])
    expect(scripted.outros).toEqual([])
  })

  it("writes nothing when the stopped container can't be removed", async () => {
    const envContent = localEnv(`MEMBER_SECRETS=alex:${SECRET_A}`)
    const { targetDir, envFilePath } = makeInstall(envContent)
    const { docker } = createMemberDocker({
      lookups: [exitedCli],
      overrides: { stopAndRemoveContainer: () => false },
    })
    const scripted = createScriptedPrompts()

    const exitCode = await runMemberRemove(
      "alex",
      { dir: targetDir },
      { prompts: scripted.prompts, docker, fetchFn: fetchNever },
    )

    expect(exitCode).toBe(1)
    expect(readFileSync(envFilePath, "utf8")).toBe(envContent)
    expect(scripted.errors).toEqual([
      "Could not remove the container — check: docker rm -f vault-cortex\nNothing was written, so the member is still listed.",
    ])
  })

  it("refuses a name that is not listed without removing a stopped container", async () => {
    const envContent = localEnv(`MEMBER_SECRETS=alex:${SECRET_A},sam:${SECRET_B}`)
    const { targetDir, envFilePath } = makeInstall(envContent)
    const { docker, calls } = createMemberDocker({ lookups: [exitedCli] })
    const scripted = createScriptedPrompts()

    const exitCode = await runMemberRemove(
      "bbo",
      { dir: targetDir },
      { prompts: scripted.prompts, docker, fetchFn: fetchNever },
    )

    expect(exitCode).toBe(1)
    expect(calls).toEqual(["lookup:vault-cortex"])
    expect(readFileSync(envFilePath, "utf8")).toBe(envContent)
    expect(scripted.errors).toEqual([
      `No member named "bbo" in ${targetDir}/.env. Members: alex, sam.\n` +
        "If an earlier member remove saved this removal but the server wasn't re-created, apply it with:\n" +
        `  npx vault-cortex@latest restart --dir '${targetDir}'`,
    ])
  })

  it("deletes a bad hand-typed entry the server refuses, and every entry with the name", async () => {
    const { targetDir, envFilePath } = makeInstall(
      localEnv(`MEMBER_SECRETS=alex:short,sam:${SECRET_B},alex:${SECRET_A}`),
    )
    const { docker } = createMemberDocker({ lookups: [{ kind: "none" }] })

    const exitCode = await runMemberRemove(
      "alex",
      { dir: targetDir },
      {
        prompts: createScriptedPrompts().prompts,
        docker,
        fetchFn: fetchNever,
      },
    )

    expect(exitCode).toBe(0)
    expect(readFileSync(envFilePath, "utf8")).toBe(localEnv(`MEMBER_SECRETS=sam:${SECRET_B}`))
  })

  it("refuses when the list left would still be refused by the server", async () => {
    const envContent = localEnv(`MEMBER_SECRETS=alex:${SECRET_A},sam:short`)
    const { targetDir, envFilePath } = makeInstall(envContent)
    const { docker } = createMemberDocker({ lookups: [{ kind: "none" }] })
    const scripted = createScriptedPrompts()

    const exitCode = await runMemberRemove(
      "alex",
      { dir: targetDir },
      { prompts: scripted.prompts, docker, fetchFn: fetchNever },
    )

    expect(exitCode).toBe(1)
    expect(readFileSync(envFilePath, "utf8")).toBe(envContent)
    expect(scripted.errors).toEqual([
      `MEMBER_SECRETS entry 2 has a secret shorter than 32 characters. Fix it in ${targetDir}/.env.`,
    ])
  })

  it("refuses an entry with no colon, which has no name to match", async () => {
    const envContent = localEnv(`MEMBER_SECRETS=alex:${SECRET_A},${SECRET_B}`)
    const { targetDir, envFilePath } = makeInstall(envContent)
    const { docker } = createMemberDocker({ lookups: [{ kind: "none" }] })
    const scripted = createScriptedPrompts()

    const exitCode = await runMemberRemove(
      "alex",
      { dir: targetDir },
      { prompts: scripted.prompts, docker, fetchFn: fetchNever },
    )

    expect(exitCode).toBe(1)
    expect(readFileSync(envFilePath, "utf8")).toBe(envContent)
    expect(scripted.errors).toEqual([
      `MEMBER_SECRETS entry 2 must be in the form name:secret. Fix it in ${targetDir}/.env.`,
    ])
  })

  it("says no members are saved when it refuses a name on an empty list", async () => {
    const { targetDir } = makeInstall(localEnv())
    const { docker } = createMemberDocker({ lookups: [{ kind: "none" }] })
    const scripted = createScriptedPrompts()

    const exitCode = await runMemberRemove(
      "alex",
      { dir: targetDir },
      { prompts: scripted.prompts, docker, fetchFn: fetchNever },
    )

    expect(exitCode).toBe(1)
    expect(scripted.errors).toEqual([
      `No member named "alex" in ${targetDir}/.env. No members are saved in ${targetDir}/.env.\n` +
        "If an earlier member remove saved this removal but the server wasn't re-created, apply it with:\n" +
        `  npx vault-cortex@latest restart --dir '${targetDir}'`,
    ])
  })

  it("shows an invisible character in a listed name as its code point", async () => {
    const hiddenName = `sa${String.fromCodePoint(0x200b)}m`
    const { targetDir } = makeInstall(localEnv(`MEMBER_SECRETS=${hiddenName}:${SECRET_B}`))
    const { docker } = createMemberDocker({ lookups: [{ kind: "none" }] })
    const scripted = createScriptedPrompts()

    await runMemberRemove(
      "sam",
      { dir: targetDir },
      { prompts: scripted.prompts, docker, fetchFn: fetchNever },
    )

    expect(scripted.errors).toEqual([
      `No member named "sam" in ${targetDir}/.env. Members: sa\\u{200B}m.\n` +
        "If an earlier member remove saved this removal but the server wasn't re-created, apply it with:\n" +
        `  npx vault-cortex@latest restart --dir '${targetDir}'`,
    ])
  })

  it("removes a name holding an invisible character when typed as it is shown", async () => {
    const hiddenName = `sa${String.fromCodePoint(0x200b)}m`
    const { targetDir, envFilePath } = makeInstall(
      localEnv(`MEMBER_SECRETS=alex:${SECRET_A},${hiddenName}:${SECRET_B}`),
    )
    const { docker } = createMemberDocker({ lookups: [{ kind: "none" }] })

    const exitCode = await runMemberRemove(
      "sa\\u{200B}m",
      { dir: targetDir },
      {
        prompts: createScriptedPrompts().prompts,
        docker,
        fetchFn: fetchNever,
      },
    )

    expect(exitCode).toBe(0)
    expect(readFileSync(envFilePath, "utf8")).toBe(localEnv(`MEMBER_SECRETS=alex:${SECRET_A}`))
  })

  it("says the removal is saved and the person can still sign in when Docker can't list its ports", async () => {
    const { targetDir, envFilePath } = makeInstall(localEnv(`MEMBER_SECRETS=alex:${SECRET_A}`))
    const { docker, calls } = createMemberDocker({
      lookups: [runningCli],
      overrides: { publishedHostPorts: () => undefined },
    })
    const scripted = createScriptedPrompts()

    const exitCode = await runMemberRemove(
      "alex",
      { dir: targetDir },
      { prompts: scripted.prompts, docker, fetchFn: fetchNever },
    )

    expect(exitCode).toBe(1)
    expect(readFileSync(envFilePath, "utf8")).toBe(localEnv("MEMBER_SECRETS="))
    expect(calls).toEqual(["lookup:vault-cortex", "lookup:vault-cortex"])
    expect(scripted.errors).toEqual([
      "Docker did not say which ports its containers publish, so the CLI can't tell whether port 8000 is free.\n" +
        "Your current server, if any, is still running.\n" +
        "Check that Docker is working, then run:\n" +
        `  npx vault-cortex@latest restart --dir '${targetDir}'`,
    ])
    expect(scripted.warnings).toEqual([
      "Removed alex from .env, but the server was not re-created. The old container still runs with the old settings, so alex can still sign in until it is re-created.\n" +
        `Fix the problem above, then apply the change with:\n  npx vault-cortex@latest restart --dir '${targetDir}'`,
    ])
  })

  it("says the old container still accepts the person when the start stops before removing it", async () => {
    const { targetDir } = makeInstall(localEnv(`MEMBER_SECRETS=alex:${SECRET_A}`))
    const { docker } = createMemberDocker({
      lookups: [runningCli],
      overrides: { stopAndRemoveContainer: () => false },
    })
    const scripted = createScriptedPrompts()

    const exitCode = await runMemberRemove(
      "alex",
      { dir: targetDir },
      { prompts: scripted.prompts, docker, fetchFn: fetchOk },
    )

    expect(exitCode).toBe(1)
    expect(scripted.warnings).toEqual([
      "Removed alex from .env, but the server was not re-created. The old container still runs with the old settings, so alex can still sign in until it is re-created.\n" +
        `Fix the problem above, then apply the change with:\n  npx vault-cortex@latest restart --dir '${targetDir}'`,
    ])
  })

  it("exits 1 when the new container keeps restarting", async () => {
    const { targetDir } = makeInstall(localEnv(`MEMBER_SECRETS=alex:${SECRET_A}`))
    const { docker } = createMemberDocker({
      lookups: [runningCli],
      overrides: {
        containerState: async () => ({
          running: false,
          restartCount: 2,
          startedAt: "2026-12-21T20:00:00Z",
          finishedAt: "2026-12-21T20:00:05Z",
        }),
        earlierRunLogLines: async () => ["boot failed"],
      },
    })
    const scripted = createScriptedPrompts()

    const exitCode = await runOnFakeTimers(() => {
      return runMemberRemove(
        "alex",
        { dir: targetDir },
        { prompts: scripted.prompts, docker, fetchFn: fetchNever },
      )
    })

    expect(exitCode).toBe(1)
    expect(scripted.warnings).toEqual([
      restartLoopWarning(targetDir),
      "Removed alex from .env, but the new container kept restarting (see the error above).",
    ])
    expect(scripted.outros).toEqual([])
  })

  it("reports a start that throws, with the removal saved", async () => {
    const { targetDir, envFilePath } = makeInstall(localEnv(`MEMBER_SECRETS=alex:${SECRET_A}`))
    const { docker } = createMemberDocker({
      lookups: [runningCli],
      overrides: {
        dockerRun: () => {
          // Start reports its own failures as a status; this stands in for a throw it doesn't foresee.
          throw new Error("unexpected failure")
        },
      },
    })
    const scripted = createScriptedPrompts()

    const exitCode = await runMemberRemove(
      "alex",
      { dir: targetDir },
      { prompts: scripted.prompts, docker, fetchFn: fetchOk },
    )

    expect(exitCode).toBe(1)
    expect(readFileSync(envFilePath, "utf8")).toBe(localEnv("MEMBER_SECRETS="))
    expect(scripted.warnings).toEqual([
      "Removed alex from .env, but the start did not complete: unexpected failure\n" +
        `Fix the problem above, then apply the change with:\n  npx vault-cortex@latest restart --dir '${targetDir}'`,
    ])
  })

  it("says no server is running when docker run fails after the old container's removal", async () => {
    const { targetDir } = makeInstall(localEnv(`MEMBER_SECRETS=alex:${SECRET_A}`))
    const { docker, calls } = createMemberDocker({
      lookups: [runningCli, { kind: "none" }],
      overrides: { dockerRun: () => false },
    })
    const scripted = createScriptedPrompts()

    const exitCode = await runMemberRemove(
      "alex",
      { dir: targetDir },
      { prompts: scripted.prompts, docker, fetchFn: fetchOk },
    )

    expect(exitCode).toBe(1)
    expect(calls).toEqual(["lookup:vault-cortex", "rm:vault-cortex", "lookup:vault-cortex"])
    expect(scripted.warnings).toEqual([
      "Removed alex from .env, but the server was not re-created. No server is running.\n" +
        `Fix the problem above, then apply the change with:\n  npx vault-cortex@latest restart --dir '${targetDir}'`,
    ])
  })

  it("says Docker did not answer when the old container can't be read after a failed start", async () => {
    const { targetDir } = makeInstall(localEnv(`MEMBER_SECRETS=alex:${SECRET_A}`))
    const { docker, calls } = createMemberDocker({
      lookups: [runningCli, { kind: "unknown" }],
      overrides: { dockerRun: () => false },
    })
    const scripted = createScriptedPrompts()

    const exitCode = await runMemberRemove(
      "alex",
      { dir: targetDir },
      { prompts: scripted.prompts, docker, fetchFn: fetchOk },
    )

    expect(exitCode).toBe(1)
    expect(calls).toEqual(["lookup:vault-cortex", "rm:vault-cortex", "lookup:vault-cortex"])
    expect(scripted.warnings).toEqual([
      "Removed alex from .env, but the server was not re-created. Docker did not say whether the old container is still there.\n" +
        `Fix the problem above, then apply the change with:\n  npx vault-cortex@latest restart --dir '${targetDir}'`,
    ])
  })

  it("names the remote guide in a remote install's start lines when no container holds the name", async () => {
    const { targetDir, envFilePath } = makeInstall(
      remoteEnv("https://vault.example.com", `MEMBER_SECRETS=alex:${SECRET_A}`),
    )
    const { docker } = createMemberDocker({ lookups: [{ kind: "none" }] })
    const scripted = createScriptedPrompts()

    const exitCode = await runMemberRemove(
      "alex",
      { dir: targetDir },
      { prompts: scripted.prompts, docker, fetchFn: fetchNever },
    )

    expect(exitCode).toBe(0)
    expect(readFileSync(envFilePath, "utf8")).toBe(
      remoteEnv("https://vault.example.com", "MEMBER_SECRETS="),
    )
    expect(scripted.logs).toEqual([
      "Removed alex from .env. The sign-ins approved with alex's secret end when the server next starts:\n" +
        startWaysLines(targetDir, "remote"),
    ])
  })
})

/** Runs `member remove` and returns what it printed and whether .env was left alone. */
const runRemove = async (params: {
  envContent: string
  docker: DockerRunner
  name?: string
  withComposeFile?: boolean
  fetchFn?: typeof fetch
}) => {
  const { targetDir, envFilePath } = makeInstall(params.envContent)

  if (params.withComposeFile) addComposeFile(targetDir)
  const scripted = createScriptedPrompts()
  const exitCode = await runMemberRemove(
    params.name ?? "alex",
    { dir: targetDir },
    { prompts: scripted.prompts, docker: params.docker, fetchFn: params.fetchFn ?? fetchNever },
  )
  return {
    exitCode,
    targetDir,
    scripted,
    envUnchanged: readFileSync(envFilePath, "utf8") === params.envContent,
    envContent: readFileSync(envFilePath, "utf8"),
  }
}

describe("runMemberRemove on a Docker Compose install or without Docker", () => {
  const listedEnv = localEnv(`MEMBER_SECRETS=alex:${SECRET_A}`)

  it("refuses a Compose container's install, linking its guide's Restart section", async () => {
    const { docker, calls } = createMemberDocker({ lookups: [runningCompose()] })

    const removed = await runRemove({ envContent: listedEnv, docker })

    expect(removed.exitCode).toBe(1)
    expect(removed.envUnchanged).toBe(true)
    expect(calls).toEqual(["lookup:vault-cortex"])
    expect(removed.scripted.errors).toEqual([
      "This install is managed by Docker Compose, and the vault-cortex commands can't change a Compose install's server. Nothing was changed. To remove a member, delete their entry from MEMBER_SECRETS where your Compose project reads it (its .env in the setup guide), then apply it with docker compose up -d, as its setup guide shows:\n" +
        "  https://github.com/aliasunder/vault-cortex/blob/main/deploy/local/README.md#restart",
    ])
  })

  it("refuses a folder holding a Compose file with no container, adding the CLI's start", async () => {
    const { docker } = createMemberDocker({ lookups: [{ kind: "none" }] })

    const removed = await runRemove({ envContent: listedEnv, docker, withComposeFile: true })

    expect(removed.exitCode).toBe(1)
    expect(removed.envUnchanged).toBe(true)
    expect(removed.scripted.errors).toEqual([
      "This install is managed by Docker Compose, and the vault-cortex commands can't change a Compose install's server. Nothing was changed. To remove a member, delete their entry from MEMBER_SECRETS where your Compose project reads it (its .env in the setup guide), then apply it with docker compose up -d, as its setup guide shows:\n" +
        "  https://github.com/aliasunder/vault-cortex/blob/main/deploy/local/README.md#restart\n" +
        "If you run this install with the CLI instead (its folder holds a Compose file), start it, then run this command again:\n" +
        `  npx vault-cortex@latest start --dir '${removed.targetDir}'`,
    ])
  })

  it("refuses a Compose container labelled with the folder when none holds the name", async () => {
    const { docker } = createMemberDocker({ lookups: [{ kind: "none" }], composeLookup: "found" })

    const removed = await runRemove({ envContent: listedEnv, docker })

    expect(removed.exitCode).toBe(1)
    expect(removed.envUnchanged).toBe(true)
    expect(removed.scripted.errors).toEqual([
      "This install is managed by Docker Compose, and the vault-cortex commands can't change a Compose install's server. Nothing was changed. To remove a member, delete their entry from MEMBER_SECRETS where your Compose project reads it (its .env in the setup guide), then apply it with docker compose up -d, as its setup guide shows:\n" +
        "  https://github.com/aliasunder/vault-cortex/blob/main/deploy/local/README.md#restart",
    ])
  })

  it("refuses while Docker does not answer, reading no container", async () => {
    const { docker, calls } = createUnansweredDocker()

    const removed = await runRemove({ envContent: listedEnv, docker })

    expect(removed.exitCode).toBe(1)
    expect(removed.envUnchanged).toBe(true)
    expect(calls).toEqual([])
    expect(removed.scripted.errors).toEqual([
      buildDaemonUnavailableMessage({ daemonStatus: "not-running" }),
    ])
  })

  it("refuses a folder holding a Compose file while Docker does not answer, adding the CLI's start", async () => {
    const { docker, calls } = createUnansweredDocker()

    const removed = await runRemove({ envContent: listedEnv, docker, withComposeFile: true })

    expect(removed.exitCode).toBe(1)
    expect(removed.envUnchanged).toBe(true)
    expect(calls).toEqual([])
    expect(removed.scripted.errors).toEqual([
      "This install is managed by Docker Compose, and the vault-cortex commands can't change a Compose install's server. Nothing was changed. To remove a member, delete their entry from MEMBER_SECRETS where your Compose project reads it (its .env in the setup guide), then apply it with docker compose up -d, as its setup guide shows:\n" +
        "  https://github.com/aliasunder/vault-cortex/blob/main/deploy/local/README.md#restart\n" +
        "If you run this install with the CLI instead (its folder holds a Compose file), start it, then run this command again:\n" +
        `  npx vault-cortex@latest start --dir '${removed.targetDir}'`,
    ])
  })

  it("refuses with no container when another entry would be read differently by Compose", async () => {
    const { docker } = createMemberDocker({ lookups: [{ kind: "none" }] })
    const envContent = localEnv(`MEMBER_SECRETS=alex:${SECRET_A},bo:${SECRET_B}$x`)

    const removed = await runRemove({ envContent, docker })

    expect(removed.exitCode).toBe(1)
    expect(removed.envUnchanged).toBe(true)
    expect(removed.scripted.errors).toEqual([
      `The entry for "bo" in MEMBER_SECRETS would hold a $, a # after a space, or a quote at the start of the list, which Docker Compose reads differently from the CLI. Nothing was changed.\n` +
        noContainerRemedy(removed.targetDir),
    ])
  })

  it("removes, with no container, the one entry Compose would read differently", async () => {
    const { docker } = createMemberDocker({ lookups: [{ kind: "none" }] })
    const envContent = localEnv(`MEMBER_SECRETS=alex:${SECRET_A},bo:${SECRET_B}$x`)

    const removed = await runRemove({ envContent, docker, name: "bo" })

    expect(removed.exitCode).toBe(0)
    expect(removed.envContent).toBe(localEnv(`MEMBER_SECRETS=alex:${SECRET_A}`))
  })
})

describe("runMemberRemove on a member line with spaces before it", () => {
  // Deleting only the # of the template's commented line leaves a space, and docker run reads the line.
  it.each([
    {
      label: "the only line naming the member",
      memberLines: ` MEMBER_SECRETS=alex:${SECRET_A}`,
      emptiedLines: "MEMBER_SECRETS=",
    },
    {
      label: "a second line naming the member",
      memberLines: `MEMBER_SECRETS=alex:${SECRET_A}\n MEMBER_SECRETS=alex:${SECRET_A}`,
      emptiedLines: "MEMBER_SECRETS=\nMEMBER_SECRETS=",
    },
  ])(
    "removes the member from $label and re-creates the server",
    async ({ memberLines, emptiedLines }) => {
      const { docker, calls } = createMemberDocker({ lookups: [runningCli] })

      const removed = await runRemove({
        envContent: localEnv(memberLines),
        docker,
        fetchFn: fetchOk,
      })

      expect(removed.exitCode).toBe(0)
      expect(removed.scripted.errors).toEqual([])
      expect(removed.envContent).toBe(localEnv(emptiedLines))
      expect(calls).toEqual(["lookup:vault-cortex", "rm:vault-cortex", "run:vault-cortex"])
    },
  )
})

describe("runMemberRemove for a name the CLI doesn't find", () => {
  it("names the line only Compose may read, not a missing member, when no container holds the name", async () => {
    const { docker, calls } = createMemberDocker({ lookups: [{ kind: "none" }] })

    const removed = await runRemove({
      envContent: localEnv(`MEMBER_SECRETS: alex:${SECRET_A}`),
      docker,
    })

    expect(removed.exitCode).toBe(1)
    expect(removed.scripted.errors).toEqual([
      `A line in ${removed.targetDir}/.env could set MEMBER_SECRETS in a form the CLI doesn't read, and Docker Compose may read that line. The CLI reads only MEMBER_SECRETS= at the start of a line (spaces or tabs before it are fine), with no export before the name, no space or colon after it, no quote before it in a comment, and no carriage return or Unicode line break inside the value. Nothing was changed.\n` +
        "Rewrite that line to start with MEMBER_SECRETS=, or delete it, then run the command again.",
    ])
    expect(removed.envUnchanged).toBe(true)
    expect(calls).toEqual(["lookup:vault-cortex", `compose-lookup:${removed.targetDir}`])
  })

  it("says the name isn't listed when another entry only holds text Compose reads differently", async () => {
    const { docker } = createMemberDocker({ lookups: [{ kind: "none" }] })

    const removed = await runRemove({
      envContent: localEnv(`MEMBER_SECRETS=a$b:${SECRET_B}`),
      docker,
    })

    expect(removed.exitCode).toBe(1)
    expect(removed.scripted.errors).toEqual([
      `No member named "alex" in ${removed.targetDir}/.env. Members: a$b.\n` +
        "If an earlier member remove saved this removal but the server wasn't re-created, apply it with:\n" +
        `  npx vault-cortex@latest restart --dir '${removed.targetDir}'`,
    ])
  })
})

describe("runMemberRemove when the start stops before removing a stopped old container", () => {
  it("says the old container would let the person back in if Docker resumed it", async () => {
    const { targetDir } = makeInstall(localEnv(`MEMBER_SECRETS=alex:${SECRET_A}`))
    const { docker } = createMemberDocker({
      lookups: [runningCli, exitedCli],
      overrides: { stopAndRemoveContainer: () => false },
    })
    const scripted = createScriptedPrompts()

    const exitCode = await runMemberRemove(
      "alex",
      { dir: targetDir },
      { prompts: scripted.prompts, docker, fetchFn: fetchOk },
    )

    expect(exitCode).toBe(1)
    expect(scripted.warnings).toEqual([
      "Removed alex from .env, but the server was not re-created. The old container is stopped with the old settings, and would let alex back in if Docker resumed it.\n" +
        `Fix the problem above, then apply the change with:\n  npx vault-cortex@latest restart --dir '${targetDir}'`,
    ])
  })
})

/** The warning of `member list` for a .env with a MEMBER_SECRETS line in a form the CLI doesn't read. */
const unreadMemberLineWarning = (targetDir: string): string => {
  return `A line in ${targetDir}/.env could set MEMBER_SECRETS in a form the CLI doesn't read, and Docker Compose may read that line. The CLI reads only MEMBER_SECRETS= at the start of a line (spaces or tabs before it are fine), with no export before the name, no space or colon after it, no quote before it in a comment, and no carriage return or Unicode line break inside the value. A member on that line may be missing from this list.`
}

describe("runMemberList", () => {
  it("prints each saved name on its own line", async () => {
    const { targetDir } = makeInstall(
      localEnv(`MEMBER_SECRETS=alex:${SECRET_A},Sam Lee:${SECRET_B}`),
    )
    const scripted = createScriptedPrompts()

    const exitCode = await runMemberList({ dir: targetDir }, { prompts: scripted.prompts })

    expect(exitCode).toBe(0)
    expect(scripted.logs).toEqual([`Members saved in ${targetDir}/.env:`])
    expect(scripted.prints).toEqual(["alex\nSam Lee"])
    expect(scripted.outros).toEqual(["2 members."])
  })

  it("counts a single member in the singular", async () => {
    const { targetDir } = makeInstall(localEnv(`MEMBER_SECRETS=alex:${SECRET_A}`))
    const scripted = createScriptedPrompts()

    const exitCode = await runMemberList({ dir: targetDir }, { prompts: scripted.prompts })

    expect(exitCode).toBe(0)
    expect(scripted.prints).toEqual(["alex"])
    expect(scripted.outros).toEqual(["1 member."])
  })

  it("says no members are saved for the template's commented line", async () => {
    const { targetDir } = makeInstall(localEnv())
    const scripted = createScriptedPrompts()

    const exitCode = await runMemberList({ dir: targetDir }, { prompts: scripted.prompts })

    expect(exitCode).toBe(0)
    expect(scripted.logs).toEqual([`No members are saved in ${targetDir}/.env.`])
    expect(scripted.prints).toEqual([])
    expect(scripted.outros).toEqual(["Done."])
  })

  it("prints a name from a line with a space before it, without a warning", async () => {
    const { targetDir } = makeInstall(localEnv(` MEMBER_SECRETS=alex:${SECRET_A}`))
    const scripted = createScriptedPrompts()

    const exitCode = await runMemberList({ dir: targetDir }, { prompts: scripted.prompts })

    expect(exitCode).toBe(0)
    expect(scripted.warnings).toEqual([])
    expect(scripted.prints).toEqual(["alex"])
  })

  it("warns, and does not say there are no members, when .env lists them in a form the CLI doesn't read", async () => {
    const { targetDir } = makeInstall(localEnv(`MEMBER_SECRETS: alex:${SECRET_A}`))
    const scripted = createScriptedPrompts()

    const exitCode = await runMemberList({ dir: targetDir }, { prompts: scripted.prompts })

    expect(exitCode).toBe(0)
    expect(scripted.warnings).toEqual([unreadMemberLineWarning(targetDir)])
    expect(scripted.logs).toEqual([])
    expect(scripted.prints).toEqual([])
    expect(scripted.outros).toEqual(["Done."])
  })

  it("warns, and still prints the names it reads, when another line is in a form the CLI doesn't read", async () => {
    const { targetDir } = makeInstall(
      localEnv(`MEMBER_SECRETS=sam:${SECRET_B}\nexport MEMBER_SECRETS=alex:${SECRET_A}`),
    )
    const scripted = createScriptedPrompts()

    const exitCode = await runMemberList({ dir: targetDir }, { prompts: scripted.prompts })

    expect(exitCode).toBe(0)
    expect(scripted.warnings).toEqual([unreadMemberLineWarning(targetDir)])
    expect(scripted.logs).toEqual([`Members saved in ${targetDir}/.env:`])
    expect(scripted.prints).toEqual(["sam"])
    expect(scripted.outros).toEqual(["1 member."])
  })

  it("exits 1 with the problem when the saved value is one the server would refuse", async () => {
    const { targetDir } = makeInstall(localEnv(`MEMBER_SECRETS=alex:${SECRET_A},alex:${SECRET_B}`))
    const scripted = createScriptedPrompts()

    const exitCode = await runMemberList({ dir: targetDir }, { prompts: scripted.prompts })

    expect(exitCode).toBe(1)
    expect(scripted.errors).toEqual([
      `MEMBER_SECRETS lists the name "alex" twice. Fix it in ${targetDir}/.env.`,
    ])
  })
})

describe("runMemberGetSecret", () => {
  /** Runs `member get-secret` on a terminal with a working clipboard, and returns what it printed and copied. */
  const runGet = async (
    params: {
      name?: string
      envContent?: string
      flags?: MemberGetSecretFlags
      clipboard?: Clipboard
      outputIsTerminal?: boolean
      answers?: ScriptedAnswer[]
    } = {},
  ) => {
    const { name = "alex", flags, outputIsTerminal = true } = params
    const { envContent = localEnv(`MEMBER_SECRETS=sam:${SECRET_B},alex:${SECRET_A}`) } = params
    const { targetDir } = makeInstall(envContent)
    const scripted = createScriptedPrompts(params.answers)
    const recording = createRecordingClipboard()
    const exitCode = await runMemberGetSecret(
      name,
      { dir: targetDir, ...flags },
      {
        prompts: scripted.prompts,
        clipboard: params.clipboard ?? recording.clipboard,
        outputIsTerminal,
      },
    )
    return { exitCode, targetDir, scripted, copiedTexts: recording.copiedTexts }
  }

  it.each([
    { label: "at a terminal", outputIsTerminal: true },
    { label: "with redirected output, as an agent runs it", outputIsTerminal: false },
  ])("copies that member's secret without showing it $label", async ({ outputIsTerminal }) => {
    const got = await runGet({ outputIsTerminal })

    expect(got.exitCode).toBe(0)
    expect(got.copiedTexts).toEqual([SECRET_A])
    expect(got.scripted.successes).toEqual([
      "alex's secret is on your clipboard.\nSend it to alex first, then this address: http://localhost:8000/mcp",
    ])
    expect(got.scripted.logs).toEqual(["The secret works once the server runs with this .env."])
    expect(got.scripted.warnings).toEqual([LOOPBACK_NOTE])
    expect(got.scripted.outros).toEqual(["Done."])
    expect(allOutput(got.scripted)).not.toContain(SECRET_A)
  })

  it("shows the secret alone on its line with --show, and copies nothing", async () => {
    const got = await runGet({ flags: { show: true } })

    expect(got.exitCode).toBe(0)
    expect(got.copiedTexts).toEqual([])
    expect(got.scripted.prints).toEqual([
      `Nothing copied. alex's secret:\n  ${SECRET_A}\nSend it to alex with this address: http://localhost:8000/mcp`,
    ])
    expect(got.scripted.logs).toEqual(["The secret works once the server runs with this .env."])
    expect(allOutput(got.scripted)).not.toContain(SECRET_B)
  })

  it("refuses --show with redirected output", async () => {
    const got = await runGet({ flags: { show: true }, outputIsTerminal: false })

    expect(got.exitCode).toBe(1)
    expect(got.scripted.errors).toEqual([showNeedsTerminal])
    expect(allOutput(got.scripted)).not.toContain(SECRET_A)
  })

  it.each([
    { label: "no clipboard program is found", clipboard: noClipboard },
    { label: "the clipboard program takes nothing", clipboard: failingClipboard },
  ])("asks when $label, and shows the secret after a yes", async ({ clipboard }) => {
    const got = await runGet({ clipboard, answers: [true] })

    expect(got.exitCode).toBe(0)
    expect(got.scripted.confirmCalls).toEqual([
      { message: "No clipboard here. Show alex's secret on this screen?", initialValue: false },
    ])
    expect(got.scripted.prints).toEqual([
      `Nothing copied. alex's secret:\n  ${SECRET_A}\nSend it to alex with this address: http://localhost:8000/mcp`,
    ])
    expect(got.scripted.logs).toEqual(["The secret works once the server runs with this .env."])
    expect(allOutput(got.scripted)).not.toContain(SECRET_B)
  })

  it.each([
    {
      label: "after a no",
      answers: [false],
      outputIsTerminal: true,
      text: "Nothing copied or shown.",
    },
    {
      label: "with redirected output, where nobody can answer",
      answers: [],
      outputIsTerminal: false,
      text: "Nothing copied: no clipboard here.",
    },
  ])("shows no secret without a clipboard $label, exits 1 and names --show", async (getCase) => {
    const { answers, outputIsTerminal, text } = getCase

    const got = await runGet({ clipboard: noClipboard, answers, outputIsTerminal })

    expect(got.exitCode).toBe(1)
    expect(got.scripted.confirmCalls.length).toBe(answers.length)
    expect(got.scripted.errors).toEqual([
      `${text} To see alex's secret, run this in your own terminal:\n` +
        `  npx vault-cortex@latest member get-secret 'alex' --dir '${got.targetDir}' --show`,
    ])
    expect(got.scripted.successes).toEqual([])
    expect(allOutput(got.scripted)).not.toContain(SECRET_A)
  })

  it.each([
    { label: "is missing", publicUrlLine: "" },
    // Plain http to another machine: the server refuses to start on it.
    {
      label: "is one the server would refuse",
      publicUrlLine: "PUBLIC_URL=http://192.168.1.5:8000\n",
    },
  ])("says where the address comes from when PUBLIC_URL $label", async ({ publicUrlLine }) => {
    const got = await runGet({
      envContent: localEnv(`MEMBER_SECRETS=alex:${SECRET_A}`).replace(
        "PUBLIC_URL=http://localhost:8000\n",
        publicUrlLine,
      ),
    })

    expect(got.exitCode).toBe(0)
    expect(got.scripted.successes).toEqual([
      "alex's secret is on your clipboard.\n" +
        `Send it to alex first, then this address: PUBLIC_URL in ${got.targetDir}/.env, with /mcp at its end`,
    ])
    expect(got.scripted.warnings).toEqual([])
  })

  it("links the remote guide's sharing section in a remote install's loopback note", async () => {
    const got = await runGet({
      envContent: remoteEnv("http://localhost:8000", `MEMBER_SECRETS=alex:${SECRET_A}`),
    })

    expect(got.scripted.warnings).toEqual([
      "http://localhost:8000/mcp works only on this computer. For another computer, give the server an https address:\n" +
        "  https://github.com/aliasunder/vault-cortex/blob/main/deploy/remote/README.md#sharing-a-vault-with-several-people",
    ])
  })

  it("refuses a name that is not listed, with the names that are", async () => {
    const got = await runGet({ name: "Alex" })

    expect(got.exitCode).toBe(1)
    expect(got.copiedTexts).toEqual([])
    expect(got.scripted.errors).toEqual([
      `No member named "Alex" in ${got.targetDir}/.env. Members: sam, alex.`,
    ])
  })

  it("warns that a line it doesn't read could hold the name", async () => {
    const got = await runGet({ envContent: localEnv(`export MEMBER_SECRETS=alex:${SECRET_A}`) })

    expect(got.exitCode).toBe(1)
    expect(got.scripted.warnings).toEqual([unreadMemberLineWarning(got.targetDir)])
    expect(got.scripted.errors).toEqual([
      `No member named "alex" in ${got.targetDir}/.env. No members are saved in ${got.targetDir}/.env.`,
    ])
  })

  it("exits 1 with the problem when the server would refuse the list", async () => {
    const got = await runGet({ envContent: localEnv("MEMBER_SECRETS=alex:short") })

    expect(got.exitCode).toBe(1)
    expect(got.copiedTexts).toEqual([])
    expect(got.scripted.errors).toEqual([
      `MEMBER_SECRETS entry 1 has a secret shorter than 32 characters. Fix it in ${got.targetDir}/.env.`,
    ])
  })

  it("refuses a blank name", async () => {
    const got = await runGet({ name: "  " })

    expect(got.exitCode).toBe(1)
    expect(got.scripted.errors).toEqual(["A member's name can't be empty."])
  })

  it("exits 1 for a folder without a .env", async () => {
    const targetDir = join(tmpdir(), "vault-cli-member-missing")
    const scripted = createScriptedPrompts()

    const exitCode = await runMemberGetSecret(
      "alex",
      { dir: targetDir },
      { prompts: scripted.prompts, clipboard: noClipboard, outputIsTerminal: true },
    )

    expect(exitCode).toBe(1)
    expect(scripted.errors).toEqual([noEnvFoundMessage(targetDir)])
  })
})

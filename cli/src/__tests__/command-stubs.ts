import type { Clipboard } from "../adapters/clipboard.js"
import {
  LOCAL_IMAGE,
  type DockerLogsParams,
  type DockerRunner,
  type DockerRunParams,
  type InstallContainer,
} from "../adapters/docker.js"
import type { Prompts, SelectOption } from "../adapters/prompts.js"
import { vi } from "vitest"

/**
 * One canned reply for one interactive prompt, in ask order: string for
 * select/text/password, boolean for confirm, string[] for multiselect.
 */
export type ScriptedAnswer = string | boolean | string[]

type MultiselectCall = { message: string; options: SelectOption[] }
type ConfirmCall = { message: string; initialValue: boolean }
type SelectCall = {
  message: string
  options: SelectOption[]
  initialValue: string
}
type TextCall = {
  message: string
  defaultValue: string | undefined
  placeholder: string | undefined
}

export type ScriptedPrompts = {
  prompts: Prompts
  intros: string[]
  asked: string[]
  errors: string[]
  warnings: string[]
  logs: string[]
  successes: string[]
  prints: string[]
  outros: string[]
  spinnerMessages: string[]
  multiselectCalls: MultiselectCall[]
  confirmCalls: ConfirmCall[]
  selectCalls: SelectCall[]
  textCalls: TextCall[]
}

/**
 * A Prompts stub that replays canned answers in order and records everything:
 * the asked-prompt sequence, every output channel, and per-kind prompt calls
 * (message + initial/default value) for chooser and seeding asserts.
 * An interactive prompt with no scripted answer throws, so a flow that asks
 * an unexpected question fails loudly instead of receiving a silent default —
 * commands with no interactive prompts call this with no arguments.
 */
export const createScriptedPrompts = (answers: ScriptedAnswer[] = []): ScriptedPrompts => {
  const remaining = [...answers]
  const intros: string[] = []
  const asked: string[] = []
  const errors: string[] = []
  const warnings: string[] = []
  const logs: string[] = []
  const successes: string[] = []
  const prints: string[] = []
  const outros: string[] = []
  const spinnerMessages: string[] = []
  const multiselectCalls: MultiselectCall[] = []
  const confirmCalls: ConfirmCall[] = []
  const selectCalls: SelectCall[] = []
  const textCalls: TextCall[] = []

  const nextAnswer = (message: string): ScriptedAnswer => {
    asked.push(message)
    const answer = remaining.shift()

    if (answer === undefined) throw new Error(`No scripted answer for prompt: ${message}`)
    return answer
  }

  // Typed variants reject a wrong-type answer instead of coercing it — a
  // script misaligned with the flow's actual prompts must fail, not feed
  // "false" into a text prompt or truthy-cast an array into a confirm.
  const nextStringAnswer = (message: string): string => {
    const answer = nextAnswer(message)

    if (typeof answer === "string") return answer
    throw new Error(`prompt "${message}" needs a string scripted answer, got: ${String(answer)}`)
  }

  const nextBooleanAnswer = (message: string): boolean => {
    const answer = nextAnswer(message)

    if (typeof answer === "boolean") return answer
    throw new Error(`prompt "${message}" needs a boolean scripted answer, got: ${String(answer)}`)
  }

  const prompts: Prompts = {
    inputIsTerminal: () => true,
    intro: (message) => {
      intros.push(message)
    },
    outro: (message) => {
      outros.push(message)
    },
    print: (message) => {
      prints.push(message)
    },
    log: (message) => {
      logs.push(message)
    },
    success: (message) => {
      successes.push(message)
    },
    warn: (message) => {
      warnings.push(message)
    },
    error: (message) => {
      errors.push(message)
    },
    select: async (message, options, initialValue) => {
      selectCalls.push({ message, options, initialValue })
      const answer = nextStringAnswer(message)
      const pickedOption = options.find((option) => option.value === answer)

      if (!pickedOption) {
        throw new Error(`select "${message}" has no option ${answer}`)
      }
      return pickedOption.value
    },
    multiselect: async (message, options) => {
      multiselectCalls.push({ message, options })
      const answer = nextAnswer(message)

      if (!Array.isArray(answer)) {
        throw new Error(`multiselect needs a string[] scripted answer, got: ${String(answer)}`)
      }
      return answer
    },
    text: async (message, options) => {
      textCalls.push({
        message,
        defaultValue: options?.defaultValue,
        placeholder: options?.placeholder,
      })
      const answer = nextStringAnswer(message)

      // Mirrors @clack/prompts: an empty submission resolves to defaultValue.
      if (answer === "" && options?.defaultValue !== undefined) return options.defaultValue
      return answer
    },
    password: async (message) => nextStringAnswer(message),
    confirm: async (message, initialValue) => {
      confirmCalls.push({ message, initialValue })
      return nextBooleanAnswer(message)
    },
    spinner: () => ({
      start: (message) => {
        spinnerMessages.push(`start: ${message}`)
      },
      stop: (message) => {
        spinnerMessages.push(`stop: ${message}`)
      },
    }),
  }

  return {
    prompts,
    intros,
    asked,
    errors,
    warnings,
    logs,
    successes,
    prints,
    outros,
    spinnerMessages,
    multiselectCalls,
    confirmCalls,
    selectCalls,
    textCalls,
  }
}

/** Everything a scripted run put on the screen, on every channel, for checking where a secret went. */
export const allOutput = (scripted: ScriptedPrompts): string => {
  return [
    scripted.intros,
    scripted.asked,
    scripted.errors,
    scripted.warnings,
    scripted.logs,
    scripted.successes,
    scripted.prints,
    scripted.outros,
    scripted.spinnerMessages,
  ]
    .flat()
    .join("\n")
}

/** A clipboard whose program is found and takes every text, recorded in order. */
export const createRecordingClipboard = (): { clipboard: Clipboard; copiedTexts: string[] } => {
  const copiedTexts: string[] = []
  const clipboard: Clipboard = {
    hasProgram: () => true,
    write: (text) => {
      copiedTexts.push(text)
      return true
    },
  }
  return { clipboard, copiedTexts }
}

/** A computer whose clipboard takes everything, for tests that don't check what it got. */
export const workingClipboard: Clipboard = { hasProgram: () => true, write: () => true }

/** A computer whose clipboard program is found but takes nothing, as inside an agent's sandbox. */
export const failingClipboard: Clipboard = { hasProgram: () => true, write: () => false }

/** A computer where no clipboard program is found, such as a server over SSH. */
export const noClipboard: Clipboard = { hasProgram: () => false, write: () => false }

/** The init and start dependencies of a person at a terminal whose clipboard works, for tests about something else. */
export const terminalWithClipboard: { clipboard: Clipboard; outputIsTerminal: boolean } = {
  clipboard: workingClipboard,
  outputIsTerminal: true,
}

/** The same with no clipboard program, where a command that would copy a secret asks whether to show it. */
export const terminalWithoutClipboard: { clipboard: Clipboard; outputIsTerminal: boolean } = {
  clipboard: noClipboard,
  outputIsTerminal: true,
}

/**
 * The running container of a CLI install under this name. Its mounts are a
 * remote install's three named volumes, which include a local install's one,
 * so it reads as the CLI's in either mode.
 */
export const cliContainer = (
  instanceName: string,
  overrides: Partial<InstallContainer> = {},
): InstallContainer => {
  return {
    id: "own-container-id",
    name: instanceName,
    image: LOCAL_IMAGE,
    state: "running",
    hostPort: 8000,
    installFolder: undefined,
    mounts: [
      { type: "volume", name: `${instanceName}_vault_data`, destination: "/vault" },
      { type: "volume", name: `${instanceName}_mcp_data`, destination: "/data" },
      {
        type: "volume",
        name: `${instanceName}_obsidian_config`,
        destination: "/home/obsidian/.config",
      },
    ],
    ...overrides,
  }
}

/** Daemon up and every operation succeeds — the container exists. */
export const dockerReady: DockerRunner = {
  daemonStatus: () => "running",
  dockerRun: () => true,
  pullImage: () => true,
  stopAndRemoveContainer: () => true,
  lookUpInstallContainer: (instanceName) => ({
    kind: "found",
    container: cliContainer(instanceName),
  }),
  imageCreatedAt: () => undefined,
  lookUpComposeProjectReading: () => "none",
  publishedHostPorts: () => [],
  listContainers: () => [],
  listVolumeNames: () => [],
  streamLogs: async () => 0,
  containerState: async () => undefined,
  earlierRunLogLines: async () => undefined,
}

/**
 * Daemon up on a host with no vault-cortex install yet: no container and no
 * volume under any name, so init never finds a name in use.
 */
export const dockerReadyEmptyHost: DockerRunner = {
  ...dockerReady,
  lookUpInstallContainer: () => ({ kind: "none" }),
}

/** The vault folder a recorded docker run mounts; undefined for a remote run. */
export const mountedVaultPath = (params: DockerRunParams): string | undefined => {
  if (params.mode === "local") return params.vaultPath
  return undefined
}

/**
 * A ready daemon whose container exists, recording the name every inspect,
 * remove, run and logs call targets, in call order, as `<operation>:<name>`.
 */
export const createRecordingDocker = (): {
  docker: DockerRunner
  calls: string[]
  runParams: DockerRunParams[]
  logsParams: DockerLogsParams[]
} => {
  const calls: string[] = []
  const runParams: DockerRunParams[] = []
  const logsParams: DockerLogsParams[] = []
  const docker: DockerRunner = {
    ...dockerReady,
    // The ID is the name, so a removal by ID records the same `rm:<name>`.
    lookUpInstallContainer: (instanceName) => {
      calls.push(`inspect:${instanceName}`)
      return { kind: "found", container: cliContainer(instanceName, { id: instanceName }) }
    },
    stopAndRemoveContainer: (instanceName) => {
      calls.push(`rm:${instanceName}`)
      return true
    },
    dockerRun: (params) => {
      calls.push(`run:${params.instanceName}`)
      runParams.push(params)
      return true
    },
    streamLogs: async (params) => {
      calls.push(`logs:${params.instanceName}`)
      logsParams.push(params)
      return 0
    },
  }
  return { docker, calls, runParams, logsParams }
}

/**
 * createRecordingDocker with the container a test puts under the install's
 * name, or none. It also records each image pull as `pull:<image>`, so an
 * empty list after the inspects proves that nothing was pulled, removed or run.
 */
export const createRecordingDockerHolding = (params: {
  container: Partial<InstallContainer> | undefined
  composeLookup?: ReturnType<DockerRunner["lookUpComposeProjectReading"]>
}): { docker: DockerRunner; calls: string[] } => {
  const { container, composeLookup = "none" } = params
  const { docker, calls } = createRecordingDocker()
  const holdingDocker: DockerRunner = {
    ...docker,
    lookUpInstallContainer: (instanceName) => {
      calls.push(`inspect:${instanceName}`)
      return container
        ? { kind: "found", container: cliContainer(instanceName, container) }
        : { kind: "none" }
    },
    lookUpComposeProjectReading: () => composeLookup,
    pullImage: (image) => {
      calls.push(`pull:${image}`)
      return true
    },
  }
  return { docker: holdingDocker, calls }
}

/** Daemon installed but not running — every operation fails. */
export const dockerDown: DockerRunner = {
  daemonStatus: () => "not-running",
  dockerRun: () => false,
  pullImage: () => false,
  stopAndRemoveContainer: () => false,
  lookUpInstallContainer: () => ({ kind: "unknown" }),
  imageCreatedAt: () => undefined,
  lookUpComposeProjectReading: () => "unknown",
  publishedHostPorts: () => undefined,
  listContainers: () => undefined,
  listVolumeNames: () => undefined,
  streamLogs: async () => 1,
  containerState: async () => undefined,
  earlierRunLogLines: async () => undefined,
}

/** Docker binary absent entirely — every operation fails. */
export const dockerNotInstalled: DockerRunner = {
  ...dockerDown,
  daemonStatus: () => "not-installed",
}

/** The install docs line the messages give on the platform the tests run on. */
const INSTALL_LINE =
  process.platform === "darwin" || process.platform === "win32"
    ? "Install Docker Desktop: https://docs.docker.com/get-docker/"
    : "Install Docker Engine: https://docs.docker.com/engine/install/"

/** What a message says about a Compose install, before the guide links. */
export const COMPOSE_MANAGEMENT_LEAD =
  "The start, restart, upgrade and configure commands refuse a Compose install. Run docker compose in its folder, as the Updating, Restart and Stop sections of its setup guide show:\n"

export const LOCAL_GUIDE_LINE =
  "  local:  https://github.com/aliasunder/vault-cortex/blob/main/deploy/local/README.md#updating"

export const REMOTE_GUIDE_LINE =
  "  remote: https://github.com/aliasunder/vault-cortex/blob/main/deploy/remote/README.md#updating"

/** Said to a user who may be in the wrong folder, with both guides since the install's mode is unknown. */
export const OTHER_FOLDER_HINT_TEXT =
  "If you set up Vault Cortex in another folder, `npx vault-cortex@latest list` shows each install's folder. Pass that folder with --dir to manage a CLI install.\n" +
  COMPOSE_MANAGEMENT_LEAD +
  `${LOCAL_GUIDE_LINE}\n` +
  REMOTE_GUIDE_LINE

/** What every command says when its folder holds no .env. */
export const noEnvFoundMessage = (targetDir: string): string => {
  return (
    `No .env found in ${targetDir}.\n` +
    `${OTHER_FOLDER_HINT_TEXT}\n` +
    `To set up a new install here, run \`npx vault-cortex@latest init --dir '${targetDir}'\`.`
  )
}

/**
 * The guidance a command gives under dockerDown, ending with the start
 * command when there is one. On Linux it adds the Docker Engine line before
 * the start command, as the message does on the platform the tests run on.
 */
export const notRunningGuidance = (startCommand?: string): string => {
  const startRuntimeLines =
    "Container runtime not running — start Docker Desktop, Colima,\n" +
    "OrbStack, or another Docker-compatible runtime"

  if (process.platform === "linux") {
    const thenRunLines = startCommand ? `\nThen run:\n  ${startCommand}` : ""
    return (
      `${startRuntimeLines}.\n` +
      `With Docker Engine on Linux: sudo systemctl start docker${thenRunLines}`
    )
  }
  const nextStep = startCommand ? `, then run:\n  ${startCommand}` : "."
  return `${startRuntimeLines}${nextStep}`
}

/** The access fix the refusal message gives on the platform the tests run on. */
const permissionFixLinesForTestPlatform = (): string => {
  if (process.platform === "linux") {
    return (
      "With Docker Engine, add your user to the docker group, then log out and back in:\n" +
      "  sudo usermod -aG docker $USER\n" +
      "Details: https://docs.docker.com/engine/install/linux-postinstall/"
    )
  }
  if (process.platform === "win32") {
    return (
      "With Docker Desktop, add your user to the docker-users group, then sign out and back in:\n" +
      "  net localgroup docker-users <your user name> /add\n" +
      "Details: https://docs.docker.com/desktop/setup/install/windows-install/"
    )
  }
  return `Check that your user may use your container runtime.\n${INSTALL_LINE}`
}

/**
 * The guidance a command gives when the runtime refuses this user, with no
 * start command. Its fix depends on the platform the tests run on, as the
 * message's does.
 */
export const permissionDeniedGuidance = (): string => {
  return (
    "The container runtime refused access to this user (permission denied).\n" +
    permissionFixLinesForTestPlatform()
  )
}

/** The guidance a command gives under dockerNotInstalled. */
export const NO_RUNTIME_GUIDANCE =
  "No container runtime found — the server runs in Docker, so you need\n" +
  `Docker or a Docker-compatible runtime (OrbStack, Colima, Podman).\n${INSTALL_LINE}`

/**
 * Daemon up but every operation fails — the spread base for per-test
 * variants that succeed at exactly one operation.
 */
export const dockerDaemonOnly: DockerRunner = {
  ...dockerDown,
  daemonStatus: () => "running",
}

/**
 * Runs a command to its end on fake timers, so a health wait that never gets
 * an answer reaches its deadline at once instead of after minutes.
 */
export const runOnFakeTimers = async <Result>(
  runCommand: () => Promise<Result>,
): Promise<Result> => {
  vi.useFakeTimers()
  try {
    const commandResult = runCommand()
    await vi.runAllTimersAsync()
    return await commandResult
  } finally {
    vi.useRealTimers()
  }
}

/** Health check passes immediately. */
export const fetchOk: typeof fetch = async () => new Response(null, { status: 200 })

/**
 * Throws on every request. A flow that reaches the network outside a health
 * probe fails the test; a health probe catches the throw and reads it as a
 * server that is down.
 */
export const fetchNever: typeof fetch = async () => {
  throw new Error("fetch must not be called")
}

/** An HTTP 200 answer carrying `body` as JSON, as Obsidian's API sends. */
export const jsonResponse = (body: unknown): Response => {
  return new Response(JSON.stringify(body), {
    status: 200,
    headers: { "Content-Type": "application/json" },
  })
}

/** Builds a mock fetch that returns a successful signin response. */
export const fetchSigninSuccess = (token = "test-sync-token"): typeof fetch => {
  return async () => jsonResponse({ token })
}

/** Builds a mock fetch that returns an API error (200 with error field). */
export const fetchApiError = (errorMessage: string): typeof fetch => {
  return async () => jsonResponse({ error: errorMessage })
}

/** What each command says about the auth token, by what happened to it. Owned by the tests. */
export const authTokenTexts = (targetDir: string) => ({
  copied:
    "Your auth token is on your clipboard.\n" +
    "Paste it on the consent page when you connect an app. To copy it again:\n" +
    `  npx vault-cortex@latest get-auth-token --dir '${targetDir}'`,
  notCopied:
    "Nothing copied. To copy your auth token:\n" +
    `  npx vault-cortex@latest get-auth-token --dir '${targetDir}'`,
  membersListed:
    "Nothing copied. To copy your auth token:\n" +
    `  npx vault-cortex@latest get-auth-token --dir '${targetDir}'\n` +
    "To copy a member's secret:\n" +
    `  npx vault-cortex@latest member get-secret <name> --dir '${targetDir}'`,
  notStarted:
    "Nothing copied: the server wasn't started. To start it:\n" +
    `  npx vault-cortex@latest start --dir '${targetDir}'`,
  noClipboard:
    "Nothing copied: no clipboard here. To see your auth token, run this in your own terminal:\n" +
    `  npx vault-cortex@latest get-auth-token --dir '${targetDir}' --show`,
  declined:
    "Nothing copied or shown. To see your auth token, run this in your own terminal:\n" +
    `  npx vault-cortex@latest get-auth-token --dir '${targetDir}' --show`,
  notATerminal:
    "Nothing copied: not a terminal. To copy your auth token:\n" +
    `  npx vault-cortex@latest get-auth-token --dir '${targetDir}'`,
})

/** The question a command asks where it has no clipboard to copy the auth token to. */
export const showAuthTokenQuestion = "No clipboard here. Show your auth token on this screen?"

/** Prompts of a command whose input is not a terminal, such as one run with </dev/null: a question would wait for nobody. */
export const withoutInputTerminal = (scripted: ScriptedPrompts): Prompts => {
  return { ...scripted.prompts, inputIsTerminal: () => false }
}

/** The refusal of --show when the output is not a terminal. */
export const showNeedsTerminal =
  "--show puts a secret on the screen, so it needs a terminal. Nothing copied or shown."

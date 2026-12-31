import { execFileSync, spawnSync } from "node:child_process"
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { fileURLToPath } from "node:url"
import { describe, expect, it, onTestFinished } from "vitest"
import { parse as parseYaml } from "yaml"

import { loadConfig } from "../../../../src/vault-mcp/config.js"
import { instanceVolumeNames, REMOTE_IMAGE } from "../../adapters/docker.js"
import { buildLocalEnv, buildRemoteEnv } from "../env-templates.js"

const readRepoFile = (repoRelativePath: string): string => {
  return readFileSync(
    fileURLToPath(new URL(`../../../../${repoRelativePath}`, import.meta.url)),
    "utf8",
  )
}

/** The parts of a workflow step these tests read. */
type WorkflowStep = { name?: string; env?: Record<string, string>; run?: string }

// --- Env var consistency helpers ---

/** Matches compose variable interpolations: `${VAR:-...}`, `${VAR:?...}` and `${VAR:+...}`. */
const COMPOSE_INTERPOLATION = /\$\{([A-Z_]+):[-?+]/g

/** Matches commented env var assignments: `# VAR_NAME=value`. */
const COMMENTED_VAR_LINE = /^# ([A-Z_]+)=/gm

/** Matches active (uncommented) env var assignments: `VAR_NAME=value`. */
const UNCOMMENTED_VAR_LINE = /^([A-Z_]+)=/gm

/** Matches every SYNC_CONFIGS assignment line, commented (`# SYNC_CONFIGS=`) or active. */
const SYNC_CONFIGS_ASSIGNMENT_LINE = /^#? ?SYNC_CONFIGS=.*$/gm

/** The remote .env the CLI writes, for answers that set no conditional var. */
const buildSampleRemoteEnv = (): string => {
  return buildRemoteEnv({
    mcpAuthToken: "t",
    publicUrl: "https://v.example.com",
    obsidianAuthToken: "tok",
    vaultName: "V",
  })
}

/** Extracts deduplicated var names from all `${VAR}` interpolations in compose content. */
const interpolatedVars = (composeContent: string): string[] => [
  ...new Set([...composeContent.matchAll(COMPOSE_INTERPOLATION)].map((match) => match[1])),
]

/** Matches the `# Optional` header line that starts a .env file's optional section. */
const OPTIONAL_SECTION_HEADER = /^# Optional\b/m

/** Empty when the file has no `# Optional` header. */
const optionalSection = (content: string): string => {
  const parts = content.split(OPTIONAL_SECTION_HEADER)
  return parts.length > 1 ? parts[1] : ""
}

/** Matches env var assignments in the optional section, commented or active. */
const OPTIONAL_VAR_LINE = /^(?:# )?([A-Z_]+)=/gm

/**
 * Extracts var names from the optional section only. Active lines count too:
 * a setting written as `INSTANCE_NAME=vault-cortex` must reach the CLI's
 * generated .env just like a commented one.
 */
const optionalVarNames = (content: string): string[] => [
  ...new Set([...optionalSection(content).matchAll(OPTIONAL_VAR_LINE)].map((match) => match[1])),
]

/**
 * Variables Compose sets itself, so a compose file can read them without the
 * user documenting them: the container name follows the project name through
 * COMPOSE_PROJECT_NAME.
 */
const COMPOSE_PROVIDED_VARS = new Set(["COMPOSE_PROJECT_NAME"])

/** Extracts all var names from a .env.example file (required + optional). */
const allEnvExampleVarNames = (envExampleContent: string): string[] => {
  const required = [...envExampleContent.matchAll(UNCOMMENTED_VAR_LINE)].map((match) => match[1])
  const optional = [...envExampleContent.matchAll(COMMENTED_VAR_LINE)].map((match) => match[1])
  return [...new Set([...required, ...optional])]
}

// --- Hosted platform template helpers ---

type RenderEnvVar = {
  key: string
  value?: string
  generateValue?: boolean
  sync?: boolean
}

type RenderBlueprint = {
  services: Array<{
    runtime: string
    image: { url: string }
    plan: string
    healthCheckPath: string
    disk: { mountPath: string; sizeGB: number }
    envVars: RenderEnvVar[]
  }>
}

const readRenderBlueprint = (): RenderBlueprint => parseYaml(readRepoFile("render.yaml"))

type ComposeFile = {
  services: {
    "vault-cortex": { image: string; env_file?: unknown; environment: Record<string, string> }
  }
}

const readComposeService = (composePath: string): ComposeFile["services"]["vault-cortex"] => {
  const composeFile: ComposeFile = parseYaml(readRepoFile(composePath))
  return composeFile.services["vault-cortex"]
}

/** Maps a Blueprint's `envVars` list by key so tests can address one entry. */
const renderEnvVarsByKey = (blueprint: RenderBlueprint): Map<string, RenderEnvVar> => {
  return new Map(blueprint.services[0].envVars.map((envVar) => [envVar.key, envVar]))
}

/** Values every hosted template fixes so the image boots in single-volume mode. */
const HOSTED_FIXED_ENV = {
  PORT: "8000",
  STORAGE_ROOT: "/persist",
  DEVICE_NAME: "vault-cortex",
}

/**
 * Optional settings every hosted template pre-fills with the image's own
 * defaults, so users change them in the platform's dashboard instead of
 * creating variables by hand. A template value that drifts from the image
 * default would silently change behaviour for button deploys only — so the
 * server-side defaults are read from `loadConfig` with an empty environment,
 * not restated here. The server reads SYNC_MODE only on the remote image, so
 * an empty environment has no value for it, and it stays a literal
 * (`deploy/remote/.env.example` documents the same default).
 */
const imageDefaults = loadConfig({})
const HOSTED_OPTIONAL_ENV = {
  MEMORY_ENABLED: String(imageDefaults.memoryEnabled),
  EMBEDDING_ENABLED: String(imageDefaults.embeddingEnabled),
  READONLY_MODE: String(imageDefaults.readOnlyMode),
  FILE_TOOLS_ENABLED: String(imageDefaults.fileToolsEnabled),
  UPLOAD_LINKS_ENABLED: String(imageDefaults.uploadLinksEnabled),
  SYNC_MODE: "bidirectional",
  CONFLICT_STRATEGY: "merge",
  SYNC_EXCLUDED_FOLDERS: "",
  SYNC_FILE_TYPES: "",
}

/**
 * Derived at boot by `init-derive-env` from STORAGE_ROOT and the platform's
 * own variables — a template that sets one overrides the derivation.
 */
const DERIVED_AT_BOOT = ["LOG_DIR", "PUBLIC_URL", "VAULT_PATH", "INDEX_DB_PATH", "XDG_CONFIG_HOME"]

describe("image constants", () => {
  it("REMOTE_IMAGE matches the image the remote compose template pulls", () => {
    expect(readComposeService("deploy/remote/docker-compose.yml").image).toBe(REMOTE_IMAGE)
  })

  it("REMOTE_IMAGE matches the image the Render blueprint pulls", () => {
    expect(readRenderBlueprint().services[0].image.url).toBe(REMOTE_IMAGE)
  })
})

/** The parts of a compose file that name an install's project, container and volumes. */
type ComposeNaming = {
  name: string
  services: { "vault-cortex": { container_name: string } }
  volumes: Record<string, unknown>
}

describe("instance naming in the compose templates", () => {
  it.each([{ mode: "local" as const }, { mode: "remote" as const }])(
    "$mode names the project and container after INSTANCE_NAME and declares the volumes the CLI mounts",
    ({ mode }) => {
      const composeFile: ComposeNaming = parseYaml(
        readRepoFile(`deploy/${mode}/docker-compose.yml`),
      )
      // Compose prefixes each volume with the project name, so one INSTANCE_NAME
      // gives a CLI install and a Compose install the same data.
      const composeVolumeNames = Object.keys(composeFile.volumes).map((volume) => `work_${volume}`)
      const cliVolumeNames = instanceVolumeNames({ mode, instanceName: "work" })

      expect({
        name: composeFile.name,
        containerName: composeFile.services["vault-cortex"].container_name,
        volumeNames: composeVolumeNames.toSorted(),
      }).toEqual({
        name: "${INSTANCE_NAME:-vault-cortex}",
        containerName: "${COMPOSE_PROJECT_NAME:-${INSTANCE_NAME:-vault-cortex}}",
        volumeNames: cliVolumeNames.toSorted(),
      })
    },
  )
})

describe("port publishing in the compose templates", () => {
  it.each([
    {
      label: "local publishes on BIND_ADDRESS, loopback by default",
      composePath: "deploy/local/docker-compose.yml",
      published: "${BIND_ADDRESS:-127.0.0.1}:${PORT:-8000}:8000",
    },
    {
      label: "remote publishes on BIND_ADDRESS, every IPv4 and IPv6 address when it is empty",
      composePath: "deploy/remote/docker-compose.yml",
      published: "${BIND_ADDRESS:+${BIND_ADDRESS}:}${PORT:-8000}:8000",
    },
    {
      label: "reference deployment publishes on BIND_ADDRESS, every IPv4 address by default",
      composePath: "docker-compose.yml",
      published: "${BIND_ADDRESS:-0.0.0.0}:8000:8000",
    },
  ])("$label", ({ composePath, published }) => {
    const composeFile: { services: { "vault-cortex": { ports: string[] } } } = parseYaml(
      readRepoFile(composePath),
    )

    expect(composeFile.services["vault-cortex"].ports).toEqual([published])
  })
})

describe("how the compose files name the install to the server", () => {
  it.each([
    { composePath: "deploy/local/docker-compose.yml", installMethod: "compose" },
    { composePath: "deploy/remote/docker-compose.yml", installMethod: "compose" },
    { composePath: "docker-compose.yml", installMethod: "aws" },
  ])("$composePath sets INSTALL_METHOD to $installMethod", ({ composePath, installMethod }) => {
    expect(readComposeService(composePath).environment.INSTALL_METHOD).toBe(installMethod)
  })
})

describe("the sign-ins page switch in the compose files", () => {
  it.each([
    { composePath: "deploy/local/docker-compose.yml" },
    { composePath: "deploy/remote/docker-compose.yml" },
    { composePath: "docker-compose.yml" },
    { composePath: "docker-compose.local.yml" },
  ])("$composePath passes SIGN_INS_PAGE_ENABLED through, on by default", ({ composePath }) => {
    expect(readComposeService(composePath).environment.SIGN_INS_PAGE_ENABLED).toBe(
      "${SIGN_INS_PAGE_ENABLED:-true}",
    )
  })
})

// These two files have no env_file line, so a setting they don't name never
// reaches the server, and it starts with the mode off. The two under deploy/ are
// compared with their .env.example below.
describe("the create-only mode switch in the root compose files", () => {
  it.each([{ composePath: "docker-compose.yml" }, { composePath: "docker-compose.local.yml" }])(
    "$composePath passes CREATE_ONLY_MODE through, off by default",
    ({ composePath }) => {
      expect(readComposeService(composePath).environment.CREATE_ONLY_MODE).toBe(
        "${CREATE_ONLY_MODE:-false}",
      )
    },
  )
})

// Without the line, these two files leave every member unlimited, and nothing says so.
describe("the member limits in the root compose files", () => {
  it.each([{ composePath: "docker-compose.yml" }, { composePath: "docker-compose.local.yml" }])(
    "$composePath passes MEMBER_ACCESS through, limiting nobody by default",
    ({ composePath }) => {
      expect(readComposeService(composePath).environment.MEMBER_ACCESS).toBe("${MEMBER_ACCESS:-}")
    },
  )
})

/** Runs the step of a deploy workflow that writes the instance's settings file and
 *  returns the file's lines, sorted. Each variable holds the text of its Actions
 *  expression, so a line shows which repository variable or secret fills the
 *  setting. The step only writes into RUNNER_TEMP. */
const runSettingsFileStep = (workflowPath: string): string[] => {
  const workflow: { jobs: Record<string, { steps?: WorkflowStep[] }> } = parseYaml(
    readRepoFile(workflowPath),
  )
  const settingsStep = Object.values(workflow.jobs)
    .flatMap((job) => job.steps ?? [])
    .find((step) => step.name === "Write Lightsail .env from secrets")

  if (!settingsStep?.run || !settingsStep.env)
    throw new Error(`no settings step in ${workflowPath}`)

  const runnerTemp = mkdtempSync(join(tmpdir(), "vault-cortex-deploy-settings-"))
  onTestFinished(() => {
    rmSync(runnerTemp, { recursive: true, force: true })
  })
  // Actions runs a step's script under bash -e.
  execFileSync("bash", ["-e", "-c", settingsStep.run], {
    env: { PATH: process.env.PATH, RUNNER_TEMP: runnerTemp, ...settingsStep.env },
  })
  return readFileSync(join(runnerTemp, "lightsail.env"), "utf8").trimEnd().split("\n").toSorted()
}

const SETTINGS_FROM_SECRETS = new Set([
  "MCP_AUTH_TOKEN",
  "OBSIDIAN_AUTH_TOKEN",
  "VAULT_NAME",
  "VAULT_PASSWORD",
  "MEMBER_SECRETS",
  "MEMBER_ACCESS",
])

/** The line a deploy writes for a setting, with the expression that fills it. */
const buildSettingLine = (name: string): string => {
  if (name === "PUBLIC_URL") return "PUBLIC_URL=${{ steps.public-url.outputs.url }}"
  if (SETTINGS_FROM_SECRETS.has(name)) return `${name}=\${{ secrets.${name} }}`
  return `${name}=\${{ vars.${name} }}`
}

// The instance gets only the settings these steps write, so a setting one of them
// leaves out keeps its default there. For CREATE_ONLY_MODE that means off.
describe("the settings the deploy workflows write for the instance", () => {
  it.each([
    // The Compose file's own default picks the released image.
    { workflowPath: ".github/workflows/deploy.yml", imageTagLines: [] },
    { workflowPath: ".github/workflows/test_deploy.yml", imageTagLines: ["VAULT_CORTEX_TAG=test"] },
  ])(
    "$workflowPath passes on every setting docker-compose.yml reads",
    ({ workflowPath, imageTagLines }) => {
      const composeSettings = interpolatedVars(readRepoFile("docker-compose.yml")).filter(
        (name) => name !== "VAULT_CORTEX_TAG",
      )

      expect(runSettingsFileStep(workflowPath)).toEqual(
        [...composeSettings.map(buildSettingLine), ...imageTagLines].toSorted(),
      )
    },
  )
})

describe("container log rotation in the compose files", () => {
  it.each([
    { composePath: "deploy/local/docker-compose.yml" },
    { composePath: "deploy/remote/docker-compose.yml" },
    { composePath: "docker-compose.yml" },
  ])("$composePath keeps at most three log files of 10 MB", ({ composePath }) => {
    const composeFile: { services: { "vault-cortex": { logging: unknown } } } = parseYaml(
      readRepoFile(composePath),
    )

    expect(composeFile.services["vault-cortex"].logging).toEqual({
      driver: "json-file",
      options: { "max-size": "10m", "max-file": "3" },
    })
  })
})

describe("proxy body limit in the compose files", () => {
  it("tells the server the largest request body API Gateway passes on", () => {
    expect(readComposeService("docker-compose.yml").environment.PROXY_MAX_BODY_BYTES).toBe(
      "10485760",
    )
  })

  // An empty default leaves the setting unset, so upload links take an image
  // or PDF up to MAX_FILE_BYTES unless the user sets their proxy's limit.
  it.each([
    { composePath: "deploy/local/docker-compose.yml" },
    { composePath: "deploy/remote/docker-compose.yml" },
    { composePath: "docker-compose.local.yml" },
  ])("$composePath passes the setting through with an empty default", ({ composePath }) => {
    expect(readComposeService(composePath).environment.PROXY_MAX_BODY_BYTES).toBe(
      "${PROXY_MAX_BODY_BYTES:-}",
    )
  })
})

describe("reranker settings in the compose files", () => {
  // The root Compose files pass on only the settings they name, and nothing reports one
  // they leave out. An empty default, as in `${RERANKER_MODEL:-}`, leaves the value to
  // the server.
  it.each([
    { composePath: "deploy/local/docker-compose.yml" },
    { composePath: "deploy/remote/docker-compose.yml" },
    { composePath: "docker-compose.yml" },
    { composePath: "docker-compose.local.yml" },
  ])("$composePath passes both settings through with an empty default", ({ composePath }) => {
    const { RERANKER_MODEL, RERANKER_DTYPE } = readComposeService(composePath).environment

    expect({ RERANKER_MODEL, RERANKER_DTYPE }).toEqual({
      RERANKER_MODEL: "${RERANKER_MODEL:-}",
      RERANKER_DTYPE: "${RERANKER_DTYPE:-}",
    })
  })
})

/** CI always runs the render tests, so a runner without Docker Compose fails instead of skipping. */
const canRenderCompose =
  Boolean(process.env.CI) || spawnSync("docker", ["compose", "version"]).status === 0

/** The environment Docker Compose gives the container when .env holds `settings`. */
const renderContainerEnvironment = (
  mode: "local" | "remote",
  settings: Record<string, string>,
): Record<string, string> => {
  const projectDir = mkdtempSync(join(tmpdir(), "compose-env-"))
  onTestFinished(() => rmSync(projectDir, { recursive: true, force: true }))
  const envLines = Object.entries(settings).map(([name, value]) => `${name}=${value}`)
  writeFileSync(join(projectDir, ".env"), envLines.join("\n"))
  writeFileSync(
    join(projectDir, "docker-compose.yml"),
    readRepoFile(`deploy/${mode}/docker-compose.yml`),
  )

  // Compose prefers a shell variable over a line of .env, so it gets only the two that
  // Docker needs.
  const renderedJson = execFileSync("docker", ["compose", "config", "--format", "json"], {
    cwd: projectDir,
    env: { PATH: process.env.PATH, HOME: process.env.HOME },
    encoding: "utf8",
    stdio: "pipe",
  })
  const composeFile: ComposeFile = JSON.parse(renderedJson)

  return composeFile.services["vault-cortex"].environment
}

describe("settings in .env that the deploy compose files don't name", () => {
  const requiredSettings = {
    MCP_AUTH_TOKEN: "t",
    VAULT_NAME: "V",
    VAULT_PATH: "/home/me/notes",
    PUBLIC_URL: "https://v.example.com",
  }

  // The container needs these values whatever .env says. PORT and VAULT_PATH are also the
  // user's settings for the host's side.
  const fixedValues = {
    PORT: "8000",
    HOST: "0.0.0.0",
    VAULT_PATH: "/vault",
    INDEX_DB_PATH: "/data/index.db",
    INSTALL_METHOD: "compose",
  }
  const conflictingSettings = {
    PORT: "9100",
    HOST: "127.0.0.1",
    VAULT_PATH: "/home/me/other-notes",
    INDEX_DB_PATH: "/elsewhere/index.db",
    INSTALL_METHOD: "other",
  }

  it.skipIf(!canRenderCompose).each([
    { mode: "local" as const, fixedValues, conflictingSettings },
    // The remote file mounts three volumes, so the one-volume layout has to stay off.
    {
      mode: "remote" as const,
      fixedValues: { ...fixedValues, STORAGE_ROOT: "" },
      conflictingSettings: { ...conflictingSettings, STORAGE_ROOT: "/persist" },
    },
  ])(
    "$mode: a later release's setting reaches the container, and .env can't change the values the file fixes",
    (deployment) => {
      const laterSetting = { SETTING_OF_A_LATER_RELEASE: "Inbox,Drafts" }
      const environment = renderContainerEnvironment(deployment.mode, {
        ...requiredSettings,
        ...deployment.conflictingSettings,
        ...laterSetting,
      })

      expect(environment).toEqual({
        ...renderContainerEnvironment(deployment.mode, requiredSettings),
        ...deployment.fixedValues,
        ...laterSetting,
      })
    },
  )

  // Compose before 2.24 refuses a file that has the long form (`path:` with `required:`).
  // With `required: false`, a missing .env would also leave settings out without a message.
  it.each([
    { composePath: "deploy/local/docker-compose.yml" },
    { composePath: "deploy/remote/docker-compose.yml" },
  ])("$composePath names .env in the short form", ({ composePath }) => {
    expect(readComposeService(composePath).env_file).toBe(".env")
  })
})

describe("vault mount in the local compose file", () => {
  it("binds VAULT_PATH with the long syntax, so Docker never creates a missing vault folder", () => {
    const composeFile: { services: { "vault-cortex": { volumes: unknown[] } } } = parseYaml(
      readRepoFile("deploy/local/docker-compose.yml"),
    )

    expect(composeFile.services["vault-cortex"].volumes).toEqual([
      {
        type: "bind",
        source: "${VAULT_PATH:?Set VAULT_PATH to your Obsidian vault folder}",
        target: "/vault",
        bind: { create_host_path: false },
      },
      "mcp_data:/data",
    ])
  })
})

describe("docker run arguments in the MCP registry manifest", () => {
  it("server.json's registry install mounts the vault and data volume and keeps at most three log files of 10 MB", () => {
    const serverJson: {
      packages: Array<{ runtimeArguments: Array<{ name: string; value: string }> }>
    } = JSON.parse(readRepoFile("server.json"))
    const runtimeArguments = serverJson.packages[0].runtimeArguments.map(({ name, value }) => [
      name,
      value,
    ])

    expect(runtimeArguments).toEqual([
      ["-p", "127.0.0.1:8000:8000"],
      ["--mount", "type=bind,src={VAULT_PATH},dst=/vault"],
      ["-v", "vault-cortex-data:/data"],
      ["--log-driver", "json-file"],
      ["--log-opt", "max-size=10m"],
      ["--log-opt", "max-file=3"],
    ])
  })

  it("server.json publishes the registry install's port on loopback", () => {
    const serverJson: { packages: Array<{ runtimeArguments: unknown[] }> } = JSON.parse(
      readRepoFile("server.json"),
    )

    expect(serverJson.packages[0].runtimeArguments[0]).toEqual({
      type: "named",
      name: "-p",
      description:
        "Publish the container's port 8000 on the host's loopback address, so only this machine can reach it. Use 8000:8000 to reach it from other machines.",
      value: "127.0.0.1:8000:8000",
    })
  })

  it("server.json tells registry users a missing vault folder stops the container and a comma in the path is refused", () => {
    const serverJson: { packages: Array<{ runtimeArguments: unknown[] }> } = JSON.parse(
      readRepoFile("server.json"),
    )

    expect(serverJson.packages[0].runtimeArguments[1]).toEqual({
      type: "named",
      name: "--mount",
      description:
        "Bind-mount your Obsidian vault into the container at /vault. Docker refuses to create the container when the folder is missing, instead of creating an empty one.",
      value: "type=bind,src={VAULT_PATH},dst=/vault",
      isRequired: true,
      variables: {
        VAULT_PATH: {
          description:
            "Absolute path to your Obsidian vault on the host machine. It must not contain a comma.",
          isRequired: true,
          format: "filepath",
        },
      },
    })
  })
})

describe("hosted platform templates", () => {
  describe("render.yaml", () => {
    it("runs the image with the single-volume boot variables fixed and two trusted proxy hops", () => {
      const blueprint = readRenderBlueprint()
      const envVars = renderEnvVarsByKey(blueprint)
      const fixedValues = Object.fromEntries(
        Object.keys(HOSTED_FIXED_ENV).map((key) => [key, envVars.get(key)?.value]),
      )
      expect({
        runtime: blueprint.services[0].runtime,
        fixedValues,
        trustProxyHops: envVars.get("TRUST_PROXY_HOPS")?.value,
      }).toEqual({ runtime: "image", fixedValues: HOSTED_FIXED_ENV, trustProxyHops: "2" })
    })

    it("provisions the Standard instance and a 5 GB disk the guides quote as the cost", () => {
      const blueprint = readRenderBlueprint()
      expect({
        plan: blueprint.services[0].plan,
        diskSizeGB: blueprint.services[0].disk.sizeGB,
      }).toEqual({
        plan: "standard",
        diskSizeGB: 5,
      })
    })

    it("mounts the disk at STORAGE_ROOT and health-checks /healthz", () => {
      const blueprint = readRenderBlueprint()
      const envVars = renderEnvVarsByKey(blueprint)
      expect(blueprint.services[0].disk.mountPath).toBe(envVars.get("STORAGE_ROOT")?.value)
      expect(blueprint.services[0].healthCheckPath).toBe("/healthz")
    })

    it("generates MCP_AUTH_TOKEN and accepts optional Sync token, vault name, vault password, and timezone", () => {
      const envVars = renderEnvVarsByKey(readRenderBlueprint())
      const operatorInputs = [
        "MCP_AUTH_TOKEN",
        "OBSIDIAN_AUTH_TOKEN",
        "VAULT_NAME",
        "VAULT_PASSWORD",
        "TZ",
      ]
      expect(Object.fromEntries(operatorInputs.map((key) => [key, envVars.get(key)]))).toEqual({
        MCP_AUTH_TOKEN: { key: "MCP_AUTH_TOKEN", generateValue: true },
        OBSIDIAN_AUTH_TOKEN: { key: "OBSIDIAN_AUTH_TOKEN", sync: false },
        VAULT_NAME: { key: "VAULT_NAME", sync: false },
        VAULT_PASSWORD: { key: "VAULT_PASSWORD", sync: false },
        TZ: { key: "TZ", sync: false },
      })
    })

    it("leaves the boot-derived variables to init-derive-env", () => {
      const envVars = renderEnvVarsByKey(readRenderBlueprint())
      const derivedKeysSet = DERIVED_AT_BOOT.filter((key) => envVars.has(key))
      expect(derivedKeysSet).toEqual([])
    })

    it("pre-fills the optional settings with the image defaults", () => {
      const envVars = renderEnvVarsByKey(readRenderBlueprint())
      const optionalValues = Object.fromEntries(
        Object.keys(HOSTED_OPTIONAL_ENV).map((key) => [key, envVars.get(key)?.value]),
      )
      expect(optionalValues).toEqual(HOSTED_OPTIONAL_ENV)
    })
  })

  describe("CONTRIBUTING.md Railway template definition table", () => {
    /** Parses `| \`KEY\` | \`value\` | …` rows into a key → value map. A
     *  value cell of `_(optional input)_` is an empty value the deploy form
     *  lets the user fill; it maps to "". */
    const definitionTableValues = (): Map<string, string> => {
      const contributing = readRepoFile("CONTRIBUTING.md")
      const sectionStart = contributing.indexOf("## Railway template")

      if (sectionStart === -1) {
        throw new Error("CONTRIBUTING.md has no '## Railway template' section")
      }
      const railwaySection = contributing.slice(sectionStart)
      const tableRows = railwaySection.matchAll(
        /^\| `([A-Z_]+)`\s*\| (?:`([^`]*)`|_\(optional input\)_)\s*\|/gm,
      )
      return new Map([...tableRows].map((row) => [row[1], row[2] ?? ""]))
    }

    it("records the same fixed and optional values as render.yaml, plus the generated token and Railway's own proxy-hop and health-window settings", () => {
      const tableValues = definitionTableValues()
      const expectedValues = {
        ...HOSTED_FIXED_ENV,
        ...HOSTED_OPTIONAL_ENV,
        MCP_AUTH_TOKEN: '${{secret(64, "0123456789abcdef")}}',
        TRUST_PROXY_HOPS: "2",
        RAILWAY_HEALTHCHECK_TIMEOUT_SEC: "900",
      }
      const recordedValues = Object.fromEntries(
        Object.keys(expectedValues).map((key) => [key, tableValues.get(key)]),
      )
      expect(recordedValues).toEqual(expectedValues)
    })

    it("leaves the boot-derived variables to init-derive-env", () => {
      const tableValues = definitionTableValues()
      const derivedKeysSet = DERIVED_AT_BOOT.filter((key) => tableValues.has(key))
      expect(derivedKeysSet).toEqual([])
    })

    it("records the six deploy-form inputs, and the Railway guide's Deploy table lists the same six", () => {
      const contributing = readRepoFile("CONTRIBUTING.md")
      const railwaySection = contributing.slice(contributing.indexOf("## Railway template"))
      const inputRows = railwaySection.matchAll(
        /^\| `([A-Z_]+)`\s*\| _\((required|optional) input\)_/gm,
      )
      const recordedInputs = Object.fromEntries([...inputRows].map((row) => [row[1], row[2]]))
      expect(recordedInputs).toEqual({
        TZ: "optional",
        VAULT_NAME: "required",
        VAULT_PASSWORD: "optional",
        OBSIDIAN_AUTH_TOKEN: "optional",
        SYNC_EXCLUDED_FOLDERS: "optional",
        SYNC_FILE_TYPES: "optional",
      })

      const guide = readRepoFile("deploy/railway/README.md")
      const deploySection = guide.slice(
        guide.indexOf("## Deploy"),
        guide.indexOf("## Your URL and token"),
      )
      const guideInputs = [...deploySection.matchAll(/^\| `([A-Z_]+)`/gm)].map((row) => row[1])
      expect(guideInputs).toEqual(Object.keys(recordedInputs))
    })
  })
})

describe("env var consistency across deploy surfaces", () => {
  const modes: Array<{
    mode: "local" | "remote"
    buildEnv: () => string
    conditionalVars: string[]
  }> = [
    {
      mode: "local",
      buildEnv: () => buildLocalEnv({ mcpAuthToken: "t", vaultPath: "/v", windowsMode: false }),
      conditionalVars: [],
    },
    {
      mode: "remote",
      buildEnv: buildSampleRemoteEnv,
      conditionalVars: ["VAULT_PASSWORD"],
    },
  ]

  it.each(modes)("$mode: every compose interpolation is documented in .env.example", ({ mode }) => {
    const composeVars = new Set(interpolatedVars(readRepoFile(`deploy/${mode}/docker-compose.yml`)))
    const exampleVars = new Set(allEnvExampleVarNames(readRepoFile(`deploy/${mode}/.env.example`)))

    const undocumented = [...composeVars]
      .filter((varName) => !exampleVars.has(varName) && !COMPOSE_PROVIDED_VARS.has(varName))
      .toSorted()
    expect(undocumented).toEqual([])
  })

  it.each(modes)("$mode: every .env.example var appears as a compose interpolation", ({ mode }) => {
    const composeVars = new Set(interpolatedVars(readRepoFile(`deploy/${mode}/docker-compose.yml`)))
    const exampleVars = new Set(allEnvExampleVarNames(readRepoFile(`deploy/${mode}/.env.example`)))

    const unconsumed = [...exampleVars].filter((varName) => !composeVars.has(varName)).toSorted()
    expect(unconsumed).toEqual([])
  })

  it.each(modes)(
    "$mode: CLI optional block vars match .env.example optional vars (fix: npm run sync:cli-env-blocks)",
    ({ mode, buildEnv, conditionalVars }) => {
      const conditionalSet = new Set(conditionalVars)

      const cliOptional = optionalVarNames(buildEnv()).toSorted()
      const exampleOptional = optionalVarNames(readRepoFile(`deploy/${mode}/.env.example`))
        .filter((varName) => !conditionalSet.has(varName))
        .toSorted()

      expect(cliOptional).toEqual(exampleOptional)
    },
  )

  it("server.json lists every setting in the local .env.example that the image reads", () => {
    // Docker Compose fills in the compose file with these. The registry install sets the port
    // and the vault folder in its `docker run` arguments instead.
    const composeOnlyVars = ["BIND_ADDRESS", "INSTANCE_NAME", "PORT", "VAULT_PATH"]
    // The local guide leaves this setting out, because it is safe only behind a CDN that
    // replaces the header on every request.
    const registryOnlyVars = ["TRUST_CDN_CLIENT_IP_HEADER"]
    const serverJson: { packages: Array<{ environmentVariables: Array<{ name: string }> }> } =
      JSON.parse(readRepoFile("server.json"))
    const manifestVars = serverJson.packages[0].environmentVariables.map(({ name }) => name)
    const exampleVars = allEnvExampleVarNames(readRepoFile("deploy/local/.env.example"))

    expect([...manifestVars, ...composeOnlyVars].toSorted()).toEqual(
      [...exampleVars, ...registryOnlyVars].toSorted(),
    )
  })
})

describe("SYNC_CONFIGS default", () => {
  it.each(["deploy/remote/docker-compose.yml", "docker-compose.yml"])(
    "%s defaults SYNC_CONFIGS to the categories the server reads",
    (composePath) => {
      // Exact-form pin: the colon interpolation form keeps default-on
      // semantics (unset OR empty → the default categories); disabling is
      // the explicit "none" sentinel handled by the init script, never an
      // empty/unset value.
      expect(readComposeService(composePath).environment.SYNC_CONFIGS).toBe(
        "${SYNC_CONFIGS:-core-plugin-data,community-plugin-data,app}",
      )
    },
  )

  // These files set SYNC_CONFIGS on an active line, which overrides the
  // compose default — a stale value here ships the old categories to every
  // user who starts from them.
  it.each([
    {
      label: "deploy/remote/.env.example",
      readEnvFile: () => readRepoFile("deploy/remote/.env.example"),
    },
    { label: "the CLI's generated remote .env", readEnvFile: buildSampleRemoteEnv },
  ])("$label sets SYNC_CONFIGS to the compose default", ({ readEnvFile }) => {
    const syncConfigsLines = readEnvFile().match(SYNC_CONFIGS_ASSIGNMENT_LINE)

    expect(syncConfigsLines).toEqual(["SYNC_CONFIGS=core-plugin-data,community-plugin-data,app"])
  })

  // The root template documents the default on a commented line; operators
  // who uncomment it pin whatever it says.
  it("the root .env.example documents the compose default", () => {
    const syncConfigsLines = readRepoFile(".env.example").match(SYNC_CONFIGS_ASSIGNMENT_LINE)

    expect(syncConfigsLines).toEqual(["# SYNC_CONFIGS=core-plugin-data,community-plugin-data,app"])
  })
})

type CliManifest = { dependencies: Record<string, string> }

type DependabotConfig = {
  updates: Array<{
    "package-ecosystem": string
    directories?: string[]
    groups?: Record<string, { patterns?: string[] }>
  }>
}

describe("cli dependency pinning", () => {
  it("cli dependencies match the root devDependencies versions (single install for dev, real deps for npx)", () => {
    const cliManifest: CliManifest = JSON.parse(readRepoFile("cli/package.json"))
    const rootManifest: { devDependencies: Record<string, string> } = JSON.parse(
      readRepoFile("package.json"),
    )

    expect(Object.keys(cliManifest.dependencies)).toEqual(["@clack/prompts", "commander"])
    for (const [dependency, version] of Object.entries(cliManifest.dependencies)) {
      expect(rootManifest.devDependencies[dependency]).toBe(version)
    }
  })

  // Without both directories, or with another group matching first, a version
  // bump arrives as one Dependabot PR per copy, and each fails the test above.
  it("Dependabot's npm entry watches both copies and its first group lists every cli dependency", () => {
    const cliManifest: CliManifest = JSON.parse(readRepoFile("cli/package.json"))
    const dependabotConfig: DependabotConfig = parseYaml(readRepoFile(".github/dependabot.yml"))
    const cliUpdate = dependabotConfig.updates.find(
      (update) => update["package-ecosystem"] === "npm" && update.directories?.includes("/cli"),
    )

    expect({
      directories: cliUpdate?.directories,
      firstGroup: Object.keys(cliUpdate?.groups ?? {})[0],
      cliPatterns: cliUpdate?.groups?.["cli"]?.patterns,
    }).toEqual({
      directories: ["/", "/cli"],
      firstGroup: "cli",
      cliPatterns: Object.keys(cliManifest.dependencies),
    })
  })
})

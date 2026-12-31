/** Local image boot tests — runs the built `:latest` image with each way of
 *  mounting the vault folder, because the folder's owner and the container's
 *  mounts exist only in a real container. The unit tests of
 *  `vault-operations/image-vault-folder.ts` cover the rule itself.
 *
 *  Needs Docker, like the rest of this folder. */

import { chmod, mkdtemp, readFile, rm, stat } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { describe, expect, inject, it, onTestFinished } from "vitest"
import { callTool, createTestClient, textContent } from "../integration/test-harness.js"
import {
  containerExitCode,
  containerLogs,
  dockerOrThrow,
  ensureRunVolume,
  publishedPort,
  runImageContainer,
  runLabelArgs,
  waitForHealthz,
  waitForStopped,
  uniqueRunName,
} from "./docker-harness.js"

const IMAGE = inject("localImage")

// Deliberately low-entropy, so secret scanners never flag it.
const FAKE_MCP_TOKEN = "fake-mcp-token-for-ci"

const BASE_ENV = {
  MCP_AUTH_TOKEN: FAKE_MCP_TOKEN,
  PUBLIC_URL: "http://localhost:8000",
  EMBEDDING_ENABLED: "false",
}

const BOOT_DEADLINE_MS = 60_000
const STOP_DEADLINE_MS = 20_000
// Two boots of up to BOOT_DEADLINE_MS each.
const TEST_TIMEOUT_MS = 150_000

/** The user the image's server runs as. */
const SERVER_USER = "1000:1000"

const uniqueName = (scenario: string): string => uniqueRunName("local-boot", scenario)

/** Changes the owner of a volume or a host folder, contents included, from a
 *  container that runs as root. The person running the tests may be another
 *  user than the server's. */
const changeOwner = async (source: string, owner: string): Promise<void> => {
  await dockerOrThrow([
    "run",
    "--rm",
    "--pull=never",
    ...runLabelArgs(),
    "--user",
    "0",
    "--entrypoint",
    "chown",
    "-v",
    `${source}:/target`,
    IMAGE,
    "-R",
    owner,
    "/target",
  ])
}

/** An empty folder on the host that the server's user owns. */
const createHostVaultFolder = async (): Promise<string> => {
  const hostFolder = await mkdtemp(join(tmpdir(), "local-boot-vault-"))
  onTestFinished(async () => {
    // Back to the person running the tests, who could not delete the server's files.
    await changeOwner(hostFolder, `${process.getuid?.() ?? 0}:${process.getgid?.() ?? 0}`)
    // A folder that a broken guard made read-only can't be emptied.
    await chmod(hostFolder, 0o755)
    await rm(hostFolder, { recursive: true, force: true })
  })
  // mkdtemp shuts out every other user, and the test reads the folder after its owner changed.
  await chmod(hostFolder, 0o755)
  await changeOwner(hostFolder, SERVER_USER)
  return hostFolder
}

const waitForServer = async (name: string): Promise<number> => {
  const port = await publishedPort(name)
  await waitForHealthz({ name, port, deadlineMs: BOOT_DEADLINE_MS })
  return port
}

const callServerTool = async (params: {
  port: number
  name: string
  args: Record<string, unknown>
}): Promise<{ isError: boolean; text: string }> => {
  const client = await createTestClient(params.port, { bearer: FAKE_MCP_TOKEN })
  try {
    const result = await callTool({ client, name: params.name, args: params.args })
    return { isError: Boolean(result.isError), text: textContent(result) }
  } finally {
    await client.close()
  }
}

describe("local image boot", () => {
  it(
    "starts on a new, empty volume, whose notes a new container still has",
    async () => {
      const options = {
        name: uniqueName("new-volume"),
        image: IMAGE,
        env: BASE_ENV,
        volumes: [`${uniqueName("vault")}:/vault`],
        publishPort: true,
      }
      // The second container takes the same name, so this cleanup covers both.
      const { name, cleanup } = await runImageContainer(options)
      onTestFinished(cleanup)
      const written = await callServerTool({
        port: await waitForServer(name),
        name: "vault_write_note",
        args: { path: "Kept.md", body: "Kept in the volume." },
      })

      await dockerOrThrow(["rm", "-f", "-v", name])
      await runImageContainer(options)
      const read = await callServerTool({
        port: await waitForServer(name),
        name: "vault_read_note",
        args: { path: "Kept.md" },
      })

      expect(written).toEqual({ isError: false, text: "Wrote Kept.md" })
      expect(read).toEqual({ isError: false, text: "Kept in the volume.\n" })
    },
    TEST_TIMEOUT_MS,
  )

  it(
    "starts on an empty host folder with a volume mounted below it, and keeps the folder's mode",
    async () => {
      const hostFolder = await createHostVaultFolder()
      const { name, cleanup } = await runImageContainer({
        name: uniqueName("host-folder"),
        image: IMAGE,
        env: BASE_ENV,
        volumes: [`${hostFolder}:/vault`, `${uniqueName("attachments")}:/vault/Attachments`],
        publishPort: true,
      })
      onTestFinished(cleanup)

      const written = await callServerTool({
        port: await waitForServer(name),
        name: "vault_write_note",
        args: { path: "On the host.md", body: "Kept on the host." },
      })

      const { mode } = await stat(hostFolder)
      expect(written).toEqual({ isError: false, text: "Wrote On the host.md" })
      expect(await readFile(join(hostFolder, "On the host.md"), "utf8")).toBe("Kept on the host.\n")
      expect(mode & 0o777).toBe(0o755)
    },
    TEST_TIMEOUT_MS,
  )

  it.each([
    { label: "with an empty vault folder", scenario: "no-mount", logEnv: {} },
    {
      // The server creates LOG_DIR before it checks the mounts, so the folder isn't empty.
      label: "with LOG_DIR inside the vault folder",
      scenario: "no-mount-log-dir",
      logEnv: { LOG_DIR: "/vault/logs" },
    },
  ])("refuses to start with nothing mounted, $label", async ({ scenario, logEnv }) => {
    const { name, cleanup } = await runImageContainer({
      name: uniqueName(scenario),
      image: IMAGE,
      env: { ...BASE_ENV, ...logEnv },
      volumes: [],
      publishPort: false,
    })
    onTestFinished(cleanup)

    await waitForStopped({ name, deadlineMs: STOP_DEADLINE_MS })

    expect(await containerExitCode(name)).toBe(1)
    expect(await containerLogs(name)).toContain(
      "VAULT_PATH must name a mounted folder, but nothing is mounted at /vault. In Docker, mount your vault folder or a volume at that path.",
    )
  })

  it(
    "writes only to the mounted folder when just a folder below the vault folder is mounted",
    async () => {
      const workVolume = uniqueName("work")
      // The image has no /vault/Work whose owner Docker could give the volume.
      await ensureRunVolume(workVolume)
      await changeOwner(workVolume, SERVER_USER)
      const { name, cleanup } = await runImageContainer({
        name: uniqueName("mount-below"),
        image: IMAGE,
        // With memory on, the start stops at the memory folder, which goes at the top level.
        env: { ...BASE_ENV, MEMORY_ENABLED: "false" },
        volumes: [`${workVolume}:/vault/Work`],
        publishPort: true,
      })
      onTestFinished(cleanup)
      const port = await waitForServer(name)

      const below = await callServerTool({
        port,
        name: "vault_write_note",
        args: { path: "Work/Kept.md", body: "Kept in the volume." },
      })
      const topLevel = await callServerTool({
        port,
        name: "vault_write_note",
        args: { path: "Lost.md", body: "Would be lost with the container." },
      })

      expect(below).toEqual({ isError: false, text: "Wrote Work/Kept.md" })
      expect(topLevel).toEqual({
        isError: true,
        // The write goes to a temporary file with a random name first.
        text: expect.stringMatching(
          /^\[Error\]: EACCES: permission denied, open '\.[\w-]+\.tmp'\. Ask the vault's owner to fix the file's or folder's permissions\.$/,
        ),
      })
    },
    TEST_TIMEOUT_MS,
  )
})

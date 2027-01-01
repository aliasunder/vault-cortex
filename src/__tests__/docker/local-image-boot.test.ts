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
  publishedPort,
  runCommandInImage,
  runImageContainer,
  waitForHealthz,
  waitForStopped,
  uniqueRunObjectName,
} from "./docker-harness.js"

const IMAGE = inject("localImage")

// Deliberately low-entropy, so secret scanners never flag it.
const FAKE_MCP_TOKEN = "fake-mcp-token-for-ci"

const BASE_ENV = {
  MCP_AUTH_TOKEN: FAKE_MCP_TOKEN,
  PUBLIC_URL: "http://localhost:8000",
  EMBEDDING_ENABLED: "false",
}

// The local image has no sync to wait for, so it is healthy within seconds; the
// rest leaves room for a loaded CI runner.
const BOOT_DEADLINE_MS = 60_000
// Below the config's 30 s test timeout, so a guard that fails to stop the
// container reports through waitForStopped's message, with the logs, rather
// than a bare timeout.
const STOP_DEADLINE_MS = 20_000
// Two boots of up to BOOT_DEADLINE_MS each.
const TEST_TIMEOUT_MS = 150_000

/** The user the image's server runs as. */
const SERVER_USER = "1000:1000"

const uniqueName = (scenario: string): string => uniqueRunObjectName("local", scenario)

/** Changes the owner of a volume or a host folder, contents included, from a
 *  container that runs as root. The person running the tests may be another
 *  user than the server's. */
const changeOwner = async (source: string, owner: string): Promise<void> => {
  await runCommandInImage({
    image: IMAGE,
    entrypoint: "chown",
    args: ["-R", owner, "/target"],
    volumes: [`${source}:/target`],
    user: "0",
  })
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
    {
      label: "with an empty vault folder",
      scenario: "no-mount",
      folderEnv: {},
      refusedPath: "/vault",
    },
    {
      // The server creates LOG_DIR before it checks the mounts, so the folder isn't empty.
      label: "with LOG_DIR inside the vault folder",
      scenario: "no-mount-log-dir",
      folderEnv: { LOG_DIR: "/vault/logs" },
      refusedPath: "/vault",
    },
    {
      // Creating LOG_DIR also creates the vault folder that VAULT_PATH names.
      label: "with VAULT_PATH and LOG_DIR in a folder below the vault folder",
      scenario: "no-mount-subfolder",
      folderEnv: { VAULT_PATH: "/vault/Notes", LOG_DIR: "/vault/Notes/logs" },
      refusedPath: "/vault/Notes",
    },
  ])(
    "refuses to start with nothing mounted, $label",
    async ({ scenario, folderEnv, refusedPath }) => {
      const { name, cleanup } = await runImageContainer({
        name: uniqueName(scenario),
        image: IMAGE,
        env: { ...BASE_ENV, ...folderEnv },
        volumes: [],
        publishPort: false,
      })
      onTestFinished(cleanup)

      await waitForStopped({ name, deadlineMs: STOP_DEADLINE_MS })

      expect(await containerExitCode(name)).toBe(1)
      expect(await containerLogs(name)).toContain(
        `VAULT_PATH must name a mounted folder, but nothing is mounted at ${refusedPath}. In Docker, mount your vault folder or a volume at that path.`,
      )
    },
  )

  it(
    "stops at the memory folder with memory on when just a folder below the vault folder is mounted",
    async () => {
      const workVolume = uniqueName("work")
      // The image has no `/vault/Work`, so Docker would leave the volume to root.
      await changeOwner(workVolume, SERVER_USER)
      const { name, cleanup } = await runImageContainer({
        name: uniqueName("mount-below-memory"),
        image: IMAGE,
        env: BASE_ENV,
        volumes: [`${workVolume}:/vault/Work`],
        publishPort: false,
      })
      onTestFinished(cleanup)

      await waitForStopped({ name, deadlineMs: STOP_DEADLINE_MS })

      expect(await containerExitCode(name)).toBe(1)
      expect(await containerLogs(name)).toContain(
        "EACCES: permission denied, mkdir '/vault/About Me'",
      )
    },
    TEST_TIMEOUT_MS,
  )

  it(
    "refuses to start as root when just a folder below the vault folder is mounted",
    async () => {
      const { name, cleanup } = await runImageContainer({
        name: uniqueName("mount-below-root"),
        image: IMAGE,
        env: { ...BASE_ENV, MEMORY_ENABLED: "false" },
        volumes: [`${uniqueName("work")}:/vault/Work`],
        publishPort: false,
        user: "0",
      })
      onTestFinished(cleanup)

      await waitForStopped({ name, deadlineMs: STOP_DEADLINE_MS })

      expect(await containerExitCode(name)).toBe(1)
      expect(await containerLogs(name)).toContain(
        "Only folders below /vault are mounted, and the server can still write outside them, as root can, so a note there would be lost with the container. Run the container as another user, or mount your vault folder or a volume at /vault.",
      )
    },
    TEST_TIMEOUT_MS,
  )

  it(
    "writes only to the mounted folder when just a folder below the vault folder is mounted",
    async () => {
      const workVolume = uniqueName("work")
      // The image has no `/vault/My Work`, so Docker would leave the volume to root.
      await changeOwner(workVolume, SERVER_USER)
      const { name, cleanup } = await runImageContainer({
        name: uniqueName("mount-below"),
        image: IMAGE,
        // With memory on, the start would stop, because the server can't create the
        // memory folder in the read-only top level.
        env: { ...BASE_ENV, MEMORY_ENABLED: "false" },
        // The kernel's list of mounts spells the space as an escape.
        volumes: [`${workVolume}:/vault/My Work`],
        publishPort: true,
      })
      onTestFinished(cleanup)
      const port = await waitForServer(name)

      const below = await callServerTool({
        port,
        name: "vault_write_note",
        args: { path: "My Work/Kept.md", body: "Kept in the volume." },
      })
      const topLevel = await callServerTool({
        port,
        name: "vault_write_note",
        args: { path: "Lost.md", body: "Would be lost with the container." },
      })

      expect(below).toEqual({ isError: false, text: "Wrote My Work/Kept.md" })
      // The write goes to a temporary file with a random name first.
      expect(topLevel).toEqual({
        isError: true,
        text: expect.stringMatching(
          /^\[Error\]: EACCES: permission denied, open '\.[\w-]+\.tmp'\. Ask the vault's owner to fix the file's or folder's permissions\.$/,
        ),
      })
    },
    TEST_TIMEOUT_MS,
  )

  it(
    "refuses to start with a LOG_DIR inside the vault folder when just a folder below it is mounted",
    async () => {
      const workVolume = uniqueName("work")
      await changeOwner(workVolume, SERVER_USER)
      const { name, cleanup } = await runImageContainer({
        name: uniqueName("mount-below-log-dir"),
        image: IMAGE,
        env: { ...BASE_ENV, MEMORY_ENABLED: "false", LOG_DIR: "/vault/logs" },
        volumes: [`${workVolume}:/vault/Work`],
        publishPort: false,
      })
      onTestFinished(cleanup)

      await waitForStopped({ name, deadlineMs: STOP_DEADLINE_MS })

      expect(await containerExitCode(name)).toBe(1)
      expect(await containerLogs(name)).toContain(
        "Only folders below /vault are mounted, but /vault/logs is outside them, so what the server writes there would be lost with the container. In Docker, mount your vault folder or a volume at /vault.",
      )
    },
    TEST_TIMEOUT_MS,
  )
})

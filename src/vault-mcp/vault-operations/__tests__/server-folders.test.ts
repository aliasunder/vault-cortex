import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from "vitest"
import { realpathSync } from "node:fs"
import { mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { leadsToServerFolder } from "../server-folders.js"

vi.mock("node:fs", { spy: true })

const createFolders = async () => {
  const root = await mkdtemp(join(tmpdir(), "server-folders-"))
  onTestFinished(() => rm(root, { recursive: true, force: true }))
  const vault = join(root, "vault")
  const data = join(root, "data")
  await mkdir(vault)
  await mkdir(data)
  vi.stubEnv("VAULT_PATH", vault)
  vi.stubEnv("INDEX_DB_PATH", join(data, "index.db"))
  return { root, vault, data }
}

beforeEach(() => {
  vi.stubEnv("OBSIDIAN_SYNC", "false")
})

afterEach(() => {
  vi.unstubAllEnvs()
  vi.restoreAllMocks()
})

describe("server folders", () => {
  it.each([
    { label: "/proc", folder: "/proc" },
    { label: "/sys", folder: "/sys" },
    { label: "/dev", folder: "/dev" },
    { label: "/run", folder: "/run" },
    { label: "/data", folder: "/data" },
  ])("refuses $label and its children by whole path names", async ({ folder }) => {
    await createFolders()
    vi.stubEnv("INDEX_DB_PATH", "")
    expect(leadsToServerFolder(folder)).toBe(true)
    expect(leadsToServerFolder(join(folder, "state"))).toBe(true)
    expect(leadsToServerFolder(`${folder}-notes`)).toBe(false)
  })

  it("refuses a folder that contains a server folder only when reached through a link", async () => {
    const { root, vault, data } = await createFolders()
    const link = join(vault, "containing")
    await symlink(root, link)
    await symlink("/", join(vault, "filesystem"))
    expect(leadsToServerFolder(link)).toBe(true)
    expect(leadsToServerFolder(root)).toBe(false)
    expect(leadsToServerFolder(join(vault, "filesystem"))).toBe(true)
    expect(leadsToServerFolder(data)).toBe(true)
  })

  it("refuses a child below a link to a containing folder", async () => {
    const { root, vault } = await createFolders()
    await writeFile(join(root, "note.md"), "ordinary")
    await symlink(root, join(vault, "containing"))
    expect(leadsToServerFolder(join(vault, "containing/note.md"))).toBe(true)
    expect(leadsToServerFolder(join(root, "note.md"))).toBe(false)
  })

  it("judges links below a vault root that is itself a link", async () => {
    const { root, vault } = await createFolders()
    const vaultAlias = join(root, "vault-alias")
    await symlink(vault, vaultAlias)
    vi.stubEnv("VAULT_PATH", vaultAlias)
    await symlink(root, join(vault, "containing"))
    await writeFile(join(vault, "note.md"), "ordinary")
    expect(leadsToServerFolder(join(vaultAlias, "containing/note.md"))).toBe(true)
    expect(leadsToServerFolder(join(vaultAlias, "note.md"))).toBe(false)
  })

  it("resolves a chain of links into the data folder", async () => {
    const { root, vault, data } = await createFolders()
    await writeFile(join(data, "state.md"), "private state")
    await symlink(join(data, "state.md"), join(root, "middle"))
    await symlink(join(root, "middle"), join(vault, "linked.md"))
    expect(leadsToServerFolder(join(vault, "linked.md"))).toBe(true)
  })

  it("judges an unresolved link by the address it holds", async () => {
    const { vault, data } = await createFolders()
    await symlink(join(data, "missing.md"), join(vault, "linked.md"))
    expect(leadsToServerFolder(join(vault, "linked.md"))).toBe(true)
    expect(leadsToServerFolder("/proc/self/fd/missing")).toBe(true)
  })

  it("compares a data folder behind a link by its real path", async () => {
    const { root, data } = await createFolders()
    await symlink(data, join(root, "data-alias"))
    vi.stubEnv("INDEX_DB_PATH", join(root, "data-alias", "index.db"))
    expect(leadsToServerFolder(join(data, "state.md"))).toBe(true)
  })

  it("compares a data folder that does not exist yet by its resolved path", async () => {
    const { root } = await createFolders()
    vi.stubEnv("INDEX_DB_PATH", join(root, "future", "data", "index.db"))
    expect(leadsToServerFolder(join(root, "future", "data", "state.md"))).toBe(true)
  })

  it("excludes a server folder that contains the real vault path", async () => {
    const { root, vault } = await createFolders()
    await symlink(vault, join(root, "vault-alias"))
    vi.stubEnv("VAULT_PATH", join(root, "vault-alias"))
    vi.stubEnv("INDEX_DB_PATH", join(root, "index.db"))
    expect(leadsToServerFolder(join(root, "other"))).toBe(false)
    vi.stubEnv("INDEX_DB_PATH", "/index.db")
    expect(leadsToServerFolder(join(root, "other"))).toBe(false)
  })

  it("refuses the configured Sync folder only while Sync is enabled", async () => {
    const { root } = await createFolders()
    const config = join(root, "config")
    vi.stubEnv("XDG_CONFIG_HOME", config)
    expect(leadsToServerFolder(config)).toBe(false)
    vi.stubEnv("OBSIDIAN_SYNC", "true")
    expect(leadsToServerFolder(config)).toBe(true)
  })

  it("uses the home config folder for Sync when XDG_CONFIG_HOME is unset", async () => {
    const { root } = await createFolders()
    vi.stubEnv("HOME", root)
    vi.stubEnv("XDG_CONFIG_HOME", undefined)
    vi.stubEnv("OBSIDIAN_SYNC", "true")
    expect(leadsToServerFolder(join(root, ".config", "token"))).toBe(true)
  })

  it("allows links to ordinary files and folders inside and outside the vault", async () => {
    const { root, vault } = await createFolders()
    expect(leadsToServerFolder(join(root, "notes"))).toBe(false)
    expect(leadsToServerFolder(join(vault, "note.md"))).toBe(false)
    expect(leadsToServerFolder("/app/dist/server.js")).toBe(false)
    expect(leadsToServerFolder("/etc")).toBe(false)
  })

  it("refuses when a target's real path cannot be checked", async () => {
    const { vault } = await createFolders()
    const permissionError = Object.assign(new Error("permission denied"), { code: "EACCES" })
    vi.mocked(realpathSync).mockImplementationOnce(() => {
      throw permissionError
    })
    expect(() => leadsToServerFolder(join(vault, "linked.md"))).toThrow(permissionError)
  })
})

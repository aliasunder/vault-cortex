import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from "vitest"
import { readlinkSync, realpathSync } from "node:fs"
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

/** Whether a new link in the vault to the target is refused. */
const refusesLinkTo = async (params: { vault: string; target: string }): Promise<boolean> => {
  const linkPath = join(params.vault, "linked")
  await rm(linkPath, { force: true })
  await symlink(params.target, linkPath)
  return leadsToServerFolder(linkPath)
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
  ])("refuses links to $label and into it by whole path names", async ({ folder }) => {
    const { vault } = await createFolders()
    vi.stubEnv("INDEX_DB_PATH", "")
    expect(await refusesLinkTo({ vault, target: folder })).toBe(true)
    expect(await refusesLinkTo({ vault, target: join(folder, "state") })).toBe(true)
    expect(await refusesLinkTo({ vault, target: `${folder}-notes` })).toBe(false)
  })

  // A Mac's disk, and a folder mounted from one, opens a file under any letter case and any Unicode
  // form of its name, and realpath can keep the spelling it is given.
  it.each([
    { label: "letter case", dataFolder: "data", spelling: "DATA" },
    { label: "Unicode form", dataFolder: "donn\u00e9es", spelling: "donne\u0301es" },
  ])("refuses a link that spells a server folder in another $label", async (testCase) => {
    const { root, vault } = await createFolders()
    const dataPath = join(root, testCase.dataFolder)
    await mkdir(dataPath, { recursive: true })
    vi.stubEnv("INDEX_DB_PATH", join(dataPath, "index.db"))
    const spelledFolder = join(root, testCase.spelling)
    expect(await refusesLinkTo({ vault, target: spelledFolder })).toBe(true)
    expect(await refusesLinkTo({ vault, target: join(spelledFolder, "state.md") })).toBe(true)
    expect(await refusesLinkTo({ vault, target: `${spelledFolder}-notes` })).toBe(false)
  })

  it("refuses a link to a folder that contains a server folder", async () => {
    const { root, vault } = await createFolders()
    expect(await refusesLinkTo({ vault, target: root })).toBe(true)
    expect(await refusesLinkTo({ vault, target: "/" })).toBe(true)
  })

  it("keeps a data folder inside the vault an ordinary folder and refuses links to it", async () => {
    const { vault } = await createFolders()
    const data = join(vault, "data")
    await mkdir(data)
    await writeFile(join(data, "state.md"), "ordinary")
    vi.stubEnv("INDEX_DB_PATH", join(data, "index.db"))
    expect(leadsToServerFolder(data)).toBe(false)
    expect(leadsToServerFolder(join(data, "state.md"))).toBe(false)
    expect(await refusesLinkTo({ vault, target: data })).toBe(true)
  })

  it("refuses a child below a link to a containing folder", async () => {
    const { root, vault } = await createFolders()
    await writeFile(join(root, "note.md"), "ordinary")
    await symlink(root, join(vault, "containing"))
    expect(leadsToServerFolder(join(vault, "containing/note.md"))).toBe(true)
  })

  it("refuses a link that sits behind an allowed folder link", async () => {
    const { root, vault, data } = await createFolders()
    const outside = join(root, "outside")
    await mkdir(outside)
    await writeFile(join(outside, "note.md"), "ordinary")
    await symlink(data, join(outside, "inner"))
    await symlink(outside, join(vault, "allowed"))
    expect(leadsToServerFolder(join(vault, "allowed/note.md"))).toBe(false)
    expect(leadsToServerFolder(join(vault, "allowed/inner"))).toBe(true)
    expect(leadsToServerFolder(join(vault, "allowed/inner/state.md"))).toBe(true)
  })

  it("judges links below a vault root that is itself a link, and never the root", async () => {
    const { root, vault } = await createFolders()
    const vaultAlias = join(root, "vault-alias")
    await symlink(vault, vaultAlias)
    vi.stubEnv("VAULT_PATH", vaultAlias)
    vi.stubEnv("INDEX_DB_PATH", join(vault, "data/index.db"))
    await symlink(root, join(vault, "containing"))
    await writeFile(join(vault, "note.md"), "ordinary")
    expect(leadsToServerFolder(join(vaultAlias, "containing/note.md"))).toBe(true)
    expect(leadsToServerFolder(join(vaultAlias, "note.md"))).toBe(false)
    expect(leadsToServerFolder(vaultAlias)).toBe(false)
  })

  it("resolves a chain of links into the data folder", async () => {
    const { root, vault, data } = await createFolders()
    await writeFile(join(data, "state.md"), "private state")
    await symlink(join(data, "state.md"), join(root, "middle"))
    expect(await refusesLinkTo({ vault, target: join(root, "middle") })).toBe(true)
  })

  it("judges an unresolved link by the address it holds", async () => {
    const { vault, data } = await createFolders()
    expect(await refusesLinkTo({ vault, target: join(data, "missing.md") })).toBe(true)
    expect(await refusesLinkTo({ vault, target: "/proc/self/fd/missing" })).toBe(true)
    expect(await refusesLinkTo({ vault, target: "missing.md" })).toBe(false)
  })

  it("follows .. in an unresolved link from the folder the link before it leads to", async () => {
    const { vault, data } = await createFolders()
    const inner = join(data, "inner")
    await mkdir(inner)
    await symlink(inner, join(vault, "step"))
    // Read as text, step/../missing.md would be a missing note in the vault.
    expect(await refusesLinkTo({ vault, target: "step/../missing.md" })).toBe(true)
  })

  it("stops at the first missing name of a link that climbs back to itself", async () => {
    const { vault } = await createFolders()
    const realVault = realpathSync(vault)
    await symlink("missing/../linked", join(vault, "linked"))
    expect(leadsToServerFolder(join(vault, "linked"))).toBe(false)
    const readsInVault = vi
      .mocked(readlinkSync)
      .mock.calls.map(([path]) => path)
      .filter((path) => path === join(realVault, "linked") || path === join(realVault, "missing"))
    expect(readsInVault).toEqual([join(realVault, "linked"), join(realVault, "missing")])
  })

  it("fails with ELOOP when a link becomes a loop during the check", async () => {
    const { vault } = await createFolders()
    const linkPath = join(vault, "linked")
    await symlink("linked", linkPath)
    const actualFs = await vi.importActual<typeof import("node:fs")>("node:fs")
    // The first read still found a link to a missing entry. Node's module loader also calls
    // realpathSync, so only this link's read fails.
    vi.mocked(realpathSync).mockImplementation((path, options) => {
      if (path !== linkPath) return actualFs.realpathSync(path, options)
      throw Object.assign(new Error("no such file or directory"), { code: "ENOENT" })
    })
    expect(() => leadsToServerFolder(linkPath)).toThrow(
      Object.assign(new Error("ELOOP: too many links in one path"), { code: "ELOOP" }),
    )
  })

  it("compares a data folder behind a link by its real path", async () => {
    const { root, vault, data } = await createFolders()
    await symlink(data, join(root, "data-alias"))
    vi.stubEnv("INDEX_DB_PATH", join(root, "data-alias", "index.db"))
    expect(await refusesLinkTo({ vault, target: join(data, "state.md") })).toBe(true)
  })

  it("compares a data folder that does not exist yet by its resolved path", async () => {
    const { root, vault } = await createFolders()
    vi.stubEnv("INDEX_DB_PATH", join(root, "future", "data", "index.db"))
    const target = join(root, "future", "data", "state.md")
    expect(await refusesLinkTo({ vault, target })).toBe(true)
  })

  it("leaves out a server folder that contains the real vault path", async () => {
    const { root, vault } = await createFolders()
    const vaultAlias = join(root, "vault-alias")
    await symlink(vault, vaultAlias)
    vi.stubEnv("VAULT_PATH", vaultAlias)
    vi.stubEnv("INDEX_DB_PATH", join(root, "index.db"))
    expect(await refusesLinkTo({ vault: vaultAlias, target: join(root, "other") })).toBe(false)
    vi.stubEnv("INDEX_DB_PATH", "/index.db")
    expect(await refusesLinkTo({ vault: vaultAlias, target: join(root, "other") })).toBe(false)
  })

  it("keeps a server folder whose name differs from a folder above the vault only in letter case", async () => {
    const { root, data } = await createFolders()
    const vault = join(root, "DATA", "vault")
    await mkdir(vault, { recursive: true })
    vi.stubEnv("VAULT_PATH", vault)
    expect(await refusesLinkTo({ vault, target: join(data, "state.md") })).toBe(true)
  })

  it("refuses links to the configured Sync folder only while Sync is enabled", async () => {
    const { root, vault } = await createFolders()
    const config = join(root, "config")
    vi.stubEnv("XDG_CONFIG_HOME", config)
    expect(await refusesLinkTo({ vault, target: config })).toBe(false)
    vi.stubEnv("OBSIDIAN_SYNC", "true")
    expect(await refusesLinkTo({ vault, target: config })).toBe(true)
  })

  it("uses the home config folder for Sync when XDG_CONFIG_HOME is unset", async () => {
    const { root, vault } = await createFolders()
    vi.stubEnv("HOME", root)
    vi.stubEnv("XDG_CONFIG_HOME", undefined)
    vi.stubEnv("OBSIDIAN_SYNC", "true")
    const target = join(root, ".config", "token")
    expect(await refusesLinkTo({ vault, target })).toBe(true)
  })

  it("allows links to ordinary files and folders inside and outside the vault", async () => {
    const { root, vault } = await createFolders()
    await writeFile(join(vault, "note.md"), "ordinary")
    expect(await refusesLinkTo({ vault, target: join(vault, "note.md") })).toBe(false)
    expect(await refusesLinkTo({ vault, target: join(root, "notes") })).toBe(false)
    expect(await refusesLinkTo({ vault, target: "/app/dist/server.js" })).toBe(false)
    expect(await refusesLinkTo({ vault, target: "/etc" })).toBe(false)
  })

  it("throws when a link's target cannot be checked", async () => {
    const { root, vault } = await createFolders()
    const linkPath = join(vault, "linked.md")
    await symlink(join(root, "notes"), linkPath)
    const permissionError = Object.assign(new Error("permission denied"), { code: "EACCES" })
    vi.mocked(realpathSync).mockImplementationOnce(() => {
      throw permissionError
    })
    expect(() => leadsToServerFolder(linkPath)).toThrow(permissionError)
    expect(realpathSync).toHaveBeenCalledExactlyOnceWith(linkPath)
  })
})

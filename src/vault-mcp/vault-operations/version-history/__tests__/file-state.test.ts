import { describe, expect, it, onTestFinished, vi } from "vitest"
import { chmod, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"

// Pass-through spies, so a test can make one read fail
vi.mock("node:fs/promises", { spy: true })
import { runsAsRoot } from "../../../../__tests__/runs-as-root.js"
import { captureRejection } from "../../__tests__/helpers/capture-rejection.js"
import { readFileState, readFileStateAllowingUnreadable } from "../file-state.js"

const createFile = async (name: string, bytes: Buffer): Promise<string> => {
  const folderPath = await mkdtemp(join(tmpdir(), "file-state-"))
  onTestFinished(() => rm(folderPath, { recursive: true, force: true }))
  const fullPath = join(folderPath, name)
  await writeFile(fullPath, bytes)
  await chmod(fullPath, 0o640)
  return fullPath
}

// history.db holds these fingerprints, so in another form every file would read
// as changed outside the server until LAYOUT_VERSION (versions-store.ts) is raised
describe("readFileState", () => {
  it("fingerprints a text by the SHA-256 of its bytes", async () => {
    const bytes = Buffer.from("abc")

    expect(await readFileState(await createFile("Plan.md", bytes))).toEqual({
      kind: "text",
      bytes,
      mode: 0o640,
      // FIPS 180-2, appendix B.1: the digest of "abc"
      fingerprint: "sha256:ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad",
    })
  })

  it("keeps a text file that holds a NUL byte", async () => {
    const bytes = Buffer.from("a,b\u0000\n")

    expect(await readFileState(await createFile("data.csv", bytes))).toMatchObject({
      kind: "text",
      bytes,
    })
  })

  it.each([
    { label: "is not UTF-8", name: "notes.zip", bytes: Buffer.from([0x50, 0x4b, 0xff]) },
    // Its content reads as text, so only a file that is never read passes
    { label: "is a PDF, which it does not read", name: "Scan.PDF", bytes: Buffer.from("abc") },
    { label: "is an image, which it does not read", name: "photo.png", bytes: Buffer.from("abc") },
  ])(
    "fingerprints a file that $label by its size and modification time",
    async ({ name, bytes }) => {
      const fullPath = await createFile(name, bytes)
      const { mtimeNs } = await stat(fullPath, { bigint: true })

      expect(await readFileState(fullPath)).toEqual({
        kind: "other",
        mode: 0o640,
        fingerprint: `stat:3:${mtimeNs}`,
      })
    },
  )

  it.skipIf(runsAsRoot)("throws for a text file the server may not read", async () => {
    const fullPath = await createFile("data.csv", Buffer.from("a,b"))
    await chmod(fullPath, 0o000)

    expect(await captureRejection(readFileState(fullPath))).toMatchObject({
      code: "EACCES",
      syscall: "open",
      path: fullPath,
    })
  })
})

describe("readFileStateAllowingUnreadable", () => {
  it("reads the text of a file the server may read", async () => {
    const bytes = Buffer.from("abc")
    const fullPath = await createFile("data.csv", bytes)

    expect(await readFileStateAllowingUnreadable(fullPath)).toEqual({
      kind: "text",
      bytes,
      mode: 0o640,
      fingerprint: "sha256:ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad",
    })
  })

  it.skipIf(runsAsRoot)(
    "reads a text file the server may not read as one whose text is not kept",
    async () => {
      const fullPath = await createFile("data.csv", Buffer.from("a,b"))
      await chmod(fullPath, 0o000)
      const { mtimeNs } = await stat(fullPath, { bigint: true })

      expect(await readFileStateAllowingUnreadable(fullPath)).toEqual({
        kind: "other",
        mode: 0o000,
        fingerprint: `stat:3:${mtimeNs}`,
      })
    },
  )

  it.skipIf(runsAsRoot)("throws for a note the server may not read", async () => {
    const fullPath = await createFile("Plan.md", Buffer.from("text"))
    await chmod(fullPath, 0o000)

    expect(await captureRejection(readFileStateAllowingUnreadable(fullPath))).toMatchObject({
      code: "EACCES",
      syscall: "open",
      path: fullPath,
    })
  })

  it("throws when the read of a text file fails for a reason other than permissions", async () => {
    const fullPath = await createFile("data.csv", Buffer.from("a,b"))
    const diskError = Object.assign(new Error("EIO: i/o error, read"), { code: "EIO" })
    vi.mocked(readFile).mockRejectedValueOnce(diskError)

    await expect(readFileStateAllowingUnreadable(fullPath)).rejects.toBe(diskError)
  })

  it("reads a file as absent when another program removes it after the refused read", async () => {
    const fullPath = await createFile("data.csv", Buffer.from("a,b"))
    vi.mocked(readFile).mockImplementationOnce(async () => {
      await rm(fullPath)
      throw Object.assign(new Error("EACCES: permission denied, open"), { code: "EACCES" })
    })

    expect(await readFileStateAllowingUnreadable(fullPath)).toEqual({ kind: "absent" })
  })
})

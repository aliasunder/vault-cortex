import { describe, expect, it, onTestFinished } from "vitest"
import { chmod, mkdtemp, rm, stat, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { permissionDeniedError } from "../../../../../__tests__/helpers/permission-denied-error.js"
import { runsAsRoot } from "../../../../../__tests__/runs-as-root.js"
import { readFileState } from "../file-state.js"

const createFile = async (name: string, bytes: Buffer): Promise<string> => {
  const folderPath = await mkdtemp(join(tmpdir(), "file-state-"))
  onTestFinished(() => rm(folderPath, { recursive: true, force: true }))
  const fullPath = join(folderPath, name)
  await writeFile(fullPath, bytes)
  await chmod(fullPath, 0o640)
  return fullPath
}

// history.db holds these fingerprints, so in another form every file would read
// as changed outside the server until LAYOUT_VERSION (history-schema.ts) is raised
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
    // A note of these bytes is kept as text, and only the exact ending .md makes a note
    { label: "is not UTF-8 and ends .MD", name: "Plan.MD", bytes: Buffer.from([0x50, 0x4b, 0xff]) },
    // Its content reads as text, so only a file that is never read passes
    { label: "is a PDF, which it does not read", name: "Scan.PDF", bytes: Buffer.from("abc") },
    { label: "is an image, which it does not read", name: "photo.png", bytes: Buffer.from("abc") },
  ])(
    "fingerprints a file that $label by its size and modification time",
    async ({ name, bytes }) => {
      const fullPath = await createFile(name, bytes)
      const { mtimeNs } = await stat(fullPath, { bigint: true })

      expect(await readFileState(fullPath)).toEqual({
        kind: "unversioned",
        mode: 0o640,
        fingerprint: `stat:3:${mtimeNs}`,
      })
    },
  )

  it.skipIf(runsAsRoot)("throws for a text file the server may not read", async () => {
    const fullPath = await createFile("data.csv", Buffer.from("a,b"))
    await chmod(fullPath, 0o000)

    await expect(readFileState(fullPath)).rejects.toThrow(
      permissionDeniedError({ syscall: "open", path: fullPath }),
    )
  })

  // No text of these is kept, so a move or a delete of one needs no read
  it.skipIf(runsAsRoot).each([
    { label: "an image", name: "photo.png", size: 3 },
    { label: "a PDF", name: "Scan.pdf", size: 3 },
    { label: "a text file over 5 MiB", name: "data.csv", size: 5 * 1024 * 1024 + 1 },
  ])("returns the state of $label the server may not read", async ({ name, size }) => {
    const fullPath = await createFile(name, Buffer.alloc(size, "a"))
    await chmod(fullPath, 0o000)
    const { mtimeNs } = await stat(fullPath, { bigint: true })

    expect(await readFileState(fullPath)).toEqual({
      kind: "unversioned",
      mode: 0o000,
      fingerprint: `stat:${size}:${mtimeNs}`,
    })
  })
})

import { describe, expect, it, onTestFinished } from "vitest"
import { chmod, mkdtemp, rm, stat, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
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

  it("fingerprints a file that is no text by its size and modification time", async () => {
    const fullPath = await createFile("photo.png", Buffer.from([0x89, 0x50, 0x00]))
    const { mtimeNs } = await stat(fullPath, { bigint: true })

    expect(await readFileState(fullPath)).toEqual({
      kind: "other",
      mode: 0o640,
      fingerprint: `stat:3:${mtimeNs}`,
    })
  })
})

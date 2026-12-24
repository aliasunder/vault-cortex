import { mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { describe, expect, it, onTestFinished } from "vitest"

import { folderHoldsComposeFile } from "../compose-file.js"

/** An empty temp folder, removed when the test ends. */
const makeFolder = (): string => {
  const folder = mkdtempSync(join(tmpdir(), "vault-cli-compose-file-"))
  onTestFinished(() => {
    rmSync(folder, { recursive: true, force: true })
  })
  return folder
}

describe("folderHoldsComposeFile", () => {
  it.each([
    { fileName: "compose.yaml" },
    { fileName: "compose.yml" },
    { fileName: "docker-compose.yaml" },
    { fileName: "docker-compose.yml" },
  ])("is true for a folder holding $fileName", ({ fileName }) => {
    const folder = makeFolder()
    writeFileSync(join(folder, fileName), "services: {}\n")

    expect(folderHoldsComposeFile(folder)).toBe(true)
  })

  it("is false for a folder holding only a .env", () => {
    const folder = makeFolder()
    writeFileSync(join(folder, ".env"), "PORT=8000\n")

    expect(folderHoldsComposeFile(folder)).toBe(false)
  })

  it("is false for a folder that does not exist", () => {
    expect(folderHoldsComposeFile(join(makeFolder(), "missing"))).toBe(false)
  })
})

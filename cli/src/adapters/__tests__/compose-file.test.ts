import { mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { describe, expect, it, onTestFinished } from "vitest"

import { findComposeFile } from "../compose-file.js"

/** An empty temp folder, removed when the test ends. */
const makeFolder = (): string => {
  const folder = mkdtempSync(join(tmpdir(), "vault-cli-compose-file-"))
  onTestFinished(() => {
    rmSync(folder, { recursive: true, force: true })
  })
  return folder
}

describe("findComposeFile", () => {
  it.each([
    { fileName: "compose.yaml" },
    { fileName: "compose.yml" },
    { fileName: "docker-compose.yaml" },
    { fileName: "docker-compose.yml" },
  ])("finds $fileName", ({ fileName }) => {
    const folder = makeFolder()
    writeFileSync(join(folder, fileName), "services: {}\n")

    expect(findComposeFile(folder)).toBe(fileName)
  })

  it("prefers compose.yaml when the folder holds two, as docker compose does", () => {
    const folder = makeFolder()
    writeFileSync(join(folder, "docker-compose.yml"), "services: {}\n")
    writeFileSync(join(folder, "compose.yaml"), "services: {}\n")

    expect(findComposeFile(folder)).toBe("compose.yaml")
  })

  it("finds none in a folder holding only a .env", () => {
    const folder = makeFolder()
    writeFileSync(join(folder, ".env"), "PORT=8000\n")

    expect(findComposeFile(folder)).toBe(undefined)
  })

  it("finds none in a folder that does not exist", () => {
    expect(findComposeFile(join(makeFolder(), "missing"))).toBe(undefined)
  })
})

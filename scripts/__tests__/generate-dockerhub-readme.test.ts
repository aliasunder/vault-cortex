import { spawnSync } from "node:child_process"
import {
  copyFileSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs"
import { tmpdir } from "node:os"
import { join, resolve } from "node:path"
import { describe, expect, it, onTestFinished } from "vitest"

const REPO_ROOT = resolve(import.meta.dirname, "../..")
const TSX_CLI = join(REPO_ROOT, "node_modules/tsx/dist/cli.mjs")

/** The longest page Docker Hub publishes whole, written out here so a change to the script's cap shows. */
const DOCKER_HUB_CAP_BYTES = 25_000

/** What the script puts above the README's text. The dash takes three bytes,
 *  so a page's byte count is larger than its character count. */
const PAGE_HEADER =
  "<!-- AUTO-GENERATED from README.md — do not edit manually. Run: npm run generate:dockerhub-readme -->\n\n"

const SHORT_SECTION = "## Short\n\nOne line.\n\n"

const PREVIOUS_PAGE = "the page before this run\n"

/** A README whose page, the header included, is exactly `pageBytes` long. */
const readmeForPageOf = (pageBytes: number): { readme: string; longSection: string } => {
  const fixedBytes = Buffer.byteLength(`${PAGE_HEADER}${SHORT_SECTION}## Long\n\n\n`)
  const longSection = `## Long\n\n${"x".repeat(pageBytes - fixedBytes)}\n`
  return { readme: `${SHORT_SECTION}${longSection}`, longSection }
}

type GeneratorRun = { status: number | null; stdout: string; stderr: string; page: string }

/** Runs the script in a throwaway repository that already holds a page. */
const generatePage = (readme: string): GeneratorRun => {
  const repoDir = mkdtempSync(join(tmpdir(), "generate-dockerhub-readme-"))
  onTestFinished(() => rmSync(repoDir, { recursive: true, force: true }))
  mkdirSync(join(repoDir, "scripts"))
  const scriptPath = join(repoDir, "scripts", "generate-dockerhub-readme.ts")
  copyFileSync(join(REPO_ROOT, "scripts", "generate-dockerhub-readme.ts"), scriptPath)
  writeFileSync(join(repoDir, "README.md"), readme)
  writeFileSync(join(repoDir, "DOCKERHUB.md"), PREVIOUS_PAGE)

  const { status, stdout, stderr } = spawnSync(process.execPath, [TSX_CLI, scriptPath], {
    encoding: "utf8",
  })
  return { status, stdout, stderr, page: readFileSync(join(repoDir, "DOCKERHUB.md"), "utf8") }
}

describe("generate-dockerhub-readme script", () => {
  it("writes a page of exactly Docker Hub's cap, with a warning", () => {
    const { readme } = readmeForPageOf(DOCKER_HUB_CAP_BYTES)

    expect(generatePage(readme)).toEqual({
      status: 0,
      stdout: "generated DOCKERHUB.md (25000 bytes)\n",
      stderr: "warning: output is 25000 bytes — Docker Hub truncates at 25000\n",
      page: `${PAGE_HEADER}${readme}`,
    })
  })

  it("refuses a page one byte over the cap, names its largest sections and keeps the old page", () => {
    const { readme, longSection } = readmeForPageOf(DOCKER_HUB_CAP_BYTES + 1)

    expect(generatePage(readme)).toEqual({
      status: 1,
      stdout: "",
      stderr:
        "DOCKERHUB.md not written: the page is 25001 bytes, and Docker Hub cuts it at 25000.\n" +
        `Largest sections: Long (${Buffer.byteLength(longSection)} bytes), ` +
        `the text above the first section (${Buffer.byteLength(PAGE_HEADER)} bytes), ` +
        `Short (${Buffer.byteLength(SHORT_SECTION)} bytes).\n` +
        "Shorten one in README.md, or edit scripts/generate-dockerhub-readme.ts: " +
        "EXCLUDED_H2 drops a section from the page, and COMPACT_H2 keeps only its intro and tables.\n",
      page: PREVIOUS_PAGE,
    })
  })
})

describe("the committed DOCKERHUB.md", () => {
  it("is short enough for Docker Hub to publish whole", () => {
    const { size } = statSync(join(REPO_ROOT, "DOCKERHUB.md"))

    expect(size).toBeLessThanOrEqual(DOCKER_HUB_CAP_BYTES)
  })

  it("is what the script writes from the committed README.md", () => {
    const { page } = generatePage(readFileSync(join(REPO_ROOT, "README.md"), "utf8"))

    expect(readFileSync(join(REPO_ROOT, "DOCKERHUB.md"), "utf8")).toBe(page)
  })
})

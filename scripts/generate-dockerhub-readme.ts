// Generates DOCKERHUB.md from README.md with WAF-triggering content stripped.
//
// Cloudflare's WAF sits in front of Docker Hub and blocks PATCH requests whose
// body contains patterns resembling shell injection, auth headers, or security
// terminology. This script produces a "brochure" version safe for the Hub API.
//
// Usage: npm run generate:dockerhub-readme

import { readFileSync, writeFileSync } from "node:fs"
import { fileURLToPath } from "node:url"

const repoRoot = new URL("..", import.meta.url)

const resolvePath = (repoRelative: string): string => fileURLToPath(new URL(repoRelative, repoRoot))

const GITHUB_REPO = "https://github.com/aliasunder/vault-cortex"
const GITHUB_RAW = "https://raw.githubusercontent.com/aliasunder/vault-cortex/main"

const HEADER = `<!-- AUTO-GENERATED from README.md — do not edit manually. Run: npm run generate:dockerhub-readme -->\n`

const NOTICE = [
  "",
  `> **Full documentation:** [github.com/aliasunder/vault-cortex](${GITHUB_REPO})`,
  ">",
  "> This is an abbreviated version for Docker Hub. See the full README for quick-start guides, authentication details, and development instructions.",
  "",
]

const QUICKSTART_REDIRECT = [
  "",
  "## Quick Start",
  "",
  `See the [full Quick Start guide](${GITHUB_REPO}#quick-start) for local setup (2 minutes with Docker), one-click hosting on Render or Railway, remote deployment with Obsidian Sync, and MCP client configuration.`,
  "",
]

const LICENSE_REPLACEMENT = [
  "",
  "## License",
  "",
  `[MIT](${GITHUB_REPO}/blob/main/LICENSE) — see the full [License section](${GITHUB_REPO}#license) for details on bundled components.`,
  "",
]

const EXCLUDED_H2 = new Set([
  "How It Works",
  "Hybrid Search",
  "Memory",
  "Tasks",
  "Files",
  "Templates",
  "Version History",
  "Data Integrity",
  "Authentication",
  "Development",
  "Companion: obsidian-vault skill",
  "Companion: vault-onboarding skill",
  "Contributing",
  "Security",
  "Roadmap",
  "Acknowledgments",
])

/** Sections whose README text is dropped, each mapped to the lines published in its place. */
const REPLACED_H2: ReadonlyMap<string, readonly string[]> = new Map([
  ["Quick Start", QUICKSTART_REDIRECT],
  ["License", LICENSE_REPLACEMENT],
])

/** Docker Hub truncates a repository description past this many bytes, so the
 *  script refuses to write a longer page. */
const DOCKER_HUB_CAP_BYTES = 25_000

/** The run warns 1,000 bytes before the cap, so a README edit that brings the
 *  output close to it is flagged while there is still room to trim. */
const SIZE_WARNING_BYTES = DOCKER_HUB_CAP_BYTES - 1_000

// Sections where we keep only the heading, intro sentence, and tables — strip
// verbose paragraphs that add bulk without adding Docker Hub value
const COMPACT_H2 = new Set(["Properties", "Configuration", "Deployment Options"])

// Directories that need /tree/ instead of /blob/ in GitHub links
const DIRECTORY_PATHS = [
  "deploy/local/",
  "deploy/remote/",
  "deploy/render/",
  "deploy/railway/",
  "templates/memory/",
]

const rewriteUrls = (line: string): string => {
  // Reassigned by each rewrite in turn, because a later one must not see the links
  // an earlier one handled
  let result = line

  result = result.replace(/src="\.\/assets\//g, `src="${GITHUB_RAW}/assets/`)

  result = result.replace(/\]\(\.\/assets\//g, `](${GITHUB_RAW}/assets/`)

  // Before the generic `](./` rewrite below, which would turn these into /blob/ links.
  for (const dir of DIRECTORY_PATHS) {
    result = result.replaceAll(`](./${dir}`, `](${GITHUB_REPO}/tree/main/${dir}`)
  }

  result = result.replace(/\]\(\.\//g, `](${GITHUB_REPO}/blob/main/`)

  result = result.replace(/\]\(#/g, `](${GITHUB_REPO}#`)

  return result
}

/** Collapses markdown table padding (`|  a  |  b |` becomes `| a | b |`) —
 *  renders identically but saves hundreds of bytes per row against Docker
 *  Hub's 25000-byte cap. Divider rows compress too (still valid markdown).
 *  Assumes no escaped pipes (\|) in cells — the README's tables have none. */
const compressTableRow = (line: string): string => {
  if (!line.startsWith("|")) return line
  const cells = line.split("|").map((cell) => cell.trim())
  return cells.join(" | ").trim()
}

const isContentsLine = (line: string): boolean => line.startsWith("**Contents**")

/** DeepWiki documents the source repo, not the image. */
const isDeepWikiBadge = (line: string): boolean => line.startsWith("[![Ask DeepWiki]")

const parseHeading = (line: string): { level: number; text: string } | undefined => {
  const match = line.match(/^(#{2,3})\s+(.+)$/)

  if (!match?.[1] || !match[2]) return undefined
  return { level: match[1].length, text: match[2] }
}

// eslint-disable-next-line complexity -- this function is over the limit; split it before adding a branch
const buildPage = (readme: string): string => {
  const lines = readme.split("\n")
  const output: string[] = [HEADER]

  // Parser state carried from one README line to the next.
  let insideFence = false
  let insideDetails = false
  let skipSection = false
  let insertedNotice = false
  let compactSection = false
  let droppingPostTableProse = false

  for (const line of lines) {
    if (line.startsWith("```")) {
      insideFence = !insideFence
      continue
    }
    if (insideFence) continue

    if (line.trim() === "<details>") {
      insideDetails = true
      continue
    }
    if (line.trim() === "</details>") {
      insideDetails = false
      continue
    }
    if (insideDetails) continue

    if (isContentsLine(line)) continue

    if (isDeepWikiBadge(line)) continue

    const heading = parseHeading(line)

    // An H2 decides whether its whole section, H3 subsections included, is
    // skipped, and only the next H2 ends a skip
    if (heading?.level === 2) {
      if (EXCLUDED_H2.has(heading.text)) {
        skipSection = true
        continue
      }

      const replacementLines = REPLACED_H2.get(heading.text)

      if (replacementLines) {
        skipSection = true
        output.push(...replacementLines)
        continue
      }

      skipSection = false
      compactSection = COMPACT_H2.has(heading.text)
      droppingPostTableProse = false
    }

    if (skipSection) continue

    // Compact sections keep only the heading, intro, and tables — an H3
    // subsection's prose is already dropped below, so dropping the
    // heading too avoids publishing an empty section title.
    if (heading?.level === 3 && compactSection) continue

    // In compact sections, keep heading + intro + tables. The first non-blank
    // line after a table starts dropping prose, until the next table row.
    if (compactSection && !heading) {
      const isTableRow = line.startsWith("|")

      if (isTableRow) {
        droppingPostTableProse = false
      } else if (droppingPostTableProse) {
        continue
      } else if (line.trim() !== "") {
        const lastTableIndex = output.findLastIndex((outputLine) => outputLine.startsWith("|"))
        const lastHeadingIndex = output.findLastIndex(
          (outputLine) => parseHeading(outputLine) !== undefined,
        )
        const followsSectionTable = lastTableIndex > lastHeadingIndex

        if (followsSectionTable) {
          droppingPostTableProse = true
          continue
        }
      }
    }

    // The README's centered banner ends at the first `</div>`, and the
    // Docker Hub notice goes right below it.
    if (!insertedNotice && line.trim() === "</div>") {
      output.push(rewriteUrls(line))
      output.push(...NOTICE)
      insertedNotice = true
      continue
    }

    output.push(compressTableRow(rewriteUrls(line)))
  }

  // Collapse runs of 3+ blank lines to 2
  const collapsed: string[] = []
  // Blank lines in a row so far, carried from one line to the next
  let blankRun = 0
  for (const line of output) {
    if (line.trim() === "") {
      blankRun++
      if (blankRun > 2) continue
    } else {
      blankRun = 0
    }
    collapsed.push(line)
  }

  // Trim trailing blanks, ensure single newline at end
  while (collapsed.length > 0 && collapsed.at(-1)?.trim() === "") {
    collapsed.pop()
  }
  collapsed.push("")

  return collapsed.join("\n")
}

/** Matches the start of each H2 line, so a split there keeps the heading with its section. */
const BEFORE_H2 = /^(?=## )/m

/** Says where a page over the cap has the most to trim. */
const describeLargestSections = (page: string): string => {
  const sectionSizes = page.split(BEFORE_H2).map((section) => {
    const [firstLine = ""] = section.split("\n", 1)
    return {
      title: parseHeading(firstLine)?.text ?? "the text above the first section",
      bytes: Buffer.byteLength(section, "utf-8"),
    }
  })

  return sectionSizes
    .toSorted((first, second) => second.bytes - first.bytes)
    .slice(0, 3)
    .map(({ title, bytes }) => `${title} (${bytes} bytes)`)
    .join(", ")
}

const page = buildPage(readFileSync(resolvePath("README.md"), "utf-8"))
const pageBytes = Buffer.byteLength(page, "utf-8")

if (pageBytes > DOCKER_HUB_CAP_BYTES) {
  console.error(
    `DOCKERHUB.md not written: the page is ${pageBytes} bytes, and Docker Hub cuts it at ${DOCKER_HUB_CAP_BYTES}.\n` +
      `Largest sections: ${describeLargestSections(page)}.\n` +
      "Shorten one in README.md, or edit scripts/generate-dockerhub-readme.ts: EXCLUDED_H2 drops a section from the page, and COMPACT_H2 keeps only its intro and tables.",
  )
  process.exit(1)
}

writeFileSync(resolvePath("DOCKERHUB.md"), page, "utf-8")

console.log(`generated DOCKERHUB.md (${pageBytes} bytes)`)
if (pageBytes > SIZE_WARNING_BYTES) {
  console.warn(
    `warning: output is ${pageBytes} bytes — Docker Hub truncates at ${DOCKER_HUB_CAP_BYTES}`,
  )
}

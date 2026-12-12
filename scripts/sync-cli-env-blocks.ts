// Syncs the optional env blocks from deploy/<mode>/.env.example into the
// CLI's env-templates.ts constants. The deploy/ .env.example files are the
// single source of truth for optional variable documentation.
//
// scripts/__tests__/sync-cli-env-blocks.test.ts fails CI when these drift;
// this script is the one-command fix.
//
// Usage: npm run sync:cli-env-blocks

import { readFileSync, writeFileSync } from "node:fs"
import { fileURLToPath } from "node:url"

const repoRoot = new URL("..", import.meta.url)

const resolvePath = (repoRelative: string): string => fileURLToPath(new URL(repoRelative, repoRoot))

// --- Optional env block sync (extract + embed) -------------------------------

/** Header prepended to each optional block in the CLI-generated .env. */
const CLI_OPTIONAL_HEADER = `# Optional ──────────────────────────────────────────────────
# To change a setting: run "npx vault-cortex@latest configure --dir
# <this folder>", or edit its value here (uncommenting it first if
# needed) and apply with "npx vault-cortex@latest restart --dir
# <this folder>" (plain docker restart does not re-read this file).

`

/**
 * Extracts the optional section from a .env.example file — everything after
 * the `# Optional ──────` header line. Returns the content without the header
 * itself (the CLI prepends its own instruction-enriched header).
 */
const extractOptionalSection = (envExampleContent: string): string => {
  const headerPattern = /^# Optional\b[^\n]*/m
  const match = headerPattern.exec(envExampleContent)

  if (!match) {
    throw new Error("could not find '# Optional' header in .env.example")
  }
  const afterHeader = envExampleContent.slice(match.index + match[0].length)
  return afterHeader.replace(/^\n+/, "")
}

/**
 * Removes the VAULT_PASSWORD entry block from the remote optional section.
 * VAULT_PASSWORD is handled conditionally in buildRemoteEnv's required section,
 * not in the optional block.
 */
const removeVaultPasswordBlock = (optionalContent: string): string => {
  const blocks = optionalContent.split("\n\n")
  const filtered = blocks.filter((block) => !block.includes("VAULT_PASSWORD"))
  return filtered.join("\n\n")
}

/**
 * Replaces content between sync markers in env-templates.ts. Markers are line comments
 * like `// sync:local-optional:begin` and `// sync:local-optional:end`.
 */
const replaceSyncBlock = ({
  fileContent,
  blockName,
  newContent,
}: {
  fileContent: string
  blockName: string
  newContent: string
}): string => {
  const beginMarker = `// sync:${blockName}:begin`
  const endMarker = `// sync:${blockName}:end`

  const beginIndex = fileContent.indexOf(beginMarker)
  const endIndex = fileContent.indexOf(endMarker)

  if (beginIndex === -1 || endIndex === -1) {
    throw new Error(`sync markers for '${blockName}' not found in env-templates.ts`)
  }

  const beforeBlock = fileContent.slice(0, beginIndex + beginMarker.length)
  const afterBlock = fileContent.slice(endIndex)

  return `${beforeBlock}\n${newContent}\n${afterBlock}`
}

const envSources = [
  {
    envExample: "deploy/local/.env.example",
    blockName: "local-optional",
    constName: "LOCAL_OPTIONAL_BLOCK",
    transform: (section: string): string => section,
  },
  {
    envExample: "deploy/remote/.env.example",
    blockName: "remote-optional",
    constName: "REMOTE_OPTIONAL_BLOCK",
    transform: removeVaultPasswordBlock,
  },
]

const envTemplatesPath = resolvePath("cli/src/rules/env-templates.ts")
// Mutable — each loop iteration replaces a different sync block in the file content
let envTemplatesContent = readFileSync(envTemplatesPath, "utf8")

for (const { envExample, blockName, constName, transform } of envSources) {
  const exampleContent = readFileSync(resolvePath(envExample), "utf8")
  const optionalSection = extractOptionalSection(exampleContent)
  const transformedSection = transform(optionalSection)

  // The section goes inside a template literal, where a backslash starts an
  // escape, a backtick ends the literal and `${` starts an interpolation.
  const escapedSection = transformedSection
    .replaceAll("\\", "\\\\")
    .replaceAll("`", "\\`")
    .replaceAll("${", "\\${")

  const blockContent = `const ${constName} = \`${CLI_OPTIONAL_HEADER}${escapedSection}\`
`

  envTemplatesContent = replaceSyncBlock({
    fileContent: envTemplatesContent,
    blockName,
    newContent: blockContent,
  })
  console.log(`synced ${envExample} optional section -> env-templates.ts ${constName}`)
}

writeFileSync(envTemplatesPath, envTemplatesContent)

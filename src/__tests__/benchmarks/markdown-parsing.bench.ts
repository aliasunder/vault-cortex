/**
 * The Obsidian Markdown parsers that run on every note the index reads, at
 * startup and on each edit the watcher sees. Each benchmark parses the same
 * 20 synthetic notes.
 */
import { describe, test } from "vitest"
import { parseBodyTags } from "../../vault-mcp/obsidian-markdown/body-tags.js"
import { parseNote, splitPropertiesBlock } from "../../vault-mcp/obsidian-markdown/frontmatter.js"
import { parseHeadings } from "../../vault-mcp/obsidian-markdown/headings.js"
import { splitIntoLines } from "../../vault-mcp/obsidian-markdown/lines.js"
import { links } from "../../vault-mcp/obsidian-markdown/links.js"
import { stripMarkdownSyntax } from "../../vault-mcp/obsidian-markdown/plaintext.js"
import { tasks } from "../../vault-mcp/obsidian-markdown/tasks.js"
import { chunkContent } from "../../vault-mcp/search/chunker.js"
import { buildSyntheticVault } from "./synthetic-vault.js"

const notes = buildSyntheticVault(20)
const parsedNotes = notes.map((note) => ({ ...note, ...parseNote(note.rawContent) }))
const bodies = notes.map((note) => splitPropertiesBlock(note.rawContent).body)

describe("markdown parsing", () => {
  test("properties block", async ({ bench }) => {
    await bench("parseNote", () => {
      for (const note of notes) parseNote(note.rawContent)
    }).run()
  })

  test("links", async ({ bench }) => {
    await bench("links.extractAll", () => {
      for (const note of parsedNotes) links.extractAll(note.content, note.data)
    }).run()
  })

  test("tasks", async ({ bench }) => {
    await bench("tasks.extractTasks", () => {
      for (const note of notes) tasks.extractTasks(note.rawContent)
    }).run()
  })

  test("body tags", async ({ bench }) => {
    await bench("parseBodyTags", () => {
      for (const body of bodies) parseBodyTags(body)
    }).run()
  })

  test("headings", async ({ bench }) => {
    await bench("parseHeadings", () => {
      for (const body of bodies) parseHeadings(splitIntoLines(body))
    }).run()
  })

  test("plain text", async ({ bench }) => {
    await bench("stripMarkdownSyntax", () => {
      for (const body of bodies) stripMarkdownSyntax(body)
    }).run()
  })

  test("chunking", async ({ bench }) => {
    await bench("chunkContent", () => {
      for (const note of parsedNotes) {
        chunkContent({ noteTitle: note.title, bodyContent: note.content, sourcePath: note.path })
      }
    }).run()
  })
})

import { spawnSync } from "node:child_process"
import { mkdtemp, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { describe, it, expect, onTestFinished } from "vitest"
import {
  headingsIn,
  listedTagNames,
  loadObsidianTagOracle,
  readOracleInputs,
  storedLinksIn,
  taskLinesIn,
} from "../obsidian-tag-oracle.js"

/** A file holding `content` in a temporary folder removed when the test finishes. */
const writeTempFile = async (fileName: string, content: string): Promise<string> => {
  const tempDir = await mkdtemp(join(tmpdir(), "obsidian-tag-oracle-"))
  onTestFinished(() => rm(tempDir, { recursive: true }))
  const filePath = join(tempDir, fileName)
  await writeFile(filePath, content, "utf8")
  return filePath
}

/**
 * A stand-in for the worker bundle, written for these tests: a classic worker
 * script that decodes the note bytes it receives and posts the note text,
 * parsed as JSON, back as its reply. Each test's note text is the reply it
 * wants the oracle to read.
 */
const ECHOING_WORKER_SOURCE = `
self.onmessage = (event) => {
  const noteText = new TextDecoder().decode(event.data.metadataCache)
  self.postMessage(JSON.parse(noteText))
}
`

const loadEchoingOracle = async () => {
  const workerPath = await writeTempFile("echoing-worker.js", ECHOING_WORKER_SOURCE)
  return { workerPath, readTags: loadObsidianTagOracle(workerPath) }
}

describe("loadObsidianTagOracle", () => {
  it("returns the reply's raw tags in the reply's order", async () => {
    const { readTags } = await loadEchoingOracle()

    const rawTags = readTags(JSON.stringify({ tags: [{ tag: "#zeta/" }, { tag: "#älpha" }] }))

    expect(rawTags).toEqual(["#zeta/", "#älpha"])
  })

  it.each([
    { label: "a null reply", reply: null },
    { label: "a reply with no tags field", reply: { links: [] } },
    { label: "a reply whose tags are null", reply: { tags: null } },
  ])("reads $label as no tags", async ({ reply }) => {
    const { readTags } = await loadEchoingOracle()

    expect(readTags(JSON.stringify(reply))).toEqual([])
  })

  it.each([
    { label: "tags that are a falsy non-list", reply: { tags: 0 } },
    { label: "a tag entry without a text tag", reply: { tags: [{ tag: 7 }] } },
    { label: "links that are a falsy non-list", reply: { links: 0 } },
    { label: "a link entry without a text link", reply: { links: [{ link: "a" }, { link: 3 }] } },
    { label: "an embed entry without a text link", reply: { embeds: [{ link: 3 }] } },
    { label: "a heading entry without text", reply: { headings: [{ level: 2 }] } },
    { label: "a heading entry without a level", reply: { headings: [{ heading: "Plan" }] } },
    { label: "a list item without a position", reply: { listItems: [{ task: " " }] } },
    {
      label: "a list item without a start",
      reply: { listItems: [{ task: " ", position: {} }] },
    },
    {
      label: "a list item without a line",
      reply: { listItems: [{ task: " ", position: { start: {} } }] },
    },
    {
      label: "a list item whose checkbox is not text",
      reply: { listItems: [{ task: 1, position: { start: { line: 0 } } }] },
    },
  ])("throws on a reply with $label", async ({ reply }) => {
    const { workerPath, readTags } = await loadEchoingOracle()
    const replyText = JSON.stringify(reply)

    expect(() => readTags(replyText)).toThrow(
      new Error(`unexpected reply from ${workerPath}: ${replyText}`),
    )
  })

  it.each([
    { label: "a list", reply: [] },
    { label: "a number", reply: 0 },
  ])("throws on a reply that is $label", async ({ reply }) => {
    const { workerPath, readTags } = await loadEchoingOracle()
    const replyText = JSON.stringify(reply)

    expect(() => readTags(replyText)).toThrow(
      new Error(`unexpected reply from ${workerPath}: ${replyText}`),
    )
  })

  it("throws when the worker posts no reply", async () => {
    const workerPath = await writeTempFile("mute-worker.js", "self.onmessage = () => {}\n")
    const readTags = loadObsidianTagOracle(workerPath)

    expect(() => readTags("#tag")).toThrow(
      new Error(`unexpected reply from ${workerPath}: undefined`),
    )
  })

  it("throws when the bundle installs no message handler", async () => {
    const workerPath = await writeTempFile("silent-worker.js", "self.ready = true\n")

    expect(() => loadObsidianTagOracle(workerPath)).toThrow(
      new Error(`${workerPath} did not install a message handler`),
    )
  })
})

describe("storedLinksIn", () => {
  it("returns the reply's stored links, then its embeds, in the reply's order", () => {
    const reply = {
      links: [{ link: "b.md#h" }, { link: "Old" }],
      embeds: [{ link: "photo.png" }],
    }

    expect(storedLinksIn(reply)).toEqual(["b.md#h", "Old", "photo.png"])
  })

  it.each([
    { label: "a null reply", reply: null },
    { label: "a reply with no links or embeds field", reply: { tags: [] } },
    { label: "a reply whose links and embeds are null", reply: { links: null, embeds: null } },
  ])("reads $label as no links", ({ reply }) => {
    expect(storedLinksIn(reply)).toEqual([])
  })
})

describe("headingsIn", () => {
  it("writes each heading with its level in hashes, in the reply's order", () => {
    const reply = {
      headings: [
        { heading: "Plan %%draft%%", level: 2 },
        { heading: "Top", level: 1 },
      ],
    }

    expect(headingsIn(reply)).toEqual(["## Plan %%draft%%", "# Top"])
  })

  it.each([
    { label: "a null reply", reply: null },
    { label: "a reply whose headings are null", reply: { headings: null } },
  ])("reads $label as no headings", ({ reply }) => {
    expect(headingsIn(reply)).toEqual([])
  })
})

describe("taskLinesIn", () => {
  it("returns the 1-based lines of the items with a checkbox, leaving out plain bullets", () => {
    const reply = {
      listItems: [
        { task: " ", position: { start: { line: 0 } } },
        { position: { start: { line: 1 } } },
        { task: "x", position: { start: { line: 4 } } },
      ],
    }

    expect(taskLinesIn(reply)).toEqual([1, 5])
  })

  it.each([
    { label: "a null reply", reply: null },
    { label: "a reply whose list items are null", reply: { listItems: null } },
  ])("reads $label as no tasks", ({ reply }) => {
    expect(taskLinesIn(reply)).toEqual([])
  })
})

describe("listedTagNames", () => {
  it("removes the hash and one trailing slash, and drops names left empty or made of digits only", () => {
    const rawTags = ["#a/", "#b//", "#/", "#123/", "#123", "#y1984", "#c"]

    expect(listedTagNames(rawTags)).toEqual(["a", "b/", "y1984", "c"])
  })
})

describe("readOracleInputs", () => {
  it("labels each text input by its position and keeps labelled records as written", async () => {
    const inputsPath = await writeTempFile(
      "inputs.json",
      JSON.stringify(["#first", { label: "named", input: "#second" }, "#third"]),
    )

    expect(readOracleInputs(inputsPath)).toEqual([
      { label: "input 1", input: "#first" },
      { label: "named", input: "#second" },
      { label: "input 3", input: "#third" },
    ])
  })

  it("throws when the file does not hold a JSON array", async () => {
    const inputsPath = await writeTempFile("inputs.json", JSON.stringify({ input: "#a" }))

    expect(() => readOracleInputs(inputsPath)).toThrow(
      new Error(`${inputsPath} must hold a JSON array`),
    )
  })

  it.each([
    { label: "a label and no input", entry: { label: "no input" } },
    { label: "an input and no label", entry: { input: "#b" } },
  ])("throws naming the position of a record with $label", async ({ entry }) => {
    const inputsPath = await writeTempFile("inputs.json", JSON.stringify(["#a", entry]))

    expect(() => readOracleInputs(inputsPath)).toThrow(
      new Error(`${inputsPath}[1] is neither a string nor { label, input }`),
    )
  })
})

describe("obsidian-tag-oracle entry script", () => {
  const runEntryScript = (
    args: ReadonlyArray<string>,
  ): { status: number | null; stdout: string; stderr: string } => {
    const { status, stdout, stderr } = spawnSync(
      process.execPath,
      ["--import", "tsx", "scripts/obsidian-tag-oracle.ts", ...args],
      { encoding: "utf8" },
    )
    return { status, stdout, stderr }
  }

  it("prints what the worker reads in each input", async () => {
    const workerPath = await writeTempFile("echoing-worker.js", ECHOING_WORKER_SOURCE)
    const reply = {
      tags: [{ tag: "#a/" }],
      links: [{ link: "b.md" }],
      headings: [{ heading: "Plan", level: 2 }],
      listItems: [{ task: " ", position: { start: { line: 3 } } }],
    }
    const input = JSON.stringify(reply)
    const inputsPath = await writeTempFile("inputs.json", JSON.stringify([input]))

    const { status, stdout, stderr } = runEntryScript([workerPath, inputsPath])

    expect({ status, stderr }).toEqual({ status: 0, stderr: "" })
    expect(JSON.parse(stdout)).toEqual([
      {
        label: "input 1",
        input,
        rawTags: ["#a/"],
        listedNames: ["a"],
        storedLinks: ["b.md"],
        headings: ["## Plan"],
        taskLines: [4],
      },
    ])
    // A process start that loads TypeScript can be slow on a busy machine
  }, 30_000)

  it("prints its usage and fails when the inputs file is not named", () => {
    expect(runEntryScript(["worker.js"])).toEqual({
      status: 2,
      stdout: "",
      stderr: "usage: tsx scripts/obsidian-tag-oracle.ts <worker.js> <inputs.json>\n",
    })
    // A process start that loads TypeScript can be slow on a busy machine
  }, 30_000)
})

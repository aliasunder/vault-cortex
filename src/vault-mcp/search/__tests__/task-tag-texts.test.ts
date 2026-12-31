import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { setImmediate as setImmediateAsync } from "node:timers/promises"
import Database from "better-sqlite3"
import * as sqliteVec from "sqlite-vec"
import { describe, expect, it, onTestFinished, vi } from "vitest"
import { unusedPdfExtractor } from "../../../__tests__/helpers/pdf-extractor.js"
import { logger } from "../../../logger.js"
import type { BodyTagParser } from "../body-tag-parser.js"
import type { Embedder } from "../embedder.js"
import { createSearchIndex, type SearchIndex } from "../search-index.js"
import { inProcessBodyTagParser, withBodyTags } from "./body-tag-test-helpers.js"
import { DEFAULT_MODEL_STUB } from "./helpers/default-model-stub.js"

const DIMENSIONS = 384

const createCountingEmbedder = (vectorSettings = DEFAULT_MODEL_STUB.vectorSettings) => {
  const toVector = (): Float32Array => new Float32Array(vectorSettings.dimensions).fill(0.1)
  return {
    vectorSettings,
    embedQuery: vi.fn<Embedder["embedQuery"]>().mockImplementation(async () => toVector()),
    embedPassage: vi.fn<Embedder["embedPassage"]>().mockImplementation(async () => toVector()),
    embedPassages: vi
      .fn<Embedder["embedPassages"]>()
      .mockImplementation(async (texts) => texts.map(toVector)),
  }
}

/** A temp folder for one test's index database and vault. */
const createTempFolder = async (): Promise<string> => {
  const folder = await mkdtemp(join(tmpdir(), "task-tag-texts-"))
  onTestFinished(() => rm(folder, { recursive: true, force: true }))
  return folder
}

/** Reads an index database beside the index that owns it. */
const openStoredTexts = (dbPath: string) => {
  const db = new Database(dbPath, { readonly: true })
  sqliteVec.load(db)
  onTestFinished(() => {
    db.close()
  })

  return {
    /** Each stored text's id and whether it has a vector, in id order. */
    texts: () => {
      return db
        .prepare(
          `SELECT id, text, embedding IS NOT NULL AS embedded
           FROM task_tag_texts ORDER BY id`,
        )
        .all()
    },
    textNames: () => {
      return db.prepare("SELECT text FROM task_tag_texts ORDER BY text").pluck().all()
    },
    keywordTexts: () => {
      return db.prepare("SELECT text FROM task_tag_texts_fts ORDER BY text").pluck().all()
    },
    vectorTextIds: () => {
      return db
        .prepare("SELECT id FROM task_tag_texts WHERE embedding IS NOT NULL ORDER BY id")
        .pluck()
        .all()
    },
  }
}

type TestNote = { notePath: string; rawContent: string }

/** Indexes a note without starting any embedding. */
const storeNote = (index: SearchIndex, note: TestNote): symbol => {
  return index.upsertNote(
    withBodyTags({
      filePath: note.notePath,
      rawContent: note.rawContent,
      fileStat: { mtimeMs: 1000, size: note.rawContent.length },
    }),
    logger,
  )
}

const saveNote = async (index: SearchIndex, note: TestNote): Promise<void> => {
  const sourceVersion = storeNote(index, note)
  await index.embedNote({ sourceVersion, ...note }, logger)
}

/** Resolves once every note is indexed, with the background passes still running. */
const startUpdate = (
  index: SearchIndex,
  params: { vaultPath: string; bodyTagParser?: BodyTagParser },
) => {
  const { vaultPath, bodyTagParser = inProcessBodyTagParser } = params
  return index.updateFromVault(
    {
      vaultPath,
      leadsToServerFolder: () => false,
      bodyTagParser,
      pdfExtractor: unusedPdfExtractor,
      maxFileBytes: 1_000_000,
    },
    logger,
  )
}

const runUpdate = async (index: SearchIndex, vaultPath: string): Promise<void> => {
  const { embedding, bodyTags, rereadStoredFiles } = await startUpdate(index, { vaultPath })
  await Promise.all([embedding, bodyTags, rereadStoredFiles()])
}

describe("saved texts", () => {
  it("stores each distinct task description, property tag and body tag once", async () => {
    const dbPath = join(await createTempFolder(), "index.db")
    const index = createSearchIndex(dbPath)

    await saveNote(index, {
      notePath: "a.md",
      rawContent: "---\ntags: [garden]\n---\n\n#seeds\n\n- [ ] Water plants\n- [x] Water plants\n",
    })
    await saveNote(index, {
      notePath: "b.md",
      rawContent: "---\ntags: [garden]\n---\n\n- [ ] Buy soil\n",
    })

    const stored = ["Buy soil", "Water plants", "garden", "seeds"]
    expect(openStoredTexts(dbPath).textNames()).toEqual(stored)
    expect(openStoredTexts(dbPath).keywordTexts()).toEqual(stored)
  })

  it("stores no text for a task with no description", async () => {
    const dbPath = join(await createTempFolder(), "index.db")
    const index = createSearchIndex(dbPath)

    storeNote(index, { notePath: "a.md", rawContent: "- [ ] 📅 2026-01-01\n- [ ] Water plants\n" })

    const { tasks } = index.listTasks({}, logger)
    expect(tasks.map((task) => task.description)).toEqual(["", "Water plants"])
    expect(openStoredTexts(dbPath).textNames()).toEqual(["Water plants"])
  })

  it("leaves no text behind when the note's save rolls back", async () => {
    const dbPath = join(await createTempFolder(), "index.db")
    const index = createSearchIndex(dbPath)
    // Fails after the texts are saved, because links are written last
    const blocker = new Database(dbPath)
    onTestFinished(() => {
      blocker.close()
    })
    blocker.exec(
      "CREATE TRIGGER refuse_links BEFORE INSERT ON links BEGIN SELECT RAISE(ABORT, 'links refused'); END",
    )

    const save = saveNote(index, {
      notePath: "a.md",
      rawContent: "[[Other]]\n\n- [ ] Water plants\n",
    })

    // A SqliteError also carries its stack, so only its code and message are matched
    await expect(save).rejects.toMatchObject({
      code: "SQLITE_CONSTRAINT_TRIGGER",
      message: "links refused",
    })
    expect(openStoredTexts(dbPath).textNames()).toEqual([])
    expect(openStoredTexts(dbPath).keywordTexts()).toEqual([])
  })
})

describe("background embedding", () => {
  it("embeds only the edited task when a note is saved again", async () => {
    const dbPath = join(await createTempFolder(), "index.db")
    const embedder = createCountingEmbedder()
    const index = createSearchIndex(dbPath, embedder)
    const stored = openStoredTexts(dbPath)
    await saveNote(index, {
      notePath: "board.md",
      rawContent: "- [ ] Water plants\n- [ ] Buy soil\n",
    })
    await vi.waitFor(() => {
      expect(stored.vectorTextIds()).toEqual([1, 2])
    })
    embedder.embedPassage.mockClear()

    await saveNote(index, {
      notePath: "board.md",
      rawContent: "- [ ] Water plants\n- [ ] Buy compost\n",
    })
    await vi.waitFor(() => {
      expect(stored.vectorTextIds()).toEqual([1, 2, 3])
    })

    const embeddedTexts = embedder.embedPassage.mock.calls.map(([text]) => text)
    expect(embeddedTexts.filter((text) => !text.startsWith("board"))).toEqual(["Buy compost"])
  })

  it("gives the model a link's alias, not its folder path", async () => {
    const dbPath = join(await createTempFolder(), "index.db")
    const embedder = createCountingEmbedder()
    const index = createSearchIndex(dbPath, embedder)

    await saveNote(index, {
      notePath: "board.md",
      rawContent: "- [ ] **Water plants** ([[Projects/garden/notes|details]])\n",
    })

    await vi.waitFor(() => {
      expect(embedder.embedPassage).toHaveBeenCalledWith("Water plants (details)")
    })
  })

  it("gives the model a snake_case tag or name whole, without Markdown markers", async () => {
    const embedder = createCountingEmbedder()
    const index = createSearchIndex(":memory:", embedder)

    await saveNote(index, {
      notePath: "board.md",
      rawContent: "---\ntags: [to_read_later]\n---\n\n- [ ] _Soon_ rename user_id to account_id\n",
    })

    await vi.waitFor(() => {
      expect(embedder.embedPassage).toHaveBeenCalledWith("to_read_later")
      expect(embedder.embedPassage).toHaveBeenCalledWith("Soon rename user_id to account_id")
    })
  })

  it("embeds a note saved during a backlog before the backlog ends", async () => {
    const dbPath = join(await createTempFolder(), "index.db")
    const embedder = createCountingEmbedder()
    const index = createSearchIndex(dbPath, embedder)
    // Ten texts saved with no embedding are the backlog
    const backlog = Array.from({ length: 10 }, (_, taskNumber) => `- [ ] Old task ${taskNumber}`)
    storeNote(index, { notePath: "backlog.md", rawContent: `${backlog.join("\n")}\n` })
    await saveNote(index, { notePath: "first.md", rawContent: "First note.\n" })

    await saveNote(index, { notePath: "second.md", rawContent: "Second note.\n" })
    await vi.waitFor(() => {
      expect(openStoredTexts(dbPath).vectorTextIds()).toHaveLength(10)
    })

    const embeddedTexts = embedder.embedPassage.mock.calls.map(([text]) => text)
    const secondNotePosition = embeddedTexts.findIndex((text) => text.startsWith("second"))
    const lastBacklogPosition = embeddedTexts.findLastIndex((text) => text.startsWith("Old task"))
    expect(secondNotePosition).toBeGreaterThan(-1)
    expect(secondNotePosition).toBeLessThan(lastBacklogPosition)
  })

  it("embeds each text once, newest first, when several notes are saved during a backlog", async () => {
    const dbPath = join(await createTempFolder(), "index.db")
    const embedder = createCountingEmbedder()
    const index = createSearchIndex(dbPath, embedder)
    storeNote(index, { notePath: "a.md", rawContent: "- [ ] Task one\n" })
    storeNote(index, { notePath: "b.md", rawContent: "- [ ] Task two\n" })
    storeNote(index, { notePath: "c.md", rawContent: "- [ ] Task three\n" })

    await Promise.all([
      saveNote(index, { notePath: "first.md", rawContent: "First note.\n" }),
      saveNote(index, { notePath: "second.md", rawContent: "Second note.\n" }),
    ])
    await vi.waitFor(() => {
      expect(openStoredTexts(dbPath).vectorTextIds()).toEqual([1, 2, 3])
    })

    const taskCalls = embedder.embedPassage.mock.calls.filter(([text]) => text.startsWith("Task"))
    expect(taskCalls).toEqual([["Task three"], ["Task two"], ["Task one"]])
  })

  it("waits while a tool call runs, and embeds once it returns", async () => {
    const embedder = createCountingEmbedder()
    const index = createSearchIndex(":memory:", embedder)
    const embeddedNote = { notePath: "a.md", rawContent: "A note with no task.\n" }
    await saveNote(index, embeddedNote)
    storeNote(index, { notePath: "b.md", rawContent: "- [ ] Water plants\n" })
    const toolCall = Promise.withResolvers<undefined>()
    const trackedCall = index.trackForegroundWork(() => toolCall.promise)

    // Its own chunk is embedded already, so this save only starts the embedding of the stored task
    await saveNote(index, embeddedNote)
    // Two turns let the task's job reach its wait
    await setImmediateAsync()
    await setImmediateAsync()
    expect(embedder.embedPassage).not.toHaveBeenCalledWith("Water plants")

    toolCall.resolve(undefined)
    await trackedCall
    await vi.waitFor(() => {
      expect(embedder.embedPassage).toHaveBeenCalledWith("Water plants")
    })
  })

  it("cuts a task longer than the model input limit", async () => {
    const embedder = createCountingEmbedder()
    const index = createSearchIndex(":memory:", embedder)

    await saveNote(index, { notePath: "a.md", rawContent: `- [ ] ${"x".repeat(32_769)}\n` })

    await vi.waitFor(() => {
      expect(embedder.embedPassage).toHaveBeenCalledWith("x".repeat(32_768))
    })
  })

  it("never gives a new text the vector of one deleted while the model read it", async () => {
    const folder = await createTempFolder()
    const dbPath = join(folder, "index.db")
    const vaultPath = join(folder, "vault")
    await mkdir(vaultPath)
    await writeFile(join(vaultPath, "a.md"), "No tasks now.\n")
    const embedder = createCountingEmbedder()
    const oldTextVector = Promise.withResolvers<Float32Array>()
    embedder.embedPassage.mockImplementation(async (text) => {
      if (text === "Old wording") return oldTextVector.promise
      return new Float32Array(DIMENSIONS).fill(0.1)
    })
    const index = createSearchIndex(dbPath, embedder)
    await saveNote(index, { notePath: "a.md", rawContent: "- [ ] Old wording\n" })
    await vi.waitFor(() => {
      expect(embedder.embedPassage).toHaveBeenCalledWith("Old wording")
    })

    // The pass after the start deletes the old text, and the new one never takes its id
    const { embedding, bodyTags, rereadStoredFiles } = await startUpdate(index, { vaultPath })
    void rereadStoredFiles()
    storeNote(index, { notePath: "b.md", rawContent: "- [ ] New wording\n" })
    const newTextUnembedded = [{ id: 2, text: "New wording", embedded: 0 }]
    expect(openStoredTexts(dbPath).texts()).toEqual(newTextUnembedded)
    oldTextVector.resolve(new Float32Array(DIMENSIONS).fill(0.9))
    await Promise.all([embedding, bodyTags])

    await vi.waitFor(() => {
      expect(openStoredTexts(dbPath).texts()).toEqual([{ id: 2, text: "New wording", embedded: 1 }])
    })
    expect(embedder.embedPassage).toHaveBeenCalledWith("New wording")
  })

  it("embeds tasks after every note of a startup update", async () => {
    const folder = await createTempFolder()
    const vaultPath = join(folder, "vault")
    await mkdir(vaultPath)
    for (const name of ["a", "b", "c"]) {
      await writeFile(join(vaultPath, `${name}.md`), `Note ${name}.\n\n- [ ] Task ${name}\n`)
    }
    const embedder = createCountingEmbedder()
    const bodyTagPassEnd = Promise.withResolvers<undefined>()
    embedder.embedPassage.mockImplementation(async () => {
      await bodyTagPassEnd.promise
      return new Float32Array(DIMENSIONS).fill(0.1)
    })
    const index = createSearchIndex(join(folder, "index.db"), embedder)

    // The body-tag pass ends while the first note is still being embedded
    const { embedding, bodyTags } = await startUpdate(index, { vaultPath })
    await bodyTags
    bodyTagPassEnd.resolve(undefined)
    await embedding

    await vi.waitFor(() => {
      expect(embedder.embedPassage).toHaveBeenCalledTimes(6)
    })
    const embeddedKinds = embedder.embedPassage.mock.calls.map(([text]) => {
      return /^Task [abc]$/.test(text) ? "task" : "note"
    })
    expect(embeddedKinds).toEqual(["note", "note", "note", "task", "task", "task"])
  })

  it("embeds the texts of a new index whose model is not the default one", async () => {
    const dbPath = join(await createTempFolder(), "index.db")
    const embedder = createCountingEmbedder({
      ...DEFAULT_MODEL_STUB.vectorSettings,
      model: "example/other-model",
    })
    const index = createSearchIndex(dbPath, embedder)

    await saveNote(index, { notePath: "a.md", rawContent: "- [ ] Water plants\n" })

    await vi.waitFor(() => {
      expect(openStoredTexts(dbPath).texts()).toEqual([
        { id: 1, text: "Water plants", embedded: 1 },
      ])
    })
  })

  it("embeds a tag holding half an emoji once, and the texts stored before it", async () => {
    const dbPath = join(await createTempFolder(), "index.db")
    const embedder = createCountingEmbedder()
    // Ends a loop that never finishes, which would otherwise hang the test
    embedder.embedPassage.mockImplementation(async () => {
      if (embedder.embedPassage.mock.calls.length > 20) throw new Error("embedded again and again")
      return new Float32Array(DIMENSIONS).fill(0.1)
    })
    const index = createSearchIndex(dbPath, embedder)

    await saveNote(index, {
      notePath: "a.md",
      rawContent: '---\ntags: ["trip-\\uD83D"]\n---\n\n- [ ] Water plants\n',
    })

    await vi.waitFor(() => {
      expect(openStoredTexts(dbPath).vectorTextIds()).toEqual([1, 2])
    })
    // The note's one chunk, the task and the tag
    expect(embedder.embedPassage).toHaveBeenCalledTimes(3)
  })

  it("tries a failing model once for each saved note, with one warning", async () => {
    const embedder = createCountingEmbedder()
    embedder.embedPassage.mockImplementation(async (text) => {
      if (text.startsWith("Task")) throw new Error("model unavailable")
      return new Float32Array(DIMENSIONS).fill(0.1)
    })
    const index = createSearchIndex(":memory:", embedder)
    const warn = vi.spyOn(logger, "warn")
    onTestFinished(() => {
      warn.mockRestore()
    })

    await saveNote(index, { notePath: "a.md", rawContent: "- [ ] Task one\n- [ ] Task two\n" })
    await vi.waitFor(() => {
      expect(warn).toHaveBeenCalledTimes(1)
    })
    await saveNote(index, { notePath: "b.md", rawContent: "No tasks here.\n" })
    await vi.waitFor(() => {
      expect(warn).toHaveBeenCalledTimes(2)
    })

    expect(warn).toHaveBeenCalledWith("failed to embed a task or tag", {
      error: "[Error]: model unavailable",
    })
    const taskCalls = embedder.embedPassage.mock.calls.filter(([text]) => text.startsWith("Task"))
    expect(taskCalls).toEqual([["Task two"], ["Task two"]])
  })
})

describe("startup update", () => {
  it("keeps every text and vector of an unchanged vault and embeds none again", async () => {
    const folder = await createTempFolder()
    const dbPath = join(folder, "index.db")
    const vaultPath = join(folder, "vault")
    await mkdir(vaultPath)
    await writeFile(
      join(vaultPath, "a.md"),
      "---\ntags: [garden]\n---\n\n#seeds\n\n- [ ] Water plants\n",
    )
    await runUpdate(createSearchIndex(dbPath, createCountingEmbedder()), vaultPath)
    await vi.waitFor(() => {
      expect(openStoredTexts(dbPath).vectorTextIds()).toHaveLength(3)
    })
    const stored = openStoredTexts(dbPath).texts()
    expect(openStoredTexts(dbPath).textNames()).toEqual(["Water plants", "garden", "seeds"])

    const restartedEmbedder = createCountingEmbedder()
    await runUpdate(createSearchIndex(dbPath, restartedEmbedder), vaultPath)

    expect(openStoredTexts(dbPath).texts()).toEqual(stored)
    expect(restartedEmbedder.embedPassage).not.toHaveBeenCalled()
  })

  it("embeds a text whose embedding a stop interrupted", async () => {
    const folder = await createTempFolder()
    const dbPath = join(folder, "index.db")
    const vaultPath = join(folder, "vault")
    await mkdir(vaultPath)
    await writeFile(join(vaultPath, "a.md"), "- [ ] Water plants\n")
    const stoppedIndex = createSearchIndex(dbPath, createCountingEmbedder())
    storeNote(stoppedIndex, { notePath: "a.md", rawContent: "- [ ] Water plants\n" })
    expect(openStoredTexts(dbPath).texts()).toEqual([{ id: 1, text: "Water plants", embedded: 0 }])

    await runUpdate(createSearchIndex(dbPath, createCountingEmbedder()), vaultPath)

    await vi.waitFor(() => {
      expect(openStoredTexts(dbPath).texts()).toEqual([
        { id: 1, text: "Water plants", embedded: 1 },
      ])
    })
  })

  it("deletes a text no task or tag has any more, with its keyword row and vector", async () => {
    const folder = await createTempFolder()
    const dbPath = join(folder, "index.db")
    const vaultPath = join(folder, "vault")
    await mkdir(vaultPath)
    await writeFile(join(vaultPath, "a.md"), "- [ ] Water plants\n- [ ] Buy soil\n")
    await runUpdate(createSearchIndex(dbPath, createCountingEmbedder()), vaultPath)
    await vi.waitFor(() => {
      expect(openStoredTexts(dbPath).vectorTextIds()).toEqual([1, 2])
    })

    await writeFile(join(vaultPath, "a.md"), "- [ ] Water plants\n")
    await runUpdate(createSearchIndex(dbPath, createCountingEmbedder()), vaultPath)

    expect(openStoredTexts(dbPath).texts()).toEqual([{ id: 2, text: "Water plants", embedded: 1 }])
    expect(openStoredTexts(dbPath).keywordTexts()).toEqual(["Water plants"])
  })

  it("stores and embeds a body tag that only the background tag pass finds", async () => {
    const folder = await createTempFolder()
    const dbPath = join(folder, "index.db")
    const vaultPath = join(folder, "vault")
    await mkdir(vaultPath)
    await writeFile(join(vaultPath, "a.md"), "A note about #seeds.\n")
    const embeddingPass = Promise.withResolvers<undefined>()
    const lateParser: BodyTagParser = {
      ...inProcessBodyTagParser,
      parse: async (params, parseLogger) => {
        await embeddingPass.promise
        return inProcessBodyTagParser.parse(params, parseLogger)
      },
    }

    const { embedding, bodyTags } = await startUpdate(
      createSearchIndex(dbPath, createCountingEmbedder()),
      { vaultPath, bodyTagParser: lateParser },
    )
    // The tag is found only after the embedding pass has ended
    await embedding
    expect(openStoredTexts(dbPath).texts()).toEqual([])
    embeddingPass.resolve(undefined)
    await bodyTags

    await vi.waitFor(() => {
      expect(openStoredTexts(dbPath).texts()).toEqual([{ id: 1, text: "seeds", embedded: 1 }])
    })
  })

  it("embeds the stored texts when the body-tag pass cannot run", async () => {
    const folder = await createTempFolder()
    const dbPath = join(folder, "index.db")
    const vaultPath = join(folder, "vault")
    await mkdir(vaultPath)
    await writeFile(join(vaultPath, "a.md"), "- [ ] Water plants\n")
    const parse = vi
      .fn<BodyTagParser["parse"]>()
      .mockImplementation(async () => ({ outcome: "unavailable" }))

    await startUpdate(createSearchIndex(dbPath, createCountingEmbedder()), {
      vaultPath,
      bodyTagParser: { parse, close: async () => undefined },
    })

    await vi.waitFor(() => {
      expect(openStoredTexts(dbPath).texts()).toEqual([
        { id: 1, text: "Water plants", embedded: 1 },
      ])
    })
    expect(parse).toHaveBeenCalledTimes(1)
  })

  it("embeds the stored texts when the body-tag pass fails", async () => {
    const folder = await createTempFolder()
    const dbPath = join(folder, "index.db")
    const vaultPath = join(folder, "vault")
    await mkdir(vaultPath)
    await writeFile(join(vaultPath, "a.md"), "- [ ] Water plants\n")
    const throwingParser: BodyTagParser = {
      parse: async () => {
        throw new Error("parser defect")
      },
      close: async () => undefined,
    }

    const { bodyTags } = await startUpdate(createSearchIndex(dbPath, createCountingEmbedder()), {
      vaultPath,
      bodyTagParser: throwingParser,
    })

    await expect(bodyTags).rejects.toThrow(new Error("parser defect"))
    await vi.waitFor(() => {
      expect(openStoredTexts(dbPath).texts()).toEqual([
        { id: 1, text: "Water plants", embedded: 1 },
      ])
    })
  })

  it("never gives a new text the vector of one deleted while embeddings were off", async () => {
    const folder = await createTempFolder()
    const dbPath = join(folder, "index.db")
    const vaultPath = join(folder, "vault")
    await mkdir(vaultPath)
    await writeFile(join(vaultPath, "a.md"), "- [ ] Old wording\n")
    await runUpdate(createSearchIndex(dbPath, createCountingEmbedder()), vaultPath)
    await vi.waitFor(() => {
      expect(openStoredTexts(dbPath).vectorTextIds()).toEqual([1])
    })

    // Embeddings off: the first start deletes the old text, the second stores a new one
    await writeFile(join(vaultPath, "a.md"), "No tasks now.\n")
    await runUpdate(createSearchIndex(dbPath), vaultPath)
    await writeFile(join(vaultPath, "a.md"), "- [ ] New wording\n")
    await runUpdate(createSearchIndex(dbPath), vaultPath)
    const embedder = createCountingEmbedder()
    await runUpdate(createSearchIndex(dbPath, embedder), vaultPath)

    await vi.waitFor(() => {
      expect(openStoredTexts(dbPath).texts()).toEqual([{ id: 2, text: "New wording", embedded: 1 }])
    })
    expect(embedder.embedPassage).toHaveBeenCalledWith("New wording")
  })

  it("embeds every text again after the embedding model changes", async () => {
    const folder = await createTempFolder()
    const dbPath = join(folder, "index.db")
    const vaultPath = join(folder, "vault")
    await mkdir(vaultPath)
    await writeFile(join(vaultPath, "a.md"), "- [ ] Water plants\n")
    await runUpdate(createSearchIndex(dbPath, createCountingEmbedder()), vaultPath)
    await vi.waitFor(() => {
      expect(openStoredTexts(dbPath).vectorTextIds()).toEqual([1])
    })

    const otherModel = createCountingEmbedder({
      model: "example/other-model",
      dimensions: 256,
      passagePrefix: "",
    })
    const index = createSearchIndex(dbPath, otherModel)
    expect(openStoredTexts(dbPath).vectorTextIds()).toEqual([])
    await runUpdate(index, vaultPath)

    await vi.waitFor(() => {
      expect(openStoredTexts(dbPath).vectorTextIds()).toEqual([1])
    })
    expect(otherModel.embedPassage).toHaveBeenCalledWith("Water plants")
  })
})

import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import Database from "better-sqlite3"
import * as sqliteVec from "sqlite-vec"
import { describe, expect, it, onTestFinished, vi } from "vitest"
import { unusedPdfExtractor } from "../../../__tests__/helpers/pdf-extractor.js"
import { logger } from "../../../logger.js"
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
          `SELECT id, text, id IN (SELECT text_id FROM task_tag_vectors) AS embedded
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
      return db.prepare("SELECT text_id FROM task_tag_vectors ORDER BY text_id").pluck().all()
    },
  }
}

const saveNote = async (
  index: SearchIndex,
  note: { notePath: string; rawContent: string },
): Promise<void> => {
  const sourceVersion = index.upsertNote(
    withBodyTags({
      filePath: note.notePath,
      rawContent: note.rawContent,
      fileStat: { mtimeMs: 1000, size: note.rawContent.length },
    }),
    logger,
  )
  await index.embedNote({ sourceVersion, ...note }, logger)
}

const rebuild = async (index: SearchIndex, vaultPath: string): Promise<void> => {
  const { embedding, bodyTags } = await index.rebuildFromVault(
    {
      vaultPath,
      bodyTagParser: inProcessBodyTagParser,
      pdfExtractor: unusedPdfExtractor,
      maxFileBytes: 1_000_000,
    },
    logger,
  )
  await Promise.all([embedding, bodyTags])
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

    await expect(save).rejects.toThrow("links refused")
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

  it("embeds a note saved during a backlog before the backlog ends", async () => {
    const dbPath = join(await createTempFolder(), "index.db")
    const embedder = createCountingEmbedder()
    const index = createSearchIndex(dbPath, embedder)
    // Ten texts saved with no embedding are the backlog
    const backlog = Array.from({ length: 10 }, (_, taskNumber) => `- [ ] Old task ${taskNumber}`)
    const backlogContent = `${backlog.join("\n")}\n`
    index.upsertNote(
      withBodyTags({
        filePath: "backlog.md",
        rawContent: backlogContent,
        fileStat: { mtimeMs: 1000, size: 100 },
      }),
      logger,
    )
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

describe("startup rebuild", () => {
  it("keeps every text and vector of an unchanged vault and embeds none again", async () => {
    const folder = await createTempFolder()
    const dbPath = join(folder, "index.db")
    const vaultPath = join(folder, "vault")
    await mkdir(vaultPath)
    await writeFile(join(vaultPath, "a.md"), "---\ntags: [garden]\n---\n\n- [ ] Water plants\n")
    const stored = [
      { id: 1, text: "Water plants", embedded: 1 },
      { id: 2, text: "garden", embedded: 1 },
    ]
    await rebuild(createSearchIndex(dbPath, createCountingEmbedder()), vaultPath)
    await vi.waitFor(() => {
      expect(openStoredTexts(dbPath).texts()).toEqual(stored)
    })

    const restartedEmbedder = createCountingEmbedder()
    await rebuild(createSearchIndex(dbPath, restartedEmbedder), vaultPath)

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
    stoppedIndex.upsertNote(
      withBodyTags({
        filePath: "a.md",
        rawContent: "- [ ] Water plants\n",
        fileStat: { mtimeMs: 1000, size: 19 },
      }),
      logger,
    )
    expect(openStoredTexts(dbPath).texts()).toEqual([{ id: 1, text: "Water plants", embedded: 0 }])

    await rebuild(createSearchIndex(dbPath, createCountingEmbedder()), vaultPath)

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
    await rebuild(createSearchIndex(dbPath, createCountingEmbedder()), vaultPath)
    await vi.waitFor(() => {
      expect(openStoredTexts(dbPath).vectorTextIds()).toEqual([1, 2])
    })

    await writeFile(join(vaultPath, "a.md"), "- [ ] Water plants\n")
    await rebuild(createSearchIndex(dbPath, createCountingEmbedder()), vaultPath)

    expect(openStoredTexts(dbPath).textNames()).toEqual(["Water plants"])
    expect(openStoredTexts(dbPath).keywordTexts()).toEqual(["Water plants"])
    expect(openStoredTexts(dbPath).vectorTextIds()).toHaveLength(1)
  })

  it("stores and embeds a body tag that only the background tag pass finds", async () => {
    const folder = await createTempFolder()
    const dbPath = join(folder, "index.db")
    const vaultPath = join(folder, "vault")
    await mkdir(vaultPath)
    await writeFile(join(vaultPath, "a.md"), "A note about #seeds.\n")

    await rebuild(createSearchIndex(dbPath, createCountingEmbedder()), vaultPath)

    await vi.waitFor(() => {
      expect(openStoredTexts(dbPath).texts()).toEqual([{ id: 1, text: "seeds", embedded: 1 }])
    })
  })

  it("never gives a new text the vector of one deleted while embeddings were off", async () => {
    const folder = await createTempFolder()
    const dbPath = join(folder, "index.db")
    const vaultPath = join(folder, "vault")
    await mkdir(vaultPath)
    await writeFile(join(vaultPath, "a.md"), "- [ ] Old wording\n")
    await rebuild(createSearchIndex(dbPath, createCountingEmbedder()), vaultPath)
    await vi.waitFor(() => {
      expect(openStoredTexts(dbPath).vectorTextIds()).toEqual([1])
    })

    // Embeddings off: the first rebuild deletes the old text, the second stores a new one
    await writeFile(join(vaultPath, "a.md"), "No tasks now.\n")
    await rebuild(createSearchIndex(dbPath), vaultPath)
    await writeFile(join(vaultPath, "a.md"), "- [ ] New wording\n")
    await rebuild(createSearchIndex(dbPath), vaultPath)
    const embedder = createCountingEmbedder()
    await rebuild(createSearchIndex(dbPath, embedder), vaultPath)

    await vi.waitFor(() => {
      expect(openStoredTexts(dbPath).texts()).toEqual([{ id: 2, text: "New wording", embedded: 1 }])
    })
    expect(embedder.embedPassage).toHaveBeenCalledWith("New wording")
    expect(openStoredTexts(dbPath).vectorTextIds()).toEqual([2])
  })

  it("embeds every text again after the embedding model changes", async () => {
    const folder = await createTempFolder()
    const dbPath = join(folder, "index.db")
    const vaultPath = join(folder, "vault")
    await mkdir(vaultPath)
    await writeFile(join(vaultPath, "a.md"), "- [ ] Water plants\n")
    await rebuild(createSearchIndex(dbPath, createCountingEmbedder()), vaultPath)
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
    await rebuild(index, vaultPath)

    await vi.waitFor(() => {
      expect(openStoredTexts(dbPath).vectorTextIds()).toEqual([1])
    })
    expect(otherModel.embedPassage).toHaveBeenCalledWith("Water plants")
  })
})

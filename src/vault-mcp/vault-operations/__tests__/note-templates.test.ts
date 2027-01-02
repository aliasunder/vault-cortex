import { mkdir, readdir, readFile, writeFile } from "node:fs/promises"
import { dirname, join } from "node:path"
import { DateTime } from "luxon"
import { describe, expect, it, onTestFinished, vi } from "vitest"
import { logger } from "../../../logger.js"
import { UnsupportedPropertiesBlockError } from "../../obsidian-markdown/frontmatter.js"
import { noteTemplates } from "../note-templates.js"
import { createTestHistory } from "../version-history/__tests__/helpers/create-test-history.js"
import { unrecordedChanges } from "../version-history/contract/change-recorder-contract.js"
import { createTempVault } from "./helpers/create-temp-vault.js"

/** A vault that holds the given files, keyed by vault-relative path. */
const createVaultWithFiles = async (files: Record<string, string>): Promise<string> => {
  const vaultPath = await createTempVault("note-templates-test-")
  for (const [path, content] of Object.entries(files)) {
    await mkdir(dirname(join(vaultPath, path)), { recursive: true })
    await writeFile(join(vaultPath, path), content, "utf8")
  }
  return vaultPath
}

/** Sets the clock to December 26, 2026, 2:08 PM local time. */
const stopClock = (): void => {
  vi.useFakeTimers({ toFake: ["Date"], now: DateTime.local(2026, 12, 26, 14, 8).toJSDate() })
  onTestFinished(() => {
    vi.useRealTimers()
  })
}

type CreateNoteParams = Parameters<typeof noteTemplates.createNote>[0]

const createNote = (
  params: Pick<CreateNoteParams, "vaultPath" | "path" | "templatePath"> & Partial<CreateNoteParams>,
): ReturnType<typeof noteTemplates.createNote> => {
  return noteTemplates.createNote(
    {
      body: "",
      dailyNotesFolder: undefined,
      windowsBindMount: false,
      changeRecorder: unrecordedChanges,
      ...params,
    },
    logger,
  )
}

const readVaultFile = (params: { vaultPath: string; path: string }): Promise<string> => {
  return readFile(join(params.vaultPath, params.path), "utf8")
}

describe("noteTemplates.createNote", () => {
  it("fills in the title, date and time, with the formats of the Templates plugin", async () => {
    stopClock()
    const vaultPath = await createVaultWithFiles({
      ".obsidian/templates.json": '{"dateFormat":"DD.MM.YYYY","timeFormat":"h:mm A"}',
      "Templates/Meeting.md": "# {{title}}\n{{date}} {{time}}\n",
    })

    const result = await createNote({
      vaultPath,
      path: "Work/Meetings/Kickoff.md",
      templatePath: "Templates/Meeting.md",
    })

    expect(result).toEqual({ advisories: [] })
    expect(await readVaultFile({ vaultPath, path: "Work/Meetings/Kickoff.md" })).toBe(
      "# Kickoff\n26.12.2026 2:08 PM\n",
    )
  })

  it("keeps the template's text byte for byte when there is nothing to add", async () => {
    const template = "---\r\ntags:  [a]  # keep\r\n---\r\n# Notes\r\n"
    const vaultPath = await createVaultWithFiles({ "Templates/Plain.md": template })

    await createNote({ vaultPath, path: "New.md", templatePath: "Templates/Plain.md" })

    expect(await readVaultFile({ vaultPath, path: "New.md" })).toBe(template)
  })

  it("ends the note with a line break when the template has none and there is no body", async () => {
    const vaultPath = await createVaultWithFiles({ "Templates/Plain.md": "# Notes" })

    await createNote({ vaultPath, path: "New.md", templatePath: "Templates/Plain.md" })

    expect(await readVaultFile({ vaultPath, path: "New.md" })).toBe("# Notes\n")
  })

  it("merges properties into the template's block: the caller's, then the defaults, then the template's", async () => {
    const vaultPath = await createVaultWithFiles({
      "Templates/Meeting.md":
        "---\nstatus: new # keep\nauthor: Template\ntype: meeting\nroom: A\n---\n# {{title}}\n",
    })

    await createNote({
      vaultPath,
      path: "Kickoff.md",
      templatePath: "Templates/Meeting.md",
      properties: { type: "call", room: null, project: "Alpha" },
      newNoteProperties: { author: "Sam", type: "default" },
    })

    expect(await readVaultFile({ vaultPath, path: "Kickoff.md" })).toBe(
      "---\nstatus: new # keep\nauthor: Sam\ntype: call\nproject: Alpha\n---\n# Kickoff\n",
    )
  })

  it("gives a template without a properties block one, and leaves out a default set to null", async () => {
    const vaultPath = await createVaultWithFiles({ "Templates/Plain.md": "# {{title}}\n" })

    await createNote({
      vaultPath,
      path: "Kickoff.md",
      templatePath: "Templates/Plain.md",
      properties: { status: "new", author: null },
      newNoteProperties: { author: "Sam" },
    })

    expect(await readVaultFile({ vaultPath, path: "Kickoff.md" })).toBe(
      "---\nstatus: new\n---\n# Kickoff\n",
    )
  })

  it.each([
    {
      label: "on a line of its own when the template has no final line break",
      template: "## Notes",
      expected: "## Notes\nFirst entry\n",
    },
    {
      label: "directly below the template's final line break",
      template: "## Notes\n",
      expected: "## Notes\nFirst entry\n",
    },
    { label: "alone when the template is empty", template: "", expected: "First entry\n" },
  ])("puts the body $label", async ({ template, expected }) => {
    const vaultPath = await createVaultWithFiles({ "Templates/Log.md": template })

    await createNote({
      vaultPath,
      path: "Log.md",
      templatePath: "Templates/Log.md",
      body: "First entry\n",
    })

    expect(await readVaultFile({ vaultPath, path: "Log.md" })).toBe(expected)
  })

  it.each([
    {
      label: "an empty template",
      template: "",
      body: "---\ntype: log\n---\nFirst entry\n",
    },
    {
      label: "a template whose opening --- line nothing closes",
      template: "---\ntype: log\n",
      body: "---\nFirst entry\n",
    },
  ])("merges properties into the block the body completes below $label", async (blockCase) => {
    const { template, body } = blockCase
    const vaultPath = await createVaultWithFiles({ "Templates/Log.md": template })

    await createNote({
      vaultPath,
      path: "Log.md",
      templatePath: "Templates/Log.md",
      body,
      properties: { status: "new" },
    })

    expect(await readVaultFile({ vaultPath, path: "Log.md" })).toBe(
      "---\ntype: log\nstatus: new\n---\nFirst entry\n",
    )
  })

  it("gives tags to the key the template spells Tags", async () => {
    const vaultPath = await createVaultWithFiles({
      "Templates/Meeting.md": "---\nTags: [meeting]\nstatus: new\n---\n# {{title}}\n",
    })

    await createNote({
      vaultPath,
      path: "Kickoff.md",
      templatePath: "Templates/Meeting.md",
      properties: { tags: ["launch"] },
    })

    expect(await readVaultFile({ vaultPath, path: "Kickoff.md" })).toBe(
      "---\nTags:\n  - launch\nstatus: new\n---\n# Kickoff\n",
    )
  })

  it("writes Templater commands as they are and says so", async () => {
    const vaultPath = await createVaultWithFiles({
      "Templates/Daily.md": "# <% tp.file.title %> {{title}}\n",
    })

    const result = await createNote({
      vaultPath,
      path: "Today.md",
      templatePath: "Templates/Daily.md",
    })

    expect(result).toEqual({
      advisories: [
        "The template's Templater commands (<% %>) were written as they are, because the server does not run them. Replace them in the new note.",
      ],
    })
    expect(await readVaultFile({ vaultPath, path: "Today.md" })).toBe(
      "# <% tp.file.title %> Today\n",
    )
  })

  it("says nothing about Templater commands that only the body holds", async () => {
    const vaultPath = await createVaultWithFiles({ "Templates/Plain.md": "# {{title}}\n" })

    const result = await createNote({
      vaultPath,
      path: "Today.md",
      templatePath: "Templates/Plain.md",
      body: "<% tp.file.title %>\n",
    })

    expect(result).toEqual({ advisories: [] })
    expect(await readVaultFile({ vaultPath, path: "Today.md" })).toBe(
      "# Today\n<% tp.file.title %>\n",
    )
  })

  it("passes on what a write says about the new note's name", async () => {
    const vaultPath = await createVaultWithFiles({ "Templates/Plain.md": "text\n" })

    const result = await createNote({
      vaultPath,
      path: "C# notes.md",
      templatePath: "Templates/Plain.md",
    })

    expect(result).toEqual({
      advisories: [
        'Links to "C# notes.md" may not work, because Obsidian uses "#" in link syntax; a name without it avoids that.',
      ],
    })
  })

  describe("daily notes", () => {
    const DAILY_VAULT = {
      ".obsidian/daily-notes.json":
        '{"folder":"Daily","format":"YYYY/MM/YYYY-MM-DD","template":"Templates/Daily"}',
      ".obsidian/templates.json": '{"dateFormat":"DD.MM.YYYY","timeFormat":"h:mm A"}',
      "Templates/Daily.md": "{{title}} | {{date}} | {{time}}\n",
    }

    it.each([
      { label: "the path the daily-note tool returns", templatePath: "Templates/Daily.md" },
      { label: "a path with ./", templatePath: "./Templates/Daily.md" },
      { label: "a path with a backslash", templatePath: "Templates\\Daily.md" },
    ])(
      "keeps the format's folders in the title and Obsidian's default formats, for $label",
      async ({ templatePath }) => {
        stopClock()
        const vaultPath = await createVaultWithFiles(DAILY_VAULT)

        await createNote({ vaultPath, path: "Daily/2026/03/2026-03-05.md", templatePath })

        expect(await readVaultFile({ vaultPath, path: "Daily/2026/03/2026-03-05.md" })).toBe(
          "2026/03/2026-03-05 | 2026-12-26 | 14:08\n",
        )
      },
    )

    it("takes the daily folder from DAILY_NOTES_FOLDER when it is set", async () => {
      stopClock()
      const vaultPath = await createVaultWithFiles(DAILY_VAULT)

      await createNote({
        vaultPath,
        path: "Journal/2026-03-05.md",
        templatePath: "Templates/Daily.md",
        dailyNotesFolder: "Journal",
      })

      expect(await readVaultFile({ vaultPath, path: "Journal/2026-03-05.md" })).toBe(
        "2026-03-05 | 2026-12-26 | 14:08\n",
      )
    })

    it("keeps the format's folders in the title when DAILY_NOTES_FOLDER is the vault root", async () => {
      stopClock()
      const vaultPath = await createVaultWithFiles(DAILY_VAULT)

      await createNote({
        vaultPath,
        path: "2026/03-05.md",
        templatePath: "Templates/Daily.md",
        dailyNotesFolder: "",
      })

      expect(await readVaultFile({ vaultPath, path: "2026/03-05.md" })).toBe(
        "2026/03-05 | 2026-12-26 | 14:08\n",
      )
    })

    it.each([
      { label: "the vault root", folder: "/", path: "2026/03-05.md" },
      {
        label: "blank, so Obsidian's folder for new notes",
        folder: "",
        path: "Inbox/2026/03-05.md",
      },
    ])(
      "keeps the format's folders in the title when the daily folder is $label",
      async ({ folder, path }) => {
        stopClock()
        const vaultPath = await createVaultWithFiles({
          ...DAILY_VAULT,
          ".obsidian/daily-notes.json": JSON.stringify({
            folder,
            format: "YYYY/MM-DD",
            template: "Templates/Daily",
          }),
          ".obsidian/app.json": '{"newFileLocation":"folder","newFileFolderPath":"Inbox"}',
        })

        await createNote({ vaultPath, path, templatePath: "Templates/Daily.md" })

        expect(await readVaultFile({ vaultPath, path })).toBe("2026/03-05 | 2026-12-26 | 14:08\n")
      },
    )

    it.each([
      { label: "in another folder", path: "Work/Log.md" },
      { label: "in a folder whose name starts with the daily folder's", path: "Daily log/Log.md" },
    ])("treats a note $label as an ordinary one", async ({ path }) => {
      stopClock()
      const vaultPath = await createVaultWithFiles(DAILY_VAULT)

      await createNote({ vaultPath, path, templatePath: "Templates/Daily.md" })

      expect(await readVaultFile({ vaultPath, path })).toBe("Log | 26.12.2026 | 2:08 PM\n")
    })

    it("treats a note in the daily folder from another template as an ordinary one", async () => {
      stopClock()
      const vaultPath = await createVaultWithFiles({
        ...DAILY_VAULT,
        "Templates/Other.md": "{{title}} | {{date}}\n",
      })

      await createNote({
        vaultPath,
        path: "Daily/2026/03/2026-03-05.md",
        templatePath: "Templates/Other.md",
      })

      expect(await readVaultFile({ vaultPath, path: "Daily/2026/03/2026-03-05.md" })).toBe(
        "2026-03-05 | 26.12.2026\n",
      )
    })
  })

  describe("refusals", () => {
    it("refuses an existing note and leaves it as it was", async () => {
      const vaultPath = await createVaultWithFiles({
        "Templates/Plain.md": "new\n",
        "Kept.md": "kept\n",
      })

      await expect(
        createNote({ vaultPath, path: "Kept.md", templatePath: "Templates/Plain.md" }),
      ).rejects.toThrow(new Error('note already exists: "Kept.md"'))
      expect(await readVaultFile({ vaultPath, path: "Kept.md" })).toBe("kept\n")
    })

    it("names the vault's template folder when the template does not exist", async () => {
      const vaultPath = await createVaultWithFiles({
        ".obsidian/templates.json": '{"folder":"Meta/Templates"}',
      })

      await expect(
        createNote({ vaultPath, path: "New.md", templatePath: "Templates/Meeting.md" }),
      ).rejects.toThrow(
        new Error(
          'template not found: "Templates/Meeting.md" (the vault\'s template folder is "Meta/Templates")',
        ),
      )
    })

    it("names only the template when the vault has no template folder", async () => {
      const vaultPath = await createVaultWithFiles({})

      await expect(
        createNote({ vaultPath, path: "New.md", templatePath: "Templates/Meeting.md" }),
      ).rejects.toThrow(new Error('template not found: "Templates/Meeting.md"'))
    })

    const TEMPLATER_YAML = "---\ntitle: <% tp.file.title %>: <% tp.date.now() %>\n---\n"
    const YAML_ERROR =
      "properties block is not valid YAML at line 2, column 8: Nested mappings are not allowed in compact mappings"

    it.each([
      {
        label: "with nothing to merge",
        properties: undefined,
        reason: `the note would open with a properties block the server cannot keep: ${YAML_ERROR}`,
      },
      { label: "with properties to merge", properties: { status: "new" }, reason: YAML_ERROR },
    ])(
      "refuses a template whose block is not valid YAML $label, and creates no folder",
      async ({ properties, reason }) => {
        const vaultPath = await createVaultWithFiles({ "Templates/Daily.md": TEMPLATER_YAML })

        await expect(
          createNote({
            vaultPath,
            path: "New folder/Today.md",
            templatePath: "Templates/Daily.md",
            properties,
          }),
        ).rejects.toThrow(new Error(`template "Templates/Daily.md" cannot start a note: ${reason}`))
        expect(await readdir(vaultPath)).toEqual(["Templates"])
      },
    )

    // The error keeps its own kind, because the tool layer adds a step for it that
    // lets the call through: naming both spellings
    it("refuses tags for a template that spells the key two ways, and writes nothing", async () => {
      const vaultPath = await createVaultWithFiles({
        "Templates/Meeting.md": "---\nTags: [meeting]\ntags: [work]\n---\n",
      })

      await expect(
        createNote({
          vaultPath,
          path: "Kickoff.md",
          templatePath: "Templates/Meeting.md",
          properties: { tags: ["launch"] },
        }),
      ).rejects.toThrow(
        new UnsupportedPropertiesBlockError({
          kind: "two-spellings",
          message:
            'note spells one property in more than one way ("Tags", "tags"), and only "Tags" is read',
        }),
      )
      expect(await readdir(vaultPath)).toEqual(["Templates"])
    })

    it.each([
      {
        label: "the template",
        template: "# {{title}}\f\n",
        body: "",
        source: 'template "Templates/Plain.md"',
        position: 11,
      },
      { label: "the body", template: "# {{title}}\n", body: "a\f\n", source: "body", position: 1 },
    ])("names $label as the source of a control character", async (controlCharacterCase) => {
      const { template, body, source, position } = controlCharacterCase
      const vaultPath = await createVaultWithFiles({ "Templates/Plain.md": template })

      await expect(
        createNote({ vaultPath, path: "New.md", templatePath: "Templates/Plain.md", body }),
      ).rejects.toThrow(
        new Error(
          `${source} contains a control character (U+000C at position ${position}) — control characters other than tab, LF, and CR are not allowed`,
        ),
      )
      expect(await readdir(vaultPath)).toEqual(["Templates"])
    })

    it("refuses a template with more placeholders than any real one", async () => {
      const vaultPath = await createVaultWithFiles({
        "Templates/Huge.md": "{{date}}".repeat(1_001),
      })

      await expect(
        createNote({ vaultPath, path: "New.md", templatePath: "Templates/Huge.md" }),
      ).rejects.toThrow(
        new Error('template "Templates/Huge.md" cannot start a note: more than 1000 placeholders'),
      )
      expect(await readdir(vaultPath)).toEqual(["Templates"])
    })

    it("refuses a template over 5 MB before it looks at the text", async () => {
      // Too many placeholders and a control character as well, so the error shows
      // which check came first. "é" is two bytes, and the text has fewer than
      // 5 * 1024 * 1024 characters, so only a count of bytes refuses it.
      const vaultPath = await createVaultWithFiles({
        "Templates/Huge.md": `${"{{date}}é".repeat(524_289)}\f`,
      })

      await expect(
        createNote({ vaultPath, path: "New.md", templatePath: "Templates/Huge.md" }),
      ).rejects.toThrow(
        new Error('template "Templates/Huge.md" cannot start a note: it is over 5 MB'),
      )
      expect(await readdir(vaultPath)).toEqual(["Templates"])
    })

    // The largest text allowed, 5 * 1024 * 1024 bytes. "é" is two bytes, so a count
    // of characters would allow a larger note.
    const LARGEST_TEXT = `a${"é".repeat((5 * 1024 * 1024 - 2) / 2)}\n`

    it("writes a note of exactly 5 MB", async () => {
      const vaultPath = await createVaultWithFiles({ "Templates/Large.md": LARGEST_TEXT })

      await createNote({ vaultPath, path: "New.md", templatePath: "Templates/Large.md" })

      expect(await readVaultFile({ vaultPath, path: "New.md" })).toBe(LARGEST_TEXT)
    })

    it("refuses a note that the body takes over 5 MB", async () => {
      const vaultPath = await createVaultWithFiles({ "Templates/Large.md": LARGEST_TEXT })

      await expect(
        createNote({ vaultPath, path: "New.md", templatePath: "Templates/Large.md", body: "b" }),
      ).rejects.toThrow(
        new Error(
          'template "Templates/Large.md" cannot start a note: the new note would be over 5 MB',
        ),
      )
      expect(await readdir(vaultPath)).toEqual(["Templates"])
    })

    it("refuses a template path that leads outside the vault", async () => {
      const vaultPath = await createVaultWithFiles({})

      await expect(
        createNote({ vaultPath, path: "New.md", templatePath: "../secret.md" }),
      ).rejects.toThrow(new Error('path traversal blocked: "../secret.md" escapes vault root'))
    })

    it("refuses a hidden template path", async () => {
      const vaultPath = await createVaultWithFiles({ ".obsidian/secret.md": "secret\n" })

      await expect(
        createNote({ vaultPath, path: "New.md", templatePath: ".obsidian/secret.md" }),
      ).rejects.toThrow(
        new Error('hidden path blocked: ".obsidian/secret.md" targets a hidden file or folder'),
      )
      expect(await readdir(vaultPath)).toEqual([".obsidian"])
    })

    it.each([
      { path: "New", templatePath: "Templates/Plain.md", received: "New" },
      { path: "New.md", templatePath: "Templates/Plain", received: "Templates/Plain" },
    ])('refuses "$received" without .md', async ({ path, templatePath, received }) => {
      const vaultPath = await createVaultWithFiles({ "Templates/Plain.md": "text\n" })

      await expect(createNote({ vaultPath, path, templatePath })).rejects.toThrow(
        new Error(`path must end in ".md" (received "${received}")`),
      )
    })
  })
})

describe("version history", () => {
  it("records the note a template starts, and nothing for the template", async () => {
    const {
      describeHistory,
      isUnchangedSinceLastRecord,
      startCall,
      vaultPath,
      writeOutsideServer,
    } = await createTestHistory()
    await writeOutsideServer("Templates/Meeting.md", "# {{title}}\n")

    await createNote({
      vaultPath,
      path: "Kickoff.md",
      templatePath: "Templates/Meeting.md",
      changeRecorder: startCall("vault_write_note"),
    })

    expect(describeHistory("Kickoff.md")).toEqual([
      { changeKind: "created", path: "Kickoff.md", tool: "vault_write_note", earlierText: null },
    ])
    expect(await isUnchangedSinceLastRecord("Kickoff.md")).toBe(true)
    expect(describeHistory("Templates/Meeting.md")).toEqual([])
  })
})

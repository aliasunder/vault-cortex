import { describe, it, expect, vi, onTestFinished } from "vitest"
import { EnvVarError } from "env-var"
import {
  loadConfig,
  loadSignInSecrets,
  parseDashboardPassword,
  parseMemberSecrets,
  parsePublicUrl,
} from "../config.js"
import { logger } from "../../logger.js"

const EMPTY_ENV: Record<string, string | undefined> = {}

// How env-var ends its message when it refuses a value for an on/off setting.
const BOOLEAN_REQUIREMENT = 'should be either "true", "false", "TRUE", "FALSE", 1, or 0'

describe("loadConfig", () => {
  describe("defaults", () => {
    it("memoryDir defaults to About Me", () => {
      const config = loadConfig(EMPTY_ENV)
      expect(config.memoryDir).toBe("About Me")
    })

    it("protectedPathsOverride is null when PROTECTED_PATHS is unset", () => {
      const config = loadConfig(EMPTY_ENV)
      expect(config.protectedPathsOverride).toBeNull()
    })

    it("orphanExcludeFoldersOverride is null when ORPHAN_EXCLUDE_FOLDERS is unset", () => {
      const config = loadConfig(EMPTY_ENV)
      expect(config.orphanExcludeFoldersOverride).toBeNull()
    })

    it("serviceDocumentationUrl defaults to the GitHub repo", () => {
      const config = loadConfig(EMPTY_ENV)
      expect(config.serviceDocumentationUrl).toBe("https://github.com/aliasunder/vault-cortex")
    })

    it("windowsBindMount defaults to false", () => {
      const config = loadConfig(EMPTY_ENV)
      expect(config.windowsBindMount).toBe(false)
    })

    it("memoryEnabled defaults to true", () => {
      const config = loadConfig(EMPTY_ENV)
      expect(config.memoryEnabled).toBe(true)
    })

    it("returns a frozen (immutable) config object", () => {
      const config = loadConfig(EMPTY_ENV)
      expect(Object.isFrozen(config)).toBe(true)
    })
  })

  describe("MEMORY_DIR", () => {
    it("uses the provided value", () => {
      const config = loadConfig({ MEMORY_DIR: "Profile" })
      expect(config.memoryDir).toBe("Profile")
    })

    it("leaves the orphan override unset when ORPHAN_EXCLUDE_FOLDERS is not set", () => {
      const config = loadConfig({ MEMORY_DIR: "Profile" })
      expect(config.orphanExcludeFoldersOverride).toBeNull()
    })

    it.each([
      { name: "trims whitespace", input: "  Profile  ", expected: "Profile" },
      {
        name: "strips trailing slashes",
        input: "Profile/",
        expected: "Profile",
      },
      {
        name: "strips multiple trailing slashes",
        input: "Profile///",
        expected: "Profile",
      },
      {
        name: "treats empty string as unset and uses default",
        input: "",
        expected: "About Me",
      },
      {
        name: "treats blank whitespace as unset and uses default",
        input: "   ",
        expected: "About Me",
      },
    ])("$name", ({ input, expected }) => {
      const config = loadConfig({ MEMORY_DIR: input })
      expect(config.memoryDir).toBe(expected)
    })

    it.each([
      {
        name: "rejects path traversal",
        input: "../secrets",
        message: "path traversal",
      },
      {
        name: "rejects absolute paths",
        input: "/etc/passwd",
        message: "absolute paths",
      },
    ])("$name", ({ input, message }) => {
      expect(() => loadConfig({ MEMORY_DIR: input })).toThrow(message)
    })

    it("accepts folder names with spaces", () => {
      const config = loadConfig({ MEMORY_DIR: "My Profile" })
      expect(config.memoryDir).toBe("My Profile")
    })

    it("accepts nested folder paths", () => {
      const config = loadConfig({ MEMORY_DIR: "My Vault/Memory" })
      expect(config.memoryDir).toBe("My Vault/Memory")
    })

    it.each([
      { label: "a leading ./", input: "./About Me", expected: "About Me" },
      { label: "repeated slashes", input: "Area//Memory", expected: "Area/Memory" },
      { label: "a backslash separator", input: "Area\\Memory", expected: "Area/Memory" },
      { label: "a /./ segment", input: "Area/./Memory", expected: "Area/Memory" },
      { label: "a trailing /.", input: "Memory/.", expected: "Memory" },
      { label: "a no-break space", input: "Journal\u00A0Log", expected: "Journal Log" },
      { label: "a narrow no-break space", input: "Journal\u202FLog", expected: "Journal Log" },
    ])("reads $label in the canonical spelling", ({ input, expected }) => {
      const config = loadConfig({ MEMORY_DIR: input })
      expect(config.memoryDir).toBe(expected)
    })

    it("accepts a folder name with two dots inside a segment", () => {
      const config = loadConfig({ MEMORY_DIR: "Notes..old" })
      expect(config.memoryDir).toBe("Notes..old")
    })

    it("refuses a .. segment spelled with backslashes", () => {
      expect(() => loadConfig({ MEMORY_DIR: "Area\\..\\Memory" })).toThrow(
        "path traversal (..) not allowed",
      )
    })

    it("refuses a backslash-led value as an absolute path", () => {
      expect(() => loadConfig({ MEMORY_DIR: "\\etc" })).toThrow("absolute paths not allowed")
    })

    it("keeps a lone ./ as the dot folder", () => {
      const config = loadConfig({ MEMORY_DIR: "./" })
      expect(config.memoryDir).toBe(".")
    })
  })

  describe("DAILY_NOTES_FOLDER", () => {
    it("defaults to undefined when unset", () => {
      const config = loadConfig(EMPTY_ENV)
      expect(config.dailyNotesFolder).toBeUndefined()
    })

    it.each([
      { name: "treats empty string as unset", input: "" },
      { name: "treats blank whitespace as unset", input: "   " },
    ])("$name", ({ input }) => {
      const config = loadConfig({ DAILY_NOTES_FOLDER: input })
      expect(config.dailyNotesFolder).toBeUndefined()
    })

    it("uses the provided value", () => {
      const config = loadConfig({ DAILY_NOTES_FOLDER: "Journal" })
      expect(config.dailyNotesFolder).toBe("Journal")
    })

    it("leaves the orphan override unset when ORPHAN_EXCLUDE_FOLDERS is not set", () => {
      const config = loadConfig({ DAILY_NOTES_FOLDER: "Journal" })
      expect(config.orphanExcludeFoldersOverride).toBeNull()
    })

    it("keeps the explicit PROTECTED_PATHS list when DAILY_NOTES_FOLDER is set", () => {
      const config = loadConfig({
        DAILY_NOTES_FOLDER: "Journal",
        PROTECTED_PATHS: "Secrets,Archive",
      })
      expect(config.protectedPathsOverride).toEqual(["Secrets", "Archive"])
    })

    it("accepts nested folder paths", () => {
      const config = loadConfig({ DAILY_NOTES_FOLDER: "Journal/Daily" })
      expect(config.dailyNotesFolder).toBe("Journal/Daily")
    })

    it("trims whitespace and strips trailing slashes", () => {
      const config = loadConfig({ DAILY_NOTES_FOLDER: "  Journal/  " })
      expect(config.dailyNotesFolder).toBe("Journal")
    })

    it.each([
      { label: "a leading ./", input: "./Journal", expected: "Journal" },
      { label: "repeated slashes", input: "Area//Journal", expected: "Area/Journal" },
      { label: "a backslash separator", input: "Area\\Journal", expected: "Area/Journal" },
      { label: "a /./ segment", input: "Area/./Journal", expected: "Area/Journal" },
      { label: "a no-break space", input: "Daily\u00A0Notes", expected: "Daily Notes" },
    ])("reads $label in the canonical spelling", ({ input, expected }) => {
      const config = loadConfig({ DAILY_NOTES_FOLDER: input })
      expect(config.dailyNotesFolder).toBe(expected)
    })

    it("rejects path traversal", () => {
      expect(() => loadConfig({ DAILY_NOTES_FOLDER: "../escape" })).toThrow(
        "path traversal (..) not allowed",
      )
    })

    it("rejects absolute paths", () => {
      expect(() => loadConfig({ DAILY_NOTES_FOLDER: "/etc/notes" })).toThrow(
        "absolute paths not allowed",
      )
    })

    it.each([
      { label: "a lone slash", input: "/" },
      { label: "a slash with surrounding spaces", input: "  /  " },
      { label: "repeated slashes", input: "//" },
      { label: "a backslash", input: "\\" },
      { label: "a lone ./", input: "./" },
      { label: "a lone dot", input: "." },
    ])("reads $label as the vault root", ({ input }) => {
      const config = loadConfig({ DAILY_NOTES_FOLDER: input })
      expect(config.dailyNotesFolder).toBe("")
    })
  })

  describe("DAILY_NOTES_FORMAT", () => {
    it("defaults to undefined when unset", () => {
      const config = loadConfig(EMPTY_ENV)
      expect(config.dailyNotesFormat).toBeUndefined()
    })

    it.each([
      { name: "treats empty string as unset", input: "" },
      { name: "treats blank whitespace as unset", input: "   " },
    ])("$name", ({ input }) => {
      const config = loadConfig({ DAILY_NOTES_FORMAT: input })
      expect(config.dailyNotesFormat).toBeUndefined()
    })

    it("preserves the raw moment format string (no Luxon conversion)", () => {
      const config = loadConfig({ DAILY_NOTES_FORMAT: "DD-MM-YYYY" })
      expect(config.dailyNotesFormat).toBe("DD-MM-YYYY")
    })

    it("accepts a nested-folder format (YYYY/MM/DD)", () => {
      const config = loadConfig({ DAILY_NOTES_FORMAT: "YYYY/MM/DD" })
      expect(config.dailyNotesFormat).toBe("YYYY/MM/DD")
    })

    it("accepts a format with a [literal] escape", () => {
      const config = loadConfig({ DAILY_NOTES_FORMAT: "YYYY-MM-DD [Daily]" })
      expect(config.dailyNotesFormat).toBe("YYYY-MM-DD [Daily]")
    })

    it("rejects raw path traversal", () => {
      expect(() => loadConfig({ DAILY_NOTES_FORMAT: "../YYYY" })).toThrow(
        new Error('env-var: "DAILY_NOTES_FORMAT" must not contain path traversal (..)'),
      )
    })

    it("rejects a format that renders to path traversal ([.][.])", () => {
      expect(() => loadConfig({ DAILY_NOTES_FORMAT: "[.][.]" })).toThrow(
        new Error('env-var: "DAILY_NOTES_FORMAT" must not contain path traversal (..)'),
      )
    })

    it("rejects a leading path separator", () => {
      expect(() => loadConfig({ DAILY_NOTES_FORMAT: "/YYYY-MM-DD" })).toThrow(
        new Error('env-var: "DAILY_NOTES_FORMAT" must not start with a path separator'),
      )
    })

    it("rejects a format that renders to a leading path separator ([/]YYYY)", () => {
      expect(() => loadConfig({ DAILY_NOTES_FORMAT: "[/]YYYY" })).toThrow(
        new Error('env-var: "DAILY_NOTES_FORMAT" must not start with a path separator'),
      )
    })

    it("rejects a trailing path separator", () => {
      expect(() => loadConfig({ DAILY_NOTES_FORMAT: "YYYY/MM/DD/" })).toThrow(
        new Error('env-var: "DAILY_NOTES_FORMAT" must not end with a path separator'),
      )
    })

    it("rejects a format that renders to a trailing path separator (YYYY[/])", () => {
      expect(() => loadConfig({ DAILY_NOTES_FORMAT: "YYYY[/]" })).toThrow(
        new Error('env-var: "DAILY_NOTES_FORMAT" must not end with a path separator'),
      )
    })

    it("rejects a format that renders to an empty filename", () => {
      expect(() => loadConfig({ DAILY_NOTES_FORMAT: "[ ]" })).toThrow(
        new Error('env-var: "DAILY_NOTES_FORMAT" renders to an empty filename'),
      )
    })

    it("accepts a format with ordinal and week tokens without a warning", () => {
      const warnSpy = vi.spyOn(logger, "warn").mockImplementation(() => {})
      onTestFinished(() => warnSpy.mockRestore())
      const config = loadConfig({ DAILY_NOTES_FORMAT: "gggg/[W]ww/MMMM Do, YYYY" })
      expect(config.dailyNotesFormat).toBe("gggg/[W]ww/MMMM Do, YYYY")
      expect(warnSpy).not.toHaveBeenCalled()
    })
  })

  describe("PROTECTED_PATHS (comma-separated)", () => {
    it("stores the user's list as the override", () => {
      const config = loadConfig({ PROTECTED_PATHS: "Secrets,Archive" })
      expect(config.protectedPathsOverride).toEqual(["Secrets", "Archive"])
    })

    it("does not add MEMORY_DIR to an explicit list", () => {
      const config = loadConfig({
        MEMORY_DIR: "Profile",
        PROTECTED_PATHS: "Secrets,Archive",
      })
      expect(config.protectedPathsOverride).toEqual(["Secrets", "Archive"])
    })

    it("trims whitespace around entries", () => {
      const config = loadConfig({
        PROTECTED_PATHS: " Secrets , Archive ",
      })
      expect(config.protectedPathsOverride).toEqual(["Secrets", "Archive"])
    })

    it("filters out empty entries from trailing commas", () => {
      const config = loadConfig({
        PROTECTED_PATHS: "Secrets,Archive,",
      })
      expect(config.protectedPathsOverride).toEqual(["Secrets", "Archive"])
    })

    it("treats a whitespace-only value as unset", () => {
      const config = loadConfig({ PROTECTED_PATHS: "   " })
      expect(config.protectedPathsOverride).toBeNull()
    })

    it("validates each entry", () => {
      expect(() => loadConfig({ PROTECTED_PATHS: "Secrets,../escape" })).toThrow("path traversal")
    })

    it("reads every entry in the canonical spelling", () => {
      const config = loadConfig({
        PROTECTED_PATHS: "./Secrets,Area//Journal,Area\\Archive,Area/./Inbox,Old\u202FNotes",
      })
      expect(config.protectedPathsOverride).toEqual([
        "Secrets",
        "Area/Journal",
        "Area/Archive",
        "Area/Inbox",
        "Old Notes",
      ])
    })
  })

  describe("ORPHAN_EXCLUDE_FOLDERS (comma-separated)", () => {
    it.each([
      { label: "an empty value", input: "" },
      { label: "a whitespace-only value", input: "   " },
    ])("treats $label as no override", ({ input }) => {
      expect(loadConfig({ ORPHAN_EXCLUDE_FOLDERS: input }).orphanExcludeFoldersOverride).toBeNull()
    })

    it.each([
      { label: "a single comma", input: "," },
      { label: "commas separated by spaces", input: ", ," },
    ])("$label clears the orphan exclusions", ({ input }) => {
      expect(loadConfig({ ORPHAN_EXCLUDE_FOLDERS: input }).orphanExcludeFoldersOverride).toEqual([])
    })

    it("overrides the default entirely", () => {
      const config = loadConfig({
        ORPHAN_EXCLUDE_FOLDERS: "Archive,Scratch",
      })
      expect(config.orphanExcludeFoldersOverride).toEqual(["Archive", "Scratch"])
    })

    it("does not include MEMORY_DIR when explicitly set", () => {
      const config = loadConfig({
        MEMORY_DIR: "Profile",
        ORPHAN_EXCLUDE_FOLDERS: "Archive,Scratch",
      })
      expect(config.orphanExcludeFoldersOverride).toEqual(["Archive", "Scratch"])
      expect(config.orphanExcludeFoldersOverride).not.toContain("Profile")
    })

    it("validates each entry", () => {
      expect(() => loadConfig({ ORPHAN_EXCLUDE_FOLDERS: "/absolute" })).toThrow("absolute paths")
    })

    it("reads every entry in the canonical spelling", () => {
      const config = loadConfig({
        ORPHAN_EXCLUDE_FOLDERS: "./Archive,Area//Scratch,Area\\Old,Area/./Inbox",
      })
      expect(config.orphanExcludeFoldersOverride).toEqual([
        "Archive",
        "Area/Scratch",
        "Area/Old",
        "Area/Inbox",
      ])
    })
  })

  describe("SERVICE_DOCUMENTATION_URL", () => {
    it("uses the provided URL", () => {
      const config = loadConfig({
        SERVICE_DOCUMENTATION_URL: "https://github.com/myuser/my-fork",
      })
      expect(config.serviceDocumentationUrl).toBe("https://github.com/myuser/my-fork")
    })

    it("rejects invalid URLs", () => {
      expect(() => loadConfig({ SERVICE_DOCUMENTATION_URL: "not-a-url" })).toThrow("Invalid URL")
    })
  })

  describe("WINDOWS_MODE", () => {
    it("defaults to false when unset", () => {
      const config = loadConfig(EMPTY_ENV)
      expect(config.windowsBindMount).toBe(false)
    })

    it("is true when set to 'true'", () => {
      const config = loadConfig({ WINDOWS_MODE: "true" })
      expect(config.windowsBindMount).toBe(true)
    })

    it("is false when set to 'false'", () => {
      const config = loadConfig({ WINDOWS_MODE: "false" })
      expect(config.windowsBindMount).toBe(false)
    })

    it("rejects a non-boolean value (fails fast at startup)", () => {
      expect(() => loadConfig({ WINDOWS_MODE: "yes" })).toThrow(
        new EnvVarError(`"WINDOWS_MODE" ${BOOLEAN_REQUIREMENT}`),
      )
    })
  })

  describe("RERANK_MODE", () => {
    it("defaults to 'blended' when unset", () => {
      const config = loadConfig(EMPTY_ENV)
      expect(config.rerankMode).toBe("blended")
    })

    it("accepts 'none'", () => {
      const config = loadConfig({ RERANK_MODE: "none" })
      expect(config.rerankMode).toBe("none")
    })

    it("accepts 'blended'", () => {
      const config = loadConfig({ RERANK_MODE: "blended" })
      expect(config.rerankMode).toBe("blended")
    })

    it("rejects an invalid value", () => {
      expect(() => loadConfig({ RERANK_MODE: "aggressive" })).toThrow(/Invalid option/)
    })
  })

  describe("reranker model settings", () => {
    const DEFAULT_RERANKER_SETTINGS = { model: "Xenova/ms-marco-MiniLM-L-6-v2", dtype: "q8" }

    it("defaults to the shipped model when unset", () => {
      expect(loadConfig(EMPTY_ENV).rerankerSettings).toEqual(DEFAULT_RERANKER_SETTINGS)
    })

    it("reads a blank value as the default, as compose passes an unset setting", () => {
      const config = loadConfig({ RERANKER_MODEL: "", RERANKER_DTYPE: " " })

      expect(config.rerankerSettings).toEqual(DEFAULT_RERANKER_SETTINGS)
    })

    it("reads the configured model and precision, ignoring spaces around them", () => {
      const config = loadConfig({
        RERANKER_MODEL: " example-org/Some_Reranker.v2 ",
        RERANKER_DTYPE: " fp32 ",
      })

      expect(config.rerankerSettings).toEqual({
        model: "example-org/Some_Reranker.v2",
        dtype: "fp32",
      })
    })

    it("reads the commit after the model id", () => {
      const config = loadConfig({
        RERANKER_MODEL: "example-org/Some_Reranker.v2@0123456789abcdef0123456789abcdef01234567",
      })

      expect(config.rerankerSettings).toEqual({
        model: "example-org/Some_Reranker.v2",
        commit: "0123456789abcdef0123456789abcdef01234567",
        dtype: "q8",
      })
    })

    it("refuses a model id that leads out of the model folder", () => {
      expect(() => loadConfig({ RERANKER_MODEL: "../models" })).toThrow(
        new Error(
          'env-var: "RERANKER_MODEL" must be a Hugging Face model id in the form owner/name, or owner/name@commit with the full 40-character commit hash, got "../models"',
        ),
      )
    })

    // transformers.js runs an unknown dtype name as fp32 and logs nothing about the name.
    it.each([
      { label: "a name the library doesn't know", dtype: "int4" },
      { label: "a known name in capitals", dtype: "Q8" },
      { label: "auto, whose file depends on the model's repository", dtype: "auto" },
    ])("refuses $label", ({ dtype }) => {
      expect(() => loadConfig({ RERANKER_DTYPE: dtype })).toThrow(
        new EnvVarError(
          '"RERANKER_DTYPE" should be one of [fp32, fp16, q8, int8, uint8, q4, bnb4, q4f16]',
        ),
      )
    })
  })

  describe("EMBEDDING_ENABLED", () => {
    it("defaults to true when unset", () => {
      const config = loadConfig(EMPTY_ENV)
      expect(config.embeddingEnabled).toBe(true)
    })

    it("is true when set to 'true'", () => {
      const config = loadConfig({ EMBEDDING_ENABLED: "true" })
      expect(config.embeddingEnabled).toBe(true)
    })

    it("is false when set to 'false'", () => {
      const config = loadConfig({ EMBEDDING_ENABLED: "false" })
      expect(config.embeddingEnabled).toBe(false)
    })

    it("rejects a non-boolean value", () => {
      expect(() => loadConfig({ EMBEDDING_ENABLED: "yes" })).toThrow(
        new EnvVarError(`"EMBEDDING_ENABLED" ${BOOLEAN_REQUIREMENT}`),
      )
    })
  })

  describe("embedding model settings", () => {
    const DEFAULT_EMBEDDER_SETTINGS = {
      model: "Xenova/bge-small-en-v1.5",
      dimensions: 384,
      queryPrefix: "",
      passagePrefix: "",
    }

    it("defaults to the shipped model when unset", () => {
      expect(loadConfig(EMPTY_ENV).embedderSettings).toEqual(DEFAULT_EMBEDDER_SETTINGS)
    })

    it("reads a blank value as the default, as compose passes an unset setting", () => {
      const config = loadConfig({
        EMBEDDING_MODEL: "",
        EMBEDDING_DIMENSIONS: " ",
        EMBEDDING_QUERY_PREFIX: "",
        EMBEDDING_PASSAGE_PREFIX: " ",
      })

      expect(config.embedderSettings).toEqual(DEFAULT_EMBEDDER_SETTINGS)
    })

    it("reads the configured model", () => {
      const config = loadConfig({
        EMBEDDING_MODEL: "example-org/Some_Model.v2",
        EMBEDDING_DIMENSIONS: "256",
        EMBEDDING_QUERY_PREFIX: "query:",
        EMBEDDING_PASSAGE_PREFIX: "passage:",
      })

      expect(config.embedderSettings).toEqual({
        model: "example-org/Some_Model.v2",
        dimensions: 256,
        queryPrefix: "query:",
        passagePrefix: "passage:",
      })
    })

    it("reads the commit after the model id", () => {
      const config = loadConfig({
        EMBEDDING_MODEL: "example-org/Some_Model.v2@0123456789abcdef0123456789abcdef01234567",
      })

      expect(config.embedderSettings).toEqual({
        ...DEFAULT_EMBEDDER_SETTINGS,
        model: "example-org/Some_Model.v2",
        commit: "0123456789abcdef0123456789abcdef01234567",
      })
    })

    it("trims the prefixes, because launchers disagree on whether a trailing space survives", () => {
      const config = loadConfig({
        EMBEDDING_QUERY_PREFIX: "Represent this sentence: ",
        EMBEDDING_PASSAGE_PREFIX: " passage: ",
      })

      expect(config.embedderSettings).toEqual({
        ...DEFAULT_EMBEDDER_SETTINGS,
        queryPrefix: "Represent this sentence:",
        passagePrefix: "passage:",
      })
    })

    it("ignores spaces around the model id and the width", () => {
      const config = loadConfig({
        EMBEDDING_MODEL: " example-org/other-model ",
        EMBEDDING_DIMENSIONS: " 256 ",
      })

      expect(config.embedderSettings).toEqual({
        ...DEFAULT_EMBEDDER_SETTINGS,
        model: "example-org/other-model",
        dimensions: 256,
      })
    })

    it.each([
      { label: "no owner", model: "bge-small-en-v1.5" },
      { label: "a path out of the model folder", model: "../models" },
      { label: "a parent folder as the name", model: "owner/.." },
      { label: "a third part", model: "owner/name/onnx" },
      { label: "a URL", model: "https://huggingface.co/owner/name" },
      { label: "an absolute path", model: "/data/models" },
      { label: "a second line", model: "owner/name\nother" },
      { label: "a branch in place of a commit", model: "owner/name@main" },
      { label: "a short commit hash", model: "owner/name@0123456" },
      { label: "a commit in capitals", model: `owner/name@${"A".repeat(40)}` },
      { label: "a commit that is too long", model: `owner/name@${"a".repeat(41)}` },
      { label: "nothing after the @", model: "owner/name@" },
      { label: "a commit and no name", model: `owner@${"a".repeat(40)}` },
    ])("refuses a model id with $label", ({ model }) => {
      expect(() => loadConfig({ EMBEDDING_MODEL: model })).toThrow(
        new Error(
          `env-var: "EMBEDDING_MODEL" must be a Hugging Face model id in the form owner/name, or owner/name@commit with the full 40-character commit hash, got "${model}"`,
        ),
      )
    })

    it("refuses a width of 0", () => {
      expect(() => loadConfig({ EMBEDDING_DIMENSIONS: "0" })).toThrow(
        new Error('env-var: "EMBEDDING_DIMENSIONS" must be greater than 0'),
      )
    })

    it.each([
      { dimensions: "-1", requirement: "should be a positive integer" },
      { dimensions: "abc", requirement: "should be a valid integer" },
      { dimensions: "384.5", requirement: "should be a valid integer" },
    ])("refuses a width of $dimensions", ({ dimensions, requirement }) => {
      expect(() => loadConfig({ EMBEDDING_DIMENSIONS: dimensions })).toThrow(
        new EnvVarError(`"EMBEDDING_DIMENSIONS" ${requirement}`),
      )
    })
  })

  describe("MEMORY_ENABLED", () => {
    it("defaults to true when unset", () => {
      const config = loadConfig(EMPTY_ENV)
      expect(config.memoryEnabled).toBe(true)
    })

    it("is true when set to 'true'", () => {
      const config = loadConfig({ MEMORY_ENABLED: "true" })
      expect(config.memoryEnabled).toBe(true)
    })

    it("is false when set to 'false'", () => {
      const config = loadConfig({ MEMORY_ENABLED: "false" })
      expect(config.memoryEnabled).toBe(false)
    })

    it("rejects a non-boolean value", () => {
      expect(() => loadConfig({ MEMORY_ENABLED: "yes" })).toThrow(
        new EnvVarError(`"MEMORY_ENABLED" ${BOOLEAN_REQUIREMENT}`),
      )
    })

    it("still parses MEMORY_DIR when disabled", () => {
      const config = loadConfig({
        MEMORY_ENABLED: "false",
        MEMORY_DIR: "Profile",
      })
      expect(config.memoryEnabled).toBe(false)
      expect(config.memoryDir).toBe("Profile")
    })
  })

  describe("FILE_TOOLS_ENABLED", () => {
    it("defaults to true when unset", () => {
      const config = loadConfig(EMPTY_ENV)
      expect(config.fileToolsEnabled).toBe(true)
    })

    it("is true when set to 'true'", () => {
      const config = loadConfig({ FILE_TOOLS_ENABLED: "true" })
      expect(config.fileToolsEnabled).toBe(true)
    })

    it("is false when set to 'false'", () => {
      const config = loadConfig({ FILE_TOOLS_ENABLED: "false" })
      expect(config.fileToolsEnabled).toBe(false)
    })

    it("rejects a non-boolean value", () => {
      expect(() => loadConfig({ FILE_TOOLS_ENABLED: "yes" })).toThrow(
        new EnvVarError(`"FILE_TOOLS_ENABLED" ${BOOLEAN_REQUIREMENT}`),
      )
    })

    it("still parses MAX_FILE_BYTES when disabled", () => {
      const config = loadConfig({
        FILE_TOOLS_ENABLED: "false",
        MAX_FILE_BYTES: "10485760",
      })
      expect(config.fileToolsEnabled).toBe(false)
      expect(config.maxFileBytes).toBe(10_485_760)
    })

    it("still parses MAX_IMAGE_OUTPUT_BYTES when disabled", () => {
      const config = loadConfig({
        FILE_TOOLS_ENABLED: "false",
        MAX_IMAGE_OUTPUT_BYTES: "65536",
      })
      expect(config.fileToolsEnabled).toBe(false)
      expect(config.maxImageOutputBytes).toBe(65_536)
    })
  })

  describe("SIGN_INS_PAGE_ENABLED", () => {
    it("defaults to true", () => {
      expect(loadConfig({}).signInsPageEnabled).toBe(true)
    })

    it("turns the sign-ins page off with false", () => {
      expect(loadConfig({ SIGN_INS_PAGE_ENABLED: "false" }).signInsPageEnabled).toBe(false)
    })

    it("refuses a value that is not a boolean", () => {
      expect(() => loadConfig({ SIGN_INS_PAGE_ENABLED: "none" })).toThrow(
        new EnvVarError(`"SIGN_INS_PAGE_ENABLED" ${BOOLEAN_REQUIREMENT}`),
      )
    })
  })

  describe("how the server was installed", () => {
    const RENDER = { RENDER_EXTERNAL_URL: "https://vault.onrender.com" }
    const RAILWAY = { RAILWAY_PUBLIC_DOMAIN: "vault.up.railway.app" }

    it.each([
      { label: "Render", env: RENDER, installMethod: "render" },
      { label: "Railway", env: RAILWAY, installMethod: "railway" },
      {
        label: "Render when both platforms' variables are set",
        env: { ...RENDER, ...RAILWAY },
        installMethod: "render",
      },
      {
        label: "the platform over the starter",
        env: { ...RAILWAY, INSTALL_METHOD: "compose" },
        installMethod: "railway",
      },
      { label: "the AWS deployment", env: { INSTALL_METHOD: "aws" }, installMethod: "aws" },
      { label: "the CLI", env: { INSTALL_METHOD: "cli" }, installMethod: "cli" },
      { label: "Docker Compose", env: { INSTALL_METHOD: "compose" }, installMethod: "compose" },
      { label: "no install when nothing names one", env: {}, installMethod: undefined },
      {
        label: "no install for a blank platform variable",
        env: { RENDER_EXTERNAL_URL: " ", RAILWAY_PUBLIC_DOMAIN: " " },
        installMethod: undefined,
      },
      {
        label: "no install for a starter this version does not know",
        env: { INSTALL_METHOD: "helm" },
        installMethod: undefined,
      },
    ])("reads $label", ({ env, installMethod }) => {
      expect(loadConfig(env).installMethod).toBe(installMethod)
    })
  })

  describe("CIMD_ENABLED", () => {
    it("defaults to true", () => {
      expect(loadConfig({}).cimdEnabled).toBe(true)
    })

    it("turns metadata documents off with false", () => {
      expect(loadConfig({ CIMD_ENABLED: "false" }).cimdEnabled).toBe(false)
    })

    it("refuses a value that is not a boolean", () => {
      expect(() => loadConfig({ CIMD_ENABLED: "none" })).toThrow(
        new EnvVarError(`"CIMD_ENABLED" ${BOOLEAN_REQUIREMENT}`),
      )
    })
  })

  describe("UPLOAD_LINKS_ENABLED", () => {
    it("defaults to false", () => {
      expect(loadConfig(EMPTY_ENV).uploadLinksEnabled).toBe(false)
    })

    it("turns upload links on with true", () => {
      expect(loadConfig({ UPLOAD_LINKS_ENABLED: "true" }).uploadLinksEnabled).toBe(true)
    })

    it("refuses a value that is not a boolean", () => {
      expect(() => loadConfig({ UPLOAD_LINKS_ENABLED: "yes" })).toThrow(
        new EnvVarError(`"UPLOAD_LINKS_ENABLED" ${BOOLEAN_REQUIREMENT}`),
      )
    })
  })

  describe("READONLY_MODE", () => {
    it("defaults to false when unset", () => {
      const config = loadConfig(EMPTY_ENV)
      expect(config.readOnlyMode).toBe(false)
    })

    it("is true when set to 'true'", () => {
      const config = loadConfig({ READONLY_MODE: "true" })
      expect(config.readOnlyMode).toBe(true)
    })

    it("is false when set to 'false'", () => {
      const config = loadConfig({ READONLY_MODE: "false" })
      expect(config.readOnlyMode).toBe(false)
    })

    it("rejects a non-boolean value", () => {
      expect(() => loadConfig({ READONLY_MODE: "yes" })).toThrow(
        new EnvVarError(`"READONLY_MODE" ${BOOLEAN_REQUIREMENT}`),
      )
    })

    it("composes with MEMORY_ENABLED — both flags parse independently", () => {
      const config = loadConfig({
        READONLY_MODE: "true",
        MEMORY_ENABLED: "false",
      })
      expect(config.readOnlyMode).toBe(true)
      expect(config.memoryEnabled).toBe(false)
    })
  })

  describe("DISABLED_TOOLS (comma-separated)", () => {
    it("defaults to an empty set when unset", () => {
      const config = loadConfig(EMPTY_ENV)
      expect(config.disabledTools.size).toBe(0)
    })

    it("is an empty set when set to an empty string", () => {
      const config = loadConfig({ DISABLED_TOOLS: "" })
      expect(config.disabledTools.size).toBe(0)
    })

    it("parses a single tool name", () => {
      const config = loadConfig({ DISABLED_TOOLS: "vault_write_note" })
      expect([...config.disabledTools]).toEqual(["vault_write_note"])
    })

    it("parses multiple tool names and trims whitespace around each", () => {
      const config = loadConfig({
        DISABLED_TOOLS: "vault_write_note, vault_delete_note ,vault_move_note",
      })
      expect([...config.disabledTools].toSorted()).toEqual([
        "vault_delete_note",
        "vault_move_note",
        "vault_write_note",
      ])
    })

    it("drops empty entries from trailing or doubled commas", () => {
      const config = loadConfig({ DISABLED_TOOLS: "vault_write_note,," })
      expect([...config.disabledTools]).toEqual(["vault_write_note"])
    })

    it("deduplicates repeated names", () => {
      const config = loadConfig({
        DISABLED_TOOLS: "vault_write_note,vault_write_note",
      })
      expect([...config.disabledTools]).toEqual(["vault_write_note"])
    })

    it("rejects an unknown tool name, naming the offender", () => {
      expect(() => loadConfig({ DISABLED_TOOLS: "vault_wrote_note" })).toThrow(
        new Error('env-var: "DISABLED_TOOLS" contains an unknown tool name: "vault_wrote_note"'),
      )
    })

    it("rejects an unknown name even when valid names surround it", () => {
      expect(() =>
        loadConfig({
          DISABLED_TOOLS: "vault_write_note,not_a_tool,vault_delete_note",
        }),
      ).toThrow(new Error('env-var: "DISABLED_TOOLS" contains an unknown tool name: "not_a_tool"'))
    })
  })

  describe("MAX_FILE_BYTES", () => {
    it("defaults to 50 MiB (52428800) when unset", () => {
      const config = loadConfig(EMPTY_ENV)
      expect(config.maxFileBytes).toBe(52_428_800)
    })

    it("accepts a custom positive integer", () => {
      const config = loadConfig({ MAX_FILE_BYTES: "10485760" })
      expect(config.maxFileBytes).toBe(10_485_760)
    })

    it("rejects a non-integer value", () => {
      expect(() => loadConfig({ MAX_FILE_BYTES: "abc" })).toThrow(
        new EnvVarError('"MAX_FILE_BYTES" should be a valid integer'),
      )
    })

    it.each([
      { value: "0", error: new Error('env-var: "MAX_FILE_BYTES" must be greater than 0') },
      { value: "-1", error: new EnvVarError('"MAX_FILE_BYTES" should be a positive integer') },
      { value: "1.5", error: new EnvVarError('"MAX_FILE_BYTES" should be a valid integer') },
    ])("rejects non-positive-integer $value", ({ value, error }) => {
      expect(() => loadConfig({ MAX_FILE_BYTES: value })).toThrow(error)
    })
  })

  describe("PROXY_MAX_BODY_BYTES", () => {
    it("is undefined when unset", () => {
      const config = loadConfig(EMPTY_ENV)
      expect(config.proxyMaxBodyBytes).toBeUndefined()
    })

    it("accepts a positive integer", () => {
      const config = loadConfig({ PROXY_MAX_BODY_BYTES: "10485760" })
      expect(config.proxyMaxBodyBytes).toBe(10_485_760)
    })

    it("accepts a positive integer with surrounding whitespace", () => {
      const config = loadConfig({ PROXY_MAX_BODY_BYTES: " 1048576 " })
      expect(config.proxyMaxBodyBytes).toBe(1_048_576)
    })

    // A compose passthrough of the form ${PROXY_MAX_BODY_BYTES:-} sends a
    // blank when the user sets nothing, so a blank must not stop the server.
    it.each([
      { label: "an empty value", value: "" },
      { label: "a whitespace-only value", value: "  \t" },
    ])("is undefined for $label", ({ value }) => {
      const config = loadConfig({ PROXY_MAX_BODY_BYTES: value })
      expect(config.proxyMaxBodyBytes).toBeUndefined()
    })

    it.each([
      {
        label: "zero",
        value: "0",
        error: new Error('env-var: "PROXY_MAX_BODY_BYTES" must be greater than 0'),
      },
      {
        label: "a negative number",
        value: "-1",
        error: new EnvVarError('"PROXY_MAX_BODY_BYTES" should be a positive integer'),
      },
      {
        label: "a word",
        value: "abc",
        error: new EnvVarError('"PROXY_MAX_BODY_BYTES" should be a valid integer'),
      },
      {
        label: "a fraction",
        value: "1.5",
        error: new EnvVarError('"PROXY_MAX_BODY_BYTES" should be a valid integer'),
      },
    ])("rejects $label", ({ value, error }) => {
      expect(() => loadConfig({ PROXY_MAX_BODY_BYTES: value })).toThrow(error)
    })
  })

  describe("MAX_IMAGE_OUTPUT_BYTES", () => {
    it("defaults to 48 KiB (49152) when unset", () => {
      const config = loadConfig(EMPTY_ENV)
      expect(config.maxImageOutputBytes).toBe(49_152)
    })

    it("accepts a custom positive integer", () => {
      const config = loadConfig({ MAX_IMAGE_OUTPUT_BYTES: "65536" })
      expect(config.maxImageOutputBytes).toBe(65_536)
    })

    it("rejects a non-integer value", () => {
      expect(() => loadConfig({ MAX_IMAGE_OUTPUT_BYTES: "nope" })).toThrow(
        new EnvVarError('"MAX_IMAGE_OUTPUT_BYTES" should be a valid integer'),
      )
    })

    it.each([
      { value: "0", error: new Error('env-var: "MAX_IMAGE_OUTPUT_BYTES" must be greater than 0') },
      {
        value: "-1",
        error: new EnvVarError('"MAX_IMAGE_OUTPUT_BYTES" should be a positive integer'),
      },
      {
        value: "1.5",
        error: new EnvVarError('"MAX_IMAGE_OUTPUT_BYTES" should be a valid integer'),
      },
    ])("rejects non-positive-integer $value", ({ value, error }) => {
      expect(() => loadConfig({ MAX_IMAGE_OUTPUT_BYTES: value })).toThrow(error)
    })
  })

  describe("MAX_PDF_RENDER_PAGES", () => {
    it("defaults to 5 when unset", () => {
      const config = loadConfig(EMPTY_ENV)
      expect(config.maxPdfRenderPages).toBe(5)
    })

    it("accepts a custom positive integer", () => {
      const config = loadConfig({ MAX_PDF_RENDER_PAGES: "10" })
      expect(config.maxPdfRenderPages).toBe(10)
    })

    it("rejects a non-integer value", () => {
      expect(() => loadConfig({ MAX_PDF_RENDER_PAGES: "abc" })).toThrow(
        new EnvVarError('"MAX_PDF_RENDER_PAGES" should be a valid integer'),
      )
    })

    it.each([
      { value: "0", error: new Error('env-var: "MAX_PDF_RENDER_PAGES" must be greater than 0') },
      {
        value: "-1",
        error: new EnvVarError('"MAX_PDF_RENDER_PAGES" should be a positive integer'),
      },
      { value: "1.5", error: new EnvVarError('"MAX_PDF_RENDER_PAGES" should be a valid integer') },
    ])("rejects non-positive-integer $value", ({ value, error }) => {
      expect(() => loadConfig({ MAX_PDF_RENDER_PAGES: value })).toThrow(error)
    })
  })

  describe("TRASH_RETENTION_DAYS", () => {
    it("defaults to 30 when unset", () => {
      const config = loadConfig(EMPTY_ENV)
      expect(config.trashRetentionDays).toBe(30)
    })

    it("accepts a custom positive integer", () => {
      const config = loadConfig({ TRASH_RETENTION_DAYS: "7" })
      expect(config.trashRetentionDays).toBe(7)
    })

    it('maps the "none" sentinel to null (keep forever)', () => {
      const config = loadConfig({ TRASH_RETENTION_DAYS: "none" })
      expect(config.trashRetentionDays).toBeNull()
    })

    it("rejects a non-integer value", () => {
      expect(() => loadConfig({ TRASH_RETENTION_DAYS: "soon" })).toThrow(
        new EnvVarError('"TRASH_RETENTION_DAYS" should be a valid integer'),
      )
    })

    it.each([
      { value: "0", error: new Error('env-var: "TRASH_RETENTION_DAYS" must be greater than 0') },
      {
        value: "-1",
        error: new EnvVarError('"TRASH_RETENTION_DAYS" should be a positive integer'),
      },
      { value: "1.5", error: new EnvVarError('"TRASH_RETENTION_DAYS" should be a valid integer') },
    ])("rejects non-positive-integer $value", ({ value, error }) => {
      expect(() => loadConfig({ TRASH_RETENTION_DAYS: value })).toThrow(error)
    })
  })

  describe("version history settings", () => {
    it.each([
      { label: "unset", env: EMPTY_ENV },
      {
        // The deploy compose files pass a setting the user leaves out as a blank
        label: "blank",
        env: {
          VERSION_HISTORY_ENABLED: "",
          VERSION_HISTORY_RETENTION_DAYS: " ",
          VERSION_HISTORY_MAX_BYTES: "",
        },
      },
    ])("keeps 30 days and up to 500 MiB when the settings are $label", ({ env }) => {
      expect(loadConfig(env)).toMatchObject({
        versionHistoryEnabled: true,
        versionHistoryRetentionDays: 30,
        versionHistoryMaxBytes: 524_288_000,
      })
    })

    it("takes each setting's own value", () => {
      expect(
        loadConfig({
          VERSION_HISTORY_ENABLED: "false",
          VERSION_HISTORY_RETENTION_DAYS: "7",
          VERSION_HISTORY_MAX_BYTES: "1048576",
        }),
      ).toMatchObject({
        versionHistoryEnabled: false,
        versionHistoryRetentionDays: 7,
        versionHistoryMaxBytes: 1_048_576,
      })
    })

    it.each([
      {
        label: "VERSION_HISTORY_ENABLED=none",
        env: { VERSION_HISTORY_ENABLED: "none" },
        error: new EnvVarError(
          '"VERSION_HISTORY_ENABLED" should be either "true", "false", "TRUE", "FALSE", 1, or 0',
        ),
      },
      {
        label: "VERSION_HISTORY_RETENTION_DAYS=0",
        env: { VERSION_HISTORY_RETENTION_DAYS: "0" },
        error: new Error('env-var: "VERSION_HISTORY_RETENTION_DAYS" must be greater than 0'),
      },
      {
        label: "VERSION_HISTORY_RETENTION_DAYS=none",
        env: { VERSION_HISTORY_RETENTION_DAYS: "none" },
        error: new EnvVarError('"VERSION_HISTORY_RETENTION_DAYS" should be a valid integer'),
      },
      {
        label: "VERSION_HISTORY_MAX_BYTES=500, meant in megabytes",
        env: { VERSION_HISTORY_MAX_BYTES: "500" },
        error: new Error(
          'env-var: "VERSION_HISTORY_MAX_BYTES" is in bytes and must be at least 1048576 (1 MiB)',
        ),
      },
      {
        label: "VERSION_HISTORY_MAX_BYTES one byte under 1 MiB",
        env: { VERSION_HISTORY_MAX_BYTES: "1048575" },
        error: new Error(
          'env-var: "VERSION_HISTORY_MAX_BYTES" is in bytes and must be at least 1048576 (1 MiB)',
        ),
      },
      {
        label: "VERSION_HISTORY_MAX_BYTES=500MB",
        env: { VERSION_HISTORY_MAX_BYTES: "500MB" },
        error: new EnvVarError('"VERSION_HISTORY_MAX_BYTES" should be a valid integer'),
      },
    ])("refuses $label", ({ env, error }) => {
      expect(() => loadConfig(env)).toThrow(error)
    })
  })

  describe("TRUST_PROXY_HOPS", () => {
    it("defaults to 0 when unset", () => {
      const config = loadConfig(EMPTY_ENV)
      expect(config.trustProxyHops).toBe(0)
    })

    it("accepts a custom non-negative integer", () => {
      const config = loadConfig({ TRUST_PROXY_HOPS: "2" })
      expect(config.trustProxyHops).toBe(2)
    })

    it("rejects a non-integer value", () => {
      expect(() => loadConfig({ TRUST_PROXY_HOPS: "abc" })).toThrow(
        new EnvVarError('"TRUST_PROXY_HOPS" should be a valid integer'),
      )
    })

    it.each([
      { value: "-1", requirement: "should be a positive integer" },
      { value: "1.5", requirement: "should be a valid integer" },
    ])("rejects invalid hop count $value", ({ value, requirement }) => {
      expect(() => loadConfig({ TRUST_PROXY_HOPS: value })).toThrow(
        new EnvVarError(`"TRUST_PROXY_HOPS" ${requirement}`),
      )
    })
  })

  describe("TRUST_FORWARDED_HOPS", () => {
    it("defaults to 0 (Forwarded header ignored) when unset", () => {
      const config = loadConfig(EMPTY_ENV)
      expect(config.trustForwardedHops).toBe(0)
    })

    it.each([{ value: "0" }, { value: "1" }, { value: "2" }])(
      "accepts hop count $value",
      ({ value }) => {
        const config = loadConfig({ TRUST_FORWARDED_HOPS: value })
        expect(config.trustForwardedHops).toBe(Number(value))
      },
    )

    it("rejects a non-integer value", () => {
      expect(() => loadConfig({ TRUST_FORWARDED_HOPS: "abc" })).toThrow(
        new EnvVarError('"TRUST_FORWARDED_HOPS" should be a valid integer'),
      )
    })

    it.each([
      { value: "-1", requirement: "should be a positive integer" },
      { value: "1.5", requirement: "should be a valid integer" },
    ])("rejects hop count $value", ({ value, requirement }) => {
      expect(() => loadConfig({ TRUST_FORWARDED_HOPS: value })).toThrow(
        new EnvVarError(`"TRUST_FORWARDED_HOPS" ${requirement}`),
      )
    })

    it("warns when the removed TRUST_FORWARDED_HEADER is still set", () => {
      const warnSpy = vi.spyOn(logger, "warn").mockImplementation(() => {})
      onTestFinished(() => warnSpy.mockRestore())
      const config = loadConfig({ TRUST_FORWARDED_HEADER: "true" })
      expect(config.trustForwardedHops).toBe(0)
      expect(warnSpy).toHaveBeenCalledTimes(1)
      expect(warnSpy).toHaveBeenCalledWith(
        "TRUST_FORWARDED_HEADER is no longer read — set TRUST_FORWARDED_HOPS instead (0 ignores the Forwarded header, 1 trusts the proxy that writes it)",
      )
    })

    it("does not warn when TRUST_FORWARDED_HEADER is unset", () => {
      const warnSpy = vi.spyOn(logger, "warn").mockImplementation(() => {})
      onTestFinished(() => warnSpy.mockRestore())
      loadConfig({ TRUST_FORWARDED_HOPS: "1" })
      expect(warnSpy).not.toHaveBeenCalled()
    })
  })

  describe("TRUST_CDN_CLIENT_IP_HEADER", () => {
    it("defaults to false (CDN-Client-IP header ignored) when unset", () => {
      const config = loadConfig(EMPTY_ENV)
      expect(config.trustCdnClientIpHeader).toBe(false)
    })

    it("is true when TRUST_CDN_CLIENT_IP_HEADER is true", () => {
      const config = loadConfig({ TRUST_CDN_CLIENT_IP_HEADER: "true" })
      expect(config.trustCdnClientIpHeader).toBe(true)
    })

    it("refuses a value that is not a boolean", () => {
      // Anchored, so the whole message must match: env-var throws its own
      // error class, which an Error instance would not equal.
      expect(() => loadConfig({ TRUST_CDN_CLIENT_IP_HEADER: "yes" })).toThrow(
        /^env-var: "TRUST_CDN_CLIENT_IP_HEADER" should be either "true", "false", "TRUE", "FALSE", 1, or 0$/,
      )
    })
  })

  describe("obsidianSyncEnabled", () => {
    it("defaults to false when OBSIDIAN_SYNC is unset", () => {
      const config = loadConfig(EMPTY_ENV)
      expect(config.obsidianSyncEnabled).toBe(false)
    })

    it("is true when OBSIDIAN_SYNC is true", () => {
      const config = loadConfig({ OBSIDIAN_SYNC: "true" })
      expect(config.obsidianSyncEnabled).toBe(true)
    })

    it("is false when OBSIDIAN_SYNC is false", () => {
      const config = loadConfig({ OBSIDIAN_SYNC: "false" })
      expect(config.obsidianSyncEnabled).toBe(false)
    })
  })

  describe("SYNC_MODE", () => {
    // The deploy compose files write READONLY_MODE=false when the user sets
    // nothing, so a one-way mode has to win over it.
    it.each([{ syncMode: "pull-only" }, { syncMode: "mirror-remote" }])(
      "turns read-only mode on for $syncMode, over READONLY_MODE=false",
      ({ syncMode }) => {
        const config = loadConfig({
          OBSIDIAN_SYNC: "true",
          SYNC_MODE: syncMode,
          READONLY_MODE: "false",
        })
        expect(config).toMatchObject({ syncMode, readOnlyMode: true })
      },
    )

    it.each([
      { label: "bidirectional", syncModeSetting: "bidirectional" },
      { label: "unset", syncModeSetting: undefined },
      { label: "blank", syncModeSetting: "" },
    ])("is two-way and leaves write tools on when it is $label", ({ syncModeSetting }) => {
      const config = loadConfig({ OBSIDIAN_SYNC: "true", SYNC_MODE: syncModeSetting })
      expect(config).toMatchObject({ syncMode: "bidirectional", readOnlyMode: false })
    })

    it("keeps read-only mode on in two-way sync when READONLY_MODE is true", () => {
      const config = loadConfig({
        OBSIDIAN_SYNC: "true",
        SYNC_MODE: "bidirectional",
        READONLY_MODE: "true",
      })
      expect(config.readOnlyMode).toBe(true)
    })

    it("is not read without Obsidian Sync, so a one-way value leaves write tools on", () => {
      const config = loadConfig({ SYNC_MODE: "pull-only" })
      expect(config).toMatchObject({ syncMode: undefined, readOnlyMode: false })
    })

    it("rejects an unknown mode, naming the three it accepts", () => {
      expect(() => loadConfig({ OBSIDIAN_SYNC: "true", SYNC_MODE: "pull-onyl" })).toThrow(
        new EnvVarError('"SYNC_MODE" should be one of [bidirectional, pull-only, mirror-remote]'),
      )
    })
  })

  describe("syncStateDbPath", () => {
    it.each([
      { label: "unset", env: EMPTY_ENV },
      { label: "empty", env: { SYNC_STATE_DB_PATH: "" } },
    ])("is undefined when SYNC_STATE_DB_PATH is $label", ({ env }) => {
      expect(loadConfig(env).syncStateDbPath).toBeUndefined()
    })

    it("is the path SYNC_STATE_DB_PATH names", () => {
      expect(loadConfig({ SYNC_STATE_DB_PATH: "/config/state.db" }).syncStateDbPath).toBe(
        "/config/state.db",
      )
    })
  })
})

describe("AUTHOR_PROPERTY", () => {
  it.each([
    { label: "unset", env: EMPTY_ENV },
    { label: "blank", env: { AUTHOR_PROPERTY: "  " } },
  ])("leaves the author default off when $label", ({ env }) => {
    expect(loadConfig(env).authorProperty).toBeUndefined()
  })

  it("reads the property name, trimmed", () => {
    expect(loadConfig({ AUTHOR_PROPERTY: " author " }).authorProperty).toBe("author")
  })
})

describe("parseMemberSecrets", () => {
  // Fake fixtures, long enough to pass the length check.
  const OWNER_TOKEN = "owner".repeat(8)
  const ALICE_SECRET = "alice".repeat(8)
  const BOB_SECRET = "bob".repeat(12)
  const parseWithOwnerToken = (memberSecretsSetting: string | undefined) => {
    return parseMemberSecrets({ memberSecretsSetting, authToken: OWNER_TOKEN })
  }

  it.each([
    { label: "unset", memberSecretsSetting: undefined },
    { label: "empty, as compose passes an unset setting", memberSecretsSetting: "" },
    { label: "blank", memberSecretsSetting: "  " },
    { label: "only commas", memberSecretsSetting: " , ," },
  ])("is an empty list when $label", ({ memberSecretsSetting }) => {
    expect(parseWithOwnerToken(memberSecretsSetting)).toEqual([])
  })

  it("reads each name:secret entry, trimming entries and both halves", () => {
    expect(parseWithOwnerToken(` alice : ${ALICE_SECRET} ,bob:${BOB_SECRET},`)).toEqual([
      { name: "alice", secret: ALICE_SECRET },
      { name: "bob", secret: BOB_SECRET },
    ])
  })

  it("splits an entry at its first colon, so a secret keeps its colons", () => {
    const secretWithColons = `${ALICE_SECRET}:part:two`

    expect(parseWithOwnerToken(`alice:${secretWithColons}`)).toEqual([
      { name: "alice", secret: secretWithColons },
    ])
  })

  it("refuses an entry with no colon, naming its position and not its text", () => {
    expect(() => parseWithOwnerToken(`alice:${ALICE_SECRET},${BOB_SECRET}`)).toThrow(
      new Error('env-var: "MEMBER_SECRETS" entry 2 must be in the form name:secret'),
    )
  })

  it("refuses an empty name", () => {
    expect(() => parseWithOwnerToken(` :${ALICE_SECRET}`)).toThrow(
      new Error('env-var: "MEMBER_SECRETS" entry 1 has an empty name'),
    )
  })

  it("refuses an empty secret", () => {
    expect(() => parseWithOwnerToken("alice: ")).toThrow(
      new Error('env-var: "MEMBER_SECRETS" entry 1 has an empty secret'),
    )
  })

  it.each([
    { label: "a control character", name: "al\u0007ice" },
    { label: "a zero-width space", name: "al\u200bice" },
    { label: "a bidi override", name: "al\u202eice" },
    { label: "a line separator", name: "al\u2028ice" },
    { label: "a paragraph separator", name: "al\u2029ice" },
  ])("refuses a name holding $label", ({ name }) => {
    expect(() => parseWithOwnerToken(`${name}:${ALICE_SECRET}`)).toThrow(
      new Error('env-var: "MEMBER_SECRETS" entry 1 has an invisible character in its name'),
    )
  })

  it("refuses whitespace inside a secret, which the consent page would strip", () => {
    expect(() => parseWithOwnerToken(`alice:alice alice ${ALICE_SECRET}`)).toThrow(
      new Error(
        'env-var: "MEMBER_SECRETS" entry 1 has whitespace in its secret, which the consent page removes from a typed token',
      ),
    )
  })

  it("refuses a secret shorter than 32 characters", () => {
    expect(() => parseWithOwnerToken(`alice:${"a".repeat(31)}`)).toThrow(
      new Error('env-var: "MEMBER_SECRETS" entry 1 has a secret shorter than 32 characters'),
    )
  })

  it("refuses an entry written secret first without quoting the secret", () => {
    expect(() => parseWithOwnerToken(`bob:${BOB_SECRET},${ALICE_SECRET}:alice`)).toThrow(
      new Error('env-var: "MEMBER_SECRETS" entry 2 has a secret shorter than 32 characters'),
    )
  })

  it("accepts a secret of exactly 32 characters", () => {
    const secret = "a".repeat(32)

    expect(parseWithOwnerToken(`alice:${secret}`)).toEqual([{ name: "alice", secret }])
  })

  it("refuses a name listed twice", () => {
    expect(() => parseWithOwnerToken(`alice:${ALICE_SECRET},alice:${BOB_SECRET}`)).toThrow(
      new Error('env-var: "MEMBER_SECRETS" lists the name "alice" twice'),
    )
  })

  it("refuses a secret equal to MCP_AUTH_TOKEN with its whitespace removed, as the consent page types it", () => {
    const ownerTokenWithSpace = `${OWNER_TOKEN.slice(0, 20)} ${OWNER_TOKEN.slice(20)}`

    expect(() => {
      parseMemberSecrets({
        memberSecretsSetting: `alice:${OWNER_TOKEN}`,
        authToken: ownerTokenWithSpace,
      })
    }).toThrow(
      new Error('env-var: "MEMBER_SECRETS" entry "alice" has the same secret as MCP_AUTH_TOKEN'),
    )
  })

  it("refuses a secret equal to MCP_AUTH_TOKEN", () => {
    expect(() => parseWithOwnerToken(`alice:${OWNER_TOKEN}`)).toThrow(
      new Error('env-var: "MEMBER_SECRETS" entry "alice" has the same secret as MCP_AUTH_TOKEN'),
    )
  })

  it("refuses entries while MCP_AUTH_TOKEN is shorter than 32 characters", () => {
    const shortOwnerToken = "o".repeat(31)

    expect(() => {
      parseMemberSecrets({
        memberSecretsSetting: `alice:${ALICE_SECRET}`,
        authToken: shortOwnerToken,
      })
    }).toThrow(
      new Error('env-var: "MEMBER_SECRETS" needs an MCP_AUTH_TOKEN of at least 32 characters'),
    )
  })

  it("accepts a 32-character MCP_AUTH_TOKEN with entries", () => {
    expect(
      parseMemberSecrets({
        memberSecretsSetting: `alice:${ALICE_SECRET}`,
        authToken: "o".repeat(32),
      }),
    ).toEqual([{ name: "alice", secret: ALICE_SECRET }])
  })

  it("leaves a short MCP_AUTH_TOKEN alone when no entry is listed", () => {
    expect(parseMemberSecrets({ memberSecretsSetting: " , ", authToken: "short" })).toEqual([])
  })

  it("refuses two entries sharing a secret", () => {
    expect(() => parseWithOwnerToken(`alice:${ALICE_SECRET},bob:${ALICE_SECRET}`)).toThrow(
      new Error('env-var: "MEMBER_SECRETS" entries "alice" and "bob" have the same secret'),
    )
  })
})

describe("parseDashboardPassword", () => {
  // Fake fixtures, long enough to pass the length check.
  const OWNER_TOKEN = "owner".repeat(8)
  const ALICE_SECRET = "alice".repeat(8)
  const parsePassword = (dashboardPasswordSetting: string | undefined) => {
    return parseDashboardPassword({
      dashboardPasswordSetting,
      authToken: OWNER_TOKEN,
      memberSecrets: [{ name: "alice", secret: ALICE_SECRET }],
    })
  }

  it.each([
    { label: "unset", setting: undefined },
    { label: "empty, as compose passes an unset setting", setting: "" },
    { label: "blank", setting: "  " },
  ])("is undefined when $label", ({ setting }) => {
    expect(parsePassword(setting)).toBeUndefined()
  })

  it.each([
    { label: "64 hex characters", password: "0123456789abcdef".repeat(4) },
    { label: "base64 with an equals sign at its end", password: `${"aB3+/xYz".repeat(5)}aBc=` },
    { label: "exactly 32 characters", password: "a".repeat(32) },
  ])("takes $label, without the spaces around it", ({ password }) => {
    expect(parsePassword(` ${password} `)).toBe(password)
  })

  it.each([
    {
      label: "31 characters",
      setting: "a".repeat(31),
      reason:
        "is shorter than 32 characters. Docker Compose can leave out part of a value that holds a $ sign.",
    },
    {
      label: "a space inside",
      setting: `${"a".repeat(20)} ${"b".repeat(20)}`,
      reason: "has whitespace in it, which the sign-in page removes from a typed password",
    },
    { label: "the token's value", setting: OWNER_TOKEN, reason: "is the same as MCP_AUTH_TOKEN" },
    {
      label: "a member's secret",
      setting: ALICE_SECRET,
      reason: "is the same as a secret in MEMBER_SECRETS",
    },
  ])("refuses $label without showing it", ({ setting, reason }) => {
    expect(() => parsePassword(setting)).toThrow(
      new Error(`env-var: "DASHBOARD_PASSWORD" ${reason}`),
    )
  })

  it("refuses the token's value when the token holds whitespace", () => {
    expect(() => {
      parseDashboardPassword({
        dashboardPasswordSetting: OWNER_TOKEN,
        authToken: `${OWNER_TOKEN.slice(0, 20)} ${OWNER_TOKEN.slice(20)}`,
        memberSecrets: [],
      })
    }).toThrow(new Error('env-var: "DASHBOARD_PASSWORD" is the same as MCP_AUTH_TOKEN'))
  })
})

describe("loadSignInSecrets", () => {
  // Fake fixtures, long enough to pass the length check.
  const OWNER_TOKEN = "owner".repeat(8)
  const ALICE_SECRET = "alice".repeat(8)
  const PASSWORD = "dashboard".repeat(4)

  it("reads the three settings, without the whitespace around MCP_AUTH_TOKEN", () => {
    const secrets = loadSignInSecrets({
      MCP_AUTH_TOKEN: ` ${OWNER_TOKEN}\n`,
      MEMBER_SECRETS: `alice:${ALICE_SECRET}`,
      DASHBOARD_PASSWORD: PASSWORD,
    })

    expect(secrets).toEqual({
      authToken: OWNER_TOKEN,
      memberSecrets: [{ name: "alice", secret: ALICE_SECRET }],
      dashboardPassword: PASSWORD,
    })
  })

  it("needs only MCP_AUTH_TOKEN", () => {
    expect(loadSignInSecrets({ MCP_AUTH_TOKEN: OWNER_TOKEN })).toEqual({
      authToken: OWNER_TOKEN,
      memberSecrets: [],
      dashboardPassword: undefined,
    })
  })
})

describe("parsePublicUrl", () => {
  it.each([
    { label: "an https origin", publicUrl: "https://vault.example.com" },
    { label: "http at localhost", publicUrl: "http://localhost:8000" },
    { label: "http at 127.0.0.1", publicUrl: "http://127.0.0.1:8000" },
    { label: "http at [::1]", publicUrl: "http://[::1]:8000" },
    { label: "trailing slashes", publicUrl: "https://vault.example.com//" },
  ])("accepts $label", ({ publicUrl }) => {
    expect(parsePublicUrl(publicUrl)).toEqual(new URL(publicUrl))
  })

  it("drops a non-breaking space pasted after the address, as the CLI does", () => {
    expect(parsePublicUrl("https://vault.example.com\u00a0").href).toBe(
      "https://vault.example.com/",
    )
  })

  it.each([
    { label: "a scheme other than http and https", publicUrl: "ws://vault.example.com" },
    { label: "an address without its scheme", publicUrl: "vault.example.com" },
  ])("refuses $label", ({ publicUrl }) => {
    expect(() => parsePublicUrl(publicUrl)).toThrow(
      new Error("PUBLIC_URL must be an http:// or https:// URL (e.g. https://vault.example.com)"),
    )
  })

  it("refuses plain http at an address that is not this machine", () => {
    expect(() => parsePublicUrl("http://192.168.1.20:8000")).toThrow(
      new Error(
        "PUBLIC_URL must be https, or http://localhost with your port (e.g. http://localhost:8000), because MCP clients refuse to sign in over http at any other address. To connect from other computers without https, set PUBLIC_URL to that localhost address, point clients at the server's own address and send MCP_AUTH_TOKEN as a bearer token.",
      ),
    )
  })

  it("refuses credentials", () => {
    expect(() => parsePublicUrl("https://user:fake-secret@vault.example.com")).toThrow(
      new Error("PUBLIC_URL must not contain credentials (user:password@)"),
    )
  })

  it.each([
    { label: "a query string", publicUrl: "https://vault.example.com?debug=1" },
    { label: "a fragment", publicUrl: "https://vault.example.com#section" },
    { label: "a bare trailing ?", publicUrl: "https://vault.example.com?" },
    { label: "a bare trailing #", publicUrl: "https://vault.example.com#" },
  ])("refuses $label", ({ publicUrl }) => {
    expect(() => parsePublicUrl(publicUrl)).toThrow(
      new Error("PUBLIC_URL must be a bare origin — no query string or fragment"),
    )
  })

  it("refuses a path", () => {
    expect(() => parsePublicUrl("https://vault.example.com/vault/")).toThrow(
      new Error(
        "PUBLIC_URL must be a bare origin — path prefixes are not supported (e.g. https://vault.example.com)",
      ),
    )
  })
})

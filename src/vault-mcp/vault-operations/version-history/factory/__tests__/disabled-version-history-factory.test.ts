import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from "vitest"
import { existsSync, writeFileSync } from "node:fs"
import { chmod, mkdir, readFile, writeFile } from "node:fs/promises"
import { dirname, join } from "node:path"
import { DateTime } from "luxon"
import { runsAsRoot } from "../../../../../__tests__/runs-as-root.js"
import { logger } from "../../../../../logger.js"
import { createDisabledVersionHistory } from "../disabled-version-history-factory.js"
import type { VersionHistory } from "../../contract/version-history-contract.js"
import { createVaultAndDataFolder } from "../../__tests__/helpers/create-vault-and-data-folder.js"
import { createTestHistory } from "../../__tests__/helpers/create-test-history.js"

const setClock = (isoTime: string): void => {
  vi.setSystemTime(DateTime.fromISO(isoTime).toJSDate())
}

const createDisabledHistory = (dbPath: string): VersionHistory => {
  return createDisabledVersionHistory({ dbPath, retentionDays: 30, maxBytes: 500_000_000 }, logger)
}

/** Resolves when a retention pass has logged that it is complete. */
const runRetentionPass = async (history: VersionHistory): Promise<void> => {
  const info = vi.fn()
  history.startRetentionSchedule({ ...logger, info })
  await vi.waitFor(() => expect(info).toHaveBeenCalledTimes(1))
}

describe("disabled version history", () => {
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ["Date"] })
    setClock("2026-01-01T12:00:00Z")
  })

  afterEach(() => {
    vi.useRealTimers()
    vi.restoreAllMocks()
  })

  it("makes changes without a record, creates no file and serves no read", async () => {
    const { dbPath, vaultPath } = await createVaultAndDataFolder()
    const history = createDisabledHistory(dbPath)
    const fullPath = join(vaultPath, "Plan.md")
    await writeFile(fullPath, "one")
    const recorder = history.startRecorder({
      tool: "vault_write_note",
      member: undefined,
      app: undefined,
    })

    await recorder.recordChange(
      {
        change: { kind: "saved", fullPath, content: "two" },
        applyChange: () => writeFile(fullPath, "two"),
      },
      logger,
    )

    expect(await readFile(fullPath, "utf8")).toBe("two")
    expect(existsSync(dbPath)).toBe(false)
    expect(() => history.listFileVersions("Plan.md", logger)).toThrow(
      new Error("version history is off"),
    )
  })

  it("starts when the file cannot be opened", async () => {
    const { dbPath } = await createVaultAndDataFolder()
    await mkdir(dbPath)
    const logError = vi.spyOn(logger, "error")

    createDisabledHistory(dbPath)

    expect(logError).toHaveBeenCalledTimes(1)
    expect(logError).toHaveBeenCalledWith(
      "version history is off, and its old versions cannot be removed",
      { error: "[SqliteError]: unable to open database file" },
    )
  })

  it("expires what was kept before, and removes the file when it is empty", async () => {
    const { dbPath, saveFile } = await createTestHistory()
    await saveFile("Plan.md", "text")

    setClock("2026-01-30T12:00:00Z")
    await runRetentionPass(createDisabledHistory(dbPath))
    expect(existsSync(dbPath)).toBe(true)

    setClock("2026-01-31T12:00:01Z")
    createDisabledHistory(dbPath).startRetentionSchedule(logger)
    await vi.waitFor(() => expect(existsSync(dbPath)).toBe(false))
    expect(existsSync(`${dbPath}-wal`)).toBe(false)
  })

  it("runs no retention pass when the data folder holds no history", async () => {
    vi.useFakeTimers({ toFake: ["Date", "setTimeout"] })
    const { dbPath } = await createVaultAndDataFolder()
    const log = vi.fn()

    createDisabledHistory(dbPath).startRetentionSchedule({
      ...logger,
      info: log,
      warn: log,
      error: log,
    })
    await vi.advanceTimersByTimeAsync(24 * 60 * 60 * 1000)

    // A pass logs that it is complete or that it failed, and a failed one sets a
    // timer for the next day
    expect(log).toHaveBeenCalledTimes(0)
    expect(vi.getTimerCount()).toBe(0)
    expect(existsSync(dbPath)).toBe(false)
  })

  it("runs again each day until the last version has expired, and then no more", async () => {
    vi.useFakeTimers({ toFake: ["Date", "setTimeout"] })
    setClock("2026-01-01T12:00:00Z")
    const { dbPath, saveFile } = await createTestHistory()
    await saveFile("Plan.md", "text")
    createDisabledHistory(dbPath).startRetentionSchedule(logger)
    await vi.waitFor(() => expect(vi.getTimerCount()).toBe(1))
    expect(existsSync(dbPath)).toBe(true)

    setClock("2026-01-31T12:00:01Z")
    await vi.advanceTimersByTimeAsync(24 * 60 * 60 * 1000)
    await vi.waitFor(() => expect(existsSync(dbPath)).toBe(false))

    expect(vi.getTimerCount()).toBe(0)
  })

  it.skipIf(runsAsRoot)(
    "tries again a day after a pass that could not reach the files",
    async () => {
      vi.useFakeTimers({ toFake: ["Date", "setTimeout"] })
      setClock("2026-01-01T12:00:00Z")
      const { dbPath, saveFile } = await createTestHistory()
      await saveFile("Plan.md", "text")
      const logError = vi.fn()
      createDisabledHistory(dbPath).startRetentionSchedule({ ...logger, error: logError })
      await vi.waitFor(() => expect(vi.getTimerCount()).toBe(1))
      const dataFolder = dirname(dbPath)
      onTestFinished(() => chmod(dataFolder, 0o700))

      setClock("2026-01-31T12:00:01Z")
      await chmod(dataFolder, 0)
      await vi.advanceTimersByTimeAsync(24 * 60 * 60 * 1000)
      await vi.waitFor(() => expect(logError).toHaveBeenCalledTimes(1))
      await chmod(dataFolder, 0o700)
      expect(existsSync(dbPath)).toBe(true)

      await vi.advanceTimersByTimeAsync(24 * 60 * 60 * 1000)
      await vi.waitFor(() => expect(existsSync(dbPath)).toBe(false))
      expect(vi.getTimerCount()).toBe(0)
    },
  )

  it("removes a damaged copy that has no history beside it", async () => {
    const { dbPath } = await createVaultAndDataFolder()
    const copyPath = dbPath.replace(".db", ".damaged.db")
    writeFileSync(copyPath, "a text somebody removed on purpose")

    createDisabledHistory(dbPath).startRetentionSchedule(logger)

    await vi.waitFor(() => expect(existsSync(copyPath)).toBe(false))
    expect(existsSync(dbPath)).toBe(false)
  })
})

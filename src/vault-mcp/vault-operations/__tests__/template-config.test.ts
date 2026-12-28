import { mkdir, writeFile } from "node:fs/promises"
import { join } from "node:path"
import { describe, expect, it, onTestFinished, vi } from "vitest"
import { logger } from "../../../logger.js"
import { jsonParseFailureMessage } from "../../../__tests__/helpers/json-parse-failure-message.js"
import { readTemplateConfig } from "../template-config.js"
import { createTempVault } from "./helpers/create-temp-vault.js"

/** A vault whose templates.json holds `fileContent`. */
const createVaultWithTemplatesFile = async (fileContent: string): Promise<string> => {
  const vaultPath = await createTempVault("template-config-test-")
  await mkdir(join(vaultPath, ".obsidian"))
  await writeFile(join(vaultPath, ".obsidian", "templates.json"), fileContent, "utf8")
  return vaultPath
}

const DEFAULTS = { folder: "", dateFormat: "YYYY-MM-DD", timeFormat: "HH:mm" }

describe("readTemplateConfig", () => {
  it("reads the folder and both formats", async () => {
    const vaultPath = await createVaultWithTemplatesFile(
      JSON.stringify({
        folder: "/Meta/Templates/",
        dateFormat: "DD.MM.YYYY",
        timeFormat: "h:mm A",
      }),
    )

    expect(await readTemplateConfig({ vaultPath }, logger)).toEqual({
      folder: "Meta/Templates",
      dateFormat: "DD.MM.YYYY",
      timeFormat: "h:mm A",
    })
  })

  it("gives Obsidian's defaults when the file is missing", async () => {
    const vaultPath = await createTempVault("template-config-test-")

    expect(await readTemplateConfig({ vaultPath }, logger)).toEqual(DEFAULTS)
  })

  it.each([
    { label: "empty settings", fileContent: '{"folder":"","dateFormat":"","timeFormat":""}' },
    { label: "settings that are not text", fileContent: '{"folder":1,"dateFormat":null}' },
    { label: "a file that holds null", fileContent: "null" },
    {
      label: "formats too long to be real",
      fileContent: JSON.stringify({
        dateFormat: "YYYY".padEnd(501, "-"),
        timeFormat: "HH".padEnd(501, "-"),
      }),
    },
  ])("gives the defaults for $label", async ({ fileContent }) => {
    const vaultPath = await createVaultWithTemplatesFile(fileContent)

    expect(await readTemplateConfig({ vaultPath }, logger)).toEqual(DEFAULTS)
  })

  it("warns and gives the defaults when the file is not valid JSON", async () => {
    const vaultPath = await createVaultWithTemplatesFile("{ broken")
    const warnSpy = vi.spyOn(logger, "warn").mockImplementation(() => {})
    onTestFinished(() => warnSpy.mockRestore())

    expect(await readTemplateConfig({ vaultPath }, logger)).toEqual(DEFAULTS)
    expect(warnSpy).toHaveBeenCalledTimes(1)
    expect(warnSpy).toHaveBeenCalledWith("cannot read templates config, using defaults", {
      error: `[SyntaxError]: ${jsonParseFailureMessage("{ broken")}`,
    })
  })
})

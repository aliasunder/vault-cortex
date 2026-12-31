/** Registers the tool that reads daily and other periodic notes. */

import { z } from "zod"
import { getDailyNote } from "../../vault-operations/daily-notes.js"
import { getPeriodicNote } from "../../vault-operations/periodic-notes.js"
import { TOOL_NAMES } from "../tool-registry.js"
import type { ToolRegistrationContext } from "./tool-helpers.js"
import { FILESYSTEM_ERROR_ENTRY } from "./tool-description-text.js"

export const registerDailyNoteTools = ({
  registerTool,
  safeHandler,
  whenToolEnabledText,
  vaultPath,
  config,
}: ToolRegistrationContext): void => {
  registerTool(
    TOOL_NAMES.VAULT_GET_DAILY_NOTE,
    {
      title: "Get Daily Note",
      description: `Read a daily note by date, using the vault's configured Daily Notes folder and filename date format, or with period the weekly, monthly, quarterly or yearly note, as the Periodic Notes plugin is set up.

Example: vault_get_daily_note({ date: "2026-05-13" })
Example: vault_get_daily_note({}) — returns today's daily note
Example: vault_get_daily_note({ period: "weekly" }) — returns this week's note

When to use: When you need today's or a specific date's daily note, or that of the week, month, quarter or year around it.${whenToolEnabledText("vault_patch_note", " To append content to a daily note section, use the returned path with vault_patch_note.")}${whenToolEnabledText("vault_recent_notes", " For recent vault activity, vault_recent_notes lists the most recently changed notes; it has no date filter.")}

Parameters:
- date: always YYYY-MM-DD, whatever filename format the vault uses; past and future dates are both valid. With period, any day in it.

Errors:
- invalid date, or not a calendar date — pass a real date in YYYY-MM-DD form
- notes not turned on, or periodic notes settings not found or cannot be read — ask the vault's owner to turn the period on in the Periodic Notes plugin, and to sync community plugin settings if the vault uses Obsidian Sync
- absolute, traversal or hidden path blocked — the note's configured folder or format leads outside the vault or into a hidden folder; ask the vault's owner to change it in Obsidian, or for a daily note the server's operator to set DAILY_NOTES_FOLDER and DAILY_NOTES_FORMAT
${FILESYSTEM_ERROR_ENTRY}

Returns: JSON with path (string — resolved vault-relative path), content (string|null — the note's full text, properties block included, or null when the note doesn't exist), and exists (boolean). When exists is false, template names the note the vault starts daily notes from, if one is set.${whenToolEnabledText("vault_write_note", " Create the note with vault_write_note, passing the returned path and template.")}
With period, also:
- period_start and period_end — its first and last day.${whenToolEnabledText("vault_write_note", " Pass vault_write_note the period_start returned with the path you chose.")}
- template — the note the vault starts that period's notes from, if one is set, returned even when exists is true.
- alternative ({ path, period_start, period_end }), when the vault does not say how the user's weeks are counted — path numbers weeks as the US does, alternative as ISO 8601 does. Ask the user which week number and days are theirs, or compare a recent note's name and days, before you use either.`,
      inputSchema: {
        date: z
          .string()
          .min(1)
          .optional()
          .describe(
            'YYYY-MM-DD (e.g. "2026-05-13", "2025-12-31"). Defaults to today in the server\'s timezone.',
          ),
        period: z
          .enum(["daily", "weekly", "monthly", "quarterly", "yearly"])
          .optional()
          .default("daily")
          .describe("Which note of the date to read (default: daily)."),
      },
    },
    async ({ date, period }, reqLogger) => {
      reqLogger.info("tool_call", { date, period })
      return safeHandler(
        reqLogger,
        () => {
          if (period !== "daily") return getPeriodicNote({ vaultPath, period, date }, reqLogger)

          return getDailyNote(
            {
              vaultPath,
              date,
              settings: {
                source: "env",
                envSettings: {
                  folder: config.dailyNotesFolder,
                  format: config.dailyNotesFormat,
                },
              },
            },
            reqLogger,
          )
        },
        (result) => {
          reqLogger.info("tool_result", {
            exists: result.exists,
            path: result.path,
          })
          return JSON.stringify(result)
        },
      )
    },
  )
}

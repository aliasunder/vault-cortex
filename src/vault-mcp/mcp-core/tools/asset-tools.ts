/** Asset tool registration — reading, writing, deleting, moving and discovering non-markdown vault files. */

import { z } from "zod"
import type { CallToolResult } from "@modelcontextprotocol/server"
import { MAX_TEXT_OUTPUT_BYTES } from "../../vault-operations/asset-text.js"
import { assetOperations } from "../../vault-operations/asset-operations.js"
import type { AssetReadResult, AssetWriteResult } from "../../vault-operations/asset-operations.js"
import {
  resolveVaultRelativePath,
  vaultFs,
  TRASH_NAME_SUFFIX_LIMIT,
} from "../../vault-operations/vault-filesystem.js"
import { resolveDeleteOptions } from "../../vault-operations/delete-options.js"
import { mover } from "../../vault-operations/mover.js"
import type { FittedImage } from "../../../utils/fit-image-to-byte-budget.js"
import { TOOL_NAMES } from "../tool-registry.js"
import type { ToolRegistrationContext } from "./tool-helpers.js"
import type { UploadLink } from "../../uploads/upload-links.js"
import {
  formatDeleteResult,
  formatTextWindow,
  MAX_GLOB_LENGTH,
  readMoveInputs,
} from "./tool-helpers.js"
import {
  CONTENT_CONTROL_CHARACTER_ERROR_ENTRY,
  describeDailyNotesConfigErrorEntry,
  describeLetterCaseSyncErrorEntry,
  describeProtectedPaths,
  FILESYSTEM_ERROR_ENTRY,
  FOLDER_LETTER_CASE_ERROR_ENTRY,
  formatExtensionsOfKind,
  GLOB_TIMEOUT_ERROR_ENTRY,
  LISTING_FILESYSTEM_ERROR_ENTRY,
  PATH_SAFETY_ERROR_ENTRY,
  SEARCHED_FILE_KINDS_TEXT,
} from "./tool-description-text.js"

/** Matches runs of control characters, line breaks and format characters (bidi overrides,
 *  zero-width spaces), which in a PDF's title would add lines to the metadata text or reorder how
 *  it reads. The zero-width joiner and non-joiner stay, because Persian, Indic scripts and emoji
 *  need them to render. */
const TITLE_CONTROL_FORMAT_AND_BREAK_RUNS = /[[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]--[\u200C\u200D]]+/gv

/** One-line, model-facing summary accompanying an image block: what file it
 *  is, what was delivered, and whether/how it was shrunk to fit. */
const describeDeliveredImage = (result: {
  fitted: FittedImage
  originalBytes: number
  path: string
}): string => {
  const { fitted, originalBytes, path } = result
  const delivered = `${path} — ${fitted.mimeType}, ${fitted.width}×${fitted.height}, ${fitted.data.length} bytes`

  if (!fitted.recompressed) return `${delivered} (original file, not recompressed)`
  return `${delivered} (recompressed from ${fitted.originalWidth}×${fitted.originalHeight}, ${originalBytes} bytes)`
}

/** Formats an asset read result into MCP content blocks — the image, pages,
 *  or text representation the model sees. */
const formatAssetReadResult = (result: AssetReadResult): CallToolResult["content"] => {
  switch (result.kind) {
    case "image":
      return [
        {
          type: "image",
          data: result.fitted.data.toString("base64"),
          mimeType: result.fitted.mimeType,
        },
        { type: "text", text: describeDeliveredImage(result) },
      ]
    case "pages": {
      // The title is the file's own text, so it is quoted as one JSON string. JSON.stringify
      // leaves line separators, DEL, C1 controls and bidi overrides as they are, so those become
      // spaces first.
      const singleLineTitle = result.title?.replace(TITLE_CONTROL_FORMAT_AND_BREAK_RUNS, " ")
      const titleSegment = singleLineTitle ? `, ${JSON.stringify(singleLineTitle)}` : ""
      const pluralizePages = (count: number): string => `${count} page${count === 1 ? "" : "s"}`
      const stoppedSegment = result.stoppedEarly
        ? " (rendering stopped early to stay within the server's limits)"
        : ""
      const metadataLine =
        `${result.path} — PDF, ${pluralizePages(result.totalPages)}` +
        titleSegment +
        ` — rendered ${pluralizePages(result.pagesRendered)} as images` +
        stoppedSegment
      const pageBlocks = result.pages.flatMap((page) => [
        {
          type: "image" as const,
          data: page.fitted.data.toString("base64"),
          mimeType: page.fitted.mimeType,
        },
        {
          type: "text" as const,
          text:
            `Page ${page.pageNumber} — ${page.fitted.mimeType}, ` +
            `${page.fitted.width}×${page.fitted.height}, ` +
            `${page.fitted.data.length} bytes`,
        },
      ])
      return [{ type: "text", text: metadataLine }, ...pageBlocks]
    }
    case "text": {
      if (!result.lineWindow) return [{ type: "text", text: result.text }]

      const metadataBlock = {
        type: "text" as const,
        text: formatTextWindow(result.path, result.lineWindow),
      }
      const contentBlock = { type: "text" as const, text: result.text }
      return [metadataBlock, contentBlock]
    }
  }
}

const formatAssetWriteResult = (params: {
  path: string
  writeResult: AssetWriteResult
}): string => {
  const { path, writeResult } = params

  switch (writeResult.kind) {
    case "text":
      return `Wrote ${path}`
    case "binary":
      return `Wrote ${path} (${writeResult.bytes} bytes, SHA-256 ${writeResult.sha256})`
  }
}

/** The link as JSON for the calling agent, with a ready curl command. The
 *  code travels in a header, never the URL, so no proxy or access log on the
 *  way records it. -sS keeps curl's progress meter out of the agent's output
 *  while still printing errors. --fail-with-body makes curl exit non-zero on a
 *  refusal and still print the server's reason. --retry re-sends after a 503
 *  (every upload slot busy), honouring Retry-After, and after a 500 (a disk
 *  failure, which leaves the link usable). */
const formatUploadLink = (link: UploadLink): string => {
  const authorization = `Bearer ${link.code}`
  const expiresAt = link.expiresAt.toISO()

  if (!expiresAt) throw new Error("an upload link's expiresAt.toISO() returned null")
  return JSON.stringify(
    {
      url: link.url,
      method: "PUT",
      headers: { Authorization: authorization },
      expires_at: expiresAt,
      max_bytes: link.maxBytes,
      command: `curl -sS --fail-with-body --retry 3 -T '<local file>' -H 'Authorization: ${authorization}' '${link.url}'`,
    },
    null,
    2,
  )
}

export const registerAssetTools = ({
  registerTool,
  safeHandler,
  safeHandlerContent,
  isToolEnabled,
  whenToolEnabledText,
  vaultPath,
  search,
  config,
  pdfExtractor,
  uploadLinks,
  approvedBy,
}: ToolRegistrationContext): void => {
  // The contrast with the note tools names three of them, so it is kept only
  // while all three are served; otherwise the plain purpose stands.
  const noteDiscoveryToolsServed = [
    TOOL_NAMES.VAULT_LIST_NOTES,
    TOOL_NAMES.VAULT_SEARCH_BY_FOLDER,
    TOOL_NAMES.VAULT_SEARCH,
  ].every(isToolEnabled)
  const imageExtensions = formatExtensionsOfKind("image")
  const listFilesContrastSentence = noteDiscoveryToolsServed
    ? ` vault_list_notes and vault_search_by_folder cover only markdown notes; vault_search finds files by the words in their names and reads the content of ${SEARCHED_FILE_KINDS_TEXT}. List files here by folder, extension or glob.`
    : " This is the discovery surface for every file that is not a markdown note."

  // Each remedy in this module names its tool only while that tool is served,
  // and keeps a remedy that needs no tool otherwise. readFileNotFoundRemedy
  // and fileNotFoundRemedy differ only in their tools' established wording.
  const readMarkdownNoteRemedy = isToolEnabled("vault_read_note")
    ? "read notes with vault_read_note"
    : "ask the vault's owner for the note's text"
  const readFileNotFoundRemedy = isToolEnabled("vault_list_files")
    ? "discover valid paths via vault_list_files"
    : "check the path's spelling and letter case"

  registerTool(
    TOOL_NAMES.VAULT_READ_FILE,
    {
      title: "Read File",
      description: `Read a non-markdown vault file in its most useful form per type${whenToolEnabledText("vault_read_note", " — the read-side companion to vault_read_note for everything that isn't a note")}.

Example: vault_read_file({ path: "attachments/diagram.png" }) — the image itself, shrunk when too large
Example: vault_read_file({ path: "Boards/Roadmap.canvas" }) — a readable outline of the canvas
Example: vault_read_file({ path: "exports/data.json" }) — the file content as text
Example: vault_read_file({ path: "exports/big.csv", limit: 500 }) — the first 500 lines
Example: vault_read_file({ path: "papers/research.pdf" }) — structured text with title, headings, and links

When to use: whenever a note references a file you need to actually see or read — an embedded diagram, a linked canvas, data file, or PDF.${whenToolEnabledText("vault_get_outgoing_links", " Find the files a note links to (with byte sizes) via vault_get_outgoing_links.")}${whenToolEnabledText("vault_list_files", " Browse a folder's files via vault_list_files.")}${whenToolEnabledText("vault_search", ` vault_search finds files by name and also indexes the content of ${SEARCHED_FILE_KINDS_TEXT}.`)}${whenToolEnabledText("vault_read_note", " For .md notes use vault_read_note.")} To check a large file's line count before reading it whole, request start_line: 1 with limit: 1 — one line plus the total.

Parameters:
- raw: true switches a canvas or PDF to its other form. A canvas returns its exact JSON source (geometry, ids, colors) instead of the outline. A PDF returns each page rendered as an image instead of extracted text, showing layout, diagrams, tables, and formatting; at most the first ${config.maxPdfRenderPages} pages are rendered, and later pages are readable only as text, without raw.
- start_line and limit page any text result as a line window. The text output cap (a fixed ${MAX_TEXT_OUTPUT_BYTES / 1024} KiB) applies to each window, so one very long line can still overflow it; paging never gets around the file-size cap.

Behavior: A paged window comes back with \\n line endings and no trailing newline, preceded by a metadata line stating the window, the total line count, and where to continue ("data.csv — lines 51–100 of 400 (continue with start_line: 101)"); an unpaged read of a text file returns the file byte-exact.

Errors:
- "not a file: … is a markdown note" — the path ends in .md; ${readMarkdownNoteRemedy}
- "file not found" — no file exists at that path (a folder is not a file); ${readFileNotFoundRemedy}
${PATH_SAFETY_ERROR_ENTRY}
- "file too large" — the file exceeds the file-size cap (MAX_FILE_BYTES, default 50 MiB), which the server's operator can raise
- "text output too large" — a text file, canvas, or PDF renders past the text output cap; page it with start_line and limit, or reduce limit when a single window overflows
- "start line past the end" — start_line exceeds the file's line count; the error states the total, so retry with a smaller start_line
- "line range is not available" (start_line or limit on an image, or on a PDF read with raw: true) / "raw source is not available for images" (raw on an image) — drop that input
- "not valid UTF-8" — the file's bytes aren't UTF-8 text; ask for a UTF-8 copy
- "invalid .canvas JSON" — the canvas file is empty or not valid JSON; set raw: true to read its source as text
- "PDF has no extractable text" — the PDF contains no text (scanned or image-only); the error states the page count. Set raw: true to render pages as images instead
- "PDF is password-protected" — read an unprotected copy instead
- "PDF is damaged or not a PDF" / "could not decode image" — the PDF or image does not parse, or the image is over about 268 million pixels; other PDF or image errors come back in the reading library's own words. Replace or re-export the file
- "PDF page rendering failed" / "PDF page rendering stopped" — retry later when the message says to; otherwise read without raw: true; if that finds no text, this tool can't read the PDF
- "image cannot be fitted into …" — the image is over the image output budget even after shrinking; ask the server's operator to raise MAX_IMAGE_OUTPUT_BYTES
${FILESYSTEM_ERROR_ENTRY}
- "file changed while reading" — retry the read
- "PDF reader could not start" / "image reader could not start" / "PDF text extraction stopped" / "image decoding stopped" — split or re-export the PDF, or provide a text copy or a smaller image, when the message says to; otherwise retry later, and when "could not start" repeats, ask the server's operator to check the server log
- "unsupported file type …" — the file holds binary data (audio, archives, UTF-16 text, …); ask for a UTF-8 copy of UTF-16 text

Returns: by file type:
- Images (${imageExtensions}): an image content block plus a one-line metadata text block. The image is downscaled and recompressed when it exceeds the image output budget (${config.maxImageOutputBytes} bytes) or has a longer side over 1568 pixels; an animated GIF is reduced to its first frame when recompressed.
- Canvas (.canvas): one text block holding a readable markdown outline — groups, node content in reading order, and a connections list with edge labels.
- PDFs (.pdf): one text block of structured text with document metadata — title, page count, heading hierarchy, code blocks and inline code, page separators, and a links footer; with raw: true, a metadata text block followed by alternating image and text blocks (one pair per page).
- Any other UTF-8 text file (.svg, .json, .csv, .html, .py, no extension, …): one text block holding the file content.`,
      inputSchema: {
        path: z
          .string()
          .min(1)
          .describe(
            'Vault-relative path to the file, including any extension (e.g. "attachments/photo.png", "Boards/Roadmap.canvas"). Must NOT end in ".md". Use the exact letter case.',
          ),
        raw: z
          .boolean()
          .optional()
          .describe(
            "Return a canvas's or PDF's alternative form. Changes nothing for text formats.",
          ),
        start_line: z
          .number()
          .int()
          .min(1)
          .optional()
          .describe("First line to return, 1-based (default 1)."),
        limit: z
          .number()
          .int()
          .min(1)
          .optional()
          .describe("Maximum lines returned (default: all remaining)."),
      },
    },
    async ({ path, raw, start_line, limit }, reqLogger) => {
      reqLogger.info("tool_call", { path, raw, startLine: start_line, limit })
      return safeHandlerContent(
        reqLogger,
        () => {
          return assetOperations.readAssetContent(
            {
              vaultPath,
              path,
              raw,
              startLine: start_line,
              limit,
              maxFileBytes: config.maxFileBytes,
              pdfExtractor,
              maxImageOutputBytes: config.maxImageOutputBytes,
              maxPdfRenderPages: config.maxPdfRenderPages,
            },
            reqLogger,
          )
        },
        (result) => {
          switch (result.kind) {
            case "image":
              reqLogger.info("tool_result", {
                path,
                mimeType: result.fitted.mimeType,
                deliveredBytes: result.fitted.data.length,
                originalBytes: result.originalBytes,
                width: result.fitted.width,
                height: result.fitted.height,
                originalWidth: result.fitted.originalWidth,
                originalHeight: result.fitted.originalHeight,
                recompressed: result.fitted.recompressed,
              })
              break
            case "pages":
              reqLogger.info("tool_result", {
                path,
                totalPages: result.totalPages,
                pagesRendered: result.pagesRendered,
              })
              break
            case "text":
              reqLogger.info("tool_result", {
                path,
                textBytes: Buffer.byteLength(result.text, "utf8"),
                ...(result.lineWindow ?? {}),
              })
              break
          }
          return formatAssetReadResult(result)
        },
      )
    },
  )

  const writeMarkdownNoteRemedy = isToolEnabled("vault_write_note")
    ? "write notes with vault_write_note"
    : "ask the vault's owner to write it in Obsidian"

  registerTool(
    TOOL_NAMES.VAULT_WRITE_FILE,
    {
      title: "Write File",
      description: `Create a non-markdown file, or with overwrite: true replace one.

Example: vault_write_file({ path: "Boards/Roadmap.canvas", content: "{\\"nodes\\":[],\\"edges\\":[]}", overwrite: true })
Example: vault_write_file({ path: "attachments/chart.png", content: "<the PNG's bytes in base64>" })

When to use: Editing a canvas, a Base or a data file (.json, .csv, .svg, .txt, a script), or saving a small image or PDF, from a client without local file tools.${whenToolEnabledText("vault_read_file", " Read the current source first with vault_read_file (raw: true for a canvas), then write the whole file back with overwrite: true.")}${whenToolEnabledText("vault_write_note", " For .md notes use vault_write_note.")}

Behavior: For an image (${imageExtensions}) or a PDF, content is its bytes in standard base64; other files are text, saved as UTF-8. Each base64 character costs the calling model about one output token, so shrink a large image first.${whenToolEnabledText("vault_get_upload_link", " For a larger file, use vault_get_upload_link.")} An overwrite keeps no copy of the replaced file.

Errors:
- "file already exists" — set overwrite: true to replace it
- "not a file: … is a markdown note" — the path ends in .md; ${writeMarkdownNoteRemedy}
- "… is not valid base64" — send standard base64 with = padding
- "… is not a <format> file" — use the extension of the format it names
- "… is not a valid <format> file" — the bytes are damaged; send the original
- "… ends early" — send the whole file
- "cannot write file …: that path is not a file" — a folder or a broken symlink already has this name; choose another path
${PATH_SAFETY_ERROR_ENTRY}
- "concurrent write in progress" — a write to this file is in flight; re-read it and retry
${CONTENT_CONTROL_CHARACTER_ERROR_ENTRY}
- "invalid .canvas JSON" / "invalid JSON" / "invalid .base YAML" — fix what the message names
- "cannot overwrite …: it holds binary data" — a text write over a file that holds a NUL byte near its start; replace or remove it outside the server, or write to another path
${FILESYSTEM_ERROR_ENTRY}

Obsidian syntax: .canvas is JSON Canvas 1.0: nodes carry id, type (text, file, link or group), x, y, width and height, plus text, file, url or label; edges carry id, fromNode and toNode. .base is Obsidian Bases YAML (filters, formulas, properties, views).

Returns: "Wrote <path>"; for an image or PDF, "Wrote <path> (<bytes> bytes, SHA-256 <hex>)" to compare with the source.`,
      inputSchema: {
        path: z
          .string()
          .min(1)
          .describe(
            'Vault-relative path including the extension (e.g. "Boards/Roadmap.canvas"). Must NOT end in ".md", ".MD" or another casing of it. Parent folders are created as needed. Use the exact letter case.',
          ),
        content: z
          .string()
          .describe("The file's complete text; for an image or a PDF, its bytes in base64."),
        overwrite: z
          .boolean()
          .optional()
          .default(false)
          .describe("Allow replacing an existing file (default: false)."),
      },
    },
    async ({ path, content, overwrite }, reqLogger) => {
      reqLogger.info("tool_call", { path, overwrite })
      return safeHandler(
        reqLogger,
        () => {
          return assetOperations.writeAssetContent(
            { vaultPath, path, content, overwrite, windowsBindMount: config.windowsBindMount },
            reqLogger,
          )
        },
        (writeResult) => {
          reqLogger.info("tool_result", { outcome: "written" })
          return formatAssetWriteResult({ path, writeResult })
        },
      )
    },
  )

  registerTool(
    TOOL_NAMES.VAULT_GET_UPLOAD_LINK,
    {
      title: "Get Upload Link",
      description: `Get a one-time link that uploads a file's bytes straight to the vault, so a large image, PDF or other file never passes through the conversation.

Example: vault_get_upload_link({ path: "attachments/scan.pdf" })
Example: vault_get_upload_link({ path: "attachments/photo.jpg", overwrite: true })

When to use: The file is on a machine where you can run curl, and is more than a few KB, too large to send as base64${whenToolEnabledText("vault_write_file", " to vault_write_file")}.${whenToolEnabledText("vault_write_note", " For .md notes use vault_write_note.")}

Behavior: Prepare the file before asking: the link writes one file at path, once, within ${uploadLinks.limits.ttlMinutes} minutes, up to ${config.maxFileBytes} bytes for an image or a PDF and ${uploadLinks.limits.maxTextBytes} bytes for any other file. The upload gets the checks of a write: an image (${imageExtensions}) or a PDF must be the format its extension names and must not end early; any other file must be UTF-8 text, and a .canvas, .json or .base file must parse. A refused upload can be sent again; ${uploadLinks.limits.maxAttempts} refusals end the link, and a failure of the server's disk does not count. Once the file is written the link is used, even if curl's answer is lost${whenToolEnabledText("vault_list_files", ", so check with vault_list_files before asking for another")}.

Errors:
- "not a file: … is a markdown note" — the path ends in .md; ${writeMarkdownNoteRemedy}
${PATH_SAFETY_ERROR_ENTRY}
- "… upload links are already waiting to be used" — use one, or wait for one to expire
${FILESYSTEM_ERROR_ENTRY}

Returns: JSON with url, method (PUT), headers (the Authorization header the upload needs), expires_at, max_bytes, and command: a curl command to run after replacing <local file> with the file's path. curl prints the upload's answer: "Wrote <path>", with bytes and SHA-256 for an image or PDF, or the reason it was refused; after "file already exists", ask for a new link with overwrite: true.`,
      inputSchema: {
        path: z
          .string()
          .min(1)
          .describe(
            'Vault-relative path the upload writes, including the extension (e.g. "attachments/scan.pdf"). Must NOT end in ".md". Parent folders are created as needed. Use the exact letter case.',
          ),
        overwrite: z
          .boolean()
          .optional()
          .default(false)
          .describe("Allow the upload to replace an existing file (default: false)."),
      },
    },
    async ({ path, overwrite }, reqLogger) => {
      reqLogger.info("tool_call", { path, overwrite })
      return safeHandler(
        reqLogger,
        async () => uploadLinks.createLink({ path, overwrite, approvedBy }, reqLogger),
        (link) => {
          reqLogger.info("tool_result", { outcome: "link_created" })
          return formatUploadLink(link)
        },
      )
    },
  )

  // Under Obsidian Sync a delete never reads the "Deleted files" setting or
  // touches .trash/, so the text about that setting, the trash outcomes, and
  // the errors they produce is left out. Each entry text starts with a line
  // break because it joins a list mid-way, and is "" when left out.
  // vault_delete_note states the same outcomes for a note; the recovery
  // sentence differs because Sync keeps attachment versions for two weeks.
  const deleteFileText = config.obsidianSyncEnabled
    ? {
        opener: `Delete a non-markdown file for good. The vault's owner may recover it from Obsidian Sync's version history, which keeps attachment versions for two weeks.`,
        trashOutcomeEntries: "",
        trashMoveErrorEntries: "",
        trashConfigErrorEntry: "",
        returns: `Confirmation message — "Deleted <path>".`,
      }
    : {
        opener: `Delete a non-markdown file, moving it to the vault's .trash/ folder or removing it for good as the vault's Obsidian "Deleted files" setting directs.`,
        trashOutcomeEntries: `
- The "Deleted files" setting decides the outcome, which the caller can't choose or see in advance:
  - "Move to system trash" moves the file to \`.trash/\`. Files this server moved there are deleted after its retention period (TRASH_RETENTION_DAYS: 30 days by default, never when set to none).
  - "Move to Obsidian trash" moves the file to \`.trash/\` and keeps it forever.
  - "Permanently delete" removes the file for good.`,
        trashMoveErrorEntries: `
- "cannot move to trash … — ${TRASH_NAME_SUFFIX_LIMIT} collisions in .trash/" — .trash/ holds this name and ${TRASH_NAME_SUFFIX_LIMIT} numbered copies; ask the vault's owner to clear old copies, then retry
- "cannot move to trash …" without "${TRASH_NAME_SUFFIX_LIMIT} collisions" — the file stays put; ask the vault's owner to fix .trash/ (e.g. a plain file blocks a needed folder), then retry`,
        trashConfigErrorEntry: `
- "cannot read trash config from .obsidian/app.json" — ask the vault's owner to repair it, then retry`,
        returns: `Confirmation message naming the outcome — "Deleted <path>" for permanent removal, "Moved <path> to trash (<.trash/ path>)" when the file landed in .trash/.`,
      }
  const protectedPathsText = describeProtectedPaths({ config, whenToolEnabledText })
  const deleteMarkdownNoteRemedy = isToolEnabled("vault_delete_note")
    ? "delete a note with vault_delete_note, and ask the vault's owner to delete a .MD file in Obsidian"
    : "ask the vault's owner to delete it in Obsidian"
  const fileNotFoundRemedy = isToolEnabled("vault_list_files")
    ? "verify the path with vault_list_files"
    : "check the path's spelling and letter case"

  registerTool(
    TOOL_NAMES.VAULT_DELETE_FILE,
    {
      title: "Delete File",
      description: `${deleteFileText.opener}

Example: vault_delete_file({ path: "Scratch/draft.canvas" })
Example: vault_delete_file({ path: "attachments/old-screenshot.png", prune_empty_folders: true }) — also remove "attachments" if deleting the file empties it.

When to use: Removing a canvas, a Base, an image, a PDF or any other non-markdown file you no longer need.${whenToolEnabledText("vault_delete_note", "\nFor .md notes use vault_delete_note.")}${whenToolEnabledText("vault_write_file", "\nTo replace a text file's content, use vault_write_file with overwrite: true instead.")}

Behavior:${deleteFileText.trashOutcomeEntries}
- Links and embeds to the file from notes and canvases become broken${whenToolEnabledText("vault_get_backlinks", "; for a canvas, list them first with vault_get_backlinks")}. Protected paths are refused: ${protectedPathsText}.

Parameters:
- prune_empty_folders keeps a folder that holds any file, even a hidden .DS_Store. Pruning is best-effort: a folder that can't be removed never fails the call.

Errors:
- "cannot delete protected path" — the path sits under a protected folder; ask the vault's owner to delete the file in Obsidian
- "not a file: … is a markdown note" — the path ends in .md in any letter case; ${deleteMarkdownNoteRemedy}
${PATH_SAFETY_ERROR_ENTRY}
- "concurrent write in progress" — a write to this file is in flight; retry
- "file not found: …" — no file exists at that path (a folder is not a file); ${fileNotFoundRemedy}${deleteFileText.trashMoveErrorEntries}
- "cannot delete …" (other than a protected path) — the file stays put; ask the vault's owner to fix the cause (e.g. permissions), then retry
${FILESYSTEM_ERROR_ENTRY}; the file stays put${deleteFileText.trashConfigErrorEntry}${describeDailyNotesConfigErrorEntry(config)}

Returns: ${deleteFileText.returns} Notes how many empty folders were pruned when any were.`,
      inputSchema: {
        path: z
          .string()
          .min(1)
          .describe(
            'Vault-relative path of the file to delete, including its extension (e.g. "Boards/old.canvas"). Must NOT end in ".md", ".MD" or another casing of it. Use the exact letter case.',
          ),
        prune_empty_folders: z
          .boolean()
          .optional()
          .default(false)
          .describe(
            "When true, also remove parent folders the delete leaves empty. Default false.",
          ),
      },
    },
    async ({ path, prune_empty_folders: pruneEmptyFolders }, reqLogger) => {
      reqLogger.info("tool_call", { path, pruneEmptyFolders })
      return safeHandler(
        reqLogger,
        async () => {
          const deleteOptions = await resolveDeleteOptions({ config, vaultPath, search }, reqLogger)

          return vaultFs.deleteAsset(
            { vaultPath, path, pruneEmptyFolders, ...deleteOptions },
            reqLogger,
          )
        },
        ({ prunedFolderCount, trashLocation }) => {
          reqLogger.info("tool_result", {
            outcome: trashLocation ? "trashed" : "deleted",
            prunedFolderCount,
            ...(trashLocation ? { trashLocation } : {}),
          })
          return formatDeleteResult({ path, prunedFolderCount, trashLocation })
        },
      )
    },
  )

  const moveNoteRouting = whenToolEnabledText(
    "vault_move_note",
    " For .md notes use vault_move_note.",
  )
  // Only an upload link lets a client place an image or PDF over the text-write
  // limit, so the move refuses to give such a file another kind only while links
  // are served.
  const uploadLinksServed = isToolEnabled(TOOL_NAMES.VAULT_GET_UPLOAD_LINK)
  const imageOrPdfKindErrorEntry = uploadLinksServed
    ? `\n- "cannot move … keeps an image or PDF extension" — old_path is an image or PDF over ${uploadLinks.limits.maxTextBytes} bytes and new_path does not end in an image or PDF extension; keep an image or PDF extension, or ask the vault's owner to rename it in Obsidian.`
    : ""
  const moveMarkdownNoteRemedy = isToolEnabled("vault_move_note")
    ? "move a note with vault_move_note, and ask the vault's owner to move a .MD file in Obsidian"
    : "ask the vault's owner to move it in Obsidian"

  registerTool(
    TOOL_NAMES.VAULT_MOVE_FILE,
    {
      title: "Move File",
      description: `Move or rename a non-markdown file and rewrite every link to it across the vault, like Obsidian's rename: [[wikilinks]], ![[embeds]], [markdown](links.png), wikilinks in properties, and Canvas text-card links and file cards showing the file.

Example: vault_move_file({ old_path: "Inbox/IMG_4821.jpg", new_path: "reference/travel/kyoto-station.jpg" })
Example: vault_move_file({ old_path: "Scratch/board.canvas", new_path: "Boards/Roadmap.canvas", prune_empty_folders: true })
Example: vault_move_file({ old_path: "Assets/Photo.PNG", new_path: "Assets/photo.png" }) — case-only rename of the file name.

When to use: Renaming or moving an image, PDF, canvas, Base or other file while every note that links it keeps working.${moveNoteRouting}

Parameters:
- prune_empty_folders keeps a folder that holds any file, even a hidden .DS_Store.

Behavior:
- A link is rewritten only when leaving it would break it or keep the old letter case after a rename, so a bare ![[photo.png]] that stays unambiguous after a folder move is left alone.
- The moved file's own content is never edited: a moved canvas's own text-card links and self file card stay as they were.
- Protected paths can be neither moved nor moved into: ${protectedPathsText}.
- Another writer (Obsidian Sync, Obsidian, a shell) can change a file while the move runs; the last action wins.

Errors:
- "destination exists: …" — this tool never overwrites; pick a free new_path.
- "file not found: …" — old_path names no file (a folder is not a file); ${fileNotFoundRemedy}.
- "source and destination are the same path" — pass a different new_path.
- "cannot move protected path …" / "cannot move into protected path …" — pick a new_path outside the protected folder, or leave the file where it is.${describeDailyNotesConfigErrorEntry(config)}
- "not a file: … is a markdown note" — a path ends in .md in any letter case; ${moveMarkdownNoteRemedy}.
- "cannot move symlinked file …" — the file is a symlink whose target is relative to its folder; rename it in place, or ask the vault's owner to move it.${imageOrPdfKindErrorEntry}
${FOLDER_LETTER_CASE_ERROR_ENTRY}
${PATH_SAFETY_ERROR_ENTRY}
- "concurrent write in progress" — a write is in flight; retry the move.
- "move aborted: could not read …" / "move aborted: could not rewrite …" — names the linking note or canvas; nothing was written. A read failure (the file vanished, or a canvas's JSON does not parse): retry, then ask the vault's owner to fix that file. A rewrite failure says how to fix that note.
- "move aborted: could not write to …" / "move aborted: could not rename to …" — the file could not be read or new_path could not be created; retry once, then ask the vault's owner to check the file, the folder and the disk.${describeLetterCaseSyncErrorEntry(config)}
- "move incomplete: …" — the move failed partway; no data is lost, and the message names what failed and the next step.
${FILESYSTEM_ERROR_ENTRY}; nothing was written.
- "[SqliteError]: …" — the index failed, nothing was written; the message says what to do.

Obsidian syntax: Link rewrites keep each link's form — embed marker (!), heading anchor (#…), alias (|…) and link text; a link without the extension keeps that spelling while it still reaches the file.

Returns: JSON with moved_to (the file's new vault-relative path), links_updated (count of link occurrences rewritten), updated_notes (sorted paths of the notes and Canvas files edited), and pruned_empty_folders (count of empty parent folders removed; 0 unless prune_empty_folders is true).`,
      inputSchema: {
        old_path: z
          .string()
          .min(1)
          .describe(
            'Current vault-relative path of the file, with its extension (e.g. "Inbox/photo.jpg"). Must NOT end in ".md" in any letter case. Use the exact letter case.',
          ),
        new_path: z
          .string()
          .min(1)
          .describe(
            'Destination vault-relative path with its extension (e.g. "reference/photo.jpg"). Must NOT end in ".md" in any letter case; parent folders are created as needed. Use the exact letter case of existing folders.',
          ),
        prune_empty_folders: z
          .boolean()
          .optional()
          .default(false)
          .describe("When true, also remove parent folders the move leaves empty. Default false."),
      },
    },
    async (
      { old_path: oldPath, new_path: newPath, prune_empty_folders: pruneEmptyFolders },
      reqLogger,
    ) => {
      reqLogger.info("tool_call", { oldPath, newPath, pruneEmptyFolders })
      return safeHandler(
        reqLogger,
        async () => {
          // Canonicalize before the index lookup so an aliased input (e.g.
          // "A/../photo.png") still finds its backlinks; absolute or escaping
          // input throws here, before the vault is listed. moveFile
          // canonicalizes the paths as sent itself, so its refusals quote them
          // as the caller wrote them.
          const canonicalOldPath = resolveVaultRelativePath({ vaultPath, notePath: oldPath })
          const canonicalNewPath = resolveVaultRelativePath({ vaultPath, notePath: newPath })

          return mover.runUnlessLetterCaseRenameOverlaps(
            { vaultPath, oldPath: canonicalOldPath, newPath: canonicalNewPath },
            async () => {
              const moveInputs = await readMoveInputs(
                { vaultPath, search, config, canonicalOldPath },
                reqLogger,
              )
              return mover.moveFile(
                {
                  vaultPath,
                  oldPath,
                  newPath,
                  ...moveInputs,
                  pruneEmptyFolders,
                  ...(uploadLinksServed && { maxTextBytes: uploadLinks.limits.maxTextBytes }),
                },
                reqLogger,
              )
            },
          )
        },
        (result) => {
          reqLogger.info("tool_result", {
            outcome: "moved",
            linksUpdated: result.links_updated,
            prunedFolderCount: result.pruned_empty_folders,
          })
          return JSON.stringify(result)
        },
      )
    },
  )

  registerTool(
    TOOL_NAMES.VAULT_LIST_FILES,
    {
      title: "List Files",
      description: `List non-markdown files in the vault or a folder — images, canvases, PDFs, data files — with per-file byte sizes and per-extension counts.

Example: vault_list_files({})
Example: vault_list_files({ folder: "attachments" })
Example: vault_list_files({ extensions: [".png", ".jpg"], limit: 20 })
Example: vault_list_files({ folder: "attachments", glob: "Pasted image *.png" })

When to use: discovering what files exist${whenToolEnabledText("vault_read_file", " before reading them with vault_read_file")}.${listFilesContrastSentence}${whenToolEnabledText("vault_get_outgoing_links", " For the files one specific note links to, prefer vault_get_outgoing_links.")}

Parameters:
- glob matches each file's path inside folder (its vault-relative path when folder is omitted), case-sensitively. * stays within one folder level and ** spans any depth.

Behavior: A visible folder containing no files — or one that doesn't exist, or a path that names a file — returns an empty listing, not an error. Use the folder's exact letter case; a different case can find nothing. Hidden (dot-prefixed) files and folders, .obsidian/ among them, never appear.

Errors:
- "absolute path blocked" / "path traversal blocked" / "hidden path blocked" — the folder is absolute, escapes the vault, names the vault root itself (e.g. "."), or is hidden like ".obsidian"; use a vault-relative folder outside hidden folders, and omit folder to list the whole vault.
${GLOB_TIMEOUT_ERROR_ENTRY}
${LISTING_FILESYSTEM_ERROR_ENTRY}.

Returns: JSON with files (array of { path, extension, bytes }, sorted by path; extension is "(none)" for a file without one), extension_counts (counts keyed by extension, e.g. { ".png": 3 }, over the full filtered set), total (full filtered count), and truncated (true when total exceeds limit).${whenToolEnabledText(
        "vault_read_file",
        `\n\nReadable types: vault_read_file reads images (${imageExtensions}), .canvas, .pdf, and any UTF-8 text file.`,
      )}`,
      inputSchema: {
        folder: z
          .string()
          .min(1)
          .optional()
          .describe(
            'Folder path to search recursively (e.g. "attachments" or "Projects/media"). Omit to list the whole vault.',
          ),
        extensions: z
          .array(z.string().min(1))
          .min(1)
          .optional()
          .describe(
            'Only include these extensions, case-insensitive, leading dot optional (e.g. [".png", "jpg"]).',
          ),
        glob: z
          .string()
          .min(1)
          .max(MAX_GLOB_LENGTH)
          .optional()
          .describe('Glob pattern for file paths (e.g. "**/*diagram*").'),
        limit: z
          .number()
          .int()
          .min(1)
          .optional()
          .default(50)
          .describe("Max entries returned (default 50)."),
      },
    },
    async ({ folder, extensions, glob, limit }, reqLogger) => {
      reqLogger.info("tool_call", { folder, extensions, glob, limit })
      return safeHandler(
        reqLogger,
        async () => {
          const listing = await assetOperations.buildAssetListing(
            { vaultPath, folder, extensions, glob, limit },
            reqLogger,
          )
          return {
            files: listing.assets,
            extension_counts: listing.extensionCounts,
            total: listing.total,
            truncated: listing.truncated,
          }
        },
        (result) => {
          reqLogger.info("tool_result", {
            total: result.total,
            returned: result.files.length,
          })
          return JSON.stringify(result)
        },
      )
    },
  )
}

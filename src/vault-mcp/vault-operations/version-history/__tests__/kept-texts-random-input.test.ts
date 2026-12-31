import * as fc from "fast-check"
import { expect, it } from "vitest"
import { logger } from "../../../../logger.js"
import { createTestHistory } from "./helpers/create-test-history.js"
import { createVariedText } from "./helpers/create-varied-text.js"

const BYTE_ORDER_MARK = Buffer.from([0xef, 0xbb, 0xbf])

/** One edit: some bytes at a place in the file are replaced with others. */
const editArbitrary = fc.record({
  /** Where the edit starts, as a share of the file's length. */
  position: fc.double({ min: 0, max: 1, noNaN: true }),
  removedBytes: fc.oneof(
    { weight: 5, arbitrary: fc.nat(200) },
    // A rewrite of most of the file, after which a difference saves nothing
    { weight: 1, arbitrary: fc.integer({ min: 100_000, max: 3_000_000 }) },
  ),
  // Any bytes, so many edits leave a note that is not UTF-8
  insertedBytes: fc.oneof(
    fc.uint8Array({ maxLength: 300 }),
    fc.constantFrom("\r\n", "\n", "é", "#tag").map((text) => new Uint8Array(Buffer.from(text))),
  ),
})

const startArbitrary = fc
  .record({
    lineCount: fc.constantFrom(0, 1, 200, 5_000, 30_000),
    lineBreak: fc.constantFrom("\n", "\r\n"),
    startsWithByteOrderMark: fc.boolean(),
  })
  .map(({ lineCount, lineBreak, startsWithByteOrderMark }) => {
    const text = Buffer.from(createVariedText(lineCount).replaceAll("\n", lineBreak))
    return startsWithByteOrderMark ? Buffer.concat([BYTE_ORDER_MARK, text]) : text
  })

it("reads back every version of a note byte for byte, whatever the edits", async () => {
  await fc.assert(
    fc.asyncProperty(
      startArbitrary,
      fc.array(editArbitrary, { minLength: 1, maxLength: 12 }),
      async (startBytes, edits) => {
        const { history, save, writeOutside } = await createTestHistory()
        await writeOutside("Plan.md", startBytes)
        // Each edit starts from the bytes the one before it left
        const savedBytes: Buffer[] = [startBytes]

        for (const { position, removedBytes, insertedBytes } of edits) {
          const currentBytes = savedBytes.at(-1) ?? startBytes
          const editStart = Math.floor(currentBytes.length * position)
          const editedBytes = Buffer.concat([
            currentBytes.subarray(0, editStart),
            insertedBytes,
            currentBytes.subarray(editStart + removedBytes),
          ])
          await save("Plan.md", editedBytes)
          // A save that changes nothing leaves no version
          if (!editedBytes.equals(currentBytes)) savedBytes.push(editedBytes)
        }

        const versions = history.listVersions("Plan.md", logger).toReversed()
        const readBytes = versions.map(({ earlierText, operation }) => {
          if (!earlierText) return null
          const { operationId } = operation
          return history.readText({ operationId, textId: earlierText.textId }, logger)
        })
        // The last bytes are in the file, not in a version
        expect(readBytes).toEqual(savedBytes.slice(0, -1))
      },
    ),
    { numRuns: 40 },
  )
}, 60_000)

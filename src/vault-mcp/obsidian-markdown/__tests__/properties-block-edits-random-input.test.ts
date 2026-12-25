import * as fc from "fast-check"
import { describe, expect, it } from "vitest"
import { parseNote, serializePropertiesBlock } from "../frontmatter.js"
import { mergePropertiesIntoBlock } from "../properties-block-edits.js"
import { fixedRuns } from "./helpers/random-markdown.js"
import { noteProperties } from "./helpers/random-properties.js"

/** The properties a merge should leave: the updates over the current ones,
 *  without the properties an update sets to null. */
const applyUpdates = (
  current: Readonly<Record<string, unknown>>,
  updates: Readonly<Record<string, unknown>>,
): Record<string, unknown> => {
  const kept = Object.entries(current).filter(([name]) => !Object.hasOwn(updates, name))
  const written = Object.entries(updates).filter(([, value]) => value !== null)
  return Object.fromEntries([...kept, ...written])
}

/** Current properties and an update of them. Some of the updated names are taken
 *  from the current properties, since random names alone would rarely match. */
const mergeCase = fc.tuple(noteProperties, noteProperties).chain(([current, newProperties]) => {
  return fc
    .tuple(fc.subarray(Object.keys(current)), fc.boolean())
    .map(([changedNames, removes]) => {
      const newValues = Object.values(newProperties)
      const changes = changedNames.map((name, nameIndex): [string, unknown] => {
        return [name, removes ? null : (newValues[nameIndex] ?? null)]
      })
      return { current, updates: { ...newProperties, ...Object.fromEntries(changes) } }
    })
})

describe("mergePropertiesIntoBlock on random properties", () => {
  it("writes a block that reads back as the current properties with the updates applied", async () => {
    await fc.assert(
      fc.property(mergeCase, ({ current, updates }) => {
        const merged = mergePropertiesIntoBlock({
          textBeforeBody: serializePropertiesBlock(current),
          updates,
        })

        expect(parseNote(merged)).toEqual({ data: applyUpdates(current, updates), content: "" })
      }),
      fixedRuns(300),
    )
  })
})

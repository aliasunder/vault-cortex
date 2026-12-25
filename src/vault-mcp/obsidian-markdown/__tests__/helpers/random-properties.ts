/** Random property names and values for the write-then-read tests of a note's
 *  properties block, weighted toward text that YAML reads as something else. */

import * as fc from "fast-check"

const YAML_PIECES = [
  "a",
  "word",
  " ",
  "\n",
  "\t",
  ": ",
  ":",
  " #",
  "#",
  "- ",
  "---",
  "...",
  "'",
  '"',
  "\\",
  "[",
  "]",
  "{",
  "}",
  "&",
  "*",
  "!",
  "|",
  ">",
  "%",
  "@",
  "`",
  ",",
  "?",
  "~",
  "null",
  "true",
  "007",
  "1.0",
  "0x1F",
  "1e3",
  "2026-01-02",
  "=",
  "<<",
  "[[Note]]",
  "é",
  "👩‍💻",
  "\u00a0",
] as const

/** Text with no spaces or line breaks at its end, because what a text of several
 *  lines ends in depends on the lines below it. */
const propertyText = fc
  .oneof(
    {
      weight: 4,
      arbitrary: fc
        .array(fc.constantFrom(...YAML_PIECES), { maxLength: 6 })
        .map((pieces) => pieces.join("")),
    },
    { weight: 1, arbitrary: fc.string({ unit: "grapheme" }) },
  )
  .map((text) => text.replace(/[ \t\n]+$/, ""))

const propertyName = propertyText.filter((name) => name !== "")

/** A value as a client can send it in JSON. */
const propertyValue: fc.Arbitrary<unknown> = fc.letrec<{ value: unknown }>((tie) => ({
  value: fc.oneof(
    { maxDepth: 3, depthSize: "small" },
    { weight: 5, arbitrary: propertyText },
    fc.integer(),
    fc.double({ noNaN: true, noDefaultInfinity: true }),
    fc.boolean(),
    fc.constant(null),
    fc.array(tie("value"), { maxLength: 3 }),
    fc.dictionary(propertyName, tie("value"), { maxKeys: 3, noNullPrototype: true }),
  ),
})).value

/** A note's properties, with at least one property. */
export const noteProperties = fc.dictionary(propertyName, propertyValue, {
  minKeys: 1,
  maxKeys: 5,
  noNullPrototype: true,
})

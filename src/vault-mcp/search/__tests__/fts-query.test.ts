import {
  CHILD_DEADLINE_MS,
  runScriptInChild,
} from "../../../__tests__/helpers/run-script-in-child.js"
import { describe, it, expect } from "vitest"
import { sanitizeFtsNearQuery, sanitizeFtsQuery, sanitizeFtsQueryAnyTerm } from "../fts-query.js"

/** A quadratic scan of a word this long runs for minutes; a linear one takes
 *  milliseconds. */
const LONG_WORD_LENGTH = 1_000_000

describe("sanitizeFtsQuery", () => {
  const scenarios = [
    {
      name: "multi-word: unquoted terms joined with spaces",
      input: "burnout boundaries",
      expected: "burnout boundaries",
    },
    {
      name: "single word: passthrough unquoted for stemming",
      input: "single",
      expected: "single",
    },
    {
      name: "quoted phrase: preserved",
      input: '"machine learning"',
      expected: '"machine learning"',
    },
    {
      name: "phrase + unquoted term",
      input: '"machine learning" kubernetes',
      expected: '"machine learning" kubernetes',
    },
    {
      name: "FTS5 specials stripped, reserved words dropped",
      input: 'test "quoted" AND (grouped)',
      expected: '"quoted" test grouped',
    },
    {
      name: "wildcard stripped",
      input: "burn*",
      expected: "burn",
    },
    {
      name: "all reserved words: empty result",
      input: "AND OR NOT",
      expected: '""',
    },
    {
      name: "uppercase NEAR kept as a term",
      input: "meeting NEAR fence",
      expected: "meeting NEAR fence",
    },
    {
      name: "NEAR group syntax loses its parentheses and comma, leaving terms",
      input: "NEAR(alpha beta, 2)",
      expected: "NEAR alpha beta 2",
    },
    {
      name: "lowercase and mixed-case reserved words kept as terms",
      input: "meeting and notes Or fence near Not",
      expected: "meeting and notes Or fence near Not",
    },
    {
      name: "lowercase near stays a search term",
      input: "near miss",
      expected: "near miss",
    },
    {
      name: "uppercase reserved word inside a quoted phrase kept as a term",
      input: '"rock AND roll"',
      expected: '"rock AND roll"',
    },
    {
      name: "empty string: empty result",
      input: "",
      expected: '""',
    },
    {
      name: "caret and colon stripped",
      input: "field:value ^boost",
      expected: "field value boost",
    },
    {
      name: "hyphenated compound → quoted phrase",
      input: "vault-cortex",
      expected: '"vault cortex"',
    },
    {
      name: "multi-hyphen compound → quoted phrase",
      input: "self-hosted-app",
      expected: '"self hosted app"',
    },
    {
      name: "hyphenated + bare terms",
      input: "vault-cortex search",
      expected: '"vault cortex" search',
    },
    {
      name: "multiple hyphenated terms",
      input: "vault-cortex self-hosted",
      expected: '"vault cortex" "self hosted"',
    },
    {
      name: "leading hyphen stripped",
      input: "-excluded term",
      expected: "excluded term",
    },
    {
      name: "colon inside a quoted phrase separates words instead of joining them",
      input: '"standup at 10:30"',
      expected: '"standup at 10 30"',
    },
    {
      name: "hyphen inside quoted phrase preserved",
      input: '"vault-cortex"',
      expected: '"vault-cortex"',
    },
    {
      name: "mixed: quoted phrase + hyphenated + bare",
      input: 'search "exact-match" vault-cortex',
      expected: '"exact-match" "vault cortex" search',
    },
    {
      name: "dotted domain → quoted phrase",
      input: "mcpservers.org",
      expected: '"mcpservers org"',
    },
    {
      name: "dotted domain + bare terms (live failure 2026-06-09)",
      input: "mcpservers.org submission email",
      expected: '"mcpservers org" submission email',
    },
    {
      name: "dotted filename → quoted phrase",
      input: "server.json",
      expected: '"server json"',
    },
    {
      name: "slash path → quoted phrase",
      input: "deploy/local",
      expected: '"deploy local"',
    },
    {
      name: "email address → quoted phrase",
      input: "user@example.com",
      expected: '"user example com"',
    },
    {
      name: "comma-joined terms → quoted phrase",
      input: "foo,bar",
      expected: '"foo bar"',
    },
    {
      name: "apostrophe contraction → quoted phrase",
      input: "don't",
      expected: '"don t"',
    },
    {
      name: "mixed dot + hyphen compound → quoted phrase",
      input: "vault-cortex.test",
      expected: '"vault cortex test"',
    },
    {
      name: "word-edge punctuation stripped, term left bare",
      input: "email. really?!",
      expected: "email really",
    },
    {
      name: "punctuation-only input: empty result",
      input: "?!.,",
      expected: '""',
    },
    {
      name: "metachar adjoining compound: not a joiner",
      input: "vault-cortex: search",
      expected: '"vault cortex" search',
    },
    {
      name: "underscore is a bareword character, term left bare",
      input: "snake_case_name",
      expected: "snake_case_name",
    },
    {
      name: "non-ASCII term left bare",
      input: "café",
      expected: "café",
    },
    {
      name: "dot inside quoted phrase preserved",
      input: '"mcpservers.org"',
      expected: '"mcpservers.org"',
    },
    {
      name: "control characters become word breaks",
      input: `alpha${String.fromCharCode(0x01)}beta${String.fromCharCode(0x7f)}`,
      expected: "alpha beta",
    },
    {
      name: "NUL inside a quoted phrase becomes a space",
      input: `"alpha${String.fromCharCode(0x00)}beta"`,
      expected: '"alpha beta"',
    },
  ]

  it.each(scenarios)("$name", ({ input, expected }) => {
    const result = sanitizeFtsQuery(input)
    expect(result).toBe(expected)
  })

  // The joiners are all ASCII punctuation except underscore, which FTS5 reads
  // as part of a word, and the six FTS5 metacharacters below
  const compoundJoiners = [..."!#$%&'+,-./;<=>?@[\\]`{|}~"]

  it.each(compoundJoiners)("%s between two words joins them into one phrase", (joiner) => {
    expect(sanitizeFtsQuery(`alpha${joiner}beta`)).toBe('"alpha beta"')
  })

  const fts5Metacharacters = [...'"*^():']

  it.each(fts5Metacharacters)(
    "%s between two words splits them into bare terms",
    (metacharacter) => {
      expect(sanitizeFtsQuery(`alpha${metacharacter}beta`)).toBe("alpha beta")
    },
  )

  it(
    "sanitizes a million-character word within a child deadline",
    () => {
      const ftsQueryUrl = new URL("../fts-query.ts", import.meta.url).href
      const output = runScriptInChild(
        `
      import { sanitizeFtsQuery } from ${JSON.stringify(ftsQueryUrl)};
      const query = 'a'.repeat(${LONG_WORD_LENGTH});
      process.stdout.write(String(sanitizeFtsQuery(query) === query));
    `,
      )

      expect(output).toBe("true")
    },
    CHILD_DEADLINE_MS + 5_000,
  )
})

describe("sanitizeFtsQueryAnyTerm", () => {
  const scenarios = [
    {
      name: "multi-word: content terms joined with OR, stopword dropped",
      input: "opinions on testing",
      expected: "opinions OR testing",
    },
    {
      name: "prepositions, auxiliaries and pronouns dropped",
      input: "power from sunlight that we could have had",
      expected: "power OR sunlight",
    },
    {
      name: "compound → quoted phrase, OR-joined with bare term",
      input: "vault-cortex testing",
      expected: '"vault cortex" OR testing',
    },
    {
      name: "single word: passthrough with no operator",
      input: "testing",
      expected: "testing",
    },
    {
      name: "all reserved words: empty result",
      input: "AND OR NOT",
      expected: '""',
    },
    {
      name: "empty string: empty result",
      input: "",
      expected: '""',
    },
    {
      name: "quoted phrase preserved, stray hyphen stripped, OR-joined",
      input: '"opinions on testing" -beta',
      expected: '"opinions on testing" OR beta',
    },
    {
      name: "reserved word dropped from mixed input, remainder OR-joined",
      input: '"testing" AND notes',
      expected: '"testing" OR notes',
    },
    {
      name: "lowercase near kept as a term, OR-joined",
      input: "near miss",
      expected: "near OR miss",
    },
    {
      name: "all stopwords: empty result — nothing can anchor a rescue",
      input: "what do I do about it",
      expected: '""',
    },
    {
      name: "stopword inside a quoted phrase is kept — phrases are deliberate",
      input: '"on call" rotations',
      expected: '"on call" OR rotations',
    },
  ]

  it.each(scenarios)("$name", ({ input, expected }) => {
    const result = sanitizeFtsQueryAnyTerm(input)
    expect(result).toBe(expected)
  })
})

describe("sanitizeFtsNearQuery", () => {
  it.each([
    {
      label: "groups bare terms, kept unquoted for stemming, in one NEAR group",
      input: "declination motor stall",
      expected: "NEAR(declination motor stall, 30)",
    },
    {
      label: "keeps a punctuated compound as a phrase inside the group",
      input: "OBS-4417 stall",
      expected: 'NEAR("OBS 4417" stall, 30)',
    },
    {
      label: "matches nothing for a query with no terms",
      input: "AND OR NOT",
      expected: '""',
    },
  ])("$label", ({ input, expected }) => {
    expect(sanitizeFtsNearQuery(input, 30)).toBe(expected)
  })
})

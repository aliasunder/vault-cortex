/** The message JSON.parse throws for `malformedJson`. Its wording varies by
 *  engine version, so tests read it from the engine. */
export const jsonParseFailureMessage = (malformedJson: string): string => {
  try {
    JSON.parse(malformedJson)
  } catch (error) {
    if (error instanceof SyntaxError) return error.message
  }
  throw new Error("expected JSON.parse to reject the malformed input")
}

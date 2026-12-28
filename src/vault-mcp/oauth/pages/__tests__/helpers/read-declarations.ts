/** Matches a rule of a page's style, capturing its selector and its declarations. */
const STYLE_RULE_PATTERN = /^ {2}([^{]+)\{([^}]*)\}$/gm

/** Every declaration of a page's style whose property `propertyPattern` matches, each
 *  after its rule's selector, in page order. */
export const readDeclarations = (html: string, propertyPattern: RegExp): string[] => {
  return [...html.matchAll(STYLE_RULE_PATTERN)].flatMap(([, selector, declarations = ""]) => {
    return declarations
      .split(";")
      .filter((declaration) => propertyPattern.test(declaration))
      .map((declaration) => `${selector} ${declaration}`)
  })
}

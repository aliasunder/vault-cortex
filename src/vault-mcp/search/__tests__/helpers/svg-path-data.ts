/** One path element with a coloured fill and no text. */
const PATH_ELEMENT = '<path d="M0 0 L10 10" fill="#f0f6fc"/>'

/** At least `bytes` of path data that adds no text to the SVG. */
export const svgPathData = (bytes: number): string => {
  return PATH_ELEMENT.repeat(Math.ceil(bytes / PATH_ELEMENT.length))
}

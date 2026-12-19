/** A one-pixel PNG in base64; its last 12 bytes are the IEND chunk. */
export const ONE_PIXEL_PNG_BASE64 =
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR4nGNgYGD4DwABBAEAwS2OUAAAAABJRU5ErkJggg=="

/** The smallest PDF the write checks accept: a header, a catalog and a final
 *  %%EOF, in latin1. */
export const MINIMAL_PDF_TEXT =
  "%PDF-1.4\n1 0 obj << /Type /Catalog >> endobj\ntrailer << /Root 1 0 R >>\n%%EOF\n"

/** A one-pixel PNG in base64; its last 12 bytes are the IEND chunk. */
export const ONE_PIXEL_PNG_BASE64 =
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg=="

/** A GIF whose screen descriptor is followed by 0x99, a byte that starts no
 *  GIF block, so the write checks refuse it as malformed rather than cut. */
export const MALFORMED_GIF_BYTES = Buffer.concat([
  Buffer.from("GIF89a", "latin1"),
  Buffer.from([0x01, 0x00, 0x01, 0x00, 0x00, 0x00, 0x00, 0x99]),
])

/** The smallest PDF the write checks accept: a header, a catalog and a final
 *  %%EOF, in latin1. */
export const MINIMAL_PDF_TEXT =
  "%PDF-1.4\n1 0 obj << /Type /Catalog >> endobj\ntrailer << /Root 1 0 R >>\n%%EOF\n"

import { createHash } from "node:crypto"

/** The hex SHA-256 the link store keys an upload code by. */
export const uploadCodeHash = (code: string): string => {
  return createHash("sha256").update(code).digest("hex")
}

/** The ID the link store logs an upload code under: the first 12 characters
 *  of the code's hash. */
export const uploadLinkId = (code: string): string => uploadCodeHash(code).slice(0, 12)

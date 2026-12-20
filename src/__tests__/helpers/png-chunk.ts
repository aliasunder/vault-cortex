import { crc32 } from "node:zlib"

/** One PNG chunk: its length, its four-letter type, its data and their CRC-32, as the PNG
 *  format lays them out. */
export const buildPngChunk = (chunkType: string, chunkData: Buffer): Buffer => {
  const lengthField = Buffer.alloc(4)
  lengthField.writeUInt32BE(chunkData.length)
  const typeAndData = Buffer.concat([Buffer.from(chunkType, "ascii"), chunkData])
  const checksumField = Buffer.alloc(4)
  checksumField.writeUInt32BE(crc32(typeAndData))
  return Buffer.concat([lengthField, typeAndData, checksumField])
}

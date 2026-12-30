/** Records hidden entries and links without following links or normalizing their names. */

import { dockerOrThrow, runLabelArgs } from "../../docker/docker-harness.js"

const RECORD_SCRIPT = `
  const fs = require("node:fs")
  const { createHash } = require("node:crypto")
  const records = {}
  const entryType = (stat) => {
    if (stat.isDirectory()) return "directory"
    if (stat.isSymbolicLink()) return "link"
    return "file"
  }
  const visit = (relativeBytes) => {
    const pathBytes = Buffer.concat([Buffer.from("/vault/"), relativeBytes])
    const stat = fs.lstatSync(pathBytes, { bigint: true })
    const type = entryType(stat)
    const hash = stat.isFile() ? createHash("sha256").update(fs.readFileSync(pathBytes)).digest("hex") : "-"
    const target = stat.isSymbolicLink() ? fs.readlinkSync(pathBytes, { encoding: "buffer" }) : undefined
    const targetText = target ? JSON.stringify(target.toString("utf8")) + " base64=" + target.toString("base64") : "-"
    records[relativeBytes.toString("base64")] = type + " sha256=" + hash + " size=" + stat.size +
      " mode=" + (stat.mode & 0o7777n).toString(8) + " owner=" + stat.uid + ":" + stat.gid +
      " mtimeNs=" + stat.mtimeNs + " target=" + targetText
    if (stat.isDirectory()) {
      for (const name of fs.readdirSync(pathBytes, { encoding: "buffer" })) {
        const child = relativeBytes.equals(Buffer.from(".")) ? name : Buffer.concat([relativeBytes, Buffer.from("/"), name])
        visit(child)
      }
    }
  }
  visit(Buffer.from("."))
  console.log(JSON.stringify(records))
`

const readableRecordEntry = ([path, record]: [string, unknown]): [string, string] => {
  if (typeof record !== "string") throw new Error("malformed vault entry")
  const bytes = Buffer.from(path, "base64")
  const decoded = bytes.toString("utf8")
  // Invalid UTF-8 names retain their exact bytes instead of collapsing to replacement characters.
  const key = Buffer.from(decoded).equals(bytes) ? decoded : `\u0000base64:${path}`
  return [key, record]
}

export const readVaultRecord = async ({
  image,
  volume,
  name,
}: {
  image: string
  volume: string
  name: string
}): Promise<Record<string, string>> => {
  const output = await dockerOrThrow([
    "run",
    "--rm",
    "--pull=never",
    "--name",
    name,
    ...runLabelArgs(),
    "--user",
    "0",
    "--entrypoint",
    "node",
    "-v",
    `${volume}:/vault:ro`,
    image,
    "-e",
    RECORD_SCRIPT,
  ])
  const encoded: unknown = JSON.parse(output)

  if (typeof encoded !== "object" || encoded === null) throw new Error("malformed vault record")
  return Object.fromEntries(Object.entries(encoded).map(readableRecordEntry))
}

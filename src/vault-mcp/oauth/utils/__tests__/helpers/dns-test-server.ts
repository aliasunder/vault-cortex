/** A small DNS server on this machine, so the real resolver can be tested
 *  against names that have addresses, have none, don't exist or never answer. */

import { createSocket } from "node:dgram"
import type { RemoteInfo } from "node:dgram"
import { onTestFinished } from "vitest"

type AddressQuestion = "A" | "AAAA"

/** - A list of addresses answers the question. IPv6 addresses are written with
 *    all eight groups.
 *  - `silent` never answers.
 *  - A question left out is answered with no addresses. */
type NameAnswers = { [Question in AddressQuestion]?: ReadonlyArray<string> | "silent" }

const QUESTION_BY_TYPE: ReadonlyMap<number, AddressQuestion> = new Map([
  [1, "A"],
  [28, "AAAA"],
])
const HEADER_BYTES = 12
const NO_SUCH_NAME = 3

const readQuestion = (query: Buffer): { name: string; type: number; end: number } => {
  const labels: string[] = []
  // Walks the name's labels, each one a length byte and its text, up to the
  // zero byte that ends them.
  let offset = HEADER_BYTES
  while (query.readUInt8(offset) !== 0) {
    const labelEnd = offset + 1 + query.readUInt8(offset)
    labels.push(query.toString("ascii", offset + 1, labelEnd))
    offset = labelEnd
  }
  return { name: labels.join("."), type: query.readUInt16BE(offset + 1), end: offset + 5 }
}

const addressToBytes = (address: string): Buffer => {
  if (!address.includes(":")) return Buffer.from(address.split(".").map(Number))
  return Buffer.from(
    address.split(":").flatMap((group) => {
      const value = Number.parseInt(group, 16)
      return [value >> 8, value & 0xff]
    }),
  )
}

const buildReply = ({
  query,
  questionEnd,
  type,
  addresses,
  responseCode,
}: {
  query: Buffer
  questionEnd: number
  type: number
  addresses: ReadonlyArray<string>
  responseCode: number
}): Buffer => {
  const header = Buffer.alloc(HEADER_BYTES)
  query.copy(header, 0, 0, 2)
  // A reply to a recursive query, with recursion available.
  header.writeUInt16BE(0x8180 | responseCode, 2)
  header.writeUInt16BE(1, 4)
  header.writeUInt16BE(addresses.length, 6)
  const records = addresses.map((address) => {
    const addressBytes = addressToBytes(address)
    const record = Buffer.alloc(HEADER_BYTES)
    // Points back to the name in the question.
    record.writeUInt16BE(0xc00c, 0)
    record.writeUInt16BE(type, 2)
    record.writeUInt16BE(1, 4)
    record.writeUInt16BE(addressBytes.length, 10)
    return Buffer.concat([record, addressBytes])
  })
  return Buffer.concat([header, query.subarray(HEADER_BYTES, questionEnd), ...records])
}

export const startDnsServer = async (
  answersByName: Readonly<Record<string, NameAnswers>>,
): Promise<{
  /** The form `Resolver.setServers` takes name servers in. */
  address: string
  /** Every question asked so far, such as `A app.test`. */
  questions: ReadonlyArray<string>
}> => {
  const socket = createSocket("udp4")
  const questions: string[] = []

  const answer = (query: Buffer, sender: RemoteInfo): void => {
    const { name, type, end } = readQuestion(query)
    const question = QUESTION_BY_TYPE.get(type)

    if (!question) throw new Error(`unexpected question type ${type}`)
    questions.push(`${question} ${name}`)
    const nameAnswers = answersByName[name]
    const addresses = nameAnswers?.[question] ?? []

    if (addresses === "silent") return
    const reply = buildReply({
      query,
      questionEnd: end,
      type,
      addresses,
      responseCode: nameAnswers ? 0 : NO_SUCH_NAME,
    })
    socket.send(reply, sender.port, sender.address)
  }
  socket.on("message", answer)
  await new Promise<void>((resolve) => socket.bind(0, "127.0.0.1", resolve))
  onTestFinished(() => new Promise<void>((resolve) => socket.close(() => resolve())))
  return { address: `127.0.0.1:${socket.address().port}`, questions }
}

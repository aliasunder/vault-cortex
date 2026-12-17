/** An https server on this machine whose certificate this process trusts. */

import { execFile } from "node:child_process"
import { mkdtemp, readFile, rm } from "node:fs/promises"
import type { RequestListener } from "node:http"
import { createServer } from "node:https"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { getCACertificates, setDefaultCACertificates } from "node:tls"
import { promisify } from "node:util"
import { onTestFinished } from "vitest"

const execFileAsync = promisify(execFile)

/** Makes a one-day certificate for a name. The key is created per test, so none
 *  is ever committed. */
const createCertificate = async (
  hostname: string,
): Promise<{ key: string; certificate: string }> => {
  const directory = await mkdtemp(join(tmpdir(), "https-test-server-"))
  onTestFinished(() => rm(directory, { recursive: true, force: true }))
  const keyPath = join(directory, "key.pem")
  const certificatePath = join(directory, "certificate.pem")
  await execFileAsync("openssl", [
    ...["req", "-x509", "-nodes", "-days", "1"],
    ...["-newkey", "ec", "-pkeyopt", "ec_paramgen_curve:prime256v1"],
    ...["-subj", `/CN=${hostname}`, "-addext", `subjectAltName=DNS:${hostname}`],
    ...["-keyout", keyPath, "-out", certificatePath],
  ])
  return {
    key: await readFile(keyPath, "utf8"),
    certificate: await readFile(certificatePath, "utf8"),
  }
}

export const startHttpsServer = async ({
  hostname,
  listenAddress = "127.0.0.1",
  handle,
}: {
  /** The name on the certificate. */
  hostname: string
  listenAddress?: string
  handle: RequestListener
}): Promise<{ port: number; countConnections: () => number }> => {
  const { key, certificate } = await createCertificate(hostname)
  const trustedBefore = getCACertificates("default")
  setDefaultCACertificates([...trustedBefore, certificate])
  onTestFinished(() => setDefaultCACertificates(trustedBefore))

  const server = createServer({ key, cert: certificate }, handle)
  // Counts TCP connections, so one that fails before TLS still shows.
  let connectionCount = 0
  server.on("connection", () => {
    connectionCount += 1
  })
  await new Promise<void>((resolve) => server.listen(0, listenAddress, resolve))
  onTestFinished(
    () =>
      new Promise<void>((resolve) => {
        server.close(() => resolve())
        server.closeAllConnections()
      }),
  )
  const serverAddress = server.address()

  if (!serverAddress || typeof serverAddress === "string") {
    throw new Error("expected a TCP address from a listening server")
  }
  return { port: serverAddress.port, countConnections: () => connectionCount }
}

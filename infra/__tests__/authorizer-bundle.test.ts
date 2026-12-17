import { execFile } from "node:child_process"
import { mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { createServer } from "node:http"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { pathToFileURL } from "node:url"
import { promisify } from "node:util"
import { expect, it, onTestFinished } from "vitest"

import { bundleAuthorizer } from "../authorizer-bundle.js"

/** A stand-in for AWS that answers the bundle's one call, the token read. */
const startParameterStore = async (parameterValue: string): Promise<string> => {
  const server = createServer((_request, response) => {
    response.setHeader("Content-Type", "application/x-amz-json-1.1")
    response.end(JSON.stringify({ Parameter: { Value: parameterValue } }))
  })
  onTestFinished(() => {
    server.closeAllConnections()
    server.close()
  })
  await new Promise<void>((resolveListening) => {
    server.listen(0, "127.0.0.1", () => resolveListening())
  })
  const address = server.address()

  if (!address || typeof address === "string") throw new Error("the server has no port")
  return `http://127.0.0.1:${address.port}`
}

/** Runs in a Node process of its own, as Lambda runs the bundle: prints what
 *  the handler answers to a right and a wrong token. */
const ASK_HANDLER_SCRIPT = `
  const { handler } = await import(process.env.BUNDLE_URL)
  const ask = (authorization) =>
    handler({ rawPath: "/mcp", headers: { authorization }, requestContext: {} })
  const answers = [await ask("Bearer fake-server-token"), await ask("Bearer another-token")]
  console.log(JSON.stringify(answers))
`

// esbuild bundles code that Node can still refuse to load, such as a CommonJS
// package that calls require. The deploy would then break every protected route.
it("loads in Node and accepts the server token alone", async () => {
  const bundleDirectory = mkdtempSync(join(tmpdir(), "vault-cortex-authorizer-bundle-"))
  onTestFinished(() => rmSync(bundleDirectory, { recursive: true, force: true }))
  // index.ts ships the bundle under this name.
  const bundlePath = join(bundleDirectory, "bundle.mjs")
  writeFileSync(bundlePath, await bundleAuthorizer())

  const { stdout } = await promisify(execFile)(
    process.execPath,
    ["--input-type=module", "--eval", ASK_HANDLER_SCRIPT],
    {
      env: {
        BUNDLE_URL: pathToFileURL(bundlePath).href,
        AWS_ENDPOINT_URL_SSM: await startParameterStore("fake-server-token"),
        AWS_REGION: "us-east-1",
        AWS_ACCESS_KEY_ID: "fake-key-id",
        AWS_SECRET_ACCESS_KEY: "fake-secret",
        MCP_AUTH_TOKEN_PARAMETER: "VaultCortexServerToken:1",
        PUBLIC_URL: "https://mcp.example.com",
      },
    },
  )
  // The handler logs each answer above the script's own line.
  const answers = stdout.trimEnd().split("\n").at(-1)

  expect(answers).toBe('[{"isAuthorized":true},{"isAuthorized":false}]')
})

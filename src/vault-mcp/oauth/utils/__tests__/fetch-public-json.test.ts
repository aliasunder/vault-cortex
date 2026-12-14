import type { RequestListener } from "node:http"
import { networkInterfaces } from "node:os"
import { setTimeout } from "node:timers/promises"
import { describe, expect, it } from "vitest"
import { fetchPublicJson } from "../fetch-public-json.js"
import { startDnsServer } from "./helpers/dns-test-server.js"
import { startHttpsServer } from "./helpers/https-test-server.js"

const APP_HOST = "app.test"
const DOCUMENT = { client_id: "https://app.test/client.json", client_name: "App" }

const sendDocument: RequestListener = (_req, res) => {
  res.setHeader("content-type", "application/json")
  res.end(JSON.stringify(DOCUMENT))
}

/** Stands in for the address rule, so a test can reach a server on this
 *  machine. */
const allowEveryAddress = (): boolean => true

/** Serves `handle` at https://app.test and returns what a download from it
 *  needs, with a name server that points the name at this machine. */
const startApp = async (handle: RequestListener) => {
  const server = await startHttpsServer({ hostname: APP_HOST, handle })
  const dnsServer = await startDnsServer({ [APP_HOST]: { A: ["127.0.0.1"] } })
  return {
    server,
    dnsServer,
    url: new URL(`https://${APP_HOST}:${server.port}/client.json`),
    dnsServers: [dnsServer.address],
  }
}

const downloadFromApp = async (handle: RequestListener) => {
  const { url, dnsServers } = await startApp(handle)
  return fetchPublicJson({ url, dnsServers, isAllowedAddress: allowEveryAddress })
}

const hasIpv6Loopback = Object.values(networkInterfaces())
  .flat()
  .some((networkInterface) => networkInterface?.address === "::1")

describe("fetchPublicJson", () => {
  it("loads a JSON document", async () => {
    expect(await downloadFromApp(sendDocument)).toEqual({ status: "loaded", json: DOCUMENT })
  })

  it("sends a plain GET that names neither the server nor the person", async () => {
    const { server, url, dnsServers } = await startApp((req, res) => {
      res.setHeader("content-type", "application/json")
      res.end(JSON.stringify({ method: req.method, path: req.url, headers: req.headers }))
    })

    const result = await fetchPublicJson({ url, dnsServers, isAllowedAddress: allowEveryAddress })

    expect(result).toEqual({
      status: "loaded",
      json: {
        method: "GET",
        path: "/client.json",
        headers: {
          host: `${APP_HOST}:${server.port}`,
          accept: "application/json",
          connection: "close",
        },
      },
    })
  })

  it("loads a document whose type is a more specific JSON type", async () => {
    const result = await downloadFromApp((_req, res) => {
      res.setHeader("content-type", "application/client-metadata+json; charset=utf-8")
      res.end(JSON.stringify(DOCUMENT))
    })

    expect(result).toEqual({ status: "loaded", json: DOCUMENT })
  })

  describe("addresses", () => {
    it("refuses a name that leads to a private address, without connecting", async () => {
      const { server, url, dnsServers } = await startApp(sendDocument)

      const result = await fetchPublicJson({ url, dnsServers })

      expect(result).toEqual({
        status: "failed",
        reason: "private_address",
        detail: "127.0.0.1",
      })
      expect(server.countConnections()).toBe(0)
    })

    it("refuses a name that lists a private address after public ones", async () => {
      const dnsServer = await startDnsServer({
        [APP_HOST]: { A: ["8.8.8.8", "8.8.4.4", "10.0.0.7"] },
      })

      const result = await fetchPublicJson({
        url: new URL(`https://${APP_HOST}/client.json`),
        dnsServers: [dnsServer.address],
      })

      expect(result).toEqual({ status: "failed", reason: "private_address", detail: "10.0.0.7" })
    })

    it("refuses a name whose IPv6 address is private, its IPv4 one being public", async () => {
      const dnsServer = await startDnsServer({
        [APP_HOST]: { A: ["8.8.8.8"], AAAA: ["fd00:0:0:0:0:0:0:1"] },
      })

      const result = await fetchPublicJson({
        url: new URL(`https://${APP_HOST}/client.json`),
        dnsServers: [dnsServer.address],
      })

      expect(result).toEqual({ status: "failed", reason: "private_address", detail: "fd00::1" })
    })

    it("looks the name up once and connects to the address it checked", async () => {
      const { server, dnsServer, url, dnsServers } = await startApp(sendDocument)
      const checkedAddresses: string[] = []

      const result = await fetchPublicJson({
        url,
        dnsServers,
        isAllowedAddress: (address) => {
          checkedAddresses.push(address)
          return true
        },
      })

      expect(result).toEqual({ status: "loaded", json: DOCUMENT })
      expect(checkedAddresses).toEqual(["127.0.0.1"])
      expect(server.countConnections()).toBe(1)
      expect(dnsServer.questions.toSorted()).toEqual([`A ${APP_HOST}`, `AAAA ${APP_HOST}`])
    })

    it.each([
      { url: "https://127.0.0.1/client.json", host: "127.0.0.1" },
      { url: "https://2130706433/client.json", host: "127.0.0.1" },
      { url: "https://[::1]/client.json", host: "[::1]" },
      { url: "https://8.8.8.8/client.json", host: "8.8.8.8" },
    ])("refuses $url, whose host needs no lookup", async ({ url, host }) => {
      const result = await fetchPublicJson({
        url: new URL(url),
        isAllowedAddress: allowEveryAddress,
      })

      expect(result).toEqual({ status: "failed", reason: "host_is_ip_address", detail: host })
    })

    it.skipIf(!hasIpv6Loopback)("loads from a name that has only an IPv6 address", async () => {
      const server = await startHttpsServer({
        hostname: APP_HOST,
        listenAddress: "::1",
        handle: sendDocument,
      })
      const dnsServer = await startDnsServer({ [APP_HOST]: { AAAA: ["0:0:0:0:0:0:0:1"] } })

      const result = await fetchPublicJson({
        url: new URL(`https://${APP_HOST}:${server.port}/client.json`),
        dnsServers: [dnsServer.address],
        isAllowedAddress: allowEveryAddress,
      })

      expect(result).toEqual({ status: "loaded", json: DOCUMENT })
    })

    it("loads from the second address of a name when nothing listens at the first", async () => {
      const server = await startHttpsServer({ hostname: APP_HOST, handle: sendDocument })
      const dnsServer = await startDnsServer({ [APP_HOST]: { A: ["127.0.0.2", "127.0.0.1"] } })

      const result = await fetchPublicJson({
        url: new URL(`https://${APP_HOST}:${server.port}/client.json`),
        dnsServers: [dnsServer.address],
        isAllowedAddress: allowEveryAddress,
      })

      expect(result).toEqual({ status: "loaded", json: DOCUMENT })
    })

    it("loads from a name whose IPv6 lookup never answers", async () => {
      const server = await startHttpsServer({ hostname: APP_HOST, handle: sendDocument })
      const dnsServer = await startDnsServer({ [APP_HOST]: { A: ["127.0.0.1"], AAAA: "silent" } })

      const result = await fetchPublicJson({
        url: new URL(`https://${APP_HOST}:${server.port}/client.json`),
        dnsServers: [dnsServer.address],
        isAllowedAddress: allowEveryAddress,
      })

      expect(result).toEqual({ status: "loaded", json: DOCUMENT })
    })

    it("fails for a name that exists and has no address", async () => {
      const dnsServer = await startDnsServer({ [APP_HOST]: {} })

      const result = await fetchPublicJson({
        url: new URL(`https://${APP_HOST}/client.json`),
        dnsServers: [dnsServer.address],
      })

      expect(result).toEqual({
        status: "failed",
        reason: "no_address_found",
        detail: "ENODATA, ENODATA",
      })
    })

    it("fails for a name that does not exist", async () => {
      const dnsServer = await startDnsServer({})

      const result = await fetchPublicJson({
        url: new URL("https://missing.test/client.json"),
        dnsServers: [dnsServer.address],
      })

      expect(result).toEqual({
        status: "failed",
        reason: "no_address_found",
        detail: "ENOTFOUND, ENOTFOUND",
      })
    })
  })

  describe("answers it refuses", () => {
    it.each([301, 302, 307, 308])("does not follow a %i redirect", async (status) => {
      const { server, url, dnsServers } = await startApp((req, res) => {
        if (req.url === "/moved.json") {
          sendDocument(req, res)
          return
        }
        res.writeHead(status, { location: "/moved.json", "content-type": "application/json" })
        res.end(JSON.stringify(DOCUMENT))
      })

      const result = await fetchPublicJson({ url, dnsServers, isAllowedAddress: allowEveryAddress })

      expect(result).toEqual({
        status: "failed",
        reason: "unexpected_status",
        detail: String(status),
      })
      expect(server.countConnections()).toBe(1)
    })

    it.each([201, 204, 404, 500])("refuses a %i answer", async (status) => {
      const result = await downloadFromApp((_req, res) => {
        res.writeHead(status, { "content-type": "application/json" })
        res.end(status === 204 ? undefined : JSON.stringify(DOCUMENT))
      })

      expect(result).toEqual({
        status: "failed",
        reason: "unexpected_status",
        detail: String(status),
      })
    })

    it.each([
      { label: "HTML", contentType: "text/html" },
      { label: "text/json", contentType: "text/json" },
      { label: "a type that only contains json", contentType: "application/jsonp" },
      { label: "a malformed type", contentType: "json" },
    ])("refuses $label", async ({ contentType }) => {
      const result = await downloadFromApp((_req, res) => {
        res.setHeader("content-type", contentType)
        res.end(JSON.stringify(DOCUMENT))
      })

      expect(result).toEqual({
        status: "failed",
        reason: "not_json",
        detail: `content-type ${contentType}`,
      })
    })

    it("refuses an answer that names no type", async () => {
      const result = await downloadFromApp((_req, res) => {
        res.end(JSON.stringify(DOCUMENT))
      })

      expect(result).toEqual({
        status: "failed",
        reason: "not_json",
        detail: "content-type (none)",
      })
    })

    it.each([
      { label: "another status", status: 404, contentType: "application/json" },
      { label: "another type", status: 200, contentType: "text/html" },
    ])(
      "closes the connection of an answer with $label, whose body never ends",
      async ({ status, contentType }) => {
        // Well under the 5 seconds after which the deadline closes it anyway.
        const CLOSES_WITHIN_MS = 3000
        const connectionClosed = Promise.withResolvers<string>()
        const result = await downloadFromApp((_req, res) => {
          res.on("close", () => connectionClosed.resolve("closed"))
          res.writeHead(status, { "content-type": contentType })
          res.write("{")
        })
        const connection = await Promise.race([
          connectionClosed.promise,
          setTimeout(CLOSES_WITHIN_MS, "still open"),
        ])

        expect({ result: result.status, connection }).toEqual({
          result: "failed",
          connection: "closed",
        })
      },
    )

    it("refuses a body that is not JSON", async () => {
      const result = await downloadFromApp((_req, res) => {
        res.setHeader("content-type", "application/json")
        res.end("<html>")
      })

      expect(result).toEqual({
        status: "failed",
        reason: "not_json",
        detail: `[SyntaxError]: Unexpected token '<', "<html>" is not valid JSON`,
      })
    })

    it("loads a body of 5,120 bytes", async () => {
      const longestText = "x".repeat(5120 - '""'.length)
      const result = await downloadFromApp((_req, res) => {
        res.setHeader("content-type", "application/json")
        res.end(JSON.stringify(longestText))
      })

      expect(result).toEqual({ status: "loaded", json: longestText })
    })

    it("refuses a body of 5,121 bytes", async () => {
      const result = await downloadFromApp((_req, res) => {
        res.setHeader("content-type", "application/json")
        res.end(JSON.stringify("x".repeat(5121 - '""'.length)))
      })

      expect(result).toEqual({
        status: "failed",
        reason: "too_large",
        detail: "over 5120 bytes",
      })
    })

    it("stops reading a body that never ends", async () => {
      const connectionClosed = Promise.withResolvers<string>()
      const result = await downloadFromApp((_req, res) => {
        res.setHeader("content-type", "application/json")
        const sendMore = setInterval(() => res.write("x".repeat(1024)), 1)
        res.on("close", () => {
          clearInterval(sendMore)
          connectionClosed.resolve("closed")
        })
      })

      expect(result).toEqual({
        status: "failed",
        reason: "too_large",
        detail: "over 5120 bytes",
      })
      expect(await connectionClosed.promise).toBe("closed")
    })

    it("refuses a certificate made out to another name", async () => {
      const server = await startHttpsServer({ hostname: "other.test", handle: sendDocument })
      const dnsServer = await startDnsServer({ [APP_HOST]: { A: ["127.0.0.1"] } })

      const result = await fetchPublicJson({
        url: new URL(`https://${APP_HOST}:${server.port}/client.json`),
        dnsServers: [dnsServer.address],
        isAllowedAddress: allowEveryAddress,
      })

      expect(result).toEqual({
        status: "failed",
        reason: "connection_failed",
        detail: "ERR_TLS_CERT_ALTNAME_INVALID",
      })
    })

    it("refuses a switch to another protocol", async () => {
      const result = await downloadFromApp((req) => {
        req.socket.end(
          "HTTP/1.1 101 Switching Protocols\r\nupgrade: x\r\nconnection: upgrade\r\n\r\n",
        )
      })

      expect(result).toEqual({
        status: "failed",
        reason: "connection_failed",
        detail: "[Error]: The connection closed before an answer",
      })
    })

    it("fails when the connection drops in the middle of the body", async () => {
      const result = await downloadFromApp((req, res) => {
        res.writeHead(200, { "content-type": "application/json", "content-length": "100" })
        res.write('{"client_id":', () => req.socket.destroy())
      })

      expect(result).toEqual({
        status: "failed",
        reason: "connection_failed",
        detail: "ECONNRESET",
      })
    })

    it("fails when nothing listens at the address", async () => {
      const { server, dnsServers } = await startApp(sendDocument)
      // Port 1 is reserved and unused, unlike one a closed server just freed.
      const result = await fetchPublicJson({
        url: new URL(`https://${APP_HOST}:1/client.json`),
        dnsServers,
        isAllowedAddress: allowEveryAddress,
      })

      expect(result).toEqual({
        status: "failed",
        reason: "connection_failed",
        detail: "ECONNREFUSED",
      })
      expect(server.countConnections()).toBe(0)
    })
  })

  describe("slow sites", () => {
    const SLOW_TEST_TIMEOUT_MS = 15_000

    it(
      "gives up after 5 seconds on a body that stalls",
      async () => {
        const { url, dnsServers } = await startApp((_req, res) => {
          res.setHeader("content-type", "application/json")
          res.write('{"client_id":')
        })
        const startedAt = performance.now()
        const result = await fetchPublicJson({
          url,
          dnsServers,
          isAllowedAddress: allowEveryAddress,
        })
        const elapsedMs = performance.now() - startedAt

        expect(result).toEqual({ status: "failed", reason: "timed_out", detail: "download" })
        expect(Math.round(elapsedMs / 1000)).toBe(5)
      },
      SLOW_TEST_TIMEOUT_MS,
    )

    it(
      "gives up after 5 seconds when several name servers are silent",
      async () => {
        const silentServers = await Promise.all(
          [1, 2, 3].map(() => startDnsServer({ [APP_HOST]: { A: "silent", AAAA: "silent" } })),
        )
        const startedAt = performance.now()
        const result = await fetchPublicJson({
          url: new URL(`https://${APP_HOST}/client.json`),
          dnsServers: silentServers.map(({ address }) => address),
        })
        const elapsedMs = performance.now() - startedAt

        expect(result).toEqual({ status: "failed", reason: "timed_out", detail: "name lookup" })
        expect(Math.round(elapsedMs / 1000)).toBe(5)
      },
      SLOW_TEST_TIMEOUT_MS,
    )

    it("loads a good name while five others wait for an answer that never comes", async () => {
      const server = await startHttpsServer({ hostname: APP_HOST, handle: sendDocument })
      const slowNames = [1, 2, 3, 4, 5].map((number) => `slow${number}.test`)
      const silentAnswers = { A: "silent", AAAA: "silent" } as const
      const dnsServer = await startDnsServer({
        [APP_HOST]: { A: ["127.0.0.1"] },
        ...Object.fromEntries(slowNames.map((name) => [name, silentAnswers])),
      })
      const dnsServers = [dnsServer.address]
      const slowDownloads = slowNames.map((name) => {
        return fetchPublicJson({ url: new URL(`https://${name}/client.json`), dnsServers })
      })

      const firstToFinish = await Promise.race([
        ...slowDownloads,
        fetchPublicJson({
          url: new URL(`https://${APP_HOST}:${server.port}/client.json`),
          dnsServers,
          isAllowedAddress: allowEveryAddress,
        }),
      ])

      expect(firstToFinish).toEqual({ status: "loaded", json: DOCUMENT })
      expect(await Promise.all(slowDownloads)).toEqual(
        slowNames.map(() => ({
          status: "failed",
          reason: "no_address_found",
          detail: "ETIMEOUT, ETIMEOUT",
        })),
      )
    })
  })
})

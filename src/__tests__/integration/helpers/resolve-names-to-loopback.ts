import { Resolver } from "node:dns/promises"

// server-oauth-integration.test.ts preloads this file into a test server. Every
// name the server's resolver looks up then leads to this machine, as a name
// that an attacker points at a private address would.
Object.assign(Resolver.prototype, {
  resolve4: async () => ["127.0.0.1"],
  resolve6: async () => [],
})

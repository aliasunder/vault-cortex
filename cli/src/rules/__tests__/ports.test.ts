import { describe, expect, it } from "vitest"

import type { PublishedPort } from "../../adapters/docker.js"
import {
  buildPortsInUse,
  decidePort,
  findConflictingContainer,
  isValidPort,
  ownContainerHoldsPort,
  portsOfOtherContainers,
  suggestFreePort,
  withoutBrackets,
} from "../ports.js"

describe("isValidPort", () => {
  it.each([
    { label: "the lowest port", value: "1" },
    { label: "the highest port", value: "65535" },
    { label: "the default port", value: "8000" },
  ])("accepts $label", ({ value }) => {
    expect(isValidPort(value)).toBe(true)
  })

  it.each([
    { label: "zero", value: "0" },
    { label: "a number above 65535", value: "65536" },
    { label: "exponent notation", value: "1e4" },
    { label: "a hex number", value: "0x1F40" },
    { label: "a signed number", value: "+9000" },
    { label: "an empty value", value: "" },
    { label: "a leading zero", value: "08000" },
  ])("rejects $label", ({ value }) => {
    expect(isValidPort(value)).toBe(false)
  })
})

describe("suggestFreePort", () => {
  it("suggests the default port while no container publishes it", () => {
    expect(suggestFreePort(new Map([[9000, "other-app"]]))).toBe("8000")
  })

  it("counts past a wide range of consecutive taken ports without overflowing the stack", () => {
    // One container can publish a whole host-port range, and 50,000 taken ports
    // overflow the stack of a search that recurses once per port.
    const takenPorts = Array.from({ length: 50_000 }, (_, offset) => {
      return {
        hostPort: 8000 + offset,
        containerName: "ranged",
        hostAddress: "",
        protocol: "tcp",
        running: true,
      }
    })

    expect(suggestFreePort(buildPortsInUse(takenPorts))).toBe("58000")
  })

  it("suggests no port when containers publish every port from the default to 65535", () => {
    const takenPorts = Array.from({ length: 65535 - 8000 + 1 }, (_, offset) => {
      return {
        hostPort: 8000 + offset,
        containerName: "ranged",
        hostAddress: "",
        protocol: "tcp",
        running: true,
      }
    })

    expect(suggestFreePort(buildPortsInUse(takenPorts))).toBeUndefined()
  })
})

describe("portsOfOtherContainers", () => {
  it("leaves out the install's own ports", () => {
    const portsInUse = portsOfOtherContainers(
      [
        {
          hostPort: 8000,
          containerName: "vault-cortex",
          hostAddress: "",
          protocol: "tcp",
          running: true,
        },
        {
          hostPort: 9100,
          containerName: "other-app",
          hostAddress: "",
          protocol: "tcp",
          running: true,
        },
      ],
      "vault-cortex",
    )

    expect(portsInUse).toEqual(new Map([[9100, "other-app"]]))
  })

  it.each([
    { label: "after", containerNames: ["vault-cortex", "stopped-test"] },
    { label: "before", containerNames: ["stopped-test", "vault-cortex"] },
  ])(
    "keeps a port another container also publishes, listed $label the install's own",
    ({ containerNames }) => {
      const publishedPorts = containerNames.map((containerName) => {
        return { hostPort: 8000, containerName, hostAddress: "", protocol: "tcp", running: true }
      })

      expect(portsOfOtherContainers(publishedPorts, "vault-cortex")).toEqual(
        new Map([[8000, "stopped-test"]]),
      )
    },
  )
})

describe("decidePort", () => {
  const portsInUse = new Map([
    [8000, "other-app"],
    [9100, "work"],
  ])

  it("uses a free --port as the PORT setting", () => {
    expect(decidePort({ request: { kind: "flag", port: "9200" }, portsInUse })).toEqual({
      kind: "use",
      settings: { PORT: "9200" },
    })
  })

  it("reports a --port another container publishes as taken, naming that container", () => {
    expect(decidePort({ request: { kind: "flag", port: "9100" }, portsInUse })).toEqual({
      kind: "taken",
      port: "9100",
      containerName: "work",
    })
  })

  it("keeps the default port without a PORT setting while it is free", () => {
    expect(decidePort({ request: { kind: "default" }, portsInUse: new Map() })).toEqual({
      kind: "use",
      settings: {},
    })
  })

  it("reports the default port as taken when another container publishes it", () => {
    expect(decidePort({ request: { kind: "default" }, portsInUse })).toEqual({
      kind: "taken",
      port: "8000",
      containerName: "other-app",
    })
  })

  it("asks for an unknown port even when the default is free", () => {
    expect(decidePort({ request: { kind: "unknown" }, portsInUse: new Map() })).toEqual({
      kind: "ask",
    })
  })
})

/** A running container publishing TCP port 8000 on this address, unless the test says otherwise. */
const published = (overrides: Partial<PublishedPort>): PublishedPort => {
  return {
    hostPort: 8000,
    containerName: "other-app",
    hostAddress: "",
    protocol: "tcp",
    running: true,
    ...overrides,
  }
}

describe("findConflictingContainer", () => {
  it.each([
    { label: "the same address", hostAddress: "127.0.0.1", bindAddress: "127.0.0.1" },
    {
      label: "every address against a loopback install",
      hostAddress: "",
      bindAddress: "127.0.0.1",
    },
    {
      label: "a loopback holder against an every-address install",
      hostAddress: "127.0.0.1",
      bindAddress: "",
    },
    {
      label: "every IPv4 address against an IPv4 install",
      hostAddress: "0.0.0.0",
      bindAddress: "127.0.0.1",
    },
    {
      label: "every IPv6 address against an IPv6 install",
      hostAddress: "::",
      bindAddress: "[::1]",
    },
    { label: "an IPv6 holder printed without brackets", hostAddress: "::1", bindAddress: "[::1]" },
    {
      label: "an IPv4 holder against an every-IPv4-address install",
      hostAddress: "127.0.0.1",
      bindAddress: "0.0.0.0",
    },
  ])("names a running TCP holder on $label", ({ hostAddress, bindAddress }) => {
    expect(
      findConflictingContainer({
        publishedPorts: [published({ hostAddress })],
        instanceName: "vault-cortex",
        port: 8000,
        bindAddress,
      }),
    ).toBe("other-app")
  })

  it.each([
    {
      label: "a different specific address",
      holder: published({ hostAddress: "192.168.1.5" }),
      bindAddress: "127.0.0.1",
    },
    {
      label: "every IPv6 address against an IPv4 install",
      holder: published({ hostAddress: "::" }),
      bindAddress: "127.0.0.1",
    },
    {
      label: "an IPv4 holder against an every-IPv6-address install",
      holder: published({ hostAddress: "127.0.0.1" }),
      bindAddress: "::",
    },
    {
      label: "every IPv4 address against an every-IPv6-address install",
      holder: published({ hostAddress: "0.0.0.0" }),
      bindAddress: "::",
    },
    {
      label: "a UDP publication",
      holder: published({ protocol: "udp" }),
      bindAddress: "127.0.0.1",
    },
    {
      label: "a stopped container",
      holder: published({ running: false }),
      bindAddress: "127.0.0.1",
    },
    { label: "another port", holder: published({ hostPort: 8001 }), bindAddress: "127.0.0.1" },
    {
      label: "the install's own container",
      holder: published({ containerName: "vault-cortex" }),
      bindAddress: "127.0.0.1",
    },
  ])("finds no conflict for $label", ({ holder, bindAddress }) => {
    expect(
      findConflictingContainer({
        publishedPorts: [holder],
        instanceName: "vault-cortex",
        port: 8000,
        bindAddress,
      }),
    ).toBeUndefined()
  })
})

describe("ownContainerHoldsPort", () => {
  it("is true when the install's running container publishes the port", () => {
    expect(
      ownContainerHoldsPort({
        publishedPorts: [published({ containerName: "vault-cortex" })],
        instanceName: "vault-cortex",
        port: 8000,
      }),
    ).toBe(true)
  })

  it.each([
    {
      label: "it is stopped",
      holder: published({ containerName: "vault-cortex", running: false }),
    },
    {
      label: "it publishes another port",
      holder: published({ containerName: "vault-cortex", hostPort: 8001 }),
    },
    { label: "another container publishes it", holder: published({}) },
  ])("is false when $label", ({ holder }) => {
    expect(
      ownContainerHoldsPort({ publishedPorts: [holder], instanceName: "vault-cortex", port: 8000 }),
    ).toBe(false)
  })
})

describe("withoutBrackets", () => {
  it("strips the brackets BIND_ADDRESS puts around an IPv6 address", () => {
    expect(withoutBrackets("[::1]")).toBe("::1")
  })

  it("leaves an IPv4 address and an empty address alone", () => {
    expect([withoutBrackets("127.0.0.1"), withoutBrackets("")]).toEqual(["127.0.0.1", ""])
  })
})

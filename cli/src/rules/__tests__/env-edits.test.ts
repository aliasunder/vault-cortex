import { describe, expect, it } from "vitest"

import {
  applyInstanceIdentity,
  applyEnvValues,
  applyPickedSettings,
  stripQuotedEnvValues,
  withPublicUrlOverride,
} from "../env-edits.js"

describe("stripQuotedEnvValues", () => {
  it.each([
    { label: "spaces", indent: "  " },
    { label: "a tab", indent: "\t" },
  ])("strips the quotes on a line with $label before it, and keeps the indent", ({ indent }) => {
    expect(stripQuotedEnvValues(`${indent}VAULT_NAME="My Vault"\n`)).toBe(
      `${indent}VAULT_NAME=My Vault\n`,
    )
  })

  it("strips the quotes and the space before them, which docker run would pass on", () => {
    expect(stripQuotedEnvValues('VAULT_NAME= "My Vault"\n')).toBe("VAULT_NAME=My Vault\n")
  })

  it("returns text with no quoted value unchanged", () => {
    const envContent = "MCP_AUTH_TOKEN=abc\nVAULT_NAME=My Vault\n"

    expect(stripQuotedEnvValues(envContent)).toBe(envContent)
  })

  it("takes the double quotes off a value", () => {
    expect(stripQuotedEnvValues('MCP_AUTH_TOKEN=abc\nVAULT_NAME="My Vault"\n')).toBe(
      "MCP_AUTH_TOKEN=abc\nVAULT_NAME=My Vault\n",
    )
  })

  it("takes the single quotes off a value", () => {
    expect(stripQuotedEnvValues("MCP_AUTH_TOKEN=abc\nVAULT_NAME='My Vault'\n")).toBe(
      "MCP_AUTH_TOKEN=abc\nVAULT_NAME=My Vault\n",
    )
  })

  it("unquotes every quoted value in one pass", () => {
    expect(
      stripQuotedEnvValues('VAULT_NAME="My Vault"\nSYNC_EXCLUDED_FOLDERS="Folder A,Folder B"\n'),
    ).toBe("VAULT_NAME=My Vault\nSYNC_EXCLUDED_FOLDERS=Folder A,Folder B\n")
  })

  it("keeps comments and unquoted values as they are", () => {
    expect(
      stripQuotedEnvValues(
        '# Comment\nMCP_AUTH_TOKEN=abc\nVAULT_NAME="My Vault"\nPORT=8000\n# Footer\n',
      ),
    ).toBe("# Comment\nMCP_AUTH_TOKEN=abc\nVAULT_NAME=My Vault\nPORT=8000\n# Footer\n")
  })

  it("leaves a value whose quotes do not match", () => {
    const envContent = "VAULT_NAME=\"My Vault'\n"

    expect(stripQuotedEnvValues(envContent)).toBe(envContent)
  })

  it("keeps inner quotes of the other kind", () => {
    expect(stripQuotedEnvValues("VAULT_NAME=\"My 'Cool' Vault\"\n")).toBe(
      "VAULT_NAME=My 'Cool' Vault\n",
    )
  })
})

describe("applyEnvValues", () => {
  it("writes the new value on every line that sets the variable, taking off the spaces before it", () => {
    expect(applyEnvValues("A=1\n\n  TZ=UTC\n\tTZ=UTC\nTZ=UTC\n", { TZ: "Europe/Paris" })).toBe(
      "A=1\n\nTZ=Europe/Paris\nTZ=Europe/Paris\nTZ=Europe/Paris\n",
    )
  })

  it("refuses a value with a line break, so each setting stays on one line", () => {
    expect(() =>
      applyEnvValues("MEMORY_DIR=About Me\n", {
        MEMORY_DIR: `Notes${String.fromCodePoint(0x0d)}MCP_AUTH_TOKEN=x`,
      }),
    ).toThrow(new Error("MEMORY_DIR must not contain a line break."))
  })

  it("replaces the value of an active line", () => {
    const patched = applyEnvValues("A=1\nMEMORY_ENABLED=true\nB=2\n", {
      MEMORY_ENABLED: "false",
    })
    expect(patched).toBe("A=1\nMEMORY_ENABLED=false\nB=2\n")
  })

  it("uncomments and sets a commented-out line", () => {
    const patched = applyEnvValues("A=1\n# TZ=America/New_York\nB=2\n", {
      TZ: "Europe/London",
    })
    expect(patched).toBe("A=1\nTZ=Europe/London\nB=2\n")
  })

  it("appends a var that has no line at all", () => {
    const patched = applyEnvValues("MCP_AUTH_TOKEN=abc\n", {
      SYNC_MODE: "pull-only",
    })
    expect(patched).toBe("MCP_AUTH_TOKEN=abc\n\nSYNC_MODE=pull-only\n")
  })

  it("returns the content unchanged for empty overrides", () => {
    const content = "A=1\nB=2\n"
    expect(applyEnvValues(content, {})).toBe(content)
  })

  it("applies multiple overrides in one pass", () => {
    const patched = applyEnvValues("MEMORY_ENABLED=true\nPORT=8000\n# TZ=America/New_York\n", {
      MEMORY_ENABLED: "false",
      PORT: "9000",
      TZ: "America/Toronto",
    })
    expect(patched).toBe("MEMORY_ENABLED=false\nPORT=9000\nTZ=America/Toronto\n")
  })

  it("replaces every duplicate active line, not just the first", () => {
    // docker --env-file gives the LAST duplicate precedence — a first-line
    // replace would leave a stale duplicate silently winning.
    const patched = applyEnvValues("MEMORY_ENABLED=true\nPORT=8000\nMEMORY_ENABLED=true\n", {
      MEMORY_ENABLED: "false",
    })
    expect(patched).toBe("MEMORY_ENABLED=false\nPORT=8000\nMEMORY_ENABLED=false\n")
  })

  it("writes values containing replacement patterns literally", () => {
    // String.prototype.replace interprets $-patterns in string replacements;
    // the function replacement must keep the value byte-for-byte.
    const patched = applyEnvValues("TZ=UTC\n", { TZ: "A$&B" })
    expect(patched).toBe("TZ=A$&B\n")
  })
})

describe("withPublicUrlOverride", () => {
  it("follows a PORT change when PUBLIC_URL is the derived localhost form", () => {
    const overrides = withPublicUrlOverride({
      overrides: { PORT: "9000" },
      envContent: "PUBLIC_URL=http://localhost:8000\nPORT=8000\n",
    })
    expect(overrides).toEqual({
      PORT: "9000",
      PUBLIC_URL: "http://localhost:9000",
    })
  })

  it("follows the current PORT, not the default", () => {
    const overrides = withPublicUrlOverride({
      overrides: { PORT: "9200" },
      envContent: "PUBLIC_URL=http://localhost:9100\nPORT=9100\n",
    })
    expect(overrides).toEqual({
      PORT: "9200",
      PUBLIC_URL: "http://localhost:9200",
    })
  })

  it("reads an empty PORT line as the default port", () => {
    const overrides = withPublicUrlOverride({
      overrides: { PORT: "9000" },
      envContent: "PUBLIC_URL=http://localhost:8000\nPORT=\n",
    })
    expect(overrides).toEqual({
      PORT: "9000",
      PUBLIC_URL: "http://localhost:9000",
    })
  })

  it("follows a PORT change from a value that isn't a port when PUBLIC_URL is on the default port", () => {
    const overrides = withPublicUrlOverride({
      overrides: { PORT: "9000" },
      envContent: "PUBLIC_URL=http://localhost:8000\nPORT=80a0\n",
    })
    expect(overrides).toEqual({
      PORT: "9000",
      PUBLIC_URL: "http://localhost:9000",
    })
  })

  it("leaves a default-port PUBLIC_URL beside a valid PORT on another port", () => {
    const overrides = withPublicUrlOverride({
      overrides: { PORT: "9200" },
      envContent: "PUBLIC_URL=http://localhost:8000\nPORT=9100\n",
    })
    expect(overrides).toEqual({ PORT: "9200" })
  })

  it("never touches a custom PUBLIC_URL", () => {
    const overrides = withPublicUrlOverride({
      overrides: { PORT: "9000" },
      envContent: "PUBLIC_URL=https://vault.example.com\nPORT=8000\n",
    })
    expect(overrides).toEqual({ PORT: "9000" })
  })

  it("returns the overrides unchanged without a PORT override", () => {
    const overrides = withPublicUrlOverride({
      overrides: { MEMORY_ENABLED: "false" },
      envContent: "PUBLIC_URL=http://localhost:8000\nPORT=8000\n",
    })
    expect(overrides).toEqual({ MEMORY_ENABLED: "false" })
  })

  it("returns the overrides unchanged when PUBLIC_URL is absent", () => {
    const overrides = withPublicUrlOverride({
      overrides: { PORT: "9000" },
      envContent: "PORT=8000\n",
    })
    expect(overrides).toEqual({ PORT: "9000" })
  })
})

describe("applyPickedSettings", () => {
  it("writes the picked settings and names each one", () => {
    expect(
      applyPickedSettings(
        { envContent: "MEMORY_ENABLED=true\nPORT=8000\n# TZ=America/New_York\n" },
        {
          MEMORY_ENABLED: "false",
          TZ: "America/Toronto",
        },
      ),
    ).toEqual({
      envContent: "MEMORY_ENABLED=false\nPORT=8000\nTZ=America/Toronto\n",
      publicUrlWarning: undefined,
      changedNames: ["MEMORY_ENABLED", "TZ"],
    })
  })

  it("moves a localhost PUBLIC_URL to the picked PORT and names it as changed", () => {
    expect(
      applyPickedSettings(
        { envContent: "PUBLIC_URL=http://localhost:8000\nPORT=8000\n" },
        { PORT: "9000" },
      ),
    ).toEqual({
      envContent: "PUBLIC_URL=http://localhost:9000\nPORT=9000\n",
      publicUrlWarning: undefined,
      changedNames: ["PORT", "PUBLIC_URL"],
    })
  })

  it("keeps a custom PUBLIC_URL beside a new PORT and warns about it", () => {
    expect(
      applyPickedSettings(
        { envContent: "PUBLIC_URL=https://vault.example.com\nPORT=8000\n" },
        { PORT: "9000" },
      ),
    ).toEqual({
      envContent: "PUBLIC_URL=https://vault.example.com\nPORT=9000\n",
      publicUrlWarning:
        "PORT changed — make sure PUBLIC_URL (https://vault.example.com) still reaches the server.",
      changedNames: ["PORT"],
    })
  })

  it.each([
    { label: "the current port", portLine: "PORT=8000" },
    { label: "the default port behind an empty PORT line", portLine: "PORT=" },
  ])("stays quiet when the picked PORT is $label", ({ portLine }) => {
    expect(
      applyPickedSettings(
        { envContent: `PUBLIC_URL=https://vault.example.com\n${portLine}\n` },
        { PORT: "8000" },
      ),
    ).toEqual({
      envContent: "PUBLIC_URL=https://vault.example.com\nPORT=8000\n",
      publicUrlWarning: undefined,
      changedNames: ["PORT"],
    })
  })

  it("stays quiet when the localhost PUBLIC_URL already names the new port", () => {
    expect(
      applyPickedSettings(
        { envContent: "PUBLIC_URL=http://localhost:9000\nPORT=8000\n" },
        { PORT: "9000" },
      ),
    ).toEqual({
      envContent: "PUBLIC_URL=http://localhost:9000\nPORT=9000\n",
      publicUrlWarning: undefined,
      changedNames: ["PORT"],
    })
  })

  it("stays quiet about a new PORT when the file has no PUBLIC_URL", () => {
    expect(
      applyPickedSettings({ envContent: "MEMORY_ENABLED=true\nPORT=8000\n" }, { PORT: "9000" }),
    ).toEqual({
      envContent: "MEMORY_ENABLED=true\nPORT=9000\n",
      publicUrlWarning: undefined,
      changedNames: ["PORT"],
    })
  })

  it("keeps an earlier warning when no PORT is picked", () => {
    expect(
      applyPickedSettings(
        {
          envContent: "PUBLIC_URL=http://localhost:9001\nPORT=8000\nMEMORY_ENABLED=true\n",
          publicUrlWarning: "the earlier warning",
        },
        { MEMORY_ENABLED: "false" },
      ),
    ).toEqual({
      envContent: "PUBLIC_URL=http://localhost:9001\nPORT=8000\nMEMORY_ENABLED=false\n",
      publicUrlWarning: "the earlier warning",
      changedNames: ["MEMORY_ENABLED"],
    })
  })

  it("replaces an earlier warning when a PORT is picked", () => {
    expect(
      applyPickedSettings(
        {
          envContent: "PUBLIC_URL=https://vault.example.com\nPORT=8000\n",
          publicUrlWarning: "the earlier warning",
        },
        { PORT: "9000" },
      ),
    ).toEqual({
      envContent: "PUBLIC_URL=https://vault.example.com\nPORT=9000\n",
      publicUrlWarning:
        "PORT changed — make sure PUBLIC_URL (https://vault.example.com) still reaches the server.",
      changedNames: ["PORT"],
    })
  })
})

const GENERATED_LOCAL_ENV =
  "MCP_AUTH_TOKEN=new\nVAULT_PATH=/vault\nPUBLIC_URL=http://localhost:8000\nPORT=8000\nINSTANCE_NAME=vault-cortex\n"

describe("applyInstanceIdentity", () => {
  it("writes carried values verbatim, keeping a custom PUBLIC_URL beside a carried port", () => {
    expect(
      applyInstanceIdentity(GENERATED_LOCAL_ENV, {
        carried: {
          INSTANCE_NAME: "work",
          PORT: "8001",
          PUBLIC_URL: "https://work.example.com",
        },
        chosen: {},
      }),
    ).toEqual({
      envContent:
        "MCP_AUTH_TOKEN=new\nVAULT_PATH=/vault\nPUBLIC_URL=https://work.example.com\nPORT=8001\nINSTANCE_NAME=work\n",
      publicUrlWarning: undefined,
    })
  })

  it("moves the generated localhost PUBLIC_URL to a chosen port", () => {
    expect(
      applyInstanceIdentity(GENERATED_LOCAL_ENV, {
        carried: {},
        chosen: { INSTANCE_NAME: "work", PORT: "8001" },
      }),
    ).toEqual({
      envContent:
        "MCP_AUTH_TOKEN=new\nVAULT_PATH=/vault\nPUBLIC_URL=http://localhost:8001\nPORT=8001\nINSTANCE_NAME=work\n",
      publicUrlWarning: undefined,
    })
  })

  it("lets a chosen value win over a carried one", () => {
    expect(
      applyInstanceIdentity(GENERATED_LOCAL_ENV, {
        carried: { INSTANCE_NAME: "old-name", PORT: "8001", PUBLIC_URL: "http://localhost:8001" },
        chosen: { PORT: "8002" },
      }),
    ).toEqual({
      envContent:
        "MCP_AUTH_TOKEN=new\nVAULT_PATH=/vault\nPUBLIC_URL=http://localhost:8002\nPORT=8002\nINSTANCE_NAME=old-name\n",
      publicUrlWarning: undefined,
    })
  })

  it("warns when a carried localhost URL names a port the install no longer uses", () => {
    expect(
      applyInstanceIdentity(GENERATED_LOCAL_ENV, {
        carried: { INSTANCE_NAME: "vault-cortex", PUBLIC_URL: "http://localhost:9001" },
        chosen: {},
      }),
    ).toEqual({
      envContent:
        "MCP_AUTH_TOKEN=new\nVAULT_PATH=/vault\nPUBLIC_URL=http://localhost:9001\nPORT=8000\nINSTANCE_NAME=vault-cortex\n",
      publicUrlWarning:
        "PUBLIC_URL (http://localhost:9001) names port 9001, but this install uses port 8000 — make sure it still reaches the server.",
    })
  })

  it("stays quiet when the carried localhost URL names the carried port", () => {
    expect(
      applyInstanceIdentity(GENERATED_LOCAL_ENV, {
        carried: { PORT: "9001", PUBLIC_URL: "http://localhost:9001" },
        chosen: {},
      }),
    ).toEqual({
      envContent:
        "MCP_AUTH_TOKEN=new\nVAULT_PATH=/vault\nPUBLIC_URL=http://localhost:9001\nPORT=9001\nINSTANCE_NAME=vault-cortex\n",
      publicUrlWarning: undefined,
    })
  })

  it("keeps a carried custom URL and warns when --port changes the port", () => {
    expect(
      applyInstanceIdentity(GENERATED_LOCAL_ENV, {
        carried: { PUBLIC_URL: "https://vault.example.com" },
        chosen: { PORT: "9000" },
      }),
    ).toEqual({
      envContent:
        "MCP_AUTH_TOKEN=new\nVAULT_PATH=/vault\nPUBLIC_URL=https://vault.example.com\nPORT=9000\nINSTANCE_NAME=vault-cortex\n",
      publicUrlWarning:
        "PORT changed — make sure PUBLIC_URL (https://vault.example.com) still reaches the server.",
    })
  })

  it("stays quiet about a PUBLIC_URL typed in this run beside a chosen port", () => {
    const remoteEnvContent = "MCP_AUTH_TOKEN=new\nPUBLIC_URL=https://vault.example.com\nPORT=8000\n"

    expect(
      applyInstanceIdentity(remoteEnvContent, { carried: {}, chosen: { PORT: "9000" } }),
    ).toEqual({
      envContent: "MCP_AUTH_TOKEN=new\nPUBLIC_URL=https://vault.example.com\nPORT=9000\n",
      publicUrlWarning: undefined,
    })
  })
})

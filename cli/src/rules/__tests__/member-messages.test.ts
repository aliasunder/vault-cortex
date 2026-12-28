import { describe, expect, it } from "vitest"

import {
  describeAdditionNotReady,
  describeComposeFormRefusal,
  describeComposeMemberRemoval,
  describeMemberAlreadyListed,
} from "../member-messages.js"

describe("describeMemberAlreadyListed", () => {
  it("quotes the name in the commands it prints", () => {
    expect(
      describeMemberAlreadyListed({
        shownName: "María García",
        targetDir: "/home/me/vault-cortex",
        clipboardFound: true,
        platform: "linux",
      }),
    ).toBe(
      '"María García" already has a member secret in /home/me/vault-cortex/.env. To copy it:\n' +
        "  npx vault-cortex@latest member get-secret 'María García' --dir '/home/me/vault-cortex'\n" +
        "To give them a new one:\n" +
        "  npx vault-cortex@latest member remove 'María García' --dir '/home/me/vault-cortex'\n" +
        "  npx vault-cortex@latest member add 'María García' --dir '/home/me/vault-cortex'",
    )
  })

  it("prints <name> for a name no quoting keeps literal in every shell", () => {
    expect(
      describeMemberAlreadyListed({
        shownName: "O'Brien",
        targetDir: "/home/me/vault-cortex",
        clipboardFound: true,
        platform: "linux",
      }),
    ).toBe(
      `"O'Brien" already has a member secret in /home/me/vault-cortex/.env. To copy it:\n` +
        "  npx vault-cortex@latest member get-secret <name> --dir '/home/me/vault-cortex'\n" +
        "To give them a new one:\n" +
        "  npx vault-cortex@latest member remove <name> --dir '/home/me/vault-cortex'\n" +
        "  npx vault-cortex@latest member add <name> --dir '/home/me/vault-cortex'",
    )
  })

  it("double-quotes the name and the folder on Windows, where double quotes keep an apostrophe literal", () => {
    expect(
      describeMemberAlreadyListed({
        shownName: "María García",
        targetDir: "C:\\Users\\me\\vault-cortex",
        clipboardFound: true,
        platform: "win32",
      }),
    ).toBe(
      '"María García" already has a member secret in C:\\Users\\me\\vault-cortex/.env. To copy it:\n' +
        '  npx vault-cortex@latest member get-secret "María García" --dir "C:\\Users\\me\\vault-cortex"\n' +
        "To give them a new one:\n" +
        '  npx vault-cortex@latest member remove "María García" --dir "C:\\Users\\me\\vault-cortex"\n' +
        '  npx vault-cortex@latest member add "María García" --dir "C:\\Users\\me\\vault-cortex"',
    )
    expect(
      describeMemberAlreadyListed({
        shownName: "O'Brien",
        targetDir: "C:\\Users\\me\\vault-cortex",
        clipboardFound: true,
        platform: "win32",
      }),
    ).toBe(
      `"O'Brien" already has a member secret in C:\\Users\\me\\vault-cortex/.env. To copy it:\n` +
        `  npx vault-cortex@latest member get-secret "O'Brien" --dir "C:\\Users\\me\\vault-cortex"\n` +
        "To give them a new one:\n" +
        `  npx vault-cortex@latest member remove "O'Brien" --dir "C:\\Users\\me\\vault-cortex"\n` +
        `  npx vault-cortex@latest member add "O'Brien" --dir "C:\\Users\\me\\vault-cortex"`,
    )
  })
})

describe("describeComposeMemberRemoval", () => {
  it("links the remote guide's Restart section for a remote install that a Compose container runs", () => {
    expect(
      describeComposeMemberRemoval({
        evidence: "container",
        targetDir: "/srv/vault-cortex",
        mode: "remote",
      }),
    ).toBe(
      "This install is managed by Docker Compose, and the vault-cortex commands can't change a Compose install's server. Nothing was changed. To remove a member, delete their entry from MEMBER_SECRETS where your Compose project reads it (its .env in the setup guide), then apply it with docker compose up -d, as its setup guide shows:\n" +
        "  https://github.com/aliasunder/vault-cortex/blob/main/deploy/remote/README.md#restart",
    )
  })

  it("adds the CLI's start when only a Compose file in the folder said Compose runs it", () => {
    expect(
      describeComposeMemberRemoval({
        evidence: "compose-file",
        targetDir: "/srv/vault-cortex",
        mode: "local",
      }),
    ).toBe(
      "This install is managed by Docker Compose, and the vault-cortex commands can't change a Compose install's server. Nothing was changed. To remove a member, delete their entry from MEMBER_SECRETS where your Compose project reads it (its .env in the setup guide), then apply it with docker compose up -d, as its setup guide shows:\n" +
        "  https://github.com/aliasunder/vault-cortex/blob/main/deploy/local/README.md#restart\n" +
        "If you run this install with the CLI instead (its folder holds a Compose file), start it, then run this command again:\n" +
        "  npx vault-cortex@latest start --dir '/srv/vault-cortex'",
    )
  })
})

describe("describeComposeFormRefusal", () => {
  it("says an entry without a name holds the character, and to wait for Docker when it did not answer", () => {
    expect(
      describeComposeFormRefusal({
        problem: { kind: "special-character", entryName: undefined },
        cause: "docker-unavailable",
        targetDir: "/srv/vault-cortex",
        mode: "local",
      }),
    ).toBe(
      "An entry in MEMBER_SECRETS would hold a $, a # after a space, or a quote at the start of the list, which Docker Compose reads differently from the CLI. Nothing was changed.\n" +
        "Run the command again once Docker answers: the CLI can then see whether it or Docker Compose runs this install.",
    )
  })
})

describe("describeAdditionNotReady", () => {
  it.each([
    {
      label: "a runtime refusing this user",
      daemonStatus: "permission-denied" as const,
      status: "the container runtime refused access to this user",
    },
    {
      label: "no runtime",
      daemonStatus: "not-installed" as const,
      status: "no container runtime was found",
    },
  ])("names $label as what kept the CLI from checking the server", ({ daemonStatus, status }) => {
    expect(
      describeAdditionNotReady({
        cause: { kind: "docker-unavailable", daemonStatus },
        shownName: "alex",
        targetDir: "/srv/vault-cortex",
        secretShown: false,
        clipboardFound: true,
      }),
    ).toBe(
      `alex is saved. Nothing copied: ${status}.\n` +
        "Once Docker answers, restart the server (upgrade one older than 1.5.0; with Docker Compose, docker compose up -d):\n" +
        "  npx vault-cortex@latest restart --dir '/srv/vault-cortex'\n" +
        "Then copy alex's secret:\n" +
        "  npx vault-cortex@latest member get-secret 'alex' --dir '/srv/vault-cortex'",
    )
  })
})

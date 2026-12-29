import { describe, expect, it } from "vitest"

import { AGENT_VARIABLES } from "../../__tests__/helpers/agent-variables.js"
import {
  describeCopyFailed,
  describeHiddenSecret,
  findHiddenSecretReason,
  type HiddenSecretReason,
} from "../secret-visibility.js"

describe("findHiddenSecretReason", () => {
  it("lets a person at a terminal see a secret", () => {
    const env = { PATH: "/usr/bin", TERM: "xterm-256color" }

    expect(findHiddenSecretReason({ outputIsTerminal: true, env })).toBeUndefined()
  })

  it("hides a secret where the output goes to a file or another program", () => {
    expect(findHiddenSecretReason({ outputIsTerminal: false, env: {} })).toEqual({
      kind: "not-a-terminal",
    })
  })

  // CURSOR_EXTENSION_HOST_ROLE counts with one value only, and has its own test.
  it.each(AGENT_VARIABLES.filter((variable) => variable !== "CURSOR_EXTENSION_HOST_ROLE"))(
    "hides a secret from an agent that sets %s, in a terminal of its own too",
    (variable) => {
      expect(findHiddenSecretReason({ outputIsTerminal: true, env: { [variable]: "1" } })).toEqual({
        kind: "agent",
        variable,
      })
    },
  )

  it("names the agent before the missing terminal, because that is why the output is captured", () => {
    expect(findHiddenSecretReason({ outputIsTerminal: false, env: { CLAUDECODE: "1" } })).toEqual({
      kind: "agent",
      variable: "CLAUDECODE",
    })
  })

  it("hides a secret from Cursor's agent when only its host role is set", () => {
    const env = { CURSOR_EXTENSION_HOST_ROLE: "agent-exec" }

    expect(findHiddenSecretReason({ outputIsTerminal: true, env })).toEqual({
      kind: "agent",
      variable: "CURSOR_EXTENSION_HOST_ROLE",
    })
  })

  it.each([
    { label: "Cursor", env: { CURSOR_TRACE_ID: "abc", CURSOR_EXTENSION_HOST_ROLE: "user" } },
    { label: "Replit", env: { REPL_ID: "abc" } },
    { label: "OpenCode", env: { OPENCODE_CLIENT: "desktop" } },
    { label: "a shell with an empty agent variable", env: { CLAUDECODE: "" } },
  ])("lets a person see a secret in their own terminal in $label", ({ env }) => {
    expect(findHiddenSecretReason({ outputIsTerminal: true, env })).toBeUndefined()
  })
})

describe("describeHiddenSecret", () => {
  const reasons: ReadonlyArray<{ reason: HiddenSecretReason; expectedReason: string }> = [
    {
      reason: { kind: "agent", variable: "GEMINI_CLI" },
      expectedReason:
        "because an AI agent ran this command (GEMINI_CLI is set). Opening that file would put it in the agent's chat",
    },
    {
      reason: { kind: "not-a-terminal" },
      expectedReason: "because the output doesn't go to a terminal window",
    },
    { reason: { kind: "yes-flag" }, expectedReason: "because init ran with --yes" },
  ]

  it.each(reasons)("says where the secret is saved, $expectedReason", (testCase) => {
    const { reason, expectedReason } = testCase

    expect(
      describeHiddenSecret({
        secretName: "The auth token",
        targetDir: "/srv/vault-cortex",
        reason,
        showCommand: "npx vault-cortex@latest get-auth-token",
      }),
    ).toBe(
      `The auth token is saved in /srv/vault-cortex/.env. It isn't shown here, ${expectedReason}.\n` +
        "A person can see it with this command, in a terminal window on the computer where the server runs:\n" +
        "  npx vault-cortex@latest get-auth-token\n" +
        "To copy it without showing it, add --copy.",
    )
  })
})

describe("describeCopyFailed", () => {
  it("gives the command that shows the secret, and no second --copy", () => {
    expect(
      describeCopyFailed({
        secretName: "The auth token",
        showCommand: "npx vault-cortex@latest get-auth-token",
      }),
    ).toBe(
      "The auth token wasn't copied: the clipboard can't be reached from here.\n" +
        "A person can see it with this command, in a terminal window on the computer where the server runs:\n" +
        "  npx vault-cortex@latest get-auth-token",
    )
  })
})

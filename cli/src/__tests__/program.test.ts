import { CommanderError } from "commander"
import { describe, expect, it } from "vitest"

import { buildProgram } from "../program.js"
import type { ConfigureFlags } from "../commands/configure.js"
import type { GetAuthTokenFlags } from "../commands/get-auth-token.js"
import type { GetSyncTokenFlags } from "../commands/get-sync-token.js"
import type { InitFlags } from "../commands/init.js"
import type { DownFlags, LogsFlags, RecreateFlags } from "../commands/lifecycle.js"
import type { MemberFlags } from "../commands/member.js"
import type { UpgradeFlags } from "../commands/upgrade.js"

const buildCapturingProgram = () => {
  const initCalls: InitFlags[] = []
  const configureCalls: ConfigureFlags[] = []
  const upgradeCalls: UpgradeFlags[] = []
  const startCalls: RecreateFlags[] = []
  const restartCalls: RecreateFlags[] = []
  const logsCalls: LogsFlags[] = []
  const downCalls: DownFlags[] = []
  const getSyncTokenCalls: GetSyncTokenFlags[] = []
  const getAuthTokenCalls: GetAuthTokenFlags[] = []
  const listCallCount = { value: 0 }
  const memberCalls: string[] = []
  const program = buildProgram({
    version: "0.0.0-test",
    runInit: async (flags) => {
      initCalls.push(flags)
      return 0
    },
    runConfigure: async (flags) => {
      configureCalls.push(flags)
      return 0
    },
    runUpgrade: async (flags) => {
      upgradeCalls.push(flags)
      return 0
    },
    runStart: async (flags) => {
      startCalls.push(flags)
      return 0
    },
    runRestart: async (flags) => {
      restartCalls.push(flags)
      return 0
    },
    runLogs: async (flags) => {
      logsCalls.push(flags)
      return 0
    },
    runDown: async (flags) => {
      downCalls.push(flags)
      return 0
    },
    runList: async () => {
      listCallCount.value += 1
      return 0
    },
    runGetSyncToken: async (flags) => {
      getSyncTokenCalls.push(flags)
      return 0
    },
    runGetAuthToken: async (flags) => {
      getAuthTokenCalls.push(flags)
      return 0
    },
    runMemberAdd: async (name: string, flags: MemberFlags) => {
      memberCalls.push(`add ${JSON.stringify({ name, flags })}`)
      return 0
    },
    runMemberGetSecret: async (name: string, flags: MemberFlags) => {
      memberCalls.push(`get-secret ${JSON.stringify({ name, flags })}`)
      return 0
    },
    runMemberRemove: async (name: string, flags: MemberFlags) => {
      memberCalls.push(`remove ${JSON.stringify({ name, flags })}`)
      return 0
    },
    runMemberList: async (flags: MemberFlags) => {
      memberCalls.push(`list ${JSON.stringify({ flags })}`)
      return 0
    },
  })
  // Nested commands (member add) need the override too, so it reaches every level.
  const allCommands = [
    program,
    ...program.commands.flatMap((command) => [command, ...command.commands]),
  ]

  for (const command of allCommands) {
    command.exitOverride()
    command.configureOutput({ writeOut: () => {}, writeErr: () => {} })
  }
  return {
    program,
    initCalls,
    configureCalls,
    upgradeCalls,
    startCalls,
    restartCalls,
    logsCalls,
    downCalls,
    getSyncTokenCalls,
    getAuthTokenCalls,
    listCallCount,
    memberCalls,
  }
}

describe("buildProgram member", () => {
  it("runs member add with the name and its flags", async () => {
    const { program, memberCalls } = buildCapturingProgram()

    await program.parseAsync(["member", "add", "Sam Lee", "--dir", "/opt/work"], { from: "user" })
    await program.parseAsync(["member", "add", "alex", "--show"], { from: "user" })

    expect(memberCalls).toEqual([
      `add ${JSON.stringify({ name: "Sam Lee", flags: { clipboard: true, dir: "/opt/work" } })}`,
      `add ${JSON.stringify({ name: "alex", flags: { clipboard: true, show: true } })}`,
    ])
  })

  it("passes --no-clipboard through to runMemberAdd", async () => {
    const { program, memberCalls } = buildCapturingProgram()

    await program.parseAsync(["member", "add", "alex", "--no-clipboard"], { from: "user" })

    expect(memberCalls).toEqual([
      `add ${JSON.stringify({ name: "alex", flags: { clipboard: false } })}`,
    ])
  })

  it("runs member get-secret with the name and its flags", async () => {
    const { program, memberCalls } = buildCapturingProgram()

    await program.parseAsync(["member", "get-secret", "alex", "--dir", "/opt/work", "--show"], {
      from: "user",
    })

    expect(memberCalls).toEqual([
      `get-secret ${JSON.stringify({ name: "alex", flags: { dir: "/opt/work", show: true } })}`,
    ])
  })

  it("runs member remove with the name", async () => {
    const { program, memberCalls } = buildCapturingProgram()

    await program.parseAsync(["member", "remove", "alex"], { from: "user" })

    expect(memberCalls).toEqual([`remove ${JSON.stringify({ name: "alex", flags: {} })}`])
  })

  it("runs member list with --dir", async () => {
    const { program, memberCalls } = buildCapturingProgram()

    await program.parseAsync(["member", "list", "--dir", "/opt/work"], { from: "user" })

    expect(memberCalls).toEqual([`list ${JSON.stringify({ flags: { dir: "/opt/work" } })}`])
  })

  it("refuses member add without a name", async () => {
    const { program, memberCalls } = buildCapturingProgram()

    await expect(program.parseAsync(["member", "add"], { from: "user" })).rejects.toThrow(
      new CommanderError(1, "commander.missingArgument", "error: missing required argument 'name'"),
    )
    expect(memberCalls).toEqual([])
  })

  it("refuses an unquoted name with a space as too many arguments", async () => {
    const { program, memberCalls } = buildCapturingProgram()

    await expect(
      program.parseAsync(["member", "add", "Sam", "Lee"], { from: "user" }),
    ).rejects.toThrow(
      new CommanderError(
        1,
        "commander.excessArguments",
        "error: too many arguments for 'add'. Expected 1 argument but got 2: Sam, Lee.",
      ),
    )
    expect(memberCalls).toEqual([])
  })
})

describe("buildProgram list", () => {
  it("runs list", async () => {
    const { program, listCallCount } = buildCapturingProgram()

    await program.parseAsync(["list"], { from: "user" })

    expect(listCallCount.value).toBe(1)
  })

  it("refuses --dir, since list reads every install on the machine", async () => {
    const { program, listCallCount } = buildCapturingProgram()

    await expect(
      program.parseAsync(["list", "--dir", "/opt/vault-cortex"], { from: "user" }),
    ).rejects.toThrow(
      new CommanderError(1, "commander.unknownOption", "error: unknown option '--dir'"),
    )
    expect(listCallCount.value).toBe(0)
  })
})

describe("buildProgram get-auth-token", () => {
  it("passes --dir and --show through to runGetAuthToken", async () => {
    const { program, getAuthTokenCalls } = buildCapturingProgram()

    await program.parseAsync(["get-auth-token", "--dir", "/opt/work", "--show"], { from: "user" })

    expect(getAuthTokenCalls).toEqual([{ dir: "/opt/work", show: true }])
  })
})

describe("buildProgram --dir help", () => {
  it("describes --dir on every command that takes it", () => {
    const { program } = buildCapturingProgram()
    const commandsByPath = program.commands.flatMap((command) => [
      { path: command.name(), command },
      ...command.commands.map((subcommand) => ({
        path: `${command.name()} ${subcommand.name()}`,
        command: subcommand,
      })),
    ])
    const dirDescriptionsByPath = Object.fromEntries(
      commandsByPath.flatMap(({ path, command }) => {
        const dirOption = command.options.find((option) => option.long === "--dir")
        return dirOption ? [[path, dirOption.description] as const] : []
      }),
    )
    const installDirDescription = "directory containing .env (default: ./vault-cortex)"

    expect(dirDescriptionsByPath).toEqual({
      init: "directory to write config files into (default: ./vault-cortex)",
      configure: installDirDescription,
      upgrade: installDirDescription,
      start: installDirDescription,
      restart: installDirDescription,
      logs: installDirDescription,
      down: installDirDescription,
      "member add": installDirDescription,
      "member get-secret": installDirDescription,
      "member remove": installDirDescription,
      "member list": installDirDescription,
      "get-sync-token": "directory containing .env to update with the token",
      "get-auth-token": installDirDescription,
    })
  })
})

describe("buildProgram --show and --no-clipboard", () => {
  it.each([
    {
      flag: "--show",
      takenBy: ["init", "member add", "member get-secret", "get-sync-token", "get-auth-token"],
    },
    { flag: "--no-clipboard", takenBy: ["init", "start", "member add"] },
  ])("only the commands that act on $flag take it", ({ flag, takenBy }) => {
    const { program } = buildCapturingProgram()
    const commandsByPath = program.commands.flatMap((command) => [
      { path: command.name(), command },
      ...command.commands.map((subcommand) => ({
        path: `${command.name()} ${subcommand.name()}`,
        command: subcommand,
      })),
    ])
    const pathsWithFlag = commandsByPath
      .filter(({ command }) => command.options.some((option) => option.long === flag))
      .map(({ path }) => path)

    expect(pathsWithFlag).toEqual(takenBy)
  })
})

describe("buildProgram init", () => {
  it("passes all init flags through to runInit", async () => {
    const { program, initCalls } = buildCapturingProgram()

    await program.parseAsync(
      [
        "init",
        "--mode",
        "remote",
        "--vault-path",
        "/vaults/Mine",
        "--dir",
        "./out",
        "--instance-name",
        "work",
        "--port",
        "8001",
        "--yes",
        "--show",
        "--no-clipboard",
      ],
      {
        from: "user",
      },
    )

    expect(initCalls).toEqual([
      {
        mode: "remote",
        vaultPath: "/vaults/Mine",
        dir: "./out",
        instanceName: "work",
        port: "8001",
        yes: true,
        show: true,
        clipboard: false,
      },
    ])
  })

  it("invokes init with only the clipboard default when no flags are given", async () => {
    const { program, initCalls } = buildCapturingProgram()

    await program.parseAsync(["init"], { from: "user" })

    expect(initCalls).toEqual([{ clipboard: true }])
  })

  it("rejects unknown options instead of passing them through", async () => {
    const { program, initCalls } = buildCapturingProgram()

    await expect(program.parseAsync(["init", "--bogus"], { from: "user" })).rejects.toThrow(
      "unknown option '--bogus'",
    )
    expect(initCalls).toEqual([])
  })

  it("reports the package version via --version", async () => {
    const { program } = buildCapturingProgram()

    await expect(program.parseAsync(["--version"], { from: "user" })).rejects.toThrow("0.0.0-test")
  })
})

describe("buildProgram configure", () => {
  it("passes --dir through to runConfigure", async () => {
    const { program, configureCalls } = buildCapturingProgram()

    await program.parseAsync(["configure", "--dir", "/opt/vault-cortex"], {
      from: "user",
    })

    expect(configureCalls).toEqual([{ dir: "/opt/vault-cortex" }])
  })

  it("invokes configure with no flags when none are given", async () => {
    const { program, configureCalls } = buildCapturingProgram()

    await program.parseAsync(["configure"], { from: "user" })

    expect(configureCalls).toEqual([{}])
  })
})

describe("buildProgram upgrade", () => {
  it("passes --dir through to runUpgrade", async () => {
    const { program, upgradeCalls } = buildCapturingProgram()

    await program.parseAsync(["upgrade", "--dir", "/opt/vault-cortex"], {
      from: "user",
    })

    expect(upgradeCalls).toEqual([{ dir: "/opt/vault-cortex" }])
  })

  it("invokes upgrade with no flags when none are given", async () => {
    const { program, upgradeCalls } = buildCapturingProgram()

    await program.parseAsync(["upgrade"], { from: "user" })

    expect(upgradeCalls).toEqual([{}])
  })
})

describe("buildProgram start", () => {
  it("passes --dir through to runStart without touching runRestart", async () => {
    const { program, startCalls, restartCalls } = buildCapturingProgram()

    await program.parseAsync(["start", "--dir", "/opt/vault-cortex"], {
      from: "user",
    })

    expect(startCalls).toEqual([{ dir: "/opt/vault-cortex", clipboard: true }])
    expect(restartCalls).toEqual([])
  })

  it("passes --no-clipboard through to runStart", async () => {
    const { program, startCalls } = buildCapturingProgram()

    await program.parseAsync(["start", "--no-clipboard"], { from: "user" })

    expect(startCalls).toEqual([{ clipboard: false }])
  })
})

describe("buildProgram restart", () => {
  it("passes --dir through to runRestart", async () => {
    const { program, restartCalls } = buildCapturingProgram()

    await program.parseAsync(["restart", "--dir", "/opt/vault-cortex"], {
      from: "user",
    })

    expect(restartCalls).toEqual([{ dir: "/opt/vault-cortex" }])
  })

  it("invokes restart with no flags when none are given", async () => {
    const { program, restartCalls } = buildCapturingProgram()

    await program.parseAsync(["restart"], { from: "user" })

    expect(restartCalls).toEqual([{}])
  })
})

describe("buildProgram logs", () => {
  it("passes all logs flags through to runLogs", async () => {
    const { program, logsCalls } = buildCapturingProgram()

    await program.parseAsync(["logs", "--dir", "/opt/vault-cortex", "--follow", "--since", "10m"], {
      from: "user",
    })

    expect(logsCalls).toEqual([{ dir: "/opt/vault-cortex", follow: true, since: "10m" }])
  })

  it("invokes logs with no flags when none are given", async () => {
    const { program, logsCalls } = buildCapturingProgram()

    await program.parseAsync(["logs"], { from: "user" })

    expect(logsCalls).toEqual([{}])
  })
})

describe("buildProgram down", () => {
  it("passes --dir through to runDown", async () => {
    const { program, downCalls } = buildCapturingProgram()

    await program.parseAsync(["down", "--dir", "/opt/vault-cortex"], {
      from: "user",
    })

    expect(downCalls).toEqual([{ dir: "/opt/vault-cortex" }])
  })

  it("invokes down with no flags when none are given", async () => {
    const { program, downCalls } = buildCapturingProgram()

    await program.parseAsync(["down"], { from: "user" })

    expect(downCalls).toEqual([{}])
  })
})

describe("buildProgram get-sync-token", () => {
  it("passes --dir through to runGetSyncToken", async () => {
    const { program, getSyncTokenCalls } = buildCapturingProgram()

    await program.parseAsync(["get-sync-token", "--dir", "/opt/vault-cortex"], {
      from: "user",
    })

    expect(getSyncTokenCalls).toEqual([{ dir: "/opt/vault-cortex" }])
  })

  it("passes --show through to runGetSyncToken", async () => {
    const { program, getSyncTokenCalls } = buildCapturingProgram()

    await program.parseAsync(["get-sync-token", "--show"], { from: "user" })

    expect(getSyncTokenCalls).toEqual([{ show: true }])
  })

  it("invokes get-sync-token with no flags when none are given", async () => {
    const { program, getSyncTokenCalls } = buildCapturingProgram()

    await program.parseAsync(["get-sync-token"], { from: "user" })

    expect(getSyncTokenCalls).toEqual([{}])
  })
})

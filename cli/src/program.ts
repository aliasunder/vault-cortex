import { Command } from "commander"

import type { ConfigureFlags } from "./commands/configure.js"
import type { GetAuthTokenFlags } from "./commands/get-auth-token.js"
import type { GetSyncTokenFlags } from "./commands/get-sync-token.js"
import type { InitFlags } from "./commands/init.js"
import type { MemberAddFlags, MemberFlags, MemberGetSecretFlags } from "./commands/member.js"
import type { DownFlags, LogsFlags, RecreateFlags, StartFlags } from "./commands/lifecycle.js"
import type { UpgradeFlags } from "./commands/upgrade.js"

/** The --dir description of each command that works on an install's existing .env and defaults to ./vault-cortex. */
const INSTALL_DIR_DESCRIPTION = "directory containing .env (default: ./vault-cortex)"

/** The --no-clipboard description of the commands that copy the auth token by themselves. */
const NO_CLIPBOARD_DESCRIPTION =
  "don't copy the auth token to the clipboard when the server has started"

const SHOW_AUTH_TOKEN_DESCRIPTION = "print the auth token in this terminal instead of copying it"

export type ProgramOptions = {
  version: string
  runInit: (flags: InitFlags) => Promise<number>
  runConfigure: (flags: ConfigureFlags) => Promise<number>
  runUpgrade: (flags: UpgradeFlags) => Promise<number>
  runStart: (flags: StartFlags) => Promise<number>
  runRestart: (flags: RecreateFlags) => Promise<number>
  runLogs: (flags: LogsFlags) => Promise<number>
  runDown: (flags: DownFlags) => Promise<number>
  runList: () => Promise<number>
  runMemberAdd: (name: string, flags: MemberAddFlags) => Promise<number>
  runMemberGetSecret: (name: string, flags: MemberGetSecretFlags) => Promise<number>
  runMemberRemove: (name: string, flags: MemberFlags) => Promise<number>
  runMemberList: (flags: MemberFlags) => Promise<number>
  runGetSyncToken: (flags: GetSyncTokenFlags) => Promise<number>
  runGetAuthToken: (flags: GetAuthTokenFlags) => Promise<number>
}

export const buildProgram = (options: ProgramOptions): Command => {
  const program = new Command()

  program
    .name("vault-cortex")
    .description(
      "Set up a Vault Cortex MCP server for your Obsidian vault.\nRun `vault-cortex init` to get started.",
    )
    .version(options.version)

  program
    .command("init")
    .description("Scaffold .env and optionally start the server")
    .option("--mode <mode>", 'deployment mode: "local" (default) or "remote"')
    .option("--vault-path <path>", "absolute path to your Obsidian vault (local mode)")
    .option("--dir <path>", "directory to write config files into (default: ./vault-cortex)")
    .option(
      "--instance-name <name>",
      "name for this install's container and data (default: vault-cortex); give each vault on a machine its own",
    )
    .option("--port <port>", "host port for this install (default: 8000)")
    .option("--yes", "non-interactive local setup with defaults; requires --vault-path")
    .option("--show", SHOW_AUTH_TOKEN_DESCRIPTION)
    .option("--no-clipboard", NO_CLIPBOARD_DESCRIPTION)
    .action(async (flags: InitFlags) => {
      process.exitCode = await options.runInit(flags)
    })

  program
    .command("configure")
    .description("Change optional settings interactively and restart to apply them")
    .option("--dir <path>", INSTALL_DIR_DESCRIPTION)
    .action(async (flags: ConfigureFlags) => {
      process.exitCode = await options.runConfigure(flags)
    })

  program
    .command("upgrade")
    .description("Pull the latest image, re-create the container, and verify health")
    .option("--dir <path>", INSTALL_DIR_DESCRIPTION)
    .action(async (flags: UpgradeFlags) => {
      process.exitCode = await options.runUpgrade(flags)
    })

  program
    .command("start")
    .description(
      "Start the server with the saved settings and verify health (same cycle as restart)",
    )
    .option("--dir <path>", INSTALL_DIR_DESCRIPTION)
    .option("--no-clipboard", NO_CLIPBOARD_DESCRIPTION)
    .action(async (flags: StartFlags) => {
      process.exitCode = await options.runStart(flags)
    })

  program
    .command("restart")
    .description(
      "Re-create the container from .env and verify health (applies .env edits; no image pull)",
    )
    .option("--dir <path>", INSTALL_DIR_DESCRIPTION)
    .action(async (flags: RecreateFlags) => {
      process.exitCode = await options.runRestart(flags)
    })

  program
    .command("logs")
    .description("Show container logs")
    .option("--dir <path>", INSTALL_DIR_DESCRIPTION)
    .option("--follow", "stream new log output until interrupted (ctrl-C)")
    .option("--since <time>", 'only logs newer than this (e.g. "10m", "2h", or a timestamp)')
    .action(async (flags: LogsFlags) => {
      process.exitCode = await options.runLogs(flags)
    })

  program
    .command("down")
    .description("Stop and remove the container — vault data and settings are preserved")
    .option("--dir <path>", INSTALL_DIR_DESCRIPTION)
    .action(async (flags: DownFlags) => {
      process.exitCode = await options.runDown(flags)
    })

  program
    .command("list")
    .description(
      "List the Vault Cortex installs on this machine: name, mode, state, port and folder",
    )
    .action(async () => {
      process.exitCode = await options.runList()
    })

  const memberCommand = program
    .command("member")
    .description(
      "Add, remove or list the people who share this install (their MEMBER_SECRETS entries), or get a person's secret",
    )

  memberCommand
    .command("add")
    .description(
      "Give a person their own secret for the consent page, save it to .env, restart a running server, and copy the secret so you can send it; on a Docker Compose install, only copy the entry to paste",
    )
    .argument(
      "<name>",
      "the person's name, quoted if it has a space; their sign-ins are recorded under it",
    )
    .option("--dir <path>", INSTALL_DIR_DESCRIPTION)
    .option("--show", "print the secret in this terminal instead of copying it")
    .option("--no-clipboard", "don't copy the secret to the clipboard")
    .action(async (name: string, flags: MemberAddFlags) => {
      process.exitCode = await options.runMemberAdd(name, flags)
    })

  memberCommand
    .command("get-secret")
    .description("Copy a person's saved secret to the clipboard, so you can send it")
    .argument("<name>", "the name the person was added under")
    .option("--dir <path>", INSTALL_DIR_DESCRIPTION)
    .option("--show", "print the secret in this terminal instead of copying it")
    .action(async (name: string, flags: MemberGetSecretFlags) => {
      process.exitCode = await options.runMemberGetSecret(name, flags)
    })

  memberCommand
    .command("remove")
    .description(
      "Remove a person's secret from .env and restart a running server, which ends the sign-ins they approved; refused on a Docker Compose install",
    )
    .argument("<name>", "the name the person was added under")
    .option("--dir <path>", INSTALL_DIR_DESCRIPTION)
    .action(async (name: string, flags: MemberFlags) => {
      process.exitCode = await options.runMemberRemove(name, flags)
    })

  memberCommand
    .command("list")
    .description("List the names saved in .env")
    .option("--dir <path>", INSTALL_DIR_DESCRIPTION)
    .action(async (flags: MemberFlags) => {
      process.exitCode = await options.runMemberList(flags)
    })

  program
    .command("get-sync-token")
    .description(
      "Sign in to your Obsidian account and copy the Sync token to the clipboard, or save it to .env",
    )
    .option("--dir <path>", "directory containing .env to update with the token")
    .option("--show", "print the Sync token in this terminal instead of copying it")
    .action(async (flags: GetSyncTokenFlags) => {
      process.exitCode = await options.runGetSyncToken(flags)
    })

  program
    .command("get-auth-token")
    .description(
      "Copy the token your apps ask for (MCP_AUTH_TOKEN in .env) to the clipboard, without showing it",
    )
    .option("--dir <path>", INSTALL_DIR_DESCRIPTION)
    .option("--show", SHOW_AUTH_TOKEN_DESCRIPTION)
    .action(async (flags: GetAuthTokenFlags) => {
      process.exitCode = await options.runGetAuthToken(flags)
    })

  program.action(() => {
    program.help()
  })

  return program
}

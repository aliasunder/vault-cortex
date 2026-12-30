import { createClipboard } from "./adapters/clipboard.js"
import { createDockerRunner } from "./adapters/docker.js"
import { createPrompts } from "./adapters/prompts.js"
import { runConfigure } from "./commands/configure.js"
import { runGetAuthToken } from "./commands/get-auth-token.js"
import { runGetSyncToken } from "./commands/get-sync-token.js"
import { runInit } from "./commands/init.js"
import { runDown, runLogs, runRestart, runStart } from "./commands/lifecycle.js"
import { runList } from "./commands/list.js"
import {
  runMemberAdd,
  runMemberGetSecret,
  runMemberList,
  runMemberRemove,
} from "./commands/member.js"
import { runUpgrade } from "./commands/upgrade.js"
import { buildProgram } from "./program.js"
import { findHiddenSecretReason } from "./rules/secret-visibility.js"

export const run = async (version: string): Promise<void> => {
  const deps = { prompts: createPrompts(), docker: createDockerRunner(), fetchFn: fetch }
  const clipboard = createClipboard()
  const hiddenSecretReason = findHiddenSecretReason({
    outputIsTerminal: process.stdout.isTTY === true,
    env: process.env,
  })
  const program = buildProgram({
    version,
    runInit: (flags) => runInit(flags, { ...deps, hiddenSecretReason }),
    runConfigure: (flags) => runConfigure(flags, deps),
    runUpgrade: (flags) => runUpgrade(flags, deps),
    runStart: (flags) => runStart(flags, deps),
    runRestart: (flags) => runRestart(flags, deps),
    runLogs: (flags) => runLogs(flags, deps),
    runDown: (flags) => runDown(flags, deps),
    runList: () => runList(deps),
    runMemberAdd: (name, flags) => runMemberAdd(name, flags, { ...deps, hiddenSecretReason }),
    runMemberGetSecret: (name, flags) =>
      runMemberGetSecret(name, flags, { ...deps, clipboard, hiddenSecretReason }),
    runMemberRemove: (name, flags) => runMemberRemove(name, flags, deps),
    runMemberList: (flags) => runMemberList(flags, deps),
    runGetSyncToken: (flags) => runGetSyncToken(flags, { ...deps, hiddenSecretReason }),
    runGetAuthToken: (flags) => runGetAuthToken(flags, { ...deps, clipboard, hiddenSecretReason }),
  })
  const hasArguments = process.argv.length > 2

  // Commander treats a run without a command as a mistake: it would print the
  // help to stderr and exit 1. A root action that prints the help instead would
  // turn off Commander's `help` command and its "unknown command" error.
  if (!hasArguments) {
    program.outputHelp()
    return
  }
  await program.parseAsync()
}

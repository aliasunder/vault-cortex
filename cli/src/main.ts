import { createClipboard } from "./adapters/clipboard.js"
import { createDockerRunner } from "./adapters/docker.js"
import { createPrompts } from "./adapters/prompts.js"
import { runConfigure } from "./commands/configure.js"
import { runCopyAuthToken } from "./commands/copy-auth-token.js"
import { runGetSyncToken } from "./commands/get-sync-token.js"
import { runInit } from "./commands/init.js"
import { runDown, runLogs, runRestart, runStart } from "./commands/lifecycle.js"
import { runList } from "./commands/list.js"
import { runMemberAdd, runMemberList, runMemberRemove } from "./commands/member.js"
import { runUpgrade } from "./commands/upgrade.js"
import { buildProgram } from "./program.js"

export const run = async (version: string): Promise<void> => {
  const deps = { prompts: createPrompts(), docker: createDockerRunner(), fetchFn: fetch }
  const clipboard = createClipboard()
  // init and member add print a new secret, and init and start change the
  // user's clipboard, only when standard output is a terminal.
  const outputIsTerminal = process.stdout.isTTY === true
  const program = buildProgram({
    version,
    runInit: (flags) => runInit(flags, { ...deps, clipboard, outputIsTerminal }),
    runConfigure: (flags) => runConfigure(flags, deps),
    runUpgrade: (flags) => runUpgrade(flags, deps),
    runStart: (flags) => runStart(flags, { ...deps, clipboard, outputIsTerminal }),
    runRestart: (flags) => runRestart(flags, deps),
    runLogs: (flags) => runLogs(flags, deps),
    runDown: (flags) => runDown(flags, deps),
    runList: () => runList(deps),
    runMemberAdd: (name, flags) => runMemberAdd(name, flags, { ...deps, outputIsTerminal }),
    runMemberRemove: (name, flags) => runMemberRemove(name, flags, deps),
    runMemberList: (flags) => runMemberList(flags, deps),
    runGetSyncToken: (flags) => runGetSyncToken(flags, deps),
    runCopyAuthToken: (flags) => runCopyAuthToken(flags, { ...deps, clipboard }),
  })
  await program.parseAsync()
}

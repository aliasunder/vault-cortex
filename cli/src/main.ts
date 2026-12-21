import { createDockerRunner } from "./adapters/docker.js"
import { createPrompts } from "./adapters/prompts.js"
import { runConfigure } from "./commands/configure.js"
import { runGetSyncToken } from "./commands/get-sync-token.js"
import { runInit } from "./commands/init.js"
import { runDown, runLogs, runRestart, runStart } from "./commands/lifecycle.js"
import { runList } from "./commands/list.js"
import { runMemberAdd, runMemberList, runMemberRemove } from "./commands/member.js"
import { runUpgrade } from "./commands/upgrade.js"
import { buildProgram } from "./program.js"

export const run = async (version: string): Promise<void> => {
  const deps = { prompts: createPrompts(), docker: createDockerRunner(), fetchFn: fetch }
  // The member commands print a new secret only to a terminal, never to redirected output.
  const memberChangeDeps = { ...deps, outputIsTerminal: process.stdout.isTTY === true }
  const program = buildProgram({
    version,
    runInit: (flags) => runInit(flags, deps),
    runConfigure: (flags) => runConfigure(flags, deps),
    runUpgrade: (flags) => runUpgrade(flags, deps),
    runStart: (flags) => runStart(flags, deps),
    runRestart: (flags) => runRestart(flags, deps),
    runLogs: (flags) => runLogs(flags, deps),
    runDown: (flags) => runDown(flags, deps),
    runList: () => runList(deps),
    runMemberAdd: (name, flags) => runMemberAdd(name, flags, memberChangeDeps),
    runMemberRemove: (name, flags) => runMemberRemove(name, flags, memberChangeDeps),
    runMemberList: (flags) => runMemberList(flags, deps),
    runGetSyncToken: (flags) => runGetSyncToken(flags, deps),
  })
  await program.parseAsync()
}

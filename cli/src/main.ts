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

export const run = async (version: string): Promise<void> => {
  const deps = { prompts: createPrompts(), docker: createDockerRunner(), fetchFn: fetch }
  const clipboard = createClipboard()
  // With redirected output, no command shows a secret, and init, start and
  // member add on a CLI install leave the clipboard alone.
  const outputIsTerminal = process.stdout.isTTY === true
  const program = buildProgram({
    version,
    runInit: (flags) => runInit(flags, { ...deps, clipboard, outputIsTerminal }),
    runConfigure: (flags) => runConfigure(flags, { ...deps, clipboard }),
    runUpgrade: (flags) => runUpgrade(flags, { ...deps, clipboard }),
    runStart: (flags) => runStart(flags, { ...deps, clipboard, outputIsTerminal }),
    runRestart: (flags) => runRestart(flags, { ...deps, clipboard }),
    runLogs: (flags) => runLogs(flags, deps),
    runDown: (flags) => runDown(flags, deps),
    runList: () => runList(deps),
    runMemberAdd: (name, flags) =>
      runMemberAdd(name, flags, { ...deps, clipboard, outputIsTerminal }),
    runMemberGetSecret: (name, flags) =>
      runMemberGetSecret(name, flags, { ...deps, clipboard, outputIsTerminal }),
    runMemberRemove: (name, flags) => runMemberRemove(name, flags, deps),
    runMemberList: (flags) => runMemberList(flags, deps),
    runGetSyncToken: (flags) => runGetSyncToken(flags, { ...deps, clipboard, outputIsTerminal }),
    runGetAuthToken: (flags) => runGetAuthToken(flags, { ...deps, clipboard, outputIsTerminal }),
  })
  await program.parseAsync()
}

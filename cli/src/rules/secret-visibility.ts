/** Decides whether a command may show a secret, and words what it says instead. */

/** Why a command doesn't show a secret. */
export type HiddenSecretReason =
  | { kind: "agent"; variable: string }
  | { kind: "not-a-terminal" }
  /** Set by init, which answers its own questions with --yes, so nobody is expected to read the output. */
  | { kind: "yes-flag" }

/**
 * Variables that AI agents set in the shells they run commands in. A terminal
 * is no proof of a person, because some agents run commands in one of their own.
 * - The list follows @vercel/detect-agent 2.0.2
 *   (https://www.npmjs.com/package/@vercel/detect-agent), plus Cline's variable.
 * - CURSOR_TRACE_ID, REPL_ID and OPENCODE_CLIENT are left out, because a
 *   person's own terminal in Cursor, Replit or OpenCode has them too.
 */
const AGENT_VARIABLES = [
  "AI_AGENT",
  "CLAUDECODE",
  "CLAUDE_CODE",
  "GEMINI_CLI",
  "CURSOR_AGENT",
  "CODEX_THREAD_ID",
  "CODEX_CI",
  "CODEX_SANDBOX",
  "OPENCODE",
  "COPILOT_CLI",
  "COPILOT_AGENT_SESSION_ID",
  "ANTIGRAVITY_AGENT",
  "AUGMENT_AGENT",
  "CLINE_ACTIVE",
]

const findAgentVariable = (
  env: Readonly<Record<string, string | undefined>>,
): string | undefined => {
  // Cursor doesn't always set CURSOR_AGENT. CURSOR_EXTENSION_HOST_ROLE has other values in a person's terminal.
  if (env.CURSOR_EXTENSION_HOST_ROLE === "agent-exec") return "CURSOR_EXTENSION_HOST_ROLE"
  return AGENT_VARIABLES.find((name) => env[name])
}

/**
 * Why this run may not show a secret, or undefined when a person at a terminal
 * reads its output. It stops a secret from landing in a chat or a log by
 * accident. An agent can still read the .env.
 */
export const findHiddenSecretReason = (params: {
  outputIsTerminal: boolean
  env: Readonly<Record<string, string | undefined>>
}): HiddenSecretReason | undefined => {
  const agentVariable = findAgentVariable(params.env)

  if (agentVariable) return { kind: "agent", variable: agentVariable }
  if (!params.outputIsTerminal) return { kind: "not-a-terminal" }
  return undefined
}

/** The reason as the end of a sentence. The variable's name lets a person whose terminal has it find out why. */
export const describeHiddenSecretReason = (reason: HiddenSecretReason): string => {
  switch (reason.kind) {
    case "agent":
      return `because an AI agent ran this command (${reason.variable} is set)`
    case "not-a-terminal":
      return "because the output doesn't go to a terminal window"
    case "yes-flag":
      return "because init ran with --yes"
  }
}

/** The command that shows a secret. It names a person, because an agent that ran it would get the same answer again. */
const describeShowCommand = (showCommand: string): string => {
  return `A person can see it with this command, in a terminal window on the computer where the server runs:\n  ${showCommand}`
}

/**
 * What a command prints in place of a saved secret. An agent also gets a
 * warning about opening the file, because the text gives it the file's path.
 */
export const describeHiddenSecret = (params: {
  /** What the sentence calls the secret, such as "The auth token". */
  secretName: string
  targetDir: string
  reason: HiddenSecretReason
  /** The command that shows the secret, and copies it with --copy added. */
  showCommand: string
}): string => {
  const { secretName, targetDir, reason, showCommand } = params
  const fileWarning =
    reason.kind === "agent" ? " Opening that file would put it in the agent's chat." : ""
  return (
    `${secretName} is saved in ${targetDir}/.env. It isn't shown here, ${describeHiddenSecretReason(reason)}.${fileWarning}\n` +
    `${describeShowCommand(showCommand)}\n` +
    "To copy it without showing it, add --copy."
  )
}

/** The error of --copy when no clipboard program took the secret, as over SSH or on a Linux desktop with none installed. */
export const describeCopyFailed = (params: { secretName: string; showCommand: string }): string => {
  const { secretName, showCommand } = params
  return `${secretName} wasn't copied: the clipboard can't be reached from here.\n${describeShowCommand(showCommand)}`
}

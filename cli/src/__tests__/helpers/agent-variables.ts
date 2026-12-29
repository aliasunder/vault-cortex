import { vi } from "vitest"

/**
 * The variables the CLI takes an AI agent by. Owned by the tests, whose own
 * shell has some of them when an agent runs the suite.
 */
export const AGENT_VARIABLES: ReadonlyArray<string> = [
  "AI_AGENT",
  "CLAUDECODE",
  "CLAUDE_CODE",
  "GEMINI_CLI",
  "CURSOR_AGENT",
  "CURSOR_EXTENSION_HOST_ROLE",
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

/** Unsets them until vi.unstubAllEnvs(), so a test sees what a person's terminal has. */
export const clearAgentVariables = (): void => {
  for (const variable of AGENT_VARIABLES) vi.stubEnv(variable, undefined)
}

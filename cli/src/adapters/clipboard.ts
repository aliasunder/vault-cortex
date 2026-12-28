/** Puts text on this computer's clipboard through the program its system has for that. */

import { spawnSync } from "node:child_process"
import { accessSync, constants } from "node:fs"
import { delimiter, join, win32 } from "node:path"

export type Clipboard = {
  /**
   * Whether this computer has a clipboard program the CLI can try. A program
   * that is found can still fail, for example inside an agent's sandbox.
   */
  hasProgram: () => boolean
  /** Puts the text on the clipboard. False when no program took it. */
  write: (text: string) => boolean
}

type ClipboardProgram = { command: string; args: ReadonlyArray<string> }

type Environment = Readonly<Record<string, string | undefined>>

/** Long enough for a slow screen; without a limit, one that never answers would hang the command. */
const PROGRAM_TIMEOUT_MS = 5000

const isOnPath = (programName: string, env: Environment): boolean => {
  const pathFolders = (env.PATH ?? "").split(delimiter).filter(Boolean)
  return pathFolders.some((folder) => {
    try {
      accessSync(join(folder, programName), constants.X_OK)
      return true
    } catch {
      // Most folders on PATH don't hold the program, which is no error.
      return false
    }
  })
}

/**
 * The programs a Linux computer can copy with, best first:
 * - in WSL, clip.exe reaches the Windows clipboard, where the user's browser is;
 * - wl-copy and xclip or xsel each need the variable that names their screen.
 *   Over SSH with X forwarding, DISPLAY names the user's own screen, so the X
 *   programs stay. WAYLAND_DISPLAY then names the screen of the other computer.
 */
const listLinuxPrograms = (env: Environment): ClipboardProgram[] => {
  const overSsh = Boolean(env.SSH_CONNECTION)
  const candidates = [
    { usable: Boolean(env.WSL_DISTRO_NAME) && !overSsh, command: "clip.exe", args: [] },
    { usable: Boolean(env.WAYLAND_DISPLAY) && !overSsh, command: "wl-copy", args: [] },
    { usable: Boolean(env.DISPLAY), command: "xclip", args: ["-selection", "clipboard"] },
    { usable: Boolean(env.DISPLAY), command: "xsel", args: ["--clipboard", "--input"] },
  ]
  return candidates
    .filter(({ usable, command }) => usable && isOnPath(command, env))
    .map(({ command, args }) => ({ command, args }))
}

/**
 * The clipboard programs to try on this computer, in order. macOS and Windows
 * programs write the clipboard of the computer they run on, so over SSH they
 * would copy to a screen the user isn't sitting at. Both get their full path:
 * Windows looks for a bare name in the current folder first, and a planted
 * program there would receive the text.
 */
const listPrograms = (platform: NodeJS.Platform, env: Environment): ClipboardProgram[] => {
  if (platform === "linux") return listLinuxPrograms(env)
  if (env.SSH_CONNECTION) return []
  if (platform === "darwin") return [{ command: "/usr/bin/pbcopy", args: [] }]
  if (platform === "win32" && env.SystemRoot) {
    return [{ command: win32.join(env.SystemRoot, "System32", "clip.exe"), args: [] }]
  }
  return []
}

/**
 * Runs one program with the text on its standard input, because other users
 * can read a program's arguments. Its output is ignored for two reasons:
 * - some clipboard programs print the text, in an encoded form, for the terminal to copy;
 * - xclip and wl-copy leave a process running that would hold a pipe open.
 */
const copyWith = (program: ClipboardProgram, text: string): boolean => {
  const result = spawnSync(program.command, program.args, {
    input: text,
    stdio: ["pipe", "ignore", "ignore"],
    timeout: PROGRAM_TIMEOUT_MS,
  })
  return !result.error && result.status === 0
}

export const createClipboard = (
  params: { platform?: NodeJS.Platform; env?: Environment } = {},
): Clipboard => {
  const { platform = process.platform, env = process.env } = params
  return {
    hasProgram: () => listPrograms(platform, env).length > 0,
    write: (text) => listPrograms(platform, env).some((program) => copyWith(program, text)),
  }
}

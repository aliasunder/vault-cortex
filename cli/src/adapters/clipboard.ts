/** Puts text on this computer's clipboard through the program its system has for that. */

import { spawnSync } from "node:child_process"
import { accessSync, constants, statSync } from "node:fs"
import { delimiter, isAbsolute, join, win32 } from "node:path"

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

/** Long enough for a slow X or Wayland display. Without a limit, a display that never answers would hang the command. */
const PROGRAM_TIMEOUT_MS = 5000

const isExecutableFile = (filePath: string): boolean => {
  try {
    accessSync(filePath, constants.X_OK)
    // A folder passes the check above too.
    return statSync(filePath).isFile()
  } catch {
    // Most folders on PATH don't hold the program, which is no error.
    return false
  }
}

/**
 * The path of a program on PATH. Running the program would also tell whether it
 * is there, but would change the clipboard.
 */
const findOnPath = (programName: string, env: Environment): string | undefined => {
  // An empty or relative entry leads to the current folder, where a planted
  // program could be.
  const pathFolders = (env.PATH ?? "").split(delimiter).filter(isAbsolute)
  return pathFolders.map((folder) => join(folder, programName)).find(isExecutableFile)
}

/**
 * The programs a Linux computer can copy with, best first:
 * - clip.exe, in WSL, writes the Windows clipboard, where the user's browser is;
 * - wl-copy needs WAYLAND_DISPLAY, which names a Wayland display;
 * - xclip and xsel need DISPLAY, which names an X display.
 * Over SSH, clip.exe and wl-copy are left out, because they would copy on the
 * computer the user connected to. xclip and xsel stay, because with X
 * forwarding DISPLAY names the display the user sits at.
 */
const listLinuxPrograms = (env: Environment): ClipboardProgram[] => {
  const overSsh = Boolean(env.SSH_CONNECTION)
  const candidates = [
    { usable: Boolean(env.WSL_DISTRO_NAME) && !overSsh, name: "clip.exe", args: [] },
    { usable: Boolean(env.WAYLAND_DISPLAY) && !overSsh, name: "wl-copy", args: [] },
    { usable: Boolean(env.DISPLAY), name: "xclip", args: ["-selection", "clipboard"] },
    { usable: Boolean(env.DISPLAY), name: "xsel", args: ["--clipboard", "--input"] },
  ]
  return candidates.flatMap(({ usable, name, args }) => {
    const command = usable ? findOnPath(name, env) : undefined
    return command ? [{ command, args }] : []
  })
}

/**
 * The clipboard programs to try on this computer, in order. pbcopy and
 * clip.exe come with macOS and Windows, so only a Linux program is looked up.
 * - Over SSH, pbcopy and clip.exe would write the clipboard of a computer the
 *   user isn't sitting at, so neither is tried.
 * - Every program gets its full path, because a bare name can be looked up in
 *   the current folder, and a planted program there would receive the text.
 *   Without SystemRoot, which clip.exe's path starts from, Windows gets no
 *   program.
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
 * - some computers replace xclip or wl-copy with a script that prints the text,
 *   base64-encoded, for the terminal to copy, which would show the token;
 * - xclip and wl-copy leave a process running that would hold an output pipe
 *   open, and spawnSync would wait for it until the time limit.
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

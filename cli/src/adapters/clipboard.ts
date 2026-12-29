/** Puts text on this computer's clipboard through the program its system has for that. */

import { spawnSync } from "node:child_process"
import { win32 } from "node:path"

export type Clipboard = {
  /** Puts the text on the clipboard. False when no program took it. */
  write: (text: string) => boolean
}

type ClipboardProgram = { command: string; args: ReadonlyArray<string> }

type Environment = Readonly<Record<string, string | undefined>>

/** Long enough for a slow X or Wayland display. Without a limit, a display that never answers would hang the command. */
const PROGRAM_TIMEOUT_MS = 5000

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
    { usable: Boolean(env.WSL_DISTRO_NAME) && !overSsh, command: "clip.exe", args: [] },
    { usable: Boolean(env.WAYLAND_DISPLAY) && !overSsh, command: "wl-copy", args: [] },
    { usable: Boolean(env.DISPLAY), command: "xclip", args: ["-selection", "clipboard"] },
    { usable: Boolean(env.DISPLAY), command: "xsel", args: ["--clipboard", "--input"] },
  ]
  return candidates.filter(({ usable }) => usable)
}

/**
 * The clipboard programs to try on this computer, in order.
 * - Over SSH, pbcopy and clip.exe would write the clipboard of a computer the
 *   user isn't sitting at, so neither is tried.
 * - On Windows, clip.exe gets its full path, because Windows looks a bare name up
 *   in the current folder first, and a planted program there would receive the
 *   text. Without SystemRoot, which the path starts from, there is no program.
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
 * - some computers replace xclip or wl-copy with a script that prints the text
 *   in an OSC 52 sequence, base64-encoded, for the terminal to copy, which would
 *   put the secret in this command's output;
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
    write: (text) => listPrograms(platform, env).some((program) => copyWith(program, text)),
  }
}

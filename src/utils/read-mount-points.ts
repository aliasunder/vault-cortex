import { readFile } from "node:fs/promises"

/** Where Linux lists the mounts that this process sees.
 *  Format: https://man7.org/linux/man-pages/man5/proc_pid_mountinfo.5.html */
const MOUNT_INFO_PATH = "/proc/self/mountinfo"

/** The kernel writes a space, a tab, a line break and a backslash in a path as a
 *  backslash and three octal digits, such as `\040` for a space. */
const ESCAPED_CHARACTER = /\\(?<octalCode>[0-7]{3})/g

const decodeMountPoint = (escapedPath: string): string => {
  return escapedPath.replaceAll(ESCAPED_CHARACTER, (_escape, octalCode: string) => {
    return String.fromCharCode(Number.parseInt(octalCode, 8))
  })
}

const parseMountPoint = (mountInfoLine: string): string => {
  const [_mountId, _parentId, _device, _root, mountPoint] = mountInfoLine.split(" ")

  if (!mountPoint) throw new Error(`${MOUNT_INFO_PATH} has a line without a mount point`)
  return decodeMountPoint(mountPoint)
}

/** The path of every mount that this process sees. Throws where the kernel offers
 *  no list, as on macOS. */
export const readMountPoints = async (): Promise<string[]> => {
  const mountInfo = await readFile(MOUNT_INFO_PATH, "utf8")

  return mountInfo.trimEnd().split("\n").map(parseMountPoint)
}

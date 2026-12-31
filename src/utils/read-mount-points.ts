import { readFile } from "node:fs/promises"

/** Where Linux lists the mounts that this process sees.
 *  Format: https://man7.org/linux/man-pages/man5/proc_pid_mountinfo.5.html */
const MOUNT_INFO_PATH = "/proc/self/mountinfo"

const parseMountPoint = (mountInfoLine: string): string => {
  const [_mountId, _parentId, _device, _root, mountPoint] = mountInfoLine.split(" ")

  if (!mountPoint) throw new Error(`${MOUNT_INFO_PATH} has a line without a mount point`)
  return mountPoint
}

/** The path of every mount that this process sees, in the kernel's spelling,
 *  which writes a space as `\040`. Throws where the kernel offers no list, as on
 *  macOS. */
export const readMountPoints = async (): Promise<string[]> => {
  const mountInfo = await readFile(MOUNT_INFO_PATH, "utf8")

  return mountInfo.trimEnd().split("\n").map(parseMountPoint)
}

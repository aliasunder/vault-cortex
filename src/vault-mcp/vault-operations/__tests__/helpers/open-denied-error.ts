/** The error Node raises for a file the process has no permission to open, for a
 *  whole-error comparison. */
export const openDeniedError = (path: string): Error => {
  return Object.assign(new Error(`EACCES: permission denied, open '${path}'`), {
    errno: -13,
    code: "EACCES",
    syscall: "open",
    path,
  })
}

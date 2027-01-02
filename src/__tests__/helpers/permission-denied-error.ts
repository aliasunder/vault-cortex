/** The error Node raises when a system call is refused for lack of permission, for a
 *  whole-error comparison. */
export const permissionDeniedError = (params: { syscall: string; path: string }): Error => {
  const { syscall, path } = params
  return Object.assign(new Error(`EACCES: permission denied, ${syscall} '${path}'`), {
    errno: -13,
    code: "EACCES",
    syscall,
    path,
  })
}

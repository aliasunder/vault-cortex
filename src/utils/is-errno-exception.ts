/** Runtime type guard for an error with a string `code`: Node.js system errors (ENOENT, EEXIST,
 *  EACCES) and other libraries' coded errors, such as SQLite's SQLITE_*.
 *  Narrows an unknown catch value to `NodeJS.ErrnoException`, optionally matching
 *  a specific `code` literal. When `code` is supplied, the return type narrows
 *  `error.code` to that literal — so downstream branches don't need a second check. */
export const isErrnoException = <C extends string = string>(
  error: unknown,
  code?: C,
): error is NodeJS.ErrnoException & { code: C } =>
  error instanceof Error &&
  "code" in error &&
  typeof error.code === "string" &&
  (code === undefined || error.code === code)

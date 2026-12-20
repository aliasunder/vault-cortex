/** The first value of a header that holds a single value (a session ID, an
 *  Origin), which Express types as possibly repeated. A list header such as
 *  Forwarded joins its lines instead (client-ip.ts). */
export const headerAsString = (value: string | string[] | undefined): string | undefined =>
  Array.isArray(value) ? value[0] : value

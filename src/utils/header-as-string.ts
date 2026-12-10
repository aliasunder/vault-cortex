/** Coerces multi-value Express headers (string[]) to a single string. */
export const headerAsString = (value: string | string[] | undefined): string | undefined =>
  Array.isArray(value) ? value[0] : value

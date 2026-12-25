/** Matches the timestamp src/logger.ts puts on each line: an ISO 8601 date and
 *  time with milliseconds and a numeric offset, such as
 *  2026-01-05T09:30:00.000-05:00. */
export const ISO_TIMESTAMP_PATTERN = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}[+-]\d{2}:\d{2}$/

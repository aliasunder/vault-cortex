/** Matches a lowercase UUID such as the request and sign-in IDs the server
 *  logs. */
export const UUID_PATTERN = /^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/

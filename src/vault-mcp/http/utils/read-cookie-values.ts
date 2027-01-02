/** Every value a request's Cookie header holds under one name, in the order the browser sent
 *  them. Another site on the same host can set a second cookie with that name, and no browser
 *  says which cookie came from where. */
export const readCookieValues = (cookieHeader: string | undefined, name: string): string[] => {
  const pairs = (cookieHeader ?? "").split(";").map((pair) => pair.trim())
  const prefix = `${name}=`
  return pairs.filter((pair) => pair.startsWith(prefix)).map((pair) => pair.slice(prefix.length))
}

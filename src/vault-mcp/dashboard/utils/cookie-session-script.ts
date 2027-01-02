import { SHOW_NOT_KEPT_NOTICE } from "./not-kept-notice.js"

/** Stands after the `#` of the address that a right password leads to on https. */
export const SIGNED_IN_MARK = "signed-in"

/** Browser code that takes the mark off the address again. The sign-in page at a marked
 *  address means that the browser kept no cookie: it blocks them, or it is Safari at
 *  http://localhost with an https server behind a tunnel. */
export const COOKIE_SESSION_SCRIPT = `
  if (location.hash === '#${SIGNED_IN_MARK}') {
    history.replaceState(null, '', location.pathname + location.search);
    ${SHOW_NOT_KEPT_NOTICE}
  }
`

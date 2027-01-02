/** What the sign-in page says when the browser keeps no session, although the password was
 *  right. Without it, the page would only come back. */

const NOTICE_ID = "sign-in-not-kept"

/** Hidden until SHOW_NOT_KEPT_NOTICE runs. */
export const renderNotKeptNotice = (html: string): string => {
  return `<div class="error" id="${NOTICE_ID}" role="status" hidden>${html}</div>`
}

/** Browser code that shows the notice. Only the sign-in page has one. */
export const SHOW_NOT_KEPT_NOTICE = `document.getElementById('${NOTICE_ID}')?.removeAttribute('hidden');`

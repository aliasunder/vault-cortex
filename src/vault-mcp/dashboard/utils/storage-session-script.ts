/** Browser code for a dashboard at http://localhost, where the browser's storage keeps the
 *  session and not a cookie (dashboard/session-transport.ts). It does what a browser does by
 *  itself with a cookie: it sends the session's ID with each request, and shows the answer. */

import { SHOW_NOT_KEPT_NOTICE } from "./not-kept-notice.js"

/** Carries the session's ID to the server. In an answer it names a new session, and its
 *  empty value says that the one sent no longer counts. */
export const SESSION_HEADER = "X-Dashboard-Session"

/** - The ID is in the storage that all tabs share, also for a short session, so that signing
 *    out in one tab signs the whole browser out. The server ends a short session by itself.
 *  - An address is always opened without the ID, so the server answers with the sign-in page.
 *    This code then fetches the same address with the ID and writes the whole answer into the
 *    tab. Written, and not put into the page, the answer runs its own script.
 *  - The same code runs again in each written answer, in a block of its own
 *    (collectPageCode). `dashboardIsShown` stays true until the browser opens an address, and
 *    keeps a written answer from fetching itself. `document.open()` removes the listeners of
 *    the page before, those on `window` included
 *    (https://html.spec.whatwg.org/multipage/dynamic-markup-insertion.html#document-open-steps).
 *  - The listener for forms has to come after the one that shows a pressed button
 *    (renderPressedButtonScript in http/utils/form-scripts.ts), which stops a second press. */
export const STORAGE_SESSION_SCRIPT = `
  const sessionKey = 'vault-cortex-dashboard-session';
  const readSessionId = () => localStorage.getItem(sessionKey);
  // A browser that blocks site data for this address throws at each read.
  const keepsSiteData = () => {
    try {
      readSessionId();
      return true;
    } catch (error) {
      console.error(error);
      return false;
    }
  };
  const buildScrollKey = () => 'vault-cortex-dashboard-scroll ' + location.pathname + location.search;

  const send = async (address, options) => {
    const sentId = readSessionId();
    const answer = await fetch(address, {
      ...options,
      headers: sentId ? { '${SESSION_HEADER}': sentId } : {},
    });
    // Another tab may have signed in again meanwhile, and its new ID has to stay.
    if (answer.headers.get('${SESSION_HEADER}') === '' && readSessionId() === sentId) {
      localStorage.removeItem(sessionKey);
    }
    return answer;
  };

  const show = async (answer, scrollPosition) => {
    const html = await answer.text();
    window.dashboardIsShown = true;
    document.open();
    document.write(html);
    document.close();
    // A browser follows autofocus in the first document it finds it in, and in no later one
    // that is written into the same tab.
    const field = document.querySelector('[autofocus]');
    if (field) field.focus();
    else window.scrollTo(0, scrollPosition);
  };

  const openAddress = async (scrollPosition) => {
    document.body.hidden = true;
    try {
      const answer = await send(location.href);
      // The answer came from another address, as /dashboard leads to its first section. The
      // tab goes there, so that it names the page it shows.
      if (answer.redirected) location.replace(answer.url);
      else await show(answer, scrollPosition);
    } catch (error) {
      console.error(error);
      document.body.hidden = false;
    }
  };

  const sendForm = async (form, submitter) => {
    const fields = new URLSearchParams(new FormData(form, submitter));
    // Not form.action, because a button of that name would stand in for the address.
    const address = form.getAttribute('action') ?? location.href;
    try {
      const answer = await send(address, { method: 'POST', body: fields });
      const newId = answer.headers.get('${SESSION_HEADER}');
      if (newId) {
        localStorage.setItem(sessionKey, newId);
        await openAddress(0);
        return;
      }
      if (answer.redirected) {
        location.assign(answer.url);
        return;
      }
      // The form posted to another address than the tab's. The tab takes that one, as after a
      // form that the browser sends itself.
      if (answer.url !== location.origin + location.pathname + location.search) {
        history.replaceState(null, '', answer.url);
      }
      await show(answer, 0);
    } catch (error) {
      // The server can't be reached. The browser's own page for that says so.
      console.error(error);
      location.reload();
    }
  };

  document.addEventListener('submit', (event) => {
    if (event.defaultPrevented || event.target.method !== 'post') return;
    event.preventDefault();
    sendForm(event.target, event.submitter);
  });

  // A written document has no position of its own for the browser to keep.
  window.addEventListener('pagehide', () => {
    if (window.dashboardIsShown) sessionStorage.setItem(buildScrollKey(), String(window.scrollY));
  });

  if (!keepsSiteData()) {
    ${SHOW_NOT_KEPT_NOTICE}
  } else if (readSessionId() && !window.dashboardIsShown) {
    const [visit] = performance.getEntriesByType('navigation');
    const isReturn = visit?.type === 'back_forward' || visit?.type === 'reload';
    openAddress(isReturn ? Number(sessionStorage.getItem(buildScrollKey()) ?? 0) : 0);
  }
`

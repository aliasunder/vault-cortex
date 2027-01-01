/** Browser code for a dashboard at http://localhost, where the browser's storage keeps the
 *  session and not a cookie (dashboard/session-transport.ts). It does what a browser does by
 *  itself with a cookie: it sends the session's ID with each request, and shows the answer. */

/** Carries the session's ID to the server. In an answer it names a new session, and its
 *  empty value says that the one sent no longer counts. */
export const SESSION_HEADER = "X-Dashboard-Session"

/** - An address is always opened without the ID, so the server answers with the sign-in page.
 *    This code then fetches the same address with the ID and writes the whole answer into the
 *    tab. Written, and not put into the page, the answer runs its own script.
 *  - The same code runs again in each written answer. `dashboardIsShown` stays true until the
 *    browser opens an address, and keeps a written answer from fetching itself. The listeners
 *    of a document go when the next one is written.
 *  - The listener for forms has to come after the one that shows a pressed button
 *    (renderPressedButtonScript in http/utils/form-scripts.ts), which stops a second press. */
export const STORAGE_SESSION_SCRIPT = `
  const sessionKey = 'vault-cortex-dashboard-session';
  const stores = [sessionStorage, localStorage];
  const readSessionId = () => sessionStorage.getItem(sessionKey) ?? localStorage.getItem(sessionKey);
  const toScrollKey = () => 'vault-cortex-dashboard-scroll ' + location.pathname + location.search;

  const send = async (address, options) => {
    const sentId = readSessionId();
    const answer = await fetch(address, {
      ...options,
      headers: sentId ? { '${SESSION_HEADER}': sentId } : {},
    });
    if (answer.headers.get('${SESSION_HEADER}') === '') {
      // Another tab may have signed in again meanwhile, and its new ID has to stay.
      for (const store of stores) {
        if (store.getItem(sessionKey) === sentId) store.removeItem(sessionKey);
      }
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
        for (const store of stores) store.removeItem(sessionKey);
        (fields.has('stay_signed_in') ? localStorage : sessionStorage).setItem(sessionKey, newId);
        await openAddress(0);
        return;
      }
      if (answer.redirected) {
        location.assign(answer.url);
        return;
      }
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
  history.scrollRestoration = 'manual';
  window.addEventListener('pagehide', () => {
    if (window.dashboardIsShown) sessionStorage.setItem(toScrollKey(), String(window.scrollY));
  });

  if (readSessionId() && !window.dashboardIsShown) {
    const [visit] = performance.getEntriesByType('navigation');
    const isReturn = visit?.type === 'back_forward' || visit?.type === 'reload';
    openAddress(isReturn ? Number(sessionStorage.getItem(toScrollKey())) : 0);
  }
`

/** Browser code for the forms on the pages a person sees. The forms also work without
 *  it. */

/** How long a press keeps the buttons off, unless the page passes its own time.
 *  - The next page normally replaces this one sooner.
 *  - The buttons have to work again when the person stopped the loading or pressed
 *    Back, or when an app link opened the app outside the browser.
 *  - A press while a slower page is still loading cancels that load, so a page whose
 *    answer can take longer passes a longer time. */
const DEFAULT_PRESSED_STATE_MS = 10_000

/** Browser code that shows a press registered, and stops a second press from
 *  sending the form again. It works on every form of the page.
 *  - Every form submission must identify a submit button in `event.submitter`, and
 *    that button needs its pressed text in `data-pressed`.
 *  - The buttons are dimmed by the page's `sent` style, not disabled, because a
 *    browser leaves a disabled button's `action` value out of the form.
 *  - The browser raises `submit` only once the form's required fields are filled
 *    in, so pressing a button before that changes nothing. A button with
 *    `formnovalidate`, such as Deny, skips that check.
 *  - A form with `data-feedback-reset="departure"` also restores its feedback
 *    when the page leaves. Other forms keep their timeout. */
export const renderPressedButtonScript = (pressedStateMs = DEFAULT_PRESSED_STATE_MS): string => {
  return `
  document.addEventListener('submit', (event) => {
    if (event.defaultPrevented) return;
    const form = event.target;

    if (form.classList.contains('sent')) {
      event.preventDefault();
      return;
    }
    const button = event.submitter;
    const label = button.textContent;
    button.textContent = button.dataset.pressed;
    form.classList.add('sent');
    const restoreFeedback = () => {
      clearTimeout(timer);
      window.removeEventListener('pagehide', restoreFeedback);
      button.textContent = label;
      form.classList.remove('sent');
    };
    const timer = setTimeout(restoreFeedback, ${pressedStateMs});

    if (form.dataset.feedbackReset === 'departure') {
      window.addEventListener('pagehide', restoreFeedback, { once: true });
    }
  });
`
}

/** Browser code for the button of renderTokenInput, which shows and hides the typed
 *  token. A browser that translates the page puts the button's text in elements of its
 *  own, and a press then lands on one of those, so the script accepts a press on the
 *  button or on anything inside it. */
export const SHOW_TOKEN_SCRIPT = `
  document.addEventListener('click', (event) => {
    const showButton = event.target.closest('.reveal');

    if (!showButton) return;
    const tokenInput = showButton.form.elements[showButton.dataset.shows];
    const isMasked = tokenInput.type === 'password';
    tokenInput.type = isMasked ? 'text' : 'password';
    showButton.textContent = isMasked ? 'Hide' : 'Show';
  });
`

/** Browser code that makes the tab forget the form that opened this page. Replacing the
 *  tab's history entry does that, also with the same address. A reload would otherwise
 *  send that form again, with everything typed into it, however long ago. Safari still
 *  sends the form on a reload. There the script helps only when the person leaves the page
 *  and comes back to it. The address stays whole, because what stands after its `?` can be
 *  a search that a reload has to repeat. */
export const FORGET_FORM_SCRIPT = `history.replaceState(null, '', location.href);`

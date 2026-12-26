/** How long a press keeps the buttons off. The next page normally replaces this
 *  one sooner. The buttons have to work again when the person stopped the loading
 *  or pressed Back, or when an app link opened the app outside the browser. A
 *  press while a slower page is still loading cancels that load. */
const PRESSED_STATE_MS = 10_000

/** Browser code that shows a press registered, and stops a second press from
 *  sending a request the server has already answered.
 *  - The pressed button's text comes from `pressedLabels`, by the button's value.
 *  - The buttons are dimmed by the page's `sent` style, not disabled, because a
 *    browser leaves a disabled button's `action` value out of the form.
 *  - The browser raises `submit` only once the form's required fields are filled
 *    in, so pressing a button before that changes nothing.
 *  - Without this script the form still works. */
export const pressedButtonScript = ({
  formSelector,
  pressedLabels,
}: {
  /** Selects a form that comes before the script on the page. */
  formSelector: string
  pressedLabels: Readonly<Record<string, string>>
}): string => `
  document.querySelector('${formSelector}').addEventListener('submit', (event) => {
    const form = event.target;

    if (form.classList.contains('sent')) {
      event.preventDefault();
      return;
    }
    const button = event.submitter;
    const label = button.textContent;
    button.textContent = ${JSON.stringify(pressedLabels)}[button.value];
    form.classList.add('sent');
    setTimeout(() => {
      button.textContent = label;
      form.classList.remove('sent');
    }, ${PRESSED_STATE_MS});
  });
`

/** The HTML shared by the pages a person sees. Each page brings its own style. */

/** The document around a page. `title`, `style` and `bodyHtml` go in as they are, so
 *  the caller escapes whatever came from a request. */
export const renderPageShell = ({
  title,
  style,
  bodyHtml,
}: {
  title: string
  style: string
  bodyHtml: string
}): string => {
  return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>${title} — Vault Cortex</title>
<style>${style}</style>
</head>
<body>
<main class="card">
${bodyHtml}
</main>
</body>
</html>`
}

/** A masked field for a token, with a button that shows what was typed.
 *  - Its form name is `token`. The button finds it by that name, so the field has to
 *    be in a form.
 *  - Pass `id` when a `<label for>` names the field. The consent page has none, so
 *    that no link can put the focus in its field.
 *  - `placeholder` and `id` go in as they are, so each page passes fixed text.
 *  - Each page styles its classes, `token-input` and `reveal`. */
export const renderTokenInput = ({
  placeholder,
  id,
}: {
  placeholder: string
  id?: string
}): string => {
  const idAttribute = id ? ` id="${id}"` : ""
  return `<div class="token-input">
    <input type="password"${idAttribute} name="token" placeholder="${placeholder}" required autocomplete="off">
    <button type="button" class="reveal" aria-label="Show or hide token" onclick="var tokenInput=this.form.elements.token;var hidden=tokenInput.type==='password';tokenInput.type=hidden?'text':'password';this.textContent=hidden?'Hide':'Show'">Show</button>
  </div>`
}

/** The page a browser gets when a sign-in request ends without going on to the
 *  app (refused, denied or no longer open), or when the sign-ins page is opened at
 *  another address than the server's own. unknown-client-page.ts,
 *  unusable-document-page.ts, closed-request-page.ts, consent-page.ts and
 *  sign-ins-page.ts write its text. */

/** `title` and `bodyHtml` go into the page as they are, so the caller escapes
 *  whatever came from a request. */
export const renderSignInProblemPage = ({
  title = "This sign-in can't continue",
  bodyHtml,
}: {
  title?: string
  bodyHtml: string
}): string => {
  return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>${title} — Vault Cortex</title>
<style>
  *{box-sizing:border-box;margin:0;padding:0}
  body{font-family:system-ui,-apple-system,sans-serif;background:#0f1117;color:#e4e4e7;display:flex;justify-content:center;align-items:center;min-height:100vh;padding:1rem}
  .card{background:#1c1c22;border:1px solid #2e2e38;border-radius:12px;padding:2rem;max-width:480px;width:100%}
  h1{font-size:1.25rem;margin-bottom:1rem;color:#fafafa}
  p{font-size:.9rem;line-height:1.5;margin-bottom:1rem}
  ul{font-size:.9rem;line-height:1.5;padding-left:1.25rem}
  li{margin-bottom:.5rem}
  code{font-family:ui-monospace,SFMono-Regular,Menlo,monospace;font-size:.85rem;background:#0f1117;border:1px solid #2e2e38;border-radius:4px;padding:0 .3rem;overflow-wrap:anywhere}
</style>
</head>
<body>
<div class="card">
  <h1>${title}</h1>
  ${bodyHtml}
</div>
</body>
</html>`
}

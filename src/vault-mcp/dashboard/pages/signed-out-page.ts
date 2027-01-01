/** The page after signing out, inside the card. */
export const renderSignedOutPage = ({
  endedEverySession,
  basePath,
}: {
  endedEverySession: boolean
  basePath: string
}): string => {
  const whoIsSignedOut = endedEverySession ? "Every browser is" : "This browser is"
  return `<h1>Signed out</h1>
<p>${whoIsSignedOut} signed out of the dashboard. Your apps stay signed in.</p>
<a href="${basePath}" class="big-link">Sign in again</a>`
}

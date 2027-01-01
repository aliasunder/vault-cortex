/** The page after signing out, inside the card. */
export const renderSignedOutPage = ({
  endedEverySession,
  basePath,
}: {
  endedEverySession: boolean
  basePath: string
}): string => {
  const whoIsSignedOut = endedEverySession ? "Every browser is" : "This browser is"
  const lostDeviceNote = endedEverySession
    ? `
<p>If you lost a device that could have saved your password, change the password too. Otherwise it can sign in again.</p>`
    : ""
  return `<h1>Signed out</h1>
<p>${whoIsSignedOut} signed out of the dashboard. Your apps stay signed in.</p>${lostDeviceNote}
<a href="${basePath}" class="big-link">Sign in again</a>`
}

/** The page with the two ways of signing out, inside the frame. */
export const renderSignOutPage = ({
  signOutPath,
  basePath,
}: {
  signOutPath: string
  basePath: string
}): string => {
  return `<h1>Sign out of the dashboard</h1>
<p>Your apps stay signed in.</p>
<form method="POST" action="${signOutPath}">
  <button type="submit" name="action" value="sign_out_here" class="primary" data-pressed="Signing out…">Sign out on this browser</button>
  <button type="submit" name="action" value="sign_out_everywhere" class="secondary wide" data-pressed="Signing out…">Sign out on every browser</button>
  <div class="hint">Every browser means this one too. Use it when you lost a device on which you signed in here.</div>
</form>
<a href="${basePath}" class="big-link">Back, and stay signed in</a>`
}

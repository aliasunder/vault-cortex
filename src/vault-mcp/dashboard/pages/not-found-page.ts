/** What a signed-in owner sees at an address where nothing stands, inside the frame. */
export const renderNotFoundPage = ({ basePath }: { basePath: string }): string => {
  return `<h1>Nothing at this address</h1>
<p>This part of the dashboard doesn't exist, or it is turned off on this server.</p>
<a href="${basePath}" class="big-link">Go to the dashboard</a>`
}

/** For a request that the server could not carry out, inside the card. Anybody can come to
 *  see it, so it says nothing about the installation. */
export const renderRequestFailedPage = ({ basePath }: { basePath: string }): string => {
  return `<h1>That didn't work</h1>
<p>The server had an error, so what you asked for may not be done. One possible cause is a full disk. The server's log names the error.</p>
<a href="${basePath}" class="big-link">Go to the dashboard</a>`
}

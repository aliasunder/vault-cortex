/**
 * How long the full server and the setup server keep a connection open after
 * their last answer on it.
 *
 * A proxy in front of the server sends later requests over connections it
 * already has. When the server closes one just as the proxy sends a request on
 * it, that request is lost and the client gets a 502. So this is longer than
 * the longest of these proxies' defaults, and the proxy closes first:
 * - Caddy, 2 minutes: https://caddyserver.com/docs/caddyfile/directives/reverse_proxy#keepalive
 * - cloudflared, 90 seconds: https://developers.cloudflare.com/cloudflare-one/networks/connectors/cloudflare-tunnel/configure-tunnels/cloudflared-parameters/origin-parameters/#keepalivetimeout
 * - nginx, 60 seconds: https://nginx.org/en/docs/http/ngx_http_upstream_module.html#keepalive_timeout
 *
 * A proxy starts counting when the answer reaches it, a little after the
 * server does. The 10 seconds above Caddy's default cover that delay.
 */
export const KEEP_ALIVE_TIMEOUT_MS = 130_000

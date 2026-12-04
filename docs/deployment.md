# Deployment

Kanban is designed to run on your own machine and be reached from your own browser. This page covers the
non-default setups: reaching it over a tunnel or reverse proxy, and the extra steps the PWA needs once an
identity-aware proxy sits in front of it.

Almost nothing on this page is configuration Kanban reads. The exception is the `Host`/`Origin`
allow-list (`KANBAN_ALLOWED_HOSTS`, or `allowedHosts` in `~/.cline/kanban/config.json` - see
[Accepting a public hostname](#accepting-a-public-hostname-hostorigin-allow-list)); everything else
is deployment guidance for whoever runs the runtime.

## Remote access in general

```bash
kanban --host 0.0.0.0 --https --cert ./cert.pem --key ./key.pem
```

- `--host` changes the bind address. The default is `127.0.0.1`, which is why a tunnel that forwards to
  localhost works without extra flags.
- `--https` requires both `--cert` and `--key`. Certificate loading happens in `src/server/runtime-server.ts`.
- When the bind address is not loopback, Kanban treats itself as remote and generates a passcode; the
  browser shows a gate before any API call is made. `--no-passcode` disables it for setups where the proxy
  authenticates for you (behind Cloudflare Access, for example).
- WebSocket upgrades (`/api/runtime/ws`, `/api/terminal/io`) go through the same gate, so a proxy must
  forward upgrade requests. A proxy that strips them leaves the board frozen on its first snapshot.
- Every request is also checked against a `Host`/`Origin` allow-list. The default is only the bind
  endpoint itself, so a proxy that terminates TLS and forwards the browser's original `Host` header
  (a tunnel, for example) has to be opted in - see
  [Accepting a public hostname](#accepting-a-public-hostname-hostorigin-allow-list).

Kanban serves its own web assets from the same origin as `/api/*`. You do not need a second origin, a
CDN, or a static host: `src/server/assets.ts` resolves files from the built `web-ui` directory and
`src/server/runtime-server.ts` answers them with `Cache-Control: no-store` (the web app manifest is the one
exception, see below).

## Accepting a public hostname (Host/Origin allow-list)

Symptom without it: every request to the tunnelled or proxied hostname answers `403` with
`{"error":"Host not allowed."}` (or `Origin not allowed.`), and the page never loads.

Kanban answers only for the endpoint it is bound to: `localhost` / `127.0.0.1` on the runtime
port, or the address passed to `--host`. That is deliberate - a request carrying a foreign `Host`
header is the signature of a DNS-rebinding attempt. A reverse proxy that terminates TLS forwards
the browser's original `Host` header, so those public names have to be listed explicitly.

```bash
KANBAN_ALLOWED_HOSTS=kanban.<your-domain> kanban --no-passcode
```

The same list can live in the global runtime config (`~/.cline/kanban/config.json`), which keeps
it across restarts without exporting anything:

```json
{
  "allowedHosts": ["https://kanban.<your-domain>"]
}
```

Entries are comma-separated in the env var and a JSON array in the config file; both are merged,
lowercased and deduplicated. Each entry accepts one of:

| Entry | Matches |
| --- | --- |
| `kanban.<your-domain>` | that host when `Host` carries no port (what a browser sends for `:443`) |
| `kanban.<your-domain>:8443` | that host and port only |
| `*.example.com` | any subdomain at any depth, but not the apex |
| `https://kanban.<your-domain>` | the host, and only an `https` `Origin` |

The same list gates the `Origin` header, which is what makes the page's own `fetch` and WebSocket
calls work through the proxy. An entry without a scheme accepts either `http` or `https` origins;
pin the scheme (`https://...`) when the deployment is TLS-only, so an `http` origin cannot drive an
`https` runtime or the reverse. A bare `*` is rejected: an allow-list that matches every host is
not an allow-list.

Operational details:

- Matching is on the exact `Host` value, so include `:port` when the public URL uses a
  non-default port. `https://kanban.<your-domain>` and `Host: kanban.<your-domain>` describe the
  same entry, because a browser omits `:443`.
- A config-file edit is picked up on the next request; no restart is needed.
- Invalid entries are dropped with one `[kanban] Ignoring invalid ...` line on stderr instead of
  silently widening or narrowing the gate.
- `KANBAN_ALLOWED_HOSTS` is not `--host`: it does not change what the process binds to, only which
  `Host` values it answers for.

To prove the gate is what is admitting you, send the same request with a host that is not listed:

```bash
curl -s -o /dev/null -w '%{http_code}\n' -H 'Host: not-allowed.example.com' http://127.0.0.1:3484/
# 403
```

### The allow-list is only meaningful behind the proxy

> **This is not authentication.** `Host` and `Origin` are set by the client and cannot be trusted on
> their own, so listing a hostname only tells the runtime which *names* it may be addressed by. It
> is safe exclusively when the process cannot be reached except through the trusted proxy: keep the
> default `--host 127.0.0.1` bind and let the tunnel be the only way in. If the runtime is bound to
> `0.0.0.0` (or any routable address) *and* a public hostname is allowed, then anyone who can reach
> the port can send `Host: kanban.<your-domain>` themselves and is through the gate. `--no-passcode`
> is only appropriate when the proxy already authenticates the user (Cloudflare Access in the recipe
> below).

## Cloudflare Tunnel plus Cloudflare Access

A tunnel to `http://127.0.0.1:<port>` with an Access application in front of the hostname is the common
"reach my board from my phone" setup. Three things break unless they are handled.

### 1. The PWA would not install

Symptom: DevTools reports a manifest parse error, and Android Chrome never offers install. The cause is
that `/manifest.json` is a plain `fetch` with no credentials, so Access answers it with its login page
(HTML) instead of the JSON manifest.

What Kanban does about it:

- `web-ui/index.html` links the manifest with `crossorigin="use-credentials"`, so the fetch runs in
  credentials mode and the `CF_Authorization` cookie is attached once a session exists.
- `src/server/assets.ts` serves `manifest.json` as `application/manifest+json; charset=utf-8` (every other
  `.json` response stays `application/json`) and sends `Cache-Control: no-cache` for it, so a copy of the
  Access login page can never stand in for the manifest from the browser cache.
- `web-ui/public/sw.js` deliberately keeps no precache list. A precached Access login page would poison
  installs until the service worker is unregistered.

What Kanban cannot do from code: `use-credentials` only helps when the browser already holds an Access
session. An installability check that runs with no session still gets redirected to
`cloudflareaccess.com`. The durable fix belongs in your Access policy: add a **bypass** policy (or a
`Service Auth`/anonymous allow) for the static, non-secret install surface so it is reachable without a
session:

- `/manifest.json`
- `/favicon.ico`
- `/sw.js`
- `/assets/icon-*.png` (plus any other icon or screenshot paths the manifest lists)

Keep `/api/*` protected. Those responses carry board state, agent output, and terminal I/O; the files above
are public app metadata and icons, which is exactly why they are the ones that can be bypassed.

Record the bypass in your own infrastructure config (Terraform, the Access dashboard, whatever owns the
policy). Do not encode it in Kanban source. If a future deployment serves the manifest from another origin
(a CDN), credentials mode additionally requires `Access-Control-Allow-Credentials: true` and an explicit
`Access-Control-Allow-Origin` value; same-origin serving needs neither.

### 2. The runtime rejects the tunnelled hostname

Symptom: `403` with `{"error":"Host not allowed."}` for the page and `403` for `/api/trpc`, so the
board never loads. `cloudflared` forwards the browser's `Host` header (`kanban.<your-domain>`), and
Kanban only answers for its own bind endpoint unless that name is allowed - see
[Accepting a public hostname](#accepting-a-public-hostname-hostorigin-allow-list) for the syntax
and the security constraints.

The intended shape of this deployment is: bind to loopback, let the tunnel be the only way in, and
allow exactly the public FQDN.

```yaml
# ~/.cloudflared/config.yml
tunnel: <tunnel-id>
credentials-file: /home/<user>/.cloudflared/<tunnel-id>.json

ingress:
  - hostname: kanban.<your-domain>
    service: http://127.0.0.1:3484
  - service: http_status:404
```

```bash
# The tunnel terminates TLS, so pin the scheme: this runtime only accepts an
# https Origin for the public hostname. Bind the default loopback address.
export KANBAN_ALLOWED_HOSTS=https://kanban.<your-domain>
kanban --port 3484 --no-passcode
```

Create the DNS route and the Access application for `kanban.<your-domain>` with whatever owns that
configuration (dashboard, Terraform, or `cloudflared tunnel route dns <tunnel-id>
kanban.<your-domain>`), and keep the Access bypass policy for the install surface from the previous
section. Leave `--host` at its default: an Access application in front of the hostname is what
authenticates the user, which is why `--no-passcode` is appropriate here.

Confirm it worked:

```bash
curl -sI https://kanban.<your-domain>/ | head -1        # 200
curl -s -o /dev/null -w '%{http_code}\n' \
  -H 'Host: not-allowed.example.com' http://127.0.0.1:3484/   # 403
```

Then load the board and open a terminal: the terminal WebSocket is the second thing that reaches the
gate, and it must connect too.

#### Fallback for older builds: the rewriting proxy

Before `KANBAN_ALLOWED_HOSTS` existed, the only way to satisfy the gate was a small local proxy that
rewrote `Host` and `Origin` to `127.0.0.1:<port>` before forwarding to the runtime, with the tunnel
pointed at that proxy instead. It costs an extra process and an extra port on the path every request
and WebSocket upgrade takes, and it is easy to misconfigure. If you are running such a proxy: upgrade
the runtime, set `KANBAN_ALLOWED_HOSTS` to the public FQDN, point the tunnel's `service:` at
`http://127.0.0.1:3484`, and drop the proxy.

### 3. Terminal WebSockets die behind the proxy

Confirm the tunnel forwards WebSocket upgrades. If terminals connect and then freeze, the upgrade is being
terminated by the proxy rather than by Kanban.

## Verifying an install-capable deployment

On the tunnelled, Access-protected URL:

1. DevTools → Application → Manifest shows a loaded manifest, not an error.
2. Network shows `/manifest.json` returning `200` with `application/manifest+json` from your origin, not a
   `302` to `cloudflareaccess.com`, and not `text/html`.
3. The icon previews in the Manifest pane render.
4. Android Chrome offers the install prompt.

Repeat after applying the Access bypass policy and confirm it still works; the bypass is the durable fix
and the client-side credentials change must not depend on it.

## Build and artifact notes

- `pnpm run build` produces `dist/cli.js` and `dist/web-ui/`; the runtime serves web assets from
  `dist/web-ui`, so any change under `web-ui/` needs a rebuild and a runtime restart before it is visible.
- `dist/cli.js` keeps native modules such as `node-pty` external, so it must run in place next to the
  repo's `node_modules`. Do not copy `dist/` somewhere else and expect terminals to work.
- Windows installers must be built on Windows, because `node-pty` is rebuilt for the host platform.

# Deployment

Kanban is designed to run on your own machine and be reached from your own browser. This page covers the
non-default setups: reaching it over a tunnel or reverse proxy, and the extra steps the PWA needs once an
identity-aware proxy sits in front of it.

Nothing on this page is configuration Kanban reads. It is deployment guidance for whoever runs the
runtime, so it stays out of the source config on purpose.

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

Kanban serves its own web assets from the same origin as `/api/*`. You do not need a second origin, a
CDN, or a static host: `src/server/assets.ts` resolves files from the built `web-ui` directory and
`src/server/runtime-server.ts` answers them with `Cache-Control: no-store` (the web app manifest is the one
exception, see below).

## Cloudflare Tunnel plus Cloudflare Access

A tunnel to `http://127.0.0.1:<port>` with an Access application in front of the hostname is the common
"reach my board from my phone" setup. Two things break unless they are handled.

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

### 2. Terminal WebSockets die behind the proxy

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

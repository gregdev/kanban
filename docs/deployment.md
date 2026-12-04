# Deployment

Kanban is designed to run on your own machine and be reached from your own browser. This page covers the
non-default setups: running it headless on a box under systemd, reaching it over a tunnel or reverse
proxy, and the extra steps the PWA needs once an identity-aware proxy sits in front of it.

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

## Headless install (systemd unit plus launcher)

This is the shape the rest of the page assumes: one `kanban` process started by systemd, bound to
loopback, reached only through the tunnel. It takes two files - a launcher (shipped in this repo) and
a unit.

### The launcher, and why the unit cannot call `node`

systemd starts a unit with a minimal `PATH`, so a node installed by nvm is not on it: `ExecStart=node ...`
fails with `status=203/EXEC` even though the same command works in your shell, whose profile extended
`PATH`.

[`deploy/kanban-headless`](../deploy/kanban-headless) is that launcher. It reads `~/.nvm/alias/default`
- a full alias such as `v22.12.0`, or a partial one such as `22` resolved to the newest installed
`v22.*`, and the newest installed node when the file is absent - prepends that `bin` directory to
`PATH`, then execs the runtime: `$KANBAN_SRC/dist/cli.js` when `KANBAN_SRC` is set, otherwise the
global pnpm shim. Following the alias is the point: a node upgrade needs no unit edit.

Install it verbatim rather than retyping it - the alias edge cases and the missing-build diagnostics
are what make it worth keeping in the repo:

```bash
install -Dm 755 deploy/kanban-headless ~/.local/bin/kanban-headless
```

### The unit

```ini
# /etc/systemd/system/kanban.service
[Unit]
Description=Cline Kanban (headless)
Documentation=https://github.com/cline/kanban
After=network-online.target
Wants=network-online.target

[Service]
Type=simple
User=<user>
Group=<user>
WorkingDirectory=/home/<user>/projects/kanban

# The launcher reads $HOME/.nvm/...; the runtime reads ~/.cline/kanban/config.json.
Environment=HOME=/home/<user>
# Run this clone's dist/cli.js, never a copied dist - see "Build and artifact notes".
Environment=KANBAN_SRC=/home/<user>/projects/kanban
# An auto-update would replace the source build the unit was started with.
Environment=KANBAN_NO_AUTO_UPDATE=1
# The tunnel's public name; the bind address cannot admit it on its own.
Environment=KANBAN_ALLOWED_HOSTS=https://kanban.<your-domain>

ExecStart=/home/<user>/.local/bin/kanban-headless --host 127.0.0.1 --port 3484 --no-open --skip-shutdown-cleanup

Restart=always
RestartSec=5
TimeoutStopSec=30

[Install]
WantedBy=multi-user.target
```

What each part is for:

- `WorkingDirectory` - the clone, so relative paths and the runtime's own git calls resolve to the
  checkout the unit serves.
- `Environment=HOME` - systemd does not inherit your shell's `HOME`. The launcher needs it to find
  `~/.nvm`, and the runtime needs it for `~/.cline/kanban/config.json`.
- `Environment=KANBAN_SRC` - which build to run. Leaving it unset falls back to a global install.
- `Environment=KANBAN_NO_AUTO_UPDATE=1` - auto-update would swap the source build for a published
  release on shutdown and silently diverge from the checkout.
- `Environment=KANBAN_ALLOWED_HOSTS` - the public FQDN admitted by the `Host`/`Origin` allow-list; see
  [Accepting a public hostname](#accepting-a-public-hostname-hostorigin-allow-list). It can live in
  `~/.cline/kanban/config.json` instead, which survives restarts without a unit edit.
- `--host 127.0.0.1` - bind loopback only, so the tunnel is the sole ingress.
- `--port 3484` - the runtime's own default, and the port the tunnel ingress and the rebuild health
  probe both expect.
- `--no-open` - never try to open a browser; there is no display, and an agent that spawns `kanban`
  must not pop a tab.
- `--skip-shutdown-cleanup` - a `systemctl restart` must not move sessions to done or delete task
  worktrees; without it, every restart tears down the work in flight.
- no `--no-passcode` - the passcode only exists for a non-loopback bind, so the flag would do nothing
  here.
- `Restart=always` with `RestartSec=5` - a crash restarts the board rather than leaving it down;
  `TimeoutStopSec=30` leaves room for the graceful shutdown the runtime does still run.

### Why 127.0.0.1 and the default port

The allow-list is only safe because the process cannot be reached except through the proxy (see
[The allow-list is only meaningful behind the proxy](#the-allow-list-is-only-meaningful-behind-the-proxy)).
A headless install therefore binds loopback only, lets the tunnel be the only ingress, and admits the
public name through `KANBAN_ALLOWED_HOSTS` (or `allowedHosts`). One process, one port: the ingress
`service:` points at `http://127.0.0.1:3484`, the runtime itself.

> [!IMPORTANT]
> The old two-port arrangement - a `Host`-rewriting proxy on 3484 forwarding to a runtime on 3485 - is
> gone. It existed only because builds before `KANBAN_ALLOWED_HOSTS` rejected a foreign `Host` header,
> and it survives only further down as
> [a fallback for older builds](#fallback-for-older-builds-the-rewriting-proxy). Do not reintroduce it
> on a current build.

### First build of a fresh clone

```bash
cd /home/<user>/projects/kanban
corepack enable                 # the pnpm in package.json "packageManager" (pnpm 12.21)
pnpm install                    # one pnpm workspace: installs web-ui/ too
pnpm run build                  # -> dist/cli.js + dist/web-ui/
sudo systemctl daemon-reload
sudo systemctl enable --now kanban.service
```

- The node your nvm alias resolves to must satisfy `engines` (`>=22.12`).
- `dist/cli.js` leaves native modules such as `node-pty` external and serves the UI from
  `dist/web-ui`, both off disk next to the clone's `node_modules`. That is why `KANBAN_SRC` and
  `WorkingDirectory` point at the clone: a copied `dist/` cannot resolve `node-pty`, and terminals
  break. See [Build and artifact notes](#build-and-artifact-notes).

Confirm it came up before pointing a tunnel at it:

```bash
systemctl status kanban.service --no-pager
curl -sI http://127.0.0.1:3484/ | head -1        # 200
```

### Rebuild loop

```bash
cd /home/<user>/projects/kanban
export KANBAN_RESTART_CMD="sudo systemctl restart kanban.service"
pnpm run rebuild
```

The running runtime resolves `dist/web-ui` once at startup and serves it off disk, so an in-place
`pnpm run build` - which begins with `rm -rf dist` - 404s every reload for the length of the build.
`pnpm run rebuild` builds into `.rebuild/staging-<pid>` and only then swaps that directory into
`dist/`, restarts the unit, and polls the health URL until it answers. The default probe is
`http://127.0.0.1:3484/` - one more reason the unit keeps the default port. `--no-restart` builds and
verifies without touching the service; the other knobs (`KANBAN_HEALTH_URL`, `--health-timeout`) are
in [Rebuilding a running instance](../README.md#rebuilding-a-running-instance).

Afterwards: it exits `0` only once the probe passed, `journalctl -u kanban -n 50 --no-pager` should
show a clean boot, and reloading the board picks up the new UI on its own.

### Prerequisites for the tunnel and Access

The one-time pieces; nothing in this repo creates them. Replace every placeholder.

An API token, read from a file so it never lands in shell history:

| scope | resource | level |
| --- | --- | --- |
| Account | Cloudflare Tunnel | Edit |
| Account | Access: Apps and Policies | Edit |
| Account | Access: Organizations, Identity Providers, and Groups | Edit |
| Zone | DNS | Edit |
| Zone | Zone | Read |

The identity-provider line is only needed for the one-time PIN provider below; without it, create that
provider in the dashboard instead.

```bash
umask 077 && mkdir -p ~/.config/cloudflare
printf '%s' '<token>' > ~/.config/cloudflare/tunnel.token
```

- Zero Trust has to be enabled on the account first; it cannot be turned on through the API while the
  account still has no organization.
- The tunnel is **locally managed** (`config_src: "local"`): ingress lives in the config file on the
  box, not in dashboard ingress. That file, the credentials (`~/.cloudflared/<tunnel-id>.json`, mode
  `600`) and the ingress entry are in
  [Cloudflare Tunnel plus Cloudflare Access](#cloudflare-tunnel-plus-cloudflare-access).
- The Access application is `self_hosted` for the FQDN with `session_duration: "24h"` and one allow
  policy: an email, or a `service_token` include for anything non-interactive.
- Pin the login method. With `allowed_idps` empty the login page offers every configured provider,
  including "Sign in with Cloudflare", which authenticates the dashboard account and then fails an
  email policy. Create a one-time PIN provider and set `allowed_idps: [<idp-id>]`.
- Keep the install-surface bypass from [1. The PWA would not install](#1-the-pwa-would-not-install);
  it belongs to the policy, not the tunnel.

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

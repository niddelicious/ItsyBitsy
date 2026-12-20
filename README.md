# ItsyBitsy

A single web UI for many **Transmission**, **qBittorrent** and **Deluge** instances. It shows all your torrents in one list, lets you run bulk actions across clients, and can add magnets or `.torrent` files to one or several instances at once. It works on desktop and phone, and you can add it to your home screen.

- No runtime dependencies: Node.js (≥ 20) and vanilla browser code, written in strict TypeScript and compiled to JavaScript.
- The browser only talks to the hub. The hub talks to each client's API, so client passwords never reach the browser and CORS is not an issue.
- Each instance is fetched in parallel with its own timeout, so an offline client never blocks the others. Results are cached briefly (`cacheMs`), so several open tabs or devices don't multiply the load.
- Transmission: handles the `X-Transmission-Session-Id` 409 handshake and uses the compact `table` response format. Works with 2.x–4.1 (uses the legacy RPC, which 4.1 still supports).
- qBittorrent: Web API v2, cookie login with automatic re-login. Supports both 4.x (`pause`/`resume`) and 5.x (`stop`/`start`).
- Deluge: Web UI JSON-RPC. Logs in and connects the web UI to its daemon automatically. Supports 1.3 and 2.x.

## How refreshing works

The hub only moves what changed, on both sides:

- **Client → hub.** Transmission is asked only for torrents active in the last minute (`ids: "recently-active"`), plus the ids of removed ones. qBittorrent uses `sync/maindata`, which sends only the fields that changed. Every `fullSyncMs` (default 60 s), and after every action, the hub does one full fetch as a safety net. Deluge's web API has no changes-only call, so Deluge is always fetched in full.
- **Hub → browser.** Every torrent has a revision number. The browser sends its cursor, gets back only the torrents that changed plus a list of removed ids, and updates just those rows. A hub restart, or a browser that has been away longer than 10 minutes, gets a full list.
- A tab that's hidden stops polling. If no browser is open, the hub doesn't poll the clients at all.

## Caching of the UI files

The page links its script, stylesheet, icon and manifest with a version stamp, e.g. `style.css?v=1.1.2-bde2696d85`: the package version plus a hash of the file. A new release, or any changed file, gets new URLs, so a browser, home-screen app or proxy can't show a new page with an old stylesheet. Stamped files are cached for a year; the page itself is `no-cache` and every file has an ETag, so checking for updates costs a 304. When adding a script, stylesheet or other asset to `index.html`, add its name to `STAMPED` in `src/server.ts`.

## Setup

Copy `docker-compose.yml` and `.env.example` to the server, then:

```sh
cp .env.example .env      # set HUB_SECRET_KEY (required) and the login settings
openssl rand -base64 32   # a good HUB_SECRET_KEY
docker network create torrents   # if your clients/proxy don't already share a network
mkdir -p data && sudo chown 1000:1000 data   # the container runs as uid 1000
docker compose pull && docker compose up -d
```

Updating later is `docker compose pull && docker compose up -d`.

The image is published to two registries with the same tags:

| registry | image | built by |
|---|---|---|
| GitHub Container Registry (public) | `ghcr.io/niddelicious/itsybitsy-hub` | `.github/workflows/image.yml` (amd64 + arm64) |
| git.nidde.nu | `git.nidde.nu/typescript/itsybitsy-hub` | `.gitea/workflows/image.yml` |

`docker-compose.yml` uses the GHCR image. Development happens on Forgejo, which push-mirrors its
branches and tags to [GitHub](https://github.com/niddelicious/ItsyBitsy), so both registries get every build:

| trigger | image tags |
|---|---|
| push to `production` | `:production`, `:latest`, `:sha-<commit>` |
| push to `main` | `:main`, `:sha-<commit>` |
| tag `v1.2.3` (on `production`) | `:1.2.3`, `:1.2`, `:1`, `:sha-<commit>` |

On git.nidde.nu each commit is tested and built once, on `main`; a push to `production` or a release tag
retags that same image (`.gitea/workflows/production.yml`, `image.yml`) instead of rebuilding it.

`:latest` (same as `:production`) is what the server runs. `:main` is the integration build: newer, but
not yet promoted. To follow releases instead, pin e.g. `:1` (new minor and patch releases, no breaking
ones) or an exact `:1.2.3` in the compose file. `/healthz` and the startup log show the running version.

To build from source instead, uncomment `build: .` and run `docker compose up -d --build`.

Without `HUB_SECRET_KEY` (or with one shorter than 32 characters) the container exits at startup with
`Configuration error: …` in `docker compose logs`, and `docker compose up` itself refuses to start.
The same goes for missing login settings, such as the OIDC values when `AUTH_MODE=oidc`.

Then open the hub, go to **⋯ → Connections** and add your clients. Use the **container name and internal port** (e.g. `http://transmission-tv:9091`), not the host port, and press **Test** before saving.

Coming from the earlier `config.json` version? Mount it at `/config/config.json` for the first start. It's imported once into the encrypted store, and after that you can remove it.

### Where things are stored

Everything lives in `/data`:

| file | contents |
|---|---|
| `hub.json` | connections (type, URL, username, folders, colour, …) and settings. Mode `0600`, written atomically. |

- Client passwords are encrypted in `hub.json` with AES-256-GCM. The key is derived from `HUB_SECRET_KEY` (or `HUB_SECRET_KEY_FILE` for Docker secrets), which is kept outside the data folder, so a copy of the data folder alone doesn't reveal the passwords. **Back the key up**: without it, the stored passwords can't be decrypted and have to be re-entered.
- The browser never receives a client password. The API only reports whether one is saved, and when editing, an empty password field means "keep the saved one".
- Login sessions are signed with a key derived from the same secret, so they survive restarts. There is no session database.
- UI preferences (tab, sort, which instances show in All) stay in each browser's local storage.

### Transmission host whitelist

When you reach Transmission by container name, it may answer **403/421** because of `rpc-host-whitelist`. Add the container names to the whitelist, or set `rpc-host-whitelist-enabled: false`, in each instance's `settings.json`. For linuxserver images you can use `HOST_WHITELIST`. Also make sure `rpc-whitelist` allows the hub's Docker subnet.

## Login with Authentik

Choose one with `AUTH_MODE`. In both Authentik modes, members of `ADMIN_GROUP` can manage connections and everyone else can only use the torrents. Leave `ADMIN_GROUP` empty to make every signed-in user an admin.

### `AUTH_MODE=oidc` (recommended)

The hub signs users in with Authentik directly, so your reverse proxy needs no special configuration.

1. In Authentik: **Applications → Providers → Create → OAuth2/OpenID Provider**
   - Client type: *Confidential*
   - Redirect URI: `https://torrents.example.com/auth/callback` (your `PUBLIC_URL` + `/auth/callback`)
   - Signing key: any certificate (RS256). Leaving it empty also works; tokens are then HS256-signed with the client secret.
   - Scopes: the defaults (`openid`, `email`, `profile`). Authentik's `profile` scope includes `groups`.
2. Create an **Application** that uses the provider, e.g. slug `itsybitsy-hub`. Bind it to the users or groups who may sign in.
3. In `.env`:
   ```
   AUTH_MODE=oidc
   PUBLIC_URL=https://torrents.example.com
   OIDC_ISSUER=https://auth.example.com/application/o/itsybitsy-hub/
   OIDC_CLIENT_ID=…
   OIDC_CLIENT_SECRET=…        # or OIDC_CLIENT_SECRET_FILE
   ADMIN_GROUP=torrent-admins
   ```

Sign-in uses the authorization-code flow with PKCE. The ID token is checked for signature, issuer, audience, expiry and nonce. **Sign out** also ends the Authentik session through its end-session endpoint.

### `AUTH_MODE=proxy` (forward-auth outpost)

Use this if your reverse proxy already runs Authentik's forward-auth (Traefik, Caddy, nginx, NPM). The hub reads `X-authentik-username` and `X-authentik-groups`, but **only from `TRUSTED_PROXIES`**. The same headers from any other IP are ignored, so make sure the hub's port isn't reachable except through the proxy.

```
AUTH_MODE=proxy
TRUSTED_PROXIES=172.18.0.0/16      # your proxy's IP or Docker network
ADMIN_GROUP=torrent-admins
```

### Other modes

- `password`: a single `APP_PASSWORD`. After 5 failed attempts from an IP, that IP is locked out for 15 minutes. Set `TRUSTED_PROXIES` so the real client IP is used behind a proxy.
- `none`: no login. Only use this when something else protects the hub.

## Environment variables

| var | default | |
|---|---|---|
| `HUB_SECRET_KEY` / `_FILE` | **required** | encrypts stored passwords and signs sessions; at least 32 characters |
| `AUTH_MODE` | `password` if `APP_PASSWORD` is set, else `none` | `oidc`, `proxy`, `password`, `none` |
| `ADMIN_GROUP` | – | Authentik group allowed to manage connections |
| `PUBLIC_URL` | – | external URL (required for oidc; https makes cookies `Secure`) |
| `OIDC_ISSUER`, `OIDC_CLIENT_ID`, `OIDC_CLIENT_SECRET` / `_FILE` | – | oidc settings |
| `OIDC_SCOPES`, `OIDC_USER_CLAIM`, `OIDC_GROUPS_CLAIM` | `openid profile email`, `preferred_username`, `groups` | |
| `TRUSTED_PROXIES` | – | proxy IPs/CIDRs (required for proxy mode) |
| `PROXY_USER_HEADER`, `PROXY_GROUPS_HEADER`, `PROXY_LOGOUT_URL` | Authentik defaults | |
| `APP_PASSWORD` / `_FILE` | – | password mode |
| `SESSION_DAYS` | `7` | |
| `COOKIE_SECURE` | auto | force `Secure` cookies |
| `DATA_DIR` | `/data` | |
| `PORT` | `8080` | |

## Using it

- **Connections** (admins): **⋯ → Connections** lets you add, edit, test, reorder (which sets the tab order) and delete connections. Deleting a connection never touches the torrents in the client itself.
- **Tabs**: **All** merges every instance into one list. Each instance also has its own tab, showing its version, latency, default folder and free space. Use **⚙** on the All tab to choose which instances appear in All. Hidden instances keep their own tab and their tab name is struck through. Keys `1`–`9` switch tabs and `0` returns to All. A tab can be bookmarked (`#tab=<id>`).
- **Tab groups**: give connections the same **Tab group** in the connection editor (e.g. *Books* for a Books and an Audiobooks instance) and they also get a shared tab, after All. It lists their torrents together, with each row's instance badge, and shows every member's latency and free space. The members keep their own tabs. Adding a torrent from a group tab preselects your last choice within the group. Groups are set by admins and are the same for every user.
- **Select** torrents (shift-click selects a range) and use Start / Stop / Recheck / Announce / Remove. Remove can optionally delete the data.
- **Filter** by state, **label** and **tracker**. Each dropdown counts the torrents in the current tab, and the label and tracker filters only appear when something has a label or tracker. Labels are qBittorrent categories and tags, Transmission labels and the Deluge label. The tracker is the torrent's first tracker, shortened to its domain (`udp://tracker.opentrackr.org:1337/announce` → `opentrackr.org`). qBittorrent only reports a working tracker, so a torrent whose trackers are all down keeps the last one seen. The search box also matches labels and trackers.
- Click a row to see its path, hash, tracker, peers and error.
- **Add**: paste magnets, URLs or info-hashes (one per line) and/or choose or drop `.torrent` files. Then tick the target instances. Each ticked instance gets its own:
  - **download folder**: suggestions are your `paths`, the client's default, qBittorrent category folders, and the folders existing torrents use. Free space is shown per instance.
  - **category / label**: a qBittorrent category, a Deluge label (needs the Label plugin) or a Transmission label (4.0+). Existing values are suggested. A new name is created automatically.

  Shared options: **tags** (qBittorrent tags, which are also added as Transmission labels), **start paused**, **sequential download**, **skip hash check** and **first & last pieces first**. An option a client can't do is greyed out with a tooltip, and is reported per instance in the results:

  | | Transmission | qBittorrent | Deluge |
  |---|---|---|---|
  | Folder, paused | ✓ | ✓ | ✓ |
  | Category / label | label (4.0+) | category | label (Label plugin) |
  | Tags | as labels (4.0+) | ✓ | – |
  | Sequential download | 4.1+ | ✓ | 2.x |
  | Skip hash check | – | ✓ | 2.x (seed mode) |
  | First & last pieces first | – | ✓ | ✓ |

  From an instance tab, the dialog preselects that instance.
- Drop a `.torrent` file or paste a magnet link anywhere on the page to open the add dialog.
- **⋯ → Handle magnet links**: registers the hub as your browser's magnet handler (requires HTTPS).
- **⋯ → Theme**: System (default; follows the device), Light or Dark. Saved per browser and applied before the page draws, so there's no flash.
- Shortcuts: `/` to search, `a` to add, `Esc` to clear the selection, `0`–`9` to switch tabs.

## Git workflow

This repo follows Nidde's global git policy: GitLab Flow with environment branches.

```
feat/… ──PR──▶ main ──PR──▶ production ──tag──▶ vX.Y.Z
```

- **`main`** is the default and integration branch. Work happens on short-lived `feat/…`, `fix/…`,
  `chore/…` or `docs/…` branches. They're merged into `main` by squash PR once CI
  (`.gitea/workflows/check.yml`: typecheck, tests, Docker build) passes.
- **`production`** is what the server runs. Changes get there only through a PR from `main`.
- Nobody commits straight to `main` or `production`; no force-pushes.
- Forgejo (`git.nidde.nu/TypeScript/ItsyBitsy`) is the primary repo. GitHub is a read-only push mirror:
  open issues there if you like, but PRs and pushes go to Forgejo.

To release, bump `version` in `package.json` in a PR into `main` (e.g.
`npm version patch --no-git-tag-version` on a `chore/release-1.2.3` branch), promote it to `production`,
then tag `production`. The workflow refuses tags that aren't on `production` or don't match
`package.json`:

```sh
git fetch origin production
git tag v1.2.3 origin/production
git push origin v1.2.3
```

## Development

```sh
npm ci
npm run typecheck
DATA_DIR=./data AUTH_MODE=none HUB_SECRET_KEY=dev-key-0123456789abcdefghijklmnopqrstuvwxyz npm start   # npm start doesn't read .env
npm test        # integration tests (fake Transmission/qBittorrent/Deluge) + auth tests (fake Authentik)
npm run theme   # regenerate the colour theme in public/style.css from the logo colours
```

`npm run build` compiles the server and tests to `dist/src` and `dist/test`, and the
browser entry point to `dist/public/app.js`. `npm start` and `npm test` build first.
After building, run `node dist/src/server.js` to start without rebuilding.
Static assets remain in `public`; the server serves the compiled browser script at
the existing `/app.js` URL. Docker builds TypeScript in a separate build stage and
ships only compiled JavaScript and static assets, without development dependencies.

The colours are generated with Google's Material 3 colour library from the logo: red `#e5383b`
(primary) and off-white `#f2efe8` (neutrals). Dark mode is the default; light and high-contrast
variants follow `prefers-color-scheme` and `prefers-contrast`, unless **⋯ → Theme** forces light or dark (`<html data-theme>`, set by `public/theme.ts`). To change them, edit the colours at the
top of `scripts/gen-theme.mjs` and run `npm run theme`; it prints a WCAG contrast report.

## License

Copyright (C) 2026 Nidde Nedelius

Licensed under the [GNU Affero General Public License v3.0 or later](LICENSE) (`AGPL-3.0-or-later`). You may use, study, change and share it, as long as anything you distribute or run as a network service based on it is shared under the same license, with its source.

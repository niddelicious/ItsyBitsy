# ItsyBitsy: notes for agents

One web UI for many Transmission, qBittorrent and Deluge instances. Node.js ≥ 20, strict TypeScript, no runtime dependencies. See README.md for setup, configuration and development.

## Checks
- `npm run typecheck`
- `npm test` (builds, then runs the integration and auth tests against fake clients)

CI: `.gitea/workflows/check.yml` runs these, plus a Docker build, on every PR into `main` or `production`.

## Git workflow
This repo follows Nidde's global git policy: GitLab Flow with environment branches.

    feat/… ──PR──▶ main ──PR──▶ production ──tag──▶ vX.Y.Z

| branch / ref | role | image tags (git.nidde.nu/typescript/itsybitsy-hub and ghcr.io/niddelicious/itsybitsy-hub) |
|---|---|---|
| `main` | integration and default branch | `:main`, `:sha-<commit>` |
| `production` | what the server runs | `:production`, `:latest`, `:sha-<commit>` |
| tag `vX.Y.Z` (on `production` only) | release | `:X.Y.Z`, `:X.Y`, `:X`, `:sha-<commit>` |

- Branch from `main` as `feat/…`, `fix/…`, `chore/…` (tooling, CI, refactors) or `docs/…`. Open a PR into `main`. Once CI passes, squash-merge it and delete the branch. Agents may merge their own PRs into `main` once CI is green.
- Promote with a PR from `main` into `production`. Agents may open it; only Nidde merges it.
- Releases: bump `version` in `package.json` in a PR into `main`, then promote. Tag `vX.Y.Z` on `production` only, and only when Nidde asks. `image.yml` rejects tags that aren't on `production` or don't match `package.json`.
- Hotfixes: a `fix/…` branch into `main`, then promote.
- Nobody commits straight to `main` or `production`. Never force-push or rewrite history; revert instead. Delete only merged branches.
- Agents commit as `Claude <claude@noreply.git.nidde.nu>` and push over HTTPS (`https://git.nidde.nu/TypeScript/ItsyBitsy.git`).
- Forgejo is primary; it push-mirrors to github.com/niddelicious/ItsyBitsy, where `.github/workflows/image.yml` publishes the same tags to GHCR. Never push to GitHub directly.
- Repo settings, secrets, default branch and branch protection are Nidde's job.

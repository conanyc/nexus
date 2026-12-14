# One-Click Release Guide

> [中文版](release.md) | English

`npm run release` runs the whole release flow in one command: **build the exe → commit changes → create a tag → push → create a GitHub Release and upload the installers**. The version comes from the `version` field in `package.json`.

## 1. Preparation

### 1.1 GitHub Credentials

The script resolves credentials in this order and **never writes them to any file in the repo**:

1. The `GH_TOKEN` environment variable (used first if set)
2. Otherwise it falls back to **Git Credential Manager** (`git credential fill` — the `github.com` account already logged in via GCM)

**Option 2 is recommended**: if `git push` on this machine no longer asks for a password, you need no extra setup. Verify with:

```bash
printf "protocol=https\nhost=github.com\n\n" | git credential fill
```

It prints `username=` and `password=` in clear text — keep that output private.

If you prefer a fine-grained PAT, it needs at least:

- `Contents: read and write` (to push tags and create releases)
- Access to the `ycconancn/nexus` repository

Set it in PowerShell (current session only):

```powershell
$env:GH_TOKEN = "github_pat_xxxx"
```

To persist it, use `setx GH_TOKEN "github_pat_xxxx"` (takes effect in new terminals). **Note that `GH_TOKEN` overrides the credential manager** — if it holds an under-privileged token, run `Remove-Item Env:GH_TOKEN` to clear it.

> Security: a token is equivalent to your password. Never commit it or paste it into chats or logs. If it was ever exposed, revoke and recreate it in GitHub Settings.

### 1.2 Bump the Version

Manually set `package.json`'s `version` to the target version (e.g. `0.2.0`). The script derives the tag `v0.2.0` and artifact names from it. If the tag already exists, the script refuses to publish and tells you why.

### 1.3 Check the Working Tree

By default the script stages all uncommitted changes (`git add -A`) and commits them as `chore(release): vX.Y.Z`. To publish only already-committed content, pass `--no-commit` (the working tree must then be clean).

## 1.5 Packaging Locally (no release)

To produce installers without committing or publishing, run `npm run dist`; for an unpacked directory only,
`npm run desktop:pack`. Both call `scripts/pack.mjs`, which uses the same isolation strategy as the release
script: build into `.release-build/run-<timestamp>`, copy the resulting exes back to `release/`, and sweep
legacy `win-unpacked*` intermediates left in `release/`.

Do not invoke `electron-builder` directly: `electron-builder.yml` pins `directories.output` to `release`, so a
direct run mixes artifacts with previous builds and frequently hits a locked `win-unpacked.tmp` (EBUSY).

## 2. Preview First

Strongly recommended: dry-run prints every command that would run, with **no build, no commit, no network calls**:

```powershell
npm run release -- --dry-run
```

## 3. Publish

```powershell
npm run release
```

What happens:

1. Preflight: version format, GitHub remote, tag conflicts, credentials, working tree, and whether `Nexus.exe` is running (if so, exit it first to avoid file locks).
2. Build: clear `NODE_OPTIONS`, regenerate icons, build frontend/backend, and have electron-builder output to `.release-build/run-<timestamp>`. Every build gets a fresh child directory and the script tries to sweep old ones, so leftovers from a failed run (notably `win-unpacked.tmp`, which caused `EBUSY: default_app.asar`) can no longer block the current build.
3. Copy both exes into `release/`, then delete this run's directory. Failure is warning-only: the directory is gitignored and does not affect tag/push/Release.
4. `git add -A` → `git commit` (if changed) → `git tag -a vX.Y.Z` → `git push origin main` → `git push origin vX.Y.Z`.
5. Call the GitHub REST API to create a Release and upload `Nexus-Setup-X.Y.Z.exe` and `Nexus-Portable-X.Y.Z.exe`.
6. Print the Release page URL.

## 4. Options

| Option | Effect |
| --- | --- |
| `--dry-run` | Preview every step without changing state or contacting the network |
| `--skip-publish` | Build + tag + push, but skip creating the GitHub Release |
| `--no-commit` | Do not auto-commit working-tree changes (requires a clean tree) |
| `--notes "text"` | Custom Release notes |

You can also provide notes through the `RELEASE_NOTES` environment variable. The default notes list both download files and the data-directory location.

Example: tag and push only, no Release:

```powershell
npm run release -- --skip-publish
```

Example: tag and exes are ready, publish the Release only (failure recovery):

```powershell
npm run release -- --publish-only
```

## 5. Failure Handling

- **Tag already exists**: bump `package.json`, or run `git tag -d vX.Y.Z && git push origin :refs/tags/vX.Y.Z`.
- **Nexus.exe is running**: exit the app and retry (a locked exe breaks packaging).
- **Credentials missing or insufficient**: the script logs `校验凭证权限（source）` / `Validating credential permissions (source)` first — check what it reports.
  - Source `环境变量 GH_TOKEN` / `GH_TOKEN`: the variable may hold an expired or under-privileged token (`Remove-Item Env:GH_TOKEN` clears it and falls back to the credential manager).
  - Source `Git 凭据管理器` / `Git Credential Manager`: confirm `git credential fill` returns a `github.com` credential; if not, run `git push` once to log in again.
  - `403 Resource not accessible by personal access token` means the credential has no `Contents` access to the repo: for a fine-grained PAT set `Settings → Repository permissions → Contents` to `Read and write` (`Read` alone is not enough — creating a Release needs write).
  - The script validates the credential before packaging (`GET /repos/:owner/:repo`) and exits immediately if the permission is missing, so you don't waste a full build.
- **Push succeeded but upload failed**: the tag and exes are already in place — no need to delete the tag. Run `npm run release -- --publish-only`: it skips build/commit/tag/push and only creates the Release and uploads the exes already in `release/`. A partially created Release is reused and already-uploaded assets are skipped. Network failures print the underlying `cause` and retry three times.
- **No build artifacts**: check `node scripts/build.mjs` and the targets in `electron-builder.yml`.
- **`EBUSY: ...win-unpacked.tmp\resources\default_app.asar`**: reusing a fixed output dir means a locked leftover from a failed run breaks the next build. Both `npm run release` and `npm run dist` now build into a timestamped child dir — just retry. Seeing this usually means `electron-builder` was run directly, bypassing the scripts. If it persists, close Nexus and any Explorer window open on that folder.

The temporary build directory `.release-build/` is in `.gitignore` and never enters the repo; `release/` is ignored as well, so exes are distributed only via GitHub Releases.

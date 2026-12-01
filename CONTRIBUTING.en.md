# Contributing guide

> [中文版](CONTRIBUTING.md) | English

Thanks for considering a contribution to Nexus. This guide covers how to set up the development environment, run tests, and submit a pull request.

## About the project

Nexus is a desktop tool that connects AI CLIs (Claude Code, Codex CLI, Kimi CLI) running on a Windows host and inside Docker containers to a single local gateway. CLIs are installed on the nodes; real API keys and usage data are stored centrally on the gateway. The server relies only on Node.js built-in modules, the frontend uses React + Vite, and the desktop build is Electron.

## Development environment

| Dependency | Requirement | Notes |
| --- | --- | --- |
| Node.js | ≥ 22.18 | The server runs TypeScript directly via Node's built-in type stripping |
| npm | ≥ 10 | Installed with Node 22 |
| Docker Desktop / Engine | Optional | Only needed for container node management and end-to-end smoke tests |
| Windows | Optional | Desktop packaging (`.exe`) is Windows-only |

```bash
git clone https://github.com/ycconancn/nexus.git
cd nexus
npm install
npm run dev        # dev mode (frontend HMR + server)
```

Open `http://127.0.0.1:8789`. For production mode run `npm start` (after `npm run build`).

## Code structure

```
server/src/    Admin REST API, embedded gateway, node discovery, CLI install, metering (zero runtime deps)
web/src/       Frontend UI (React + TypeScript + Tailwind)
scripts/       Build, packaging, release, test and screenshot scripts
desktop/       Electron main process
docs/          Design and operations docs (bilingual)
```

## Tests

| Command | Purpose | Prerequisites |
| --- | --- | --- |
| `npm test` | Pure-function regression for URL assembly, 143 assertions | None, no network |
| `npm run smoke` | 17 end-to-end checks | Server running, real Docker environment |
| `npm run build` | Build frontend and server artifacts | None |

**Ensure `npm test` and `npm run build` pass before opening a PR** — both are enforced CI gates. CI does not run `smoke` because it depends on your local container environment.

## Code style

- Languages: TypeScript (frontend and server), JavaScript (scripts and Electron main process), ESM throughout.
- Comments: always in English; keep technical identifiers verbatim (names, config keys, env vars, CLI names, model names, URLs, paths).
- Terminology: Nexus (product), node, provider, gateway, upstream, container, virtual key.
- Keep the server free of runtime dependencies; prefer Node.js built-ins for new features.
- Changes to config keys, ports, or endpoints must be reflected in both language docs and both READMEs.

## Submitting a pull request

1. Fork this repository and clone your fork locally.
2. Create a feature branch off `main`, e.g. `git checkout -b fix/qianfan-url`.
3. Make your changes and run `npm test` and `npm run build`.
4. Use clear, semantic English commit messages. Conventional Commits are recommended:
   - `fix(gateway): correct Qianfan /v2 path joining`
   - `docs: add bilingual contributing guide`
   - `feat(usage): export CSV with per-node breakdown`
5. Push the branch to your fork and open a pull request against `main`.
6. Describe the purpose, linked issue, and test results in the PR. CI must pass, and at least one maintainer must approve before merge.

## Security

- Never commit real API keys, virtual keys, personal paths, or private container names.
- When a screenshot needs to show a container name, use a generic one such as `dev-*-builder-0N`.
- Keys live only on the gateway and are encrypted at rest with AES-256-GCM.

## Code of conduct

Keep discussions focused on the technical work. Assume good intent, and give specific, actionable feedback.

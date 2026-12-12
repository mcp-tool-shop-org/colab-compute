# Ship Gate

> No repo is "done" until every applicable line is checked.
> Copy this into your repo root. Check items off per-release.

**Tags:** `[all]` every repo · `[npm]` `[pypi]` `[vsix]` `[desktop]` `[container]` published artifacts · `[mcp]` MCP servers · `[cli]` CLI tools

---

## A. Security Baseline

- [x] `[all]` SECURITY.md exists (GitHub Private Vulnerability Reporting, supported versions, response timeline) (2026-12-12)
- [x] `[all]` README includes threat model paragraph (data touched, data NOT touched, permissions required) (2026-12-12)
- [x] `[all]` No secrets, tokens, or credentials in source or diagnostics output (2026-12-12) — `scrubColabSecrets()` + TruffleHog + GitHub secret scanning & push protection
- [x] `[all]` No telemetry by default — state it explicitly even if obvious (2026-12-12)

### Default safety posture

- [x] `[cli|mcp|desktop]` Dangerous actions require explicit flags / ownership checks (2026-12-12) — `stopAllOwned()` never stops pre-existing user Colab sessions; CLI `stop` targets explicit `--session` only
- [x] `[cli|mcp|desktop]` File operations constrained to explicit user paths with `0700`/`0600` owner-only permissions, `64 MiB` pre-parse checkpoint cap, and control-byte / leading-`-` rejection (2026-12-12)
- [ ] `[mcp]` SKIP: Library + CLI tool (zero open ports; Ollama runs strictly on Colab VM loopback `127.0.0.1:11434` via `colab exec` stdin)
- [x] `[cli]` Stack traces never exposed — structured `ColabComputeError` diagnostics only (2026-12-12)

## B. Error Handling

- [x] `[all]` Errors follow the Structured Error Shape: `code`, `message`, `hint`, `retryable` (2026-12-12) — `ColabComputeError` (`17` typed `ColabErrorCode` values)
- [x] `[cli]` Exit codes documented and enforced (`0` success, `1` runtime/Colab error, `2` `INVALID_INPUT`) (2026-12-12)
- [x] `[cli]` `--json` emits machine-readable JSON on stdout and structured JSON error envelopes on stderr (2026-12-12)
- [ ] `[mcp]` SKIP: Not an MCP server (consumed by MCP servers such as `@mcptoolshop/sensor-humor`, `@mcptoolshop/polyglot-mcp`, and `ollama-intern-mcp`)
- [x] `[cli]` State/checkpoint corruption degrades gracefully (truncated trailing JSONL crash lines skipped cleanly during `--resume`) (2026-12-12)
- [ ] `[desktop]` SKIP: Not a desktop app
- [ ] `[vscode]` SKIP: Not a VS Code extension

## C. Operator Docs

- [x] `[all]` README is current: what it does, install, usage, hardware catalog, threat model, supported platforms + Node `>= 22.0.0` (2026-12-12)
- [x] `[all]` CHANGELOG.md (Keep a Changelog format) (2026-12-12)
- [x] `[all]` LICENSE file present (MIT) and repo states support status (2026-12-12)
- [x] `[cli]` `--help` and `--version` work across direct execution and POSIX `.bin/colab-compute` symlinks (2026-12-12)
- [x] `[cli|mcp|desktop]` Output modes defined (human table/summary vs `--json`) — secrets redacted across all outputs, errors, and checkpoints (2026-12-12)
- [ ] `[mcp]` SKIP: Not an MCP server
- [x] `[complex]` Starlight Handbook published (`7` pages covering Getting Started, Hardware Catalog, Zero-Tunnel Ollama, `2× T4` Sharding, CLI/API Reference, and Security) (2026-12-12)

## D. Shipping Hygiene

- [x] `[all]` `verify` script exists (`typecheck` + `lint` + `test:coverage` + `build` + `pack:check`) (2026-12-12)
- [x] `[all]` Version in manifest matches git tag & CHANGELOG (2026-12-12) — guarded by `tests/version-alignment.test.ts` + `release.yml`
- [x] `[all]` Dependency scanning runs in CI (2026-12-12) — `ci.yml` `npm audit --audit-level=high` (`/` + `/site`), `dependency-review.yml`, CodeQL, TruffleHog OSS
- [x] `[all]` Automated dependency alerts configured (2026-12-12) — `.github/dependabot.yml` + GitHub Dependabot security updates enabled
- [x] `[npm]` `npm pack --dry-run` includes `dist/`, `README.md`, `CHANGELOG.md`, `SECURITY.md`, `LICENSE` (2026-12-12) — gated by `npm run pack:check` (`< 100 KiB`)
- [x] `[npm]` `engines.node` set (`>=22.0.0`) (2026-12-12)
- [x] `[npm]` Lockfile committed (`package-lock.json` + `site/package-lock.json`) (2026-12-12)
- [ ] `[vsix]` SKIP: Not a VS Code extension
- [ ] `[desktop]` SKIP: Not a desktop app

## E. Identity (soft gate — does not block ship)

- [x] `[all]` Logo in README header (`mcp-tool-shop-org/brand/logos/colab-compute/readme.png`) (2026-12-12)
- [ ] `[all]` SKIP: Pre-1.0 (`0.x`) library; 7-language `polyglot-mcp` translations are opt-in per studio GPU spend policy and scheduled for `1.0` promotion
- [x] `[org]` Landing page + Starlight Handbook (`@mcptoolshop/site-theme` at `https://mcp-tool-shop-org.github.io/colab-compute/`) (2026-12-12)
- [x] `[all]` GitHub repo metadata: description, homepage, topics (2026-12-12)

---

## Gate Rules

**Hard gate (A–D):** Must pass before any version is tagged or published.
If a section doesn't apply, mark `SKIP:` with justification — don't leave it unchecked.

**Soft gate (E):** Should be done. Product ships without it, but isn't "whole."

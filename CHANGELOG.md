# Changelog

All notable changes to `@mcptoolshop/colab-compute` are documented here.

## [0.2.2] - 2026-12-29

### Fixed
- **Hardware catalog & secret-redaction parity with colab-runner (src/types.ts, src/cards.ts, src/session-manager.ts, src/secrets.ts, [#6](https://github.com/mcp-tool-shop-org/colab-compute/pull/6)):** Added A100_80GB, H100 (vailable: false, rejected with CAPACITY_UNAVAILABLE), CARD_ALIASES, aligned minRateCuPerHr and V5E1/V6E1 card class, and expanded secret redaction for HF_TOKEN=, Google OAuth ya29./1//, and shorter JWT segments.
- **CI built-site accessibility gate & Pages trigger hygiene (.github/workflows/ci.yml, .github/workflows/pages.yml, 	ests/site-a11y.test.ts, [#6](https://github.com/mcp-tool-shop-org/colab-compute/pull/6)):** Enforced built-HTML accessibility assertions in CI via REQUIRE_SITE_DIST=1 and expanded Pages push triggers to include package.json, package-lock.json, and CHANGELOG.md.

## [0.2.1] - 2026-12-29

### Performance
- **Non-blocking async fd-based checkpoint I/O (`src/shard-pool.ts`, `src/cli.ts`, [#4](https://github.com/mcp-tool-shop-org/colab-compute/pull/4)):** Replaced synchronous `node:fs` calls in `loadResumedOutcomes`, `AsyncCheckpointWriter`, and `writeSecureOutputFile` with `node:fs/promises` fd-based operations (`open`/`chmod`/`stat`/`read`/`write`/atomic `rename`), coalesced non-blocking append flushing, and isolated checkpoint persistence outside `workerFn` retry handling so disk I/O errors cannot re-bill GPU items.
- **Shared preflight & parallel worker warmup (`src/session-manager.ts`, `src/shard-pool.ts`, [#4](https://github.com/mcp-tool-shop-org/colab-compute/pull/4)):** Added `preflightBatch()` (fetching `listSessions` and `readUsage` once before fan-out) and parallelized Phase 1 worker provisioning and `onWorkerStart` warmup via `Promise.allSettled` with deterministic worker ordering and full partial-startup teardown (`2.36x` faster 3-worker warmup).

### Accessibility & Security
- **Docs site WCAG 2.2 AA & dependency hygiene (`site/`, [#3](https://github.com/mcp-tool-shop-org/colab-compute/pull/3)):** Upgraded `@mcptoolshop/site-theme` to `2.4.1`, cleared `site/` audit vulnerabilities (`0` vulnerabilities), set `logo.alt: ''`, added WCAG 2.2 AA light/dark Starlight palettes, raised `--color-edge` to `#71717a`, enforced 320px reflow and `>= 24px` targets, and added keyboard-scrollable code/table regions and accessible Search shortcut `<kbd>`.

## [0.2.0] - 2026-12-12

### Added
- **Landing Page & 7-Page Starlight Handbook (`site/`):** Published full `@mcptoolshop/site-theme` product site and Pagefind-searchable Starlight handbook (`Getting Started`, `Hardware Catalog & Shape Guards`, `Zero-Tunnel Ollama Transport`, `2× T4 Horizontal Sharding`, `CLI & API Reference`, and `Security & Budget Discipline`), plus canonical dual-GPU brand mark in `mcp-tool-shop-org/brand`.
- **Tarball & Version Integrity Gates (`scripts/check-pack.mjs`, `tests/version-alignment.test.ts`):** Added `npm run pack:check` (`< 100 KiB` packed budget, required entrypoints, zero test/site/checkpoint/sourcemap leaks) and automated `package.json` / `package-lock.json` / `CHANGELOG.md` version parity checks.
- **Supply-Chain & OpenSSF Hardening (`.github/`):** Least-privilege `permissions: {}` across all workflows, keyless Sigstore Cosign `.sigstore.json` bundle signing alongside SLSA provenance and CycloneDX SBOMs on immutable releases, isolated OIDC Codecov uploads (`codecov.yml`), TruffleHog OSS secret scanning, `.github/dependabot.yml`, and PR-time `site/` Starlight build + zero-vulnerability audit verification.

### Fixed
- **POSIX Symlink CLI Entrypoint (`src/cli.ts`):** Added `isDirectMainModule()` using `realpathSync()` so invoking `colab-compute` through `npx` or `node_modules/.bin/colab-compute` symlinks on Linux and macOS executes cleanly instead of exiting silently.
- **Negative Numeric Flag Parsing & Strict CLI Validation (`src/cli.ts`):** Fixed `parseArgv()` so negative numeric arguments (such as `--min-balance -1` or `--cap -5`) are parsed as flag values and rejected with exit code `2` (`INVALID_INPUT`) rather than treated as boolean flags; added strict validation for `--shape`, `--mode`, and positive numeric bounds.

### Security
- **Owner-Only File Permissions & Path Hardening (`src/shard-pool.ts`, `src/cli.ts`, `src/cards.ts`, `src/cli-transport.ts`):** Enforced `0700` directory and `0600` file permissions (with atomic temp-file rename on `--out` and a `64 MiB` pre-parse checkpoint size cap), full ASCII control-byte (`\x00-\x1f`, `\x7f`) rejection via `assertSafePath()`, Ollama Cloud tag (`:cloud` / `-cloud`) rejection in `validateModelName()`, and a `32 MiB` subprocess stdout/stderr cap (`maxBufferBytes`) in `spawnRaw()`.

## [0.1.0] - 2026-12-11

### Added
- **Zero-Dependency Colab Compute Units Engine (`src/`):**
  - Empirically verified Colab hardware & shape catalog (`T4` default, `L4`, `A100`, `G4`, `V5E1`, `V6E1`, `CPU`) with Standard-only `--high-mem` guards and `T4` `sm_75` FP16 metadata.
  - Zero-shell-interpolation `google-colab-cli` transport supporting Linux, macOS, and Windows WSL (`exec colab "$@"`), full `colab usage` / `colab sessions` parsers, and `scrubColabSecrets()` redaction.
  - `ColabSessionManager` with `auto` / comma-chain capacity fallback (`L4,T4` on `503`/`412`, fast fail on `401`/`403`), launch-time balance/rate guards, runtime `capCu` + `wallMs` enforcement, per-call random-nonce base64 sentinel `execPythonJson()`, `probeVmSpecs()`, safe `uploadFile()`/`downloadFile()`, and `SIGINT`/`SIGTERM` owned-session cleanup.
  - Full zero-tunnel `ColabOllamaClient` (`/api/chat`, `/api/generate`, `/api/embed`, `/api/tags`, `/api/ps`, `unload()`, `probe()`, automatic VM `zstd` + `ollama serve` bootstrap and preemption cache eviction).
  - Horizontal `ColabShardPool` (`runShardedOllamaBatch`, `runShardedPythonBatch`) with `2× T4` / multi-pool work-stealing, graceful `HTTP 412` auto-degrade, VM-death item recovery, scrubbed atomic JSONL checkpoints with `--resume`, and guaranteed `finally` session teardown.
  - Shipped `colab-compute` CLI (`doctor`, `usage`, `cards`, `probe`, `chat`, `generate`, `embed`, `shard`, `stop`).
- **Verification & Governance:** `6` test suites (`20` tests incl. real subprocess & `fast-check` fuzz tests, `92.25%` stmts / `81.78%` branches V8 coverage), SHA-pinned GitHub Actions CI, CodeQL, Dependency Review, Scorecard, Fuzzing, and Node 24 OIDC + CycloneDX SBOM Immutable Release workflow.

# Changelog

All notable changes to `@mcptoolshop/colab-compute` are documented here.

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

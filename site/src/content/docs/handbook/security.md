---
title: Security & Budget Discipline
description: Threat model, zero-shell-interpolation subprocess safety, secret redaction, 3-stop-reason Compute Unit budget policy, and Sigstore provenance verification.
sidebar:
  order: 6
---

## Threat Model & Security Boundaries

| Boundary | Guarantee |
| :--- | :--- |
| **Runtime dependencies** | **Zero** (`"dependencies": {}`). Uses Node.js `>= 22` built-in modules (`node:child_process`, `node:crypto`, `node:fs`, `node:path`, `node:url`) only. |
| **Subprocess execution** | Every `google-colab-cli` invocation runs via `spawn(cmd, args, { shell: false })`. Windows WSL fallback passes arguments strictly through positional `"$@"` (`wsl -e bash -lc 'exec colab "$@"' -- ...args`). Subprocess stdout/stderr accumulation is capped (`32 MiB` default `maxBufferBytes`) to prevent host OOM. |
| **Input & path validation** | Session names, model names, and all CLI / file-transfer paths reject leading `-` flag injection and ASCII control bytes (`\x00-\x1f`, `\x7f`). Ollama Cloud billing tags (`:cloud`, `-cloud`) are blocked by policy. |
| **VM network posture** | Zero external proxies, tunnels, or open ports. `ollama serve` binds strictly to VM loopback (`127.0.0.1:11434`), queried over `colab exec` stdin with base64 JSON payloads and unique 64-bit random per-call sentinel nonces. |
| **Filesystem permissions** | Checkpoint directories and `--out` directories are created with `0700` permissions; JSONL checkpoints (`64 MiB` pre-parse cap) and `--out` files are written with `0600` owner-only permissions (atomic PID temp-file rename on `--out`). |
| **Telemetry** | **None.** Zero analytics, beacons, or background network calls. |

## Automatic Secret Redaction (`scrubColabSecrets`)

All `ColabComputeError` messages/hints, captured CLI stderr, JSONL checkpoint lines, and `--out` records pass through `scrubColabSecrets()`, redacting:

- `colab-runtime-proxy-token=...`
- `access_token=...` and `refresh_token=...`
- Google OAuth tokens (`ya29....`, `1//...`)
- `Authorization: Bearer ...` headers
- Google API keys (`AIza...`)
- Hugging Face tokens (`hf_...`) and `HF_TOKEN=...` assignments
- GitHub classic & fine-grained PATs (`ghp_...`, `gho_...`, `ghs_...`, `github_pat_...`)
- npm tokens (`npm_...`)
- Raw 3-part base64url JWTs (`eyJ...`)

## 3-Stop-Reason Compute Unit Budget Policy

To prevent both runaway spend and premature mid-window kills, `@mcptoolshop/colab-compute` separates **launch-time preflight guards** from **runtime stop reasons**:

- **Launch-time preflight only (`preflightBeforeProvision`):**
  - `minBalanceCu` — refuses to open a new VM if `colab usage` reports fewer Compute Units than required.
  - `maxRateCuPerHr` — refuses to open a new VM if existing account burn rate already exceeds your threshold. *(Never checked mid-run, so transient billing-rate lag cannot kill a healthy running job.)*
- **Three runtime stop reasons only:**
  1. **Cap (`CAP_EXCEEDED`):** Estimated cumulative Compute Unit burn across process-owned sessions reaches `capCu`.
  2. **Wall (`WALL_EXCEEDED`):** Elapsed wall-clock time since first owned session start reaches `wallMs`.
  3. **Dead job / Preemption:** Unrecoverable VM failure (with automatic item work-stealing onto surviving workers in `ColabShardPool`).

## Verifying Release Provenance

Every release of `@mcptoolshop/colab-compute` is published from GitHub Actions via **npm OIDC Trusted Publishing**, accompanied by a CycloneDX SBOM, SLSA v1 build provenance attestation, and keyless **Sigstore Cosign** `.sigstore.json` bundles on an immutable GitHub Release:

```bash
# 1. Verify npm registry Sigstore provenance signatures
npm audit signatures

# 2. Verify GitHub Artifact Attestations (SLSA build provenance)
gh attestation verify --repo mcp-tool-shop-org/colab-compute mcptoolshop-colab-compute-0.2.0.tgz

# 3. Verify keyless Cosign bundle on downloaded release artifacts
cosign verify-blob \
  --bundle mcptoolshop-colab-compute-0.2.0.tgz.sigstore.json \
  --certificate-identity-regexp "https://github.com/mcp-tool-shop-org/colab-compute/.github/workflows/release.yml@refs/tags/v.*" \
  --certificate-oidc-issuer "https://token.actions.githubusercontent.com" \
  mcptoolshop-colab-compute-0.2.0.tgz
```

## Reporting a Vulnerability

Please report suspected security vulnerabilities privately via [GitHub Private Vulnerability Reporting](https://github.com/mcp-tool-shop-org/colab-compute/security/advisories/new).

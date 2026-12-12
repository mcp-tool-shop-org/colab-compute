# Security Policy

## Supported Versions

| Version | Supported |
| :--- | :---: |
| `0.2.x` | Yes |
| `< 0.2.0` | No (upgrade to `>= 0.2.0`) |

## Reporting a Vulnerability

Please report security vulnerabilities privately via [GitHub Private Vulnerability Reporting](https://github.com/mcp-tool-shop-org/colab-compute/security/advisories/new). Do not open public issues for suspected security defects.

- **Acknowledgement SLA:** Within 72 hours.
- **Remediation target:** Within 14 days for confirmed high/critical findings.

## Security Model & Guarantees

- **Zero runtime npm dependencies:** `@mcptoolshop/colab-compute` (`"dependencies": {}`) uses Node.js `>= 22` built-in modules only (`node:child_process`, `node:crypto`, `node:fs`, `node:path`, `node:url`).
- **Zero telemetry:** No analytics, usage beacons, or unsolicited network calls are performed.
- **Zero shell interpolation & bounded IPC:** Every `google-colab-cli` invocation uses `spawn(..., { shell: false })` with a `32 MiB` default subprocess output cap (`maxBufferBytes`). On Windows WSL, arguments pass strictly via positional `"$@"` (`wsl -e bash -lc 'exec colab "$@"' -- ...args`). Session names, model names, CLI file flags, and upload/download paths reject leading `-` flag injection and ASCII control bytes (`\x00-\x1f`, `\x7f`). Ollama Cloud billing tags (`:cloud`, `-cloud`) are blocked by policy.
- **No external proxies or tunnels:** Ollama runs strictly on Colab VM loopback (`127.0.0.1:11434`) accessed over `colab exec` stdin with base64-encoded JSON payloads and unique 64-bit random per-call sentinel nonces.
- **Owner-only filesystem permissions:** Checkpoint and `--out` directories are created with `0700` mode, checkpoint logs enforce a `64 MiB` pre-parse size cap and `0600` mode, and CLI `--out` files write atomically via PID-scoped temp files with `0600` permissions.
- **Secret scrubbing:** `scrubColabSecrets()` redacts `colab-runtime-proxy-token`, `access_token`, `refresh_token`, `Bearer` headers, `AIza...` keys, `hf_...`, `ghp_`/`github_pat_`, `npm_...`, and raw JWTs from all CLI diagnostics, thrown errors, `--out` records, and checkpoint writes.
- **Spend & lifecycle safety:** Never provisions a VM below `minBalanceCu` or above launch-time `maxRateCuPerHr`, enforces hard `capCu` / `wallMs` runtime stop gates, never stops pre-existing user sessions it merely attached to, and stops process-owned sessions on exit / `SIGINT` / `SIGTERM`.

## Verifying Releases

Every release is published via npm OIDC Trusted Publishing with SLSA v1 build provenance, a CycloneDX SBOM, and keyless Sigstore Cosign `.sigstore.json` bundles on an immutable GitHub Release:

```bash
# 1. Verify npm registry provenance signatures
npm audit signatures

# 2. Verify GitHub SLSA build provenance attestation
gh attestation verify --repo mcp-tool-shop-org/colab-compute <tarball.tgz>

# 3. Verify keyless Cosign signature bundle
cosign verify-blob \
  --bundle <tarball.tgz>.sigstore.json \
  --certificate-identity-regexp "https://github.com/mcp-tool-shop-org/colab-compute/.github/workflows/release.yml@refs/tags/v.*" \
  --certificate-oidc-issuer "https://token.actions.githubusercontent.com" \
  <tarball.tgz>
```

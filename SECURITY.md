# Security Policy

## Reporting a Vulnerability

Please report security vulnerabilities privately via [GitHub Private Vulnerability Reporting](https://github.com/mcp-tool-shop-org/colab-compute/security/advisories/new). Do not open public issues for suspected security defects.

## Security Model & Guarantees

- **Zero runtime npm dependencies:** `@mcptoolshop/colab-compute` uses Node.js 22+ built-in modules only (`node:child_process`, `node:crypto`, `node:fs`, `node:path`, `node:url`).
- **Zero shell interpolation:** Every `google-colab-cli` invocation uses `spawn(..., { shell: false })`. On Windows WSL, arguments pass strictly via positional `"$@"` (`wsl -e bash -lc 'exec colab "$@"' -- ...args`). Session names, model names, and upload/download paths reject leading `-` flag injection and control bytes.
- **No external proxies or tunnels:** Ollama runs strictly on VM loopback (`127.0.0.1:11434`) accessed over `colab exec` stdin with base64-encoded JSON payloads and unique 64-bit random per-call sentinel nonces.
- **Secret scrubbing:** `scrubColabSecrets()` redacts `colab-runtime-proxy-token`, `access_token`, `refresh_token`, `Bearer` headers, `AIza...` keys, `hf_...`, `ghp_`/`github_pat_`, `npm_...`, and raw JWTs from all CLI diagnostics, thrown errors, and checkpoint writes.
- **Spend & lifecycle safety:** Never provisions a VM below `minBalanceCu` or above launch-time `maxRateCuPerHr`, enforces hard `capCu` / `wallMs` gates, never stops pre-existing user sessions it merely attached to, and stops process-owned sessions on exit / `SIGINT` / `SIGTERM`.

## Verifying Releases

```bash
npm audit signatures
gh attestation verify --repo mcp-tool-shop-org/colab-compute <tarball.tgz>
```

<p align="center">
  <img src="https://raw.githubusercontent.com/mcp-tool-shop-org/brand/main/logos/colab-compute/readme.png" alt="colab-compute" width="400">
</p>

<p align="center">
  <a href="https://github.com/mcp-tool-shop-org/colab-compute/actions/workflows/ci.yml"><img src="https://github.com/mcp-tool-shop-org/colab-compute/actions/workflows/ci.yml/badge.svg" alt="CI"></a>
  <a href="https://codecov.io/gh/mcp-tool-shop-org/colab-compute"><img src="https://codecov.io/gh/mcp-tool-shop-org/colab-compute/graph/badge.svg" alt="Coverage"></a>
  <a href="https://www.npmjs.com/package/@mcptoolshop/colab-compute"><img src="https://img.shields.io/npm/v/@mcptoolshop/colab-compute" alt="npm"></a>
  <a href="LICENSE"><img src="https://img.shields.io/badge/license-MIT-blue" alt="MIT License"></a>
  <a href="https://mcp-tool-shop-org.github.io/colab-compute/"><img src="https://img.shields.io/badge/Landing_Page-live-blue" alt="Landing Page"></a>
  <a href="https://scorecard.dev/viewer/?uri=github.com/mcp-tool-shop-org/colab-compute"><img src="https://api.scorecard.dev/projects/github.com/mcp-tool-shop-org/colab-compute/badge" alt="OpenSSF Scorecard"></a>
  <a href="https://www.bestpractices.dev/en/projects/18075"><img src="https://www.bestpractices.dev/projects/18075/badge" alt="OpenSSF Best Practices"></a>
</p>

<p align="center">
  Zero-dependency Node.js / TypeScript library and CLI for putting idle <strong>Google Colab Compute Units</strong> to work safely across MCP servers, CLIs, and batch pipelines — leading with <strong><code>T4</code> (<code>16 GB</code>)</strong> availability, automatic GPU capacity fallback (<code>L4,T4</code> / <code>auto</code>), ToS-compliant Ollama-over-Colab, and <strong><code>2× T4</code> horizontal task sharding</strong>.
</p>

---

## Why This Exists

Colab Pro, Pro+, and Google AI subscribers often sit on expiring monthly Compute Units because `L4`, `A100`, and `G4` pools frequently return `HTTP 503`, while **`T4` (`16 GB` VRAM, ~`1.07 CU/hr`, `2` concurrent sessions per account)** is reliably available.

`@mcptoolshop/colab-compute` packages the operational rules earned across hundreds of Colab GPU-hours into one reusable zero-dependency TypeScript package:

- **T4-first default + capacity fallback chains:** Defaults to `T4`, supports `auto` (`['T4', 'L4']`) or custom priority chains like `L4,T4` — stepping to the next GPU on `503`/`412`/capacity failures while aborting immediately on `401`/`403` auth errors.
- **Verified hardware & shape guards:** Knows `T4` (`sm_75`) lacks native `BF16` (`recommendedDtype: 'fp16'`), caps single-pool `T4` concurrency at `2`, and never passes `--high-mem` to Standard-only cards (`L4`, `G4`, `V5E1`, `V6E1`).
- **Zero-tunnel Ollama-over-Colab (100% Colab ToS-compliant):** Runs `ollama serve` strictly on VM loopback (`127.0.0.1:11434`) over `colab exec` stdin with base64 JSON payloads and unique 64-bit random per-call sentinel nonces (immune to CLI update banners and prompt-injection framing attacks). Supports `/api/chat`, `/api/generate`, `/api/embed`, `/api/tags`, `/api/ps`, `$0.00` `probe()`, and explicit VRAM `unload()`.
- **`2× T4` & multi-pool horizontal task sharding (`ColabShardPool`):**
  - Data/task-parallel sharding across `1..2` `T4` workers (or explicit multi-pool chains like `[['T4'], ['T4'], ['L4']]`). *(Does not attempt fragile cross-VM NCCL model splitting over proxied internet.)*
  - Auto-degrades cleanly to `1` worker if worker `#2` hits `HTTP 412` / `503`.
  - Dynamic work-stealing queue recovers automatically if a VM preempts mid-batch.
  - Incremental secret-scrubbed JSONL checkpointing (`0700`/`0600` owner-only permissions) + `--resume` so interrupted runs never re-bill finished items.
- **3-stop-reason budget safety & orphan-VM cleanup:** Enforces launch-time `minBalanceCu` / `maxRateCuPerHr`, runtime `capCu` + `wallMs`, redacts `colab-runtime-proxy-token` JWTs and OAuth/API tokens everywhere, and installs `SIGINT`/`SIGTERM` cleanup hooks to stop process-owned sessions (never stopping pre-existing user sessions).

## Requirements

- Node.js `>= 22.0.0`
- `google-colab-cli` (`uv tool install google-colab-cli` on Linux, macOS, or Windows WSL) authenticated via `colab auth`

## Install

```bash
npm install @mcptoolshop/colab-compute
```

## Quick Start — TypeScript

### 1. Ollama chat / generate / embed on T4 (with `L4 -> T4` fallback)

```ts
import { ColabOllamaClient, ColabSessionManager, parseCardChain } from '@mcptoolshop/colab-compute';

const manager = new ColabSessionManager({
  minBalanceCu: 2.0,
  capCu: 3.0,
  wallMs: 30 * 60_000,
});
manager.installProcessCleanupHooks();

const ollama = new ColabOllamaClient(manager, {
  session: 'my-tool',
  cardChain: parseCardChain('L4,T4'), // tries L4, falls back cleanly to T4 on 503
  defaultModel: 'qwen2.5:14b',
});

try {
  const res = await ollama.chat({
    model: 'qwen2.5:14b',
    messages: [{ role: 'user', content: 'Summarize this diff in 2 sentences.' }],
  });
  console.log(res.content);
} finally {
  await ollama.close(); // stops VM if owned by this process
}
```

### 2. Horizontal `2× T4` sharding with checkpoint & resume

```ts
import { ColabSessionManager, runShardedOllamaBatch } from '@mcptoolshop/colab-compute';

const manager = new ColabSessionManager({ capCu: 4.0, wallMs: 45 * 60_000 });

const items = ['ja', 'zh', 'es', 'fr', 'hi', 'it', 'pt-BR'].map((lang) => ({
  id: lang,
  payload: {
    kind: 'generate' as const,
    request: { model: 'translategemma:12b', prompt: `Translate to ${lang}: Hello world` },
  },
}));

const summary = await runShardedOllamaBatch(manager, items, {
  sessionPrefix: 'translate',
  maxWorkers: 2, // 2x T4 in parallel; auto-degrades to 1x T4 on HTTP 412
  cardChain: ['T4'],
  checkpointPath: '.colab-checkpoints/translations.jsonl',
  resume: true,
});

console.log(summary.succeeded, summary.estimatedCuSpent, summary.allSessionsStopped);
```

## CLI Usage

```bash
# Verify google-colab-cli / WSL bridge, auth, CU balance, and active sessions ($0.00)
colab-compute doctor

# Inspect verified Colab card limits, VRAM, FP16/BF16 support, and pool ceilings ($0.00)
colab-compute cards

# Dry-run a 2x T4 JSONL shard batch with zero Colab calls ($0.00)
colab-compute shard --input tasks.jsonl --workers 2 --gpu T4 --model qwen2.5:14b --dry-run

# Run a live 2x T4 sharded batch with hard cap, wall limit, and resumable checkpoint
colab-compute shard --input tasks.jsonl --out results.jsonl --checkpoint ckpt.jsonl \
  --resume --workers 2 --gpu T4 --model qwen2.5:14b --cap 3.0 --wall-s 1800
```

## Hardware Catalog

| Card | Class | VRAM | Recommended Dtype | Per-Account Pool Ceiling | Allowed Shapes | Min CU/hr | Recommended Max Ollama (Q4) |
| :--- | :---: | ---: | :---: | :---: | :--- | ---: | ---: |
| **`T4`** *(default)* | GPU | `16 GB` | `fp16` *(no BF16)* | `2` | `standard`, `high-mem` | `1.07` | `14B` |
| `L4` | GPU | `24 GB` | `bf16` | `3` | `standard` only | `1.00` | `24B` |
| `A100` | GPU | `40 GB` | `bf16` | `3` | `standard`, `high-mem` | `1.00` | `32B` |
| `A100_80GB` | GPU | `80 GB` | `bf16` | `3` | `high-mem` only | `1.00` | `70B` |
| `G4` | GPU | `96 GB` | `bf16` | `3` | `standard` only | `10.05` | `72B` |
| `V5E1` / `V6E1` | GPU (TPU) | `16/32 GB` | `bf16` | `1` each | `standard` only | `1.00` | — |
| `H100` *(unavailable)* | GPU | `80 GB` | `bf16` | `0` | `standard`, `high-mem` | `1.00` | — |
| `CPU` | CPU | — | `fp32` | `5` | `high-mem` only | `0.26` | `3B` |

## Documentation

Full guides, CLI flags, TypeScript API contracts, and sharding recipes live in the [Starlight Handbook](https://mcp-tool-shop-org.github.io/colab-compute/handbook/).

## Security & Threat Model

| Aspect | Detail |
| :--- | :--- |
| **Data touched** | User-specified `--input`, `--script`, `--checkpoint`, and `--out` files (`0700`/`0600` owner-only permissions on checkpoints and outputs); explicit `uploadFile()`/`downloadFile()` paths; subprocess calls to local `google-colab-cli` (`colab`). |
| **Data NOT touched** | Zero telemetry, zero analytics, zero unsolicited network calls, zero Ollama Cloud (`:cloud` / `-cloud`) model execution, and zero modification or termination of pre-existing user Colab sessions (`ownedByProcess: false`). |
| **Permissions & Subprocess** | Zero runtime npm dependencies (`"dependencies": {}`). All `colab` invocations use `spawn(..., { shell: false })` with `32 MiB` output caps (`maxBufferBytes`), positional WSL argument forwarding (`exec colab "$@"`), and ASCII control-byte / leading-`-` path rejection. |
| **VM Network & Secrets** | `ollama serve` binds strictly to Colab VM loopback (`127.0.0.1:11434`) over `colab exec` stdin base64 payloads framed by random 64-bit per-call nonces. `scrubColabSecrets()` redacts proxy JWTs, OAuth tokens, and API keys across stderr, errors, and checkpoints. |

See [SECURITY.md](SECURITY.md) for private vulnerability reporting and Sigstore Cosign / SLSA provenance verification commands, and [SHIP_GATE.md](SHIP_GATE.md) for the release readiness audit.

## License

[MIT](LICENSE)

---

<p align="center">
  Built by <a href="https://mcp-tool-shop.github.io/">MCP Tool Shop</a>
</p>

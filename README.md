# @mcptoolshop/colab-compute

Zero-dependency Node.js / TypeScript library and CLI for putting idle **Google Colab Compute Units** to work across MCP servers, CLIs, and batch pipelines — leading with **`T4` (`16 GB`)** availability, automatic GPU capacity fallback (`L4,T4` / `auto`), ToS-compliant Ollama-over-Colab, and **`2× T4` horizontal task sharding**.

## Why this exists

Colab Pro / Pro+ / Google AI subscribers often sit on expiring monthly Compute Units because `L4`, `A100`, and `G4` pools frequently return `HTTP 503`, while **`T4` (`16 GB` VRAM, ~`1.07 CU/hr`, `2` concurrent sessions per account)** is reliably available.

`@mcptoolshop/colab-compute` packages the hard-won operational rules from running hundreds of Colab GPU-hours into one reusable zero-dependency TypeScript library:

- **T4-first default + capacity fallback chains:** Defaults to `T4`, supports `auto` (`['T4', 'L4']`) or custom priority chains like `L4,T4` — stepping to the next GPU on `503`/`412`/capacity failures while aborting immediately on `401`/`403` auth errors.
- **Verified hardware & shape guards:** Knows that `T4` (`sm_75`) lacks native `BF16` (`recommendedDtype: 'fp16'`), caps single-pool `T4` concurrency at `2`, and never passes `--high-mem` to Standard-only cards (`L4`, `G4`, `V5E1`, `V6E1`).
- **Zero-tunnel Ollama-over-Colab (100% Colab ToS-compliant):** Runs `ollama serve` strictly on VM loopback (`127.0.0.1:11434`) over `colab exec` stdin with base64 JSON payloads and unique per-call random sentinel nonces (immune to CLI update banners and prompt-injection framing attacks). Supports `/api/chat`, `/api/generate`, `/api/embed`, `/api/tags`, `/api/ps`, and explicit VRAM `unload()`.
- **`2× T4` & multi-pool horizontal task sharding (`ColabShardPool`):**
  - Data/task-parallel sharding across `1..2` `T4` workers (or explicit multi-pool chains like `[['T4'], ['T4'], ['L4']]`). *(Does not attempt fragile cross-VM NCCL model splitting over proxied internet.)*
  - Auto-degrades cleanly to `1` worker if worker `#2` hits `HTTP 412` / `503`.
  - Dynamic work-stealing queue recovers automatically if a VM preempts mid-batch.
  - Incremental secret-scrubbed JSONL checkpointing + `--resume` so interrupted runs never re-bill finished items.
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
| `A100` | GPU | `40/80 GB` | `bf16` | `3` | `standard`, `high-mem` | `5.30` | `32B` |
| `G4` | GPU | `96 GB` | `bf16` | `3` | `standard` only | `10.05` | `72B` |
| `V5E1` / `V6E1` | TPU | `16/32 GB` | `bf16` | `1` each | `standard` only | `1.50` / `2.50` | — |
| `CPU` | CPU | — | `fp32` | `5` | `high-mem` only | `0.26` | `3B` |

## Security

See [SECURITY.md](SECURITY.md) for threat model, secret scrubbing guarantees, zero-shell-interpolation subprocess policy, and vulnerability reporting.

## License

[MIT](LICENSE)

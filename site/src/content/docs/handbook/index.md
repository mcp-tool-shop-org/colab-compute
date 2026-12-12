---
title: Welcome to colab-compute
description: Zero-dependency Node.js/TypeScript engine and CLI for spending Google Colab Compute Units safely across MCP servers, CLIs, and 2x T4 sharded pipelines.
sidebar:
  order: 0
---

`@mcptoolshop/colab-compute` is a zero-dependency Node.js and TypeScript library (plus shipped `colab-compute` CLI) for putting **Google Colab Compute Units (CUs)** to work safely across MCP servers, developer CLIs, and batch inference or evaluation jobs.

Return to the [Landing Page](/colab-compute/) or browse the source on [GitHub](https://github.com/mcp-tool-shop-org/colab-compute).

## Why colab-compute?

Colab Pro, Pro+, and Google AI subscribers frequently accumulate monthly Compute Units that expire unused because premium GPU pools (`L4`, `A100`, `G4`) intermittently return `HTTP 503 Service Unavailable`, while **`T4` (`16 GB` VRAM, ~`1.07 CU/hr`, `2` concurrent sessions per account)** remains consistently available.

Building raw wrappers around `google-colab-cli` in individual tools tends to repeat the same subtle failure modes:

- Passing `--high-mem` to Standard-only cards (`L4`, `G4`, `V5E1`, `V6E1`), which fails provisioning immediately.
- Requesting `bfloat16` kernels on `T4` (`sm_75` Turing), which lacks native hardware `BF16`.
- Opening external reverse tunnels or public HTTP proxies into Colab VMs, violating Google Colab Terms of Service.
- Leaking `colab-runtime-proxy-token` JWTs into stderr logs or checkpoint files.
- Leaving orphaned paid GPU sessions burning Compute Units overnight after `SIGINT` or uncaught exceptions.

`@mcptoolshop/colab-compute` solves all five problems in one auditable, zero-dependency TypeScript package (`node >= 22.0.0`).

## Architecture at a Glance

| Module | Responsibility |
| :--- | :--- |
| `cards.ts` | Verified Colab hardware matrix (`T4`, `L4`, `A100`, `G4`, `V5E1`, `V6E1`, `CPU`), `parseCardChain()`, Standard-only `--high-mem` shape guards, pool-ceiling clamping, and input/path validators. |
| `cli-transport.ts` | Zero-shell-interpolation `spawn(..., { shell: false })` wrapper for `google-colab-cli` across Linux, macOS, and Windows WSL (`exec colab "$@"`), output buffer cap (`32 MiB`), and `colab usage` / `colab sessions` parsers. |
| `secrets.ts` | `scrubColabSecrets()` token redaction and structured `ColabComputeError` (`code`, `message`, `hint`, `retryable`). |
| `session-manager.ts` | `ColabSessionManager` — capacity fallback (`L4,T4` / `auto`), launch-time balance & burn-rate preflight, runtime `capCu` + `wallMs` budget stops, random-nonce base64 `execPythonJson()`, file transfer, and `SIGINT`/`SIGTERM` owned-VM teardown. |
| `ollama.ts` | `ColabOllamaClient` — 100% ToS-compliant VM-loopback (`127.0.0.1:11434`) Ollama client (`chat`, `generate`, `embed`, `tags`, `ps`, `unload`, `$0.00` `probe`) with automatic `ollama serve` bootstrap and preemption recovery. |
| `shard-pool.ts` | `ColabShardPool` (`runShardedOllamaBatch`, `runShardedPythonBatch`) — `2× T4` & multi-pool dynamic work-stealing queue, `HTTP 412` auto-degrade, `0700`/`0600` atomic JSONL checkpoints, and `--resume`. |
| `cli.ts` | Shipped `colab-compute` CLI (`doctor`, `usage`, `cards`, `probe`, `chat`, `generate`, `embed`, `shard`, `stop`). |

## Next Steps

- [Getting Started](../getting-started/) — Install `@mcptoolshop/colab-compute`, authenticate `google-colab-cli`, and run `$0.00` preflight checks.
- [Hardware Catalog & Shape Guards](../hardware-catalog/) — Choose the right GPU/TPU chain, precision (`fp16` vs `bf16`), and worker ceiling.
- [Zero-Tunnel Ollama Transport](../ollama-transport/) — Run `14B`–`72B` open-weight Ollama models inside Colab VMs without external tunnels.
- [2× T4 Horizontal Sharding](../sharding/) — Fan out JSONL and Python batches with work-stealing and resumable checkpoints.
- [CLI & API Reference](../reference/) — Every command flag, TypeScript interface, and error code.
- [Security & Budget Discipline](../security/) — Threat model, secret scrubbing, 3-stop-reason policy, and Sigstore release verification.

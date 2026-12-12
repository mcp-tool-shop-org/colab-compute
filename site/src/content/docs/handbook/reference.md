---
title: CLI & API Reference
description: Complete command-line flags, exit codes, TypeScript classes, helper functions, and structured ColabErrorCode catalog.
sidebar:
  order: 5
---

## CLI Commands (`colab-compute`)

| Command | Billing | Description |
| :--- | :---: | :--- |
| `colab-compute cards [--json]` | `$0.00` | Print verified hardware specs, VRAM, dtype, pool ceilings, shapes, min CU/hr, and max recommended Ollama size. |
| `colab-compute usage [--json]` | `$0.00` | Query live Colab Compute Unit balance, active burn rate (`CU/hr`), and active assignment count. |
| `colab-compute doctor [--json]` | `$0.00` | Verify `google-colab-cli` / WSL bridge, authentication, CU balance, and active sessions. |
| `colab-compute probe [options]` | `$0.00` | Non-billing preflight check for `--session`, `--gpu`, and `--model`. |
| `colab-compute chat --prompt <text>` | Paid VM | Run one Ollama `/api/chat` turn inside a managed Colab VM (stops owned VM on exit unless `--keep-alive`). |
| `colab-compute generate --prompt <text>` | Paid VM | Run one Ollama `/api/generate` completion inside a managed Colab VM. |
| `colab-compute embed --input <text>` | Paid VM | Generate vector embeddings via Ollama `/api/embed` inside a managed Colab VM. |
| `colab-compute shard --input <file.jsonl>` | `$0` (`--dry-run`) / Paid | Shard a JSONL batch (`--mode generate\|chat\|embed\|python`) across `1..N` Colab workers. |
| `colab-compute stop --session <name>` | `$0.00` | Explicitly stop a named Colab session. |

### CLI Flags

| Flag | Default | Validation & Behavior |
| :--- | :--- | :--- |
| `--gpu <chain>` | `T4` | Single card (`T4`, `L4`, `A100`, `G4`, `V5E1`, `V6E1`, `CPU`), `auto` (`T4,L4`), or comma chain (`L4,T4`). |
| `--shape <shape>` | Card default | Must be `standard` or `high-mem` (exits `2` on invalid values; auto-guarded on Standard-only cards). |
| `--session <name>` | `colab-compute` | Matches `^[A-Za-z0-9][A-Za-z0-9._-]{0,47}$` (prefix for `shard` workers: `<session>-w1`, `<session>-w2`). |
| `--model <model>` | `qwen2.5:14b` | Open-weight Ollama model tag (`:cloud` / `-cloud` tags rejected with exit `2`). |
| `--system <text>` | — | Optional system prompt for `chat` and `generate`. |
| `--cap <cu>` | `null` | Hard aggregate CU spend cap (`> 0`). |
| `--wall-s <sec>` | `null` | Hard wall-clock limit in seconds (`> 0`). |
| `--min-balance <cu>` | `1.0` | Minimum CU balance required before provisioning (`>= 0`). |
| `--max-rate <cu/hr>` | `null` | Launch-time account burn-rate ceiling (`> 0`). |
| `--workers <n>` | `2` | Worker count for `shard` (`> 0`, clamped to safe pool ceiling). |
| `--mode <mode>` | `generate` | Shard execution mode: `generate`, `chat`, `embed`, or `python` (requires `--script <worker.py>`). |
| `--input <path>` | — | Input text (`embed`) or JSONL path (`shard`); rejects leading `-` and control bytes. |
| `--out <path>` | — | Atomic `0600` JSONL output file for `shard` outcomes. |
| `--checkpoint <path>` | — | Incremental `0600` JSONL checkpoint path for `shard`. |
| `--resume` | `false` | Skip item IDs marked `"ok": true` in `--checkpoint`. |
| `--dry-run` | `false` | Validate `shard` plan and worker card layout with zero Colab calls (`$0.00`). |
| `--keep-alive` | `false` | Keep newly provisioned session running on CLI exit instead of stopping it. |
| `--json` | `false` | Emit structured JSON on stdout (and JSON error envelopes on stderr). |

### Exit Codes

- `0` — Success
- `1` — Runtime, authentication, capacity, budget cap, or batch item failure
- `2` — Invalid CLI command, invalid flag value, or unsafe path (`INVALID_INPUT`)

## TypeScript Exports

- **Catalog & Validators:** `COLAB_CARDS`, `COLAB_CARDS_LIST`, `DEFAULT_CARD`, `AUTO_GPU_CHAIN`, `TOTAL_ACCOUNT_SESSION_CEILING`, `isValidCard`, `parseCardChain`, `resolveCardShape`, `buildNewSessionArgs`, `computeSafeWorkerCap`, `validateSessionName`, `validateModelName`, `assertSafePath`
- **Transport & Parsers:** `createDefaultColabExecutor`, `parseColabUsage`, `parseColabSessions`, `sessionExistsInOutput`, `isCapacityError`, `isAuthError`, `classifyCliFailure`
- **Session & Ollama:** `ColabSessionManager`, `ColabOllamaClient`, `DEFAULT_COLAB_OLLAMA_SESSION`, `DEFAULT_COLAB_OLLAMA_MODEL`
- **Sharding:** `ColabShardPool`, `MAX_CHECKPOINT_FILE_BYTES`, `runShardedOllamaBatch`, `runShardedPythonBatch`
- **Errors & CLI:** `ColabComputeError`, `scrubColabSecrets`, `runCli`, `isDirectMainModule`

## Structured Error Codes (`ColabErrorCode`)

| Code | Retryable | Meaning |
| :--- | :---: | :--- |
| `CLI_NOT_FOUND` | No | `colab` binary not found on `COLAB_COMPUTE_BIN`, `PATH`, or Windows WSL. |
| `AUTH_FAILED` | No | `HTTP 401`/`403` or expired OAuth session (`colab auth` required). |
| `INSUFFICIENT_BALANCE` | No | Account CU balance below `minBalanceCu` or quota exhausted. |
| `RATE_LIMIT_EXCEEDED` | No | Active burn rate exceeded launch-time `maxRateCuPerHr`. |
| `CAP_EXCEEDED` | No | Estimated CU spend reached `capCu` runtime stop gate. |
| `WALL_EXCEEDED` | No | Elapsed session runtime reached `wallMs` runtime stop gate. |
| `POOL_CEILING_REACHED` | Yes | `HTTP 412` concurrency limit for the requested accelerator pool. |
| `CAPACITY_UNAVAILABLE` | Yes | `HTTP 503` temporary stockout on the requested accelerator tier. |
| `SESSION_NOT_FOUND` | No | Target session is not running and `autoStart` is `false`. |
| `SESSION_PROVISION_FAILED` | Varies | Non-capacity failure during `colab new`. |
| `BOOTSTRAP_FAILED` | Varies | `ollama serve` or initial `ollama pull` inside the VM failed. |
| `MODEL_NOT_FOUND` | No | Ollama returned `404` for the requested model tag. |
| `EXEC_FAILED` | Varies | Non-zero `colab exec` exit, `5xx` Ollama error, or `maxBufferBytes` exceeded. |
| `PROTOCOL_ERROR` | Yes | Missing or malformed sentinel JSON envelope on `execPythonJson()`. |
| `TIMEOUT` | Yes | Subprocess exceeded `timeoutMs` and was terminated with `SIGKILL`. |
| `INVALID_INPUT` | No | Malformed session/model name, `:cloud` tag, control-byte path, or invalid CLI flag. |
| `ABORTED` | No | Caller `AbortSignal` fired and terminated the in-flight CLI child process. |

---
title: 2× T4 Horizontal Sharding
description: Scale batch inference and Python evaluations across 2x T4 (or multi-pool T4 + L4) workers with work-stealing, HTTP 412 auto-degrade, and resumable checkpoints.
sidebar:
  order: 4
---

## Why Task-Parallel Sharding (Not Cross-VM NCCL)

Each Google Colab VM runs inside an isolated container behind Google's proxy fabric without low-latency RDMA or direct peer-to-peer VPC networking. Splitting a single model's weights across two Colab VMs over internet TCP is fragile and slow — whereas **horizontal data/task sharding across `2× T4` (`32 GB` aggregate VRAM at ~`2.14 CU/hr` combined)** delivers near-linear `2×` throughput on translations, synthetic dataset generation, embeddings, and evaluation matrices.

`ColabShardPool` orchestrates that horizontal fan-out automatically.

## Resilience Guarantees

1. **Sequential Pool-Aware Provisioning:** Workers spawn sequentially (`<prefix>-w1`, `<prefix>-w2`) clamped by `computeSafeWorkerCap()` (`2` for single-pool `T4`, `3` for `L4`/`A100`/`G4`, up to `20` across explicit multi-pool chains).
2. **Graceful `HTTP 412` / `503` Auto-Degrade:** If worker `#1` provisions cleanly on `T4` while worker `#2` hits `HTTP 412` (because another session in your account is already using the second `T4` slot), `autoDegradeWorkers: true` (default) continues immediately on worker `#1` instead of failing the batch.
3. **Dynamic Work-Stealing Queue:** Workers pull items one at a time from a shared queue. Faster cards (`L4` paired with `T4`) naturally process more items, and if one VM preempts mid-batch (`HTTP 502` / connection reset), failed items re-queue and the surviving worker retires the dead sibling after 2 consecutive worker errors.
4. **Owner-Only Atomic Checkpoints & `--resume`:** Every completed item appends a secret-scrubbed JSONL line (`0700` directory, `0600` file mode). Passing `resume: true` (or `--resume` on the CLI) skips already-succeeded item IDs — and if 100% of items are already complete in the checkpoint, allocates **zero** Colab VMs (`$0.00`).
5. **Guaranteed `finally` Teardown:** Every process-owned worker VM is stopped in `finally` when the batch finishes, hits `capCu` / `wallMs`, or receives `AbortSignal`.

## CLI Batch Sharding

Prepare an input JSONL file (`tasks.jsonl`):

```json
{"id":"doc-1","prompt":"Summarize section 1 in two bullet points."}
{"id":"doc-2","prompt":"Summarize section 2 in two bullet points."}
{"id":"doc-3","prompt":"Summarize section 3 in two bullet points."}
```

Validate your sharding layout at `$0.00` with `--dry-run`, then execute with checkpointing and hard spend caps:

```bash
# 1. Dry-run ($0.00 — zero Colab CLI calls)
colab-compute shard \
  --input tasks.jsonl \
  --workers 2 \
  --gpu T4 \
  --model qwen2.5:14b \
  --dry-run

# 2. Live 2x T4 batch with checkpointing, resume, 3.0 CU cap, and 30-min wall limit
colab-compute shard \
  --input tasks.jsonl \
  --out results.jsonl \
  --checkpoint .checkpoints/run1.jsonl \
  --resume \
  --workers 2 \
  --gpu T4 \
  --model qwen2.5:14b \
  --cap 3.0 \
  --wall-s 1800
```

## Multi-Pool Sharding (`2× T4 + 1× L4`) in TypeScript

To fan out across more than 2 workers, pass explicit `workerCardChains` targeting distinct Colab hardware pools:

```ts
import { ColabSessionManager, runShardedPythonBatch } from '@mcptoolshop/colab-compute';

const manager = new ColabSessionManager({ capCu: 6.0, wallMs: 3600_000 });

const pythonWorker = `
import torch
item_id = PAYLOAD["id"]
card = PAYLOAD["card"]
dtype = "fp16" if card == "T4" else "bf16"
emit({"id": item_id, "device": torch.cuda.get_device_name(0), "dtype": dtype})
`;

const summary = await runShardedPythonBatch(
  manager,
  [
    { id: 'scene-01', payload: { frames: 120 } },
    { id: 'scene-02', payload: { frames: 120 } },
    { id: 'scene-03', payload: { frames: 120 } },
  ],
  pythonWorker,
  {
    sessionPrefix: 'eval',
    maxWorkers: 3,
    workerCardChains: [['T4'], ['T4'], ['L4', 'A100']],
    checkpointPath: '.checkpoints/scenes.jsonl',
    resume: true,
  },
);
```

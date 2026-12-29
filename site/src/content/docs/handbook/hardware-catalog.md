---
title: Hardware Catalog & Shape Guards
description: Verified Google Colab accelerator specs, T4 FP16 vs BF16 rules, Standard-only --high-mem guards, and per-account concurrency ceilings.
sidebar:
  order: 2
---

`@mcptoolshop/colab-compute` ships an empirically verified hardware catalog (`COLAB_CARDS`) synced with `colab-runner` covering all nine Google Colab accelerator tiers for `google-colab-cli >= 0.8.1`.

## Verified Accelerator Matrix

| Card | Class | CLI Flag | VRAM | Compute Cap | Native BF16 | Recommended Dtype | Pool Ceiling | Allowed Shapes | Min CU/hr | Max Ollama (Q4) |
| :--- | :---: | :--- | ---: | :---: | :---: | :---: | :---: | :--- | ---: | ---: |
| **`T4`** *(default)* | `gpu` | `--gpu T4` | `16 GB` | `7.5` | No | `fp16` | **`2`** | `standard`, `high-mem` | `1.07` | `14B` |
| `L4` | `gpu` | `--gpu L4` | `24 GB` | `8.9` | Yes | `bf16` | `3` | `standard` only | `1.00` | `24B` |
| `A100` | `gpu` | `--gpu A100` | `40 GB` | `8.0` | Yes | `bf16` | `3` | `standard`, `high-mem` | `1.00` | `32B` |
| `A100_80GB` | `gpu` | `--gpu A100` | `80 GB` | `8.0` | Yes | `bf16` | `3` | `high-mem` only | `1.00` | `70B` |
| `G4` *(RTX PRO 6000)* | `gpu` | `--gpu G4` | `96 GB` | `8.9` | Yes | `bf16` | `3` | `standard` only | `10.05` | `72B` |
| `V5E1` *(TPU)* | `gpu` | `--tpu v5e1` | `16 GB` | — | Yes | `bf16` | `1` | `standard` only | `1.00` | — |
| `V6E1` *(TPU)* | `gpu` | `--tpu v6e1` | `32 GB` | — | Yes | `bf16` | `1` | `standard` only | `1.00` | — |
| `H100` *(unavailable)* | `gpu` | `--gpu H100` | `80 GB` | `9.0` | Yes | `bf16` | `0` | `standard`, `high-mem` | `1.00` | — |
| `CPU` | `cpu` | `--high-mem` | — | — | No | `fp32` | `5` | `high-mem` only | `0.26` | `3B` |

> **Total account session ceiling:** `20` concurrent sessions across all pools combined (`TOTAL_ACCOUNT_SESSION_CEILING`).

## Key Hardware Rules Enforced Automatically

### 1. T4-First Default & Fallback Chains (`parseCardChain`)

- `parseCardChain()` defaults to `['T4']` when unset or empty.
- `parseCardChain('auto')` expands to `['T4', 'L4']` — claiming `T4` immediately while stepping to `L4` if `T4` hits your account's 2-session ceiling (`HTTP 412`).
- Custom priority chains such as `parseCardChain('L4,T4')` or `parseCardChain('A100,L4,T4')` try higher-VRAM cards first and fall back cleanly on `HTTP 503` (out of stock) or `HTTP 412` (pool ceiling), while **never** falling back on `HTTP 401`/`403` authentication errors.

### 2. Standard-Only Shape Guards (`resolveCardShape` & `buildNewSessionArgs`)

Colab rejects `--high-mem` on `L4`, `G4`, `V5E1`, and `V6E1`. When you pass `shape: 'high-mem'` across a mixed fallback chain like `['L4', 'T4']`:

1. Attempt 1 (`L4`): `buildNewSessionArgs()` automatically omits `--high-mem` (`['new', '-s', 'vm', '--gpu', 'L4']`).
2. Attempt 2 (`T4`, if `L4` returns `503`): `buildNewSessionArgs()` includes `--high-mem` (`['new', '-s', 'vm', '--gpu', 'T4', '--high-mem']`).

Conversely, `CPU` sessions always promote to `high-mem` (`['new', '-s', 'vm', '--high-mem']`).

### 3. Precision Awareness (`T4` `sm_75` vs Ada/Ampere)

`T4` uses NVIDIA Turing (`sm_75`), which does not execute native hardware `bfloat16` tensor ops efficiently (`supportsBf16: false`, `recommendedDtype: 'fp16'`). When dispatching custom PyTorch or fine-tuning jobs via `execPythonJson()` or `runShardedPythonBatch()`, inspect `COLAB_CARDS[ctx.session.card].recommendedDtype` so `T4` workers run `torch.float16` while `L4`/`A100`/`G4` workers run `torch.bfloat16`.

## Live VM Spec Probing

Once a session is active, query its real `nvidia-smi`, `/proc/meminfo`, CPU core count, Python version, and Ollama binary status with `probeVmSpecs()`:

```ts
const specs = await manager.probeVmSpecs('my-session');
// {
//   gpuName: 'Tesla T4',
//   vramTotalMib: 15360,
//   vramFreeMib: 14912,
//   computeCap: '7.5',
//   cpuCount: 8,
//   ramTotalMib: 52224,
//   pythonVersion: '3.12.11',
//   hasOllama: true
// }
```

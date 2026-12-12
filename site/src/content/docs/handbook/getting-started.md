---
title: Getting Started
description: Install @mcptoolshop/colab-compute, configure google-colab-cli on Linux, macOS, or Windows WSL, and run $0.00 preflight checks.
sidebar:
  order: 1
---

## Prerequisites

1. **Node.js `>= 22.0.0`** (active LTS — zero runtime npm dependencies required).
2. **`google-colab-cli` (`>= 0.8.1` recommended)** installed and authenticated with your Google Colab account:

```bash
# Linux, macOS, or inside Windows WSL:
uv tool install google-colab-cli
colab auth
```

On **Windows**, `@mcptoolshop/colab-compute` automatically detects when `colab` is installed inside WSL and bridges commands safely without shell string interpolation (`wsl -e bash -lc 'exec colab "$@"' -- ...args`). You can also point explicitly to any binary via `COLAB_COMPUTE_BIN` or `options.colabBin`.

## Installation

Install as a project dependency for TypeScript / MCP servers, or invoke directly via `npx`:

```bash
npm install @mcptoolshop/colab-compute
```

## `$0.00` Preflight Verification (Zero VM Allocation)

Before spending a single Compute Unit, verify your CLI bridge, hardware catalog, and account balance using non-billing commands:

```bash
# 1. Offline hardware table ($0.00 — does not even call colab CLI)
npx colab-compute cards

# 2. Verify CLI bridge, OAuth session, CU balance, and active sessions ($0.00)
npx colab-compute doctor

# 3. Preflight probe a specific GPU fallback chain and model ($0.00)
npx colab-compute probe --gpu L4,T4 --model qwen2.5:14b --json
```

All three commands allocate **zero** Colab VMs (`$0.00` CU spend). `doctor` and `probe` query `colab usage` and `colab sessions` only.

## Your First Managed Ollama Call

```ts
import {
  ColabOllamaClient,
  ColabSessionManager,
  parseCardChain,
} from '@mcptoolshop/colab-compute';

const manager = new ColabSessionManager({
  minBalanceCu: 2.0,     // Refuse to provision if balance < 2.0 CU
  maxRateCuPerHr: 6.5,   // Launch-time burn-rate guard
  capCu: 2.5,            // Runtime hard CU cap (3-stop-reason: Cap)
  wallMs: 20 * 60_000,   // Runtime 20-minute wall limit (3-stop-reason: Wall)
});

// Ensure Ctrl-C / SIGTERM tears down process-owned VMs
const removeHooks = manager.installProcessCleanupHooks();

const ollama = new ColabOllamaClient(manager, {
  session: 'quickstart-vm',
  cardChain: parseCardChain('auto'), // ['T4', 'L4']
  defaultModel: 'qwen2.5:14b',
});

try {
  const reply = await ollama.chat({
    model: 'qwen2.5:14b',
    messages: [
      { role: 'system', content: 'Answer concisely in plain Markdown.' },
      { role: 'user', content: 'Give 3 tips for batching embeddings on a 16 GB T4 GPU.' },
    ],
    options: { temperature: 0.2 },
  });

  console.log(reply.content);
  console.log(`Active card: ${ollama.getActiveCard()} | Eval tokens: ${reply.evalCount}`);
} finally {
  await ollama.close(); // Stops 'quickstart-vm' only if this process provisioned it
  removeHooks();
}
```

## Attaching to Pre-Existing Sessions Safely

If a session with the target `--session` name is **already running** in your Colab account (`colab sessions`), `ColabSessionManager.ensureSession()` attaches to it with `ownedByProcess: false`.

When `close()` or `stopAllOwned()` runs at the end of your script, **non-owned sessions are never stopped**, protecting interactive Colab sessions you opened manually. To stop an external session explicitly from the CLI, run:

```bash
colab-compute stop --session my-manual-session
```

---
title: Zero-Tunnel Ollama Transport
description: Run open-weight Ollama models on Colab GPUs strictly over VM loopback (127.0.0.1:11434) with base64 payloads and random per-call sentinel nonces.
sidebar:
  order: 3
---

## 100% Colab ToS-Compliant Design

Exposing `ollama serve` over ngrok, cloudflared, or public SSH tunnels inside a Google Colab runtime risks account suspension under Colab's Terms of Service and exposes unauthenticated inference endpoints to the internet.

`ColabOllamaClient` uses **zero external tunnels or proxies**:

1. `ollama serve` binds strictly to VM loopback (`127.0.0.1:11434`).
2. Requests travel over `colab exec -s <session>` standard input as **base64-encoded JSON payloads** (`PAYLOAD`).
3. Responses are framed on standard output by a **unique 64-bit random hex nonce generated per call** (`__CC_START_<16-hex>__ ... __CC_END_<16-hex>__`).

Because every call generates a fresh cryptographic nonce, CLI update banners on stdout cannot corrupt JSON parsing, and untrusted model completions cannot forge an early close sentinel.

## Automatic Bootstrap & Model Policy

On the first call for a given model, `ColabOllamaClient.ensureReady()` automatically:

1. Checks whether `http://127.0.0.1:11434/api/tags` is already answering inside the VM.
2. Installs `zstd` + `curl` and the official Linux `ollama` binary if absent, then launches `ollama serve` in the background.
3. Pulls `model` via `ollama pull <model>` if not already cached on the VM disk.
4. Caches warm status in memory — and automatically evicts that warm cache entry if the VM restarts or preempts so the next request re-bootstraps transparently.

> **Open-weight VM models only:** `validateModelName()` blocks `:cloud` and `-cloud` model tags (`INVALID_INPUT`) so workloads never trigger accidental external cloud API billing from inside a Colab VM.

## Supported Endpoints

### `chat()` — `/api/chat`

```ts
const res = await ollama.chat({
  model: 'qwen2.5:14b',
  messages: [
    { role: 'system', content: 'Return valid JSON matching {"summary": string}.' },
    { role: 'user', content: diffText },
  ],
  format: 'json',
  options: { temperature: 0.1, num_ctx: 8192 },
});
console.log(JSON.parse(res.content));
```

### `generate()` — `/api/generate`

```ts
const gen = await ollama.generate({
  model: 'translategemma:12b',
  prompt: 'Translate to Japanese: Zero runtime dependencies.',
  options: { temperature: 0.0 },
});
console.log(gen.response);
```

### `embed()` — `/api/embed`

```ts
const emb = await ollama.embed({
  model: 'nomic-embed-text',
  input: ['first document chunk', 'second document chunk'],
});
console.log(emb.embeddings.length); // 2 vectors
```

### VRAM Lifecycle: `tags()`, `ps()`, and `unload()`

On a `16 GB` `T4`, loading a second `14B` model while the first remains resident in VRAM causes thrashing or CPU offload. Explicitly evict the previous model from VRAM (`keep_alive: 0`) with `unload()`:

```ts
const active = await ollama.ps();
for (const m of active) {
  await ollama.unload(m.name);
}
```

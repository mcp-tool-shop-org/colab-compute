import type { SiteConfig } from '@mcptoolshop/site-theme';
import pkg from '../../package.json';

export const config: SiteConfig = {
  title: '@mcptoolshop/colab-compute',
  description:
    'Zero-dependency Node.js/TypeScript engine and CLI for spending Google Colab Compute Units safely — T4-first capacity fallback, ToS-compliant Ollama-over-Colab, 2x T4 horizontal task sharding, CU budget caps, and orphan-VM cleanup.',
  logoBadge: 'CC',
  brandName: 'colab-compute',
  repoUrl: 'https://github.com/mcp-tool-shop-org/colab-compute',
  packageUrl: 'https://www.npmjs.com/package/@mcptoolshop/colab-compute',
  footerText:
    'MIT Licensed — built by <a href="https://mcp-tool-shop.github.io/" style="color:var(--color-muted);text-decoration:underline">MCP Tool Shop</a>',

  hero: {
    badge: `v${pkg.version} · Zero Runtime Dependencies`,
    headline: 'colab-compute',
    headlineAccent: '2× T4 sharding & Ollama-over-Colab.',
    description:
      'Put idle Google Colab Compute Units to work safely from Node.js, TypeScript, and MCP servers. Defaults to high-availability <strong>T4 (16 GB)</strong> pools with automatic GPU fallback chains, zero-tunnel VM-loopback Ollama, <strong>2× T4 horizontal task sharding</strong>, 3-stop-reason CU budget caps, and guaranteed orphan-VM teardown.',
    primaryCta: { href: '#usage', label: 'Get started' },
    secondaryCta: { href: 'handbook/', label: 'Read the Handbook' },
    previews: [
      { label: 'Install', code: 'npm install @mcptoolshop/colab-compute' },
      { label: 'Doctor ($0.00)', code: 'npx colab-compute doctor' },
      {
        label: '2× T4 Shard',
        code: 'colab-compute shard --input tasks.jsonl --workers 2 --gpu T4 --cap 3.0',
      },
    ],
  },

  sections: [
    {
      kind: 'features',
      id: 'features',
      title: 'Built for Real Google Colab Constraints',
      subtitle: 'Operational rules distilled from hundreds of paid Colab GPU-hours into one zero-dependency engine.',
      features: [
        {
          title: 'T4-First + Capacity Fallback',
          desc: 'Defaults to consistently available T4 (16 GB, ~1.07 CU/hr), or walks priority chains like L4,T4 on HTTP 503/412 capacity errors while halting immediately on 401/403 auth failures.',
        },
        {
          title: 'Verified Shape & Dtype Guards',
          desc: 'Knows T4 (sm_75) lacks native BF16 (fp16 recommended), enforces per-account pool ceilings (2× T4, 3× L4/A100/G4), and strips --high-mem on Standard-only accelerators.',
        },
        {
          title: 'Zero-Tunnel Ollama (100% ToS Safe)',
          desc: 'Runs ollama serve strictly on VM loopback (127.0.0.1:11434) via colab exec stdin with base64 JSON payloads and unique 64-bit random per-call sentinel nonces.',
        },
        {
          title: '2× T4 Work-Stealing Shard Pool',
          desc: 'Shards JSONL or TypeScript batches across 2× T4 (or multi-pool T4 + L4), auto-degrades to 1 worker on HTTP 412, and recovers preempted items onto surviving workers.',
        },
        {
          title: 'Owner-Only Checkpoints & --resume',
          desc: 'Persists incremental secret-scrubbed JSONL outcomes with 0700/0600 permissions so interrupted batches resume with zero re-billing of completed items.',
        },
        {
          title: '3-Stop-Reason Budget & VM Hygiene',
          desc: 'Enforces launch-time balance/rate preflight, runtime CU cap + wall-clock stops, SIGINT/SIGTERM cleanup of owned sessions, and preserves user pre-existing VMs.',
        },
      ],
    },
    {
      kind: 'data-table',
      id: 'hardware',
      title: 'Verified Colab Hardware Catalog',
      subtitle: 'Inspect anytime offline at $0.00 via `colab-compute cards`.',
      columns: ['Card', 'Class', 'VRAM', 'Dtype', 'Pool Limit', 'Allowed Shapes', 'Min CU/hr', 'Max Ollama (Q4)'],
      rows: [
        ['T4 (default)', 'GPU', '16 GB', 'fp16 (no BF16)', '2', 'standard, high-mem', '1.07', '14B'],
        ['L4', 'GPU', '24 GB', 'bf16', '3', 'standard only', '1.00', '24B'],
        ['A100', 'GPU', '40 / 80 GB', 'bf16', '3', 'standard, high-mem', '5.30', '32B'],
        ['G4 (RTX PRO 6000)', 'GPU', '96 GB', 'bf16', '3', 'standard only', '10.05', '72B'],
        ['V5E1 / V6E1', 'TPU', '16 / 32 GB', 'bf16', '1 each', 'standard only', '1.50 / 2.50', '—'],
        ['CPU', 'CPU', '—', 'fp32', '5', 'high-mem only', '0.26', '3B'],
      ],
    },
    {
      kind: 'code-cards',
      id: 'usage',
      title: 'Quick Start',
      subtitle: 'Use from TypeScript / MCP servers or directly from the `colab-compute` CLI.',
      cards: [
        {
          title: 'Ollama Chat with L4 → T4 Fallback',
          code: `import { ColabOllamaClient, ColabSessionManager, parseCardChain } from '@mcptoolshop/colab-compute';

const manager = new ColabSessionManager({ minBalanceCu: 2.0, capCu: 3.0, wallMs: 30 * 60_000 });
manager.installProcessCleanupHooks();

const ollama = new ColabOllamaClient(manager, {
  session: 'my-mcp',
  cardChain: parseCardChain('L4,T4'),
  defaultModel: 'qwen2.5:14b',
});

try {
  const res = await ollama.chat({
    model: 'qwen2.5:14b',
    messages: [{ role: 'user', content: 'Summarize this diff in 2 sentences.' }],
  });
  console.log(res.content);
} finally {
  await ollama.close();
}`,
        },
        {
          title: '2× T4 Sharded Batch with Checkpoint Resume',
          code: `import { ColabSessionManager, runShardedOllamaBatch } from '@mcptoolshop/colab-compute';

const manager = new ColabSessionManager({ capCu: 4.0, wallMs: 45 * 60_000 });
const summary = await runShardedOllamaBatch(manager, items, {
  sessionPrefix: 'translate',
  maxWorkers: 2,
  cardChain: ['T4'],
  checkpointPath: '.colab-checkpoints/batch.jsonl',
  resume: true,
});

console.log(summary.succeeded, summary.estimatedCuSpent, summary.allSessionsStopped);`,
        },
      ],
    },
    {
      kind: 'api',
      id: 'api',
      title: 'Core Exports',
      subtitle: 'Full TypeScript declarations included (`dist/index.d.ts`), Node.js >= 22 ESM.',
      apis: [
        {
          signature: 'new ColabSessionManager(options?: ColabSessionManagerOptions)',
          description:
            'Manages session provisioning, capacity fallback chains, CU cap & wall timers, base64-sentinel Python execution, file upload/download, and owned-VM teardown.',
        },
        {
          signature: 'new ColabOllamaClient(manager, options?: ColabOllamaOptions)',
          description:
            'Zero-tunnel VM-loopback Ollama client supporting chat(), generate(), embed(), tags(), ps(), unload(), and $0.00 non-billing probe().',
        },
        {
          signature: 'new ColabShardPool(manager).run(items, workerFn, options?)',
          description:
            'Horizontal multi-VM work-stealing task pool with HTTP 412 auto-degrade, 0700/0600 JSONL checkpointing, --resume, and guaranteed finally teardown.',
        },
        {
          signature: 'runShardedOllamaBatch(manager, items, options?) / runShardedPythonBatch(...)',
          description:
            'High-level batch helpers that warm Ollama models or execute base64-framed Python workers across 1..2 T4 (or multi-pool) Colab sessions.',
        },
      ],
    },
  ],
};

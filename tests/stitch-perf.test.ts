// SPDX-License-Identifier: MIT

import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';
import {
  ColabComputeError,
  ColabSessionManager,
  ColabShardPool,
  runCli,
  type ColabExecResult,
  type ColabExecutor,
  type ShardItemOutcome,
} from '../src/index.js';

const tempDirs: string[] = [];

afterEach(() => {
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function respondSentinel(stdin: string | undefined, payloadObj: unknown): string {
  const s = stdin?.match(/__CC_START_[0-9a-f]+__/)?.[0] ?? '';
  const e = stdin?.match(/__CC_END_[0-9a-f]+__/)?.[0] ?? '';
  return `${s}${JSON.stringify(payloadObj)}${e}\n`;
}

describe('Stitch perf remediations: async checkpointing (3555277e) & parallel worker warmup (43e35acb)', () => {
  it('uses zero synchronous fs calls in src/shard-pool.ts and persists intact JSONL under concurrent completions', async () => {
    const repoRoot = join(dirname(fileURLToPath(import.meta.url)), '..');
    const shardPoolSrc = readFileSync(join(repoRoot, 'src', 'shard-pool.ts'), 'utf8');
    expect(shardPoolSrc).not.toMatch(/\b(?:readFileSync|writeFileSync|appendFileSync|mkdirSync|statSync|existsSync|chmodSync|renameSync)\b/);
    expect(shardPoolSrc).toContain("from 'node:fs/promises'");

    const dir = mkdtempSync(join(tmpdir(), 'colab-async-ckpt-'));
    tempDirs.push(dir);
    const ckpt = join(dir, 'nested', 'progress.jsonl');

    const active = new Set<string>();
    const executor: ColabExecutor = async (args, opts): Promise<ColabExecResult> => {
      if (args[0] === 'sessions') {
        return { code: 0, stdout: [...active].map((s) => `${s}  T4  Standard  IDLE`).join('\n'), stderr: '' };
      }
      if (args[0] === 'usage') {
        return { code: 0, stdout: 'Current balance: 100 compute units\nUsage rate: 0/hr\n', stderr: '' };
      }
      if (args[0] === 'new') {
        active.add(args[2]!);
        return { code: 0, stdout: 'ok', stderr: '' };
      }
      if (args[0] === 'stop') {
        active.delete(args[2]!);
        return { code: 0, stdout: 'stopped', stderr: '' };
      }
      if (args[0] === 'exec') {
        return { code: 0, stdout: respondSentinel(opts?.stdin, { ok: true }), stderr: '' };
      }
      return { code: 1, stdout: '', stderr: 'unexpected' };
    };

    const manager = new ColabSessionManager({ executor });
    const pool = new ColabShardPool(manager);

    const items = Array.from({ length: 30 }, (_, i) => ({
      id: `item-${i + 1}`,
      payload: i + 1,
    }));

    let timerTicks = 0;
    const heartbeat = setInterval(() => {
      timerTicks += 1;
    }, 5);

    try {
      const summary = await pool.run(
        items,
        async (item) => {
          // Staggered tiny delays force concurrent completions & coalesced checkpoint writes
          await delay((item.payload % 3) * 4);
          return { doubled: item.payload * 2 };
        },
        {
          sessionPrefix: 'async-ckpt',
          maxWorkers: 3,
          workerCardChains: [['T4'], ['T4'], ['L4']],
          checkpointPath: ckpt,
          resume: true, // Exercises ENOENT non-blocking resume path before creating checkpoint
        },
      );

      expect(summary.succeeded).toBe(30);
      expect(summary.failed).toBe(0);
      expect(summary.allSessionsStopped).toBe(true);
      expect(timerTicks).toBeGreaterThan(0);
    } finally {
      clearInterval(heartbeat);
    }

    const lines = readFileSync(ckpt, 'utf8').trim().split('\n');
    expect(lines).toHaveLength(30);
    const parsed = lines.map((line) => JSON.parse(line) as ShardItemOutcome<{ doubled: number }>);
    expect(new Set(parsed.map((p) => p.id)).size).toBe(30);
    expect(parsed.every((p) => p.ok && p.value?.doubled !== undefined)).toBe(true);

    // Resuming from the completed async checkpoint makes zero Colab calls
    let resumeCalls = 0;
    const resumeMgr = new ColabSessionManager({
      executor: async () => {
        resumeCalls += 1;
        return { code: 0, stdout: '', stderr: '' };
      },
    });
    const resumed = await new ColabShardPool(resumeMgr).run(
      items,
      async () => ({ doubled: -1 }),
      { sessionPrefix: 'async-ckpt', checkpointPath: ckpt, resume: true },
    );
    expect(resumed.resumedCount).toBe(30);
    expect(resumed.succeeded).toBe(30);
    expect(resumeCalls).toBe(0);
  });

  it('inserts a newline before appending when resuming a checkpoint missing a trailing newline, and leaves zero .tmp files on CLI output', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'colab-ckpt-nl-'));
    tempDirs.push(dir);
    const ckpt = join(dir, 'no-trailing-nl.jsonl');
    // Deliberately omit trailing newline to simulate crash mid-line after a complete record
    writeFileSync(
      ckpt,
      JSON.stringify({ id: 'pre-1', ok: true, value: 'cached', attempts: 1, elapsedMs: 1 }),
      'utf8',
    );

    const active = new Set<string>();
    const executor: ColabExecutor = async (args, opts): Promise<ColabExecResult> => {
      if (args[0] === 'sessions') {
        return { code: 0, stdout: [...active].map((s) => `${s}  T4  Standard  IDLE`).join('\n'), stderr: '' };
      }
      if (args[0] === 'usage') {
        return { code: 0, stdout: 'Current balance: 80 compute units\nUsage rate: 0/hr\n', stderr: '' };
      }
      if (args[0] === 'new') {
        active.add(args[2]!);
        return { code: 0, stdout: 'ok', stderr: '' };
      }
      if (args[0] === 'stop') {
        active.delete(args[2]!);
        return { code: 0, stdout: 'ok', stderr: '' };
      }
      if (args[0] === 'exec') {
        return { code: 0, stdout: respondSentinel(opts?.stdin, { status: 200, body: { model: 'm', response: 'ok', done: true } }), stderr: '' };
      }
      return { code: 0, stdout: '', stderr: '' };
    };

    const mgr = new ColabSessionManager({ executor });
    const res = await new ColabShardPool(mgr).run(
      [
        { id: 'pre-1', payload: 1 },
        { id: 'new-2', payload: 2 },
      ],
      async () => 'fresh',
      { sessionPrefix: 'nl-test', maxWorkers: 1, checkpointPath: ckpt, resume: true },
    );
    expect(res.resumedCount).toBe(1);
    expect(res.succeeded).toBe(2);

    const lines = readFileSync(ckpt, 'utf8').trim().split('\n');
    expect(lines).toHaveLength(2);
    expect((JSON.parse(lines[0]!) as { id: string }).id).toBe('pre-1');
    expect((JSON.parse(lines[1]!) as { id: string }).id).toBe('new-2');

    // CLI atomic async output leaves no leftover .tmp files
    const inputPath = join(dir, 'in.jsonl');
    const outDir = join(dir, 'out');
    const outPath = join(outDir, 'results.jsonl');
    writeFileSync(inputPath, '{"id":"c1","prompt":"hi"}\n', 'utf8');

    let out = '';
    let err = '';
    const code = await runCli(
      ['shard', '--input', inputPath, '--out', outPath, '--workers', '1', '--model', 'm'],
      {
        stdout: (t) => {
          out += t;
        },
        stderr: (t) => {
          err += t;
        },
        executor,
      },
    );
    expect(err).toBe('');
    expect(code).toBe(0);
    expect(JSON.parse(out).succeeded).toBe(1);
    expect(readdirSync(outDir)).toEqual(['results.jsonl']);
  });

  it('fetches shared preflight once and warms 3 workers concurrently with deterministic indexing', async () => {
    const active = new Set<string>();
    let listSessionsCalls = 0;
    let usageCalls = 0;

    const executor: ColabExecutor = async (args): Promise<ColabExecResult> => {
      if (args[0] === 'sessions') {
        listSessionsCalls += 1;
        return { code: 0, stdout: [...active].map((s) => `${s}  T4  Standard  IDLE`).join('\n'), stderr: '' };
      }
      if (args[0] === 'usage') {
        usageCalls += 1;
        return { code: 0, stdout: 'Current balance: 150 compute units\nUsage rate: 0/hr\n', stderr: '' };
      }
      if (args[0] === 'new') {
        await delay(15);
        active.add(args[2]!);
        return { code: 0, stdout: 'allocated', stderr: '' };
      }
      if (args[0] === 'stop') {
        active.delete(args[2]!);
        return { code: 0, stdout: 'stopped', stderr: '' };
      }
      return { code: 0, stdout: '', stderr: '' };
    };

    let inFlightWarmups = 0;
    let maxInFlightWarmups = 0;
    const warmupFinishOrder: number[] = [];

    const manager = new ColabSessionManager({ executor });
    const pool = new ColabShardPool(manager);

    const start = performance.now();
    const summary = await pool.run(
      [
        { id: '1', payload: 1 },
        { id: '2', payload: 2 },
        { id: '3', payload: 3 },
      ],
      async (item, ctx) => `${ctx.session.name}:${item.id}`,
      {
        sessionPrefix: 'par',
        maxWorkers: 3,
        workerCardChains: [['T4'], ['T4'], ['L4']],
        onWorkerStart: async (ctx) => {
          inFlightWarmups += 1;
          maxInFlightWarmups = Math.max(maxInFlightWarmups, inFlightWarmups);
          // Reverse completion order: worker 2 finishes fastest, worker 0 slowest (~80ms)
          const waitMs = ctx.workerIndex === 0 ? 85 : ctx.workerIndex === 1 ? 60 : 35;
          await delay(waitMs);
          warmupFinishOrder.push(ctx.workerIndex);
          inFlightWarmups -= 1;
        },
      },
    );
    const elapsedMs = performance.now() - start;

    expect(summary.stopReason).toBe('completed');
    expect(summary.provisionedWorkers).toBe(3);
    expect(summary.succeeded).toBe(3);
    expect(summary.allSessionsStopped).toBe(true);
    expect(active.size).toBe(0);

    // Shared preflight runs ONCE instead of N times
    expect(listSessionsCalls).toBe(1);
    expect(usageCalls).toBe(1);

    // Deterministic parallel proof: all 3 warmups ran simultaneously & finished before serial sum
    expect(maxInFlightWarmups).toBe(3);
    expect(warmupFinishOrder).toEqual([2, 1, 0]);
    // Serial would be 3*15 + (85+60+35) = 225ms+; parallel completes in ~100-150ms
    expect(elapsedMs).toBeLessThan(220);

    // workerCards preserves deterministic worker index ordering (w1, w2, w3)
    expect(summary.workerCards.map((w) => w.session)).toEqual(['par-w1', 'par-w2', 'par-w3']);
    expect(summary.workerCards.map((w) => w.card)).toEqual(['T4', 'T4', 'L4']);
  });

  it('tears down all already-provisioned workers cleanly on partial fatal startup failure or degradable warmup error', async () => {
    const active = new Set<string>();
    const stopped: string[] = [];

    const executor: ColabExecutor = async (args): Promise<ColabExecResult> => {
      if (args[0] === 'sessions') {
        return { code: 0, stdout: [...active].map((s) => `${s}  T4  Standard  IDLE`).join('\n'), stderr: '' };
      }
      if (args[0] === 'usage') {
        return { code: 0, stdout: 'Current balance: 150 compute units\nUsage rate: 0/hr\n', stderr: '' };
      }
      if (args[0] === 'new') {
        active.add(args[2]!);
        return { code: 0, stdout: 'ok', stderr: '' };
      }
      if (args[0] === 'stop') {
        active.delete(args[2]!);
        stopped.push(args[2]!);
        return { code: 0, stdout: 'stopped', stderr: '' };
      }
      return { code: 0, stdout: '', stderr: '' };
    };

    // Case A: fatal AUTH_FAILED in worker 1 tears down w1, w2, and w3
    const fatalMgr = new ColabSessionManager({ executor });
    await expect(
      new ColabShardPool(fatalMgr).run(
        [
          { id: '1', payload: 1 },
          { id: '2', payload: 2 },
          { id: '3', payload: 3 },
        ],
        async () => 'ok',
        {
          sessionPrefix: 'fatal',
          maxWorkers: 3,
          workerCardChains: [['T4'], ['T4'], ['L4']],
          onWorkerStart: async (ctx) => {
            await delay(ctx.workerIndex === 1 ? 10 : 40);
            if (ctx.workerIndex === 1) {
              throw new ColabComputeError('AUTH_FAILED', 'token expired');
            }
          },
        },
      ),
    ).rejects.toMatchObject({ code: 'AUTH_FAILED' });

    expect(active.size).toBe(0);
    expect(stopped.sort()).toEqual(['fatal-w1', 'fatal-w2', 'fatal-w3']);

    // Case B: degradable POOL_CEILING_REACHED in worker 1 onWorkerStart stops w2 immediately and continues on w1+w3
    stopped.length = 0;
    const degradeMgr = new ColabSessionManager({ executor });
    const degradeRes = await new ColabShardPool(degradeMgr).run(
      [
        { id: 'a', payload: 1 },
        { id: 'b', payload: 2 },
        { id: 'c', payload: 3 },
      ],
      async (item, ctx) => `${ctx.session.name}:${item.id}`,
      {
        sessionPrefix: 'deg',
        maxWorkers: 3,
        workerCardChains: [['T4'], ['T4'], ['L4']],
        autoDegradeWorkers: true,
        onWorkerStart: async (ctx) => {
          if (ctx.workerIndex === 1) {
            throw new ColabComputeError('POOL_CEILING_REACHED', 'pool full during warmup');
          }
        },
      },
    );
    expect(degradeRes.stopReason).toBe('completed');
    expect(degradeRes.provisionedWorkers).toBe(2);
    expect(degradeRes.workerCards.map((w) => w.session)).toEqual(['deg-w1', 'deg-w3']);
    expect(degradeRes.succeeded).toBe(3);
    expect(active.size).toBe(0);
    expect(stopped.sort()).toEqual(['deg-w1', 'deg-w2', 'deg-w3']);

    // Case C: external AbortController aborts concurrent warmup and stops provisioned VMs
    stopped.length = 0;
    const ac = new AbortController();
    const abortMgr = new ColabSessionManager({ executor });
    const abortRes = await new ColabShardPool(abortMgr).run(
      [
        { id: '1', payload: 1 },
        { id: '2', payload: 2 },
      ],
      async () => 'ok',
      {
        sessionPrefix: 'abw',
        maxWorkers: 2,
        signal: ac.signal,
        onWorkerStart: async () => {
          ac.abort();
          await delay(20);
        },
      },
    );
    expect(abortRes.stopReason).toBe('aborted');
    expect(abortRes.allSessionsStopped).toBe(true);
    expect(active.size).toBe(0);
  });

  it('does not retry GPU work on checkpoint write failure, fails fast on preflight balance error, and rethrows when all workers hit capacity', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'colab-ckpt-err-'));
    tempDirs.push(dir);
    // Using a directory path as checkpointPath forces a real EISDIR failure on async open()
    const badCkptPath = dir;

    const active = new Set<string>();
    let newCalls = 0;
    const executor: ColabExecutor = async (args): Promise<ColabExecResult> => {
      if (args[0] === 'sessions') {
        return { code: 0, stdout: [...active].map((s) => `${s}  T4  Standard  IDLE`).join('\n'), stderr: '' };
      }
      if (args[0] === 'usage') {
        return { code: 0, stdout: 'Current balance: 100 compute units\nUsage rate: 0/hr\n', stderr: '' };
      }
      if (args[0] === 'new') {
        newCalls += 1;
        active.add(args[2]!);
        return { code: 0, stdout: 'ok', stderr: '' };
      }
      if (args[0] === 'stop') {
        active.delete(args[2]!);
        return { code: 0, stdout: 'stopped', stderr: '' };
      }
      return { code: 0, stdout: '', stderr: '' };
    };

    // Checkpoint write failure must NOT trigger item retry / re-billing
    let workerExecutions = 0;
    const ckptErrMgr = new ColabSessionManager({ executor });
    await expect(
      new ColabShardPool(ckptErrMgr).run(
        [{ id: 'expensive-gpu-job', payload: 42 }],
        async () => {
          workerExecutions += 1;
          return 'computed-once';
        },
        {
          sessionPrefix: 'ckpt-err',
          maxWorkers: 1,
          maxItemRetries: 3,
          checkpointPath: badCkptPath,
        },
      ),
    ).rejects.toThrow();
    expect(workerExecutions).toBe(1);
    expect(active.size).toBe(0);

    // Preflight failure (low balance) rejects BEFORE spawning any worker VMs
    newCalls = 0;
    const lowBalMgr = new ColabSessionManager({
      minBalanceCu: 50,
      executor: async (args) => {
        if (args[0] === 'sessions') return { code: 0, stdout: '', stderr: '' };
        if (args[0] === 'usage') return { code: 0, stdout: 'Current balance: 1.0 compute units\n', stderr: '' };
        newCalls += 1;
        return { code: 0, stdout: 'ok', stderr: '' };
      },
    });
    await expect(
      new ColabShardPool(lowBalMgr).run(
        [
          { id: '1', payload: 1 },
          { id: '2', payload: 2 },
          { id: '3', payload: 3 },
        ],
        async () => 'ok',
        { sessionPrefix: 'lowbal', maxWorkers: 3, workerCardChains: [['T4'], ['T4'], ['L4']] },
      ),
    ).rejects.toMatchObject({ code: 'INSUFFICIENT_BALANCE' });
    expect(newCalls).toBe(0);

    // All workers hitting capacity with autoDegradeWorkers: true still throws cleanly
    const noCapMgr = new ColabSessionManager({
      executor: async (args) => {
        if (args[0] === 'sessions') return { code: 0, stdout: '', stderr: '' };
        if (args[0] === 'usage') return { code: 0, stdout: 'Current balance: 100 compute units\n', stderr: '' };
        return { code: 1, stdout: '', stderr: 'HTTP 503 capacity exhausted' };
      },
    });
    await expect(
      new ColabShardPool(noCapMgr).run(
        [
          { id: '1', payload: 1 },
          { id: '2', payload: 2 },
        ],
        async () => 'ok',
        { sessionPrefix: 'nocap', maxWorkers: 2, autoDegradeWorkers: true },
      ),
    ).rejects.toMatchObject({ code: 'CAPACITY_UNAVAILABLE' });
  });
});

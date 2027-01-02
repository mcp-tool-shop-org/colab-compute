// SPDX-License-Identifier: MIT

import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  ColabSessionManager,
  ColabShardPool,
  runShardedOllamaBatch,
  runShardedPythonBatch,
  type ColabExecResult,
  type ColabExecutor,
  type ShardProgressEvent,
} from '../src/index.js';

function respondSentinel(stdin: string | undefined, payloadObj: unknown): string {
  const s = stdin?.match(/__CC_START_[0-9a-f]+__/)?.[0] ?? '';
  const e = stdin?.match(/__CC_END_[0-9a-f]+__/)?.[0] ?? '';
  return `${s}${JSON.stringify(payloadObj)}${e}\n`;
}

function decodePayload(stdin: string | undefined): Record<string, unknown> {
  const m = stdin?.match(/b64decode\("([A-Za-z0-9+/=]+)"\)/);
  if (!m?.[1]) return {};
  return JSON.parse(Buffer.from(m[1], 'base64').toString('utf8')) as Record<string, unknown>;
}

const tempDirs: string[] = [];

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    rmSync(dir, { recursive: true, force: true });
  }
});

describe('ColabShardPool (2x T4 horizontal sharding, auto-degrade, work-stealing, checkpoint resume)', () => {
  it('shards an Ollama batch across 2x T4 workers, checkpoints atomically, resumes cleanly, and stops all VMs', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'colab-shard-'));
    tempDirs.push(dir);
    const ckpt = join(dir, 'progress.jsonl');

    const activeSessions = new Set<string>();
    const stoppedSessions: string[] = [];
    const progressEvents: ShardProgressEvent[] = [];

    const executor: ColabExecutor = async (args, opts): Promise<ColabExecResult> => {
      if (args[0] === 'sessions') {
        const lines = [...activeSessions].map((s) => `${s}  T4  Standard  IDLE`).join('\n');
        return { code: 0, stdout: lines, stderr: '' };
      }
      if (args[0] === 'usage') {
        return { code: 0, stdout: 'Current balance: 150 compute units\nUsage rate: 0/hr\n', stderr: '' };
      }
      if (args[0] === 'new') {
        const name = args[2]!;
        activeSessions.add(name);
        return { code: 0, stdout: `Allocated ${name}`, stderr: '' };
      }
      if (args[0] === 'exec') {
        const payload = decodePayload(opts?.stdin);
        if ('model' in payload && !('path' in payload)) {
          return { code: 0, stdout: respondSentinel(opts?.stdin, { ok: true, model: payload.model }), stderr: '' };
        }
        const body = payload.body as { prompt?: string };
        return {
          code: 0,
          stdout: respondSentinel(opts?.stdin, {
            status: 200,
            body: {
              model: 'translategemma:12b',
              response: `tr:${body.prompt ?? ''}`,
              done: true,
              prompt_eval_count: 10,
              eval_count: 5,
            },
          }),
          stderr: '',
        };
      }
      if (args[0] === 'stop') {
        const name = args[2]!;
        activeSessions.delete(name);
        stoppedSessions.push(name);
        return { code: 0, stdout: 'stopped', stderr: '' };
      }
      return { code: 1, stdout: '', stderr: 'unexpected' };
    };

    const items = ['ja', 'zh', 'es', 'fr', 'hi', 'it', 'pt-BR'].map((lang) => ({
      id: lang,
      payload: {
        kind: 'generate' as const,
        request: { model: 'translategemma:12b', prompt: `translate:${lang}` },
      },
    }));

    // Dry-run makes ZERO Colab calls ($0.00)
    let dryCalls = 0;
    const dryMgr = new ColabSessionManager({
      executor: async () => {
        dryCalls += 1;
        return { code: 0, stdout: '', stderr: '' };
      },
    });
    const drySummary = await runShardedOllamaBatch(dryMgr, items, {
      sessionPrefix: 'polyglot',
      maxWorkers: 4, // Clamped automatically to 2 for T4!
      cardChain: ['T4'],
      dryRun: true,
    });
    expect(dryCalls).toBe(0);
    expect(drySummary.stopReason).toBe('dry-run');
    expect(drySummary.requestedWorkers).toBe(2);

    // Live 2x T4 sharded run
    const manager = new ColabSessionManager({ executor });
    const summary = await runShardedOllamaBatch(manager, items, {
      sessionPrefix: 'polyglot',
      maxWorkers: 2,
      cardChain: ['T4'],
      checkpointPath: ckpt,
      onProgress: (ev) => progressEvents.push(ev),
    });

    expect(summary.stopReason).toBe('completed');
    expect(summary.provisionedWorkers).toBe(2);
    expect(summary.succeeded).toBe(7);
    expect(summary.failed).toBe(0);
    expect(summary.allSessionsStopped).toBe(true);
    expect(stoppedSessions.sort()).toEqual(['polyglot-w1', 'polyglot-w2']);
    expect(progressEvents).toHaveLength(7);

    // Verify both workers actually did work and checkpoint persisted all 7 items
    const usedWorkers = new Set(summary.outcomes.map((o) => o.workerSession));
    expect(usedWorkers.size).toBe(2);
    const ckptLines = readFileSync(ckpt, 'utf8').trim().split('\n');
    expect(ckptLines).toHaveLength(7);

    // Resuming the finished checkpoint does ZERO Colab provisioning ($0.00)
    const resumeCalls: string[][] = [];
    const resumeMgr = new ColabSessionManager({
      executor: async (args) => {
        resumeCalls.push([...args]);
        return { code: 0, stdout: '', stderr: '' };
      },
    });
    const resumed = await runShardedOllamaBatch(resumeMgr, items, {
      sessionPrefix: 'polyglot',
      checkpointPath: ckpt,
      resume: true,
    });
    expect(resumed.resumedCount).toBe(7);
    expect(resumed.succeeded).toBe(7);
    expect(resumeCalls).toHaveLength(0);
  });

  it('auto-degrades gracefully from 2x T4 to 1x T4 when worker #2 hits HTTP 412 pool ceiling', async () => {
    const active = new Set<string>();
    const executor: ColabExecutor = async (args, opts): Promise<ColabExecResult> => {
      if (args[0] === 'sessions') {
        return { code: 0, stdout: [...active].map((s) => `${s}  T4  Standard  IDLE`).join('\n'), stderr: '' };
      }
      if (args[0] === 'usage') {
        return { code: 0, stdout: 'Current balance: 80 compute units\nUsage rate: 0/hr\n', stderr: '' };
      }
      if (args[0] === 'new') {
        const name = args[2]!;
        if (name.endsWith('-w2')) {
          return { code: 1, stdout: '', stderr: 'HTTP 412 Precondition Failed: too many sessions for T4' };
        }
        active.add(name);
        return { code: 0, stdout: 'ok', stderr: '' };
      }
      if (args[0] === 'exec') {
        const payload = decodePayload(opts?.stdin);
        return { code: 0, stdout: respondSentinel(opts?.stdin, { doubled: Number(payload.payload) * 2 }), stderr: '' };
      }
      if (args[0] === 'stop') {
        active.delete(args[2]!);
        return { code: 0, stdout: 'stopped', stderr: '' };
      }
      return { code: 0, stdout: '', stderr: '' };
    };

    const manager = new ColabSessionManager({ executor });
    const summary = await runShardedPythonBatch<number, { doubled: number }>(
      manager,
      [
        { id: 'a', payload: 10 },
        { id: 'b', payload: 21 },
        { id: 'c', payload: 33 },
      ],
      'emit({"doubled": PAYLOAD["payload"] * 2})',
      { sessionPrefix: 'bake', maxWorkers: 2, cardChain: ['T4'], autoDegradeWorkers: true },
    );

    expect(summary.requestedWorkers).toBe(2);
    expect(summary.provisionedWorkers).toBe(1);
    expect(summary.succeeded).toBe(3);
    expect(summary.allSessionsStopped).toBe(true);
    expect(summary.outcomes.map((o) => o.value?.doubled)).toEqual([20, 42, 66]);
  });

  it('work-steals items onto surviving worker if worker #1 dies mid-batch', async () => {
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
      if (args[0] === 'exec') {
        const session = args[2]!;
        if (session.endsWith('-w1')) {
          return { code: 1, stdout: '', stderr: 'HTTP 502 connection reset (VM preempted)' };
        }
        const payload = decodePayload(opts?.stdin);
        return { code: 0, stdout: respondSentinel(opts?.stdin, `ok:${String(payload.id)}`), stderr: '' };
      }
      if (args[0] === 'stop') {
        active.delete(args[2]!);
        return { code: 0, stdout: 'ok', stderr: '' };
      }
      return { code: 0, stdout: '', stderr: '' };
    };

    const manager = new ColabSessionManager({ executor });
    const pool = new ColabShardPool(manager);
    const res = await pool.run(
      [
        { id: '1', payload: 'x' },
        { id: '2', payload: 'y' },
        { id: '3', payload: 'z' },
        { id: '4', payload: 'w' },
      ],
      async (item, ctx) =>
        ctx.manager.execPythonJson<string>(ctx.session.name, 'emit("ok")', { id: item.id }),
      { sessionPrefix: 'steal', maxWorkers: 2, cardChain: ['T4'], maxItemRetries: 3 },
    );

    expect(res.succeeded).toBe(4);
    expect(res.failed).toBe(0);
    expect(res.outcomes.every((o) => o.workerSession === 'steal-w2')).toBe(true);
    expect(res.allSessionsStopped).toBe(true);
  });

  it('handles chat/embed batches, cap stop, abort stop, permanent item failure, and corrupt trailing checkpoint lines', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'colab-shard-edge-'));
    tempDirs.push(dir);
    const ckpt = join(dir, 'corrupt.jsonl');
    const { writeFileSync } = await import('node:fs');
    writeFileSync(
      ckpt,
      '{"id":"done-1","ok":true,"value":{"content":"cached"},"attempts":1,"elapsedMs":1}\n{truncated-line\n',
      'utf8',
    );

    const active = new Set<string>();
    let clock = 0;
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
        const payload = decodePayload(opts?.stdin);
        if ('model' in payload && !('path' in payload)) {
          return { code: 0, stdout: respondSentinel(opts?.stdin, { ok: true, model: payload.model }), stderr: '' };
        }
        if (payload.path === '/api/chat') {
          return {
            code: 0,
            stdout: respondSentinel(opts?.stdin, { status: 200, body: { model: 'm', message: { content: 'hi' } } }),
            stderr: '',
          };
        }
        if (payload.path === '/api/embed') {
          return {
            code: 0,
            stdout: respondSentinel(opts?.stdin, { status: 200, body: { model: 'm', embeddings: [[1, 2]] } }),
            stderr: '',
          };
        }
      }
      return { code: 1, stdout: '', stderr: 'bad' };
    };

    const mgr = new ColabSessionManager({ executor, now: () => clock });
    const mixed = await runShardedOllamaBatch(
      mgr,
      [
        { id: 'done-1', payload: { kind: 'chat', request: { model: 'm', messages: [{ role: 'user', content: 'skip' }] } } },
        { id: 'c1', payload: { kind: 'chat', request: { model: 'm', messages: [{ role: 'user', content: 'hi' }] } } },
        { id: 'e1', payload: { kind: 'embed', request: { model: 'm', input: 'vec' } } },
      ],
      { sessionPrefix: 'mix', maxWorkers: 1, checkpointPath: ckpt, resume: true },
    );
    expect(mixed.resumedCount).toBe(1);
    expect(mixed.succeeded).toBe(3);

    // Cap-stop mid-batch
    const capMgr = new ColabSessionManager({ executor, capCu: 0.01, now: () => clock });
    const pool = new ColabShardPool(capMgr);
    const capRes = await pool.run(
      [
        { id: 'a', payload: 1 },
        { id: 'b', payload: 2 },
      ],
      async () => {
        clock += 600_000; // jumps past 0.01 CU cap
        return 'ok';
      },
      { sessionPrefix: 'capstop', maxWorkers: 1 },
    );
    expect(capRes.stopReason).toBe('cap');

    // Aborted before start -> no-workers / aborted
    const ac = new AbortController();
    ac.abort();
    const abRes = await pool.run([{ id: 'x', payload: 1 }], async () => 'ok', {
      sessionPrefix: 'ab',
      signal: ac.signal,
    });
    expect(abRes.stopReason).toBe('aborted');

    // Non-retryable permanent item failure recorded cleanly
    const failMgr = new ColabSessionManager({ executor });
    const failPool = new ColabShardPool(failMgr);
    const failRes = await failPool.run(
      [{ id: 'bad', payload: 1 }],
      async () => {
        throw new Error('permanent failure');
      },
      { sessionPrefix: 'fail', maxWorkers: 1, maxItemRetries: 0 },
    );
    expect(failRes.failed).toBe(1);
    expect(failRes.outcomes[0]?.ok).toBe(false);

    // Wall-stop mid-batch + explicit multi-pool workerCardChains
    let wallClock = 1000;
    const wallMgr = new ColabSessionManager({ executor, wallMs: 5000, now: () => wallClock });
    const wallPool = new ColabShardPool(wallMgr);
    const wallRes = await wallPool.run(
      [
        { id: 'w1', payload: 1 },
        { id: 'w2', payload: 2 },
      ],
      async () => {
        wallClock += 6000;
        return 'done';
      },
      {
        sessionPrefix: 'wall',
        maxWorkers: 2,
        workerCardChains: [['T4'], ['L4']],
        shape: 'high-mem',
      },
    );
    expect(wallRes.stopReason).toBe('wall');

    // autoDegradeWorkers: false rethrows worker #2 error instead of continuing
    const strictMgr = new ColabSessionManager({
      executor: async (args) => {
        if (args[0] === 'sessions') return { code: 0, stdout: '', stderr: '' };
        if (args[0] === 'usage') return { code: 0, stdout: 'Current balance: 80 compute units\n', stderr: '' };
        if (args[0] === 'new' && args[2]?.endsWith('-w2')) {
          return { code: 1, stdout: '', stderr: 'HTTP 412 too many sessions' };
        }
        return { code: 0, stdout: 'ok', stderr: '' };
      },
    });
    const strictPool = new ColabShardPool(strictMgr);
    await expect(
      strictPool.run(
        [
          { id: '1', payload: 1 },
          { id: '2', payload: 2 },
        ],
        async () => 'ok',
        { sessionPrefix: 'strict', maxWorkers: 2, autoDegradeWorkers: false },
      ),
    ).rejects.toMatchObject({ code: 'POOL_CEILING_REACHED' });

    // Control-byte checkpoint path rejected up front
    await expect(
      strictPool.run(
        [{ id: '1', payload: 1 }],
        async () => 'ok',
        { sessionPrefix: 'strict', checkpointPath: 'bad\x00ckpt.jsonl', dryRun: true },
      ),
    ).rejects.toMatchObject({ code: 'INVALID_INPUT' });
  });

  it('processes large batches with retries using O(1) index cursor and propagates AbortSignal to workers', async () => {
    const active = new Set<string>();
    const executor: ColabExecutor = async (args) => {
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
      return { code: 0, stdout: '', stderr: '' };
    };

    const items = Array.from({ length: 120 }, (_, i) => ({ id: `it-${i}`, payload: i }));
    const seenAttempts = new Map<string, number>();
    const mgr = new ColabSessionManager({ executor });
    const summary = await new ColabShardPool(mgr).run(
      items,
      async (item, ctx) => {
        expect(ctx.signal).toBeDefined();
        const prev = seenAttempts.get(item.id) ?? 0;
        seenAttempts.set(item.id, prev + 1);
        if (item.payload % 25 === 0 && prev === 0) {
          throw new Error('transient retryable failure');
        }
        return item.payload * 3;
      },
      { sessionPrefix: 'cursor', maxWorkers: 2, maxItemRetries: 2 },
    );

    expect(summary.stopReason).toBe('completed');
    expect(summary.succeeded).toBe(120);
    expect(summary.failed).toBe(0);
    expect(summary.allSessionsStopped).toBe(true);
    expect(summary.outcomes[0]?.value).toBe(0);
    expect(summary.outcomes[0]?.attempts).toBe(2);
    expect(summary.outcomes[119]?.value).toBe(357);
  });
});

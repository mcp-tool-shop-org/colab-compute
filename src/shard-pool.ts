// SPDX-License-Identifier: MIT

/**
 * Horizontal multi-VM task sharding engine (`ColabShardPool`) for Google Colab Compute Units.
 *
 * Designed around real Colab constraints:
 * - Data/task-parallel sharding across 2x T4 (or multi-pool T4 + L4), NOT cross-VM NCCL.
 * - Automatic graceful degradation if secondary workers hit HTTP 412 / 503 capacity limits.
 * - Dynamic work-stealing queue so surviving workers finish remaining items if one VM preempts.
 * - Atomic scrubbed JSONL checkpointing with `--resume` so interrupted runs never re-bill done work.
 * - Hard aggregate CU cap + wall timer + guaranteed `finally` orphan-VM teardown.
 */

import { mkdir, open, type FileHandle } from 'node:fs/promises';
import { dirname } from 'node:path';
import { DEFAULT_CARD, assertSafePath, computeSafeWorkerCap, validateSessionName } from './cards.js';
import { ColabOllamaClient } from './ollama.js';
import { ColabComputeError, scrubColabSecrets } from './secrets.js';
import type { ColabSessionManager } from './session-manager.js';
import type {
  ColabCard,
  ColabErrorCode,
  OllamaChatRequest,
  OllamaChatResponse,
  OllamaEmbedRequest,
  OllamaEmbedResponse,
  OllamaGenerateRequest,
  OllamaGenerateResponse,
  SessionPreflightSnapshot,
  ShardItem,
  ShardItemOutcome,
  ShardPoolOptions,
  ShardRunSummary,
  ShardWorkerContext,
} from './types.js';

export const MAX_CHECKPOINT_FILE_BYTES = 64 * 1024 * 1024; // 64 MiB pre-parse safety cap

function ignoreCleanupError(): void {
  // Best-effort cleanup/close error ignored intentionally
}

async function loadResumedOutcomes<R>(checkpointPath: string): Promise<Map<string, ShardItemOutcome<R>>> {
  const resumed = new Map<string, ShardItemOutcome<R>>();
  let handle: FileHandle;
  try {
    handle = await open(checkpointPath, 'r');
  } catch (err) {
    if ((err as NodeJS.ErrnoException)?.code === 'ENOENT') {
      return resumed;
    }
    throw err;
  }

  let raw: string;
  try {
    const stats = await handle.stat();
    if (stats.size > MAX_CHECKPOINT_FILE_BYTES) {
      throw new ColabComputeError(
        'INVALID_INPUT',
        `Checkpoint file "${checkpointPath}" (${stats.size} bytes) exceeds ${MAX_CHECKPOINT_FILE_BYTES}-byte safety limit.`,
        'Rotate or archive oversized checkpoint logs before resuming.',
      );
    }

    const chunkSize = Math.min(256 * 1024, Math.max(1024, stats.size || 1024));
    const chunk = Buffer.alloc(chunkSize);
    const chunks: Buffer[] = [];
    let totalBytes = 0;

    while (true) {
      const { bytesRead } = await handle.read(chunk, 0, chunk.length, null);
      if (bytesRead === 0) break;
      totalBytes += bytesRead;
      if (totalBytes > MAX_CHECKPOINT_FILE_BYTES) {
        throw new ColabComputeError(
          'INVALID_INPUT',
          `Checkpoint file "${checkpointPath}" (${totalBytes} bytes) exceeds ${MAX_CHECKPOINT_FILE_BYTES}-byte safety limit.`,
          'Rotate or archive oversized checkpoint logs before resuming.',
        );
      }
      chunks.push(Buffer.from(chunk.subarray(0, bytesRead)));
    }
    raw = Buffer.concat(chunks, totalBytes).toString('utf8');
  } finally {
    await handle.close();
  }

  for (const line of raw.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    try {
      const parsed = JSON.parse(trimmed) as ShardItemOutcome<R>;
      if (parsed && typeof parsed.id === 'string' && parsed.ok === true) {
        resumed.set(parsed.id, parsed);
      }
    } catch {
      // Skip truncated trailing line from a hard crash
    }
  }
  return resumed;
}

interface PendingCheckpointWrite {
  line: string;
  resolve: () => void;
  reject: (err: unknown) => void;
}

/**
 * Serializes concurrent async JSONL checkpoint appends via a coalesced pending-flush queue.
 * Uses fd-based `open`/`chmod`/`stat`/`read`/`write` to avoid blocking the event loop and
 * eliminate path-based TOCTOU races.
 */
class AsyncCheckpointWriter<R> {
  private readonly pending: PendingCheckpointWrite[] = [];
  private drainPromise: Promise<void> | null = null;
  private dirReady = false;
  private handle: FileHandle | null = null;
  private needsLeadingNewline = false;
  private closed = false;

  constructor(private readonly checkpointPath: string) {}

  append(outcome: ShardItemOutcome<R>): Promise<void> {
    if (this.closed) {
      return Promise.reject(
        new ColabComputeError('EXEC_FAILED', 'Cannot append to a closed checkpoint writer.'),
      );
    }
    const sanitized = scrubColabSecrets(JSON.stringify(outcome));
    return new Promise<void>((resolve, reject) => {
      this.pending.push({ line: `${sanitized}\n`, resolve, reject });
      if (!this.drainPromise) {
        this.drainPromise = this.drain();
      }
    });
  }

  private async ensureHandle(): Promise<FileHandle> {
    if (this.handle) return this.handle;
    if (!this.dirReady) {
      await mkdir(dirname(this.checkpointPath), { recursive: true, mode: 0o700 });
      this.dirReady = true;
    }
    const handle = await open(this.checkpointPath, 'a+', 0o600);
    try {
      try {
        await handle.chmod(0o600);
      } catch {
        // Ignore Windows / non-POSIX filesystem chmod differences
      }
      const stats = await handle.stat();
      if (stats.size > 0) {
        const lastByte = Buffer.alloc(1);
        const { bytesRead } = await handle.read(lastByte, 0, 1, stats.size - 1);
        this.needsLeadingNewline = bytesRead === 1 && lastByte[0] !== 0x0a;
      } else {
        this.needsLeadingNewline = false;
      }
      this.handle = handle;
      return handle;
    } catch (err) {
      await handle.close().catch(ignoreCleanupError);
      throw err;
    }
  }

  private async drain(): Promise<void> {
    try {
      while (this.pending.length > 0) {
        const batch = this.pending.splice(0, this.pending.length);
        try {
          const handle = await this.ensureHandle();
          let chunk = batch.map((entry) => entry.line).join('');
          if (this.needsLeadingNewline) {
            chunk = `\n${chunk}`;
            this.needsLeadingNewline = false;
          }
          const buf = Buffer.from(chunk, 'utf8');
          let offset = 0;
          while (offset < buf.length) {
            const { bytesWritten } = await handle.write(buf, offset, buf.length - offset);
            if (bytesWritten <= 0) {
              throw new Error('Short write while appending to checkpoint file.');
            }
            offset += bytesWritten;
          }
          for (const entry of batch) {
            entry.resolve();
          }
        } catch (err) {
          if (this.handle) {
            const broken = this.handle;
            this.handle = null;
            await broken.close().catch(ignoreCleanupError);
          }
          for (const entry of batch) {
            entry.reject(err);
          }
        }
      }
    } finally {
      this.drainPromise = null;
    }
  }

  async close(): Promise<void> {
    this.closed = true;
    while (this.drainPromise) {
      await this.drainPromise;
    }
    if (this.handle) {
      const h = this.handle;
      this.handle = null;
      await h.close().catch(ignoreCleanupError);
    }
  }
}

interface ShardSummaryInput<R> {
  dryRun: boolean;
  totalItems: number;
  succeeded: number;
  failed: number;
  resumedCount: number;
  requestedWorkers: number;
  provisionedWorkers: number;
  workerCards: readonly { session: string; card: ColabCard; shape: 'standard' | 'high-mem' }[];
  stopReason: ShardRunSummary<R>['stopReason'];
  estimatedCuSpent: number;
  startMs: number;
  allSessionsStopped: boolean;
  outcomes: readonly ShardItemOutcome<R>[];
}

interface ShardQueueEntry<T> {
  readonly item: ShardItem<T>;
  attempts: number;
}

type TerminalStopReason = 'cap' | 'wall' | 'aborted';

function classifyStopReason(err: unknown): TerminalStopReason | null {
  if (!(err instanceof ColabComputeError)) return null;
  if (err.code === 'CAP_EXCEEDED') return 'cap';
  if (err.code === 'WALL_EXCEEDED') return 'wall';
  if (err.code === 'ABORTED') return 'aborted';
  return null;
}

function isDegradableProvisionCode(code: ColabErrorCode): boolean {
  return (
    code === 'POOL_CEILING_REACHED' ||
    code === 'CAPACITY_UNAVAILABLE' ||
    code === 'SESSION_PROVISION_FAILED'
  );
}

function buildShardRunSummary<R>(input: ShardSummaryInput<R>): ShardRunSummary<R> {
  return {
    dryRun: input.dryRun,
    totalItems: input.totalItems,
    succeeded: input.succeeded,
    failed: input.failed,
    resumedCount: input.resumedCount,
    requestedWorkers: input.requestedWorkers,
    provisionedWorkers: input.provisionedWorkers,
    workerCards: input.workerCards,
    stopReason: input.stopReason,
    estimatedCuSpent: input.estimatedCuSpent,
    elapsedMs: Date.now() - input.startMs,
    allSessionsStopped: input.allSessionsStopped,
    outcomes: input.outcomes,
  };
}

function mapWorkerCards(
  workers: readonly ShardWorkerContext[],
): Array<{ session: string; card: ColabCard; shape: 'standard' | 'high-mem' }> {
  return workers.map((w) => ({
    session: w.session.name,
    card: w.session.card,
    shape: w.session.shape,
  }));
}

export class ColabShardPool {
  constructor(private readonly manager: ColabSessionManager) {}

  private async provisionWorkers<R>(params: {
    prefix: string;
    effectiveRequestedWorkers: number;
    cardChain: readonly ColabCard[];
    autoDegrade: boolean;
    options: ShardPoolOptions<R>;
    poolSignal: AbortSignal;
  }): Promise<{ workers: ShardWorkerContext[]; stopReason: ShardRunSummary<R>['stopReason'] }> {
    const { prefix, effectiveRequestedWorkers, cardChain, autoDegrade, options, poolSignal } = params;
    const workers: ShardWorkerContext[] = [];
    let stopReason: ShardRunSummary<R>['stopReason'] = 'completed';

    if (poolSignal.aborted) {
      return { workers, stopReason: 'aborted' };
    }

    const sessionNames = Array.from(
      { length: effectiveRequestedWorkers },
      (_, i) => `${prefix}-w${i + 1}`,
    );

    let preflight: SessionPreflightSnapshot | undefined;
    try {
      preflight = await this.manager.preflightBatch(sessionNames, 15_000, poolSignal);
    } catch (err) {
      const stop = classifyStopReason(err);
      if (stop !== null) {
        return { workers, stopReason: stop };
      }
      throw err;
    }

    const startupController = new AbortController();
    const onPoolAbort = (): void => {
      startupController.abort(poolSignal.reason);
    };
    poolSignal.addEventListener('abort', onPoolAbort, { once: true });

    const startWorker = async (i: number): Promise<ShardWorkerContext> => {
      if (startupController.signal.aborted) {
        throw new ColabComputeError('ABORTED', 'Shard worker startup aborted.');
      }
      const sessionName = sessionNames[i]!;
      const wChain = options.workerCardChains?.[i] ?? cardChain;

      try {
        const session = await this.manager.ensureSession({
          session: sessionName,
          cardChain: wChain,
          shape: options.shape,
          signal: startupController.signal,
          preflight,
        });
        const ollama = new ColabOllamaClient(this.manager, {
          session: session.name,
          cardChain: [session.card],
          shape: session.shape,
        });
        const ctx: ShardWorkerContext = {
          workerIndex: i,
          session,
          manager: this.manager,
          ollama,
          signal: poolSignal,
        };
        if (options.onWorkerStart) {
          try {
            await options.onWorkerStart(ctx);
          } catch (startErr) {
            await this.manager.stopSession(session.name, { force: false }).catch(ignoreCleanupError);
            throw startErr;
          }
        }
        return ctx;
      } catch (err) {
        const code = err instanceof ColabComputeError ? err.code : 'SESSION_PROVISION_FAILED';
        if (!(autoDegrade && isDegradableProvisionCode(code))) {
          startupController.abort(err);
        }
        throw err;
      }
    };

    let settled: PromiseSettledResult<ShardWorkerContext>[];
    try {
      settled = await Promise.allSettled(sessionNames.map((_, i) => startWorker(i)));
    } finally {
      poolSignal.removeEventListener('abort', onPoolAbort);
    }

    let firstDegradableError: unknown = null;
    let firstFatalError: unknown = null;

    for (const res of settled) {
      if (res.status === 'fulfilled') {
        workers.push(res.value);
        continue;
      }
      const err = res.reason;
      const stop = classifyStopReason(err);
      if (stop !== null) {
        if (stopReason === 'completed') stopReason = stop;
        continue;
      }
      const code = err instanceof ColabComputeError ? err.code : 'SESSION_PROVISION_FAILED';
      if (autoDegrade && isDegradableProvisionCode(code)) {
        if (firstDegradableError === null) firstDegradableError = err;
        continue;
      }
      if (firstFatalError === null) firstFatalError = err;
    }

    if (poolSignal.aborted) {
      stopReason = 'aborted';
    } else if (firstFatalError !== null) {
      throw firstFatalError;
    } else if (workers.length === 0 && stopReason === 'completed' && firstDegradableError !== null) {
      throw firstDegradableError;
    }

    return { workers, stopReason };
  }

  private async executeWorkQueue<T, R>(params: {
    totalItems: number;
    pendingItems: readonly ShardItem<T>[];
    resumedCount: number;
    workers: readonly ShardWorkerContext[];
    workerFn: (item: ShardItem<T>, ctx: ShardWorkerContext) => Promise<R>;
    maxItemRetries: number;
    outcomesById: Map<string, ShardItemOutcome<R>>;
    checkpointWriter: AsyncCheckpointWriter<R> | null;
    poolSignal: AbortSignal;
    onProgress?: ShardPoolOptions<R>['onProgress'];
  }): Promise<ShardRunSummary<R>['stopReason']> {
    const {
      totalItems,
      pendingItems,
      resumedCount,
      workers,
      workerFn,
      maxItemRetries,
      outcomesById,
      checkpointWriter,
      poolSignal,
      onProgress,
    } = params;

    const queue: ShardQueueEntry<T>[] = pendingItems.map((item) => ({ item, attempts: 0 }));
    let cursor = 0;
    let activeWorkers = workers.length;
    let succeededCount = resumedCount;
    let failedCount = 0;
    let stopReason: ShardRunSummary<R>['stopReason'] = 'completed';

    const emitProgress = (latest?: ShardItemOutcome<R>): void => {
      onProgress?.({
        completed: succeededCount + failedCount,
        total: totalItems,
        succeeded: succeededCount,
        failed: failedCount,
        skippedResumed: resumedCount,
        activeWorkers,
        estimatedCuSpent: this.manager.getEstimatedCuSpent(),
        latest,
      });
    };

    const runWorkerLoop = async (ctx: ShardWorkerContext): Promise<void> => {
      let consecutiveWorkerErrors = 0;

      while (cursor < queue.length && stopReason === 'completed') {
        if (poolSignal.aborted) {
          stopReason = 'aborted';
          break;
        }
        try {
          this.manager.assertWithinBudget();
        } catch (err) {
          const stop = classifyStopReason(err);
          if (stop !== null) {
            stopReason = stop;
            break;
          }
          throw err;
        }

        const entry = queue[cursor];
        if (!entry) break;
        cursor += 1;
        entry.attempts += 1;

        const itemStart = Date.now();
        let outcomeToPersist: ShardItemOutcome<R>;
        try {
          const value = await workerFn(entry.item, ctx);
          consecutiveWorkerErrors = 0;
          const outcome: ShardItemOutcome<R> = {
            id: entry.item.id,
            ok: true,
            value,
            workerSession: ctx.session.name,
            card: ctx.session.card,
            attempts: entry.attempts,
            elapsedMs: Date.now() - itemStart,
          };
          outcomesById.set(entry.item.id, outcome);
          succeededCount += 1;
          outcomeToPersist = outcome;
        } catch (err) {
          const stop = classifyStopReason(err);
          if (stop !== null) {
            stopReason = stop;
            break;
          }

          const cErr = err instanceof ColabComputeError ? err : null;
          const code: ColabErrorCode = cErr?.code ?? 'EXEC_FAILED';
          const retryable = cErr ? cErr.retryable : true;
          if (retryable && entry.attempts <= maxItemRetries) {
            queue.push(entry);
            consecutiveWorkerErrors += 1;
            // If this specific worker looks dead/preempted AND another worker is alive, retire this worker.
            if (consecutiveWorkerErrors >= 2 && activeWorkers > 1) {
              break;
            }
            continue;
          }

          const outcome: ShardItemOutcome<R> = {
            id: entry.item.id,
            ok: false,
            errorCode: code,
            errorMessage: scrubColabSecrets(err instanceof Error ? err.message : String(err)),
            workerSession: ctx.session.name,
            card: ctx.session.card,
            attempts: entry.attempts,
            elapsedMs: Date.now() - itemStart,
          };
          outcomesById.set(entry.item.id, outcome);
          failedCount += 1;
          outcomeToPersist = outcome;
        }

        if (checkpointWriter) {
          await checkpointWriter.append(outcomeToPersist);
        }
        emitProgress(outcomeToPersist);
      }

      activeWorkers = Math.max(0, activeWorkers - 1);
    };

    await Promise.all(workers.map((ctx) => runWorkerLoop(ctx)));
    return stopReason;
  }

  /**
   * Executes `items` across `1..maxWorkers` parallel Colab VMs using a dynamic work-stealing queue.
   * Always stops all sessions owned by this manager in `finally`.
   */
  async run<T, R>(
    items: readonly ShardItem<T>[],
    workerFn: (item: ShardItem<T>, ctx: ShardWorkerContext) => Promise<R>,
    options: ShardPoolOptions<R> = {},
  ): Promise<ShardRunSummary<R>> {
    const startMs = Date.now();
    const prefix = validateSessionName(options.sessionPrefix ?? 'cw-shard');
    const cardChain = options.cardChain && options.cardChain.length > 0 ? options.cardChain : [DEFAULT_CARD];
    const requestedWorkers = computeSafeWorkerCap(
      options.maxWorkers ?? 2,
      cardChain,
      options.workerCardChains,
    );
    const autoDegrade = options.autoDegradeWorkers ?? true;
    const maxItemRetries = Math.max(0, options.maxItemRetries ?? 2);
    const safeCheckpointPath =
      options.checkpointPath !== undefined
        ? assertSafePath(options.checkpointPath, 'checkpoint')
        : undefined;

    // Load previously succeeded checkpoints when resuming (non-blocking async I/O)
    const resumedMap =
      options.resume && safeCheckpointPath
        ? await loadResumedOutcomes<R>(safeCheckpointPath)
        : new Map<string, ShardItemOutcome<R>>();

    const pendingItems = items.filter((item) => !resumedMap.has(item.id));
    const effectiveRequestedWorkers = Math.min(requestedWorkers, Math.max(1, pendingItems.length));

    if (options.dryRun) {
      const plannedCards = Array.from({ length: effectiveRequestedWorkers }, (_, i) => {
        const wChain = options.workerCardChains?.[i] ?? cardChain;
        return {
          session: `${prefix}-w${i + 1}`,
          card: wChain[0] ?? DEFAULT_CARD,
          shape: options.shape ?? ('standard' as const),
        };
      });
      return buildShardRunSummary({
        dryRun: true,
        totalItems: items.length,
        succeeded: resumedMap.size,
        failed: 0,
        resumedCount: resumedMap.size,
        requestedWorkers: effectiveRequestedWorkers,
        provisionedWorkers: 0,
        workerCards: plannedCards,
        stopReason: 'dry-run',
        estimatedCuSpent: 0,
        startMs,
        allSessionsStopped: true,
        outcomes: [...resumedMap.values()],
      });
    }

    if (pendingItems.length === 0) {
      return buildShardRunSummary({
        dryRun: false,
        totalItems: items.length,
        succeeded: resumedMap.size,
        failed: 0,
        resumedCount: resumedMap.size,
        requestedWorkers: 0,
        provisionedWorkers: 0,
        workerCards: [],
        stopReason: 'completed',
        estimatedCuSpent: 0,
        startMs,
        allSessionsStopped: true,
        outcomes: items.map((it) => resumedMap.get(it.id)!),
      });
    }

    const poolAbortController = new AbortController();
    const onExternalAbort = (): void => {
      poolAbortController.abort(options.signal?.reason);
    };
    if (options.signal?.aborted) {
      poolAbortController.abort(options.signal.reason);
    } else {
      options.signal?.addEventListener('abort', onExternalAbort, { once: true });
    }

    const uninstallHooks = this.manager.installProcessCleanupHooks({
      onSignal: (sig) => {
        poolAbortController.abort(
          new ColabComputeError('ABORTED', `Shard pool interrupted by ${sig}.`),
        );
      },
    });
    const checkpointWriter = safeCheckpointPath
      ? new AsyncCheckpointWriter<R>(safeCheckpointPath)
      : null;
    const outcomesById = new Map<string, ShardItemOutcome<R>>(resumedMap);

    try {
      const { workers, stopReason: provisionStopReason } = await this.provisionWorkers({
        prefix,
        effectiveRequestedWorkers,
        cardChain,
        autoDegrade,
        options,
        poolSignal: poolAbortController.signal,
      });

      if (provisionStopReason !== 'completed' || workers.length === 0) {
        const finalStopReason =
          provisionStopReason === 'completed' ? 'no-workers' : provisionStopReason;
        const stopRes = await this.manager.stopAllOwned();
        return buildShardRunSummary({
          dryRun: false,
          totalItems: items.length,
          succeeded: resumedMap.size,
          failed: pendingItems.length,
          resumedCount: resumedMap.size,
          requestedWorkers: effectiveRequestedWorkers,
          provisionedWorkers: workers.length,
          workerCards: mapWorkerCards(workers),
          stopReason: finalStopReason,
          estimatedCuSpent: this.manager.getEstimatedCuSpent(),
          startMs,
          allSessionsStopped: stopRes.allStopped,
          outcomes: [...outcomesById.values()],
        });
      }

      const stopReason = await this.executeWorkQueue({
        totalItems: items.length,
        pendingItems,
        resumedCount: resumedMap.size,
        workers,
        workerFn,
        maxItemRetries,
        outcomesById,
        checkpointWriter,
        poolSignal: poolAbortController.signal,
        onProgress: options.onProgress,
      });

      const orderedOutcomes: ShardItemOutcome<R>[] = [];
      for (const item of items) {
        const out = outcomesById.get(item.id);
        if (out) orderedOutcomes.push(out);
      }

      const stopRes = await this.manager.stopAllOwned();
      return buildShardRunSummary({
        dryRun: false,
        totalItems: items.length,
        succeeded: orderedOutcomes.filter((o) => o.ok).length,
        failed: orderedOutcomes.filter((o) => !o.ok).length,
        resumedCount: resumedMap.size,
        requestedWorkers: effectiveRequestedWorkers,
        provisionedWorkers: workers.length,
        workerCards: mapWorkerCards(workers),
        stopReason,
        estimatedCuSpent: this.manager.getEstimatedCuSpent(),
        startMs,
        allSessionsStopped: stopRes.allStopped,
        outcomes: orderedOutcomes,
      });
    } finally {
      options.signal?.removeEventListener('abort', onExternalAbort);
      await checkpointWriter?.close().catch(ignoreCleanupError);
      await this.manager.stopAllOwned().catch(ignoreCleanupError);
      uninstallHooks();
    }
  }
}

export type ShardedOllamaTask =
  | { kind: 'chat'; request: OllamaChatRequest }
  | { kind: 'generate'; request: OllamaGenerateRequest }
  | { kind: 'embed'; request: OllamaEmbedRequest };

export type ShardedOllamaResult =
  | OllamaChatResponse
  | OllamaGenerateResponse
  | OllamaEmbedResponse;

/**
 * Convenience helper: warms `warmupModel` once per T4/L4 worker and runs an Ollama batch
 * (`chat` | `generate` | `embed`) across `1..maxWorkers` parallel Colab sessions.
 */
export async function runShardedOllamaBatch(
  manager: ColabSessionManager,
  items: readonly ShardItem<ShardedOllamaTask>[],
  options: ShardPoolOptions<ShardedOllamaResult> & {
    warmupModel?: string;
  } = {},
): Promise<ShardRunSummary<ShardedOllamaResult>> {
  const pool = new ColabShardPool(manager);
  const firstModel =
    options.warmupModel ??
    items[0]?.payload.request.model;

  return pool.run(
    items,
    async (item, ctx) => {
      const signal = item.payload.request.signal ?? ctx.signal;
      if (item.payload.kind === 'chat') {
        return ctx.ollama.chat({ ...item.payload.request, signal });
      }
      if (item.payload.kind === 'generate') {
        return ctx.ollama.generate({ ...item.payload.request, signal });
      }
      return ctx.ollama.embed({ ...item.payload.request, signal });
    },
    {
      ...options,
      onWorkerStart: async (ctx) => {
        if (firstModel) {
          await ctx.ollama.ensureReady(firstModel, ctx.signal ?? options.signal);
        }
        if (options.onWorkerStart) {
          await options.onWorkerStart(ctx);
        }
      },
    },
  );
}

/**
 * Convenience helper: runs an arbitrary Python snippet per shard item via `execPythonJson`.
 * Inside `pythonBody`, `PAYLOAD` is `{ id, payload, workerIndex, card }` and `emit(result)` returns the result.
 */
export async function runShardedPythonBatch<T, R = unknown>(
  manager: ColabSessionManager,
  items: readonly ShardItem<T>[],
  pythonBody: string,
  options: ShardPoolOptions<R> & { itemTimeoutMs?: number } = {},
): Promise<ShardRunSummary<R>> {
  const pool = new ColabShardPool(manager);
  return pool.run(
    items,
    async (item, ctx) =>
      ctx.manager.execPythonJson<R>(
        ctx.session.name,
        pythonBody,
        {
          id: item.id,
          payload: item.payload,
          workerIndex: ctx.workerIndex,
          card: ctx.session.card,
        },
        {
          timeoutMs: options.itemTimeoutMs ?? 180_000,
          signal: ctx.signal ?? options.signal,
        },
      ),
    options,
  );
}

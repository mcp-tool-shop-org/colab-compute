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

import { appendFileSync, chmodSync, existsSync, mkdirSync, readFileSync, statSync } from 'node:fs';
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
  ShardItem,
  ShardItemOutcome,
  ShardPoolOptions,
  ShardRunSummary,
  ShardWorkerContext,
} from './types.js';

export const MAX_CHECKPOINT_FILE_BYTES = 64 * 1024 * 1024; // 64 MiB pre-parse safety cap

function loadResumedOutcomes<R>(checkpointPath: string): Map<string, ShardItemOutcome<R>> {
  const resumed = new Map<string, ShardItemOutcome<R>>();
  if (!existsSync(checkpointPath)) return resumed;

  const stats = statSync(checkpointPath);
  if (stats.size > MAX_CHECKPOINT_FILE_BYTES) {
    throw new ColabComputeError(
      'INVALID_INPUT',
      `Checkpoint file "${checkpointPath}" (${stats.size} bytes) exceeds ${MAX_CHECKPOINT_FILE_BYTES}-byte safety limit.`,
      'Rotate or archive oversized checkpoint logs before resuming.',
    );
  }

  const raw = readFileSync(checkpointPath, 'utf8');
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

function appendCheckpointRecord<R>(checkpointPath: string, outcome: ShardItemOutcome<R>): void {
  mkdirSync(dirname(checkpointPath), { recursive: true, mode: 0o700 });
  const sanitized = scrubColabSecrets(JSON.stringify(outcome));
  appendFileSync(checkpointPath, `${sanitized}\n`, { encoding: 'utf8', mode: 0o600 });
  try {
    chmodSync(checkpointPath, 0o600);
  } catch {
    // Ignore Windows / non-POSIX filesystem chmod differences
  }
}

export class ColabShardPool {
  constructor(private readonly manager: ColabSessionManager) {}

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

    // Load previously succeeded checkpoints when resuming
    const resumedMap =
      options.resume && safeCheckpointPath
        ? loadResumedOutcomes<R>(safeCheckpointPath)
        : new Map<string, ShardItemOutcome<R>>();

    const pendingItems = items.filter((item) => !resumedMap.has(item.id));
    const effectiveRequestedWorkers = Math.min(requestedWorkers, Math.max(1, pendingItems.length));

    if (options.dryRun) {
      const plannedCards: Array<{ session: string; card: ColabCard; shape: 'standard' | 'high-mem' }> = [];
      for (let i = 0; i < effectiveRequestedWorkers; i++) {
        const wChain = options.workerCardChains?.[i] ?? cardChain;
        const primary = wChain[0] ?? DEFAULT_CARD;
        plannedCards.push({
          session: `${prefix}-w${i + 1}`,
          card: primary,
          shape: options.shape ?? 'standard',
        });
      }
      return {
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
        elapsedMs: Date.now() - startMs,
        allSessionsStopped: true,
        outcomes: [...resumedMap.values()],
      };
    }

    if (pendingItems.length === 0) {
      return {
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
        elapsedMs: Date.now() - startMs,
        allSessionsStopped: true,
        outcomes: items.map((it) => resumedMap.get(it.id)!),
      };
    }

    const uninstallHooks = this.manager.installProcessCleanupHooks();
    const outcomesById = new Map<string, ShardItemOutcome<R>>(resumedMap);
    const workers: ShardWorkerContext[] = [];
    let stopReason: ShardRunSummary<R>['stopReason'] = 'completed';

    try {
      // Phase 1: Provision worker sessions (sequentially after worker 0 or in parallel — sequential
      // avoids racing the account's 2-T4 ceiling while still opening 2 VMs in seconds).
      for (let i = 0; i < effectiveRequestedWorkers; i++) {
        if (options.signal?.aborted) {
          stopReason = 'aborted';
          break;
        }
        const sessionName = `${prefix}-w${i + 1}`;
        const wChain = options.workerCardChains?.[i] ?? cardChain;

        try {
          const session = await this.manager.ensureSession({
            session: sessionName,
            cardChain: wChain,
            shape: options.shape,
            signal: options.signal,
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
          };
          if (options.onWorkerStart) {
            await options.onWorkerStart(ctx);
          }
          workers.push(ctx);
        } catch (err) {
          const code = err instanceof ColabComputeError ? err.code : 'SESSION_PROVISION_FAILED';
          if (code === 'CAP_EXCEEDED') {
            stopReason = 'cap';
            break;
          }
          if (code === 'WALL_EXCEEDED') {
            stopReason = 'wall';
            break;
          }
          if (code === 'ABORTED') {
            stopReason = 'aborted';
            break;
          }
          // If worker 2+ hit capacity / pool ceiling and autoDegrade is enabled, continue on surviving workers!
          if (
            autoDegrade &&
            workers.length > 0 &&
            (code === 'POOL_CEILING_REACHED' ||
              code === 'CAPACITY_UNAVAILABLE' ||
              code === 'SESSION_PROVISION_FAILED')
          ) {
            break;
          }
          throw err;
        }
      }

      if (workers.length === 0) {
        if (stopReason === 'completed') stopReason = 'no-workers';
        return {
          dryRun: false,
          totalItems: items.length,
          succeeded: resumedMap.size,
          failed: pendingItems.length,
          resumedCount: resumedMap.size,
          requestedWorkers: effectiveRequestedWorkers,
          provisionedWorkers: 0,
          workerCards: [],
          stopReason,
          estimatedCuSpent: this.manager.getEstimatedCuSpent(),
          elapsedMs: Date.now() - startMs,
          allSessionsStopped: true,
          outcomes: [...outcomesById.values()],
        };
      }

      // Phase 2: Dynamic work-stealing queue across all live workers
      const queue: Array<{ item: ShardItem<T>; attempts: number }> = pendingItems.map((item) => ({
        item,
        attempts: 0,
      }));
      let activeWorkers = workers.length;
      let succeededCount = resumedMap.size;
      let failedCount = 0;

      const emitProgress = (latest?: ShardItemOutcome<R>): void => {
        options.onProgress?.({
          completed: succeededCount + failedCount,
          total: items.length,
          succeeded: succeededCount,
          failed: failedCount,
          skippedResumed: resumedMap.size,
          activeWorkers,
          estimatedCuSpent: this.manager.getEstimatedCuSpent(),
          latest,
        });
      };

      const runWorkerLoop = async (ctx: ShardWorkerContext): Promise<void> => {
        let consecutiveWorkerErrors = 0;

        while (queue.length > 0) {
          if (options.signal?.aborted) {
            stopReason = 'aborted';
            break;
          }
          try {
            this.manager.assertWithinBudget();
          } catch (err) {
            if (err instanceof ColabComputeError && err.code === 'CAP_EXCEEDED') {
              stopReason = 'cap';
              break;
            }
            if (err instanceof ColabComputeError && err.code === 'WALL_EXCEEDED') {
              stopReason = 'wall';
              break;
            }
            throw err;
          }

          const entry = queue.shift();
          if (!entry) break;
          entry.attempts += 1;

          const itemStart = Date.now();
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
            if (safeCheckpointPath) {
              appendCheckpointRecord(safeCheckpointPath, outcome);
            }
            emitProgress(outcome);
          } catch (err) {
            const cErr = err instanceof ColabComputeError ? err : null;
            const code: ColabErrorCode = cErr?.code ?? 'EXEC_FAILED';

            if (code === 'CAP_EXCEEDED') {
              queue.unshift(entry);
              stopReason = 'cap';
              break;
            }
            if (code === 'WALL_EXCEEDED') {
              queue.unshift(entry);
              stopReason = 'wall';
              break;
            }
            if (code === 'ABORTED') {
              queue.unshift(entry);
              stopReason = 'aborted';
              break;
            }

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
            if (safeCheckpointPath) {
              appendCheckpointRecord(safeCheckpointPath, outcome);
            }
            emitProgress(outcome);
          }
        }
        activeWorkers = Math.max(0, activeWorkers - 1);
      };

      await Promise.all(workers.map((ctx) => runWorkerLoop(ctx)));

      const orderedOutcomes: ShardItemOutcome<R>[] = [];
      for (const item of items) {
        const out = outcomesById.get(item.id);
        if (out) orderedOutcomes.push(out);
      }

      const stopRes = await this.manager.stopAllOwned();

      return {
        dryRun: false,
        totalItems: items.length,
        succeeded: orderedOutcomes.filter((o) => o.ok).length,
        failed: orderedOutcomes.filter((o) => !o.ok).length,
        resumedCount: resumedMap.size,
        requestedWorkers: effectiveRequestedWorkers,
        provisionedWorkers: workers.length,
        workerCards: workers.map((w) => ({
          session: w.session.name,
          card: w.session.card,
          shape: w.session.shape,
        })),
        stopReason,
        estimatedCuSpent: this.manager.getEstimatedCuSpent(),
        elapsedMs: Date.now() - startMs,
        allSessionsStopped: stopRes.allStopped,
        outcomes: orderedOutcomes,
      };
    } finally {
      await this.manager.stopAllOwned().catch(() => undefined);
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
      if (item.payload.kind === 'chat') {
        return ctx.ollama.chat(item.payload.request);
      }
      if (item.payload.kind === 'generate') {
        return ctx.ollama.generate(item.payload.request);
      }
      return ctx.ollama.embed(item.payload.request);
    },
    {
      ...options,
      onWorkerStart: async (ctx) => {
        if (firstModel) {
          await ctx.ollama.ensureReady(firstModel, options.signal);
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
          signal: options.signal,
        },
      ),
    options,
  );
}

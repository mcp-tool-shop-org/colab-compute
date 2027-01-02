// SPDX-License-Identifier: MIT

/**
 * Shared public contracts for `@mcptoolshop/colab-compute`.
 */

import type { ColabOllamaClient } from './ollama.js';
import type { ColabSessionManager } from './session-manager.js';

export const COLAB_CARDS_LIST = [
  'T4',
  'L4',
  'A100',
  'A100_80GB',
  'G4',
  'V5E1',
  'V6E1',
  'H100',
  'CPU',
] as const;
export type ColabCard = (typeof COLAB_CARDS_LIST)[number];
export type CardShape = 'standard' | 'high-mem';
export type CardClass = 'gpu' | 'tpu' | 'cpu';

export interface CardSpec {
  readonly card: ColabCard;
  readonly cardClass: CardClass;
  readonly cliFlag: '--gpu' | '--tpu' | '--cpu';
  readonly cliValue: string | null;
  readonly available: boolean;
  readonly vramGb: number;
  readonly computeCap: readonly [number, number];
  readonly supportsBf16: boolean;
  readonly recommendedDtype: 'fp16' | 'bf16' | 'fp32';
  readonly poolCeiling: number;
  readonly allowedShapes: readonly CardShape[];
  readonly defaultShape: CardShape;
  readonly minRateCuPerHr: number;
  readonly recommendedMaxOllamaModelB: number;
}

export type ColabErrorCode =
  | 'CLI_NOT_FOUND'
  | 'AUTH_FAILED'
  | 'INSUFFICIENT_BALANCE'
  | 'RATE_LIMIT_EXCEEDED'
  | 'CAP_EXCEEDED'
  | 'WALL_EXCEEDED'
  | 'CAPACITY_UNAVAILABLE'
  | 'POOL_CEILING_REACHED'
  | 'SESSION_NOT_FOUND'
  | 'SESSION_PROVISION_FAILED'
  | 'BOOTSTRAP_FAILED'
  | 'MODEL_NOT_FOUND'
  | 'EXEC_FAILED'
  | 'TIMEOUT'
  | 'INVALID_INPUT'
  | 'PROTOCOL_ERROR'
  | 'ABORTED';

export interface ColabUsageInfo {
  balanceCu: number | null;
  rateCuPerHr: number | null;
  activeAssignments: number | null;
}

export interface ColabSessionInfo {
  name: string;
  hardware: string;
  shape: string;
  status: string;
}

export interface ColabExecResult {
  code: number;
  stdout: string;
  stderr: string;
}

export interface ColabExecOptions {
  stdin?: string;
  timeoutMs?: number;
  maxBufferBytes?: number;
  signal?: AbortSignal;
}

export type ColabExecutor = (
  args: readonly string[],
  opts?: ColabExecOptions,
) => Promise<ColabExecResult>;

export interface ManagedSession {
  readonly name: string;
  readonly card: ColabCard;
  readonly shape: CardShape;
  readonly ownedByProcess: boolean;
  readonly startedAtMs: number;
  readonly estimatedRateCuPerHr: number;
}

export interface ProcessCleanupHooksOptions {
  /** Optional callback invoked immediately on SIGINT/SIGTERM to abort in-flight work. */
  onSignal?: (signal: NodeJS.Signals) => void;
  /** Timeout for `stopAllOwned` during signal teardown (default: 10_000 ms). */
  stopTimeoutMs?: number;
  /** Process exit handler invoked after teardown completes (default: `process.exit`). */
  exit?: (code: number) => void;
  /** Process-like signal emitter (default: `process`). */
  processRef?: Pick<NodeJS.Process, 'once' | 'removeListener'>;
}

export interface ColabSessionManagerOptions {
  /** Custom CLI executor (injectable test seam — zero live Colab calls). */
  executor?: ColabExecutor;
  /** Override path to `colab` binary (default: COLAB_COMPUTE_BIN / PATH / WSL). */
  colabBin?: string;
  /** Minimum CU balance required before provisioning a new VM (default: 1.0). */
  minBalanceCu?: number;
  /** Optional launch-time max CU/hr rate ceiling (launch-time guard only, never mid-run). */
  maxRateCuPerHr?: number | null;
  /** Hard aggregate CU spend cap across all owned sessions (3-stop-reason: Cap). */
  capCu?: number | null;
  /** Hard wall-clock limit across all owned sessions in ms (3-stop-reason: Wall). */
  wallMs?: number | null;
  /** Allow auto-provisioning new sessions if not already running (default: true). */
  autoStart?: boolean;
  /** Stop process-owned sessions on close/exit (default: true). */
  stopOnExit?: boolean;
  /** Clock provider for deterministic testing. */
  now?: () => number;
}

export interface SessionPreflightSnapshot {
  readonly raw: string;
  readonly sessions: readonly ColabSessionInfo[];
  readonly usage?: ColabUsageInfo;
}

export interface ProvisionOptions {
  /** Session name (`^[A-Za-z0-9._-]{1,48}$`, no leading dash). */
  session: string;
  /** Ordered card priority chain (default: `['T4']` or `['T4', 'L4']` via `auto`). */
  cardChain?: readonly ColabCard[];
  /** Desired VM memory shape (guarded automatically for Standard-only cards like L4/G4). */
  shape?: CardShape;
  /** Timeout for `colab new` in ms (default: 90_000). */
  timeoutMs?: number;
  /** Abort signal. */
  signal?: AbortSignal;
  /** Optional shared preflight snapshot fetched once before concurrent shard startup. */
  preflight?: SessionPreflightSnapshot;
}

export interface ColabVmSpecs {
  gpuName: string | null;
  vramTotalMib: number | null;
  vramFreeMib: number | null;
  computeCap: string | null;
  cpuCount: number;
  ramTotalMib: number | null;
  pythonVersion: string;
  hasOllama: boolean;
}

export interface OllamaMessage {
  role: 'system' | 'user' | 'assistant' | 'tool';
  content: string;
}

export interface OllamaOptions {
  temperature?: number;
  top_p?: number;
  top_k?: number;
  mirostat?: number;
  mirostat_tau?: number;
  num_predict?: number;
  num_ctx?: number;
  seed?: number;
  stop?: string[];
  repeat_penalty?: number;
}

export interface OllamaChatRequest {
  model: string;
  messages: readonly OllamaMessage[];
  format?: 'json' | Record<string, unknown>;
  options?: OllamaOptions;
  keep_alive?: string | number;
  think?: boolean | 'low' | 'medium' | 'high';
  timeoutMs?: number;
  signal?: AbortSignal;
}

export interface OllamaChatResponse {
  model: string;
  content: string;
  thinking?: string;
  promptEvalCount: number;
  evalCount: number;
  totalDurationNs?: number;
  loadDurationNs?: number;
  evalDurationNs?: number;
}

export interface OllamaGenerateRequest {
  model: string;
  prompt: string;
  system?: string;
  format?: 'json' | Record<string, unknown>;
  options?: OllamaOptions;
  keep_alive?: string | number;
  timeoutMs?: number;
  signal?: AbortSignal;
}

export interface OllamaGenerateResponse {
  model: string;
  response: string;
  done: boolean;
  promptEvalCount: number;
  evalCount: number;
  totalDurationNs?: number;
  loadDurationNs?: number;
  evalDurationNs?: number;
}

export interface OllamaEmbedRequest {
  model: string;
  input: string | readonly string[];
  truncate?: boolean;
  keep_alive?: string | number;
  options?: OllamaOptions;
  timeoutMs?: number;
  signal?: AbortSignal;
}

export interface OllamaEmbedResponse {
  model: string;
  embeddings: number[][];
  totalDurationNs?: number;
  loadDurationNs?: number;
  promptEvalCount?: number;
}

export interface OllamaModelTag {
  name: string;
  model?: string;
  size?: number;
  digest?: string;
  modified_at?: string;
}

export interface OllamaRunningModel {
  name: string;
  model?: string;
  size?: number;
  size_vram?: number;
  digest?: string;
  expires_at?: string;
}

export interface ColabOllamaOptions {
  session?: string;
  cardChain?: readonly ColabCard[];
  shape?: CardShape;
  defaultModel?: string;
  keepAlive?: string;
  bootstrapTimeoutMs?: number;
  requestTimeoutMs?: number;
}

export interface ColabProbeResult {
  reachable: boolean;
  ready: boolean;
  session: string;
  sessionActive: boolean;
  cardChain: ColabCard[];
  activeCard: ColabCard | null;
  model: string;
  modelWarm: boolean;
  usage?: ColabUsageInfo;
  errorCode?: ColabErrorCode;
  errorMessage?: string;
}

export interface ShardWorkerContext {
  readonly workerIndex: number;
  readonly session: ManagedSession;
  readonly manager: ColabSessionManager;
  readonly ollama: ColabOllamaClient;
  readonly signal?: AbortSignal;
}

export interface ShardItem<T> {
  readonly id: string;
  readonly payload: T;
}

export interface ShardItemOutcome<R> {
  readonly id: string;
  readonly ok: boolean;
  readonly value?: R;
  readonly errorCode?: ColabErrorCode;
  readonly errorMessage?: string;
  readonly workerSession?: string;
  readonly card?: ColabCard;
  readonly attempts: number;
  readonly elapsedMs: number;
}

export interface ShardProgressEvent<R = unknown> {
  readonly completed: number;
  readonly total: number;
  readonly succeeded: number;
  readonly failed: number;
  readonly skippedResumed: number;
  readonly activeWorkers: number;
  readonly estimatedCuSpent: number;
  readonly latest?: ShardItemOutcome<R>;
}

export interface ShardPoolOptions<R = unknown> {
  /** Session prefix for spawned workers (`<prefix>-w1`, `<prefix>-w2`, ...). */
  sessionPrefix?: string;
  /** Desired worker count (default: 2 for T4; clamped to card pool ceiling unless multiPool is set). */
  maxWorkers?: number;
  /** Card priority chain per worker (default: `['T4']`). */
  cardChain?: readonly ColabCard[];
  /** Explicit per-worker card chains for multi-pool sharding (e.g., `[['T4'], ['T4'], ['L4']]`). */
  workerCardChains?: readonly (readonly ColabCard[])[];
  /** VM memory shape (guarded for Standard-only cards). */
  shape?: CardShape;
  /** Continue with fewer workers if secondary workers hit HTTP 412 / 503 capacity (default: true). */
  autoDegradeWorkers?: boolean;
  /** Maximum retries per item if a worker dies or hits a transient error (default: 2). */
  maxItemRetries?: number;
  /** Optional JSONL checkpoint path for atomic incremental saving and `--resume`. */
  checkpointPath?: string;
  /** Resume from `checkpointPath`, skipping previously succeeded item IDs (default: false). */
  resume?: boolean;
  /** Optional one-time per-worker warmup hook (e.g., pulling an Ollama model or installing pip deps). */
  onWorkerStart?: (ctx: ShardWorkerContext) => Promise<void>;
  /** Optional progress callback fired after each completed item. */
  onProgress?: (event: ShardProgressEvent<R>) => void;
  /** Abort signal for cooperative cancellation. */
  signal?: AbortSignal;
  /** Dry-run mode: validates plan & shard layout with zero Colab calls ($0.00). */
  dryRun?: boolean;
}

export interface ShardRunSummary<R> {
  readonly dryRun: boolean;
  readonly totalItems: number;
  readonly succeeded: number;
  readonly failed: number;
  readonly resumedCount: number;
  readonly requestedWorkers: number;
  readonly provisionedWorkers: number;
  readonly workerCards: readonly { session: string; card: ColabCard; shape: CardShape }[];
  readonly stopReason: 'completed' | 'cap' | 'wall' | 'aborted' | 'no-workers' | 'dry-run';
  readonly estimatedCuSpent: number;
  readonly elapsedMs: number;
  readonly allSessionsStopped: boolean;
  readonly outcomes: readonly ShardItemOutcome<R>[];
}

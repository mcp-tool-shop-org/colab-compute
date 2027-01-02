// SPDX-License-Identifier: MIT

export {
  AUTO_GPU_CHAIN,
  COLAB_CARDS,
  DEFAULT_CARD,
  TOTAL_ACCOUNT_SESSION_CEILING,
  assertSafePath,
  buildNewSessionArgs,
  computeSafeWorkerCap,
  isValidCard,
  parseCardChain,
  resolveCardShape,
  validateModelName,
  validateSessionName,
} from './cards.js';
export {
  classifyCliFailure,
  createDefaultColabExecutor,
  isAuthError,
  isCapacityError,
  parseColabSessions,
  parseColabUsage,
  sessionExistsInOutput,
} from './cli-transport.js';
export {
  ColabOllamaClient,
  DEFAULT_COLAB_OLLAMA_MODEL,
  DEFAULT_COLAB_OLLAMA_SESSION,
} from './ollama.js';
export { ColabComputeError, scrubColabSecrets } from './secrets.js';
export { ColabSessionManager } from './session-manager.js';
export {
  ColabShardPool,
  MAX_CHECKPOINT_FILE_BYTES,
  runShardedOllamaBatch,
  runShardedPythonBatch,
  type ShardedOllamaResult,
  type ShardedOllamaTask,
} from './shard-pool.js';
export { isDirectMainModule, runCli, type CliIo } from './cli.js';
export {
  COLAB_CARDS_LIST,
  type CardClass,
  type CardShape,
  type CardSpec,
  type ColabCard,
  type ColabErrorCode,
  type ColabExecOptions,
  type ColabExecResult,
  type ColabExecutor,
  type ColabOllamaOptions,
  type ColabProbeResult,
  type ColabSessionInfo,
  type ColabSessionManagerOptions,
  type ColabUsageInfo,
  type ColabVmSpecs,
  type ManagedSession,
  type ProcessCleanupHooksOptions,
  type OllamaChatRequest,
  type OllamaChatResponse,
  type OllamaEmbedRequest,
  type OllamaEmbedResponse,
  type OllamaGenerateRequest,
  type OllamaGenerateResponse,
  type OllamaMessage,
  type OllamaModelTag,
  type OllamaOptions,
  type OllamaRunningModel,
  type ProvisionOptions,
  type SessionPreflightSnapshot,
  type ShardItem,
  type ShardItemOutcome,
  type ShardPoolOptions,
  type ShardProgressEvent,
  type ShardRunSummary,
  type ShardWorkerContext,
} from './types.js';

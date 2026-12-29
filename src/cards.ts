// SPDX-License-Identifier: MIT

/**
 * Empirically verified Google Colab hardware catalog, shape rules, and safe CLI arg builders.
 *
 * Platform facts synced with studio Colab Ultimate / Pro measurements (2026-12):
 * - T4 (`sm_75`, 16 GB VRAM, no native BF16): consistently available, pool ceiling = 2,
 *   supports `standard` and `high-mem`.
 * - L4 (`sm_89`, 24 GB VRAM, BF16): Standard-only (passing `--high-mem` fails), pool ceiling = 3.
 * - A100 (`sm_80`, 40/80 GB VRAM, BF16): supports `standard` (40 GB) and `high-mem` (80 GB), pool ceiling = 3.
 * - G4 (`sm_89`, RTX PRO 6000 96 GB, BF16): Standard-only (`google-colab-cli >= 0.8.1`), pool ceiling = 3.
 * - V5E1 / V6E1 TPUs: opened via `--tpu v5e1|v6e1` without `--high-mem`, pool ceiling = 1 each.
 * - CPU: always opened with `--high-mem`, pool ceiling = 5.
 */

import { ColabComputeError } from './secrets.js';
import { COLAB_CARDS_LIST, type CardShape, type CardSpec, type ColabCard } from './types.js';

export const DEFAULT_CARD: ColabCard = 'T4';
export const AUTO_GPU_CHAIN: readonly ColabCard[] = ['T4', 'L4'];
export const TOTAL_ACCOUNT_SESSION_CEILING = 20;

const SESSION_NAME_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,47}$/;
const MODEL_NAME_RE = /^[A-Za-z0-9][A-Za-z0-9._:/-]{0,127}$/;

export const COLAB_CARDS: Readonly<Record<ColabCard, CardSpec>> = {
  T4: {
    card: 'T4',
    cardClass: 'gpu',
    cliFlag: '--gpu',
    cliValue: 'T4',
    available: true,
    vramGb: 16,
    computeCap: [7, 5],
    supportsBf16: false,
    recommendedDtype: 'fp16',
    poolCeiling: 2,
    allowedShapes: ['standard', 'high-mem'],
    defaultShape: 'standard',
    minRateCuPerHr: 1.07,
    recommendedMaxOllamaModelB: 14,
  },
  L4: {
    card: 'L4',
    cardClass: 'gpu',
    cliFlag: '--gpu',
    cliValue: 'L4',
    available: true,
    vramGb: 24,
    computeCap: [8, 9],
    supportsBf16: true,
    recommendedDtype: 'bf16',
    poolCeiling: 3,
    allowedShapes: ['standard'],
    defaultShape: 'standard',
    minRateCuPerHr: 1.0,
    recommendedMaxOllamaModelB: 24,
  },
  A100: {
    card: 'A100',
    cardClass: 'gpu',
    cliFlag: '--gpu',
    cliValue: 'A100',
    available: true,
    vramGb: 40,
    computeCap: [8, 0],
    supportsBf16: true,
    recommendedDtype: 'bf16',
    poolCeiling: 3,
    allowedShapes: ['standard', 'high-mem'],
    defaultShape: 'standard',
    minRateCuPerHr: 1.0,
    recommendedMaxOllamaModelB: 32,
  },
  A100_80GB: {
    card: 'A100_80GB',
    cardClass: 'gpu',
    cliFlag: '--gpu',
    cliValue: 'A100',
    available: true,
    vramGb: 80,
    computeCap: [8, 0],
    supportsBf16: true,
    recommendedDtype: 'bf16',
    poolCeiling: 3,
    allowedShapes: ['high-mem'],
    defaultShape: 'high-mem',
    minRateCuPerHr: 1.0,
    recommendedMaxOllamaModelB: 70,
  },
  G4: {
    card: 'G4',
    cardClass: 'gpu',
    cliFlag: '--gpu',
    cliValue: 'G4',
    available: true,
    vramGb: 96,
    computeCap: [8, 9],
    supportsBf16: true,
    recommendedDtype: 'bf16',
    poolCeiling: 3,
    allowedShapes: ['standard'],
    defaultShape: 'standard',
    minRateCuPerHr: 10.05,
    recommendedMaxOllamaModelB: 72,
  },
  V5E1: {
    card: 'V5E1',
    cardClass: 'gpu',
    cliFlag: '--tpu',
    cliValue: 'v5e1',
    available: true,
    vramGb: 16,
    computeCap: [0, 0],
    supportsBf16: true,
    recommendedDtype: 'bf16',
    poolCeiling: 1,
    allowedShapes: ['standard'],
    defaultShape: 'standard',
    minRateCuPerHr: 1.0,
    recommendedMaxOllamaModelB: 0,
  },
  V6E1: {
    card: 'V6E1',
    cardClass: 'gpu',
    cliFlag: '--tpu',
    cliValue: 'v6e1',
    available: true,
    vramGb: 32,
    computeCap: [0, 0],
    supportsBf16: true,
    recommendedDtype: 'bf16',
    poolCeiling: 1,
    allowedShapes: ['standard'],
    defaultShape: 'standard',
    minRateCuPerHr: 1.0,
    recommendedMaxOllamaModelB: 0,
  },
  H100: {
    card: 'H100',
    cardClass: 'gpu',
    cliFlag: '--gpu',
    cliValue: 'H100',
    available: false,
    vramGb: 80,
    computeCap: [9, 0],
    supportsBf16: true,
    recommendedDtype: 'bf16',
    poolCeiling: 0,
    allowedShapes: ['standard', 'high-mem'],
    defaultShape: 'standard',
    minRateCuPerHr: 1.0,
    recommendedMaxOllamaModelB: 0,
  },
  CPU: {
    card: 'CPU',
    cardClass: 'cpu',
    cliFlag: '--cpu',
    cliValue: null,
    available: true,
    vramGb: 0,
    computeCap: [0, 0],
    supportsBf16: false,
    recommendedDtype: 'fp32',
    poolCeiling: 5,
    allowedShapes: ['high-mem'],
    defaultShape: 'high-mem',
    minRateCuPerHr: 0.26,
    recommendedMaxOllamaModelB: 3,
  },
};

const CARD_ALIASES: Readonly<Record<string, ColabCard>> = {
  'A100-80GB': 'A100_80GB',
  'A100 80GB': 'A100_80GB',
  'A100_40GB': 'A100',
  'A100-40GB': 'A100',
  'A100 40GB': 'A100',
};

export function isValidCard(value: string): value is ColabCard {
  return (COLAB_CARDS_LIST as readonly string[]).includes(value);
}

/**
 * Parses a card specification (`'T4'`, `'auto'`, `'L4,T4'`, `'A100,L4,T4'`) into a deduplicated
 * priority fallback chain. Unknown tokens are ignored; empty/invalid input falls back to `['T4']`.
 */
export function parseCardChain(raw?: string | null): ColabCard[] {
  const trimmed = raw?.trim().toUpperCase();
  if (!trimmed) return [DEFAULT_CARD];
  if (trimmed === 'AUTO') return [...AUTO_GPU_CHAIN];

  const out: ColabCard[] = [];
  for (const part of trimmed.split(',')) {
    const rawToken = part.trim();
    const token = CARD_ALIASES[rawToken] ?? rawToken;
    if (token && isValidCard(token) && !out.includes(token)) {
      out.push(token);
    }
  }
  return out.length > 0 ? out : [DEFAULT_CARD];
}

/**
 * Resolves a safe shape for `card`, downgrading `high-mem` to `standard` on Standard-only GPUs
 * (`L4`, `G4`, `V5E1`, `V6E1`) and promoting `CPU` to `high-mem`.
 */
export function resolveCardShape(card: ColabCard, requested?: CardShape): CardShape {
  const spec = COLAB_CARDS[card];
  if (requested && spec.allowedShapes.includes(requested)) {
    return requested;
  }
  return spec.defaultShape;
}

export function validateSessionName(name: string): string {
  const trimmed = name.trim();
  if (!SESSION_NAME_RE.test(trimmed)) {
    throw new ColabComputeError(
      'INVALID_INPUT',
      `Invalid Colab session name "${trimmed}".`,
      'Session names must match ^[A-Za-z0-9][A-Za-z0-9._-]{0,47}$ (no leading dashes or spaces).',
    );
  }
  return trimmed;
}

export function validateModelName(model: string): string {
  const trimmed = model.trim();
  if (!MODEL_NAME_RE.test(trimmed)) {
    throw new ColabComputeError(
      'INVALID_INPUT',
      `Invalid model name "${trimmed}".`,
      'Model names must match ^[A-Za-z0-9][A-Za-z0-9._:/-]{0,127}$ (no whitespace or leading dashes).',
    );
  }
  if (/:cloud$/i.test(trimmed) || /-cloud(?::|$)/i.test(trimmed)) {
    throw new ColabComputeError(
      'INVALID_INPUT',
      `Ollama Cloud model tag "${trimmed}" is not permitted.`,
      'Use open-weight Ollama models running locally inside the Colab VM (e.g. qwen2.5:14b).',
    );
  }
  return trimmed;
}

/**
 * Validates a file or remote transfer path against empty values, leading `-` flag injection,
 * and ASCII control characters (`\x00-\x1f`, `\x7f`).
 */
export function assertSafePath(rawPath: string, label: string): string {
  const trimmed = rawPath.trim();
  // eslint-disable-next-line no-control-regex
  if (!trimmed || trimmed.startsWith('-') || /[\x00-\x1f\x7f]/.test(trimmed)) {
    throw new ColabComputeError(
      'INVALID_INPUT',
      `Invalid ${label} path "${trimmed}".`,
      'Paths must be non-empty, must not begin with "-", and must not contain control characters.',
    );
  }
  return trimmed;
}

/**
 * Builds strict `google-colab-cli` arguments for `colab new` respecting each accelerator's
 * verified flag and shape matrix.
 */
export function buildNewSessionArgs(
  session: string,
  card: ColabCard,
  requestedShape?: CardShape,
): { args: string[]; resolvedShape: CardShape } {
  const safeSession = validateSessionName(session);
  const spec = COLAB_CARDS[card];
  if (!spec.available) {
    throw new ColabComputeError(
      'CAPACITY_UNAVAILABLE',
      `Card "${card}" is currently unavailable on the Colab plan.`,
      'Select an available accelerator such as T4, L4, A100, A100_80GB, G4, V5E1, V6E1, or CPU.',
    );
  }
  const resolvedShape = resolveCardShape(card, requestedShape);

  const args: string[] = ['new', '-s', safeSession];
  if (spec.cliFlag === '--gpu' && spec.cliValue) {
    args.push('--gpu', spec.cliValue);
    if (resolvedShape === 'high-mem' && spec.allowedShapes.includes('high-mem')) {
      args.push('--high-mem');
    }
  } else if (spec.cliFlag === '--tpu' && spec.cliValue) {
    args.push('--tpu', spec.cliValue);
  } else if (spec.cliFlag === '--cpu') {
    args.push('--high-mem');
  }

  return { args, resolvedShape };
}

/**
 * Returns the maximum safe concurrent worker count for a single Colab account on `cardChain[0]`
 * (or the sum of distinct pool ceilings for an explicit multi-pool worker layout, capped at 20).
 */
export function computeSafeWorkerCap(
  requestedWorkers: number,
  cardChain: readonly ColabCard[],
  workerCardChains?: readonly (readonly ColabCard[])[],
): number {
  const positive = Math.max(1, Math.floor(Number.isFinite(requestedWorkers) ? requestedWorkers : 1));
  if (workerCardChains && workerCardChains.length > 0) {
    return Math.min(positive, workerCardChains.length, TOTAL_ACCOUNT_SESSION_CEILING);
  }
  const primary = cardChain[0] ?? DEFAULT_CARD;
  return Math.min(positive, COLAB_CARDS[primary].poolCeiling, TOTAL_ACCOUNT_SESSION_CEILING);
}

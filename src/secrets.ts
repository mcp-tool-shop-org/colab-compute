// SPDX-License-Identifier: MIT

/**
 * Secret scrubbing and structured error primitives for Google Colab Compute Units.
 *
 * Ensures Colab runtime proxy JWTs, OAuth access tokens, Google API keys, Hugging Face tokens,
 * GitHub tokens, and npm tokens are redacted before hitting logs, thrown errors, or checkpoints.
 */

import type { ColabErrorCode } from './types.js';

function ciLiteral(literal: string): string {
  return literal.replace(/[a-z]/gi, (ch) => `[${ch.toLowerCase()}${ch.toUpperCase()}]`);
}

interface SecretScrubRule {
  readonly pattern: string;
  readonly replacement: string;
}

const SECRET_SCRUB_RULES: readonly SecretScrubRule[] = [
  {
    pattern: `${ciLiteral('colab-runtime-proxy-token=')}[^\\s&"'\\])}>]+`,
    replacement: 'colab-runtime-proxy-token=[REDACTED]',
  },
  {
    pattern: `${ciLiteral('access_token=')}[^\\s&"'\\])}>]+`,
    replacement: 'access_token=[REDACTED]',
  },
  {
    pattern: `${ciLiteral('refresh_token=')}[^\\s&"'\\])}>]+`,
    replacement: 'refresh_token=[REDACTED]',
  },
  {
    pattern: `HF_TOKEN=[^\\s&"'\\])}>]+`,
    replacement: 'HF_TOKEN=[REDACTED]',
  },
  {
    pattern: `${ciLiteral('Bearer')}\\s+[A-Za-z0-9._~+/-]+=*`,
    replacement: 'Bearer [REDACTED]',
  },
  {
    pattern: `\\bya29\\.[A-Za-z0-9._-]+`,
    replacement: 'ya29.[REDACTED]',
  },
  {
    pattern: `\\b1\\/\\/[A-Za-z0-9._-]{10,}`,
    replacement: '1//[REDACTED]',
  },
  {
    pattern: `\\bAIza[0-9A-Za-z_-]{20,}\\b`,
    replacement: 'AIza[REDACTED]',
  },
  {
    pattern: `\\bhf_[0-9A-Za-z]{16,}\\b`,
    replacement: 'hf_[REDACTED]',
  },
  {
    pattern: `\\b(?:ghp|gho|ghu|ghs|ghr)_[0-9A-Za-z]{20,}\\b`,
    replacement: 'gh_[REDACTED]',
  },
  {
    pattern: `\\bgithub_pat_[0-9A-Za-z_]{20,}\\b`,
    replacement: 'github_pat_[REDACTED]',
  },
  {
    pattern: `\\bnpm_[0-9A-Za-z]{20,}\\b`,
    replacement: 'npm_[REDACTED]',
  },
  {
    pattern: `\\beyJ[A-Za-z0-9_-]{8,}\\.[A-Za-z0-9_-]{8,}\\.[A-Za-z0-9_-]{8,}\\b`,
    replacement: '[JWT_REDACTED]',
  },
];

const COMBINED_SECRET_REGEX = new RegExp(
  SECRET_SCRUB_RULES.map((rule) => `(${rule.pattern})`).join('|'),
  'g',
);

export function scrubColabSecrets(text: string): string {
  return text.replace(COMBINED_SECRET_REGEX, (...args: unknown[]): string => {
    for (let i = 0; i < SECRET_SCRUB_RULES.length; i++) {
      if (args[i + 1] !== undefined) {
        return SECRET_SCRUB_RULES[i]!.replacement;
      }
    }
    /* v8 ignore next */
    return '[REDACTED]';
  });
}

export class ColabComputeError extends Error {
  readonly code: ColabErrorCode;
  readonly hint: string;
  readonly retryable: boolean;

  constructor(code: ColabErrorCode, message: string, hint = '', retryable = false) {
    super(scrubColabSecrets(message));
    this.name = 'ColabComputeError';
    this.code = code;
    this.hint = scrubColabSecrets(hint);
    this.retryable = retryable;
  }
}

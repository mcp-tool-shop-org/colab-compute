// SPDX-License-Identifier: MIT

/**
 * Secret scrubbing and structured error primitives for Google Colab Compute Units.
 *
 * Ensures Colab runtime proxy JWTs, OAuth access tokens, Google API keys, Hugging Face tokens,
 * GitHub tokens, and npm tokens are redacted before hitting logs, thrown errors, or checkpoints.
 */

import type { ColabErrorCode } from './types.js';

export function scrubColabSecrets(text: string): string {
  return text
    .replace(/colab-runtime-proxy-token=[^\s&"'\])}>]+/gi, 'colab-runtime-proxy-token=[REDACTED]')
    .replace(/access_token=[^\s&"'\])}>]+/gi, 'access_token=[REDACTED]')
    .replace(/refresh_token=[^\s&"'\])}>]+/gi, 'refresh_token=[REDACTED]')
    .replace(/(HF_TOKEN=)[^\s&"'\])}>]+/g, '$1[REDACTED]')
    .replace(/Bearer\s+[A-Za-z0-9._~+/-]+=*/gi, 'Bearer [REDACTED]')
    .replace(/\b(ya29\.)[A-Za-z0-9._-]+/g, '$1[REDACTED]')
    .replace(/\b(1\/\/)[A-Za-z0-9._-]{10,}/g, '$1[REDACTED]')
    .replace(/\bAIza[0-9A-Za-z_-]{20,}\b/g, 'AIza[REDACTED]')
    .replace(/\bhf_[0-9A-Za-z]{16,}\b/g, 'hf_[REDACTED]')
    .replace(/\b(?:ghp|gho|ghu|ghs|ghr)_[0-9A-Za-z]{20,}\b/g, 'gh_[REDACTED]')
    .replace(/\bgithub_pat_[0-9A-Za-z_]{20,}\b/g, 'github_pat_[REDACTED]')
    .replace(/\bnpm_[0-9A-Za-z]{20,}\b/g, 'npm_[REDACTED]')
    .replace(/\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\b/g, '[JWT_REDACTED]');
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

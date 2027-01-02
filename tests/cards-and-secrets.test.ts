// SPDX-License-Identifier: MIT

import { describe, expect, it } from 'vitest';
import {
  AUTO_GPU_CHAIN,
  COLAB_CARDS,
  DEFAULT_CARD,
  assertSafePath,
  buildNewSessionArgs,
  classifyCliFailure,
  computeSafeWorkerCap,
  isAuthError,
  isCapacityError,
  parseCardChain,
  parseColabSessions,
  parseColabUsage,
  resolveCardShape,
  scrubColabSecrets,
  sessionExistsInOutput,
  validateModelName,
  validateSessionName,
} from '../src/index.js';

describe('cards, shape guards, parsers, and secret scrubbing', () => {
  it('defaults to T4 and parses auto / comma-separated GPU priority chains safely', () => {
    expect(DEFAULT_CARD).toBe('T4');
    expect(parseCardChain(undefined)).toEqual(['T4']);
    expect(parseCardChain('')).toEqual(['T4']);
    expect(parseCardChain('auto')).toEqual([...AUTO_GPU_CHAIN]);
    expect(parseCardChain('L4, t4, L4, invalid_gpu, a100')).toEqual(['L4', 'T4', 'A100']);
    expect(parseCardChain('bogus')).toEqual(['T4']);
  });

  it('guards --high-mem on Standard-only cards (L4, G4, V5E1, V6E1) and supports T4/A100/CPU', () => {
    expect(COLAB_CARDS.T4.supportsBf16).toBe(false);
    expect(COLAB_CARDS.T4.recommendedDtype).toBe('fp16');
    expect(COLAB_CARDS.T4.poolCeiling).toBe(2);

    expect(buildNewSessionArgs('s1', 'T4', 'high-mem')).toEqual({
      args: ['new', '-s', 's1', '--gpu', 'T4', '--high-mem'],
      resolvedShape: 'high-mem',
    });
    expect(buildNewSessionArgs('s2', 'L4', 'high-mem')).toEqual({
      args: ['new', '-s', 's2', '--gpu', 'L4'],
      resolvedShape: 'standard',
    });
    expect(buildNewSessionArgs('s3', 'G4', 'high-mem')).toEqual({
      args: ['new', '-s', 's3', '--gpu', 'G4'],
      resolvedShape: 'standard',
    });
    expect(buildNewSessionArgs('s4', 'V6E1', 'high-mem')).toEqual({
      args: ['new', '-s', 's4', '--tpu', 'v6e1'],
      resolvedShape: 'standard',
    });
    expect(buildNewSessionArgs('s5', 'CPU', 'standard')).toEqual({
      args: ['new', '-s', 's5', '--high-mem'],
      resolvedShape: 'high-mem',
    });
    expect(resolveCardShape('A100', 'high-mem')).toBe('high-mem');
    expect(resolveCardShape('A100_80GB', 'standard')).toBe('high-mem');
    expect(COLAB_CARDS.A100.minRateCuPerHr).toBe(1.0);
    expect(COLAB_CARDS.A100_80GB.minRateCuPerHr).toBe(1.0);
    expect(COLAB_CARDS.A100_80GB.available).toBe(true);
    expect(COLAB_CARDS.V5E1.cardClass).toBe('gpu');
    expect(COLAB_CARDS.V5E1.minRateCuPerHr).toBe(1.0);
    expect(COLAB_CARDS.V6E1.cardClass).toBe('gpu');
    expect(COLAB_CARDS.V6E1.minRateCuPerHr).toBe(1.0);
    expect(COLAB_CARDS.H100.available).toBe(false);
    expect(COLAB_CARDS.H100.poolCeiling).toBe(0);
    expect(parseCardChain('A100-80GB, a100 40gb')).toEqual(['A100_80GB', 'A100']);
    expect(() => buildNewSessionArgs('s6', 'H100', 'standard')).toThrow(/unavailable/i);
  });

  it('clamps worker count to pool ceiling on single-pool and supports explicit multi-pool chains', () => {
    expect(computeSafeWorkerCap(8, ['T4'])).toBe(2);
    expect(computeSafeWorkerCap(5, ['L4'])).toBe(3);
    expect(computeSafeWorkerCap(0, ['T4'])).toBe(1);
    expect(computeSafeWorkerCap(3, ['T4'], [['T4'], ['T4'], ['L4']])).toBe(3);
  });

  it('rejects dash-prefixed or malformed session, model, and file paths including Ollama Cloud tags', () => {
    expect(validateSessionName('cw-worker_1.ok')).toBe('cw-worker_1.ok');
    expect(() => validateSessionName('-evil')).toThrow(/Invalid Colab session name/);
    expect(() => validateSessionName('bad name')).toThrow(/Invalid Colab session name/);
    expect(validateModelName('qwen2.5:14b')).toBe('qwen2.5:14b');
    expect(() => validateModelName('--flag')).toThrow(/Invalid model name/);
    expect(() => validateModelName('deepseek-v3:cloud')).toThrow(/Ollama Cloud model tag/);
    expect(() => validateModelName('qwen3-coder-cloud:latest')).toThrow(/Ollama Cloud model tag/);

    expect(assertSafePath('checkpoints/run-1.jsonl', 'checkpoint')).toBe('checkpoints/run-1.jsonl');
    expect(() => assertSafePath('', 'input')).toThrow(/Invalid input path/);
    expect(() => assertSafePath('-rf', 'input')).toThrow(/Invalid input path/);
    expect(() => assertSafePath('bad\x00path.jsonl', 'input')).toThrow(/Invalid input path/);
    expect(() => assertSafePath('bad\x1b[31mpath.jsonl', 'output')).toThrow(/Invalid output path/);
    expect(() => assertSafePath('bad\x7fpath.jsonl', 'script')).toThrow(/Invalid script path/);
  });

  it('parses colab usage, session tables, failure classes, and scrubs all credential shapes', () => {
    expect(
      parseColabUsage('Current balance: 184.50 compute units\nUsage rate: 1.54/hr\nActive assignments: 2\n'),
    ).toEqual({
      balanceCu: 184.5,
      rateCuPerHr: 1.54,
      activeAssignments: 2,
    });
    expect(parseColabUsage('empty')).toEqual({
      balanceCu: null,
      rateCuPerHr: null,
      activeAssignments: null,
    });

    const table = [
      '[colab] Notice: CLI 0.8.1',
      'NAME           HARDWARE   SHAPE      STATUS',
      '--------------------------------------------',
      'cw-w1          T4         Standard   IDLE',
      'cw-w2 | L4 | Standard | RUNNING',
    ].join('\n');
    const parsed = parseColabSessions(table);
    expect(parsed).toHaveLength(2);
    expect(parsed[0]).toEqual({ name: 'cw-w1', hardware: 'T4', shape: 'Standard', status: 'IDLE' });
    expect(parsed[1]).toEqual({ name: 'cw-w2', hardware: 'L4', shape: 'Standard', status: 'RUNNING' });
    expect(sessionExistsInOutput(table, 'cw-w1')).toBe(true);
    expect(sessionExistsInOutput(table, 'missing')).toBe(false);

    expect(isCapacityError('HTTP 503 Service Unavailable', '')).toBe(true);
    expect(isCapacityError('HTTP 412 Precondition Failed', '')).toBe(true);
    expect(isAuthError('HTTP 401 Unauthenticated', '')).toBe(true);
    expect(classifyCliFailure('HTTP 401 unauthorized', '').code).toBe('AUTH_FAILED');
    expect(classifyCliFailure('HTTP 412 too many sessions', '').code).toBe('POOL_CEILING_REACHED');
    expect(classifyCliFailure('503 capacity exhausted', '').code).toBe('CAPACITY_UNAVAILABLE');
    expect(classifyCliFailure('insufficient compute units', '').code).toBe('INSUFFICIENT_BALANCE');
    expect(classifyCliFailure('request timed out', '').code).toBe('TIMEOUT');
    expect(classifyCliFailure('HTTP 502 bad gateway', '').retryable).toBe(true);

    const dirty = [
      'url=https://gpu.colab.google/x?colab-runtime-proxy-token=tok_secret_123&a=1',
      'access_token=ya29.secret_oauth',
      'refresh_token=1//0gRefreshSecretToken1234567890',
      'raw_ya29=ya29.a0ARrdaM_secret_oauth_token_value',
      'raw_ref=1//04RawGoogleRefreshToken987654',
      'HF_TOKEN=hf_env_secret_value_1234567890',
      'Authorization: Bearer abc.def.ghi',
      'key=AIzaSyDummySecretKey1234567890abcd',
      'hf=hf_abcdefghijklmnop1234567890',
      'gh=ghp_1234567890abcdefghij1234567890',
      'github_pat=github_pat_1234567890abcdefghij1234567890',
      'npm=npm_1234567890abcdefghij1234567890',
      'jwt=eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.SflKxwRJSMeKKF2QT4fwpMeJf36POk6yJV_adQssw5c',
    ].join('\n');
    const clean = scrubColabSecrets(dirty);
    expect(clean).not.toContain('tok_secret_123');
    expect(clean).not.toContain('ya29.secret_oauth');
    expect(clean).not.toContain('0gRefreshSecretToken');
    expect(clean).not.toContain('a0ARrdaM_secret_oauth_token_value');
    expect(clean).not.toContain('04RawGoogleRefreshToken');
    expect(clean).not.toContain('hf_env_secret_value');
    expect(clean).not.toContain('abc.def.ghi');
    expect(clean).not.toContain('DummySecretKey');
    expect(clean).not.toContain('hf_abcdefgh');
    expect(clean).not.toContain('ghp_123456');
    expect(clean).not.toContain('github_pat_123456');
    expect(clean).not.toContain('npm_123456');
    expect(clean).not.toContain('SflKxwRJSMeKKF2QT4fwpMeJf36POk6yJV');

    // Verify exact redaction tokens & case-insensitivity in single-pass combined regex
    expect(scrubColabSecrets('COLAB-RUNTIME-PROXY-TOKEN=sec123')).toBe('colab-runtime-proxy-token=[REDACTED]');
    expect(scrubColabSecrets('ACCESS_TOKEN=sec123')).toBe('access_token=[REDACTED]');
    expect(scrubColabSecrets('REFRESH_TOKEN=sec123')).toBe('refresh_token=[REDACTED]');
    expect(scrubColabSecrets('HF_TOKEN=sec123')).toBe('HF_TOKEN=[REDACTED]');
    expect(scrubColabSecrets('bearer tok.123')).toBe('Bearer [REDACTED]');
    expect(scrubColabSecrets('ya29.abc_123')).toBe('ya29.[REDACTED]');
    expect(scrubColabSecrets('1//0gAbCdEfGhIjKlMn')).toBe('1//[REDACTED]');
    expect(scrubColabSecrets('AIzaSyDummySecretKey1234567890abcd')).toBe('AIza[REDACTED]');
    expect(scrubColabSecrets('hf_abcdefghijklmnop1234567890')).toBe('hf_[REDACTED]');
    expect(scrubColabSecrets('gho_1234567890abcdefghij1234567890')).toBe('gh_[REDACTED]');
    expect(scrubColabSecrets('github_pat_1234567890abcdefghij1234567890')).toBe('github_pat_[REDACTED]');
    expect(scrubColabSecrets('npm_1234567890abcdefghij1234567890')).toBe('npm_[REDACTED]');
    expect(
      scrubColabSecrets('eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.SflKxwRJSMeKKF2QT4fwpMeJf36POk6yJV_adQssw5c'),
    ).toBe('[JWT_REDACTED]');
    expect(scrubColabSecrets('plain safe text')).toBe('plain safe text');
  });
});

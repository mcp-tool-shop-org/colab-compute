// SPDX-License-Identifier: MIT

/**
 * Zero-shell-interpolation transport for `google-colab-cli` across Linux, macOS, and Windows WSL.
 */

import { spawn } from 'node:child_process';
import { ColabComputeError, scrubColabSecrets } from './secrets.js';
import type {
  ColabErrorCode,
  ColabExecOptions,
  ColabExecResult,
  ColabExecutor,
  ColabSessionInfo,
  ColabUsageInfo,
} from './types.js';

interface SpawnOutcome extends ColabExecResult {
  enoent?: boolean;
}

const DEFAULT_MAX_BUFFER_BYTES = 32 * 1024 * 1024; // 32 MiB

function spawnRaw(
  cmd: string,
  args: readonly string[],
  opts: ColabExecOptions = {},
): Promise<SpawnOutcome> {
  const timeoutMs = opts.timeoutMs ?? 30_000;
  const maxBufferBytes = opts.maxBufferBytes ?? DEFAULT_MAX_BUFFER_BYTES;

  if (opts.signal?.aborted) {
    return Promise.reject(new ColabComputeError('ABORTED', 'Colab CLI call aborted before start.'));
  }

  return new Promise((resolve, reject) => {
    const child = spawn(cmd, [...args], {
      stdio: ['pipe', 'pipe', 'pipe'],
      shell: false,
      windowsHide: true,
    });

    let stdout = '';
    let stderr = '';
    let totalBytes = 0;
    let settled = false;
    let stdinError: NodeJS.ErrnoException | null = null;

    const cleanup = (): void => {
      clearTimeout(timer);
      opts.signal?.removeEventListener('abort', onAbort);
    };

    const killChild = (): void => {
      try {
        child.kill('SIGKILL');
      } catch {
        // Ignore already-exited child errors
      }
    };

    const checkBufferLimit = (chunk: string): boolean => {
      totalBytes += Buffer.byteLength(chunk, 'utf8');
      if (totalBytes > maxBufferBytes) {
        if (!settled) {
          settled = true;
          cleanup();
          killChild();
          reject(
            new ColabComputeError(
              'EXEC_FAILED',
              `Colab CLI output exceeded maxBufferBytes (${maxBufferBytes} bytes).`,
              'Write large payloads to a file inside the VM and transfer with downloadFile(), or raise maxBufferBytes.',
            ),
          );
        }
        return false;
      }
      return true;
    };

    const onAbort = (): void => {
      if (settled) return;
      settled = true;
      cleanup();
      killChild();
      reject(new ColabComputeError('ABORTED', 'Colab CLI command aborted by caller.'));
    };

    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      cleanup();
      killChild();
      reject(
        new ColabComputeError(
          'TIMEOUT',
          `Colab CLI command timed out after ${timeoutMs}ms.`,
          'Increase timeoutMs or verify network connectivity to Google Colab.',
          true,
        ),
      );
    }, timeoutMs);
    timer.unref?.();

    opts.signal?.addEventListener('abort', onAbort, { once: true });

    child.stdin.on('error', (err: NodeJS.ErrnoException) => {
      if (err.code === 'EPIPE' || err.code === 'ERR_STREAM_DESTROYED' || err.code === 'EOF') {
        stdinError = err;
        return;
      }
      if (settled) return;
      settled = true;
      cleanup();
      killChild();
      reject(
        new ColabComputeError(
          'EXEC_FAILED',
          `Failed writing stdin to colab CLI: ${err.message}`,
          'Retry or verify the Colab session is still responsive.',
          true,
        ),
      );
    });

    child.stdout.setEncoding('utf8');
    child.stderr.setEncoding('utf8');
    child.stdout.on('data', (chunk: string) => {
      if (checkBufferLimit(chunk)) stdout += chunk;
    });
    child.stderr.on('data', (chunk: string) => {
      if (checkBufferLimit(chunk)) stderr += chunk;
    });

    child.on('error', (err: NodeJS.ErrnoException) => {
      if (settled) return;
      settled = true;
      cleanup();
      if (err.code === 'ENOENT') {
        resolve({ code: 127, stdout: '', stderr: err.message, enoent: true });
        return;
      }
      reject(
        new ColabComputeError(
          'CLI_NOT_FOUND',
          `Failed to execute colab CLI: ${err.message}`,
          'Install google-colab-cli via: uv tool install google-colab-cli',
        ),
      );
    });

    child.on('close', (code) => {
      if (settled) return;
      settled = true;
      cleanup();
      const exitCode = code ?? 1;
      if (stdinError && exitCode === 0) {
        reject(
          new ColabComputeError(
            'EXEC_FAILED',
            `Colab CLI closed stdin before consuming payload (${stdinError.code ?? stdinError.message}).`,
            'Retry or verify the Colab session is still responsive.',
            true,
          ),
        );
        return;
      }
      resolve({
        code: exitCode,
        stdout,
        stderr: scrubColabSecrets(stderr),
      });
    });

    if (opts.stdin !== undefined) {
      child.stdin.write(opts.stdin, 'utf8');
    }
    child.stdin.end();
  });
}

/**
 * Creates the default cross-platform `google-colab-cli` executor:
 * 1. Explicit `colabBin` or `COLAB_COMPUTE_BIN` override.
 * 2. Direct `colab` on PATH (Linux/macOS or Windows shim).
 * 3. On Windows, falls back to WSL using safe positional `$@` argument forwarding (`exec colab "$@"`).
 */
export function createDefaultColabExecutor(colabBin?: string): ColabExecutor {
  return async (args, opts = {}) => {
    const explicit = colabBin?.trim() || process.env.COLAB_COMPUTE_BIN?.trim();
    if (explicit) {
      const res = await spawnRaw(explicit, args, opts);
      if (res.enoent) {
        throw new ColabComputeError(
          'CLI_NOT_FOUND',
          `Configured colab binary "${explicit}" was not found.`,
          'Check COLAB_COMPUTE_BIN or install via: uv tool install google-colab-cli',
        );
      }
      return { code: res.code, stdout: res.stdout, stderr: res.stderr };
    }

    const direct = await spawnRaw('colab', args, opts);
    if (!direct.enoent) {
      return { code: direct.code, stdout: direct.stdout, stderr: direct.stderr };
    }

    if (process.platform === 'win32') {
      const wsl = await spawnRaw(
        'wsl',
        ['-e', 'bash', '-lc', 'exec colab "$@"', '--', ...args],
        opts,
      );
      if (!wsl.enoent) {
        return { code: wsl.code, stdout: wsl.stdout, stderr: wsl.stderr };
      }
    }

    throw new ColabComputeError(
      'CLI_NOT_FOUND',
      'google-colab-cli (`colab`) not found on PATH (or WSL).',
      'Install via: uv tool install google-colab-cli (Linux/macOS/WSL) and run `colab auth`.',
    );
  };
}

/**
 * Parses `colab usage` output into structured balance, active rate, and assignment count.
 */
export function parseColabUsage(output: string): ColabUsageInfo {
  const balMatch = output.match(/balance:\s*([\d.]+)/i);
  const rateMatch = output.match(/rate:\s*([\d.]+)\s*\/\s*h/i);
  const assignMatch = output.match(/assignments:\s*(\d+)/i);

  const parseFloatSafe = (m: RegExpMatchArray | null): number | null => {
    if (!m?.[1]) return null;
    const n = Number.parseFloat(m[1]);
    return Number.isFinite(n) ? n : null;
  };

  const parsedAssign = assignMatch?.[1] ? Number.parseInt(assignMatch[1], 10) : null;
  return {
    balanceCu: parseFloatSafe(balMatch),
    rateCuPerHr: parseFloatSafe(rateMatch),
    activeAssignments: parsedAssign !== null && Number.isFinite(parsedAssign) ? parsedAssign : null,
  };
}

/**
 * Parses `colab sessions` tabular output into structured session records.
 * Tolerates CLI banners, divider lines, and empty "No active sessions" notices.
 */
export function parseColabSessions(output: string): ColabSessionInfo[] {
  const sessions: ColabSessionInfo[] = [];
  const lines = output.split(/\r?\n/);

  for (const rawLine of lines) {
    const line = rawLine.trim();
    if (!line) continue;
    if (/^\[colab\]/i.test(line)) continue;
    if (/^no active sessions/i.test(line)) continue;
    if (/^[-=|+ ]+$/.test(line)) continue;

    // Split either pipe-delimited or multi-space tabular columns
    const cols = line.includes('|')
      ? line
          .split('|')
          .map((c) => c.trim())
          .filter((c) => c.length > 0)
      : line.split(/\s{2,}/).map((c) => c.trim());

    if (cols.length < 2) continue;
    const first = cols[0] ?? '';
    if (/^(name|session|id)$/i.test(first)) continue;
    if (!/^[A-Za-z0-9][A-Za-z0-9._-]{0,47}$/.test(first)) continue;

    sessions.push({
      name: first,
      hardware: cols[1] ?? 'unknown',
      shape: cols[2] ?? 'Standard',
      status: cols[3] ?? 'UNKNOWN',
    });
  }
  return sessions;
}

export function sessionExistsInOutput(output: string, sessionName: string): boolean {
  const parsed = parseColabSessions(output);
  if (parsed.some((s) => s.name === sessionName)) return true;
  const escaped = sessionName.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  return new RegExp(`(?:^|\\s|\\|)${escaped}(?:\\s|\\||$)`, 'm').test(output);
}

export function isCapacityError(stderr: string, stdout: string): boolean {
  const combined = `${stderr}\n${stdout}`;
  return /\b(?:503|412)\b|capacity|unavailable|exhausted|precondition failed|cannot assign|no backend|too many sessions|pool ceiling/i.test(
    combined,
  );
}

export function isAuthError(stderr: string, stdout: string): boolean {
  const combined = `${stderr}\n${stdout}`;
  return /\b(?:401|403)\b|unauthenticated|unauthorized|oauth|credentials|run `colab auth`|colab login|invalid_grant/i.test(
    combined,
  );
}

export function classifyCliFailure(
  stderr: string,
  stdout: string,
  fallback: ColabErrorCode = 'EXEC_FAILED',
): { code: ColabErrorCode; retryable: boolean; hint: string } {
  const combined = `${stderr}\n${stdout}`;
  if (isAuthError(stderr, stdout)) {
    return {
      code: 'AUTH_FAILED',
      retryable: false,
      hint: 'Authenticate Google Colab CLI (`colab auth` or `colab login`) and retry.',
    };
  }
  if (/insufficient|compute units|balance|out of quota/i.test(combined)) {
    return {
      code: 'INSUFFICIENT_BALANCE',
      retryable: false,
      hint: 'Check Colab Compute Unit balance via `colab usage`.',
    };
  }
  if (/\b412\b|too many sessions|precondition failed|pool ceiling/i.test(combined)) {
    return {
      code: 'POOL_CEILING_REACHED',
      retryable: true,
      hint: 'Account concurrency limit reached for this card tier (e.g. 2x T4). Close idle sessions or reduce workers.',
    };
  }
  if (isCapacityError(stderr, stdout)) {
    return {
      code: 'CAPACITY_UNAVAILABLE',
      retryable: true,
      hint: 'Selected GPU tier is temporarily out of stock; try T4 or pass a fallback chain like L4,T4.',
    };
  }
  if (/timeout|timed out/i.test(combined)) {
    return {
      code: 'TIMEOUT',
      retryable: true,
      hint: 'Colab command timed out; retry or increase timeoutMs.',
    };
  }
  if (/\b(?:500|502|504|429)\b|connection reset|econnreset|socket hang up/i.test(combined)) {
    return {
      code: fallback,
      retryable: true,
      hint: 'Transient Google Colab backend error; safe to retry.',
    };
  }
  return {
    code: fallback,
    retryable: false,
    hint: 'Inspect scrubbed Colab CLI stderr for root cause.',
  };
}

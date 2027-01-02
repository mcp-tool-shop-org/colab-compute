// SPDX-License-Identifier: MIT

/**
 * Managed Google Colab VM session lifecycle, capacity fallback, 3-stop-reason budget tracking,
 * base64-sentinel Python execution, safe file transfer, and guaranteed orphan-VM teardown.
 */

import { randomBytes } from 'node:crypto';
import {
  COLAB_CARDS,
  DEFAULT_CARD,
  assertSafePath,
  buildNewSessionArgs,
  isValidCard,
  resolveCardShape,
  validateSessionName,
} from './cards.js';
import {
  classifyCliFailure,
  createDefaultColabExecutor,
  isAuthError,
  isCapacityError,
  parseColabSessions,
  parseColabUsage,
  sessionExistsInOutput,
} from './cli-transport.js';
import { ColabComputeError, scrubColabSecrets } from './secrets.js';
import type {
  CardShape,
  ColabCard,
  ColabErrorCode,
  ColabExecOptions,
  ColabExecResult,
  ColabExecutor,
  ColabSessionInfo,
  ColabSessionManagerOptions,
  ColabUsageInfo,
  ColabVmSpecs,
  ManagedSession,
  ProcessCleanupHooksOptions,
  ProvisionOptions,
  SessionPreflightSnapshot,
} from './types.js';

const DEFAULT_MIN_BALANCE_CU = 1.0;

function createClassifiedCliError(
  res: Pick<ColabExecResult, 'stderr' | 'stdout'> | null | undefined,
  message: string,
  fallback: ColabErrorCode = 'EXEC_FAILED',
): ColabComputeError {
  const info = classifyCliFailure(res?.stderr ?? '', res?.stdout ?? '', fallback);
  return new ColabComputeError(info.code, message, info.hint, info.retryable);
}

function assertCliOk(
  res: ColabExecResult,
  label: string,
  fallback: ColabErrorCode = 'EXEC_FAILED',
): void {
  if (res.code !== 0) {
    throw createClassifiedCliError(
      res,
      `${label} (${res.code}): ${res.stderr || res.stdout}`,
      fallback,
    );
  }
}

function inferCardFromHardware(hardware: string): ColabCard {
  const upper = hardware.toUpperCase();
  if (/A100[-_ ]80GB/.test(upper)) return 'A100_80GB';
  for (const token of ['G4', 'A100_80GB', 'A100', 'L4', 'T4', 'V6E1', 'V5E1', 'H100', 'CPU'] as const) {
    if (upper.includes(token) && isValidCard(token)) {
      return token;
    }
  }
  if (upper.includes('RTX PRO 6000')) return 'G4';
  return DEFAULT_CARD;
}

export class ColabSessionManager {
  private readonly executor: ColabExecutor;
  private readonly minBalanceCu: number;
  private readonly maxRateCuPerHr: number | null;
  private readonly capCu: number | null;
  private readonly wallMs: number | null;
  private readonly autoStart: boolean;
  private readonly stopOnExit: boolean;
  private readonly now: () => number;

  private readonly sessions = new Map<string, ManagedSession>();
  private completedCuBurn = 0;
  private firstSessionStartedAtMs: number | null = null;
  private lastUsage: ColabUsageInfo = {
    balanceCu: null,
    rateCuPerHr: null,
    activeAssignments: null,
  };
  private cleanupInstalled = false;

  constructor(options: ColabSessionManagerOptions = {}) {
    this.executor = options.executor ?? createDefaultColabExecutor(options.colabBin);
    this.minBalanceCu = options.minBalanceCu ?? DEFAULT_MIN_BALANCE_CU;
    this.maxRateCuPerHr = options.maxRateCuPerHr ?? null;
    this.capCu = options.capCu ?? null;
    this.wallMs = options.wallMs ?? null;
    this.autoStart = options.autoStart ?? true;
    this.stopOnExit = options.stopOnExit ?? true;
    this.now = options.now ?? (() => Date.now());
  }

  getLastUsage(): ColabUsageInfo {
    return { ...this.lastUsage };
  }

  getManagedSessions(): ManagedSession[] {
    return [...this.sessions.values()];
  }

  getOwnedSessions(): ManagedSession[] {
    return [...this.sessions.values()].filter((s) => s.ownedByProcess);
  }

  getEstimatedCuSpent(): number {
    const nowMs = this.now();
    let activeBurn = 0;
    for (const s of this.sessions.values()) {
      if (!s.ownedByProcess) continue;
      const elapsedHrs = Math.max(0, nowMs - s.startedAtMs) / 3_600_000;
      activeBurn += elapsedHrs * s.estimatedRateCuPerHr;
    }
    return this.completedCuBurn + activeBurn;
  }

  getElapsedWallMs(): number {
    if (this.firstSessionStartedAtMs === null) return 0;
    return Math.max(0, this.now() - this.firstSessionStartedAtMs);
  }

  /**
   * Enforces the studio 3-stop-reason runtime gates (Cap and Wall).
   * Launch-time rate checks happen strictly in `preflightUsage()`, never mid-run.
   */
  assertWithinBudget(): void {
    if (this.capCu !== null && this.capCu > 0) {
      const spent = this.getEstimatedCuSpent();
      if (spent >= this.capCu) {
        throw new ColabComputeError(
          'CAP_EXCEEDED',
          `Estimated Compute Unit spend (${spent.toFixed(3)} CU) reached hard cap (${this.capCu.toFixed(3)} CU).`,
          'Stop sessions or raise capCu for a larger run.',
        );
      }
    }
    if (this.wallMs !== null && this.wallMs > 0 && this.firstSessionStartedAtMs !== null) {
      const elapsed = this.getElapsedWallMs();
      if (elapsed >= this.wallMs) {
        throw new ColabComputeError(
          'WALL_EXCEEDED',
          `Elapsed Colab wall time (${Math.round(elapsed / 1000)}s) reached wall limit (${Math.round(this.wallMs / 1000)}s).`,
          'Resume from checkpoint or raise wallMs.',
        );
      }
    }
  }

  async readUsage(timeoutMs = 15_000, signal?: AbortSignal): Promise<ColabUsageInfo> {
    const res = await this.executor(['usage'], { timeoutMs, signal });
    assertCliOk(res, 'colab usage failed');
    this.lastUsage = parseColabUsage(res.stdout);
    return this.getLastUsage();
  }

  async listSessions(timeoutMs = 15_000, signal?: AbortSignal): Promise<{
    raw: string;
    sessions: ColabSessionInfo[];
  }> {
    const res = await this.executor(['sessions'], { timeoutMs, signal });
    assertCliOk(res, 'colab sessions failed');
    return {
      raw: res.stdout,
      sessions: parseColabSessions(res.stdout),
    };
  }

  private assertUsageWithinLimits(usage: ColabUsageInfo): void {
    if (usage.balanceCu !== null && usage.balanceCu < this.minBalanceCu) {
      throw new ColabComputeError(
        'INSUFFICIENT_BALANCE',
        `Colab balance (${usage.balanceCu} CU) is below minBalanceCu (${this.minBalanceCu} CU).`,
        'Top up Colab Compute Units or lower minBalanceCu.',
      );
    }
    if (
      this.maxRateCuPerHr !== null &&
      usage.rateCuPerHr !== null &&
      usage.rateCuPerHr > this.maxRateCuPerHr
    ) {
      throw new ColabComputeError(
        'RATE_LIMIT_EXCEEDED',
        `Current Colab burn rate (${usage.rateCuPerHr} CU/hr) exceeds launch-time maxRateCuPerHr (${this.maxRateCuPerHr} CU/hr).`,
        'Close other active Colab sessions or raise maxRateCuPerHr.',
      );
    }
  }

  private async preflightBeforeProvision(
    timeoutMs: number,
    signal?: AbortSignal,
  ): Promise<ColabUsageInfo> {
    this.assertWithinBudget();
    const usage = await this.readUsage(Math.min(timeoutMs, 15_000), signal);
    this.assertUsageWithinLimits(usage);
    return usage;
  }

  /**
   * Pre-fetches shared session listing and (when any uncached session requires provisioning)
   * launch-time CU usage once, avoiding redundant N-way CLI calls during parallel shard startup.
   */
  async preflightBatch(
    sessionNames: readonly string[],
    timeoutMs = 15_000,
    signal?: AbortSignal,
  ): Promise<SessionPreflightSnapshot> {
    this.assertWithinBudget();
    const uncached = sessionNames.filter((name) => !this.sessions.has(validateSessionName(name)));
    if (uncached.length === 0) {
      return { raw: '', sessions: [] };
    }
    const listed = await this.listSessions(timeoutMs, signal);
    const needsProvision =
      this.autoStart && uncached.some((name) => !sessionExistsInOutput(listed.raw, name));
    if (!needsProvision) {
      return listed;
    }
    const usage = await this.readUsage(timeoutMs, signal);
    this.assertUsageWithinLimits(usage);
    return { ...listed, usage };
  }

  /**
   * Ensures a named session is running: attaches to an existing user session (without taking
   * ownership) OR provisions a new one walking `cardChain` on capacity/503/412 failures.
   */
  async ensureSession(options: ProvisionOptions): Promise<ManagedSession> {
    const safeName = validateSessionName(options.session);
    const cached = this.sessions.get(safeName);
    if (cached) {
      this.assertWithinBudget();
      return cached;
    }

    const timeoutMs = options.timeoutMs ?? 90_000;
    const { raw, sessions } = options.preflight
      ? options.preflight
      : await this.listSessions(Math.min(timeoutMs, 15_000), options.signal);

    if (sessionExistsInOutput(raw, safeName)) {
      const existing = sessions.find((s) => s.name === safeName);
      const card = existing ? inferCardFromHardware(existing.hardware) : (options.cardChain?.[0] ?? DEFAULT_CARD);
      const shape: CardShape =
        existing && /high/i.test(existing.shape)
          ? resolveCardShape(card, 'high-mem')
          : resolveCardShape(card, options.shape);
      const attached: ManagedSession = {
        name: safeName,
        card,
        shape,
        ownedByProcess: false,
        startedAtMs: this.now(),
        estimatedRateCuPerHr: COLAB_CARDS[card].minRateCuPerHr,
      };
      this.sessions.set(safeName, attached);
      return attached;
    }

    if (!this.autoStart) {
      const firstCard = options.cardChain?.[0] ?? DEFAULT_CARD;
      throw new ColabComputeError(
        'SESSION_NOT_FOUND',
        `Colab session "${safeName}" is not running and autoStart is disabled.`,
        `Start it manually with: colab new -s ${safeName} --gpu ${firstCard}`,
      );
    }

    return this.provisionOwnedSession(safeName, options);
  }

  private async provisionOwnedSession(
    safeName: string,
    options: ProvisionOptions,
  ): Promise<ManagedSession> {
    const timeoutMs = options.timeoutMs ?? 90_000;
    if (options.preflight?.usage) {
      this.assertWithinBudget();
      this.assertUsageWithinLimits(options.preflight.usage);
    } else {
      await this.preflightBeforeProvision(timeoutMs, options.signal);
    }

    const chain = options.cardChain && options.cardChain.length > 0 ? options.cardChain : [DEFAULT_CARD];
    let lastFail: ColabExecResult | null = null;

    for (let i = 0; i < chain.length; i++) {
      const card = chain[i]!;
      const { args, resolvedShape } = buildNewSessionArgs(safeName, card, options.shape);
      const res = await this.executor(args, { timeoutMs, signal: options.signal });

      if (res.code === 0) {
        const startedAtMs = this.now();
        if (this.firstSessionStartedAtMs === null) {
          this.firstSessionStartedAtMs = startedAtMs;
        }
        const managed: ManagedSession = {
          name: safeName,
          card,
          shape: resolvedShape,
          ownedByProcess: true,
          startedAtMs,
          estimatedRateCuPerHr: COLAB_CARDS[card].minRateCuPerHr,
        };
        this.sessions.set(safeName, managed);
        return managed;
      }

      lastFail = res;
      if (isAuthError(res.stderr, res.stdout)) {
        throw new ColabComputeError(
          'AUTH_FAILED',
          `colab new (${card}) auth failed (${res.code}): ${res.stderr || res.stdout}`,
          'Run `colab auth` to refresh Google Colab OAuth credentials.',
        );
      }

      const canFallback = i < chain.length - 1 && isCapacityError(res.stderr, res.stdout);
      if (!canFallback) {
        assertCliOk(res, `colab new (${card}) failed`, 'SESSION_PROVISION_FAILED');
      }
    }

    throw createClassifiedCliError(
      lastFail,
      `Failed to provision Colab session "${safeName}" across [${chain.join(', ')}]: ${lastFail?.stderr || lastFail?.stdout || 'no capacity'}`,
      'CAPACITY_UNAVAILABLE',
    );
  }

  /**
   * Runs raw Python code inside a running Colab session via stdin (`colab exec -s <name>`).
   */
  async execPython(
    sessionName: string,
    pythonSource: string,
    opts: Omit<ColabExecOptions, 'stdin'> = {},
  ): Promise<ColabExecResult> {
    const safeName = validateSessionName(sessionName);
    this.assertWithinBudget();

    const res = await this.executor(['exec', '-s', safeName], {
      stdin: pythonSource,
      timeoutMs: opts.timeoutMs ?? 60_000,
      signal: opts.signal,
    });
    assertCliOk(res, `colab exec (${safeName}) exited`);
    return res;
  }

  /**
   * Runs Python code with a base64-encoded JSON payload and a unique per-call random sentinel
   * nonce — zero shell interpolation, immune to CLI banners and spoofed model text.
   *
   * Inside `pythonBody`, two globals are pre-bound:
   * - `PAYLOAD`: decoded JSON value from `payload`
   * - `emit(obj)`: prints `obj` as JSON framed by the unique per-call sentinel
   */
  async execPythonJson<T = unknown>(
    sessionName: string,
    pythonBody: string,
    payload: unknown = null,
    opts: Omit<ColabExecOptions, 'stdin'> = {},
  ): Promise<T> {
    const nonce = randomBytes(8).toString('hex');
    const startSentinel = `__CC_START_${nonce}__`;
    const endSentinel = `__CC_END_${nonce}__`;
    const payloadB64 = Buffer.from(JSON.stringify(payload ?? null), 'utf8').toString('base64');

    const wrapped = [
      'import base64, json',
      `PAYLOAD = json.loads(base64.b64decode("${payloadB64}").decode("utf-8"))`,
      'def emit(obj):',
      `    print("${startSentinel}" + json.dumps(obj, ensure_ascii=False) + "${endSentinel}", flush=True)`,
      pythonBody,
    ].join('\n');

    const res = await this.execPython(sessionName, wrapped, opts);
    const startIdx = res.stdout.lastIndexOf(startSentinel);
    if (startIdx === -1) {
      throw new ColabComputeError(
        'PROTOCOL_ERROR',
        `Missing JSON start sentinel in Colab output (${sessionName}).`,
        scrubColabSecrets(res.stdout.slice(-300)),
        true,
      );
    }
    const bodyStart = startIdx + startSentinel.length;
    const endIdx = res.stdout.indexOf(endSentinel, bodyStart);
    if (endIdx === -1) {
      throw new ColabComputeError(
        'PROTOCOL_ERROR',
        `Missing JSON end sentinel in Colab output (${sessionName}).`,
        scrubColabSecrets(res.stdout.slice(bodyStart, bodyStart + 300)),
        true,
      );
    }
    const rawJson = res.stdout.slice(bodyStart, endIdx).trim();
    try {
      return JSON.parse(rawJson) as T;
    } catch (err) {
      throw new ColabComputeError(
        'PROTOCOL_ERROR',
        `Malformed JSON inside Colab sentinel envelope: ${err instanceof Error ? err.message : String(err)}`,
        scrubColabSecrets(rawJson.slice(0, 200)),
      );
    }
  }

  /**
   * Probes live GPU, VRAM, compute capability, CPU, RAM, and Ollama availability inside a VM.
   */
  async probeVmSpecs(sessionName: string, timeoutMs = 20_000, signal?: AbortSignal): Promise<ColabVmSpecs> {
    const py = [
      'import os, platform, shutil, subprocess',
      'gpu_name = None; vram_total = None; vram_free = None; cc = None',
      'if shutil.which("nvidia-smi"):',
      '    r = subprocess.run(["nvidia-smi", "--query-gpu=name,memory.total,memory.free,compute_cap", "--format=csv,noheader,nounits"], capture_output=True, text=True, check=False)',
      '    if r.returncode == 0 and r.stdout.strip():',
      '        parts = [p.strip() for p in r.stdout.strip().splitlines()[0].split(",")]',
      '        if len(parts) >= 4:',
      '            gpu_name = parts[0]',
      '            vram_total = int(float(parts[1]))',
      '            vram_free = int(float(parts[2]))',
      '            cc = parts[3]',
      'ram_mib = None',
      'try:',
      '    with open("/proc/meminfo", "r", encoding="utf-8") as f:',
      '        for line in f:',
      '            if line.startswith("MemTotal:"):',
      '                ram_mib = int(line.split()[1]) // 1024',
      '                break',
      'except Exception:',
      '    pass',
      'emit({',
      '    "gpuName": gpu_name,',
      '    "vramTotalMib": vram_total,',
      '    "vramFreeMib": vram_free,',
      '    "computeCap": cc,',
      '    "cpuCount": os.cpu_count() or 1,',
      '    "ramTotalMib": ram_mib,',
      '    "pythonVersion": platform.python_version(),',
      '    "hasOllama": shutil.which("ollama") is not None,',
      '})',
    ].join('\n');

    return this.execPythonJson<ColabVmSpecs>(sessionName, py, null, { timeoutMs, signal });
  }

  async uploadFile(
    sessionName: string,
    localPath: string,
    remotePath: string,
    timeoutMs = 120_000,
    signal?: AbortSignal,
  ): Promise<void> {
    const safeName = validateSessionName(sessionName);
    const safeLocal = assertSafePath(localPath, 'local upload');
    const safeRemote = assertSafePath(remotePath, 'remote upload');
    this.assertWithinBudget();

    const res = await this.executor(['upload', '-s', safeName, safeLocal, safeRemote], {
      timeoutMs,
      signal,
    });
    assertCliOk(res, 'colab upload failed');
  }

  async downloadFile(
    sessionName: string,
    remotePath: string,
    localPath: string,
    timeoutMs = 120_000,
    signal?: AbortSignal,
  ): Promise<void> {
    const safeName = validateSessionName(sessionName);
    const safeRemote = assertSafePath(remotePath, 'remote download');
    const safeLocal = assertSafePath(localPath, 'local download');

    const res = await this.executor(['download', '-s', safeName, safeRemote, safeLocal], {
      timeoutMs,
      signal,
    });
    assertCliOk(res, 'colab download failed');
  }

  /**
   * Stops a specific session. By default only stops sessions owned by this process unless
   * `force = true` is explicitly specified (e.g., CLI `colab-compute stop --session <name>`).
   * Keeps failed or timed-out sessions tracked so `stopAllOwned` retries teardown and
   * CU burn tracking remains accurate until the VM actually stops.
   */
  async stopSession(
    sessionName: string,
    opts: { force?: boolean; timeoutMs?: number } = {},
  ): Promise<boolean> {
    const safeName = validateSessionName(sessionName);
    const managed = this.sessions.get(safeName);

    if (!opts.force && (!managed || !managed.ownedByProcess || !this.stopOnExit)) {
      return false;
    }

    let stopped: boolean;
    try {
      const res = await this.executor(['stop', '-s', safeName], {
        timeoutMs: opts.timeoutMs ?? 15_000,
      });
      stopped = res.code === 0;
    } catch {
      return false;
    }

    if (!stopped) {
      return false;
    }

    const current = this.sessions.get(safeName);
    if (current) {
      if (current.ownedByProcess) {
        const elapsedHrs = Math.max(0, this.now() - current.startedAtMs) / 3_600_000;
        this.completedCuBurn += elapsedHrs * current.estimatedRateCuPerHr;
      }
      this.sessions.delete(safeName);
    }

    return true;
  }

  /**
   * Stops every session allocated by this process in parallel.
   * Never stops user pre-existing sessions that were merely attached to.
   */
  async stopAllOwned(timeoutMs = 15_000): Promise<{ attempted: number; stopped: number; allStopped: boolean }> {
    const owned = this.getOwnedSessions();
    if (owned.length === 0) {
      return { attempted: 0, stopped: 0, allStopped: true };
    }
    const results = await Promise.all(
      owned.map((s) => this.stopSession(s.name, { force: false, timeoutMs })),
    );
    const stopped = results.filter(Boolean).length;
    return {
      attempted: owned.length,
      stopped,
      allStopped: stopped === owned.length,
    };
  }

  /**
   * Installs process-level `SIGINT` / `SIGTERM` cleanup handlers so Ctrl-C or host shutdown
   * aborts active work, stops all process-owned Colab GPU VMs, and exits cleanly.
   */
  installProcessCleanupHooks(options: ProcessCleanupHooksOptions = {}): () => void {
    if (this.cleanupInstalled) return () => undefined;
    this.cleanupInstalled = true;

    const target = options.processRef ?? process;
    const stopTimeoutMs = options.stopTimeoutMs ?? 10_000;
    const exitFn = options.exit ?? ((code: number) => process.exit(code));
    let triggered = false;

    const handleSignal = (sig: NodeJS.Signals): void => {
      if (triggered) return;
      triggered = true;
      this.cleanupInstalled = false;
      target.removeListener('SIGINT', onSigint);
      target.removeListener('SIGTERM', onSigterm);
      try {
        options.onSignal?.(sig);
      } catch {
        // Never let abort callback errors skip VM teardown
      }
      const exitCode = sig === 'SIGINT' ? 130 : 143;
      void this.stopAllOwned(stopTimeoutMs)
        .catch(() => undefined)
        .finally(() => {
          exitFn(exitCode);
        });
    };

    const onSigint = (): void => handleSignal('SIGINT');
    const onSigterm = (): void => handleSignal('SIGTERM');

    target.once('SIGINT', onSigint);
    target.once('SIGTERM', onSigterm);

    return () => {
      this.cleanupInstalled = false;
      target.removeListener('SIGINT', onSigint);
      target.removeListener('SIGTERM', onSigterm);
    };
  }
}

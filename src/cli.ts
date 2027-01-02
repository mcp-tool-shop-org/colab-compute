#!/usr/bin/env node
// SPDX-License-Identifier: MIT

/**
 * Shipped `colab-compute` CLI binary — doctor, usage, cards, probe, chat, generate, embed, shard, stop.
 */

import { randomBytes } from 'node:crypto';
import { readFileSync, realpathSync } from 'node:fs';
import { mkdir, open, rename, unlink } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { COLAB_CARDS, assertSafePath, parseCardChain } from './cards.js';
import { ColabOllamaClient, DEFAULT_COLAB_OLLAMA_MODEL } from './ollama.js';
import { ColabComputeError, scrubColabSecrets } from './secrets.js';
import { ColabSessionManager } from './session-manager.js';
import { runShardedOllamaBatch, runShardedPythonBatch, type ShardedOllamaTask } from './shard-pool.js';
import type { CardShape, ColabCard, ColabExecutor, ShardItem, ShardRunSummary } from './types.js';

function readPackageVersion(): string {
  try {
    const pkgPath = join(dirname(fileURLToPath(import.meta.url)), '..', 'package.json');
    const pkg = JSON.parse(readFileSync(pkgPath, 'utf8')) as { version?: string };
    return pkg.version ?? '0.0.0';
  } catch {
    return '0.0.0';
  }
}

export interface CliIo {
  stdout: (text: string) => void;
  stderr: (text: string) => void;
  executor?: ColabExecutor;
}

const DEFAULT_IO: CliIo = {
  stdout: (text) => process.stdout.write(text),
  stderr: (text) => process.stderr.write(text),
};

interface ParsedArgs {
  command: string;
  flags: Map<string, string | boolean>;
  positionals: string[];
}

function parseArgv(argv: readonly string[]): ParsedArgs {
  const flags = new Map<string, string | boolean>();
  const positionals: string[] = [];

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]!;
    if (arg === '--') {
      positionals.push(...argv.slice(i + 1));
      break;
    }
    if (arg.startsWith('--')) {
      const eq = arg.indexOf('=');
      if (eq !== -1) {
        flags.set(arg.slice(2, eq), arg.slice(eq + 1));
      } else {
        const key = arg.slice(2);
        const next = argv[i + 1];
        if (next !== undefined && (!next.startsWith('-') || /^-(?:\d|\.\d)/.test(next))) {
          flags.set(key, next);
          i += 1;
        } else {
          flags.set(key, true);
        }
      }
    } else if (arg === '-h') {
      flags.set('help', true);
    } else if (arg === '-v' || arg === '-V') {
      flags.set('version', true);
    } else {
      positionals.push(arg);
    }
  }

  return {
    command: positionals[0] ?? '',
    flags,
    positionals: positionals.slice(1),
  };
}

function getStringFlag(flags: Map<string, string | boolean>, name: string): string | undefined {
  const val = flags.get(name);
  return typeof val === 'string' ? val : undefined;
}

function getNumberFlag(
  flags: Map<string, string | boolean>,
  name: string,
  opts: { min?: number; minExclusive?: number } = {},
): number | undefined {
  const raw = getStringFlag(flags, name);
  if (raw === undefined) return undefined;
  const n = Number.parseFloat(raw);
  if (!Number.isFinite(n)) {
    throw new ColabComputeError('INVALID_INPUT', `Flag --${name} must be a finite number (got "${raw}").`);
  }
  if (opts.min !== undefined && n < opts.min) {
    throw new ColabComputeError('INVALID_INPUT', `Flag --${name} must be >= ${opts.min} (got "${raw}").`);
  }
  if (opts.minExclusive !== undefined && n <= opts.minExclusive) {
    throw new ColabComputeError('INVALID_INPUT', `Flag --${name} must be > ${opts.minExclusive} (got "${raw}").`);
  }
  return n;
}

async function writeSecureOutputFile(filePath: string, content: string): Promise<void> {
  await mkdir(dirname(filePath), { recursive: true, mode: 0o700 });
  const tmpPath = `${filePath}.${process.pid}.${randomBytes(6).toString('hex')}.tmp`;
  let handle;
  try {
    handle = await open(tmpPath, 'wx', 0o600);
    await handle.writeFile(content, 'utf8');
    try {
      await handle.chmod(0o600);
    } catch {
      // Ignore non-POSIX chmod differences
    }
    await handle.close();
    handle = undefined;
    await rename(tmpPath, filePath);
  } catch (err) {
    if (handle) {
      await handle.close().catch(() => undefined);
    }
    await unlink(tmpPath).catch(() => undefined);
    throw err;
  }
}

function readSafeInputText(filePath: string, label: string): string {
  try {
    return readFileSync(filePath, 'utf8');
  } catch (err) {
    const detail = err instanceof Error ? err.message : String(err);
    throw new ColabComputeError(
      'INVALID_INPUT',
      `Failed to read ${label} file "${filePath}": ${detail}`,
      `Verify the ${label} file exists and is readable.`,
    );
  }
}

function readSafeJsonlObjects(filePath: string, label: string): Array<Record<string, unknown>> {
  const raw = readSafeInputText(filePath, label);
  const rows: Array<Record<string, unknown>> = [];
  const lines = raw.split(/\r?\n/);

  for (let i = 0; i < lines.length; i++) {
    const trimmed = lines[i]!.trim();
    if (trimmed.length === 0) continue;
    let parsed: unknown;
    try {
      parsed = JSON.parse(trimmed);
    } catch (err) {
      const detail = err instanceof Error ? err.message : String(err);
      throw new ColabComputeError(
        'INVALID_INPUT',
        `Malformed JSON in ${label} file "${filePath}" at line ${i + 1}: ${detail}`,
        'Ensure each non-empty line is a valid JSON object.',
      );
    }
    if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
      throw new ColabComputeError(
        'INVALID_INPUT',
        `Expected JSON object in ${label} file "${filePath}" at line ${i + 1}.`,
        'Ensure each non-empty line is a JSON object (e.g. {"id":"1","prompt":"..."}).',
      );
    }
    rows.push(parsed as Record<string, unknown>);
  }
  return rows;
}

async function runSingleOllamaCommand(params: {
  command: 'chat' | 'generate' | 'embed';
  parsed: ParsedArgs;
  manager: ColabSessionManager;
  session: string;
  gpuChain: readonly ColabCard[];
  shape: CardShape | undefined;
  model: string;
  asJson: boolean;
  io: CliIo;
}): Promise<number> {
  const { command, parsed, manager, session, gpuChain, shape, model, asJson, io } = params;
  const client = new ColabOllamaClient(manager, {
    session,
    cardChain: gpuChain,
    shape,
    defaultModel: model,
  });
  const ac = new AbortController();
  const uninstallHooks = manager.installProcessCleanupHooks({
    onSignal: (sig) => {
      ac.abort(new ColabComputeError('ABORTED', `CLI ${command} interrupted by ${sig}.`));
    },
  });
  try {
    if (command === 'chat') {
      const prompt = getStringFlag(parsed.flags, 'prompt') ?? parsed.positionals.join(' ');
      if (!prompt) {
        throw new ColabComputeError('INVALID_INPUT', 'chat requires --prompt "<text>".');
      }
      const system = getStringFlag(parsed.flags, 'system');
      const messages = [
        ...(system ? [{ role: 'system' as const, content: system }] : []),
        { role: 'user' as const, content: prompt },
      ];
      const res = await client.chat({ model, messages, signal: ac.signal });
      io.stdout(asJson ? `${JSON.stringify(res, null, 2)}\n` : `${res.content}\n`);
    } else if (command === 'generate') {
      const prompt = getStringFlag(parsed.flags, 'prompt') ?? parsed.positionals.join(' ');
      if (!prompt) {
        throw new ColabComputeError('INVALID_INPUT', 'generate requires --prompt "<text>".');
      }
      const system = getStringFlag(parsed.flags, 'system');
      const res = await client.generate({ model, prompt, system, signal: ac.signal });
      io.stdout(asJson ? `${JSON.stringify(res, null, 2)}\n` : `${res.response}\n`);
    } else {
      const inputText = getStringFlag(parsed.flags, 'input') ?? parsed.positionals.join(' ');
      if (!inputText) {
        throw new ColabComputeError('INVALID_INPUT', 'embed requires --input "<text>".');
      }
      const res = await client.embed({ model, input: inputText, signal: ac.signal });
      io.stdout(`${JSON.stringify(res, null, 2)}\n`);
    }
    return 0;
  } finally {
    uninstallHooks();
    await manager.stopAllOwned();
  }
}

async function runShardCommand(params: {
  parsed: ParsedArgs;
  manager: ColabSessionManager;
  session: string;
  gpuChain: readonly ColabCard[];
  shape: CardShape | undefined;
  model: string;
  io: CliIo;
}): Promise<number> {
  const { parsed, manager, session, gpuChain, shape, model, io } = params;
  const rawInputPath = getStringFlag(parsed.flags, 'input');
  if (!rawInputPath) {
    throw new ColabComputeError('INVALID_INPUT', 'shard requires --input <tasks.jsonl>.');
  }
  const inputPath = assertSafePath(rawInputPath, 'input');
  const mode = getStringFlag(parsed.flags, 'mode') ?? 'generate';
  if (mode !== 'generate' && mode !== 'chat' && mode !== 'embed' && mode !== 'python') {
    throw new ColabComputeError(
      'INVALID_INPUT',
      `Flag --mode must be generate, chat, embed, or python (got "${mode}").`,
    );
  }
  const workers = getNumberFlag(parsed.flags, 'workers', { minExclusive: 0 }) ?? 2;
  const dryRun = getBoolFlag(parsed.flags, 'dry-run');
  const resume = getBoolFlag(parsed.flags, 'resume');
  const rawCheckpoint = getStringFlag(parsed.flags, 'checkpoint');
  const checkpointPath = rawCheckpoint !== undefined ? assertSafePath(rawCheckpoint, 'checkpoint') : undefined;
  const rawOut = getStringFlag(parsed.flags, 'out');
  const outPath = rawOut !== undefined ? assertSafePath(rawOut, 'output') : undefined;
  const rows = readSafeJsonlObjects(inputPath, 'input');

  let summary: ShardRunSummary<unknown>;
  if (mode === 'python') {
    const rawScriptPath = getStringFlag(parsed.flags, 'script');
    if (!rawScriptPath) {
      throw new ColabComputeError('INVALID_INPUT', 'shard --mode python requires --script <worker.py>.');
    }
    const scriptPath = assertSafePath(rawScriptPath, 'script');
    const pythonBody = readSafeInputText(scriptPath, 'script');
    const items: ShardItem<unknown>[] = rows.map((row, idx) => ({
      id: typeof row.id === 'string' ? row.id : `item-${idx + 1}`,
      payload: row.payload !== undefined ? row.payload : row,
    }));
    summary = await runShardedPythonBatch(manager, items, pythonBody, {
      sessionPrefix: session,
      maxWorkers: workers,
      cardChain: gpuChain,
      shape,
      checkpointPath,
      resume,
      dryRun,
    });
  } else {
    const ollamaItems: ShardItem<ShardedOllamaTask>[] = rows.map((row, idx) => {
      const typed = row as {
        id?: string;
        prompt?: string;
        system?: string;
        messages?: Array<{ role: 'system' | 'user' | 'assistant'; content: string }>;
        input?: string | string[];
        model?: string;
      };
      const id = typeof typed.id === 'string' ? typed.id : `item-${idx + 1}`;
      const rowModel = typed.model ?? model;
      if (mode === 'chat') {
        const messages = typed.messages ?? [
          ...(typed.system ? [{ role: 'system' as const, content: typed.system }] : []),
          { role: 'user' as const, content: typed.prompt ?? '' },
        ];
        return { id, payload: { kind: 'chat', request: { model: rowModel, messages } } };
      }
      if (mode === 'embed') {
        return {
          id,
          payload: { kind: 'embed', request: { model: rowModel, input: typed.input ?? typed.prompt ?? '' } },
        };
      }
      return {
        id,
        payload: {
          kind: 'generate',
          request: { model: rowModel, prompt: typed.prompt ?? '', system: typed.system },
        },
      };
    });

    summary = await runShardedOllamaBatch(manager, ollamaItems, {
      sessionPrefix: session,
      maxWorkers: workers,
      cardChain: gpuChain,
      shape,
      checkpointPath,
      resume,
      dryRun,
      warmupModel: model,
    });
  }

  if (outPath) {
    await writeSecureOutputFile(
      outPath,
      summary.outcomes.map((o) => scrubColabSecrets(JSON.stringify(o))).join('\n') + '\n',
    );
  }
  io.stdout(`${JSON.stringify(summary, null, 2)}\n`);
  return summary.failed === 0 && summary.stopReason !== 'no-workers' ? 0 : 1;
}

function getBoolFlag(flags: Map<string, string | boolean>, name: string): boolean {
  const val = flags.get(name);
  if (val === true) return true;
  if (typeof val === 'string') return val.toLowerCase() === 'true' || val === '1';
  return false;
}

const HELP_TEXT = `colab-compute — Google Colab Compute Units CLI & 2x T4 Sharding Engine

Usage:
  colab-compute <command> [options]

Commands:
  doctor                  Verify google-colab-cli / WSL bridge, auth, CU balance & active sessions
  usage                   Print current Colab Compute Unit balance, rate, and active assignments
  cards                   Show verified Colab hardware specs, VRAM, FP16/BF16 support & pool limits
  probe                   Non-billing preflight probe for a GPU chain & Ollama model
  chat                    Run one Ollama /api/chat call inside a managed Colab GPU VM
  generate                Run one Ollama /api/generate call inside a managed Colab GPU VM
  embed                   Generate embeddings via Ollama /api/embed inside a Colab GPU VM
  shard                   Run a JSONL batch across 1..2 T4 (or multi-pool) Colab workers
  stop                    Stop a running Colab session (--session <name>)

Common options:
  --gpu <chain>           Card or priority chain: T4 (default) | auto (T4,L4) | L4,T4 | A100 | CPU
  --shape <shape>         standard (default) | high-mem (guarded automatically for L4/G4)
  --session <name>        Session name (default: colab-compute)
  --model <model>         Ollama model (default: qwen2.5:14b)
  --cap <cu>              Hard aggregate Compute Unit cap
  --wall-s <sec>          Hard wall-clock limit in seconds
  --min-balance <cu>      Minimum CU balance required before provisioning (default: 1.0)
  --max-rate <cu/hr>      Launch-time CU/hr ceiling
  --workers <n>           Worker count for shard (default: 2 on T4, auto-degrades on 412/503)
  --input <path.jsonl>    Input JSONL file for shard (each line: {"id":"...","prompt":"..."})
  --out <path.jsonl>      Output JSONL file for shard summary/results
  --checkpoint <path>     Checkpoint JSONL path for incremental save & --resume
  --resume                Skip item IDs already completed in --checkpoint
  --dry-run               Validate shard plan with zero Colab calls ($0.00)
  --json                  Machine-readable JSON output
  --help, -h              Show this help
  --version, -v           Show package version
`;

export async function runCli(argv: readonly string[], io: CliIo = DEFAULT_IO): Promise<number> {
  const parsed = parseArgv(argv);
  const asJson = getBoolFlag(parsed.flags, 'json');

  if (getBoolFlag(parsed.flags, 'version')) {
    io.stdout(`${readPackageVersion()}\n`);
    return 0;
  }
  if (getBoolFlag(parsed.flags, 'help') || !parsed.command) {
    io.stdout(HELP_TEXT);
    return 0;
  }

  try {
    if (parsed.command === 'cards') {
      const specs = Object.values(COLAB_CARDS);
      if (asJson) {
        io.stdout(`${JSON.stringify(specs, null, 2)}\n`);
      } else {
        io.stdout('CARD   CLASS  VRAM   DTYPE  POOL  SHAPES              MIN_CU/HR  MAX_OLLAMA_B\n');
        for (const s of specs) {
          io.stdout(
            `${s.card.padEnd(6)} ${s.cardClass.padEnd(6)} ${String(s.vramGb + 'GB').padEnd(6)} ${s.recommendedDtype.padEnd(6)} ${String(s.poolCeiling).padEnd(5)} ${s.allowedShapes.join(',').padEnd(19)} ${s.minRateCuPerHr.toFixed(2).padEnd(10)} ${s.recommendedMaxOllamaModelB}B\n`,
          );
        }
      }
      return 0;
    }

    const gpuChain = parseCardChain(getStringFlag(parsed.flags, 'gpu'));
    const shapeRaw = getStringFlag(parsed.flags, 'shape');
    if (shapeRaw !== undefined && shapeRaw !== 'standard' && shapeRaw !== 'high-mem') {
      throw new ColabComputeError(
        'INVALID_INPUT',
        `Flag --shape must be "standard" or "high-mem" (got "${shapeRaw}").`,
      );
    }
    const shape: CardShape | undefined = shapeRaw;
    const minBalanceCu = getNumberFlag(parsed.flags, 'min-balance', { min: 0 }) ?? 1.0;
    const maxRateCuPerHr = getNumberFlag(parsed.flags, 'max-rate', { minExclusive: 0 }) ?? null;
    const capCu = getNumberFlag(parsed.flags, 'cap', { minExclusive: 0 }) ?? null;
    const wallSec = getNumberFlag(parsed.flags, 'wall-s', { minExclusive: 0 });
    const wallMs = wallSec !== undefined ? wallSec * 1000 : null;
    const session = getStringFlag(parsed.flags, 'session') ?? 'colab-compute';
    const model = getStringFlag(parsed.flags, 'model') ?? DEFAULT_COLAB_OLLAMA_MODEL;

    const manager = new ColabSessionManager({
      executor: io.executor,
      minBalanceCu,
      maxRateCuPerHr,
      capCu,
      wallMs,
      stopOnExit: !getBoolFlag(parsed.flags, 'keep-alive'),
    });

    if (parsed.command === 'usage') {
      const usage = await manager.readUsage();
      if (asJson) {
        io.stdout(`${JSON.stringify(usage, null, 2)}\n`);
      } else {
        io.stdout(
          `Balance: ${usage.balanceCu ?? 'unknown'} CU | Rate: ${usage.rateCuPerHr ?? 'unknown'} CU/hr | Active assignments: ${usage.activeAssignments ?? 'unknown'}\n`,
        );
      }
      return 0;
    }

    if (parsed.command === 'doctor') {
      const [usage, listed] = await Promise.all([manager.readUsage(), manager.listSessions()]);
      const report = {
        ok: true,
        recommendedCard: 'T4',
        defaultChain: gpuChain,
        usage,
        activeSessions: listed.sessions,
      };
      if (asJson) {
        io.stdout(`${JSON.stringify(report, null, 2)}\n`);
      } else {
        io.stdout(
          `Colab CLI OK | Balance: ${usage.balanceCu ?? 'unknown'} CU | Active sessions: ${listed.sessions.length} | Recommended default: T4 (2x T4 sharding ready)\n`,
        );
      }
      return 0;
    }

    if (parsed.command === 'probe') {
      const client = new ColabOllamaClient(manager, {
        session,
        cardChain: gpuChain,
        shape,
        defaultModel: model,
      });
      const result = await client.probe(model);
      if (asJson) {
        io.stdout(`${JSON.stringify(result, null, 2)}\n`);
      } else {
        io.stdout(
          `reachable=${result.reachable} ready=${result.ready} session=${result.session} active=${result.sessionActive} chain=${result.cardChain.join(',')} model=${result.model}\n`,
        );
      }
      return result.reachable ? 0 : 1;
    }

    if (parsed.command === 'stop') {
      const stopped = await manager.stopSession(session, { force: true });
      if (asJson) {
        io.stdout(`${JSON.stringify({ session, stopped })}\n`);
      } else {
        io.stdout(stopped ? `Stopped Colab session "${session}".\n` : `Failed to stop "${session}".\n`);
      }
      return stopped ? 0 : 1;
    }

    if (parsed.command === 'chat' || parsed.command === 'generate' || parsed.command === 'embed') {
      return await runSingleOllamaCommand({
        command: parsed.command,
        parsed,
        manager,
        session,
        gpuChain,
        shape,
        model,
        asJson,
        io,
      });
    }

    if (parsed.command === 'shard') {
      return await runShardCommand({
        parsed,
        manager,
        session,
        gpuChain,
        shape,
        model,
        io,
      });
    }

    io.stderr(`Unknown command "${parsed.command}". Run \`colab-compute --help\`.\n`);
    return 2;
  } catch (err) {
    if (err instanceof ColabComputeError) {
      if (asJson) {
        io.stderr(
          `${JSON.stringify({ error: err.code, message: err.message, hint: err.hint, retryable: err.retryable })}\n`,
        );
      } else {
        io.stderr(`[${err.code}] ${err.message}${err.hint ? `\nHint: ${err.hint}` : ''}\n`);
      }
      return err.code === 'INVALID_INPUT' ? 2 : 1;
    }
    const msg = scrubColabSecrets(err instanceof Error ? err.message : String(err));
    io.stderr(`[ERROR] ${msg}\n`);
    return 1;
  }
}

/**
 * Resolves symlinks (such as POSIX `node_modules/.bin/colab-compute` -> `dist/cli.js`) so direct
 * CLI invocations work identically across `node dist/cli.js`, `npx colab-compute`, and global bins.
 */
export function isDirectMainModule(metaUrl: string, argv1: string | undefined): boolean {
  if (typeof argv1 !== 'string' || argv1.length === 0) return false;
  const selfPath = fileURLToPath(metaUrl);
  const normalize = (p: string): string => {
    const slashed = p.replace(/\\/g, '/');
    return process.platform === 'win32' ? slashed.toLowerCase() : slashed;
  };
  if (normalize(selfPath) === normalize(resolve(argv1))) {
    return true;
  }
  try {
    return normalize(realpathSync(selfPath)) === normalize(realpathSync(argv1));
  } catch {
    return false;
  }
}

if (isDirectMainModule(import.meta.url, process.argv[1])) {
  runCli(process.argv.slice(2)).then(
    (code) => {
      process.exitCode = code;
    },
    (err) => {
      process.stderr.write(`${scrubColabSecrets(err instanceof Error ? err.message : String(err))}\n`);
      process.exitCode = 1;
    },
  );
}

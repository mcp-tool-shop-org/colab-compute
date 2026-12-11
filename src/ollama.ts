// SPDX-License-Identifier: MIT

/**
 * Full Ollama-over-Colab client (`chat`, `generate`, `embed`, `tags`, `ps`, `unload`, `probe`).
 *
 * Runs Ollama strictly on VM loopback (`127.0.0.1:11434`) inside a managed Google Colab GPU VM
 * via `colab exec` stdin payloads — zero external proxies/tunnels, 100% Colab ToS compliant.
 */

import { DEFAULT_CARD, validateModelName, validateSessionName } from './cards.js';
import { sessionExistsInOutput } from './cli-transport.js';
import { ColabComputeError } from './secrets.js';
import type { ColabSessionManager } from './session-manager.js';
import type {
  CardShape,
  ColabCard,
  ColabOllamaOptions,
  ColabProbeResult,
  OllamaChatRequest,
  OllamaChatResponse,
  OllamaEmbedRequest,
  OllamaEmbedResponse,
  OllamaGenerateRequest,
  OllamaGenerateResponse,
  OllamaModelTag,
  OllamaRunningModel,
} from './types.js';

export const DEFAULT_COLAB_OLLAMA_SESSION = 'colab-compute';
export const DEFAULT_COLAB_OLLAMA_MODEL = 'qwen2.5:14b';

const BOOTSTRAP_PYTHON = [
  'import shutil, subprocess, time, urllib.request',
  'MODEL = PAYLOAD["model"]',
  'def tags():',
  '    with urllib.request.urlopen("http://127.0.0.1:11434/api/tags", timeout=3) as r:',
  '        return json.loads(r.read().decode("utf-8")).get("models", [])',
  'ready = False',
  'models = []',
  'try:',
  '    models = tags()',
  '    ready = True',
  'except Exception:',
  '    models = []',
  'if not ready:',
  '    if shutil.which("zstd") is None and shutil.which("apt-get") is not None:',
  '        subprocess.run(["apt-get", "update", "-qq"], check=False)',
  '        subprocess.run(["apt-get", "install", "-y", "-qq", "zstd", "curl"], check=False)',
  '    if shutil.which("ollama") is None:',
  '        subprocess.check_call("curl -fsSL https://ollama.com/install.sh | sh", shell=True)',
  '    subprocess.Popen(["ollama", "serve"], stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)',
  '    for _ in range(45):',
  '        try:',
  '            models = tags()',
  '            ready = True',
  '            break',
  '        except Exception:',
  '            time.sleep(1)',
  'if not ready:',
  '    raise RuntimeError("ollama daemon inside Colab VM did not become ready on 127.0.0.1:11434")',
  'names = [m.get("name", "") or m.get("model", "") for m in models]',
  'pulled = False',
  'if MODEL and not any(n == MODEL or n == f"{MODEL}:latest" or n.startswith(f"{MODEL}:") for n in names):',
  '    subprocess.check_call(["ollama", "pull", MODEL])',
  '    pulled = True',
  'emit({"ok": True, "model": MODEL, "pulled": pulled})',
].join('\n');

const OLLAMA_HTTP_PYTHON = [
  'import urllib.error, urllib.request',
  'path = PAYLOAD["path"]',
  'method = PAYLOAD.get("method", "POST")',
  'body = PAYLOAD.get("body")',
  'timeout_s = float(PAYLOAD.get("timeoutSec", 120))',
  'data = json.dumps(body).encode("utf-8") if body is not None else None',
  'headers = {"Content-Type": "application/json"} if data is not None else {}',
  'req = urllib.request.Request(f"http://127.0.0.1:11434{path}", data=data, headers=headers, method=method)',
  'try:',
  '    with urllib.request.urlopen(req, timeout=timeout_s) as resp:',
  '        raw = resp.read().decode("utf-8")',
  '        emit({"status": resp.status, "body": json.loads(raw) if raw.strip() else {}})',
  'except urllib.error.HTTPError as e:',
  '    err_raw = e.read().decode("utf-8", errors="replace")',
  '    try:',
  '        err_body = json.loads(err_raw)',
  '    except Exception:',
  '        err_body = {"error": err_raw}',
  '    emit({"status": e.code, "body": err_body})',
].join('\n');

interface OllamaHttpEnvelope {
  status: number;
  body: Record<string, unknown>;
}

export class ColabOllamaClient {
  readonly sessionName: string;
  readonly cardChain: readonly ColabCard[];
  readonly shape?: CardShape;
  readonly defaultModel: string;
  readonly keepAlive: string;
  private readonly bootstrapTimeoutMs: number;
  private readonly requestTimeoutMs: number;
  private readonly warmModels = new Set<string>();
  private activeCard: ColabCard | null = null;

  constructor(
    private readonly manager: ColabSessionManager,
    options: ColabOllamaOptions = {},
  ) {
    this.sessionName = validateSessionName(options.session ?? DEFAULT_COLAB_OLLAMA_SESSION);
    this.cardChain = options.cardChain && options.cardChain.length > 0 ? [...options.cardChain] : [DEFAULT_CARD];
    this.shape = options.shape;
    this.defaultModel = validateModelName(options.defaultModel ?? DEFAULT_COLAB_OLLAMA_MODEL);
    this.keepAlive = options.keepAlive ?? '30m';
    this.bootstrapTimeoutMs = options.bootstrapTimeoutMs ?? 300_000;
    this.requestTimeoutMs = options.requestTimeoutMs ?? 120_000;
  }

  getActiveCard(): ColabCard | null {
    return this.activeCard;
  }

  getWarmModels(): string[] {
    return [...this.warmModels];
  }

  /**
   * Ensures the Colab session is running, Ollama is booted inside the VM, and `model` is pulled.
   */
  async ensureReady(model = this.defaultModel, signal?: AbortSignal): Promise<void> {
    const safeModel = validateModelName(model);
    const managed = await this.manager.ensureSession({
      session: this.sessionName,
      cardChain: this.cardChain,
      shape: this.shape,
      timeoutMs: Math.max(this.requestTimeoutMs, 90_000),
      signal,
    });
    this.activeCard = managed.card;

    if (this.warmModels.has(safeModel)) {
      return;
    }

    try {
      await this.manager.execPythonJson<{ ok: boolean; model: string }>(
        this.sessionName,
        BOOTSTRAP_PYTHON,
        { model: safeModel },
        { timeoutMs: this.bootstrapTimeoutMs, signal },
      );
      this.warmModels.add(safeModel);
    } catch (err) {
      if (err instanceof ColabComputeError) {
        throw new ColabComputeError(
          err.code === 'AUTH_FAILED' || err.code === 'CAP_EXCEEDED' || err.code === 'WALL_EXCEEDED'
            ? err.code
            : 'BOOTSTRAP_FAILED',
          `Failed to bootstrap Ollama (${safeModel}) inside Colab session "${this.sessionName}": ${err.message}`,
          err.hint,
          err.retryable,
        );
      }
      throw err;
    }
  }

  private async callOllamaApi(
    path: string,
    method: 'GET' | 'POST',
    body: Record<string, unknown> | null,
    modelForEviction: string | null,
    timeoutMs: number,
    signal?: AbortSignal,
  ): Promise<Record<string, unknown>> {
    try {
      const env = await this.manager.execPythonJson<OllamaHttpEnvelope>(
        this.sessionName,
        OLLAMA_HTTP_PYTHON,
        {
          path,
          method,
          body,
          timeoutSec: Math.max(10, Math.ceil(timeoutMs / 1000)),
        },
        { timeoutMs: timeoutMs + 10_000, signal },
      );

      if (env.status >= 400 || typeof env.body.error === 'string') {
        const msg =
          typeof env.body.error === 'string'
            ? env.body.error
            : `Ollama HTTP ${env.status} on ${path}`;
        const isNotFound = env.status === 404 || /not found/i.test(msg);
        if (isNotFound && modelForEviction) {
          this.warmModels.delete(modelForEviction);
        }
        throw new ColabComputeError(
          isNotFound ? 'MODEL_NOT_FOUND' : 'EXEC_FAILED',
          `Colab VM Ollama error (${env.status}): ${msg}`,
          isNotFound ? `Pull the model inside the VM or retry ensureReady().` : '',
          env.status >= 500 || env.status === 429,
        );
      }

      return env.body;
    } catch (err) {
      if (modelForEviction && err instanceof ColabComputeError && err.code !== 'MODEL_NOT_FOUND') {
        // VM may have restarted or been preempted — force re-bootstrap on next turn.
        this.warmModels.delete(modelForEviction);
      }
      throw err;
    }
  }

  async chat(req: OllamaChatRequest): Promise<OllamaChatResponse> {
    const safeModel = validateModelName(req.model || this.defaultModel);
    await this.ensureReady(safeModel, req.signal);

    const payload: Record<string, unknown> = {
      model: safeModel,
      stream: false,
      keep_alive: req.keep_alive ?? this.keepAlive,
      messages: req.messages,
    };
    if (req.format !== undefined) payload.format = req.format;
    if (req.options !== undefined) payload.options = req.options;
    if (req.think !== undefined) payload.think = req.think;

    const body = await this.callOllamaApi(
      '/api/chat',
      'POST',
      payload,
      safeModel,
      req.timeoutMs ?? this.requestTimeoutMs,
      req.signal,
    );

    const msg = (body.message ?? {}) as { content?: string; thinking?: string };
    return {
      model: typeof body.model === 'string' ? body.model : safeModel,
      content: typeof msg.content === 'string' ? msg.content : '',
      thinking: typeof msg.thinking === 'string' ? msg.thinking : undefined,
      promptEvalCount: typeof body.prompt_eval_count === 'number' ? body.prompt_eval_count : 0,
      evalCount: typeof body.eval_count === 'number' ? body.eval_count : 0,
      totalDurationNs: typeof body.total_duration === 'number' ? body.total_duration : undefined,
      loadDurationNs: typeof body.load_duration === 'number' ? body.load_duration : undefined,
      evalDurationNs: typeof body.eval_duration === 'number' ? body.eval_duration : undefined,
    };
  }

  async generate(req: OllamaGenerateRequest): Promise<OllamaGenerateResponse> {
    const safeModel = validateModelName(req.model || this.defaultModel);
    await this.ensureReady(safeModel, req.signal);

    const payload: Record<string, unknown> = {
      model: safeModel,
      stream: false,
      keep_alive: req.keep_alive ?? this.keepAlive,
      prompt: req.prompt,
    };
    if (req.system !== undefined) payload.system = req.system;
    if (req.format !== undefined) payload.format = req.format;
    if (req.options !== undefined) payload.options = req.options;

    const body = await this.callOllamaApi(
      '/api/generate',
      'POST',
      payload,
      safeModel,
      req.timeoutMs ?? this.requestTimeoutMs,
      req.signal,
    );

    return {
      model: typeof body.model === 'string' ? body.model : safeModel,
      response: typeof body.response === 'string' ? body.response : '',
      done: body.done !== false,
      promptEvalCount: typeof body.prompt_eval_count === 'number' ? body.prompt_eval_count : 0,
      evalCount: typeof body.eval_count === 'number' ? body.eval_count : 0,
      totalDurationNs: typeof body.total_duration === 'number' ? body.total_duration : undefined,
      loadDurationNs: typeof body.load_duration === 'number' ? body.load_duration : undefined,
      evalDurationNs: typeof body.eval_duration === 'number' ? body.eval_duration : undefined,
    };
  }

  async embed(req: OllamaEmbedRequest): Promise<OllamaEmbedResponse> {
    const safeModel = validateModelName(req.model || this.defaultModel);
    await this.ensureReady(safeModel, req.signal);

    const payload: Record<string, unknown> = {
      model: safeModel,
      input: req.input,
      keep_alive: req.keep_alive ?? this.keepAlive,
    };
    if (req.truncate !== undefined) payload.truncate = req.truncate;
    if (req.options !== undefined) payload.options = req.options;

    const body = await this.callOllamaApi(
      '/api/embed',
      'POST',
      payload,
      safeModel,
      req.timeoutMs ?? this.requestTimeoutMs,
      req.signal,
    );

    const rawEmbeddings = Array.isArray(body.embeddings) ? (body.embeddings as number[][]) : [];
    return {
      model: typeof body.model === 'string' ? body.model : safeModel,
      embeddings: rawEmbeddings,
      totalDurationNs: typeof body.total_duration === 'number' ? body.total_duration : undefined,
      loadDurationNs: typeof body.load_duration === 'number' ? body.load_duration : undefined,
      promptEvalCount: typeof body.prompt_eval_count === 'number' ? body.prompt_eval_count : undefined,
    };
  }

  async tags(timeoutMs = 20_000, signal?: AbortSignal): Promise<OllamaModelTag[]> {
    await this.manager.ensureSession({
      session: this.sessionName,
      cardChain: this.cardChain,
      shape: this.shape,
      signal,
    });
    const body = await this.callOllamaApi('/api/tags', 'GET', null, null, timeoutMs, signal);
    return Array.isArray(body.models) ? (body.models as OllamaModelTag[]) : [];
  }

  async ps(timeoutMs = 20_000, signal?: AbortSignal): Promise<OllamaRunningModel[]> {
    await this.manager.ensureSession({
      session: this.sessionName,
      cardChain: this.cardChain,
      shape: this.shape,
      signal,
    });
    const body = await this.callOllamaApi('/api/ps', 'GET', null, null, timeoutMs, signal);
    return Array.isArray(body.models) ? (body.models as OllamaRunningModel[]) : [];
  }

  /**
   * Explicitly unloads a model from T4/L4 VRAM (`keep_alive: 0`) before loading a different model.
   */
  async unload(model: string, timeoutMs = 20_000, signal?: AbortSignal): Promise<void> {
    const safeModel = validateModelName(model);
    await this.callOllamaApi(
      '/api/generate',
      'POST',
      { model: safeModel, prompt: '', keep_alive: 0, stream: false },
      null,
      timeoutMs,
      signal,
    );
    this.warmModels.delete(safeModel);
  }

  /**
   * Non-billing preflight probe (`colab usage` + `colab sessions` only — zero VM allocation).
   */
  async probe(model = this.defaultModel, timeoutMs = 10_000, signal?: AbortSignal): Promise<ColabProbeResult> {
    const safeModel = validateModelName(model);
    try {
      const [usage, listed] = await Promise.all([
        this.manager.readUsage(timeoutMs, signal),
        this.manager.listSessions(timeoutMs, signal),
      ]);
      const sessionActive = sessionExistsInOutput(listed.raw, this.sessionName);
      const modelWarm = this.warmModels.has(safeModel);
      const hasBalance = usage.balanceCu === null || usage.balanceCu >= 1.0;
      return {
        reachable: true,
        ready: sessionActive || hasBalance,
        session: this.sessionName,
        sessionActive,
        cardChain: [...this.cardChain],
        activeCard: this.activeCard,
        model: safeModel,
        modelWarm,
        usage,
      };
    } catch (err) {
      const e = err instanceof ColabComputeError ? err : null;
      return {
        reachable: false,
        ready: false,
        session: this.sessionName,
        sessionActive: false,
        cardChain: [...this.cardChain],
        activeCard: this.activeCard,
        model: safeModel,
        modelWarm: false,
        errorCode: e?.code ?? 'EXEC_FAILED',
        errorMessage: e?.message ?? (err instanceof Error ? err.message : String(err)),
      };
    }
  }

  async close(timeoutMs = 15_000): Promise<boolean> {
    this.warmModels.clear();
    this.activeCard = null;
    return this.manager.stopSession(this.sessionName, { timeoutMs });
  }
}

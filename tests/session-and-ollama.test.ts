// SPDX-License-Identifier: MIT

import { EventEmitter } from 'node:events';
import { describe, expect, it } from 'vitest';
import {
  ColabComputeError,
  ColabOllamaClient,
  ColabSessionManager,
  type ColabExecResult,
  type ColabExecutor,
} from '../src/index.js';

function extractSentinelAndRespond(stdin: string | undefined, responseObj: unknown): string {
  const startMatch = stdin?.match(/__CC_START_[0-9a-f]+__/);
  const endMatch = stdin?.match(/__CC_END_[0-9a-f]+__/);
  if (!startMatch || !endMatch) {
    throw new Error('Test helper expected sentinel markers in stdin');
  }
  return `[colab] ok\n${startMatch[0]}${JSON.stringify(responseObj)}${endMatch[0]}\n`;
}

function decodePayload(stdin: string | undefined): Record<string, unknown> {
  const m = stdin?.match(/b64decode\("([A-Za-z0-9+/=]+)"\)/);
  if (!m?.[1]) return {};
  const parsed = JSON.parse(Buffer.from(m[1], 'base64').toString('utf8')) as unknown;
  return parsed && typeof parsed === 'object' ? (parsed as Record<string, unknown>) : {};
}

describe('ColabSessionManager and ColabOllamaClient', () => {
  it('falls back L4 -> T4 on 503, runs chat/generate/embed/tags/ps/unload, and stops owned VM', async () => {
    const calls: string[][] = [];
    let activeTable = '';
    let clock = 1_000_000;

    const executor: ColabExecutor = async (args, opts): Promise<ColabExecResult> => {
      calls.push([...args]);
      if (args[0] === 'sessions') return { code: 0, stdout: activeTable, stderr: '' };
      if (args[0] === 'usage') {
        return {
          code: 0,
          stdout: 'Current balance: 120.0 compute units\nUsage rate: 0.00/hr\nActive assignments: 0\n',
          stderr: '',
        };
      }
      if (args[0] === 'new') {
        if (args.includes('L4')) {
          return { code: 1, stdout: '', stderr: 'HTTP 503 Service Unavailable: L4 out of capacity' };
        }
        activeTable = 'test-vm  T4  High-RAM  IDLE\n';
        return { code: 0, stdout: 'Allocated T4', stderr: '' };
      }
      if (args[0] === 'exec') {
        const payload = decodePayload(opts?.stdin);
        if ('model' in payload && !('path' in payload)) {
          return { code: 0, stdout: extractSentinelAndRespond(opts?.stdin, { ok: true, model: payload.model, pulled: true }), stderr: '' };
        }
        if (payload.path === '/api/chat') {
          return {
            code: 0,
            stdout: extractSentinelAndRespond(opts?.stdin, {
              status: 200,
              body: {
                model: 'qwen2.5:14b',
                message: { content: 'Hello from T4!', thinking: 'quick' },
                prompt_eval_count: 14,
                eval_count: 6,
              },
            }),
            stderr: '',
          };
        }
        if (payload.path === '/api/generate') {
          const reqBody = payload.body as { keep_alive?: number };
          return {
            code: 0,
            stdout: extractSentinelAndRespond(opts?.stdin, {
              status: 200,
              body: {
                model: 'translategemma:12b',
                response: reqBody.keep_alive === 0 ? '' : 'Bonjour',
                done: true,
                prompt_eval_count: 8,
                eval_count: 3,
              },
            }),
            stderr: '',
          };
        }
        if (payload.path === '/api/embed') {
          return {
            code: 0,
            stdout: extractSentinelAndRespond(opts?.stdin, {
              status: 200,
              body: { model: 'nomic-embed-text', embeddings: [[0.1, 0.2, 0.3]] },
            }),
            stderr: '',
          };
        }
        if (payload.path === '/api/tags') {
          return {
            code: 0,
            stdout: extractSentinelAndRespond(opts?.stdin, {
              status: 200,
              body: { models: [{ name: 'qwen2.5:14b', size: 9000 }] },
            }),
            stderr: '',
          };
        }
        if (payload.path === '/api/ps') {
          return {
            code: 0,
            stdout: extractSentinelAndRespond(opts?.stdin, {
              status: 200,
              body: { models: [{ name: 'qwen2.5:14b', size_vram: 9000 }] },
            }),
            stderr: '',
          };
        }
        return {
          code: 0,
          stdout: extractSentinelAndRespond(opts?.stdin, {
            gpuName: 'Tesla T4',
            vramTotalMib: 15360,
            vramFreeMib: 14900,
            computeCap: '7.5',
            cpuCount: 8,
            ramTotalMib: 52000,
            pythonVersion: '3.12.11',
            hasOllama: true,
          }),
          stderr: '',
        };
      }
      if (args[0] === 'upload' || args[0] === 'download') {
        return { code: 0, stdout: 'ok', stderr: '' };
      }
      if (args[0] === 'stop') {
        activeTable = '';
        return { code: 0, stdout: 'stopped', stderr: '' };
      }
      return { code: 1, stdout: '', stderr: 'unexpected' };
    };

    const manager = new ColabSessionManager({
      executor,
      minBalanceCu: 5,
      capCu: 5,
      wallMs: 600_000,
      now: () => clock,
    });
    const client = new ColabOllamaClient(manager, {
      session: 'test-vm',
      cardChain: ['L4', 'T4'],
      shape: 'high-mem',
      defaultModel: 'qwen2.5:14b',
    });

    const preProbe = await client.probe();
    expect(preProbe.reachable).toBe(true);
    expect(preProbe.ready).toBe(true);
    expect(preProbe.sessionActive).toBe(false);

    const chatRes = await client.chat({
      model: 'qwen2.5:14b',
      messages: [{ role: 'user', content: 'hi' }],
      options: { temperature: 0.3 },
    });
    expect(chatRes.content).toBe('Hello from T4!');
    expect(chatRes.thinking).toBe('quick');
    expect(client.getActiveCard()).toBe('T4');

    // L4 must NOT receive --high-mem; T4 DOES receive --high-mem
    const newCalls = calls.filter((c) => c[0] === 'new');
    expect(newCalls).toEqual([
      ['new', '-s', 'test-vm', '--gpu', 'L4'],
      ['new', '-s', 'test-vm', '--gpu', 'T4', '--high-mem'],
    ]);

    const genRes = await client.generate({ model: 'translategemma:12b', prompt: 'Hello' });
    expect(genRes.response).toBe('Bonjour');

    const embRes = await client.embed({ model: 'nomic-embed-text', input: 'hello world' });
    expect(embRes.embeddings).toEqual([[0.1, 0.2, 0.3]]);

    const tags = await client.tags();
    expect(tags[0]?.name).toBe('qwen2.5:14b');
    const running = await client.ps();
    expect(running[0]?.size_vram).toBe(9000);

    const specs = await manager.probeVmSpecs('test-vm');
    expect(specs.gpuName).toBe('Tesla T4');
    expect(specs.computeCap).toBe('7.5');

    await manager.uploadFile('test-vm', 'local.txt', '/content/local.txt');
    await manager.downloadFile('test-vm', '/content/out.txt', 'out.txt');
    await expect(manager.uploadFile('test-vm', '-evil', '/content/x')).rejects.toThrow(/Invalid local upload/);

    await client.unload('qwen2.5:14b');
    expect(client.getWarmModels()).not.toContain('qwen2.5:14b');

    clock += 1_800_000; // +30 minutes => ~0.535 CU estimated
    expect(manager.getEstimatedCuSpent()).toBeGreaterThan(0.5);

    const stopped = await client.close();
    expect(stopped).toBe(true);
    expect(manager.getOwnedSessions()).toHaveLength(0);
  });

  it('enforces minBalanceCu, maxRateCuPerHr, capCu, wallMs, and preserves non-owned pre-existing sessions', async () => {
    let clock = 10_000;
    const managerLow = new ColabSessionManager({
      minBalanceCu: 20,
      executor: async (args) => {
        if (args[0] === 'sessions') return { code: 0, stdout: '', stderr: '' };
        return { code: 0, stdout: 'Current balance: 4.5 compute units\nUsage rate: 0.00/hr\n', stderr: '' };
      },
    });
    await expect(managerLow.ensureSession({ session: 'low-bal' })).rejects.toMatchObject({
      code: 'INSUFFICIENT_BALANCE',
    });

    const managerHighRate = new ColabSessionManager({
      maxRateCuPerHr: 2.0,
      executor: async (args) => {
        if (args[0] === 'sessions') return { code: 0, stdout: '', stderr: '' };
        return { code: 0, stdout: 'Current balance: 100 compute units\nUsage rate: 5.5/hr\n', stderr: '' };
      },
    });
    await expect(managerHighRate.ensureSession({ session: 'high-rate' })).rejects.toMatchObject({
      code: 'RATE_LIMIT_EXCEEDED',
    });

    // Attach to pre-existing user session -> must NOT stop it on stopAllOwned()
    const stops: string[][] = [];
    const attachedMgr = new ColabSessionManager({
      now: () => clock,
      executor: async (args) => {
        if (args[0] === 'sessions') return { code: 0, stdout: 'user-vm  A100  High-RAM  IDLE\n', stderr: '' };
        if (args[0] === 'stop') {
          stops.push([...args]);
          return { code: 0, stdout: '', stderr: '' };
        }
        return { code: 0, stdout: '', stderr: '' };
      },
    });
    const attached = await attachedMgr.ensureSession({ session: 'user-vm' });
    expect(attached.ownedByProcess).toBe(false);
    expect(attached.card).toBe('A100');
    expect(attached.shape).toBe('high-mem');
    expect((await attachedMgr.stopAllOwned()).attempted).toBe(0);
    expect(stops).toHaveLength(0);

    // Budget cap & wall enforcement on owned session
    const budgetMgr = new ColabSessionManager({
      capCu: 0.5,
      wallMs: 3_600_000,
      now: () => clock,
      executor: async (args) => {
        if (args[0] === 'sessions') return { code: 0, stdout: '', stderr: '' };
        if (args[0] === 'usage') return { code: 0, stdout: 'Current balance: 50 compute units\nUsage rate: 0/hr\n', stderr: '' };
        return { code: 0, stdout: 'ok', stderr: '' };
      },
    });
    await budgetMgr.ensureSession({ session: 'cap-vm', cardChain: ['T4'] });
    clock += 1_800_000; // 0.5 hr * 1.07 = 0.535 CU >= 0.5
    expect(() => budgetMgr.assertWithinBudget()).toThrowError(ColabComputeError);
    try {
      budgetMgr.assertWithinBudget();
    } catch (e) {
      expect((e as ColabComputeError).code).toBe('CAP_EXCEEDED');
    }

    // Wall-clock limit enforcement
    const wallMgr = new ColabSessionManager({
      wallMs: 60_000,
      now: () => clock,
      executor: async (args) => {
        if (args[0] === 'sessions') return { code: 0, stdout: '', stderr: '' };
        if (args[0] === 'usage') return { code: 0, stdout: 'Current balance: 50 compute units\nUsage rate: 0/hr\n', stderr: '' };
        return { code: 0, stdout: 'ok', stderr: '' };
      },
    });
    await wallMgr.ensureSession({ session: 'wall-vm', cardChain: ['T4'] });
    clock += 65_000;
    await expect(wallMgr.ensureSession({ session: 'wall-vm' })).rejects.toMatchObject({
      code: 'WALL_EXCEEDED',
    });
  });

  it('covers error paths: autoStart=false, auth failure, exhausted chain, sentinel protocol errors, Ollama 404/500 & probe failure', async () => {
    const noAuto = new ColabSessionManager({
      autoStart: false,
      executor: async () => ({ code: 0, stdout: '', stderr: '' }),
    });
    await expect(noAuto.ensureSession({ session: 'missing-vm' })).rejects.toMatchObject({
      code: 'SESSION_NOT_FOUND',
    });

    // Auth failure on first card does NOT try fallback card
    const authCalls: string[][] = [];
    const authMgr = new ColabSessionManager({
      executor: async (args) => {
        authCalls.push([...args]);
        if (args[0] === 'sessions') return { code: 0, stdout: '', stderr: '' };
        if (args[0] === 'usage') return { code: 0, stdout: 'Current balance: 50 compute units\n', stderr: '' };
        return { code: 1, stdout: '', stderr: 'HTTP 401 unauthorized' };
      },
    });
    await expect(authMgr.ensureSession({ session: 'auth-vm', cardChain: ['L4', 'T4'] })).rejects.toMatchObject({
      code: 'AUTH_FAILED',
    });
    expect(authCalls.filter((a) => a[0] === 'new')).toHaveLength(1);

    // Exhausted capacity chain throws CAPACITY_UNAVAILABLE
    const capMgr = new ColabSessionManager({
      executor: async (args) => {
        if (args[0] === 'sessions') return { code: 0, stdout: '', stderr: '' };
        if (args[0] === 'usage') return { code: 0, stdout: 'Current balance: 50 compute units\n', stderr: '' };
        return { code: 1, stdout: '', stderr: 'HTTP 503 capacity exhausted' };
      },
    });
    await expect(capMgr.ensureSession({ session: 'cap-fail', cardChain: ['L4', 'T4'] })).rejects.toMatchObject({
      code: 'CAPACITY_UNAVAILABLE',
    });

    // Sentinel protocol errors (missing start, missing end, invalid JSON) + transfer & stop errors
    let execMode: 'no-start' | 'no-end' | 'bad-json' | 'ollama-404' | 'ollama-500' | 'boot-ok' = 'no-start';
    const protoMgr = new ColabSessionManager({
      executor: async (args, opts) => {
        if (args[0] === 'usage') return { code: 1, stdout: '', stderr: 'HTTP 401 unauthenticated' };
        if (args[0] === 'sessions') return { code: 0, stdout: 's1  T4  Standard  IDLE\n', stderr: '' };
        if (args[0] === 'upload' || args[0] === 'download') return { code: 1, stdout: '', stderr: 'HTTP 500 boom' };
        if (args[0] === 'stop') throw new Error('stop boom');
        if (args[0] === 'exec') {
          const s = opts?.stdin?.match(/__CC_START_[0-9a-f]+__/)?.[0] ?? '';
          const e = opts?.stdin?.match(/__CC_END_[0-9a-f]+__/)?.[0] ?? '';
          if (execMode === 'no-start') return { code: 0, stdout: 'plain output', stderr: '' };
          if (execMode === 'no-end') return { code: 0, stdout: `${s}{"ok":true}`, stderr: '' };
          if (execMode === 'bad-json') return { code: 0, stdout: `${s}{not-json${e}`, stderr: '' };
          if (execMode === 'boot-ok') return { code: 0, stdout: `${s}{"ok":true,"model":"m"}${e}`, stderr: '' };
          if (execMode === 'ollama-404') {
            return { code: 0, stdout: `${s}{"status":404,"body":{"error":"model not found"}}${e}`, stderr: '' };
          }
          return { code: 0, stdout: `${s}{"status":500,"body":{"error":"internal"}}${e}`, stderr: '' };
        }
        return { code: 0, stdout: '', stderr: '' };
      },
    });
    const unhook1 = protoMgr.installProcessCleanupHooks();
    const unhook2 = protoMgr.installProcessCleanupHooks();
    unhook2();
    unhook1();

    await expect(protoMgr.readUsage()).rejects.toMatchObject({ code: 'AUTH_FAILED' });
    await expect(protoMgr.uploadFile('s1', 'a.txt', '/content/a.txt')).rejects.toMatchObject({ code: 'EXEC_FAILED' });
    await expect(protoMgr.downloadFile('s1', '/content/a.txt', 'a.txt')).rejects.toMatchObject({ code: 'EXEC_FAILED' });
    expect(await protoMgr.stopSession('s1', { force: true })).toBe(false);

    await expect(protoMgr.execPythonJson('s1', 'pass')).rejects.toMatchObject({ code: 'PROTOCOL_ERROR' });
    execMode = 'no-end';
    await expect(protoMgr.execPythonJson('s1', 'pass')).rejects.toMatchObject({ code: 'PROTOCOL_ERROR' });
    execMode = 'bad-json';
    await expect(protoMgr.execPythonJson('s1', 'pass')).rejects.toMatchObject({ code: 'PROTOCOL_ERROR' });

    const oll = new ColabOllamaClient(protoMgr, { session: 's1', defaultModel: 'm' });
    const badProbe = await oll.probe();
    expect(badProbe.reachable).toBe(false);
    expect(badProbe.errorCode).toBe('AUTH_FAILED');

    // Bootstrap fails on PROTOCOL_ERROR -> wrapped as BOOTSTRAP_FAILED
    await expect(oll.ensureReady('m')).rejects.toMatchObject({ code: 'BOOTSTRAP_FAILED' });

    // Bootstrap succeeds, then 404 MODEL_NOT_FOUND & 500 EXEC_FAILED evict warm model
    execMode = 'boot-ok';
    await oll.ensureReady('m');
    expect(oll.getWarmModels()).toContain('m');

    execMode = 'ollama-404';
    await expect(oll.generate({ model: 'm', prompt: 'hi', system: 'sys', format: 'json', options: { seed: 1 } })).rejects.toMatchObject({
      code: 'MODEL_NOT_FOUND',
    });
    expect(oll.getWarmModels()).not.toContain('m');

    execMode = 'boot-ok';
    await oll.ensureReady('m');
    execMode = 'ollama-500';
    await expect(oll.embed({ model: 'm', input: ['a'], truncate: true, options: { num_ctx: 2048 } })).rejects.toMatchObject({
      code: 'EXEC_FAILED',
      retryable: true,
    });
    expect(oll.getWarmModels()).not.toContain('m');
  });

  it('keeps owned sessions tracked and accruing CU burn when stopSession fails, and retries teardown via stopAllOwned', async () => {
    let clock = 1_000_000;
    let stopAttempt = 0;

    const mgr = new ColabSessionManager({
      now: () => clock,
      capCu: 2.0,
      executor: async (args) => {
        if (args[0] === 'sessions') return { code: 0, stdout: '', stderr: '' };
        if (args[0] === 'usage') return { code: 0, stdout: 'Current balance: 100 compute units\nUsage rate: 0/hr\n', stderr: '' };
        if (args[0] === 'new') return { code: 0, stdout: 'allocated', stderr: '' };
        if (args[0] === 'stop') {
          stopAttempt += 1;
          if (stopAttempt === 1) {
            return { code: 1, stdout: '', stderr: 'HTTP 503 transient stop failure' };
          }
          if (stopAttempt === 2) {
            throw new ColabComputeError('TIMEOUT', 'stop timed out', '', true);
          }
          return { code: 0, stdout: 'stopped', stderr: '' };
        }
        return { code: 0, stdout: '', stderr: '' };
      },
    });

    await mgr.ensureSession({ session: 'sticky-vm', cardChain: ['T4'] });
    expect(mgr.getOwnedSessions()).toHaveLength(1);

    // Advance 30 minutes and fail stop with non-zero exit code
    clock += 1_800_000;
    const burnAtFirstFail = mgr.getEstimatedCuSpent();
    expect(await mgr.stopSession('sticky-vm')).toBe(false);
    // Session MUST still be tracked as owned and continue accruing CU burn
    expect(mgr.getOwnedSessions()).toHaveLength(1);

    // Advance another 30 minutes and fail stop via thrown timeout error
    clock += 1_800_000;
    const burnAtSecondFail = mgr.getEstimatedCuSpent();
    expect(burnAtSecondFail).toBeGreaterThan(burnAtFirstFail * 1.9);
    const failedAll = await mgr.stopAllOwned();
    expect(failedAll).toEqual({ attempted: 1, stopped: 0, allStopped: false });
    expect(mgr.getOwnedSessions()).toHaveLength(1);

    // Advance another 30 minutes — still accruing until stop actually succeeds
    clock += 1_800_000;
    const burnBeforeFinalStop = mgr.getEstimatedCuSpent();
    expect(burnBeforeFinalStop).toBeGreaterThan(burnAtSecondFail * 1.4);

    // Third attempt via stopAllOwned succeeds: session removed & CU burn frozen at final timestamp
    const recoveredAll = await mgr.stopAllOwned();
    expect(recoveredAll).toEqual({ attempted: 1, stopped: 1, allStopped: true });
    expect(mgr.getOwnedSessions()).toHaveLength(0);

    clock += 3_600_000;
    expect(mgr.getEstimatedCuSpent()).toBeCloseTo(burnBeforeFinalStop, 6);
  });

  it('installProcessCleanupHooks aborts active work, runs stopAllOwned teardown, and exits with POSIX signal codes', async () => {
    const stopped: string[] = [];
    const makeManager = () =>
      new ColabSessionManager({
        executor: async (args) => {
          if (args[0] === 'sessions') return { code: 0, stdout: '', stderr: '' };
          if (args[0] === 'usage') return { code: 0, stdout: 'Current balance: 100 compute units\n', stderr: '' };
          if (args[0] === 'new') return { code: 0, stdout: 'ok', stderr: '' };
          if (args[0] === 'stop') {
            stopped.push(args[2]!);
            return { code: 0, stdout: 'stopped', stderr: '' };
          }
          return { code: 0, stdout: '', stderr: '' };
        },
      });

    // SIGINT -> aborts controller, stops owned VMs, exits 130
    const mgrInt = makeManager();
    await mgrInt.ensureSession({ session: 'sigint-vm', cardChain: ['T4'] });
    const fakeProcInt = new EventEmitter() as unknown as Pick<NodeJS.Process, 'once' | 'removeListener'> & EventEmitter;
    const ac = new AbortController();
    let exitCodeInt: number | null = null;
    const doneInt = new Promise<void>((resolve) => {
      mgrInt.installProcessCleanupHooks({
        processRef: fakeProcInt,
        onSignal: (sig) => ac.abort(sig),
        exit: (code) => {
          exitCodeInt = code;
          resolve();
        },
      });
    });

    fakeProcInt.emit('SIGINT');
    expect(ac.signal.aborted).toBe(true);
    expect(ac.signal.reason).toBe('SIGINT');
    await doneInt;
    expect(exitCodeInt).toBe(130);
    expect(stopped).toContain('sigint-vm');
    expect(mgrInt.getOwnedSessions()).toHaveLength(0);

    // SIGTERM with throwing onSignal -> still stops owned VMs and exits 143
    stopped.length = 0;
    const mgrTerm = makeManager();
    await mgrTerm.ensureSession({ session: 'sigterm-vm', cardChain: ['T4'] });
    const fakeProcTerm = new EventEmitter() as unknown as Pick<NodeJS.Process, 'once' | 'removeListener'> & EventEmitter;
    let exitCodeTerm: number | null = null;
    const doneTerm = new Promise<void>((resolve) => {
      mgrTerm.installProcessCleanupHooks({
        processRef: fakeProcTerm,
        onSignal: () => {
          throw new Error('abort callback error');
        },
        exit: (code) => {
          exitCodeTerm = code;
          resolve();
        },
      });
    });

    fakeProcTerm.emit('SIGTERM');
    await doneTerm;
    expect(exitCodeTerm).toBe(143);
    expect(stopped).toContain('sigterm-vm');
    expect(mgrTerm.getOwnedSessions()).toHaveLength(0);
  });
});

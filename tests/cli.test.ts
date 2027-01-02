// SPDX-License-Identifier: MIT

import { execFileSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';
import { isDirectMainModule, runCli, type ColabExecResult, type ColabExecutor } from '../src/index.js';

const tempDirs: string[] = [];

afterEach(() => {
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

function createIo(executor?: ColabExecutor) {
  let out = '';
  let err = '';
  return {
    io: {
      stdout: (t: string) => {
        out += t;
      },
      stderr: (t: string) => {
        err += t;
      },
      executor,
    },
    getOut: () => out,
    getErr: () => err,
  };
}

describe('colab-compute CLI', () => {
  it('prints --version, --help, and hardware cards table/JSON with zero Colab calls', async () => {
    const v = createIo();
    expect(await runCli(['--version'], v.io)).toBe(0);
    expect(v.getOut().trim()).toMatch(/^\d+\.\d+\.\d+/);

    const h = createIo();
    expect(await runCli(['--help'], h.io)).toBe(0);
    expect(h.getOut()).toContain('2x T4 Sharding Engine');

    const c = createIo();
    expect(await runCli(['cards', '--json'], c.io)).toBe(0);
    const cards = JSON.parse(c.getOut()) as Array<{ card: string; poolCeiling: number }>;
    expect(cards.find((x) => x.card === 'T4')?.poolCeiling).toBe(2);

    const cText = createIo();
    expect(await runCli(['cards'], cText.io)).toBe(0);
    expect(cText.getOut()).toContain('T4');
  });

  it('runs doctor, usage, probe, stop, and shard --dry-run / live JSONL output cleanly', async () => {
    const active = new Set<string>();
    const executor: ColabExecutor = async (args, opts): Promise<ColabExecResult> => {
      if (args[0] === 'usage') {
        return { code: 0, stdout: 'Current balance: 75.5 compute units\nUsage rate: 0.00/hr\nActive assignments: 0\n', stderr: '' };
      }
      if (args[0] === 'sessions') {
        return { code: 0, stdout: [...active].map((s) => `${s}  T4  Standard  IDLE`).join('\n'), stderr: '' };
      }
      if (args[0] === 'new') {
        active.add(args[2]!);
        return { code: 0, stdout: 'ok', stderr: '' };
      }
      if (args[0] === 'stop') {
        active.delete(args[2]!);
        return { code: 0, stdout: 'ok', stderr: '' };
      }
      if (args[0] === 'exec') {
        const s = opts?.stdin?.match(/__CC_START_[0-9a-f]+__/)?.[0] ?? '';
        const e = opts?.stdin?.match(/__CC_END_[0-9a-f]+__/)?.[0] ?? '';
        const m = opts?.stdin?.match(/b64decode\("([A-Za-z0-9+/=]+)"\)/);
        const payload = m?.[1] ? (JSON.parse(Buffer.from(m[1], 'base64').toString('utf8')) as Record<string, unknown>) : {};
        if ('model' in payload && !('path' in payload)) {
          return { code: 0, stdout: `${s}{"ok":true,"model":"qwen2.5:14b"}${e}`, stderr: '' };
        }
        return {
          code: 0,
          stdout: `${s}${JSON.stringify({ status: 200, body: { model: 'qwen2.5:14b', response: 'done', done: true } })}${e}`,
          stderr: '',
        };
      }
      return { code: 1, stdout: '', stderr: 'unexpected' };
    };

    const doc = createIo(executor);
    expect(await runCli(['doctor', '--json'], doc.io)).toBe(0);
    expect(JSON.parse(doc.getOut()).recommendedCard).toBe('T4');

    const usg = createIo(executor);
    expect(await runCli(['usage', '--json'], usg.io)).toBe(0);
    expect(JSON.parse(usg.getOut()).balanceCu).toBe(75.5);

    const prb = createIo(executor);
    expect(await runCli(['probe', '--gpu', 'auto', '--json'], prb.io)).toBe(0);
    expect(JSON.parse(prb.getOut()).cardChain).toEqual(['T4', 'L4']);

    const dir = mkdtempSync(join(tmpdir(), 'colab-cli-'));
    tempDirs.push(dir);
    const inputJsonl = join(dir, 'tasks.jsonl');
    const outJsonl = join(dir, 'out.jsonl');
    writeFileSync(
      inputJsonl,
      '{"id":"t1","prompt":"hello"}\n{"id":"t2","prompt":"world"}\n',
      'utf8',
    );

    const dry = createIo(executor);
    expect(await runCli(['shard', '--input', inputJsonl, '--workers', '2', '--dry-run'], dry.io)).toBe(0);
    expect(JSON.parse(dry.getOut()).stopReason).toBe('dry-run');

    const live = createIo(executor);
    expect(
      await runCli(
        ['shard', '--input', inputJsonl, '--out', outJsonl, '--workers', '2', '--gpu', 'T4', '--model', 'qwen2.5:14b'],
        live.io,
      ),
    ).toBe(0);
    const summary = JSON.parse(live.getOut());
    expect(summary.succeeded).toBe(2);
    expect(summary.allSessionsStopped).toBe(true);
    expect(readFileSync(outJsonl, 'utf8').trim().split('\n')).toHaveLength(2);

    const bad = createIo(executor);
    expect(await runCli(['bogus-cmd'], bad.io)).toBe(2);

    // Plain text doctor, usage, probe, stop, chat, generate, embed, and python/chat/embed shard modes
    const docTxt = createIo(executor);
    expect(await runCli(['doctor'], docTxt.io)).toBe(0);
    expect(docTxt.getOut()).toContain('Colab CLI OK');

    const usgTxt = createIo(executor);
    expect(await runCli(['usage'], usgTxt.io)).toBe(0);
    expect(usgTxt.getOut()).toContain('75.5 CU');

    const prbTxt = createIo(executor);
    expect(await runCli(['probe'], prbTxt.io)).toBe(0);
    expect(prbTxt.getOut()).toContain('reachable=true');

    const stopRes = createIo(executor);
    expect(await runCli(['stop', '--session=colab-compute', '--json'], stopRes.io)).toBe(0);
    expect(JSON.parse(stopRes.getOut()).stopped).toBe(true);

    const genCli = createIo(executor);
    expect(await runCli(['generate', '--prompt', 'hello', '--system', 'sys'], genCli.io)).toBe(0);
    expect(genCli.getOut().trim()).toBe('done');

    const chatExec: ColabExecutor = async (args, opts) => {
      if (args[0] === 'exec') {
        const s = opts?.stdin?.match(/__CC_START_[0-9a-f]+__/)?.[0] ?? '';
        const e = opts?.stdin?.match(/__CC_END_[0-9a-f]+__/)?.[0] ?? '';
        const m = opts?.stdin?.match(/b64decode\("([A-Za-z0-9+/=]+)"\)/);
        const payload = m?.[1] ? (JSON.parse(Buffer.from(m[1], 'base64').toString('utf8')) as Record<string, unknown>) : {};
        if ('model' in payload && !('path' in payload)) {
          return { code: 0, stdout: `${s}{"ok":true,"model":"m"}${e}`, stderr: '' };
        }
        if (payload.path === '/api/chat') {
          return { code: 0, stdout: `${s}{"status":200,"body":{"model":"m","message":{"content":"chat-ok"}}}${e}`, stderr: '' };
        }
        if (payload.path === '/api/embed') {
          return { code: 0, stdout: `${s}{"status":200,"body":{"model":"m","embeddings":[[0.5]]}}${e}`, stderr: '' };
        }
        return { code: 0, stdout: `${s}{"py":true}${e}`, stderr: '' };
      }
      return executor(args, opts);
    };

    const chatCli = createIo(chatExec);
    expect(await runCli(['chat', '--prompt', 'hi', '--system', 's'], chatCli.io)).toBe(0);
    expect(chatCli.getOut().trim()).toBe('chat-ok');

    const embCli = createIo(chatExec);
    expect(await runCli(['embed', '--input', 'hi'], embCli.io)).toBe(0);
    expect(JSON.parse(embCli.getOut()).embeddings).toEqual([[0.5]]);

    const pyScript = join(dir, 'worker.py');
    writeFileSync(pyScript, 'emit({"py": True})', 'utf8');
    const pyShard = createIo(chatExec);
    expect(
      await runCli(['shard', '--mode', 'python', '--script', pyScript, '--input', inputJsonl, '--out', outJsonl], pyShard.io),
    ).toBe(0);
    expect(JSON.parse(pyShard.getOut()).succeeded).toBe(2);

    const chatShard = createIo(chatExec);
    expect(await runCli(['shard', '--mode', 'chat', '--input', inputJsonl], chatShard.io)).toBe(0);
    expect(JSON.parse(chatShard.getOut()).succeeded).toBe(2);

    const embShard = createIo(chatExec);
    expect(await runCli(['shard', '--mode', 'embed', '--input', inputJsonl], embShard.io)).toBe(0);
    expect(JSON.parse(embShard.getOut()).succeeded).toBe(2);

    // Invalid flags & error formatting
    const badNum = createIo(executor);
    expect(await runCli(['shard', '--workers', 'nan', '--input', inputJsonl, '--json'], badNum.io)).toBe(2);
    expect(JSON.parse(badNum.getErr()).error).toBe('INVALID_INPUT');

    const noPrompt = createIo(executor);
    expect(await runCli(['chat'], noPrompt.io)).toBe(2);
    expect(noPrompt.getErr()).toContain('INVALID_INPUT');

    const noGenPrompt = createIo(executor);
    expect(await runCli(['generate'], noGenPrompt.io)).toBe(2);

    const noEmbedInput = createIo(executor);
    expect(await runCli(['embed'], noEmbedInput.io)).toBe(2);

    const noShardInput = createIo(executor);
    expect(await runCli(['shard'], noShardInput.io)).toBe(2);

    const noPyScript = createIo(executor);
    expect(await runCli(['shard', '--mode', 'python', '--input', inputJsonl], noPyScript.io)).toBe(2);

    const posChat = createIo(chatExec);
    expect(await runCli(['chat', '--shape', 'high-mem', '--', 'positional-hi'], posChat.io)).toBe(0);
    expect(posChat.getOut().trim()).toBe('chat-ok');

    const stopPlainFail = createIo(async () => ({ code: 1, stdout: '', stderr: 'fail' }));
    expect(await runCli(['stop', '--session', 'nope'], stopPlainFail.io)).toBe(1);
    expect(stopPlainFail.getOut()).toContain('Failed to stop');

    // Strict --shape, --mode, numeric bounds, and control-byte path rejection
    const badShape = createIo(executor);
    expect(await runCli(['probe', '--shape', 'ultra-ram'], badShape.io)).toBe(2);
    expect(badShape.getErr()).toContain('--shape must be "standard" or "high-mem"');

    const badMode = createIo(executor);
    expect(await runCli(['shard', '--input', inputJsonl, '--mode', 'bogus'], badMode.io)).toBe(2);
    expect(badMode.getErr()).toContain('--mode must be generate, chat, embed, or python');

    const badCap = createIo(executor);
    expect(await runCli(['probe', '--cap', '0'], badCap.io)).toBe(2);
    expect(badCap.getErr()).toContain('--cap must be > 0');

    const badMinBal = createIo(executor);
    expect(await runCli(['probe', '--min-balance', '-1'], badMinBal.io)).toBe(2);
    expect(badMinBal.getErr()).toContain('--min-balance must be >= 0');

    const badCtrlOut = createIo(executor);
    expect(await runCli(['shard', '--input', inputJsonl, '--out', 'bad\x00out.jsonl', '--dry-run'], badCtrlOut.io)).toBe(2);
    expect(badCtrlOut.getErr()).toContain('INVALID_INPUT');

    // Safe file/JSON read helpers return structured INVALID_INPUT (exit code 2)
    const missingInput = createIo(executor);
    expect(await runCli(['shard', '--input', join(dir, 'does-not-exist.jsonl'), '--dry-run'], missingInput.io)).toBe(2);
    expect(missingInput.getErr()).toContain('INVALID_INPUT');

    const malformedJsonl = join(dir, 'malformed.jsonl');
    writeFileSync(malformedJsonl, '{"id":"ok","prompt":"hi"}\n{not-valid-json\n', 'utf8');
    const badJsonl = createIo(executor);
    expect(await runCli(['shard', '--input', malformedJsonl, '--dry-run'], badJsonl.io)).toBe(2);
    expect(badJsonl.getErr()).toContain('INVALID_INPUT');
    expect(badJsonl.getErr()).toContain('line 2');

    const nonObjJsonl = join(dir, 'non-object.jsonl');
    writeFileSync(nonObjJsonl, '[1, 2, 3]\n', 'utf8');
    const badObj = createIo(executor);
    expect(await runCli(['shard', '--input', nonObjJsonl, '--dry-run'], badObj.io)).toBe(2);
    expect(badObj.getErr()).toContain('INVALID_INPUT');

    const missingScript = createIo(executor);
    expect(
      await runCli(['shard', '--mode', 'python', '--script', join(dir, 'missing.py'), '--input', inputJsonl, '--dry-run'], missingScript.io),
    ).toBe(2);
    expect(missingScript.getErr()).toContain('INVALID_INPUT');

    // Signal cleanup hooks are installed and cleanly uninstalled around chat/generate/embed
    const baselineSigint = process.listenerCount('SIGINT');
    const baselineSigterm = process.listenerCount('SIGTERM');
    let observedSignal = false;
    const hookCheckExec: ColabExecutor = async (args, opts) => {
      if (opts?.signal) observedSignal = true;
      return chatExec(args, opts);
    };
    const hookChat = createIo(hookCheckExec);
    expect(await runCli(['chat', '--prompt', 'hook-check'], hookChat.io)).toBe(0);
    expect(observedSignal).toBe(true);
    expect(process.listenerCount('SIGINT')).toBe(baselineSigint);
    expect(process.listenerCount('SIGTERM')).toBe(baselineSigterm);
  });

  it('resolves direct main entrypoint across both direct paths and symlinks (.bin/colab-compute)', () => {
    const dir = mkdtempSync(join(tmpdir(), 'colab-bin-link-'));
    tempDirs.push(dir);
    const targetFile = join(dir, 'cli-target.js');
    writeFileSync(targetFile, 'console.log("ok");\n', 'utf8');
    const targetUrl = pathToFileURL(targetFile).href;

    expect(isDirectMainModule(targetUrl, undefined)).toBe(false);
    expect(isDirectMainModule(targetUrl, '')).toBe(false);
    expect(isDirectMainModule(targetUrl, targetFile)).toBe(true);
    expect(isDirectMainModule(targetUrl, join(dir, 'nonexistent.js'))).toBe(false);
    if (process.platform === 'win32') {
      expect(isDirectMainModule(targetUrl, targetFile.toUpperCase())).toBe(true);
      expect(isDirectMainModule(targetUrl, targetFile.replace(/\\/g, '/'))).toBe(true);
    }

    const linkPath = join(dir, 'colab-compute-bin');
    let symlinkCreated = false;
    try {
      symlinkSync(targetFile, linkPath, 'file');
      symlinkCreated = true;
    } catch {
      // Unprivileged Windows without Developer Mode may disallow file symlinks; POSIX CI always runs this
    }
    if (symlinkCreated) {
      expect(isDirectMainModule(targetUrl, linkPath)).toBe(true);
    }

    // Real shipped dist/cli.js subprocess smoke check if already built
    const repoRoot = join(dirname(fileURLToPath(import.meta.url)), '..');
    const distCli = join(repoRoot, 'dist', 'cli.js');
    if (existsSync(distCli)) {
      const verOut = execFileSync(process.execPath, [distCli, '--version'], { encoding: 'utf8' }).trim();
      expect(verOut).toMatch(/^\d+\.\d+\.\d+$/);
    }
  });
});

// SPDX-License-Identifier: MIT

import { describe, expect, it } from 'vitest';
import {
  ColabComputeError,
  createDefaultColabExecutor,
} from '../src/index.js';

describe('createDefaultColabExecutor real subprocess transport', () => {
  it('pipes stdin, captures stdout, scrubs secrets from stderr, and handles non-zero exit', async () => {
    const execNode = createDefaultColabExecutor(process.execPath);
    const res = await execNode(
      [
        '-e',
        'let d=""; process.stdin.on("data",c=>d+=c); process.stdin.on("end",()=>{ process.stdout.write("OUT:"+d); process.stderr.write("ERR colab-runtime-proxy-token=supersecret123\\n"); });',
      ],
      { stdin: 'hello-colab', timeoutMs: 10_000 },
    );

    expect(res.code).toBe(0);
    expect(res.stdout).toBe('OUT:hello-colab');
    expect(res.stderr).toContain('colab-runtime-proxy-token=[REDACTED]');
    expect(res.stderr).not.toContain('supersecret123');

    const failRes = await execNode(['-e', 'process.exit(3)'], { timeoutMs: 10_000 });
    expect(failRes.code).toBe(3);
  });

  it('rejects with CLI_NOT_FOUND for nonexistent binary, TIMEOUT on hang, and ABORTED on AbortSignal', async () => {
    const missing = createDefaultColabExecutor('definitely-nonexistent-colab-binary-xyz-999');
    await expect(missing(['usage'])).rejects.toMatchObject({ code: 'CLI_NOT_FOUND' });

    const execNode = createDefaultColabExecutor(process.execPath);
    const alreadyAborted = new AbortController();
    alreadyAborted.abort();
    await expect(
      execNode(['-e', 'setTimeout(()=>{},5000)'], { signal: alreadyAborted.signal }),
    ).rejects.toMatchObject({ code: 'ABORTED' });

    const midAbort = new AbortController();
    setTimeout(() => midAbort.abort(), 80);
    await expect(
      execNode(['-e', 'setTimeout(()=>{},5000)'], { signal: midAbort.signal, timeoutMs: 10_000 }),
    ).rejects.toMatchObject({ code: 'ABORTED' });

    await expect(
      execNode(['-e', 'setTimeout(()=>{},5000)'], { timeoutMs: 100 }),
    ).rejects.toBeInstanceOf(ColabComputeError);

    await expect(
      execNode(['-e', 'process.stdout.write("x".repeat(4096))'], {
        maxBufferBytes: 512,
        timeoutMs: 5_000,
      }),
    ).rejects.toMatchObject({ code: 'EXEC_FAILED' });
  });
});

// SPDX-License-Identifier: MIT

import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');

describe('CI workflow cross-platform OS matrix contract', () => {
  const ciYml = readFileSync(join(ROOT, '.github', 'workflows', 'ci.yml'), 'utf8');

  it('runs verify across ubuntu-latest, macos-latest, and windows-latest', () => {
    expect(ciYml).toContain('runs-on: ${{ matrix.os }}');
    expect(ciYml).toMatch(/os:\s*\[ubuntu-latest,\s*macos-latest,\s*windows-latest\]/);
    expect(ciYml).toMatch(/node:\s*\[22,\s*24\]/);
  });

  it('scopes Codecov artifact uploads and Atlas checks to a single Ubuntu Node 22 leg', () => {
    expect(ciYml).toContain("COVERAGE_LEG: ${{ matrix.os == 'ubuntu-latest' && matrix.node == 22 &&");
    expect(ciYml).toContain("if: matrix.os == 'ubuntu-latest' && matrix.node == 22");
  });

  it('guards POSIX symlink and Windows CLI smoke checks by runner.os', () => {
    expect(ciYml).toContain("if: runner.os != 'Windows'");
    expect(ciYml).toContain("if: runner.os == 'Windows'");
    expect(ciYml).toContain('$PSNativeCommandUseErrorActionPreference = $true');
  });
});

#!/usr/bin/env node
// SPDX-License-Identifier: MIT

/**
 * Verifies `npm pack --dry-run --json` tarball size budget, required entrypoints,
 * and zero test/site/sourcemap/checkpoint leaks before publishing.
 */

import { execFileSync } from 'node:child_process';

const MAX_PACKED_BYTES = 100 * 1024; // 100 KiB compressed budget

const REQUIRED_PATHS = [
  'package.json',
  'README.md',
  'CHANGELOG.md',
  'SECURITY.md',
  'LICENSE',
  'dist/index.js',
  'dist/index.d.ts',
  'dist/cli.js',
];

const FORBIDDEN_PATTERNS = [
  /^tests\//,
  /^site\//,
  /^coverage\//,
  /^atlas\//,
  /^\.github\//,
  /\.map$/,
  /\.jsonl$/,
  /\.sigstore\.json$/,
  /\.env/i,
];

const npmCmd = process.platform === 'win32' ? 'npm.cmd' : 'npm';
const raw =
  process.platform === 'win32'
    ? execFileSync('cmd.exe', ['/d', '/s', '/c', `${npmCmd} pack --dry-run --json`], {
        encoding: 'utf8',
      })
    : execFileSync(npmCmd, ['pack', '--dry-run', '--json'], { encoding: 'utf8' });

const parsed = JSON.parse(raw);
const info = Array.isArray(parsed) ? parsed[0] : parsed;
if (!info || !Array.isArray(info.files)) {
  console.error('pack:check failed — unexpected `npm pack --dry-run --json` output');
  process.exit(1);
}

const paths = new Set(info.files.map((f) => f.path));
const errors = [];

if (typeof info.size === 'number' && info.size > MAX_PACKED_BYTES) {
  errors.push(`Packed tarball size ${info.size} B exceeds budget ${MAX_PACKED_BYTES} B.`);
}

for (const req of REQUIRED_PATHS) {
  if (!paths.has(req)) {
    errors.push(`Missing required tarball file: ${req}`);
  }
}

for (const p of paths) {
  for (const re of FORBIDDEN_PATTERNS) {
    if (re.test(p)) {
      errors.push(`Forbidden path leaked into npm tarball: ${p}`);
    }
  }
}

if (errors.length > 0) {
  for (const err of errors) {
    console.error(`[pack:check] ${err}`);
  }
  process.exit(1);
}

console.log(
  `[pack:check] OK — ${info.filename} (${(info.size / 1024).toFixed(1)} KiB packed, ${info.files.length} files)`,
);

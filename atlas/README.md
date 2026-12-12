# colab-compute: how it works

Mapped at 2026-12-12 from commit 2c1de67 by Atlas 1.29.0.

## What this is

6 parts, mostly TypeScript (19 files), JavaScript (3), CSS (2) and Astro (1). Work enters through 9 doors; the busiest is CI, which reaches 4 parts. It publishes to npm. It deploys a site to GitHub Pages. People run colab-compute. People import @mcptoolshop/colab-compute.

## What changed since 2026-12-11 (b8ec458)

- CI now also starts by hand.
- CI now also runs scripts/check-pack.mjs, site/astro.config.mjs and site/src/.
- Deploy site to GitHub Pages (.github/workflows/pages.yml) is a new door. It starts on a push to main touching 2 paths; or by hand. It runs site/astro.config.mjs and site/src/.
- And 2 more changes to doors.
- CHANGELOG.md is now read by .github/workflows/release.yml, scripts/check-pack.mjs and tests/version-alignment.test.ts.
- LICENSE is now read by scripts/check-pack.mjs.
- README.md is now read by scripts/check-pack.mjs.
- And 5 more new writers and readers of places.
- In src/cli.ts, `runCli` gained a step, `assertSafePath`, before `assertSafePath`.
- In src/cli.ts, `runCli` gained a step, `assertSafePath`, after `assertSafePath`.
- In src/cli.ts, `runCli` lost a step, `runShardedPythonBatch`.
- And 1 more change to the order of work.
- scripts is a new part, drawn from `scripts/**`.
- site is a new part, drawn from `site/**`.
- 23 files added and 25 changed content, across 6 parts.

## What comes in

1. **CI.** On a pull request to main; on a push to main; or by hand. Runs scripts/check-pack.mjs, src/cli.ts, site/astro.config.mjs and 9 more; builds src/.
2. **Release.** When a tag matching `v*` is pushed; or by hand. Runs scripts/check-pack.mjs and tests/; builds src/.
3. **Fuzz.** On a schedule (`23 7 * * 2`), Tuesday at 07:23 UTC; or by hand. Runs tests/fuzz.test.ts.
4. **Deploy site to GitHub Pages.** On a push to main touching 2 paths; or by hand. Runs site/astro.config.mjs and site/src/.
5. **CodeQL.** On a pull request to main; on a push to main; on a schedule (`17 6 * * 1`), Monday at 06:17 UTC. Runs no file this map can see.
6. **Dependency Review.** On a pull request to main. Runs no file this map can see.
7. **OpenSSF Scorecard.** On a `branch_protection_rule` event; on a push to main; on a schedule (`41 5 * * 3`), Wednesday at 05:41 UTC. Runs no file this map can see.
8. **@mcptoolshop/colab-compute** (the package people import). Loads src/index.ts.
9. **colab-compute** (a command people run). Runs src/cli.ts.

## What happens through CI

1. The workflow runs scripts/check-pack.mjs in scripts, site/astro.config.mjs and site/src/ in site, src/cli.ts in src, and tests/ in tests; it builds src/ in src.
   1. Inside src/cli.ts, `runCli` does, in order: `parseCardChain`, `ollama.ts` (3 steps) and `stopAllOwned` (ColabSessionManager).
   2. Or, when `parsed.command === 'usage'`, `runCli` does `readUsage` (ColabSessionManager) instead.
   3. Or, when `parsed.command === 'doctor'`, `runCli` does `readUsage` (ColabSessionManager) and `listSessions` (ColabSessionManager) instead.
   4. Or, when `parsed.command === 'probe'`, `runCli` does `probe` (ColabOllamaClient) instead.
   5. `runCli` returns early 3 more ways.
2. It uploads coverage to Codecov.
3. It scans for secrets with TruffleHog.

## Who reads the results

CI writes nothing this map can see.

## The other doors

**Release** runs scripts/check-pack.mjs and tests/, builds src/, uploads dist-tarballs/* and files named at run time to the release, and publishes to npm and creates a GitHub release (on a run by hand, only with dry_run false).

**Fuzz** runs tests/fuzz.test.ts and reaches src.

**Deploy site to GitHub Pages** runs site/astro.config.mjs and site/src/, and deploys the site.

**CodeQL** runs no file this map can see and scans code with CodeQL.

**Dependency Review** runs no file this map can see and reviews dependency changes.

**OpenSSF Scorecard** runs no file this map can see and uploads a SARIF report to code scanning.

**@mcptoolshop/colab-compute** (the package people import) loads src/index.ts.

**colab-compute** (a command people run) runs src/cli.ts.

## What breaks what

- **src** is imported only from tests, by 1 part (tests), and sits on the path of 5 doors.
- **tests** is imported by no other part and sits on the path of 3 doors.
- **scripts** is imported by no other part and sits on the path of 2 doors.
- **site** is imported by no other part and sits on the path of 2 doors.

## What tends to change together

No two source files changed together often enough to name.

Window: 180 days; a pair counts from 3 shared commits, since the window holds fewer than 30 qualifying commits.

## What no test touches

Every code part is imported by at least one test.

## Written but never read

No place this map can see is written, so none goes unread.

## Helpers that look duplicated

No two parts export a helper that looks alike.

## Generated, never hand-edited

Nothing in this repository writes to a tracked place this map can see.

## Hand-authored

People write .github/, the repository root, scripts/ and site/. Nothing in this repository writes to them.

## Where to start

.github/workflows/ci.yml → src/cli.ts → src/cards.ts → src/types.ts → src/ollama.ts → src/cli-transport.ts → src/secrets.ts

Read those in order to follow one pull request end to end.

Beside the path, src/cli.ts also calls src/session-manager.ts.

## What this map cannot see

- 5 writes and 8 reads go to a path their caller passes, not to this repository.
- 3 commands are built at run time and not followed.
- Statistics confidence is low: fewer than 30 qualifying commits in the window, and fewer than 25 source files reach 10 revisions.

Regenerate with `npx --yes @dogfood-lab/atlas map`.

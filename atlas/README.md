# colab-compute: how it works

Mapped at 2026-12-11 from commit b8ec458 by Atlas 1.29.0.

## What this is

4 parts, mostly TypeScript (16 files) and JavaScript (1). Work enters through 8 doors; CI, Release and Fuzz each reach 2 parts, and CI is followed because a pull request goes through it. It publishes a package to npm, chosen by the tag. People run colab-compute.

## What changed since the last map

This is the first map.

## What comes in

1. **CI.** On a pull request to main; on a push to main. Runs src/cli.ts and tests/; builds src/.
2. **Release.** When a tag matching `v*` is pushed. Runs tests/; builds src/.
3. **Fuzz.** On a schedule (`23 7 * * 2`), Tuesday at 07:23 UTC; or by hand. Runs tests/fuzz.test.ts.
4. **CodeQL.** On a pull request to main; on a push to main; on a schedule (`17 6 * * 1`), Monday at 06:17 UTC. Runs no file this map can see.
5. **Dependency Review.** On a pull request to main. Runs no file this map can see.
6. **OpenSSF Scorecard.** On a `branch_protection_rule` event; on a push to main; on a schedule (`41 5 * * 3`), Wednesday at 05:41 UTC. Runs no file this map can see.
7. **@mcptoolshop/colab-compute** (the package's entry, not published from here). Loads src/index.ts.
8. **colab-compute** (a command people run). Runs src/cli.ts.

## What happens through CI

1. The workflow runs src/cli.ts in src and tests/ in tests; it builds src/ in src.
   1. Inside src/cli.ts, `runCli` does, in order: `parseCardChain`, `ollama.ts` (3 steps) and `stopAllOwned` (ColabSessionManager).
   2. Or, when `parsed.command === 'usage'`, `runCli` does `readUsage` (ColabSessionManager) instead.
   3. Or, when `parsed.command === 'doctor'`, `runCli` does `readUsage` (ColabSessionManager) and `listSessions` (ColabSessionManager) instead.
   4. Or, when `parsed.command === 'probe'`, `runCli` does `probe` (ColabOllamaClient) instead.
   5. `runCli` returns early 2 more ways.

## Who reads the results

CI writes nothing this map can see.

## The other doors

**Release** runs tests/, builds src/, publishes a package to npm, chosen by the tag, creates a GitHub release, and uploads SHA256SUMS.txt and files named at run time to the release.

**Fuzz** runs tests/fuzz.test.ts and reaches src.

**CodeQL** runs no file this map can see and scans code with CodeQL.

**Dependency Review** runs no file this map can see and reviews dependency changes.

**OpenSSF Scorecard** runs no file this map can see and uploads a SARIF report to code scanning.

**@mcptoolshop/colab-compute** (the package's entry, not published from here) loads src/index.ts.

**colab-compute** (a command people run) runs src/cli.ts.

## What breaks what

- **src** is imported only from tests, by 1 part (tests), and sits on the path of 5 doors.
- **tests** is imported by no other part and sits on the path of 3 doors.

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

People write .github/ and the repository root. Nothing in this repository writes to them.

## Where to start

.github/workflows/ci.yml → src/cli.ts → src/cards.ts → src/types.ts → src/ollama.ts → src/cli-transport.ts → src/secrets.ts

Read those in order to follow one pull request end to end.

Beside the path, src/cli.ts also calls src/session-manager.ts and src/shard-pool.ts.

## What this map cannot see

- 4 writes and 7 reads go to a path their caller passes, not to this repository.
- 2 commands are built at run time and not followed.
- Statistics confidence is low: fewer than 30 qualifying commits in the window, and fewer than 20 source files reach 10 revisions.

Regenerate with `npx --yes @dogfood-lab/atlas map`.

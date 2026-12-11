# Ship Gate

- [x] Zero runtime npm dependencies (`"dependencies": {}`)
- [x] Node `>= 22` ESM + TypeScript declarations (`dist/index.d.ts`) + shipped CLI binary (`dist/cli.js`)
- [x] `npm run verify` green (`tsc --noEmit`, `eslint --max-warnings 0`, Vitest V8 `>= 90%` stmts / `>= 80%` branches, `tsc -p tsconfig.build.json`)
- [x] Property-based fuzzing (`fast-check`) on card parser, secret scrubber, shape args, and session/usage parsers
- [x] Real subprocess transport tests + real CLI binary smoke (`node dist/cli.js --version`, `cards`)
- [x] SHA-pinned GitHub Actions (`ci.yml`, `codeql.yml`, `dependency-review.yml`, `fuzz.yml`, `scorecard.yml`, `release.yml` OIDC + SBOM + Immutable Release)
- [x] `SECURITY.md`, `LICENSE` (MIT), `CONTRIBUTING.md`, `CHANGELOG.md`, `README.md`

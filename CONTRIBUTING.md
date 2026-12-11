# Contributing

Contributions are welcome! All commits must include a Developer Certificate of Origin sign-off (`git commit -s`).

## Local Verification

```bash
npm ci
npm run verify   # typecheck + eslint + vitest V8 coverage (>=90% stmts / >=80% branches) + build
```

All tests run at `$0.00` against deterministic fake executors and real local Node subprocesses — never commit tests that spend live Colab Compute Units.

## 1. Tool diagnostics

- [x] 1.1 Add failing privacy, outcome and readiness tests with `npx tsx --test tests/storage-timing.test.ts`.
- [x] 1.2 Instrument guarded storage tools. Verify with `npx tsx --test tests/{storage-timing,lifecycle-timing,memory-initialization}.test.ts` and `npm run check:production -- --upgrade`.

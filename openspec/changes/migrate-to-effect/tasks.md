## 1. Foundation

- [x] 1.1 Add `effect@4.2.1` as a runtime dependency
- [x] 1.2 Document Effect conventions in `AGENTS.md`
- [x] 1.3 Enforce subpath imports in `npm run check`

## 2. Subsystems

- [ ] 2.1 store-core on Effect
- [ ] 2.2 store-sqlite on Effect
- [ ] 2.3 sessions on Effect
- [ ] 2.4 llm orchestration on Effect
- [ ] 2.5 consolidation and flush on Effect
- [ ] 2.6 skills on Effect
- [ ] 2.7 platform (config, project, paths, migrations, initialization) on Effect
- [ ] 2.8 surface (`index.ts` runtime, tools, commands) on Effect

## 3. Verification

- [ ] 3.1 `npm run check`, `npm run check:min-sdk` and `npm run check:production` pass
- [ ] 3.2 Full test suite passes with no test changes
- [ ] 3.3 Startup benchmark within +60 ms of baseline
- [ ] 3.4 `openspec validate --all --strict` passes

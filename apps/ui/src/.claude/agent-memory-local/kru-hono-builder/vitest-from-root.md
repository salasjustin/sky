---

name: vitest-from-root
description: apps/api tests must run from the repo root (npx vitest run apps/api/...); run from apps/api the MSW setup isn't loaded and every launch test fails
metadata:
type: project
---

Run api tests from the repo root: `npx vitest run apps/api/src/<file>.test.ts`. Run from `apps/api`, the root `vitest.config.ts` (which wires the MSW server for the Sprites stub) isn't picked up, so every launch test fails with sprites "authentication failed" and `wire.sessions` stays empty. Route-only tests pass either way, which hides it.

**Why:** cost a debugging detour that looked like a regression across the whole launch suite.
**How to apply:** always invoke vitest from the worktree root for apps/api.

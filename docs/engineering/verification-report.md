# Verification report, 2026-11-28

Branch `engineering/release-hardening`, based on `origin/main` at `088c6c3`. Apple M3, 16 GB, macOS 27.2.1, Node
22.23.5, pnpm 10.15.1, Docker 29.9.3.

## Results

| Check | Command | Result |
| --- | --- | --- |
| Baseline on `088c6c3` | `pnpm lint typecheck test build`, `pnpm test:e2e` | Pass; 96 unit and integration tests; 55 browser tests, 2 skipped |
| Lint, typecheck | `pnpm lint`, `pnpm typecheck` | Pass |
| Build | `pnpm build` | Pass |
| Unit and integration | `pnpm test` | 112 passed (API 76, web 28, config 5, load test 3) |
| Browser | `pnpm test:e2e` | 56 passed, 2 skipped (screenshot generation) |
| Load matrix | [performance.md](../performance.md#measured-on-2026-11-28) | 42 of 42 runs passed |
| Migration rehearsal | [migration.md](../migration.md#rehearsal-on-2026-11-28) | Pass |
| Google sign-in | [googleSignIn.md](../googleSignIn.md) | Client accepted by Google; the project owner reports interactive sign-in works |
| Fault injection | [performance.md](../performance.md#results-on-2026-11-28) | Redis, database and 90 s outage scenarios pass; the control run without resync checks fails as expected |
| GitHub Actions, pull request [#4](https://github.com/sushildalavi/syncspace/pull/4), commit `35a2080` | lint, typecheck, unit tests, build, browser tests, Docker images | All three jobs passed |
| Dependency audit | `pnpm audit` | 12 advisories before, 1 after (`zod` 3, collection limits, not used by these schemas) |
| Secret scan of tracked files and history | pattern search | Nothing found |

## Defects found and fixed

Each was reproduced by a failing test first, except the dependency advisories.

1. A revoked or expired session could keep saving edits through an open socket if the revocation event was lost.
2. A resync request returned the whole document without checking session or access.
3. The Redis stream reader skipped events published between idle reads.
4. The browser's offline queue was keyed by document only, so the next account on a shared browser sent the previous
   person's unsent edits.
5. A post-sign-in `next` path containing a tab was an open redirect.
6. Unauthenticated sockets could buffer messages without limit.
7. Malformed ids and out-of-range versions returned server errors.

## Not verified

- A scripted smoke test of the full Compose stack. CI builds the images.
- No manual UI, responsive or screenshot review. Automated axe, keyboard and reflow tests run in the browser suite.
- No screen-reader testing.
- Several physical machines, and any production deployment.

## Known limitations

- Until the 15 s sweep, a socket whose revocation event was lost can still receive other people's updates.
- Queued offline edits stay unencrypted in the browser profile after sign-out. Entries in the old queue format are
  discarded on upgrade.
- Invitation and share emails are not rate limited beyond authentication.
- The latency cost of the new per-write session check has not been isolated.

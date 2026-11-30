# Background jobs — final local verification

**30 November 2026 (IST). Implemented locally; not deployed or enabled in production.**

Read the [teaching guide](/Users/softage/Designer%20Projects/starter/cadmium/backend/JOBS.md) and its linked line-by-line references for the implementation. This ledger separates current acceptance from earlier overlapping test runs.

## Final checks

| Check | Result | What it establishes |
| --- | --- | --- |
| Full Python suite, one invocation through the guarded temporary PostgreSQL runner | **473 passed, 1 skipped** | Includes actual PostgreSQL 16.2, actual RabbitMQ 4.2.9, Celery 5.7 worker processes, SQL/RLS/concurrency tests, native macOS STEP sandbox and API/runtime tests. The one skip is the optional real Redis cache lab; no Redis URL was provided. |
| Focused real SQL/queue integration after task-registration correction | **80 passed** | 61 SQL + 19 integration/safety cases; overlaps the full suite, not 80 additional unique tests. Explicit prefork regression passes. |
| Standalone Node converter | **32 passed** | Actual OCCT STEP geometry, Meshopt GLB, CPU PNG thumbnail and bounded input/output handling. |
| Frontend unit suite, final parent rerun | **100 passed** | Includes 27 jobs-specific cases. |
| Dedicated compiled jobs browser suite | **38 passed** | Desktop Chromium and Pixel 7 mobile-emulated Chromium; job stages, retry identity, TUS behavior, cancellation, downloads, notifications, responsive layout and old-flow fallbacks. Auth/API/TUS responses are fixtures. |
| Existing compiled viewer/platform browser suite, final credential-free rerun | **17 passed** | Guest gating, all sample GLBs, model operations/downloads, recording, featured fixture, mobile overflow, themes, assembly tree, section rendering and X-ray. No assertion was changed to make this run pass. |
| Real Next-to-FastAPI loopback smoke | **10 passed** | Gateway required/wrong-key denial, liveness, expected unconfigured readiness, disabled jobs capability through relay, session requirement, cross-origin write denial, no-store headers and retired F3D status/POST behavior. |
| Next production builds / strict TypeScript | **Passed** | New `/jobs` and `/jobs/[id]` routes compile. Final default `.next` type references restored after isolated build directories were used. |
| Source/configuration checks | **Passed locally** | Tracked whitespace check, targeted migration guards, Compose syntax/resource assertions and explanatory source-line coverage. This is not an image-build or remote CI result. |

The runtime and integration suites use a clearly labelled local **Auth/PostgREST/Storage HTTP emulation** backed by real SQL and fixture file bytes. They do not certify hosted Supabase behavior. Business integration cases on macOS use separate solo workers, plus an explicit prefork-process regression; not every scenario was repeated under prefork. Software-rendered browser screenshots and mobile emulation do not measure physical-phone GPU performance.

Existing warnings remain: HTTPX-based Starlette TestClient deprecation and the Vite configuration-loader compatibility warning. They were not suppressed to obtain a pass.

## Failures found and corrected

1. **Spawn/prefork task registration:** factory-local task definitions were not registered in a spawned Celery child. Tasks now live in an importable shared-task module included by the app. The previously failing native prefork regression passes.
2. **Server filename mismatch:** DEL, colon and overlong UTF-16 filenames could obtain upload reservations even though the converter rejected them. Server-mode reservation validation now rejects them before signing, with three passing normal regression cases instead of expected failures.
3. **CI database wiring:** a bridged database service conflicted with the intentionally strict loopback server-address test guard. CI now runs a new native packaged PostgreSQL cluster; the guard was not relaxed.
4. **Browser fixture wiring:** jobs tests require their fixed fake-auth origin and build-time public settings. They now have a dedicated production-build fixture/configuration and package command; legacy tests remain separate.
5. **Final legacy test configuration:** the first parent legacy run used a deliberately nonworking dummy Supabase URL and returned **16 passed / 1 failed**. The negative-login case expected a real invalid-credentials reply but received `Failed to fetch`. Rebuilding with cloud auth explicitly unconfigured made the intended offline branch applicable; the entire unchanged 17-case suite then passed. The first run is preserved, not relabelled successful. This is not evidence of live password/Google/email verification.

## Evidence

- [Real SQL/queue suite and reproduction](/Users/softage/Designer%20Projects/starter/cadmium/backend/docs/jobs/INTEGRATION.md).
- [Converter and actual sandbox probes](/Users/softage/Designer%20Projects/starter/cadmium/backend/docs/jobs/CONVERSION.md).
- [Compiled jobs browser JSON](/Users/softage/Designer%20Projects/starter/cadmium/artifacts/verification/jobs/cadmium-jobs-results.json).
- [Final legacy browser JSON](/Users/softage/Designer%20Projects/starter/cadmium/artifacts/verification/jobs/legacy-browser-final.json).
- [Initial legacy configuration-mismatch JSON](/Users/softage/Designer%20Projects/starter/cadmium/artifacts/verification/jobs/legacy-browser.json).
- [Desktop jobs inbox](/Users/softage/Designer%20Projects/starter/cadmium/artifacts/verification/jobs/cadmium-jobs-desktop-inbox.png).
- [Mobile light-theme inbox](/Users/softage/Designer%20Projects/starter/cadmium/artifacts/verification/jobs/cadmium-jobs-mobile-inbox-light.png).
- [Mobile original-upload form](/Users/softage/Designer%20Projects/starter/cadmium/artifacts/verification/jobs/cadmium-jobs-mobile-upload.png).
- [Desktop stage display](/Users/softage/Designer%20Projects/starter/cadmium/artifacts/verification/jobs/cadmium-jobs-desktop-progress.png).

The desktop/dark and mobile/light inbox screenshots were observed through Designer's image view. Generated evidence is local/ignored; source guides and fixtures remain the portable reproduction material.

## Production gates and deliberate boundaries

- Migration **009 has not been applied remotely**. Existing production accounts, files and deployments were not changed. Jobs admission defaults to `CADMIUM_JOBS_ENABLED=false`.
- Docker's daemon was unavailable: **no worker image/container run or Linux cgroup/sandbox qualification is claimed**. The image refuses startup if its required isolation is unavailable; there is no unsafe converter fallback.
- Real staging Supabase Auth/PostgREST/Storage, signed TUS authorization/CORS/expiry, large-file/resource-limit behavior, monitoring, supervision, backup/restore and broker HA need qualification.
- The CI workflow was authored but not pushed or executed remotely. No commits or deployments were made.
- Notifications are persistent **in-app only**. Transfer resume is **same-open-tab only**. A worker continues after the original is stored and its job is accepted, not after closing a tab mid-transfer.
- Server-side conversion currently supports STEP/STP originals; other formats preserve browser preparation. Guests and bundled samples preserve direct downloads. Full account ZIP export remains an HTTP stream, not a queued job.
- A model download becoming ready means its file is prepared; it does not mean a browser saved it to disk. Ready links recheck current permissions and expire.

All session-owned PostgreSQL clusters, Celery/HTTP/browser fixture processes and final Next/FastAPI regression servers were stopped. The disposable RabbitMQ broker and its EPMD were stopped, its listeners checked closed, and only its session-owned temporary runtime/data directory removed. The user project, source changes and review evidence remain intact.

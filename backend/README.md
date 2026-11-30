# Run and deploy the CADmium FastAPI backend

**Status:** implemented in the local checkout. The existing Vercel production release and Supabase data have not been changed. See the [HLD](HLD.md) and [LLD](LLD.md).

**Background jobs:** start with the [Celery/RabbitMQ basics and reliability tutorial](/Users/softage/Designer%20Projects/starter/cadmium/backend/JOBS.md), then the [every-line backend reference](/Users/softage/Designer%20Projects/starter/cadmium/backend/docs/jobs/BACKEND-LINES.md) and [worker startup/staging gates](/Users/softage/Designer%20Projects/starter/cadmium/backend/docs/jobs/OPERATIONS.md). The tutorial links the SQL, converter, frontend and test guides. Jobs are implemented/local-tested but default **off**; migration 009 and qualified long-running infrastructure are separate from the existing API setup below. Account ZIP export remains HTTP-based, not queued.

## Local development

Requirements: Node.js 24 for the frontend; Python 3.11+ and `uv` for the API. From the CADmium directory, start the API in one terminal:

```sh
cd backend
uv run --locked --python 3.11 uvicorn cadmium_api.main:app --host 127.0.0.1 --port 8015 --no-access-log
```

From the CADmium directory in another terminal:

```sh
npm ci
npm run dev
```

Open [the website](http://localhost:5175) and [FastAPI docs](http://127.0.0.1:8015/docs). Guest samples do not need credentials. `/healthz` is liveness; `/readyz` returns 503 without the required cloud config, and performs a small read-only Supabase query when configured. The existing app's OAuth/PKCE callback stays at `/auth/callback` on the **web** origin.

For account/upload work, use a **disposable Supabase project or authorized staging environment** with the existing migrations through 008. Export the test settings to the API process, or start it as `uv run --locked --python 3.11 --env-file ../.env.local uvicorn cadmium_api.main:app --host 127.0.0.1 --port 8015 --no-access-log` if that file points at the intended environment. Next automatically reads the project's `.env.local`. Do not run seeds, live test scripts, or maintenance against production while testing.

| Setting | Where it belongs |
|---|---|
| `NEXT_PUBLIC_SUPABASE_URL`, `NEXT_PUBLIC_SUPABASE_ANON_KEY`, `NEXT_PUBLIC_SITE_URL` | Next Auth; use the actual web origin for each environment. |
| `CADMIUM_API_URL` | Next server only; default local `http://127.0.0.1:8015`, HTTPS required on Vercel. |
| `CADMIUM_GATEWAY_SECRET` | Same high-entropy server-only value on Next and FastAPI; required by the hosted Next relay. Empty is for a loopback-only dev API. Cheap hosted smoke check: direct `/api/*` without this header must return 401. |
| `CADMIUM_REQUIRE_GATEWAY` | Set `true` on a public API host so the service refuses startup without a gateway key. The Docker image defaults to `true` and disables docs. |
| `SUPABASE_URL`, `SUPABASE_ANON_KEY`, `SUPABASE_SERVICE_ROLE_KEY` | API runtime. The first two fall back to the corresponding `NEXT_PUBLIC_` names for local compatibility. App requests use the public key and the verified caller; only privileged actions use the service key. |
| `CLOUDINARY_URL` or `CLOUDINARY_CLOUD_NAME`, `CLOUDINARY_API_KEY`, `CLOUDINARY_API_SECRET` | API runtime only. Photo uploads report unavailable without them. |
| `CRON_SECRET` | API validates operator calls; configure the matching Vercel/scheduler token on the scheduler. Never substitute the gateway secret. |
| `STORAGE_LIMIT_BYTES`, `CADMIUM_EXPOSE_DOCS` | API only; default byte allowance `2147483648`. Set `CADMIUM_EXPOSE_DOCS=false` in hosted production unless deliberately exposing schema discovery. |
| `CADMIUM_REDIS_URL`, `CADMIUM_REDIS_NAMESPACE`, `CADMIUM_REDIS_TTL_SECONDS` | API only, optional. Blank URL disables Redis. Namespace defaults to `local`; TTL defaults to 60 seconds. See the [Redis lesson and lab](REDIS.md) for what is cached and how to run it with no cloud credentials. |

## Release and rollback

1. **Prepare a separate HTTPS Python service** near the Supabase region. Use the locked Python environment above or the provided `Dockerfile` (`docker build -t cadmium-api ./backend`). Use the service's process manager and health check; keep request/access logs free of tokens. Neither container build nor hosting is required for local development.
2. **Stage the API and web preview.** Configure the shared gateway key, both origins, and staging-only credentials. Check readiness, block unauthenticated calls, then run the existing opt-in account/upload/revision/privacy checks against the disposable project. Verify real Google/email callback, signed file transfers, actual GLB and account ZIP streams, avatar replacement, and `GET /api/maintenance?dryRun=true`. Browser-host time and response limits must be exercised before promoting.
3. **Promote only after staging passes.** Resolve the existing Vercel authorization issue in the [legacy deployment guide](../DEPLOYMENT.md). Configure the API before deploying the web build. The GitHub Actions deploy job is gated by `CADMIUM_FASTAPI_CUTOVER=enabled` as a repository variable; set it only at cutover. Keep one maintenance schedule: the existing `/api/maintenance` cron now goes through the web relay. Do not add a second scheduler or run destructive jobs during a dual-stack smoke test.
4. **Roll back via the previous web deployment** if account/upload regressions or excessive latency appear. It still has the prior Node handlers and compatible database schema. Keep its environment available for rollback, and disable the new maintenance execution path first. Do not delete reservations, revert the DB, or overwrite accounts/files to roll back a code deploy.

## Verification commands

```sh
cd backend && uv run --locked --python 3.11 pytest -q
# From the CADmium directory: npm test && npm run build && npm run typecheck
# With both local processes up and Chromium installed:
# TEST_WITH_FIXTURE_FEATURED=1 npm run test:e2e
```

The CI workflow uses deterministic provider fixtures (no real Supabase/Cloudinary data) and a local Next-to-FastAPI smoke test. Existing live verification scripts are opt-in and for staging, not CI.

### Local verification — 26 November 2026

- **21 Python API tests and 73 TypeScript tests passed**, plus Next production build and strict type checking. API fixtures cover the upload/revision, access and signing, workspace/community, profile photo, export, and maintenance paths.
- **17 Chromium scenarios passed** with compiled Next.js connected to local FastAPI. Tests that need the featured assembly use the existing browser fixture; the landing cutaway tests also exercised the real API's credential-free 404 without a page error.
- Over real loopback HTTP, the Supabase SSR SDK created a fixture session cookie, Next relayed only the access token, and FastAPI read the signed-in profile through a local Auth/PostgREST fixture. Four additional negative assertions covered missing sessions, untrusted bearer input, inaccessible models and cross-origin writes.
- A clean, locked production-only Python environment started and passed liveness, readiness-without-cloud-config, gateway authorization and disabled-docs checks. **Docker image build was not verified** because the local Docker engine was unavailable. The Python host, real Supabase/Cloudinary operations, email/Google flows and production cutover still require staging verification.
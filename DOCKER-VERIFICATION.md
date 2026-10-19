# Docker verification — 2026-10-19

## Result

**Actual Docker image build and container tests passed**, not just a Dockerfile
review or a native Node build. Verification ran in an isolated GitHub Actions
Linux runner after the user explicitly approved using a test branch.

- [Successful verification run](https://github.com/ExoticMushboom101/cadmium/actions/runs/39249482885)
- [Source branch](https://github.com/ExoticMushboom101/cadmium/tree/docker/standalone-verification)
- Tested implementation commit: `a42cd9a2a3037a777872e177a3989ef5cbbf7c07`
- Runner: Ubuntu 24.04, Docker Buildx/BuildKit, **linux/amd64**.
- Image: `cadmium:verify`, **297,733,613 bytes** (about 284 MiB, unpacked).
- Image ID: `sha256:30a38b81b07fa9543d4190a0a4f545378c0ddcfbb06039ab726a0112e50a8bd8`
- Resolved Node base: `node:24-bookworm-slim@sha256:a5f4366e834695d5f363b920c104953a535d3a9864d1bdf74566a0ebe01daee5`
- Actual sent application build context: **13.98 MB**; no local credentials or
  pre-existing build outputs were sent.

The image was tested in the ephemeral runner and **was not pushed to a registry**.
The image ID above is not a registry pull reference. Build/tag/push commands are
in [DOCKER.md](DOCKER.md). Final documentation-only commits may follow the tested
implementation commit without changing the tested application or Docker files.

## Successfully tested

| Area | Evidence/result |
| --- | --- |
| Unit tests | 56 passed, including canonical-origin and container configuration validation |
| Build | Real multi-stage Docker build; clean `npm ci`, webpack/Next compilation, TypeScript, static generation and standalone tracing passed |
| Compose | Base file and HTTPS overlay parsed; actual hardened web service started and became healthy |
| HTTP/assets | 16 smoke assertions passed before and after restart: pages, auth disclosure, health, GLB/PNG/worker/WASM bytes, guest upload gate, cross-origin delete gate and safe callback redirect |
| Runtime hardening | 16 assertions passed: UID 1000/non-root, read-only root, writable cache/tmp tmpfs only, init, dropped capabilities, no-new-privileges, memory/log limits, mounted private key, missing-secret and config-drift refusal |
| Secret isolation | No service key in image environment/history or exported image layers; no local env/source/Git directories in final runtime |
| Supabase lifecycle | 71 live checks passed through the container: password login, profiles, signed uploads, validation/finalization, private/unlisted/public reads, downloads, annotations, saved models, quotas, browser dashboard, sign-out and deletion of metadata/files |
| Auth callback | 6 checks passed using a generated one-use token: canonical return destination, session cookies, authenticated API use, replay rejection, external redirect rejection and temporary-account cleanup |
| Viewer/worker | Planetary GLB rendered with 10 parts; real STL and GLB conversion workers returned GLB; malformed STEP was rejected; no captured page errors |
| Browser suite | Four additional Playwright scenarios passed: catalog filtering/search/reset, sample model inventories, real invalid-login response, theme persistence/reduced motion |
| TLS proxy config | Caddy parsed and validated the supplied Caddyfile with a placeholder domain; no public certificate request made |
| Shutdown/restart | `docker compose stop` sent SIGTERM; Next exited with 143 in under one measured second (no forced kill). Restart became healthy and all 16 HTTP smoke assertions passed again |
| Cleanup | Test containers/network and runtime secret file removed. Disposable Supabase users, models, reservations, annotations/saves and files cleaned up |

The callback test verifies server behavior without sending email or completing
Google consent. Its success must not be represented as SMTP/OAuth-provider
end-to-end certification for a new domain.

## Explicitly not tested or performed

- **No independent public deployment**, registry publication, DNS change,
  Vercel redeployment or production branch merge.
- No new-domain Google consent, email delivery or Supabase callback allowlist
  change. These require the operator to configure the new host while retaining
  the Vercel callback entry.
- No live public ACME certificate issuance or public HTTPS traffic through Caddy.
  The Caddy configuration was validated, not publicly deployed.
- ARM64/multi-architecture image execution was not tested. The buildx command is
  documented, but the verified container architecture is AMD64 only.
- Successful STEP/IGES/BREP/FBX/3MF conversions were not rerun in the container
  suite. Their code/assets remain unchanged and are included; tested conversion
  cases were STL/GLB plus malformed STEP rejection.
- No sustained-load, peak-memory, long in-flight request shutdown, zero-downtime
  rolling deployment, image CVE certification, Lighthouse or GPU FPS benchmark.
- `/api/health` is liveness, not ongoing Supabase availability/readiness.

## Existing Vercel deployment protected

The `main` branch remained at `119f7316da29526f2773c1bfe01c2930c3d0d7e6` during
verification. No changes were made to `vercel.json`, either existing deployment/
check workflow, Vercel project settings or production credentials. Only the
`docker/standalone-verification` branch was pushed. The public Vercel homepage
returned HTTP 200 during the check.

A separate `docker-verification` GitHub environment holds the test Supabase
credentials as encrypted secrets and is restricted to this test branch. The
Docker workflow has no registry push or Vercel deploy step. It never runs on
pull requests/untrusted branches. To repeat tests on a later branch, deliberately
review the workflow guard and environment restrictions; do not expose the test
credentials to arbitrary pull requests. A staging Supabase project is preferable
for future destructive or load tests.

## Local tooling limitation and side effects

The workstation had no Docker engine or connected remote. Homebrew installed
Docker CLI, Compose, Buildx, Colima and Lima for a local verification attempt;
Colima's VM image download failed/stalled. No local VM or Docker service was
running afterward, and the existing Docker context was not switched. The local
installation attempt is **not** the evidence for container success—the linked
GitHub Actions run is.

## Evidence retention

The GitHub run's `docker-verification` artifact contains sanitized image/runtime,
auth-callback, worker and live-lifecycle JSON. Its artifact retention is seven
days. A copy and the workflow log are stored under the workspace's ignored
`artifacts/verification/docker/ci-run-39249482885` area. Credentials, auth cookies,
image archives and secret files were not included in the uploaded artifact.

# CADmium: independent Docker deployment

This packages the **existing application**, not a static export. Next.js pages,
Node API routes, auth callbacks, signed uploads/downloads and browser CAD workers
remain enabled. It does **not** deploy anything automatically, change Vercel,
create a database, migrate data, or publish an image to a registry.

## Architecture and portability audit

- **Next.js 16 / React 19 / Node 24**, App Router and webpack. The image uses
  Next's opt-in `output: 'standalone'` and copies traced runtime dependencies,
  `.next/static` and the complete `public` directory. No development dependencies,
  source environment files, tests, Git history or local verification captures
  are copied into the final image.
- **Frontend/WebGL:** Three.js/R3F scenes, local fonts, six original GLBs,
  thumbnails, OpenCascade JS/WASM, Draco decoders and conversion workers are
  served from the image. Model conversion and thumbnail rendering run in the
  user's browser, not on the server; the container does not need a GPU.
- **Database/auth:** the existing Supabase project provides Postgres/PostgREST,
  Auth (email/password, email links, Google), RLS, profile trigger and upload
  quota RPC. Server routes use cookie-backed Supabase sessions and server-only
  storage administration. The web container is stateless.
- **Uploads:** `/api/uploads` issues signed tokens and finalizes validated files.
  File bytes go **directly from the browser to Supabase Storage**, not to a local
  disk or Vercel Blob. Originals, optimized GLBs and thumbnails remain in the
  private Supabase `models` bucket. `/api/models/[id]` authorizes reads before
  signing downloads and verifies ownership before deleting files.
- **Vercel-only settings:** `vercel.json` specifies build/install commands and
  serverless 60-second budgets. There are no Vercel SDK, Blob, KV, cron, Edge-only,
  queue or filesystem-persistence integrations to replace. Docker instead runs
  a long-lived Node HTTP server; the optional Caddy proxy allows 75 seconds for
  upstream response headers. The existing app's 100 MiB upload validation and
  Supabase bucket/quota limits are unchanged. `MAX_UPLOAD_BYTES` was only a stale
  example setting: it is not consumed by the application.
- **Auth/proxy adaptation:** both successful and failed server callbacks now
  redirect to configured `NEXT_PUBLIC_SITE_URL`, not an internal container URL.
  The delete-origin guard uses the same origin. Untrusted `X-Forwarded-Host`
  headers cannot choose the callback destination. Vercel uses the same existing
  public setting; its workflow and configuration remain untouched.
- **Persistence:** no local upload/database volume. Next's cache and `/tmp` use
  bounded writable tmpfs mounts; everything else is read-only in Compose. Caddy's
  certificate/account data gets dedicated volumes in the optional TLS overlay.

**Independent of Vercel does not mean independent of Supabase.** Keeping the same
Supabase project preserves existing users/models. A separate Supabase project
requires a deliberate Auth/database/Storage migration. Plain PostgreSQL alone
cannot replace Supabase Auth, Storage and PostgREST; those services must remain
reachable. Outbound HTTPS to Supabase is required from both browser and server.

## Files

- [Dockerfile](Dockerfile): cached multi-stage Debian slim build, non-root runtime.
- [.dockerignore](.dockerignore): source allowlist excluding credentials/captures.
- [compose.yaml](compose.yaml): image/build, secret mount, resource/log limits,
  health check, read-only filesystem and graceful stop period.
- [compose.https.yaml](compose.https.yaml) and [Caddyfile](docker/Caddyfile): optional
  HTTPS ingress for a public server; not needed behind managed platform ingress.
- [.env.example](.env.example): placeholders only.
- [HTTP smoke test](scripts/verify-docker-http.mjs): read-only deployed-image probe.

## Prerequisites

Docker Engine/Desktop with BuildKit, Docker Compose v2+, and a registry account
if pushing an image. The examples assume a POSIX shell. Use at least 2 CPUs and
3-4 GiB RAM for builds; start the web runtime with 1 GiB RAM and measure under your
load. It does not have to run on the build machine.

Node base images are selected with `NODE_IMAGE` (default
`node:24-bookworm-slim`), and the lockfile pins application dependencies. Rebuild
regularly for OS/Node security updates. For audited releases, record the resolved
base digest and use `NODE_IMAGE=node:24-bookworm-slim@sha256:YOUR_VERIFIED_DIGEST`.
Never substitute a digest copied from an unrelated architecture/image.

## 1. Prepare public settings and the runtime secret

The Docker setup is on an isolated branch, not deployed to Vercel. For a fresh
checkout, authenticate Git for the private repository, then:

```sh
git clone --branch docker/standalone-verification \
  https://github.com/ExoticMushboom101/cadmium.git
cd cadmium
```

From the **cadmium repository root**:

```sh
cp .env.example .env.docker
chmod 600 .env.docker
```

Edit `.env.docker` (ignored by Git and Docker build context):

```dotenv
NEXT_PUBLIC_SUPABASE_URL=https://YOUR_PROJECT.supabase.co
NEXT_PUBLIC_SUPABASE_ANON_KEY=YOUR_ANON_JWT_OR_PUBLISHABLE_KEY
NEXT_PUBLIC_SITE_URL=https://cad.example.com
CADMIUM_IMAGE=cadmium:1.0.0
HOST_PORT=3000
BIND_ADDRESS=127.0.0.1
SUPABASE_SERVICE_ROLE_KEY_PATH=/etc/cadmium/supabase-service-role-key
# Only needed with the Caddy overlay:
PUBLIC_HOST=cad.example.com
ACME_EMAIL=ops@example.com
```

Do not leave `NEXT_PUBLIC_SITE_URL=http://localhost:5175` for a Docker deployment.
For a local trial use `http://localhost:3000`. Production requires HTTPS and an
origin without a path/query/fragment. The new origin requires a **new build**.

### Build-time versus runtime

| Setting | Build | Runtime | Purpose |
| --- | --- | --- | --- |
| `NEXT_PUBLIC_SUPABASE_URL` | Required | Must match build | Browser and server Supabase endpoint |
| `NEXT_PUBLIC_SUPABASE_ANON_KEY` | Required | Must match build | Public anon/publishable key, protected by RLS |
| `NEXT_PUBLIC_SITE_URL` | Required | Must match build | Public auth callback/canonical origin |
| `SUPABASE_SERVICE_ROLE_KEY` | **Never** | Required, or `_FILE` | Private Supabase server credential |
| `SUPABASE_SERVICE_ROLE_KEY_FILE` | Never | Alternative to key env | Mounted secret path, used by container bootstrap |
| `SUPABASE_SERVICE_ROLE_KEY_PATH` | Never | Compose host setting | Source file to mount into container |
| `PORT` | No | Default 3000 | Container HTTP port; use 1024-65535 |
| `HOSTNAME` | No | `0.0.0.0` | Accept traffic on container interfaces |

`NEXT_PUBLIC_*` values are compiled by Next.js into browser JavaScript. They are
**not secret**, but must be correct at image build time. Runtime changes cannot
rewrite those bundles. A public configuration manifest in the image restores
matching server settings and startup rejects mismatched overrides. Build a new
image to change Supabase project, public key or external domain. The private
service-role key can be rotated at runtime without rebuilding.

Startup fails closed if configuration is missing, an anon key is mistakenly used
as the server credential, a service-role key is passed as a public key, or both
secret-env and secret-file modes are set. These checks validate configuration
shape, not token signatures or backend availability; Supabase is the authority.

### Secret file (Compose)

Use your existing Supabase server credential or provision it through your host's
secret manager. **Do not put it in a build ARG, Dockerfile, public variable, Git,
image tag or shell command line.** On a Linux server, place a file containing only
the key plus an optional final newline; for example, starting from an existing
private file:

```sh
sudo install -d -m 0750 -o 1000 -g 1000 /etc/cadmium
sudo install -m 0400 -o 1000 -g 1000 /secure/source/supabase-key \
  /etc/cadmium/supabase-service-role-key
```

The file must be readable by container UID 1000. Local Compose secrets are
read-only bind mounts, **not an encrypted secret vault**; protect host access and
backups. Keep secret files outside the repository. For managed platforms without
file mounts, supply `SUPABASE_SERVICE_ROLE_KEY` through their runtime secret UI
and leave `_FILE` unset. Never expose it via a `NEXT_PUBLIC_` name.

`DATABASE_URL`, Google client ID/secret, GitHub tokens and Vercel tokens are **not
needed in this image**. The DB URL is for explicit admin/preflight scripts only;
Google credentials stay in the Supabase provider configuration.

## 2. Configure authentication without disrupting Vercel

In Supabase Authentication -> URL Configuration, **add**, do not replace, the
new site's callback pattern:

```text
https://cad.example.com/auth/callback**
```

The application includes `?next=...`, hence the narrowly scoped trailing
wildcard. Keep the existing Vercel callback entry. For local testing also allow
`http://localhost:3000/auth/callback**` if testing actual email/Google round trips.
Do not add a global wildcard or every hosting-provider subdomain.

Supabase has one default Site URL per project. Leave the working Vercel Site URL
unchanged while validating the new host. This app sends explicit callback URLs;
add them to the allowlist. Only change the global default during an intentional
cutover, considering your email templates and other clients. Google's Authorized
redirect URI remains `https://YOUR_PROJECT.supabase.co/auth/v1/callback`, not the
new web domain. Configure SMTP, Google consent/publishing settings and any
allowed web origins in the corresponding provider dashboards.

No Supabase setting, Vercel environment value, DNS record or remote database
schema is changed by the Docker startup. **Do not run seeds or setup SQL at
container boot.** Existing migrations and source scripts remain available for
explicit administration, outside the runtime image.

## 3. Build and test locally

For local testing set `NEXT_PUBLIC_SITE_URL=http://localhost:3000` before building.
The secret file must exist as described above.

```sh
docker compose --env-file .env.docker config --quiet
docker compose --env-file .env.docker build --pull web
docker compose --env-file .env.docker up -d --no-build --wait --wait-timeout 180
curl --fail http://localhost:3000/api/health
node scripts/verify-docker-http.mjs http://localhost:3000
docker compose --env-file .env.docker ps
docker compose --env-file .env.docker logs --tail=100 web
```

Do not run verbose `docker compose config` into public logs if runtime credentials
are ever added directly to its environment. Current Compose forwards only public
values and a secret **path**, not the secret bytes.

### Direct Docker build (without Compose)

Export **only the three public settings** in your build shell; values below are
placeholders, not credentials to use:

```sh
export NEXT_PUBLIC_SUPABASE_URL=https://YOUR_PROJECT.supabase.co
export NEXT_PUBLIC_SUPABASE_ANON_KEY=YOUR_ANON_JWT_OR_PUBLISHABLE_KEY
export NEXT_PUBLIC_SITE_URL=https://cad.example.com

docker build --pull \
  --build-arg NEXT_PUBLIC_SUPABASE_URL \
  --build-arg NEXT_PUBLIC_SUPABASE_ANON_KEY \
  --build-arg NEXT_PUBLIC_SITE_URL \
  --tag cadmium:1.0.0 .
```

The builder does not receive the service-role key. Build context is allowlisted
and never includes `.env.local`, `.env.docker`, `.git`, `.vercel`, test captures,
secret directories, existing `.next*` outputs or unrelated workspace apps.

## 4. Tag and push an image

Example GitHub Container Registry (the same steps apply to another OCI registry):

```sh
# Use an immutable release tag, not just latest. Lowercase registry owner name.
IMAGE=ghcr.io/exoticmushboom101/cadmium:1.0.0
docker tag cadmium:1.0.0 "$IMAGE"
# Interactive password prompt: supply a registry token with write:packages.
# For CI use its secret manager with docker login --password-stdin.
docker login ghcr.io --username ExoticMushboom101
docker push "$IMAGE"
docker image inspect "$IMAGE" --format '{{json .RepoDigests}}'
```

Private GHCR packages require a registry login with read access on the server.
Nothing in this change creates a registry package or pushes one automatically.
Record the pushed digest and deploy that immutable digest when possible.

An ARM laptop builds ARM64 by default; most x86 servers need AMD64. Either build
on the target CPU architecture or use Buildx with emulation/native builders:

```sh
docker buildx create --name cadmium-builder --use --bootstrap
docker buildx build --platform linux/amd64,linux/arm64 \
  --build-arg NEXT_PUBLIC_SUPABASE_URL \
  --build-arg NEXT_PUBLIC_SUPABASE_ANON_KEY \
  --build-arg NEXT_PUBLIC_SITE_URL \
  --tag ghcr.io/exoticmushboom101/cadmium:1.0.0 --push .
```

Buildx may require extra memory and emulation support. The verification report
states which architecture was actually tested; do not treat a documented
multi-platform command as proof that every architecture was executed.

## 5. Deploy to an independent host

### Managed Docker platform

Configure the published image/digest, port **3000**, public HTTPS domain,
`HOSTNAME=0.0.0.0`, runtime `SUPABASE_SERVICE_ROLE_KEY` from the platform secret
manager, and `/api/health` as HTTP liveness path. The image already holds the
three public values; omit overrides or provide identical values. Set at least a
90-second termination grace period and a proxy request timeout of 75 seconds.
Route all paths, including `/api`, `/auth`, `/_next`, `/occt` and `/models`, to the
container. Preserve the external Host and HTTPS forwarding headers and do not
cache auth/model API responses. Do not rewrite it as an SPA/static-only site.

### VPS with an existing reverse proxy

Copy `compose.yaml` and your ignored `.env.docker` to a deployment directory on
the server, supply the protected runtime secret file, and set `CADMIUM_IMAGE` to
the registry image/tag/digest. Public env values must match the built image.
`--no-build` ensures the server runs the registry artifact rather than rebuilding.

```sh
docker login ghcr.io --username ExoticMushboom101
docker compose --env-file .env.docker pull web
docker compose --env-file .env.docker up -d --no-build --wait --wait-timeout 180
curl --fail http://127.0.0.1:3000/api/health
```

Default binding is loopback only. Point your existing HTTPS reverse proxy at
`127.0.0.1:3000`. If your platform must expose the port externally, deliberately
set `BIND_ADDRESS=0.0.0.0` and restrict it with a firewall/private network; do not
serve production auth over raw HTTP.

### VPS with the included automatic HTTPS proxy

Also copy `compose.https.yaml` and `docker/Caddyfile`. Point the chosen DNS A/AAAA
records at this server, make TCP 80/443 reachable, and set `PUBLIC_HOST` and
`ACME_EMAIL`. `PUBLIC_HOST` must match the hostname in the baked HTTPS site URL.
Do not repoint the existing Vercel domain during a side-by-side trial.

```sh
docker compose --env-file .env.docker \
  -f compose.yaml -f compose.https.yaml pull
docker compose --env-file .env.docker \
  -f compose.yaml -f compose.https.yaml up -d --no-build --wait --wait-timeout 180
curl --fail https://cad.example.com/api/health
node scripts/verify-docker-http.mjs https://cad.example.com
```

Caddy obtains/renews certificates and proxies all paths to `web:3000`. Certificate
volumes persist across restarts. Never run `down -v` casually: it deletes those
volumes. Public ACME issuance requires real DNS and is not proven by local tests.

## Operations, safety and acceptance checks

- `/api/health` is uncached process **liveness**, not database readiness. Bootstrap
  checks configuration, not a live Supabase query. Monitor Auth/PostgREST/Storage
  separately so a backend outage does not cause a container restart storm.
- Logs use stdout/stderr. Compose rotates Docker json-file logs (3 x 10 MiB).
  Caddy operational logs also use stdout/stderr; access logs are off by default
  because auth queries can contain one-time codes. Never log cookies, signed
  URLs, auth callback queries, request bodies or environment dumps.
- `init: true` plus a direct Node entry point preserves signals. Next's own
  SIGTERM/SIGINT handler closes the listener and drains requests. Compose waits
  90 seconds before a forced kill. The current Next version may exit **143** on
  a normal SIGTERM; distinguish this from exit 137/OOM/SIGKILL.
- `restart: unless-stopped` restarts exited processes. Docker does **not** restart
  a merely unhealthy running container automatically; use host monitoring or an
  orchestrator for that behavior.
- Stateless replicas share Supabase records/storage, not local files. Use the
  same image digest/settings for replicas and check capacity/connection limits.
  Quota is enforced atomically in Postgres. No in-memory upload/session store
  needs a sticky load balancer. Zero-downtime rolling upgrades are the hosting
  platform's responsibility; single-container Compose replacement can interrupt
  requests. Allow drains and test uploads during release validation.
- Health alone is not acceptance: test a real account login, upload, conversion,
  download, visibility changes, saved models and deletion; verify a second user
  and guests cannot access private files. Check Google/email callbacks on the
  **new** domain and ensure Vercel still works in parallel.
- Do not run live integration tests concurrently. They create disposable remote
  users/files and clean them up; use a staging Supabase project for destructive
  or load testing. `npm run test:live` uses local credentials and a host running
  Node, not the slim runtime image.

```sh
npm test
TEST_BASE_URL=http://localhost:3000 npm run test:live
VERIFY_BASE_URL=http://localhost:3000 \
  node --env-file=.env.local --import tsx scripts/verify-auth-callback.ts --run-live
# Read-only browser suite (choose the target origin):
TEST_BASE_URL=http://localhost:3000 npm run test:e2e
```

To update, build/push a new immutable tag, change `CADMIUM_IMAGE`, then `pull` and
`up -d --no-build --wait`. To roll back, restore the previous compatible image
**and public config**, then repeat. No rollback command should drop or seed the
database. Preserve Supabase backups and storage lifecycle policies separately.

## Verification status

See [the Docker verification report](DOCKER-VERIFICATION.md) for the final tested
build, runtime controls, auth/storage checks, limitations and exact test engine.
Creating these files is not a claim that a registry push, public DNS cutover or
independent hosting deployment has happened.

# Background jobs operations

## Lifecycle: start, drain, stop, and recover

**Status — 30 November 2026 (IST): source wiring and local verification, not a deployment.** The Docker daemon is unavailable; the image has **not been built or run**. The authored GitHub workflow is **unpushed and unexecuted remotely**. The verification-wiring follow-up passed **473 Python tests / 1 expected optional-Redis skip** using a fresh native loopback PostgreSQL cluster and real RabbitMQ, plus **38 compiled desktop/mobile jobs browser cases** using isolated HTTP/auth/TUS fixtures. Exact boundaries and earlier checks are recorded below. Keep `CADMIUM_JOBS_ENABLED=false` on the API until the Linux/container and real staging gates pass. Commands in this lifecycle section are future operator instructions, not actions performed by this workstream.

### Start in this order

1. Review the unchanged runtime, migrations, and this runbook. Arrange a backup/restore rehearsal and a short write-quiescent migration window. Run migration 009's explicit read-only check first; apply only with separate authorization, as described below. Do not start by pointing a test fixture at an existing database.
2. Qualify a **Linux** host/runtime that permits non-setuid Bubblewrap under a confined policy, with the actual worker image, non-root identity, read-only root, dropped capabilities, and resource limits. Run the preflight before allowing any job consumer to start. An unsupported host is a blocker, not permission to weaken isolation.
3. Provision an isolated RabbitMQ vhost and explicit non-guest credentials. Start the broker before consumers/publisher. In production, use a separately operated HA broker with verified TLS; the Compose file here is local development only.
4. Configure **workers and dispatcher** with jobs enabled, the existing HTTPS Supabase origin and public/service-role keys, and their broker URL. Keep the **API's separate setting false** during qualification. Start one model consumer, one export consumer, one notification consumer, then the dispatcher; no Celery beat process is needed.
5. Verify real prefork task execution, model conversion/CPU thumbnail, completion/outbox/notification, duplicate delivery, pinned downloads, access revocation, and recovery. A RabbitMQ ping, process listing, or API readiness response does not prove those paths work.
6. Enable the flag only on an explicitly approved **staging API** for browser acceptance against real signed TUS/Storage/CORS. Production stays off. Enable production only after the remaining gates are resolved and deployment is separately authorized.

The exact process commands, from the backend working directory or `/app` inside the image, are:

```sh
celery -A cadmium_api.worker:app worker --pool=prefork -c 1 -Q cadmium.model-processing
celery -A cadmium_api.worker:app worker --pool=prefork -c 1 -Q cadmium.exports
celery -A cadmium_api.worker:app worker --pool=prefork -c 1 -Q cadmium.notifications
python -m cadmium_api.dispatcher
```

These are **four separate processes**, not a single consumer of all queues. If `CADMIUM_QUEUE_NAMESPACE` changes, change all three `-Q` prefixes together. The image's default model command and Compose's other commands perform that substitution. Use the image entrypoint; it runs the fail-closed preflight before `exec`, preserving shutdown signals. These CLI examples are not a substitute for the outer resource/security controls.

### Local Compose, only on a qualified host

Use an isolated operator shell, with shell tracing disabled. Do not source an application dotenv file. Generate credentials in memory; do not paste resulting values into source, tickets, command arguments, screenshots, or this document:

```sh
export CADMIUM_RABBITMQ_USER="cadmium_$(openssl rand -hex 8)"
export CADMIUM_RABBITMQ_PASSWORD="$(openssl rand -hex 32)"
export CADMIUM_RABBITMQ_VHOST=cadmium-local
export CADMIUM_QUEUE_NAMESPACE=cadmium
export CADMIUM_BROKER_URL="amqp://${CADMIUM_RABBITMQ_USER}:${CADMIUM_RABBITMQ_PASSWORD}@rabbitmq:5672/${CADMIUM_RABBITMQ_VHOST}"
```

From the CADmium root, use `docker compose --env-file /dev/null -f backend/compose.jobs.yml` as the command prefix below. A supported standalone `docker-compose` accepts the same arguments if the plugin is absent. `--env-file /dev/null` prevents implicit Compose dotenv loading; the operator must also avoid inherited `COMPOSE_ENV_FILES` or unrelated application configuration. `rabbitmq` is the **container network hostname**, not the URL hostname for a native host-side worker. A native approved client uses `127.0.0.1` and the published AMQP port instead.

```sh
# Parse only; use --quiet whenever real operator credentials are present.
docker compose --env-file /dev/null -f backend/compose.jobs.yml --profile jobs config --quiet
# Requires a daemon; NOT executed or verified here.
docker compose --env-file /dev/null -f backend/compose.jobs.yml build model-worker
# Trusted isolation probe only: no broker start, cloud access, or job processing.
docker compose --env-file /dev/null -f backend/compose.jobs.yml --profile jobs run --rm --no-deps \
  --entrypoint /app/.venv/bin/python model-worker /app/scripts/check_worker_sandbox.py
# Broker alone does not activate the opt-in jobs profile.
docker compose --env-file /dev/null -f backend/compose.jobs.yml up -d rabbitmq
```

Only after all prerequisites are met, supply the approved **staging** `SUPABASE_URL`, `SUPABASE_ANON_KEY`, and `SUPABASE_SERVICE_ROLE_KEY` through the operator's secret mechanism. Set `CADMIUM_JOBS_ENABLED=true` in this worker shell, not in the still-disabled API's environment, then:

```sh
docker compose --env-file /dev/null -f backend/compose.jobs.yml --profile jobs up -d \
  model-worker export-worker notification-worker dispatcher
```

The local broker exposes only `127.0.0.1:5673` (AMQP) and `127.0.0.1:15673` (management) by default; workers expose no ports. No host directories or Docker socket are mounted. Broker data has a named persistent volume and a stable hostname. **Changing bootstrap user/password/vhost environment variables does not rotate an existing persisted RabbitMQ installation.** Use the broker's approved credential-rotation procedure; do not delete its volume to repair authentication. The local management account/password are never production defaults.

All local services deliberately use `restart: "no"`, so this file does not create an automatically restarting global service. A production platform needs an explicitly reviewed supervisor/restart policy and its own secret, network, storage, health, backup, and HA configuration. Do not deploy this local file as production infrastructure.

### Drain and stop

1. Stop new admissions by setting the **API's** jobs flag false and letting clients refresh capabilities. This also makes job/inbox routes unavailable; warn active users before maintenance. Do not turn the worker/dispatcher flag off while asking them to drain already accepted work.
2. Keep the dispatcher and consumers running while monitoring unfinished SQL jobs, unpublished/due outbox events, ready/unacknowledged messages, and terminal jobs missing notifications. Closing the browser does not cancel a durably enqueued job; closing it before originals finish transferring cannot be repaired by a server worker.
3. Once model/export work is drained, stop their consumers with warm `SIGTERM`. Compose allows **13 minutes**, longer than the **12-minute hard task limit**, for their shutdown. Keep notification and dispatcher processes running until committed notification intent is delivered.
4. Stop dispatcher and notification consumer, then the broker. Dispatcher shutdown has 30 seconds; an interrupted confirmed publication or cleanup remains recoverable through SQL leases/immutable paths. Do not equate an interrupted cycle with completed cleanup.

```sh
docker compose --env-file /dev/null -f backend/compose.jobs.yml --profile jobs stop model-worker export-worker
docker compose --env-file /dev/null -f backend/compose.jobs.yml --profile jobs stop dispatcher notification-worker
docker compose --env-file /dev/null -f backend/compose.jobs.yml stop rabbitmq
# Optional container/network removal; deliberately no --volumes or -v.
docker compose --env-file /dev/null -f backend/compose.jobs.yml --profile jobs down
```

Never purge queues, reset attempts, remove persistent volumes, or run blanket process-kill commands as routine shutdown. After an OOM/crash/reboot, restore the same vhost/namespace and dependencies, restart the dispatcher/consumers, and allow expired leases to recover. Inspect safe failure codes before admitting new work. Roll back a bad release by disabling admission and reverting worker/API **code after draining**, not by dropping additive job tables or deleting ledger entries.

## Responsibilities, feature boundary, and secrets

The browser transfers originals directly to private Storage; the API creates SQL state and returns `202`. The dispatcher confirms RabbitMQ publication **before** acknowledging the SQL outbox. Task messages carry a job UUID and task/event UUID, not CAD bytes, signed links, credentials, or SQL records. The worker claims a fenced lease, reads originals over HTTPS, performs isolated work, uploads immutable generated paths, and calls a transactional completion RPC. The RPC commits model/version/job state and notification intent together. The notification worker inserts the persistent notice only after a terminal state exists.

- **Notifications are in-app only.** There is no email, push, SMS, or closed-browser notification service in this wiring.
- **Server conversion accepts STEP/STP only.** Other supported formats keep the existing browser/local conversion path. Native F3D remains retired. Guest/sample downloads remain direct; authenticated queued exports can reuse an existing pinned original/GLB or create an originals ZIP. A ready notification does not mean a file was saved to the user's device.
- Redis remains an optional API revision cache, **not** the jobs broker/result store. No new result backend, Celery beat, legacy cleanup scheduler, or generic worker-health endpoint is added.
- All deployed application cloud access uses the existing **HTTPS Supabase API/Storage origin** and existing public/service-role keys. Only the explicit migration operator or guarded disposable tests use a direct database connection. No internal platform API key is needed.

| Process / location | Allowed configuration and secrets | Do not allocate here |
| --- | --- | --- |
| Browser / Next public build | `NEXT_PUBLIC_SUPABASE_URL`, public anon key, `NEXT_PUBLIC_SITE_URL`; public values, not service credentials. | Broker password, service-role key, database URL, cron/gateway secrets. |
| Next server relay | Public auth configuration plus `CADMIUM_API_URL` and server-only `CADMIUM_GATEWAY_SECRET`; use HTTPS to the hosted API. | Worker broker credentials, direct DB URL, service-role/Cloudinary secrets. No `NEXT_PUBLIC_` jobs-enable switch exists. |
| FastAPI | Existing Supabase URL/public/service-role keys, matching gateway secret; hosted gateway required, docs exposure reviewed; existing cron/Cloudinary settings stay here. `CADMIUM_JOBS_ENABLED` remains false until acceptance. | Broker credentials or direct DB URL: HTTP enqueues through SQL RPCs, not AMQP. |
| Model / export / notification workers and dispatcher | `CADMIUM_JOBS_ENABLED=true`, Supabase HTTPS URL/public/service-role keys, explicit broker URL, common queue namespace; trusted converter paths and bounded scratch configuration. | Gateway/cron/Cloudinary secrets, direct DB URL, arbitrary provider credentials. Compose forwards only the six named runtime variables; converter defaults are baked into the image. |
| Sandboxed Node child | Fixed `PATH`, C locale, UTC, nonexistent HOME and temporary-directory setting; trusted code/libraries and its one private work directory. | **All** parent credentials, proxy variables, `NODE_OPTIONS`, service sockets, other jobs, host home/root, and API source. |
| Migration operator shell | Exported `DATABASE_URL`, `SUPABASE_URL` or `NEXT_PUBLIC_SUPABASE_URL`, optional approved public CA path, and explicit apply authorization. | Broker/service-role keys are unnecessary. Never bake this configuration into a worker image. |
| CI fixture processes | `CADMIUM_TEST_DATABASE_URL`, `CADMIUM_TEST_BROKER_URL`, existing Redis test URL, and obviously nonproduction HTTP fixture keys made by the test harness. | Production secrets or application database URLs. The checked-in fixture passwords have no production authority. |

Do not share a single blanket environment/secret bundle across these processes. The inherited example-file comment mentions local env storage, but **this runner, Compose invocation, and preflight do not load it**. This workstream never read or edited `.env.local`.

### Exact jobs and operator settings

| Variable | Default / rule |
| --- | --- |
| `CADMIUM_JOBS_ENABLED` | `false`; only case-insensitive text `true` enables runtime jobs. The image and CI explicitly default false. Workers refuse startup while disabled; the API flag is managed independently. |
| `CADMIUM_BROKER_URL` | No default. Explicit `amqp://` or `amqps://` URL, credentials and a dedicated vhost. The preflight refuses `guest`, missing credentials, and the root vhost. Percent-encode URL user/password/vhost components when necessary; the local random hex recipe avoids encoding ambiguity. |
| `CADMIUM_QUEUE_NAMESPACE` | `cadmium`; 1–32 characters matching `[a-z][a-z0-9_-]{0,31}`. Same value on all workers and dispatcher. |
| `CADMIUM_CONVERTER_ROOT` | Unset means the adapter's sibling converter directory; in the image `/app/converter`. Must be an absolute trusted non-symlink installation, disjoint from scratch. The example intentionally comments this override out rather than assigning an invalid blank path. |
| `CADMIUM_CONVERTER_NODE` | Absolute `/usr/local/bin/node`, Node **24**, regular executable owned by root/worker and not group/world writable. Not a command string or PATH search. |
| `CADMIUM_CONVERTER_TIMEOUT_SECONDS` | `180`; integer 1–300. The converter also enforces CPU/file/descriptor/log limits. |
| `CADMIUM_JOB_TMPDIR` | `/tmp/cadmium-jobs` in the image/example. An absolute private worker-owned mode-0700 directory; runtime creates it under `/tmp`. Never put it inside the trusted converter tree or on a shared user-upload mount. |
| `CADMIUM_RABBITMQ_USER`, `CADMIUM_RABBITMQ_PASSWORD` | Blank in the template; Compose requires operator-supplied random local credentials. No automatic/default guest account for workers. |
| `CADMIUM_RABBITMQ_VHOST` | `cadmium-local`, local Compose only. CI instead uses `cadmium-test`. Do not share either with production. |
| `CADMIUM_RABBITMQ_AMQP_PORT`, `CADMIUM_RABBITMQ_MANAGEMENT_PORT` | Local host ports `5673` / `15673`, always bound to `127.0.0.1` by this file. |
| `CADMIUM_ALLOW_JOB_MIGRATION` | Blank by default; exact `yes` is one of two confirmations, and is ineffective without explicit `--apply`. Unset it after use. |
| `CADMIUM_DATABASE_CA_FILE` | Blank/unset uses the existing bundled public CA. An override must be an absolute path to an operator-approved public CA certificate, never a private key. No download or trust-disable fallback. |

The normal API health endpoints are only **control-plane signals**: `/healthz` proves HTTP liveness; `/readyz` probes a Supabase read/configuration; `/api/jobs/capabilities` checks the enable flag/configuration and a schema projection. Capabilities also advertise `STEP`/`STP`, but `enabled:false` remains authoritative. **None proves a consumer, outbox publisher, sandbox, or thumbnail is healthy.** Celery remote control is disabled, so `celery inspect ping` is not a valid readiness check here.

## Queue topology, delivery, retries, and version behavior

The existing broker factory supplies durable direct `<namespace>.tasks` exchange routes:

| Queue | Task / consumer |
| --- | --- |
| `<namespace>.model-processing` | `cadmium.process_model`, dedicated one-concurrency prefork model worker. |
| `<namespace>.exports` | `cadmium.prepare_download`, separate one-concurrency prefork export worker. |
| `<namespace>.notifications` | `cadmium.notify`, separate one-concurrency prefork notification worker. |
| `<namespace>.dead` | Durable quorum dead-letter queue behind the fanout dead exchange. **Only the publisher declares it in application runtime; it is not in normal task queues and must never be consumed as a task queue.** Its message TTL is seven days. The integration fixture separately owns/deletes its own test topology. |

All three work queues are durable **quorum** queues, persistent delivery, publisher confirms, delivery limit 5 and dead-letter routing. The factory rejects non-AMQP transports, disallows automatic missing task queues, accepts JSON only, ignores Celery results, and uses late acknowledgments, prefetch 1, and lost-worker redelivery. `amqps` uses `ssl.CERT_REQUIRED`; keep certificate/hostname verification and a trusted CA chain. Plain AMQP in the local file is not a production public-network recommendation.

The lock currently selects **Celery 5.7.0 / Kombu 5.7.0**. Its quorum detection automatically starts native delayed-delivery topology: **28 global queues `celery_delayed_0` … `celery_delayed_27`**, plus associated exchanges, even though this application's retry timing is in SQL and it sends no ETA/countdown tasks. A queue namespace therefore does **not** fully isolate Celery topology. Allocate a **dedicated vhost per environment/application**, allow the reviewed bootstep declarations within it, and account for those queues in capacity/backups/cleanup. Do not delete them behind live workers or edit installed Celery to suppress the behavior. Requalify this behavior after a lock/version upgrade. The runtime's importable top-level shared tasks plus `include` correct task registration structurally; that is not a substitute for a real prefork regression pass.

RabbitMQ delivery is at least once, not an exactly-once guarantee:

- Crash after broker confirm but before SQL ack: the 60-second publisher lease expires and the same durable event can be published again. UUID/lease/SQL uniqueness gates make replay safe.
- Crash after upload but before completion: immutable attempt paths cannot overwrite another lease; the old worker cannot finish after its lease expires/cancellation occurs. Unretained generated artifacts become cleanup candidates later.
- Transient eligible failure: SQL uses **10-second**, then **60-second** backoff, at most **three attempts** and a **24-hour job-age ceiling**. Permanent invalid CAD/resource/permission failures are not blindly retried. The dispatcher also replays eligible confirmed-but-unclaimed/missing-notification intent after two minutes.
- The notification's unique job key prevents repeated notices. Completion eligibility comes from SQL, not the order in which two queues happen to run.
- There is no arbitrary "reset attempts" or terminal-job retry endpoint in this wiring. Diagnose/fix the cause and use the normal user flow for a new authorized request/reservation. Do not hand-edit status/attempt/lease fields or blindly redrive a dead letter. Broker delivery-limit retries and SQL job attempts are different counters.

A **single RabbitMQ node with quorum queues is not HA**. Persistent volume plus publisher confirms improves restart durability, not host/disk/region fault tolerance. Production needs a qualified multi-node/managed quorum deployment (normally at least three nodes across failure domains), monitored capacity and an explicit restore/failover plan. No production broker or hosting plan was provisioned here.

## Worker image, sandbox, and hard limits

The [worker Dockerfile](/Users/softage/Designer%20Projects/starter/cadmium/backend/Dockerfile.worker) is independent of the unchanged API Dockerfile. Its Node 24 Bookworm build stage runs `npm ci --ignore-scripts --no-audit --no-fund` against the standalone converter lock: **four direct dependencies, six locked dependency packages including transitives**, not the frontend's entire dependency tree. Only the four converter modules, package manifests and installed modules enter its trusted converter directory. The Python 3.11 Bookworm stage installs non-setuid/non-setgid Bubblewrap 0.8+, CA certificates and Node's system runtime libraries; `uv sync --locked --no-dev --no-install-project` uses the existing Python lock. No generated CAD, fixture, frontend, secret, or developer node_modules directory is copied as runtime content.

| Local role | Hard memory / memory+swap | CPU quota | PIDs | Outer temporary filesystem |
| --- | --- | --- | --- | --- |
| Model | 2 GiB / 2 GiB (no additional swap) | 1 CPU | 128 | `/tmp` tmpfs **384 MiB** |
| Export | 768 MiB / 768 MiB | 0.5 CPU | 64 | `/tmp` tmpfs **384 MiB** |
| Notification | 256 MiB / 256 MiB | 0.25 CPU | 64 | `/tmp` tmpfs 16 MiB |
| Dispatcher | 256 MiB / 256 MiB | 0.25 CPU | 64 | `/tmp` tmpfs 16 MiB |
| Local RabbitMQ | 1 GiB / 1 GiB | 1 CPU; two Erlang scheduler threads | 256 | Persistent broker data volume, not worker scratch |

Every worker/dispatcher container has UID/GID **10001:10001**, init/reaping, `no-new-privileges`, **all capabilities dropped**, read-only root filesystem and bounded local logs (10 MB × 3 files per service). Scratch mounts are `nosuid,nodev,noexec`; staging inputs and outputs live in private directories there, not in the image. No bind of host root/home or shared upload directory is allowed. Hard limits are configuration until verified on the actual engine/cgroup platform; Compose parsing alone cannot prove enforcement. The 384 MiB staging tmpfs also counts toward the container memory budget. Bubblewrap creates a separate internal `/tmp`; the production outputs still go through `/work` backed by the bounded outer staging tmpfs, and all descendant memory remains subject to the outer container cap.

The converter receives only read-only trusted Node/runtime libraries, the read-only converter tree, a private device/proc/tmp view, and the one private work directory with manifest/originals overmounted read-only. It unshares **user, PID, network, IPC, UTS, cgroup and mount** namespaces, drops capabilities and prevents nested user namespaces. No service/broker/database secret is in that subprocess environment or filesystem view. Real GLB and PNG validation follows converter exit; the thumbnail is rendered from triangles on the CPU, not a generic placeholder.

Budgets are layered: 32 sources / 100 MiB aggregate inputs; bounded geometry/output/logs; converter default 180-second wall/CPU limit; enclosing work budget 600 seconds; Celery soft/hard limits **660/720 seconds**; SQL lease **15 minutes**. Child recycle after 20 tasks and the 1,500,000-KiB post-task memory threshold are not live RSS enforcement. **V8 `--max-old-space-size=512` and WASM `--wasm-max-mem-pages=16384` (1 GiB per memory) are not a 2-GiB total-process limit.** The outer cgroup/container limit is essential for parent Python, native memory, buffers, tmpfs and all descendants. An OOM may kill a worker; lease recovery, not an unsafe retry mode, handles it.

### Mandatory preflight and supported-host contract

[The preflight](/Users/softage/Designer%20Projects/starter/cadmium/backend/scripts/check_worker_sandbox.py) creates only fresh private sentinels under `/tmp`. It checks Linux/non-root, Bubblewrap version/non-setuid status and Node 24, then reuses the actual adapter's command and process-group/resource supervisor. A **trusted Node probe**, not uploaded CAD, proves namespace identities differ, environment keys are exactly allowlisted, outside reads/writes and runtime/input writes fail, and only private-work writes succeed. It cleans up its temporary directory. Output explicitly says `cloudChecked:false` and `geometryChecked:false`: synthetic stage protocol lines in this trusted probe are **not** conversion evidence.

`--runtime`, used unconditionally by the image entrypoint for every role, additionally checks enabled HTTPS Supabase configuration, UID/GID 10001, effective capabilities zero, `NoNewPrivs=1`, read-only root, a non-guest dedicated-vhost broker URL and the existing Celery factory's URL/namespace/TLS configuration. **It does not connect to Supabase or RabbitMQ.** There is no success fallback, skip mode, unsafe flag, or disabled-sandbox converter path. Failure emits a fixed safe code and exits 1. It does not measure throughput, test broker ACLs, or certify cgroup enforcement.

Docker's default seccomp and the host kernel/LSM/AppArmor policy may deny Bubblewrap's namespace operations; rootless/container nesting may impose additional restrictions. Therefore this Compose file can **fail closed on an otherwise functional Docker host**. Supported production hosting must provide these namespace operations to a non-root/no-new-privileges process under a reviewed **confined per-workload policy**, plus enforced memory/CPU/PID/storage limits. Qualification belongs to the host operator; this change supplies no alternate seccomp/LSM profile and changes no global policy. If denied, select/qualify a supported host rather than adding privileged mode, `seccomp=unconfined`, extra capabilities, a host-root bind, setuid Bubblewrap, or a bypass. Re-run the exact image/preflight and real native conversion tests after every image/host policy change.

On this Mac the deployment preflight correctly returns `LINUX_REQUIRED`. Existing native macOS converter tests are a separate development surface; passing them does not qualify this Linux image or its kernel controls.

## Migration 009: explicit, checksum-gated operator workflow

[The new runner](/Users/softage/Designer%20Projects/starter/cadmium/scripts/migrate-009.ts) does not modify or invoke migration runner 006. It loads **no dotenv files**, requests no internal/API key, writes no report containing credentials, and logs no connection string, raw SQL error/body, user record or stack trace. Node 24 and the existing root development dependencies (`pg`, `tsx`, TypeScript) are operator prerequisites, not additions to the worker image.

Export runtime parameters through an approved secret mechanism before these commands. The public project origin must be exactly `https://<20-character-project-ref>.supabase.co`; both public/API URL variables, if present, must agree. The database must be the explicit direct endpoint `postgresql://postgres:<encoded-password>@db.<same-ref>.supabase.co:5432/postgres`. Omitted port means 5432. **Poolers, custom domains, loopback, arbitrary hosts/users/databases, fragments and connection-query overrides are rejected by this production runner.** Disposable local tests use their own guarded harness, not a hidden insecure runner mode. Direct IPv6/DNS reachability is an operator prerequisite; do not weaken the target check to work around connectivity.

Only an optional single `sslmode=require`, `verify-ca`, or `verify-full` URL parameter is accepted for compatibility. The connection is built from explicit fields, **not** the raw connection string, so those values cannot override the runner's `rejectUnauthorized:true`, CA and exact TLS server name. The existing bundled public CA is used by default; an approved absolute-path public CA can be supplied via `CADMIUM_DATABASE_CA_FILE`. Certificate errors must be fixed through trust/endpoint configuration, not ignored.

```sh
# From the CADmium root, with only the explicitly approved operator variables exported:
node --import tsx scripts/migrate-009.ts --help
node --import tsx scripts/migrate-009.ts             # same as --check
node --import tsx scripts/migrate-009.ts --check
# Choose ONE confirmation form, only after separate authorization:
node --import tsx scripts/migrate-009.ts --apply --confirm-project "$APPROVED_PROJECT_REF"
# OR an explicitly scoped permission for this invocation:
CADMIUM_ALLOW_JOB_MIGRATION=yes node --import tsx scripts/migrate-009.ts --apply
```

`APPROVED_PROJECT_REF` above is an operator shell variable containing the reviewed public project reference; it is not inferred from an internal platform secret. A supplied mismatching confirmation fails even when the allow variable is `yes`. The permission variable by itself never changes the default read-only mode. Unknown/repeated/conflicting flags fail before connection.

Transaction policy:

1. Hash the complete raw UTF-8 migration files 006, 007, 008 and 009 with SHA-256, including comments and outer wrappers. Validate that 009 has exactly the expected standalone outer `begin;` and final `commit;`; strip **only those two lines** from the SQL submitted inside the runner's transaction. PL/pgSQL `begin`/`end` bodies stay intact.
2. Start `BEGIN READ ONLY` for check, or a write transaction for confirmed apply. Connection startup also sets default read-only in check mode. Take the same transaction advisory lock as runner 006, **before** reading the ledger; statement/lock waits are bounded (30/10 seconds, 10-second connect and 35-second client query deadline).
3. Require the existing `public.cadmium_migrations` ledger and exact matching **006–008** checksums. Missing baseline or changed source fails. Do not create/fabricate a baseline or auto-apply old migrations.
4. If 009 is already recorded with the same checksum, roll back the empty checking transaction and report `already_applied`, `changed:false`; even `--apply` is a no-op. A different checksum fails without replay.
5. If pending, check mode inventories existing data and rolls back, reporting `pending`, `changed:false`. A successful exit with `pending` means the check passed, **not** that 009 was installed. Check takes an advisory lock but makes no persistent database change.
6. A new apply takes SHARE locks on existing account/profile/model/version/object inventory tables to exclude concurrent writers during the preservation check. Compare counts plus deterministic identity fingerprints before/after the additive SQL; object identities also include bucket/key. Insert ledger 009 and commit only if unchanged; otherwise roll back DDL and ledger together. `NOTIFY pgrst` from 009 becomes effective with the commit, not a separate remote API call.

The inventory check covers all `auth.users`, profiles, models, retained model versions and **all** Storage metadata objects, not only the models bucket. Counts are returned as strings without integer overflow; IDs/keys/MD5 identity fingerprints are not logged. MD5 here is an inventory-change sanity check, **not** cryptographic content verification or a backup: it does not read object bytes or prove every existing column unchanged. SHA-256 is the separate migration checksum. Full scans/brief write blocking make the maintenance window important; large installations may hit the deliberate timeout and must be reviewed rather than automatically extending it.

Failures expose only safe codes such as `MISSING_CONFIGURATION`, `PROJECT_MISMATCH`, `APPLY_NOT_CONFIRMED`, `INVALID_DATABASE_TARGET`, `INVALID_DATABASE_OPTIONS`, `BASELINE_MISSING`, `BASELINE_CHECKSUM_MISMATCH`, `JOB_CHECKSUM_MISMATCH`, `INVENTORY_CHANGED`, `TLS_VERIFICATION_FAILED`, `DATABASE_LOCK_TIMEOUT`, or the generic `MIGRATION_FAILED`. The process exits nonzero. If the connection fails around COMMIT, the outcome can be uncertain: restore connectivity and run **`--check`** before any further action. Never remove a ledger row to force replay. No actual remote read/check/apply was performed in this workstream.

## Cleanup, monitoring, and incident response

The dispatcher loop (`python -m cadmium_api.dispatcher`) already performs bounded SQL lease recovery/failure/expiry, confirmed outbox publication, and **generated-job-artifact deletion only**. A healthy cycle waits roughly five seconds; failures use bounded backoff up to 60 seconds. `--once` is an explicit bounded operator cycle, **not** a second schedule for legacy maintenance. Multiple publishers may race safely through SQL leases, but start with one supervised dispatcher and watch capacity rather than multiplying loops blindly.

| Lifetime / owner | Meaning |
| --- | --- |
| 60-second outbox / cleanup claim leases | Interrupted publication or generated-artifact cleanup can be reclaimed. SQL ack follows confirmed publish/physical deletion respectively. |
| 12-minute hard Celery task vs 15-minute SQL lease | The old worker is bounded before the claim becomes reclaimable. Completion checks lease identity and expiry; cancellation fences it too. |
| 24-hour unfinished job / original finalize eligibility | Old accepted work is bounded; do not leave queues stalled close to this ceiling. Closing a page does not extend a reservation. |
| 24-hour generated-job output retention | Pending failed-attempt artifacts and completed generated archives expire according to SQL inventory timestamps. Retained model GLBs/thumbnails and referenced originals/versions are protected, **not** deleted after 24 hours. Existing direct original/GLB exports are not duplicated just to expire them. |
| 48-hour abandoned-original grace, existing daily `/api/maintenance` | The existing protected daily scheduler owns abandoned originals/reservations plus model/account legacy cleanup. Preserve it; this work adds **no** second cron, beat schedule, or maintenance dispatcher. |
| Local scratch | Normal attempts clean their own temporary directory; runtime's conservative stale-directory reaper considers owned correctly named entries older than 30 minutes and rechecks leases. Container removal discards its tmpfs. The namespace probe cleans only its own fresh sentinels. |

Generated cleanup checks current and retained version references, skips an active matching lease, and acknowledges only after Storage removal. Immutable paths make repeated removal/ack safe; a failed delete is not recorded as completed. Cleanup is not permission to scan and delete arbitrary bucket prefixes. Disabling the daily maintenance endpoint because the new dispatcher exists would leak abandoned originals and legacy account/model work.

**Suggested operator alerts, not implemented metrics/dashboard/exporters:**

- Due/unpublished outbox backlog and **oldest due-event age**, oldest queued/retrying job by kind, ready/unacknowledged broker depth, expected consumer count, and last successful dispatch cycle. Investigate an oldest due event above two minutes or no progress across several cycles; choose production thresholds from measured workloads, not promises in this document.
- Running jobs past the 15-minute lease, rising retry/failure counts by safe error code, terminal jobs missing notifications, and increasing permanent invalid/resource errors. Suggested page conditions include a sustained missing consumer or expired lease with no recovery cycle. Do not label old terminal failures as an active queue backlog.
- Dead-letter count/age and the **separate** broker delivery-limit versus SQL attempt counters; investigate any unexpected increase. Do not add a consumer to `.dead` or purge it to silence an alert. Preserve safe message/event identifiers for diagnosis and let the existing outbox/SQL policy decide replay eligibility.
- Expired/pending/deleting artifact inventory and oldest cleanup age; daily maintenance's last successful invocation; Storage size/egress; broker disk/memory alarms and quorum member health; cgroup OOM events, PID pressure, scratch exhaustion and repeated sandbox preflight failures.

The existing `/api/operations` report is not a newly implemented jobs metrics endpoint. Use reviewed, read-only operator observations through existing HTTPS provider/broker facilities; keep service-role access off the browser. API/source logs deliberately sanitize provider failures, but review Celery/broker/platform logs before sharing and never enable credential/env dumps or raw signed-URL request logging. Local log rotation is bounded, not a central retention/redaction platform.

### Backups, HA, service limits and cost control

Back up/restore-test PostgreSQL **and** private Storage objects/metadata together, including job/outbox/notification/artifact rows and migration ledger. Keep the approved source/locks corresponding to checksums. Preserve RabbitMQ definitions/permissions and use its operator-approved durable-data recovery process; a named volume alone is not a backup. After restore, gate admissions, reconcile inventory/state and check consumers/outbox/notifications before reopening. Outbox replay reduces dependence on an intact broker, but it is not permission to discard state or an exactly-once side-effect guarantee.

Budget long-lived worker/dispatcher compute, managed multi-node RabbitMQ, persistent disk, backups/restore capacity, HTTPS Storage requests/egress, database RPC volume and observability. The local file's aggregate memory ceilings are **4.25 GiB** before other applications/engine overhead; resource ceilings are not reserved capacity or a price quote. Keep model concurrency at one until measured, enforce existing per-account/job/file quotas, bound replicas/retention/logs, and configure provider spending alerts/limits. Review actual provider prices/limits before purchasing. Vercel request handlers are not the long-lived Celery host. No infrastructure was purchased, scheduled globally, deployed or made HA by these files.

## CI wiring and honest verification gates

[The workflow](/Users/softage/Designer%20Projects/starter/cadmium/.github/workflows/checks.yml) preserves its triggers/read permission/cancellation group, Node 24, pinned uv, Redis service, npm tests, Next build and legacy browser checks. RabbitMQ **4.2** uses user `cadmium_fixture` / vhost `cadmium-test` / an explicitly nonproduction password. RabbitMQ and Redis ports are randomly assigned and **loopback-published**. There is **no PostgreSQL bridge service or separate CI database-bootstrap step**: the existing local runner uses dev-locked **`pgserver==0.1.4`** binaries to create a fresh private PostgreSQL cluster bound directly to `127.0.0.1`, then removes it after verification. Tests never adopt a default/application database or service URL.

Order matters: install backend **development** dependencies first (psycopg/pytest and pinned pgserver), install the converter's locked npm tree without lifecycle scripts, install distro Bubblewrap without changing global sysctl/LSM/seccomp/AppArmor policy, and make the exact Node 24 binary available at `/usr/local/bin/node`. The integration helper searches the fixed `/usr/local/bin:/opt/homebrew/bin:/usr/bin:/bin` path rather than the Actions tool-cache PATH, so merely using setup-node or setting a converter variable is insufficient. The CI step copies the trusted setup-node executable to that path on the disposable runner. No system PostgreSQL daemon is installed or adopted.

The preflight is a mandatory gate. Standalone tests may skip when a native binary/dependency is absent; a present-but-unsupported sandbox **fails**. CI does not use `continue-on-error`, filter out prefork/native tests, or turn a denied sandbox into an unsafe run. An incompatible `ubuntu-latest` policy requires a qualified runner decision, not global policy weakening. Converter tests then inspect actual geometry/CPU thumbnail output. **One** `verify_jobs_local.py --temporary-database --all-tests` invocation runs the whole Python suite exactly once. All-tests rejects `--case` and cannot be combined with the preserved narrow `--database-tests` mode. The runner retains its PID/path/port, SQL data-directory/listener/absence checks and creates only `cadmium_jobs_test_integration`; the unchanged SQL fixture additionally checks actual `inet_server_addr()`, disposable name, version, advisory lock and guarded schema reset. No guard was relaxed or monkeypatched.

The runner clears inherited application/PG/proxy/pytest configuration and passes only its generated DB URL, the existing strictly guarded fixture broker URL, and **optional** `CADMIUM_TEST_REDIS_URL` after literal-loopback `redis://`, explicit 1–65535 port, numeric DB, no-auth/no-query/no-fragment validation. It never inherits production/service credentials or the caller's database URL. CI supplies the two services' assigned ports; local omission of Redis gives the one explicitly reported optional skip. Normal completion and exceptions stop only the owned PostgreSQL cluster; RabbitMQ/Redis lifecycle remains with their owner.

After the unchanged **17-case legacy** browser suite, CI runs **`npm run test:jobs`**, using the new root [jobs configuration](/Users/softage/Designer%20Projects/starter/cadmium/playwright.jobs.config.ts). Only `jobs.spec.ts` is excluded from the legacy config; its **19 × 2** jobs scenarios now use their required `http://127.0.0.1:5187` origin, Chromium desktop / Pixel 7 emulation and a single worker. The web server copies frontend source/config/public models without dotenv files, builds with invented public `jobsfixture` values and `NODE_ENV=production`, then starts that same compiled copy. It never changes the root tsconfig/build, inherits service secrets or reuses another listener. The existing browser fixture fulfills known auth/API/TUS calls and aborts all unknown external requests; service workers are blocked so they cannot bypass routing.

### Resolved wiring and remaining qualification gates

1. **Resolved — bridged PostgreSQL incompatibility:** [the unchanged SQL fixture](/Users/softage/Designer%20Projects/starter/cadmium/backend/tests/test_jobs_database.py:145) requires the server's address itself to be loopback. Removing the bridge, not relaxing this assertion, resolves the topology mismatch. The same native-cluster path passed the actual full local suite; remote CI is still unexecuted.
2. **Resolved — jobs browser suite/config mismatch:** jobs no longer run against the unconfigured legacy `localhost:5175` build. The separate compiled fixture pipeline passed all 38 scenarios locally, with zero skips/retries/flaky cases; legacy collection still contains all 17 cases. That legacy suite was not rerun by this follow-up.
3. **Linux host-policy/container qualification remains unverified:** distro Bubblewrap installation alone does not prove namespace permission. The mandatory preflight fails if the actual production namespace/mount recipe is denied. No privileged/unconfined or global-AppArmor workaround is included. Mac passes do not certify Linux/cgroup limits.
4. **Parent prefork repair is verified locally, not remotely:** parent task `t3` passed **80 SQL/integration cases in 154.14 s (61 + 19)** after the importable task-registration fix; this follow-up full-suite run passes the unchanged prefork regression too. Hosted Storage/Auth/TUS and staging, Linux container execution and remote GitHub CI remain separate gates.

Reproduce from the backend directory after installing the locked dev group and exporting only the approved fixture broker URL (plus optional guarded Redis URL):

```sh
uv run --locked --no-env-file --python 3.11 python scripts/verify_jobs_local.py --temporary-database --all-tests
# From the CADmium root, no production environment or auth writes:
npm run test:jobs
```

Local SQL + Rabbit + the integration HTTP provider are **real queue/SQL execution with local Auth/REST/Storage HTTP emulation**, not a hosted Supabase instance. They do not prove real JWT/Auth cookies, signed TUS upload compatibility, Storage CORS, TLS, persisted object-store behavior, or public Next relay behavior. The workflow's migration guard step is intentionally pure and opens no SQL connection. `npm run build` stays **before** `npm run typecheck` to generate Next route types. The existing guest browser checks now additionally require jobs capabilities to remain off. Seeds, migration apply, and cloud database tests are prohibited in this workflow.

### Required staging acceptance before API enablement

- Verify trusted image build/digest/dependency inventory and actual non-root/read-only/cgroup limits, preflight, real prefork delivery and real STEP/STP → validated GLB + 384×384 CPU PNG on the selected Linux host. Test OOM/timeout/process loss, not just a small fixture.
- With explicit authorization on an isolated staging project/account, check/apply 009 with matching 006–008 ledger checksums; retain safe before/after inventory results and verify schema availability. Never point the destructive local SQL fixture at staging or production.
- Use the actual staging HTTPS frontend and existing Supabase project Storage endpoint. Prove signed **TUS** `POST`/`PATCH`/`HEAD` and browser `OPTIONS`/CORS behavior, required TUS/location/offset response headers and `x-signature` handling. Confirm six-MiB chunks, authorized path restrictions, same-origin upload locations, interruption/resume in the intended UI, expiry, no bearer/service-key leak and no persisted upload token. A signed PUT emulation or curl alone is not that proof.
- Exercise initial and retained-version model uploads, duplicate clicks/replayed messages, crash-after-confirm-before-ack, stale lease/cancel fencing, correct permanent/transient failure decisions, in-app notice after terminal commit, and read idempotency. Confirm completed work survives leaving/reopening the UI.
- Exercise pinned original/GLB/ZIP exports, fresh authorized links, visibility/account/block revocation before signing, expiry, original-byte preservation and protected cleanup. Confirm guest/sample direct paths and other browser-only formats are unchanged.
- Observe expected queue consumers and oldest backlog, resource peaks, durable broker restart/recovery, one retained legacy daily maintenance schedule and generated-only dispatcher cleanup. Record what ran and what remains unverified; do not enable production from a capability/readiness response alone.

## Verification actually performed in this workstream

No `.env.local` access, remote SQL, hosting API call, image build/run, global service start, commit, push or deployment occurred. Original operations checks below are retained; the follow-up additionally changes only approved runner/config/script/dev-lock/documentation files and executes the full **local** Python and compiled jobs browser suites. Runtime, SQL, conversion and UI sources plus all existing test assertions remain untouched. The parent continues to own the shared RabbitMQ lifecycle.

| Executed local check | Result / scope |
| --- | --- |
| Standalone Compose **5.6.0**, `--env-file /dev/null ... --profile jobs config --quiet`, under `env -i` and obviously fake local placeholders | Passed without an engine. JSON render assertions confirmed four hardened roles, 2-GiB/384-MiB model limits, separate queues, persistent local broker, loopback ports, no worker database/cron/gateway/Cloudinary variables, and three missing-required-input refusals. The first checker assumed numeric memory JSON; Compose emits strings. The checker was corrected to normalize them and passed; no deployment configuration was weakened. |
| Scoped TypeScript compiler: `node node_modules/typescript/bin/tsc --noEmit --strict --target ES2022 --module ESNext --moduleResolution bundler --esModuleInterop --skipLibCheck scripts/migrate-009.ts` | Passed, including the final guard/error-handler changes. No Next build or dotenv load. |
| Migration CLI `--help`, then default invocation with an empty curated environment | Help works without credentials. Default check refuses with `MISSING_CONFIGURATION` before connecting. |
| Authored CI's exact pure migration JS heredoc | Passed locally via Node 24. No SQL connection; fixture URL strings only. |
| Additional inline offline migration tests | **11 groups passed**: strict flags/confirmation/targets/SSL options/CA path, raw checksum/outer-wrapper stripping against current SQL, ledger baseline/replay, read-only lock order, apply inventory locks and commit order, matching replay no-op, inventory drift rollback, mismatch/missing baseline refusal, safe SQL-error handling. Query execution used a **fake client**; this is not real database, TLS-handshake, lock-contention or apply evidence. |
| Preflight Python AST and embedded JavaScript `node --check` | Passed. Normal and `--runtime` invocations on macOS correctly returned `LINUX_REQUIRED`; an unknown unsafe flag returned `INVALID_ARGUMENTS` (three negative CLI assertions). No Linux namespace success or real conversion claimed. |
| Follow-up: `uv lock` and `uv sync --locked --python 3.11 --group dev` | Passed; added only pgserver **0.1.4** and its locked fasteners/platformdirs/psutil dependencies. No runtime dependency version changed and no system PostgreSQL daemon started. |
| Follow-up: runner inline offline guards | **4 valid / 40 rejected Redis URLs**, **5 pre-IO CLI refusals**, Python AST passed. Covers auth/options/host/encoding/port/path ambiguity and conflicting all-tests flags without connecting to any service or editing integration-test modules. |
| Follow-up: full Python suite through the new isolated runner | **473 passed / 1 skipped / 1 warning in 159.92 s**, exit 0. Exactly one collection; real SQL + RabbitMQ/Celery, native sandbox conversion and prefork regression passed. Only the absent optional Redis lab skipped; its live CI mapping is not a local Redis-pass claim. Owned PostgreSQL stopped/removed; parent broker remained live. |
| Follow-up: new compiled `npm run test:jobs` | **38 passed in 85.32 s**, zero failures/skips/flaky results/retries; actual fresh production build + Next start, 19 desktop and 19 Pixel 7 cases. Production screenshots inspected. Root tsconfig, Next env/config, npm lock and existing build markers unchanged. |
| Follow-up: TypeScript, browser collection and harness teardown checks | Both scoped server/config and **full root `tsc --noEmit --incremental false`** checks pass; root jobs config collects 38 cases, legacy config 17. **10 disposable stub-CLI lifecycle checks** pass for copy/symlink/build/start failure, signals during copy/build/start, clean env/.env exclusion/model preservation and five-second forced termination. An initial test checker was corrected only to admit validated macOS-generated text-encoding metadata; no process-environment guard was weakened. |
| Workflow YAML parser plus Bash `-n` on all **14** current run blocks | Passed again; no bridged PostgreSQL, one full-suite runner command, required sandbox preflight, guarded service identities/loopback ports, build-before-typecheck and jobs-after-legacy ordering. This is not GitHub Actions execution/schema acceptance. |
| Authored-line coverage audit below and scoped `git diff --check` | Rechecked for all **eight** configuration/script files, including the dev manifest and inherited lines explicitly identified. No missing nonblank source lines. |

The only actual versions needed for these scoped local checks were Node **24.14.1**, Python **3.11.16**, uv **0.12.8** already installed, and the standalone Compose CLI. The Docker CLI's Compose plugin is absent here; the standalone validator was used explicitly. Docker/image security behavior, production migration TLS/application, real staging TUS/CORS, capacity/failover and remote CI remain **unverified/blocking**.

## Complete configuration/script line guide

The contiguous annotated ranges below explain **all current physical lines** of the eight configuration/script files: **730 physical / 686 nonblank lines**. This includes the follow-up dev-only manifest pin and inherited `.env.example`, `.dockerignore` and workflow portions, labeled as inherited, so coverage cannot hide changed lines. Blank separators, punctuation, continuations and block terminators belong to the adjacent explained range. This is documentation coverage, **not execution/branch coverage**. This Markdown runbook is explanatory prose and is not recursively annotated. The changed local runner and browser files have their complete guides in INTEGRATION.md and FRONTEND.md respectively.

**Generated dependency material:** the follow-up regenerates `backend/uv.lock` with uv **0.12.8**, adding dev-only pgserver **0.1.4**, fasteners **0.20**, platformdirs **4.14.9** and psutil **7.2.2** plus their registry, wheel, hash and dependency records. It retains existing runtime versions. These are generated integrity/dependency data, not executable authored lines to annotate checksum by checksum. The standalone converter/root npm locks are unchanged by this follow-up; adding a root test script needs no lock/dependency change. Migration SQL 009, runtime/API/tasks/broker/converter/test sources remain owned by their original workstreams.

### Worker image — [source](/Users/softage/Designer%20Projects/starter/cadmium/backend/Dockerfile.worker)

<!-- line-guide: backend/Dockerfile.worker -->
| Lines | Explanation |
| --- | --- |
| 1-3 | Mark the image as separate from HTTP; select official Node 24 on Bookworm and a trusted staging work directory. |
| 4-6 | Copy only the converter package/lock first; install exact dependencies without lifecycle scripts, audit or funding calls; copy only its four executable runtime modules. No frontend/test/generated geometry tree is copied. |
| 7-9 | Separate stages; select Python 3.11 on the same Bookworm runtime family and copy the already-used, version-pinned uv binary. |
| 10-14 | Install only required Bubblewrap/CA/C++/atomic runtime packages; require distro Bubblewrap version at least 0.8.0; reject setuid/setgid packaging; remove apt lists in the same layer. This verifies package metadata, not namespace permission. |
| 15-18 | Copy the trusted Node executable to the adapter's absolute default; make `/app` the working directory; unbuffer Python, suppress bytecode, forbid uv Python downloads/env-file loading, prepend the locked virtualenv to PATH and use writable temporary HOME. |
| 19-21 | Bake safe disabled jobs/default namespace and trusted converter/Node paths; set the existing bounded 180-second converter timeout and private job scratch root. No credential is an image ENV value. |
| 22-26 | Copy the existing Python project/lock, sync strictly without dev dependencies or project installation, copy the complete locked converter stage, current API/worker modules and only the new preflight script. |
| 27-30 | Switch to UID/GID 10001; document fail-closed startup; run runtime+namespace preflight before `exec "$@"`; default to one prefork model worker whose queue derives from the same runtime namespace. Shell argument forwarding preserves signal/argument behavior and does not interpolate secrets into a log. |
<!-- /line-guide -->

### Local Compose — [source](/Users/softage/Designer%20Projects/starter/cadmium/backend/compose.jobs.yml)

<!-- line-guide: backend/compose.jobs.yml -->
| Lines | Explanation |
| --- | --- |
| 1-3 | Declare local-only/non-HA/unverified-sandbox status and a stable project name for owned networks/volume identity; separate the reusable configuration. |
| 4-9 | Name a reusable local logging block with 10-MB rotation and three retained files; it is log bounding, not an external logging service. |
| 10-15 | Define the worker anchor, local image tag, backend-relative build context and new Dockerfile; put workers behind the explicit `jobs` profile so broker-only startup does not launch them. |
| 16-20 | Enable PID reaping, enforce numeric UID/GID, read-only root, capability drop ALL and no-new-privileges for every merged worker role. No privileged/seccomp-unconfined override exists. |
| 21-22 | Mount only a 402,653,184-byte (384-MiB) temporary staging filesystem at `/tmp`, with read/write, no setuid/device/execution and sticky mode 1777; per-job directories tighten access to 0700. |
| 23-28 | Set model-default hard memory and total memory+swap equal to 2 GiB, CPU quota 1, 128 PIDs, 13-minute warm shutdown and no automatic restart. Equal memory/swap limits disallow extra swap budget. |
| 29-36 | Reuse bounded logging and explicitly forward only jobs flag (default false), required broker URL, namespace default, HTTPS Supabase origin/public/service-role key variables. Blank cloud values allow broker-only parsing but fail worker runtime preflight; database/gateway/cron secrets are not forwarded. |
| 37-44 | Gate workers on broker health; introduce services, select local RabbitMQ 4.2 management image and stable hostname so persisted node identity is not accidentally changed. Health dependency does not prove credentials/consumers. |
| 45-49 | Require explicit local user/password, use dedicated local vhost by default, and bound Erlang schedulers to two. Credentials are operator interpolation, not file values. |
| 50-54 | Publish only two loopback ports with configurable safe local defaults; attach the named broker data volume at its expected path. Worker containers receive neither ports nor this volume. |
| 55-61 | Bound the broker to 1-GiB memory/total-swap budget, CPU 1, 256 PIDs, 60-second stop allowance, manual restarts and the same rotated logging. These local limits are not an HA/service-capacity guarantee. |
| 62-68 | Use a quiet Erlang-node ping health command with 10-second intervals, five-second probe timeout, 12 retries and 30-second startup grace; blank separation ends the broker block. |
| 69-71 | The model worker inherits the complete hardened anchor and image's namespace-aware default model command without overriding concurrency/security. |
| 72-79 | The export role inherits the same controls but replaces CMD with a separate one-concurrency prefork consumer of `.exports`; reduce hard memory/swap to 768 MiB, CPU to 0.5 and PIDs to 64. |
| 80-89 | The notification role consumes only `.notifications` with one prefork child, 256-MiB memory/swap, CPU 0.25, 64 PIDs and its own smaller 16-MiB hardened tmpfs. It still passes the common entrypoint preflight. |
| 90-100 | The dispatcher is the existing Python module, not beat or legacy maintenance; inherit hardening then set 256-MiB memory/swap, CPU 0.25, 64 PIDs, a 30-second stop grace and private 16-MiB scratch. |
| 101-102 | Declare the named broker data volume with default local driver; it persists across ordinary stop/down and is not a backup or an instruction to remove volumes. |
<!-- /line-guide -->

### Build exclusions — [source](/Users/softage/Designer%20Projects/starter/cadmium/backend/.dockerignore)

<!-- line-guide: backend/.dockerignore -->
| Lines | Explanation |
| --- | --- |
| 1-5 | **Inherited, unchanged:** exclude root env files, the host virtualenv, Python bytecode directories, pytest cache and backend tests from image context. |
| 6-8 | **New minimal exclusions:** recursively exclude env files and all developer node_modules directories, then converter generated artifacts. Container dependencies are produced by the locked Node stage instead of copying a host installation. |
<!-- /line-guide -->

### Environment template — [source](/Users/softage/Designer%20Projects/starter/cadmium/.env.example)

<!-- line-guide: .env.example -->
| Lines | Explanation |
| --- | --- |
| 1-8 | **Inherited:** template/public auth/site variables and server-only Next-to-API URL/gateway secret separation. Actual secret values remain absent. No loader behavior is added by the introductory comment. |
| 9-18 | **Inherited:** blank backend Supabase/service/direct-operator DB values, existing docs flag and optional Redis URL/namespace/TTL defaults. The new worker file does not forward the direct DB or Redis variables. |
| 19-28 | **Inherited:** blank Cloudinary/cron credentials, existing explanatory comments, 2-GiB account storage allowance, retired F3D notice and the separation before the append. |
| 29-33 | **New:** explain server-side capability gating, explicitly default jobs false, leave worker/dispatcher broker URL blank with a dedicated-vhost requirement and record the `cadmium` queue namespace. No public browser enable flag. |
| 34-38 | Explain the converter root's unset default and give a commented absolute override; set the actual absolute Node default, 180-second timeout and private scratch root. Commenting ROOT avoids overriding the adapter default with an invalid empty path. |
| 39-44 | Identify Compose-only variables; leave random user/password for the operator, set the dedicated local vhost and loopback host-port defaults. These are not production bootstrap credentials. |
| 45-48 | Identify migration-only permission and public CA settings; leave both blank. Blank permission cannot authorize apply; blank CA chooses the existing bundled public certificate and never disables verification. |
<!-- /line-guide -->

### Verification workflow — [source](/Users/softage/Designer%20Projects/starter/cadmium/.github/workflows/checks.yml)

<!-- line-guide: .github/workflows/checks.yml -->
| Lines | Explanation |
| --- | --- |
| 1-13 | **Inherited:** workflow title, main push/PR triggers, contents-read permission, ref-scoped cancellation group, verify job and ubuntu-latest runner. No deploy/push/secret permission is added. |
| 14-16 | **New:** cap total runner time at 25 minutes and explicitly keep the API jobs flag false in ordinary CI. Local integration workers receive their own true setting from the fixture, not this global API flag. |
| 17-26 | Retain Redis 8, random mapped port and short ping health policy; tighten its published host binding to literal 127.0.0.1. No PostgreSQL bridge service is defined. |
| 27-40 | Retain RabbitMQ 4.2 test-only vhost/user/password, two Erlang schedulers, random loopback AMQP host port and bounded quiet health probes. User/vhost match the unchanged broker guard; the dedicated disposable vhost owns Celery's delayed topology. |
| 41-49 | **Inherited:** checkout, Node 24 with npm cache and the existing pinned uv setup action. |
| 50-54 | Sync the locked Python 3.11 dev group, now including pinned pgserver as well as SQL/test dependencies; install converter locked npm dependencies with scripts/audit/funding disabled before real prefork/conversion tests. |
| 55-63 | Install distro Bubblewrap normally; find the trusted setup-node executable; if it is not already the absolute production path, install a mode-0755 copy there; report version. No sysctl/LSM/seccomp/AppArmor weakening. |
| 64-70 | Run the exact mandatory Linux preflight through locked/no-env-file uv with the explicit Node path; denial fails CI. Then run standalone converter geometry/CPU-thumbnail tests, not just the trusted namespace probe. |
| 71-78 | Label HTTP emulation and true server-loopback binding; pass only fixture Redis/broker URLs with assigned ports; invoke the existing runner with explicit temporary-database/all-tests flags. It initializes, identity-checks and tears down its own native cluster, clears environment and runs pytest once. No bridged DB URL/bootstrap, selective prefork exclusion or failure masking remains. |
| 79-79 | **Inherited:** install root npm dependencies before root tests, pure TypeScript helper imports or build. |
| 80-94 | Retain the pure migration guard test: Node/tsx quoted heredoc, synthetic project/URL strings and helper imports; verify default check, conflicting modes, target/confirmation, TLS-query refusal and strict outer wrappers without connecting to SQL. |
| 95-102 | Retain checksum-only migration/ledger arrays and assertions for pending, matching replay no-op, missing baseline and changed 009 rejection; print a nonsecret pass and close the JS heredoc. Not SQL apply evidence. |
| 103-109 | Preserve root unit tests, fresh Next build **before** route-type-dependent typecheck, no seeds/apply/cloud tests, and Chromium regression-engine installation. |
| 110-123 | Preserve local legacy browser fixture settings, loopback API/Next startup, bounded readiness loop, nonproduction gateway, site URL, logs and health probe. These remain CI steps, not a locally rerun legacy suite in this follow-up. |
| 124-124 | Preserve the actual Next-relayed jobs-capabilities assertion `enabled === false` in the ordinary guest/disabled environment; parse/assert errors fail the step. |
| 125-128 | Preserve F3D availability/410 checks, untrusted-Origin upload denial and the entire legacy browser command. Its only config exclusion is the new jobs spec, covered independently next. |
| 129-130 | Run `npm run test:jobs` **after** legacy success; the dedicated config owns a separate compiled public-fixture environment/origin and both desktop/mobile projects without credentials or CI auth writes. |
<!-- /line-guide -->

### Backend development manifest — [source](/Users/softage/Designer%20Projects/starter/cadmium/backend/pyproject.toml)

<!-- line-guide: backend/pyproject.toml -->
| Lines | Explanation |
| --- | --- |
| 1-16 | **Inherited, unchanged:** project metadata, Python minimum and existing API/worker runtime dependencies with their version bounds. No PostgreSQL test package is a runtime requirement. |
| 17-18 | Preserve pytest/psycopg dev bounds and add exactly `pgserver==0.1.4` for reproducible packaged native test-cluster binaries; uv.lock pins its transitive graph and artifacts. CI explicitly chooses Python 3.11. |
| 19-22 | **Inherited, unchanged:** separator and pytest settings keep project imports and the complete tests directory; no skip/selection policy is added. |
<!-- /line-guide -->

### Migration runner — [source](/Users/softage/Designer%20Projects/starter/cadmium/scripts/migrate-009.ts)

<!-- line-guide: scripts/migrate-009.ts -->
| Lines | Explanation |
| --- | --- |
| 1-5 | Import the existing pg client and only standard cryptography/file/path/URL helpers. Importing them does not connect to SQL or load dotenv. |
| 6-14 | State the explicit-env contract; fix the four reviewed source names and required 006–008 baseline; define the 20-character project grammar and narrow option/migration/ledger/inventory TypeScript shapes. |
| 15-24 | Define a migration-specific exception with a static safe human message plus code; centralize conditions so validation failures never carry the rejected URL/argument/password as error text. Class/function closing syntax stays in this range. |
| 25-34 | Parse help as the sole help argument; start with no mode/confirmation; walk arguments, permit one explicit check/apply flag and reject duplicate/conflicting modes. |
| 35-45 | Consume one well-formed project confirmation value, reject unknown/repeated flags, require confirmation to accompany apply, and return read-only check when no mode was given. No environment permission can turn this default into apply. |
| 46-59 | Parse the configured public origin with sanitized URL errors; require HTTPS, no control/space contamination, exact canonical project host, no alternate port/credentials/path/query/fragment and a valid reference; return only the public project identifier. |
| 60-70 | Read only explicitly supplied public/API origins and DATABASE_URL; require presence/agreement; reject a mismatching confirmation even if the permission variable is set; require exact `yes` or matching confirmation for apply. |
| 71-85 | Sanitize URL parse failures, require a clean direct postgres/postgresql target on the matching db host/default-or-5432 port, postgres database/user and a password, with no fragment; permit no query or just one compatible sslmode. Reject poolers, URL-based TLS/options overrides and ambiguous duplicates. |
| 86-96 | Decode the password once, rejecting invalid encoding/NUL; treat blank CA override as absent and require any nonblank override to be absolute; return the private connection parts only to the caller, never log them. |
| 97-112 | SHA-256 the complete source; split wrapper parsing into physical lines, find first/last nonblank non-comment statements, require exactly the expected outer wrappers and only two standalone transaction lines; remove their indices only and preserve all other SQL/PLpgSQL text. |
| 113-127 | Build a unique ledger map; require each 006–008 source/entry and matching checksum; require the 009 source; return pending if absent, already-applied if identical, or throw on difference. This pure helper performs no IO. |
| 128-141 | Query five inventory aggregates in one SQL statement: account/profile/model/version UUID sets and all object UUID/bucket/key sets, each count as text plus ordered MD5 fingerprint. Deterministically order by inventory and return aggregates, not records/file bytes. |
| 142-157 | Validate the 009 source/body before starting; select read-only/check versus apply transaction; acquire the existing migration advisory mutex before table/ledger inspection; require the baseline ledger and read only the four relevant rows with bound IDs; delegate checksum decisions. |
| 158-165 | Identical replay rolls back without writes/inventory scans and reports unchanged; only a pending apply locks existing inventory tables in SHARE mode to exclude concurrent writers during preservation checks. |
| 166-171 | Take the pre-inventory and derive safe counts; a pending check rolls back and returns its pending/unchanged status/hash/counts without executing the migration or writing a ledger. |
| 172-182 | Execute stripped additive SQL, take a second inventory, require equality, insert bound 009/hash ledger values, then commit and report preserved counts. On any failure attempt rollback without masking the original error, then propagate only to the sanitizing boundary. |
| 183-196 | Convert known validation failures to their fixed code and map recognized database/network/TLS/filesystem codes to a fixed safe vocabulary; all unknown external codes become MIGRATION_FAILED. No raw message/stack/connection value is emitted. |
| 197-205 | Main reads argv; help prints only usage/confirmation/export requirements and returns before configuration, filesystem or connection work. |
| 206-212 | Validate exported target/authorization; load the four fixed repository SQL files relative to this module (not cwd/env filenames), calculate raw checksums, validate the real 009 wrapper, and read only the approved public CA path/default. |
| 213-219 | Build pg connection fields explicitly, enforce CA/certificate/hostname checks, set a nonsecret application name and bounded timeouts, fix the search path and set default transaction read-only for check. No raw connection string can override SSL. |
| 220-232 | Sanitize asynchronous client errors too; connect only after all earlier guards, run the transaction, log only migration/mode/TLS/baseline/status/hash/safe counts, and always close the connection. Successful connection/report is runtime behavior, not a claim it ran here. |
| 233-240 | Run main only when this file is the invoked entrypoint, allowing offline helper imports; catch errors and output only migration ID/safe code, then exit nonzero. No dotenv/report/secret-file side effect is introduced. |
<!-- /line-guide -->

### Sandbox preflight — [source](/Users/softage/Designer%20Projects/starter/cadmium/backend/scripts/check_worker_sandbox.py)

<!-- line-guide: backend/scripts/check_worker_sandbox.py -->
| Lines | Explanation |
| --- | --- |
| 1-18 | Define the narrow Linux-isolation/non-health-check purpose; import standard async/JSON/OS/path/regex/mode/process/temp/URL helpers; make the known backend importable from a script invocation; reuse the actual converter adapter and enumerate every required namespace, including mount (`mnt`). |
| 19-30 | Define safe preflight codes and a minimal assertion helper; blank separators/function boundaries introduce no behavior. No rejected value is attached to an error. |
| 31-38 | Run only trusted executable version probes with the fixed child environment, disabled stdin, closed inherited descriptors, captured output and five-second deadline; reject nonzero, oversized stdout or stderr and decode only bounded ASCII version text. |
| 39-46 | In runtime mode import the existing broker/settings, require explicitly enabled/configured jobs with public/service keys, and require HTTPS. This validates values without sending a provider request. |
| 47-51 | Require exact UID/GID 10001; read self status to require no-new-privileges and zero effective capabilities; inspect own mount table for a read-only root. No privileged host policy is changed. |
| 52-58 | Parse the explicit broker URL, reject missing/default guest credentials and missing/root vhost after percent decoding; reuse the real Celery factory for protocol/namespace/TLS policy validation, then close the unconnected app. |
| 59-67 | Require Linux/non-root, validate the exact bwrap executable through the production helper, reject setuid/setgid mode and versions below 0.8.0, then record parent namespace IDs for comparison inside the sandbox. |
| 68-80 | Create only a fresh temporary root/private work directory and harmless sentinels; ask the adapter for trusted converter/Node paths; enforce Node 24; build its unchanged Bubblewrap command with an exact input basename and locate the converter CLI portion after memory flags. |
| 81-94 | Start the trusted embedded JS probe; import only fs/assert; define denial checks accepting specific permission/absence/read-only errors, rejecting success/unexpected errors; compare each actual child namespace ID with the parent. This verifies a separate network namespace rather than mistaking connection refusal for network isolation. |
| 95-105 | Require the exact fixed environment-key set and consistent real/effective UID; verify the one allowed source read; deny outside sentinel read/write, passwd/API-tree reads, source/manifest writes and converter/Node executable writes. No secret file is read or printed. |
| 106-109 | Prove private-work write/unlink is allowed and emit only the production supervisor's expected stage protocol; terminate the string. These are probe protocol markers, not model conversion or a fake user thumbnail. |
| 110-117 | JSON-encode only namespace identifiers, fixed env-key names and fresh sentinel paths into explicit placeholders, preventing string/quote injection; replace those markers in the trusted probe. |
| 118-125 | Keep real production mounts/namespaces/limits and replace only its converter CLI with Node `-e` trusted code; invoke the real supervised process-group runner with a 15-second deadline; require the outside sentinel unchanged and no outside file, then leave the temporary-directory context to clean it. |
| 126-138 | Parse help without probing; otherwise accept only no argument or `--runtime`, require Linux, apply restrictive umask, optionally verify container/runtime settings, run the namespace probe and print an explicit non-cloud/non-geometry success result. |
| 139-150 | Guard the script entrypoint; report recognized refusal codes or one generic sanitized failure for OS/Node/adapter errors; exit 1. Never echo raw diagnostics/private paths, retry without isolation or accept an unsafe flag. |
<!-- /line-guide -->

## External reference points

These references inform host qualification; they are not evidence of an executed deployment:

- [Docker Compose service/container limits](https://docs.docker.com/reference/compose-file/services/) and [default seccomp restrictions](https://docs.docker.com/engine/security/seccomp/).
- [Docker tmpfs constraints](https://docs.docker.com/engine/storage/tmpfs/).
- [Bubblewrap upstream usage/security model](https://github.com/containers/bubblewrap).
- [Celery RabbitMQ/quorum and native delayed-delivery behavior](https://docs.celeryq.dev/en/stable/getting-started/backends-and-brokers/rabbitmq.html).
- [RabbitMQ quorum availability requirements](https://www.rabbitmq.com/docs/quorum-queues).

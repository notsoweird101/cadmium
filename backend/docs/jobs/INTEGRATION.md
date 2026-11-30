# Real local jobs integration

## Boundary and current verification

**Current verification — 30 November 2026 (IST): the parent task `t3` passed all 80 SQL/integration cases in 154.14 seconds (61 SQL + 19 integration/safety), after its importable `tasks.py` prefork-registration fix.** That fix and the regression tests were not edited by this verification-wiring follow-up. The older `79 passed / 1 failed` finding below is retained as **resolved history**, not the current result. Linux container/staging execution remains unverified.

**New full-suite runner verification:** `--temporary-database --all-tests` passed **473 tests, with 1 expected Redis opt-in skip and 1 upstream TestClient warning, in 159.92 seconds**, exit 0. One pytest process collected the entire Python suite, including SQL, real RabbitMQ/Celery and the native prefork regression. PostgreSQL **16.2** came from the pinned development package; the shared broker remained on the approved loopback port **54084**. No Redis URL was supplied. The runner stopped its PostgreSQL process and removed the private cluster; a subsequent check found no runner-cluster directories and the broker still listening. These are local SQL/queue/HTTP-emulation results, not hosted Supabase or remote CI acceptance.

This suite exercises the **production FastAPI routes, HTTP `Provider`, outbox dispatcher, RabbitMQ publication, Celery entry point, worker runtime and STEP sandbox adapter**. Job state is never replaced with a Python state machine: migrations 001–009 and their actual role-scoped PostgreSQL RPCs run on a new local database.

The HTTP server is deliberately labeled **LOCAL Auth/REST/Storage EMULATION**, not a Supabase server and not hosted Supabase compatibility evidence. Auth tokens and signed capabilities are temporary in-memory fixtures. File bytes are kept in a bounded in-memory object store; object metadata is real SQL. API requests use Starlette `TestClient` with a browser-equivalent Origin header; all Provider and worker-to-fixture requests use real loopback TCP HTTP. There is no Next.js server or browser in this suite.

**Historical pre-fix native execution, 30 November 2026 (IST): 79 passed, 1 failed; no skipped or deselected cases in that combined run.** That was **61 unchanged SQL cases passed**, plus **18 integration/safety cases passed and one native-prefork case failed** with `celery.exceptions.NotRegistered`. The unchanged regression now passes as recorded above. Business scenarios still use separate single-concurrency Celery `solo` processes on macOS, not eager tasks or mocked database state. The separate shared delayed-topology caveat below remains; no production-readiness claim follows from either local result.

## Original harness files and follow-up scope

The original integration workstream authored these files; this follow-up changes only the runner/guide within this list:

- [Integration scenarios](/Users/softage/Designer%20Projects/starter/cadmium/backend/tests/test_jobs_integration.py)
- [SQL-backed HTTP emulation](/Users/softage/Designer%20Projects/starter/cadmium/backend/tests/fixtures/jobs_http_fixture.py)
- [Process/broker/API support](/Users/softage/Designer%20Projects/starter/cadmium/backend/tests/fixtures/jobs_integration_support.py)
- [Reproducible local runner](/Users/softage/Designer%20Projects/starter/cadmium/backend/scripts/verify_jobs_local.py)
- [This integration guide](/Users/softage/Designer%20Projects/starter/cadmium/backend/docs/jobs/INTEGRATION.md)

The suite imports `Database`, `local_connection_options` and the guarded `local_database` pytest fixture from the existing SQL test module. Neither the original harness nor this follow-up modifies that module, `jobs_local_bootstrap.sql`, migrations, API/provider/runtime/broker/dispatcher/converter source or frontend UI. The follow-up changes only the runner, verification wiring/docs and the **development-only** `pgserver==0.1.4` manifest/lock pin. It does not load dotenv files, read production credentials, access remote application data, commit or deploy anything. New runner guards were tested with inline offline commands, not by editing another workstream's integration tests.

## Reproduce safely

Prerequisites: Python **3.11** with the backend's locked development group; Node **24** and the converter's locked npm dependencies; native macOS `sandbox-exec` or Linux Bubblewrap. The approved RabbitMQ fixture must already be running. This runner neither creates nor stops RabbitMQ or Redis. **`pgserver==0.1.4` is now pinned in the dev group and `uv.lock`**, including the Python 3.11 Linux/macOS wheels and transitive hashes. It supplies packaged PostgreSQL binaries, not a system database service, and needs no Docker or remote DB. Runtime `uv sync --no-dev` does not install this test-only dependency.

Set `CADMIUM_TEST_BROKER_URL` only to the approved fixture endpoint. Accepted URL shape:

```text
amqp://cadmium_fixture:<fixture-only-password>@127.0.0.1:<explicit-port>/cadmium-test
```

The local execution used loopback broker port **54084**. Passwords are deliberately not copied into this guide. There is no implicit broker, guest account, remote hostname, query-string override, alternate vhost or fallback to application configuration.

From the backend directory, with that broker test variable exported and no dotenv loading:

```sh
uv sync --locked --python 3.11 --group dev

# Integration module only (the original narrow default):
uv run --locked --no-env-file --python 3.11 \
  python scripts/verify_jobs_local.py --temporary-database

# Include the existing SQL9 regression module in the same fresh cluster:
uv run --locked --no-env-file --python 3.11 \
  python scripts/verify_jobs_local.py --temporary-database --database-tests

# Entire Python suite, exactly once; this is the CI command:
uv run --locked --no-env-file --python 3.11 \
  python scripts/verify_jobs_local.py --temporary-database --all-tests

# Target one scenario without weakening any safety checks:
uv run --locked --no-env-file --python 3.11 \
  python scripts/verify_jobs_local.py --temporary-database --case real_step_commit
```

`--all-tests` and `--database-tests` are mutually exclusive. `--all-tests` also rejects `--case`, so the complete-suite command cannot quietly become a filtered pass. The original integration-only / integration-plus-SQL commands retain their optional case selection. No subprocess runs an additional copy of the suite.

Optional **`CADMIUM_TEST_REDIS_URL`** is accepted only as `redis://127.0.0.1:<explicit-port>/<numeric-db>` or `redis://[::1]:<explicit-port>/<numeric-db>`, with a port from 1–65535 and canonical nonnegative decimal database index. No hostname/DNS (including `localhost`), credentials, implicit port, other scheme, query, fragment, percent encoding, whitespace or alternate loopback spelling is accepted. An explicitly empty/invalid value fails **before** temporary-directory creation or service imports; omission leaves the existing Redis lab explicitly skipped. CI supplies its disposable Redis service's actual mapped loopback port. The runner never starts/stops Redis or adopts an application Redis variable.

`--temporary-database` is explicit permission to create and destroy a **new** private native cluster. The runner selects a loopback ephemeral TCP port, initializes a previously nonexistent directory, verifies its PID-file data directory/port and SQL `data_directory`/`listen_addresses`, then creates exactly `cadmium_jobs_test_integration`. Its bootstrap connection to `postgres` is confined to that just-started cluster; it never connects to an existing application database. Every application/test connection is derived from `local_connection_options`, which pins loopback addresses, disables passfile lookup and SSL negotiation, and bounds SQL/connect/lock waits. A port race fails startup rather than adopting another server.

The runner reads **only** the broker test URL and optional guarded Redis test URL, clears inherited configuration before importing application libraries, then launches pytest with curated local settings, its **newly constructed** `CADMIUM_TEST_DATABASE_URL`, the guarded broker URL and Redis only if validated. It never adopts an inherited database URL, service-role key, pytest selection/plugin flag or application setting. Workers receive a different explicit allowlist: local fixture URL, obviously fake public/service keys, their own queue namespace, jobs enabled, one-concurrency settings, private scratch/HOME directories, converter root/Node paths and test deadlines. No application `.env` files or inherited cloud/PG/proxy variables are used.

**Pool choice is explicit, not a hidden repair:** business cases use `--pool=solo` on macOS and `--pool=prefork` on Linux. Both run the production Celery entry point in another OS process; conversion starts the real sandboxed Node subprocess. An additional, un-xfailed test always requests `prefork`, including on this Mac, and now passes after the parent's runtime fix. This follow-up changes neither that pool choice nor any regression assertion. Passing solo tests and the small prefork-notification case do not certify Linux deployment or every pool-level limit.

### CI and direct pytest

The authored workflow uses the **same native private-cluster `--all-tests` command above**, not a bridged PostgreSQL service or separate database bootstrap. PostgreSQL binds `127.0.0.1` itself, satisfying the unchanged `inet_server_addr()` assertion as well as the existing name/ownership/advisory-lock/reset guards. CI installs the locked dev group, real converter and Bubblewrap, and must pass the real Linux namespace preflight first; namespace denial fails the job without global AppArmor/sysctl changes or an unsandboxed fallback. Remote CI and native Linux/container execution have **not** been run here.

An operator already owning a truly disposable **native loopback** database and approved broker can instead export both test URLs and run the narrow module directly:

```sh
python -m pytest -q -ra --tb=short tests/test_jobs_integration.py
```

The database name must be exactly **`cadmium_jobs_test_integration`**, on a literal/pinned loopback address. Its schemas are reset by the existing safety bootstrap. Do not point it at useful data. Both guards run **before** requesting the destructive SQL fixture. The existing fixture holds its database advisory lock and replays unchanged migrations 001–009. Tests truncate their fixture rows only after owned workers and HTTP connections stop. The native runner additionally stops PostgreSQL and removes its entire temporary directory in `finally`.

Without either direct-pytest opt-in the service-dependent cases explicitly skip. They do not discover credentials, try a default port, replace RabbitMQ with `memory://`, enable Celery eager mode, or run unsandboxed conversion. Missing native converter prerequisites also produce a stated skip; a configured-but-failing native converter/worker is a failure, not a skip. The runner and CI do not weaken those checks; CI's mandatory preflight prevents a missing/denied Linux sandbox from being reported as a pass.

## What the scenarios assert

| Scenario | Real boundaries/assertions |
| --- | --- |
| Broker guards (9 cases) | Reject remote/default/wrong-user/wrong-vhost/options endpoints before IO; pin localhost to 127.0.0.1. |
| SQL-backed API and projections | Capabilities, authenticated reserve/original upload/enqueue 202, no API-side publication, stable same-request/alias identity, changed-detail conflict, owner isolation, real SQL column ACL and service RPC privilege denial, queued-reservation resume rejection. |
| STEP → atomic commit → notification | Two actual STEP/STP originals; real JSON AMQP task envelope/routing/durable delivery; premature real notify task inserts nothing; separate model/notification processes; pause immediately before real finish RPC; single-statement SQL snapshots before/after atomic commit; GLB/PNG headers, triangle/part counts and dimensions; second outbox dispatch; one persisted notification; read idempotency; duplicate execution and notification task delivery leave one revision/notice. |
| Immutable version downloads | Queue original-v1 GLB and original ZIP while export workers are stopped; actually create v2 through another conversion; start real export consumer; outputs still use v1 bytes/metadata; inspect ZIP header/CRC/manifest/source bytes; fresh signed links; make current model private through owner API; different requester receives 404 without any additional signing. |
| Publisher confirm before SQL ack | Broker accepts an actual task; terminate only the fixture RPC's PostgreSQL backend before ack; unpublished leased SQL event remains; immediate redispatch is blocked; expire just that test lease; same event/task UUID is delivered twice and only one model version commits. |
| Database connection loss | Terminate the actual SQL TCP backend for one progress RPC after job claim; production runtime records retryable `dependency_unavailable`; no model/notice exists; real ten-second SQL backoff elapses; second actual process attempt succeeds. |
| Forged STEP (2 cases) | Bad signature fails at validating; forged STEP envelope passes the prefix but fails in the real converter at converting; no output/model/revision/retry generation; duplicate delivery does not add attempts; real terminal notify task persists one safe failure message. |
| Cancellation / stale lease (2 cases) | Pause after real output uploads but before finish; API cancellation or actual SQL lease recovery fences the in-flight finish to NULL; stale attempt can retry under a different lease; no duplicate version; expired orphan inventory is removed through production `clean_artifacts`, with actual HTTP file deletion and SQL acknowledgment. |
| Native prefork regression | Cancel a real queued job, publish its real notification, inspect its raw JSON route and start a separate prefork worker. Require the actual notification RPC and one SQL notice. Now passes after the parent's registration fix; never marked xfail or silently switched to solo. |

The two source byte fixtures are derived only from the converter's original CADmium six-face cuboid, never downloaded CAD. The second changes its three display labels and filename, not its geometry, and is placed at `[30,0,0]` mm with `[0,0,90]` degrees. The single-source expectation is **12 triangles / 1 part / `[10,20,30]` mm**. Their combined conservative extent is **24 triangles / 2 parts / `[30,20,30]` mm**. Original bytes are compared after processing and byte-for-byte inside the actual ZIP.

## Failure injection is not a mock state machine

- `disconnect_once` uses `pg_terminate_backend` against precisely the newly created handler connection's backend PID. PostgreSQL, the HTTP error boundary and production `ProviderError` handling do the rest. It does not stop the database or kill unrelated sessions.
- `pause_once` is a bounded threading gate before a named RPC begins. It changes scheduling, not its result or SQL implementation. It holds no SQL transaction/row lock while paused. It enables deterministic checks at the commit/cancellation boundary without relying on a race or a long CAD file.
- Only publisher/worker lease deadlines and orphan retention timestamps are advanced in explicitly identified test rows. The ten-second retry is waited in real time. No job status, model version or notification outcome is manufactured in Python.
- Duplicate messages are published through production `publish_event`; raw queue reads use AMQP `basic.get`, hold all inspected messages together and requeue them for real worker consumption. Assertions wait for actual completed RPC observations rather than assuming that a successful send means execution.
- Kombu's valid direct-exchange optimization was observed on the wire: exchange `""` and routing key equal to the exact namespaced queue. The tests accept that pair or the explicitly named direct exchange plus its declared suffix. They do not assume that the configured exchange name must appear in every delivered envelope, and never accept another namespace or route.

## Bounds, isolation and cleanup

Each test creates a random `test_<16-hex>` namespace. Production queues remain durable quorum queues with publisher confirms and dead-letter routing. Normal consumers receive only selected task queues, never the dead-letter queue. The harness stops each worker before checking its exact queues have zero consumers, deletes only those four names (including dead letters) and their two exchanges, and verifies queue absence with passive declarations. RabbitMQ quorum queues reject conditional `if-unused` deletion, so the harness performs the explicit ownership/zero-consumer check first and uses unconditional deletion **only for those owned names**. No shared broker stop/purge/delete-all operation exists.

The HTTP fixture binds **127.0.0.1 on port 0**, has at most eight active request threads, five-second socket deadlines, at most 4 MiB per body/object and 32 MiB of stored bytes, a 1,000-capability ceiling, and bounded diagnostic deques. Its query grammar is deliberately narrow: allowlisted public tables/functions, checked SQL identifiers, bound values, `eq`/`is.null`, bounded ordering/paging and only the PATCH operations these API scenarios need. The database, not the HTTP fixture, decides RLS and privileges.

Condition waits use a monotonic **30-second deadline** and 50 ms event polling, with separately bounded SQL/AMQP probes. Test converter wall time is 20 seconds; Celery soft/hard task flags are 25/28 seconds; the one-shot commit gate is 20 seconds. **Solo does not implement prefork's soft/hard task timers**: on macOS the converter's own real wall/CPU limits, HTTP deadlines, stage polling and owned-process teardown are the relevant bounds. Worker startup waits for real AMQP consumer registration, not a fixed startup sleep. Graceful worker shutdown gets 25 seconds, followed by bounded owned-process-group termination only on failure. The entire pytest subprocess is bounded to 300 seconds. These deliberately small fixtures are not large-file performance or maximum-limit tests.

Fixture HTTP access/error logs are disabled. Worker pipes are drained continuously, but only recognized task names, UUIDs, safe failure codes, exception class names, allowlisted library/application code-frame names and line numbers, and lifecycle markers enter bounded retained diagnostics. Raw banners, credentials, URIs, signed tokens, provider bodies, source filenames and complete traceback text are discarded. Temporary database logs stay in the disposable directory and are removed. No raw logs or credentials are written into this repository.

## Explicit limitations

- Not hosted Supabase/Auth/PostgREST/Storage compatibility: no real JWT verification, hosted signing, object-store persistence/durability, TUS resumable transfer, CORS/preflight, TLS, browser cookies or production storage policies. Signed PUT is an emulated capability transfer, not the frontend's TUS protocol.
- TestClient is the actual ASGI route/dependency/middleware stack, not an external Uvicorn listener, Next relay or browser. Frontend behavior is verified separately by its owner.
- The real `dispatch_once` core runs inside pytest with real HTTP/AMQP IO, not as a separately supervised dispatcher daemon. Daemon signal handling, automatic restart and long-running scheduling are not certified by these tests.
- Real native macOS sandbox conversion is not Linux container/cgroup qualification. No Docker, Linux total-memory enforcement, hostile maximum-size stress, RabbitMQ cluster failover, host reboot, or long-duration soak is claimed here.
- PostgreSQL transactions, RLS and uniqueness are real; auth/storage bootstrap schemas remain purpose-built local substitutes. SQL state-machine coverage lives additionally in the unchanged database suite.
- The HTTP emulation's content/transport/method limits are smaller/narrower than production, intentionally. Unsupported fixture routes fail rather than quietly synthesizing business data.
- Existing signed URLs are not retroactively revoked by changing model visibility; the assertion is that a **new** API link request checks current visibility and does not sign after revocation.
- The publisher-ack test injects a real SQL connection failure after confirmed publication, rather than killing the publisher process at an uncontrolled instruction. It covers that failure window, not every broker/publisher crash interleaving.
- Forced interpreter termination/SIGKILL or the emergency whole-suite watchdog can bypass Python fixture finalizers. Such a run is not certified as cleaned up; it requires checking the owned processes/namespaces. Normal success and assertion-failure runs here execute their teardown. There is deliberately no destructive global-queue recovery shortcut.

## Findings and final execution ledger

### Resolved historical parent issue 1: native prefork received a task but never reached its body

**Resolved by the parent `tasks.py` registration change:** parent task `t3` passed **80 / 80 in 154.14 s**; the follow-up full-suite run also passes the unchanged prefork regression. The original diagnosis and failed-run evidence below remain intact for traceability, not as a current blocker. Requalify on the intended Linux deployment pool.

Exact reproduction with the approved broker test variable already exported:

```sh
uv run --locked --no-env-file --python 3.11 \
  python scripts/verify_jobs_local.py --temporary-database --case prefork_process
```

Observed on macOS, Python **3.11.16**, Celery **5.7.0**, Kombu **5.7.0**, Billiard **4.3.2**: RabbitMQ delivers `cadmium.notify`; the prefork child raises **`celery.exceptions.NotRegistered`**, before `deliver_job_notification` reaches the HTTP fixture. Sanitized code frames identify the pool work loop (line 369), `fast_trace_task` (line 798) and the task registry's `__missing__` (line 18). This identifies a task-registration failure in the spawned pool child, not a STEP-conversion or SQL failure. The fixture's RPC observation remains absent, so the notification never persists. The test fails at its 30-second condition deadline. A standalone execution reported **1 failed, 18 deselected** in **38.03 s**, including startup/teardown. The same production task executes with a separate solo worker.

The safe diagnostic retained from the final real run is equivalent to:

```text
cadmium.notify <outbox-uuid> received
worker error (raw text suppressed)
code frame pool:369:workloop
code frame trace:798:fast_trace_task
code frame registry:18:__missing__
exception type celery.exceptions.NotRegistered
Timed out after 30s: real worker RPC deliver_job_notification
```

The historical investigation concerned factory-local registration and the [worker entry module](/Users/softage/Designer%20Projects/starter/cadmium/backend/cadmium_api/worker.py). The parent's importable [tasks module](/Users/softage/Designer%20Projects/starter/cadmium/backend/cadmium_api/tasks.py) resolves that failure; this follow-up makes no runtime or library patch. Do not infer Linux failure or success from the Mac results; reproduce in the intended deployment pool too.

### Parent issue 2: Celery creates shared delayed-delivery topology

The real worker startup also created **28 queues named `celery_delayed_0` through `celery_delayed_27`**, outside the requested `test_<uuid>` namespace, even though this application schedules retries in SQL and does not use ETA tasks. The installed Celery `DelayedDelivery` bootstep automatically enables itself when quorum queues are detected. This occurs with solo too; it is independent of the prefork task failure.

The same single-case command above is sufficient to start that bootstep. The shared broker owner's read-only `rabbitmqctl list_queues -p cadmium-test name consumers` confirmed those names. The harness deletes only its own exact namespaced queues/exchanges, **not** global `celery_delayed_*` names; global names must remain under the parent's fixture lifecycle/production-topology decision. Accordingly, a complete namespace-isolation claim is blocked. Do not disable quorum safety or substitute an in-memory broker just to make the test green.

### Historical pre-fix unfiltered run and cleanup

From the backend directory with the approved `CADMIUM_TEST_BROKER_URL` exported, the actual final command was:

```sh
uv run --no-env-file --no-sync --with pgserver==0.1.4 \
  python scripts/verify_jobs_local.py --temporary-database --database-tests
```

Result: **79 passed, 1 failed, one upstream TestClient deprecation warning, 183.87 s**; exit status **1**. No `-k`, skip or xfail excluded the prefork regression. Within that run the authored module contributes **18 passed / 1 failed**: nine pure connection guards, nine real business integration cases and one failing real prefork case.

Cleanup completed even for the failing case: every owned worker exited, every test's exact four queues (including dead letters) and two exchanges were removed, passive declarations verified queue absence, HTTP fixture connections/threads closed, and the new PostgreSQL instance stopped before its temporary cluster was removed. A final read-only broker inventory contained **no `test_*` queues**, only the 28 global delayed queues noted above, each with **zero consumers and zero messages**. Those global names were deliberately **not deleted**. A filesystem audit found **zero remaining native-runner/test temporary roots**. The shared RabbitMQ broker remained running; no database runner was left active.

Historical opt-out execution with **neither** test URL set:

```sh
env -i PATH=/usr/local/bin:/opt/homebrew/bin:/usr/bin:/bin HOME=/tmp \
  PYTEST_DISABLE_PLUGIN_AUTOLOAD=1 PYTHONDONTWRITEBYTECODE=1 \
  .venv/bin/python -m pytest -q -ra --tb=short tests/test_jobs_integration.py
```

Result: **9 passed, 10 explicitly skipped**, one upstream warning, **0.43 s**. No default service was contacted. The documentation coverage/syntax check also passed for **all 1,294 physical / 1,170 nonblank Python lines**. The approved broker password was confirmed absent from the authored source and documentation.

### Earlier scoped run and recorded versions

The command below previously ran **79 passed, 1 deselected**, one upstream TestClient deprecation warning, in **147.22 s**. That is all 61 existing SQL9 cases plus the 18 integration/safety cases other than the explicitly named prefork regression, on real PostgreSQL **16.2**, RabbitMQ **4.2.9**, and native sandboxed Node **24.14.1**. It is a scoped business-flow pass, not an unfiltered pass; these counts must not be added to the final run as new cases:

```sh
uv run --no-env-file --no-sync --with pgserver==0.1.4 \
  python scripts/verify_jobs_local.py --temporary-database --database-tests \
  --case 'not prefork_process'
```

Other installed versions recorded locally: psycopg **3.3.9**, pytest **9.2.0**, HTTPX **0.28.1**, FastAPI **0.165.0**, Starlette **1.10.0**. The warning about Starlette's HTTPX-based TestClient is pre-existing dependency behavior; no dependency changes were made in this scope.

The first all-prefork attempt reported **10 passed, 8 failed**. It was not represented as a pass. Harness-only corrections included checking the fixture's three block-label occurrences, using quorum-compatible owned-queue deletion, and accepting Kombu's valid default-direct-exchange routing. Two setup-run namespaces whose cleanup initially failed were explicitly recovered by their exact names after confirming zero consumers; their queue absence was verified. No unrelated queues or broker lifecycle were touched.

## Complete authored-source walkthrough

The following contiguous ranges cover **all 1,318 physical lines, including 1,192 nonblank lines**, in the four Python files, including the follow-up runner changes. Blank separators, continuation lines, decorators, closing brackets and exception/finally delimiters belong to their adjacent explained block. The bootstrap/migrations and parent sources are reused, not reauthored or counted here. These explanations describe actual behavior, including failure/cleanup paths and the emulation's limitations; they are not a claim of branch coverage.

### Integration scenarios — [source](/Users/softage/Designer%20Projects/starter/cadmium/backend/tests/test_jobs_integration.py)

<!-- walkthrough: tests/test_jobs_integration.py -->
| Lines | Explanation |
| --- | --- |
| 1-29 | State the two opt-ins and emulation boundary; import byte/ZIP/JSON/process/path utilities and pytest; clearly skip if optional SQL/Celery dependencies are missing; import production task names/errors and only the owned support modules. Import the existing SQL fixture under its real name so pytest can resolve it without rewriting bootstrap/migration logic. |
| 30-45 | Module-scoped `local_optin` reads only the two test URLs, skips when either is missing, delegates DB parsing to the existing strict helper, requires the exact integration DB name, validates/pins the broker, and checks native platform/sandbox/Node/dependency availability. Nothing connects or resets SQL before those checks pass. |
| 46-51 | `integration_database` requests the imported SQL fixture dynamically only after the guards. That fixture supplies real migrations, identity checks and the advisory lock. |
| 52-66 | Per-test `rig` truncates only this disposable database's fixture rows; makes a private temporary directory; enters/exits the process/HTTP rig around the test; and always truncates fixture rows again after rig teardown. Context-manager nesting ensures files disappear even on assertion failures. |
| 67-79 | Eight parametrized unsafe broker URLs cover remote host, wrong vhost/user, missing explicit port, query/fragment overrides, in-memory transport and deceptive localhost suffix. Every one must raise before IO. |
| 80-86 | A ninth pure guard case verifies localhost becomes literal 127.0.0.1 while preserving the explicitly supplied port, avoiding DNS-based redirection. |
| 87-92 | `assert_safe_job` checks expected frontend fields, rejects internal input/result/lease/identity-bookkeeping columns, and rejects broker/signed-token strings in the serialized projection. |
| 93-108 | `assert_wire` inspects actual JSON UTF-8 AMQP deliveries: exact production task name and outbox event ID, one job-ID argument, empty kwargs/callback graph, correct namespaced route (including Kombu's equivalent direct-exchange optimization), persistent delivery mode and absence of CAD bytes/storage/auth data. |
| 109-119 | `committed_snapshot` uses one PostgreSQL statement snapshot to read the job state plus model/version/reservation/notification-intent facts; separate timed Python reads cannot manufacture apparent atomicity. Bound job ID prevents SQL interpolation. |
| 120-139 | `assert_real_outputs` reads the committed model from SQL, checks millimetre extents and counts, decodes the actual GLB binary header/JSON chunk, verifies Meshopt/mesh/index counts, checks PNG signature/IHDR/384×384 dimensions/nontrivial size, requires two retained registrations, and returns the real model and bytes for later comparisons. It does not render or synthesize geometry. |
| 140-172 | The API/SQL case creates two trigger-backed users, checks capabilities and unauthenticated denial, reserves/uploads/enqueues real originals, proves no API-side AMQP publication, reuses request/alias identities without extra jobs, rejects changed details, checks foreign list/detail/notification isolation and queued resume refusal, directly demonstrates SQL column/RPC ACL errors, and verifies the HTTP emulation itself refuses unfiltered privileged PATCH. Finally it proves no task claim occurred and RPC claims used the caller role/UID. |
| 173-193 | The principal end-to-end case creates owner/other identities, queues two originals, installs a one-shot pre-finish gate, starts only the notify worker, actually delivers an early notification and checks SQL's false/no-row result, dispatches the execute intent and inspects its wire envelope, starts the model process, and requires the precommit SQL snapshot to contain no model/version/notify intent. |
| 194-208 | Release the real finish RPC; wait for committed ready state and its observed RPC; verify model/version/reservation/notification intent changed together, a single attempt, valid generated files, exact original bytes, and the genuine validating/converting/thumbnail/publishing sequence. A separate second dispatch then causes one persisted notification. |
| 209-229 | Verify inbox text/unread count and other-user privacy; reject foreign mark-read; mark read twice without changing its timestamp; publish duplicate execute/notify tasks using the same event IDs; wait for their actual RPCs; require one attempt/version/notice and an unchanged read timestamp; recheck safe job projection. |
| 230-256 | Build a real public v1 model and pin another requester's GLB/ZIP jobs to it. Queue a real one-source v2 revision while export consumption is stopped. Dispatch intent, finish v2, check new geometry/version and exactly two waiting export messages, inspect both raw JSON routes, then start the export process and prove both results still reference v1. |
| 257-277 | Request two distinct fresh GLB capabilities on the fixture origin and compare fetched bytes to v1. Fetch the real ZIP; verify its header, CRCs, exact entry names, format/units/rotation/coordinate-policy manifest, uncompressed original bytes and stored metadata sizes. Neither a fake ZIP nor current-v2 files can satisfy these assertions. |
| 278-288 | Make the live model private through the owner API. Snapshot signing count, require 404 on both formerly authorized result-link requests, preserve the requester's own succeeded-job history, reject a new download enqueue, and prove no new signing occurred. |
| 289-318 | Kill only the next SQL-ack backend after actual publisher confirmation; require a retryable provider failure, unpublished live-leased event and queued message. Confirm no immediate redispatch, age only this event's lease, republish the same event ID twice, inspect both deliveries, and let the real model worker deduplicate to one attempt/version. A real notify consumer then inserts one notice. |
| 319-338 | Kill one actual SQL progress connection after claim. Require SQL retrying/dependency-unavailable with cleared lease and no committed model/notification; require an unpublished next-generation event and no premature dispatch; poll the real ten-second backoff; dispatch and finish a genuine second attempt with one version and validated output. |
| 339-366 | Parametrize bad-signature and forged-envelope bytes. Store/enqueue them through the same API, consume through RabbitMQ, and distinguish validating-only from actual converter-stage rejection. Require permanent `invalid_file`, no generated artifact/model/version/retry generation, duplicate claim no-op, and one real safe failure notification. |
| 367-395 | Parametrize API cancellation versus SQL-recovered stale lease. Pause after the worker really registers/uploads two outputs; cancel or expire exactly its lease and call production recovery; release the finish and require SQL NULL fencing with zero committed geometry. For stale recovery, wait the actual retry schedule and require a different lease, attempt two, one version and valid output; cancellation remains cancelled. |
| 396-412 | Age only pending orphan inventory; run production artifact cleanup over actual HTTP bytes and SQL acknowledgments; require two deleted old paths and retained current assets where applicable. Dispatch/start the notification consumer, require one notice and verify its cancellation/ready message matches the terminal state. |
| 413-422 | Keep the unchanged non-xfailed prefork regression: API-enqueue/cancel a real job, dispatch both intents, inspect the actual notification JSON envelope, start the real prefork process and require the SQL delivery RPC plus exactly one notice. This now passes after the parent's registration repair; its historical failure is preserved above. |

### SQL-backed HTTP emulation — [source](/Users/softage/Designer%20Projects/starter/cadmium/backend/tests/fixtures/jobs_http_fixture.py)

<!-- walkthrough: tests/fixtures/jobs_http_fixture.py -->
| Lines | Explanation |
| --- | --- |
| 1-42 | Explicitly deny hosted compatibility claims. Import bounded collections, dataclasses/events/locks/threads, stdlib HTTP/JSON/URL helpers and psycopg SQL/JSON adapters. Define obviously fake keys, 4 MiB/32 MiB limits, an identifier grammar, exact table/RPC allowlists, scalar/set/composite return modes and only safe SQL reason strings. |
| 43-48 | `identifier` rejects unrecognized identifier spelling before constructing a psycopg quoted identifier, never an interpolated SQL fragment. |
| 49-56 | `json_default` converts only dates/timestamps and UUIDs returned by psycopg. Unknown types fail instead of arbitrary stringification; fixture responses cannot silently invent representations. |
| 57-61 | `FixtureHTTPError` carries just an HTTP status for expected emulation rejections; it never stores secret request text. |
| 62-68 | `Gate` owns independent entered/release events per instance. It represents a bounded scheduling barrier, not a job status or database result. |
| 69-84 | Initialize the fixture with the real Database helper, a reentrant lock, token/file/capability dictionaries, bounded RPC/error logs, fault counters, live/all-gate tracking, signing count and unset server/thread handles. No application environment is loaded. |
| 85-91 | Create a real auth.users row through the reused helper, allowing real SQL profile triggers to run; mint a synthetic bearer token; register its owner under lock and return browser-style Authorization headers. |
| 92-105 | One-shot disconnect and pause controls accept only allowlisted RPC names. Counters are lock-protected, each gate can be installed once before consumption, and all gates remain tracked for emergency teardown release. |
| 106-110 | Return copied sanitized RPC observations, filtered by name and optional job ID, under lock. Tests can wait for committed operations without retaining request bodies/tokens. |
| 111-124 | Fake service keys map to service_role only without a bearer; the public key allows anon or a known synthetic bearer mapped to authenticated/owner. Unknown keys/tokens reject. This is explicitly not cryptographic JWT verification; subsequent role/UID enforcement occurs in real SQL. |
| 125-144 | Validate RPC name/argument dictionary/size; construct quoted named SQL arguments and bound JSONB values; choose scalar versus composite/set query form. Atomically consume one-shot controls; signal/wait at the gate before opening SQL; prepare a safe observation with only RPC/role/UID/job/stage. |
| 145-159 | Open the real role-scoped transaction; optionally terminate exactly that backend via a separate local controller connection; execute/fetch/commit real SQL. Normalize only the SQL result's envelope, not business state; retain boolean/null/committed/status or SQLSTATE metadata; append the observation even after a database exception and re-raise the real error. |
| 160-176 | `where` ignores projection/paging/order control keys, accepts only bound equality or SQL IS NULL predicates, rejects other operators and joins the clauses safely. Empty filters produce an empty SQL fragment, not an invented match-all business result. |
| 177-202 | Restrict table names; compute actual filter presence; build real GET/HEAD SQL with explicit requested columns or COUNT; validate quoted ordering directions and bounded limit/offset; bind paging values. Database ACLs/RLS remain active, including column-level SELECT denial. |
| 203-215 | Allow PATCH only for the two exercised tables, only with a real filter and nonempty dictionary; bind JSON/scalar updates and return real rows. Execute in the scoped transaction, obtain actual column names, return an exact Content-Range count for HEAD or representation/minimal response for GET/PATCH. |
| 216-224 | `object_path` requires the expected route prefix, a bounded nonempty key and no traversal, empty segment, backslash or control character. It never maps user names onto host filesystem paths. |
| 225-242 | Mint at most 1,000 short-lived random capabilities, each bound to kind/key/monotonic expiry, with TTL at most 60 seconds. Count download signing separately; check exact stored kind/key and live expiry for every use. Capabilities remain memory-only. |
| 243-252 | Under lock, reject overwrites and body/aggregate overflow; insert real storage.objects metadata using service_role; then retain byte content and MIME in memory. This provides actual SQL storage-usage input without claiming durable object-store atomicity. |
| 253-272 | Parse only origin-relative request targets, limit query fields and reject duplicates; decode the path; recognize signed upload/download routes and exact method/kind pairs; validate their capability; for PUT, store the actual received bytes and return an acknowledgment. |
| 273-291 | Signed downloads reject forwarded authorization/key/cookie headers, require an existing stored object and return its MIME/bytes. Optional Range accepts only bounded byte intervals, returns 416 for invalid ranges, and sends genuine sliced bytes with Content-Range/206 rather than a fake signature. |
| 292-303 | For non-capability requests derive the fixture principal. Auth lookup verifies the user still exists in the actual auth table. Decode JSON only for the correct content type and dispatch RPC/table requests with the actual role/UID and Prefer-return semantics. |
| 304-323 | Require service_role for remaining storage-control endpoints. Signed upload URLs and fresh download URLs use the exact Provider-compatible relative shapes and escaped keys; downloads require existing bytes and requested bounded TTL. Object info reports the actual in-memory length. |
| 324-341 | Generated artifact uploads require `x-upsert:false` and use the same bounded no-overwrite store. Deletion permits at most ten exact paths, validates each, removes real metadata and corresponding memory bytes idempotently; every unsupported route ends in 404. No outbox/job/model state is changed here. |
| 342-352 | Enter the server context; close over only the fixture instance; define an HTTP handler with five-second sockets and disabled request logging so signed targets never reach access logs. |
| 353-374 | Read an exact bounded Content-Length, reject chunked/oversized/incomplete bodies, and invoke the router. Map expected fixture errors, real SQL connection/ACL/validation errors and unsupported JSON to fixed responses; unexpected implementation exceptions record only their class and fail teardown. SQL reason text is emitted only from the safe allowlist. |
| 375-390 | Encode raw bytes or strict finite JSON; send exact length/MIME/status, close the connection, forward only handler-produced headers, suppress HEAD bodies and tolerate client disconnect on write. Alias all six exercised HTTP verbs to that bounded handler. |
| 391-409 | Define a joining threaded server with backlog eight and an eight-slot semaphore; bind only ephemeral 127.0.0.1. Reject excess sockets after one second and release slots if thread creation fails. |
| 410-419 | Always release the semaphore after a handler thread exits; suppress raw server error output while retaining a fixed implementation-error marker. |
| 420-425 | Create the server, expose its actual loopback URL, run the accept loop in its owned Python thread with 50 ms shutdown polling, and return the fixture. |
| 426-434 | Release every gate, stop acceptance, join request threads/close sockets, join the server thread with a bound, and fail if it remained alive or any unexpected implementation error was recorded. |

### Process/broker/API support — [source](/Users/softage/Designer%20Projects/starter/cadmium/backend/tests/fixtures/jobs_integration_support.py)

<!-- walkthrough: tests/fixtures/jobs_integration_support.py -->
| Lines | Explanation |
| --- | --- |
| 1-36 | Describe the local-only controls; import asyncio/process/thread/context/URL/JSON utilities, TestClient, real HTTPX/Kombu and production broker/config/dispatcher/provider/runtime functions. Derive trusted backend/converter paths, locate Node only on an explicit executable path list, and fix the 30-second wait budget. Importing the factory does not connect to a broker. |
| 37-53 | Parse and reject anything but explicit-port loopback AMQP with the fixture user/vhost and nonempty password, without URL options. Pin localhost, preserve IPv6 brackets, re-escape credential components and return the canonical local URL. Errors never include supplied credentials. |
| 54-70 | `wait_for` bounds requested deadlines to 30 seconds, evaluates the actual condition, fails on an exited owned worker, and retries using short Event waits until a monotonic deadline. Failure text contains only the caller's safe stage description and sanitized worker summaries. |
| 71-81 | Read the existing original STEP, assert its known three name occurrences, derive a second valid STEP/STP byte fixture by changing only labels/filename, and return two explicitly placed sources with mm/degrees metadata. No geometry is mocked or downloaded. |
| 82-95 | `WorkerProcess` launches the real Celery CLI/production app in another interpreter with the requested pool, concurrency one, selected queue names, no gossip/mingle/worker-heartbeat events or remote-control work, test task deadlines and a unique local hostname. AMQP connection heartbeat remains configured by production. It clears stdin, closes inherited descriptors, starts an owned process group and drains the combined output pipe in a thread. |
| 96-118 | Recognize only bounded task lifecycle, safe failure codes, exception class names and allowlisted code-frame metadata. A fixed tracer diagnostic is emitted only for its exact known string. Keep a bounded deque, discard raw text, and mark generic errors without copying exception messages, credentials or paths. |
| 119-121 | `summary` returns only the last twelve retained safe events, or a fixed no-events message, so failures remain bounded and readable. |
| 122-136 | Warm-stop the owned Celery process; allow bounded converter completion; force-kill only that process group if it fails to stop, and report that as a failure. Join/close the pipe reader and require a successful process exit rather than silently accepting crashed workers. |
| 137-146 | Initialize the rig with a validated local broker, fresh random test namespace, canonical temporary root, worker list and ExitStack; create the production Celery app with explicit parameters rather than inherited application settings. |
| 147-166 | Enter real HTTP emulation, construct explicit fake-key Settings, temporarily clear only the environment while importing main.py's default singleton, create the actual ASGI/TestClient and real socket HTTP client, and declare production queue topology on RabbitMQ. On setup errors unwind already-acquired resources; no mock HTTP transport or task function is injected. |
| 167-170 | Enumerate precisely the three production task queues plus the isolated dead-letter queue; this same list defines declaration and cleanup ownership. |
| 171-177 | Send API requests with a browser-equivalent Origin plus supplied bearer; assert the requested status using only a safe route/status diagnostic, require private no-store response policy and decode JSON. |
| 178-190 | Build API file metadata from actual fixture byte lengths, reserve server-mode originals, require only numbered source upload tokens, upload the actual bytes through loopback signed PUT capabilities, and require storage acknowledgment before returning the reservation. |
| 191-204 | Build bounded stable model request details/request keys; compose reserve→enqueue 202; construct pinned version/format download requests and require enqueue acknowledgment. These helpers do not write job rows themselves. |
| 205-220 | Open a fresh bounded real HTTP Provider for admin operations, bridge async RPC/dispatcher/cleanup calls into synchronous tests, and publish duplicate/early messages through production `publish_event`. `dispatch_once` invokes the real confirm-publishing function in a thread; no database/result backend is replaced. |
| 221-230 | Read an exact event/generation from real SQL for assertions. Inspect message and consumer counts using a real passive AMQP declaration on the selected owned queue. |
| 231-250 | Read a requested batch of actual AMQP messages without automatic ack; capture decoded JSON and envelope metadata; always requeue every captured delivery together in finally. Holding the batch prevents inspecting the same immediate requeue twice by accident. |
| 251-272 | Choose solo on macOS/prefork on Linux unless the regression explicitly requests a pool; validate kinds/pool, make private HOME/work directories, construct a fully curated environment with no inherited production values and a 20-second converter limit, start the real process, verify its PID differs, and wait for real selected-queue consumer registration. |
| 273-287 | Wait for completed sanitized RPC observations or real SQL job status; fail promptly for an unexpected terminal state with safe error codes/logs. Query the actual notification count. These are observations, not simulated state transitions. |
| 288-303 | Teardown releases any paused requests and stops owned workers in reverse order while collecting safe failure categories. Validate the random namespace and stopped PIDs before connecting for exact-name cleanup; track which owned cleanup stage fails. |
| 304-320 | Check each queue's name and zero-consumer state, delete with quorum-compatible flags, delete only its own exchanges, then use passive declarations/new channels to require 404 for every removed queue. Non-404 failures remain errors instead of being treated as absence. |
| 321-336 | Convert cleanup exceptions to safe stage/type diagnostics, close the Celery app and all HTTP/ASGI contexts even on error, check that worker scratch-job directories were reaped, and report any cleanup failure explicitly while never stopping the shared broker. |

### Reproducible runner — [source](/Users/softage/Designer%20Projects/starter/cadmium/backend/scripts/verify_jobs_local.py)

<!-- walkthrough: scripts/verify_jobs_local.py -->
| Lines | Explanation |
| --- | --- |
| 1-19 | Describe the new-cluster/shared-broker boundary and locked dev prerequisite; import only stdlib startup utilities (including regex validation), and derive the backend root plus exact disposable DB name. |
| 20-27 | Pure Redis validation full-matches only literal IPv4/IPv6 loopback, lowercase redis scheme, canonical explicit port and numeric DB path; cap port at 65535. Credentials, options, fragments, whitespace/encoding and hostnames cannot match. Return the unchanged validated URL or a static nonsecret error; no IO. |
| 28-35 | `checked` runs packaged PostgreSQL utilities with a curated environment/private cwd, no stdin/inherited descriptors, captured bounded-duration output and a sanitized failure message; successful version output can be returned, while logs stay private. |
| 36-46 | Require explicit temporary-database permission; make database-only addition and all-tests mutually exclusive; retain optional narrow case selection but reject any case with all-tests before resource creation. |
| 47-59 | Read only broker/optional Redis test values; require a broker, validate any supplied Redis (including rejecting empty), expose only its static refusal message, reject root on local/CI execution, and make the known test/backend helpers importable. No inherited DB URL is read. |
| 60-69 | Create a private temporary root/HOME/scratch directory, construct fixed runtime/test settings, disable pytest plugin auto-discovery, and replace the inherited environment before importing libraries. |
| 70-79 | Import psycopg, the pinned dev package's binary path, and existing URL guards; validate the broker, identify packaged postgres and print only its version plus the truthful HTTP-emulation label. The package's automatic server lifecycle is not used. |
| 80-86 | Ask the kernel for a free loopback TCP port, release it for PostgreSQL startup, document the fail-closed port race, initialize a brand-new private UTF-8 trust-auth fixture cluster, and track whether the owned server has started. Trust authentication is confined to this new loopback/private fixture. |
| 87-100 | Start packaged PostgreSQL with only 127.0.0.1, the chosen port and private socket/log directory; retain PID-file directory/port checks and guarded options; connect only to this new cluster's administrative postgres database; retain SQL data_directory/listen-address/target-absence checks before creating the exact test DB. |
| 101-106 | Build pytest's clean environment from the new DB and guarded broker URL; add Redis only if previously validated. Select the single complete `tests` directory for all-tests, otherwise exactly the original integration module plus optional SQL module. |
| 107-112 | Construct one pytest invocation with quiet output, all skip reasons and short traces; append a case only for the earlier-validated narrow mode; run with no stdin, closed descriptors and unchanged 300-second watchdog; retain the actual exit status. |
| 113-121 | In finally, stop only the owned data directory (including a partial-start PID-file case), require its PID file to disappear, leave TemporaryDirectory to remove files, print a factual scoped cleanup statement and return pytest's status. No broker/Redis/global-process stop exists. |
| 122-126 | Run main when invoked as a script; return its exit status; for controlled subprocess/runtime failures emit only the error category, never captured configuration/utility output. |

### Follow-up runner guard checks

Inline, offline validation passed **4 accepted Redis URLs, 40 refused URLs and 5 CLI refusals before IO**, plus Python AST parsing. Cases cover literal IPv4/IPv6, port endpoints/overflow/defaults, wrong schemes, DNS/deceptive/encoded hosts, auth, query/fragment (including empty delimiters), whitespace/control characters, Unicode digits, malformed brackets and DB paths; error text never echoes the supplied fixture password. CLI checks cover conflicting scope flags, all-tests with a case, missing broker and invalid/empty Redis. They replace temporary-directory creation with a failure sentinel and assert pgserver/psycopg were never imported; no live service was contacted by these guard checks. The actual all-tests run above separately verifies the real cluster lifecycle and unfiltered collection. No new integration-module test lines were needed or added.

### Check walkthrough coverage

From the backend directory, this read-only check verifies contiguous, nonoverlapping coverage against the actual files. It parses only the four explicit walkthrough markers and numeric table ranges, compares them to physical line numbers, and reports nonblank totals; it never imports the application or reads environment files:

```sh
python - <<'PY'
from pathlib import Path
import re
text = Path('docs/jobs/INTEGRATION.md').read_text()
parts = re.split(r'<!-- walkthrough: ([^>]+) -->', text)
total = 0
for index in range(1, len(parts), 2):
    path, section = Path(parts[index].strip()), parts[index + 1]
    lines = path.read_text().splitlines()
    spans = re.findall(r'^\| (\d+)-(\d+) \|', section, re.M)
    covered = [line for first, last in spans for line in range(int(first), int(last) + 1)]
    assert covered == list(range(1, len(lines) + 1)), str(path)
    nonblank = sum(bool(line.strip()) for line in lines)
    total += nonblank
    print(path.name, len(lines), 'physical lines;', nonblank, 'nonblank lines covered')
assert len(parts) == 9
print('Total nonblank lines covered:', total)
PY
```

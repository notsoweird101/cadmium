# Background jobs: database contracts and reliability

**Implemented and tested locally; not applied to a remote or production database.**

On **30 November 2026, 10:50 IST**, the final local PostgreSQL run passed **61 cases**: 48 real-database cases and 13 connection-safety cases. Without the explicit database opt-in, the same module reported **13 passed, 48 skipped**. This is database verification, not a claim that RabbitMQ, Celery, Storage uploads, conversion, the API, or the UI have passed an end-to-end test.

## Scope and files

This workstream owns exactly these four files:

- [Additive migration 009](/Users/softage/Designer%20Projects/starter/cadmium/supabase/migrations/009_background_jobs.sql).
- [Real PostgreSQL tests](/Users/softage/Designer%20Projects/starter/cadmium/backend/tests/test_jobs_database.py).
- [Local-only bootstrap fixture](/Users/softage/Designer%20Projects/starter/cadmium/backend/tests/fixtures/jobs_local_bootstrap.sql).
- [This database guide](/Users/softage/Designer%20Projects/starter/cadmium/backend/docs/jobs/DATABASE.md).

Migrations 001–008 are read and replayed unchanged in the disposable test database. Existing unrelated/uncommitted work, API/worker/broker/converter/frontend files, dependency configuration, production environment files, deployments, and Git commits/pushes are outside this workstream.

Read in this order: the concepts, the frozen RPC contract, the six reliability mechanisms, the local test instructions, then the complete source-line walkthroughs.

## 1. The basic idea, before CADmium-specific details

A normal example is an online shop:

1. An HTTP request records an order.
2. A message says “send the receipt for order 123.”
3. A worker sends it later, without making the HTTP request wait.

**RabbitMQ** transports and queues the small message. **Celery** is the Python task framework that publishes task messages and runs the corresponding function in worker processes. **PostgreSQL** stores the durable business state. They do different jobs.

For CADmium, replace “order 123” with “job UUID”:

```text
Browser stores original bytes first
    → API calls caller-scoped enqueue RPC
    → PostgreSQL commits job + execute outbox event
    → publisher claims event and publishes a small RabbitMQ message
    → Celery worker claims the PostgreSQL job
    → worker validates/converts/packages files outside the SQL transaction
    → worker commits result + notify outbox event through a fenced RPC
    → notification task inserts one persistent in-app notification
```

Do not put a CAD file, auth token, signed upload token, or signed URL in a broker message or job JSON. A worker can retrieve the job and its internal object keys using its privileged adapter. The `lease_token` columns below are **fencing UUIDs**, not Supabase credentials or downloadable-file capabilities.

There are three distinct acknowledgments:

- A **publisher confirm** tells the publisher that RabbitMQ accepted a publication according to the broker's configured durability semantics.
- A **consumer acknowledgment** tells RabbitMQ that a delivery has been handled.
- `acknowledge_job_event` tells PostgreSQL that the publisher observed a successful publication. It does not mean the conversion or notification has run.

These acknowledgments are not one distributed transaction. A process can die between any two of them. Therefore the design accepts duplicate messages and prevents duplicate committed effects. It does **not** promise exactly-once execution.

## 2. Frozen integration contract

All names and argument names below are PostgreSQL/PostgREST RPC names. UUID arguments are UUID strings over HTTP. Unless otherwise specified, a job document is `to_jsonb(background_jobs)` with snake_case database fields. SQL NULL becomes JSON `null`.

| RPC | Role | Return |
| --- | --- | --- |
| `enqueue_model_job(p_reservation uuid, p_request_key uuid, p_details jsonb)` | authenticated caller | Full existing/new job; safe `P0001` machine-code exception on rejection |
| `enqueue_download_job(p_model uuid, p_version uuid, p_format text, p_request_key uuid)` | authenticated caller | Full existing/new job; pass null for current version |
| `claim_background_job(p_job uuid)` | service_role | Claimed full job or null; increments attempts only on an actual claim |
| `advance_background_job(p_job uuid, p_lease uuid, p_stage text)` | service_role | Boolean; false for stale/expired lease or invalid/regressive stage |
| `finish_model_job(p_job uuid, p_lease uuid, p_payload jsonb)` | service_role | Full succeeded job or null for stale/non-running claim; same successful lease is a read-only repeat |
| `finish_download_job(p_job uuid, p_lease uuid, p_result jsonb)` | service_role | Full succeeded job or null; same successful lease can read the completed/expired row without reviving it |
| `fail_background_job(p_job uuid, p_lease uuid, p_code text, p_retryable boolean)` | service_role | Full retrying/failed job or null for stale lease |
| `cancel_background_job(p_job uuid)` | authenticated owner | Full cancelled/unchanged terminal job, or null when not owned/found |
| `claim_job_events(p_limit integer default 20)` | service_role | `SETOF jsonb`: PostgREST list of outbox rows, additionally containing `kind` |
| `acknowledge_job_event(p_event uuid, p_lease uuid)` | service_role | Boolean; only the current live publisher lease can acknowledge; repeated ack returns false |
| `deliver_job_notification(p_job uuid)` | service_role | Boolean; true means a new notification was inserted, false means duplicate/ineligible |
| `read_job_notification(p_notification uuid)` | authenticated owner | Boolean; true for an owned notification, including an already-read one |
| `recover_background_jobs()` | service_role | JSON object `{retried,failed,expired,replayed}` containing changed-row counts |
| `register_job_artifact(p_job uuid, p_lease uuid, p_path text)` | service_role | Boolean; register before uploading bytes; false means do not upload |
| `claim_job_cleanup(p_limit integer default 20)` | service_role | `SETOF jsonb`: PostgREST list of artifact rows marked `deleting` |
| `ack_job_cleanup(p_artifact uuid)` | service_role | Boolean; acknowledge only after idempotent object deletion succeeds; already deleted returns true |

There are **16 callable RPCs**, plus three ungranted implementation helpers/trigger functions. Helper functions are not alternate worker entry points. Caller functions use `auth.uid()` and must be invoked with the caller's JWT, not an owner UUID supplied in a request body.

### Request snapshots and exact paths

- Model reservation payload: `{kind:"model",processing:"server",sources:[...],revision:{modelId,expected,label,notes}|null}`.
- Server-mode source keys are exactly `<owner>/<reservation>/sources/<zero-based-index>.<lowercase-format>`, including single-file uploads. The SQL allowlist is **STEP/STP**. IGES/IGS/BREP must not be advertised for this server path until SQL and the actual converter agree on support. Other existing foreground formats are not changed by this migration.
- Source objects contain only `name,size,unit,format,translation,rotation,path`. Every field is required by validation. Units are `mm`, `m`, or `in`; both placements are three numeric components. Original bytes are bounded to 1–32 files and **104,857,600 bytes total (100 MiB)**. Translation components are bounded to ±1,000,000 and rotation components to ±36,000 in the existing API's placement convention.
- Model details: `{title,description,tags,visibility}`. Title is trimmed and 1–140 characters; omitted description/tags/visibility default to `""`/`[]`/`"private"`. Description is at most 5,000 characters; tags are at most 12 nonempty strings of at most 40 characters. Tags retain order. JSON object key order does not affect equality.
- Model job input is exactly `{sources:[...],revision:{modelId,expected,label,notes}|null,details:{title,description,tags,visibility}}`.
- Original model ID is its reservation ID. Revision job model ID is the stored `revision.modelId`. Expected version, label (1–80 characters), and notes (at most 2,000) come from the reservation, not the worker.
- Model output payload: `{glb_path,thumbnail_path,tri_count,part_count,bbox}`. `bbox` may be null/omitted or a three-number nonnegative extent array; counts are nonnegative integers. Required generated paths are exactly `<owner>/<reservation>/attempts/<lease-uuid>/model.glb` and `.../thumbnail.png`. **`attempts` is a literal directory name**, not the numeric attempt count.
- Download input is exactly `{format:"glb"|"original"}`; `model_id`/`version_id` pin the revision. Repeating a request with null version reuses the already-pinned version even if the current model changes. An explicit different version conflicts. Permissions are rechecked on a duplicate download enqueue too.
- Download output is `{path,filename,archive:boolean}`. Generated archives use exactly `<requester-owner>/jobs/<job-id>/<lease-uuid>/export.zip`; only `original` requests may produce archives. Direct results must match the pinned GLB or single original. Multi-source originals require an archive; the first original alone is not the whole assembly.
- Model success result is `{modelId,versionId}`. Download success stores the validated output object internally, never a signed URL. The API must recheck access and expiry and mint a short-lived URL when the user retrieves a ready result.
- New models use the snapshotted details. **Revisions preserve existing model title/description/tags/visibility**, matching the existing `commit_model_revision` behavior; they update geometry/version data and clear `opening_view`. This avoids overwriting metadata edited while conversion was running.

### Small internal additions and deliberate choices

A fifth, internal-only table, `background_job_requests(owner_id,request_key,job_id,created_at)`, binds **request-key aliases**. When an equivalent reservation is submitted under a new key, the original job/canonical `request_key` is returned and the alias is permanently bound too. Otherwise, that alias could later be reused for another reservation without detecting a conflict. Its primary key is `(owner_id,request_key)` and it has no public grants.

The hourly limit counts **20 accepted distinct request keys**, including aliases. Retrying an already-bound identical key does not consume quota. Rejected validation requests do not create ledger entries; HTTP abuse rate limiting remains an API concern. The concurrent limit counts **four actual unfinished jobs**, shared by both job kinds. Alias requests do not create additional unfinished jobs.

`job_artifacts` adds `created_at` and `cleanup_expires_at`; the latter is a 60-second cleanup claim deadline. Its `job_id` becomes null when the owning job/account is deleted, while its historical `owner_id` and object path remain available for cleanup. Retained model assets remain the responsibility of the existing model/account maintenance path.

Job `model_id`, `version_id`, and `reservation_id` are **logical snapshot UUIDs**, not cascading foreign keys: an original's model does not exist yet at enqueue time, and deleting a model/version/reservation must not erase the job's history. Completion revalidates the live rows. Explicit account deletion still cascades the user's jobs, request bindings, outbox entries, and notifications.

Jobs, request bindings, events, notifications, and artifact tombstones have no automatic history-pruning job here. Adding retention later must preserve idempotency for its documented horizon and keep unprocessed cleanup inventory. Do not silently delete request keys after one hour: the quota window is one hour, but identity lasts longer.

### Safe read projection

Authenticated callers can SELECT only these columns from `background_jobs`; RLS returns only their own rows:

```text
id,owner_id,kind,status,stage,attempts,max_attempts,available_at,
created_at,updated_at,completed_at,expires_at,model_id,version_id,
reservation_id,request_key,error_code
```

`SELECT *`, `input`, `result`, `lease_token`, and `lease_expires_at` are not granted. No extra view/RPC is needed: the API should use the explicit projection. Notifications have owner-only SELECT; marking read is an RPC, not a table UPDATE. The request ledger, outbox, and artifacts are service-only.

**Contract nuance:** caller enqueue/cancel RPCs deliberately return a full **owned** row as requested. A user invoking those RPCs directly can therefore see their own internal snapshot/result metadata. The column projection is not a promise to hide that user's data from those caller RPCs. The application API must project the return before sending it to the frontend. Lease knowledge alone cannot invoke a service-only RPC.

Service-role table access is deliberately privileged, as in existing CADmium. Normal workers must still use these RPCs for state transitions rather than writing rows directly. RLS cannot protect the application from a compromised service credential or arbitrary superuser writes.

### Error handling contract

Caller/finish validation errors use SQLSTATE `P0001` with a fixed `message_primary`, never an exception traceback, object-store response, or user-supplied error message:

| Code | Meaning/action |
| --- | --- |
| `invalid_request` | Invalid details, IDs, revision shape, or download format |
| `invalid_file` | Invalid manifest, generated-path contract, metadata, or missing pending registration |
| `reservation_unavailable` | Missing/foreign/finalized/older-than-24-hour reservation; obtain a new reservation, not an unbounded retry |
| `idempotency_conflict` | An already-bound key/reservation is being reused with a different logical request |
| `quota_exceeded` | Four unfinished jobs or twenty accepted keys within the rolling hour |
| `permission_revoked` | Inactive account, inaccessible/missing model/version, or revoked ownership/access |
| `revision_conflict` | Stored expected version no longer matches; prepare a new revision request |
| `dependency_unavailable` | A finish operation reached its lease/deadline while committing; the transaction is rolled back |

`fail_background_job` stores only `invalid_file`, `conversion_failed`, `resource_limit`, `dependency_unavailable`, `permission_revoked`, `revision_conflict`, `quota_exceeded`, or `internal_error`. Unknown/null failure text is replaced with `internal_error`. Recovery additionally stores `queue_expired`.

A null/false fencing response is **not a successful commit** and must not be followed by direct table updates to “fix” the row. Discard the stale attempt. A validation exception rolls back the whole RPC; a still-live worker can then call `fail_background_job` with an allowed code and appropriate retryability.

## 3. Reliability requirement: durable job records

### PostgreSQL is the source of truth

The job row stores who requested the work, kind, immutable input, pinned target, status/stage, attempt count, next eligible time, lease, safe error code, and result. It survives the HTTP response, browser navigation, worker restart, and broker-message replacement according to the PostgreSQL deployment's normal durability guarantees.

The migration is one transaction. Enqueue is one transaction too:

```text
validate → enforce quota → INSERT job → bind request key → INSERT execute event → COMMIT
```

If any step fails, neither the job nor the event exists. There is no “job inserted but publication intent forgotten” gap.

Model completion is another short transaction:

```text
lock/check profile and job
    → check live lease, reservation, expected revision, and registered output paths
    → insert model + trigger-created initial version OR call commit_model_revision
    → finalize reservation
    → promote generated assets to retained
    → mark job succeeded with exact model/version result
    → insert notify event
    → COMMIT
```

The notification does not become eligible before the result is committed. A test deliberately rejects the notify-event insert and proves that the model, initial revision, reservation finalization, retention changes, and success state all roll back.

**Storage is not inside the SQL transaction.** Uploads happen first, with pending artifact registration. Database registration proves an allowed key was reserved; it does not prove the bytes exist, are a valid GLB/PNG/ZIP, or are safe. The worker must validate and successfully upload output before finishing. Failed/uncommitted outputs are handled as orphans later, not “rolled back” by PostgreSQL.

There are no changed `fsync`, WAL, replication, or backup settings. These tests establish transactional behavior on local PostgreSQL, not resistance to hardware loss or a production backup/recovery objective.

### Transactional outbox and its failure windows

| Failure window | Why the work is not silently forgotten |
| --- | --- |
| Enqueue crashes before commit | Job, key binding, and execute event roll back together; a client retry can create them |
| Commit succeeds before RabbitMQ is contacted | Unpublished outbox row remains claimable |
| Broker accepts, publisher crashes before SQL ack | Its 60-second event lease expires; another publisher may publish a duplicate |
| SQL ack succeeds but message is later lost/purged | Recovery reopens a published execute event after two minutes if the due job still has not been claimed |
| Worker uploads outputs then crashes before finish | Pending registrations remain; the job lease eventually expires and recovery retries/fails |
| Result commits, worker dies before consumer ack | A redelivery's job claim returns null; a repeated finish with the same successful lease only reads the result |
| Notification task is lost after publisher ack | Recovery reopens the notify event after two minutes if the terminal active owner's notification is absent |
| Notification delivery is duplicated | Unique `notifications.job_id` permits only one insert |

Publisher `attempts` count publication claims, not conversion attempts. Publisher acknowledgment requires the current live event lease; an old publisher cannot acknowledge a replacement claim. After acknowledgment, the event's lease fields are cleared.

Recovery processes bounded batches: up to 100 abandoned/deadline/inactive jobs, 100 expired ready downloads, and 100 replay candidates per call. It must be scheduled repeatedly by the parent worker/maintenance service. The database does not start a timer by itself.

## 4. Reliability requirement: idempotency and isolation

### Three different meanings of “the same work”

1. **HTTP request identity:** owner + request key. Changed payload under that key is a conflict, not an update.
2. **Model upload identity:** one model job per reservation, even if a retry uses a new request key. The alias ledger prevents that second key from becoming reusable elsewhere.
3. **Worker attempt identity:** job + fresh lease UUID. Every actual claim increments attempts; duplicate deliveries while running or terminal cannot claim again.

A unique key is necessary but not sufficient. `ON CONFLICT DO NOTHING` alone would silently accept a changed request. Enqueue explicitly compares the normalized request and only then returns the existing job. JSONB ignores object-key ordering; array ordering remains significant, particularly sources, placements, and tags.

Successful finish retains the final lease UUID as a read-only completion identity and clears `lease_expires_at`. Status must also be `running` for a live lease, so a remembered successful UUID is not an active lease. Cancellation and failures clear both lease fields. A retry gets a new UUID and therefore new output paths.

### Why both advisory locks and row locks are used

A row lock cannot serialize the first insertion for an owner when there is no job row yet. Both enqueue functions therefore acquire the same transaction-scoped advisory lock derived from `background_jobs:<owner UUID>`.

While holding it, they look up identities, count unfinished jobs and recent accepted keys, and insert. Two simultaneous requests cannot each see “three jobs” and both become the fourth. Different owners normally proceed independently. A hash collision only adds serialization; owner-qualified queries still prevent cross-owner access.

Row locks solve existing-record races:

- Claim locks the job before testing status/availability/attempts, then issues the lease.
- Progress/failure/cancel/finish lock the same job before changing it.
- Revision finish also locks the model and compares its actual version with the **stored** expected version. Of two concurrent expected-v1 jobs, one can create v2; the other gets `revision_conflict` without creating v3 or finalizing its reservation.
- Enqueue locks the reservation before copying it. A new trigger rejects later changes to its ID/owner/manifest while a model job references it.
- Finish and notification delivery acquire profile locks before job/model locks, consistent with account-deletion behavior. Download finish orders multiple profile locks by UUID.
- Artifact registration, completion, and cleanup all lock **job before artifact**. Cleanup discovers candidates without first holding artifact locks, preventing an artifact→job versus job→artifact inversion.
- Event/cleanup/recovery batches use `SKIP LOCKED` where appropriate: they skip another consumer's work rather than waiting. This is intentionally queue processing, not a globally consistent reporting query or strict FIFO guarantee.

Each RPC is a short transaction. No SQL lock is held during conversion, downloading originals, creating a ZIP, or uploading files. `clock_timestamp()` is used for live-lease checks after row locks because `now()` is fixed at transaction start and could be stale after waiting.

### RLS and privilege isolation

RLS answers **which rows** a role may see. Column/table grants answer **which operations/columns** that role may use. Both are needed: owner RLS alone would still expose internal `input`, `result`, and lease columns if broad SELECT were granted.

Every new security-definer function fixes its search path to `pg_catalog, public, pg_temp` and schema-qualifies application objects. The migration explicitly revokes the default PUBLIC execute grant and any inherited project defaults for the named roles before granting only intended entry points. Temporary-schema shadowing and the actual PostgreSQL ACLs are tested.

The worker cannot use `can_view_model()` with its service JWT to represent a requester. Download completion explicitly evaluates the equivalent rule using the saved job owner: both profiles active, model public/unlisted or owned, and neither direction of `blocks` present. The pinned revision must still belong to that model.

This is a check at completion, not a permanent access grant. Visibility/blocking can change afterwards. **The result API must recheck permissions immediately before signing.** An already-issued signed URL remains usable until its own short expiry; SQL cannot revoke bytes already fetched by a browser.

## 5. Reliability requirement: bounded retries and deadlines

The database, not Celery's delivery count, owns the budget:

| Actual claim | Failure marked retryable | Next state |
| --- | --- | --- |
| Attempt 1 | Yes, with enough deadline remaining | `retrying`, available after 10 seconds, execute generation 1 |
| Attempt 2 | Yes, with enough deadline remaining | `retrying`, available after 60 seconds, execute generation 2 |
| Attempt 3 | Either | `failed`, one notify generation 0 |
| Any live attempt | No | `failed`, one notify generation 0 |

The first execute event is generation 0. A duplicate event does not reset attempts. Unknown failure messages are never stored verbatim. The worker should mark invalid files, revoked permission, revision conflicts, and deterministic resource-limit failures non-retryable; temporary dependency/network failures may be retryable. SQL honors the supplied retryable flag but enforces the hard attempt/deadline limits.

A claim requires a due queued/retrying job younger than 24 hours and an active owner. Its lease lasts 15 minutes, with **no renewal RPC**. The separate worker must enforce a hard runtime of at most 12 minutes, leaving recovery grace. Expired leases are not extended by progress updates.

Recovery handles workers that cannot report failure, including killed processes. An expired running lease becomes a bounded retry or terminal failure through the same private transition as a reported failure. A queued/retrying/running job at or beyond the absolute 24-hour job deadline fails with `queue_expired`. Even before then, a retry whose delay would cross that deadline is refused.

Model reservations also have their existing 24-hour lifetime. A reservation created long before enqueue can therefore expire before the job's own deadline. Completion rejects it with `reservation_unavailable`; the worker must not classify that as an endless transient error.

Do not build a second independent attempt counter in Celery or reset `background_jobs.attempts` on redelivery. Broker redelivery is transport recovery; a database retry is a new, budgeted execution attempt.

## 6. Reliability requirement: worker isolation

**Database isolation is not a sandbox for a CAD parser.** This migration provides ownership checks, quotas, bounded metadata, fixed output namespaces, and fenced commits. It cannot enforce CPU limits, memory limits, filesystem permissions, syscall restrictions, or parser correctness.

The parent worker implementation must provide these separately:

- Run untrusted conversion in a child process/container rather than the API process.
- Enforce the ≤12-minute hard runtime, memory/CPU/output-size limits, and bounded temporary storage.
- Use a fresh temporary directory per attempt and remove it in success/failure/finally paths.
- Do not pass Supabase service credentials to an untrusted converter subprocess. Keep privileged file download/upload and RPC calls in a small trusted parent process where practical.
- Avoid user-controlled shell commands, archive traversal paths, external CAD references, and unbounded recursive expansion.
- Register the exact generated key before upload and use immutable/non-overwriting uploads. A later attempt uses another lease directory, not an upsert into the previous attempt's key.
- Stop work when a fenced RPC returns null/false; never bypass it with direct writes.

A database lease expiring does not physically kill a worker. Cleanup safety also depends on the worker hard runtime and bounded storage requests. Without that enforcement, a rogue process could upload again after cleanup. These local SQL tests do not claim to verify those process/container controls.

## 7. Reliability requirement: honest progress

Status is the lifecycle; stage is the current user-facing phase:

```text
queued → running → succeeded
              ↘ retrying → running (subject to attempt/deadline limits)
              ↘ failed
queued/running/retrying → cancelled
succeeded download → expired
```

Within a running attempt:

- Model: `validating → converting → thumbnail → publishing`.
- Download: `validating → packaging → publishing`.

The worker may skip an unnecessary phase, such as packaging for an existing direct GLB. It may repeat a stage, but cannot move backwards within an attempt or set `ready`, `failed`, or another lifecycle state through the progress RPC. Completion/failure/cancellation RPCs alone set those terminal stages. A new retry starts at `validating` again.

There is intentionally **no numeric percentage**. “Converting” is truthful even when the converter cannot estimate time remaining. “Download ready” confirms preparation, not that the browser saved the file. Polling may miss brief intermediate stages; no per-stage event history is promised.

## 8. Reliability requirement: cleanup without deleting retained assets

### Register first, upload second, commit last

A model attempt registers exactly two paths. An original-download archive registers one ZIP path. Direct existing GLB/original downloads register nothing because they reuse retained model assets.

A pending artifact starts with a 24-hour expiry. Model finish marks its two winning outputs **retained**. Download finish leaves the archive **pending**, but resets its expiry to the successful download's 24-hour ready lifetime. There is no additional `ready` artifact state; job status distinguishes a live ready archive from an orphan.

The cleanup claim checks, under the relevant locks:

1. Artifact is expired `pending`, or an expired `deleting` claim eligible for retry.
2. Its attempt is not the job's currently running live lease.
3. It is not the successful download's current result while that job is still `succeeded`; recovery must first mark the ready download `expired`.
4. It is not `retained` or `deleted`.
5. Its path is absent from **all current models and all historical revisions**, including every `source_files[].path`, not just the first original/GLB/thumbnail.

Only then does it mark the row `deleting` for 60 seconds and return the internal path. A failed deletion leaves that claim to expire and be reclaimed. A successful delete (including an already-absent object) is followed by `ack_job_cleanup`, which marks a tombstone `deleted`.

Why does cleanup ack take no lease token? A deleting/deleted key can never be re-registered or promoted by these RPCs. A stale cleaner and its replacement can only repeat deletion of the **same immutable key**. They cannot accidentally acknowledge a new object at that path. This safety depends on not upserting/reusing generated keys outside the protocol. Acknowledgment also rechecks references defensively.

An old failed attempt's expired output may be cleaned while a **different** lease is active for the same job; the UUID paths differ. An active current attempt, retained model output, or still-ready download is protected. Job locks fence completion against cleanup; pending-state checks prevent promotion after deletion has been claimed.

### Deletions and existing maintenance

- Model deletion does not delete job/notification history. Existing migration-006 model cleanup collects current and retained-version paths into `maintenance_jobs`.
- Account deletion cascades jobs and notifications but does not discard pending artifact inventory: artifact `job_id` becomes null, and owner UUID/path remain. Orphan pending outputs can still expire and be claimed.
- Retained artifacts are **never** deleted by `claim_job_cleanup`, even after model/account deletion. Existing model/account maintenance handles their physical deletion, including the account owner-prefix cleanup. Its idempotent object deletion may overlap a pending-artifact cleanup safely.
- Original upload reservations and abandoned source files remain under existing reservation/account cleanup. The parent maintenance integration must not sweep a reservation/prefix while its background model job is active, and must protect committed current/historical source paths.
- Do not run legacy foreground finalization on a reservation marked `processing='server'`; route it through enqueue/finish. That API check is parent-owned. Privileged legacy RPCs are intentionally not redefined by this migration.

The SQL never deletes file bytes itself. No ready-job row is TTL-deleted: expiration changes status, while history/notifications remain. The API should display that a former ready notification now points to an expired download.

## 9. Local testing, safety, and exact evidence

### Opt-in command

Provide a **new disposable PostgreSQL 15+ database** on loopback, with a local test superuser. Recommended CI/runtime version: PostgreSQL 16. The name must be `cadmium_jobs_test` or `cadmium_jobs_test_<lowercase suffix>`. Do not use a forwarded production connection merely because its local endpoint is loopback.

The harness **destroys and rebuilds** `public`, `auth`, and `storage` in that explicitly opted-in database. The fixture refuses any other database name and requires `cadmium.jobs_test_disposable='yes'`, set by the harness only after its connection checks. Never include the bootstrap in a migration/deployment runner.

From the backend directory:

```sh
cd '/Users/softage/Designer Projects/starter/cadmium/backend'
CADMIUM_TEST_DATABASE_URL='postgresql://postgres:LOCAL_TEST_PASSWORD@127.0.0.1:5432/cadmium_jobs_test' \
  uv run --no-project --with 'psycopg[binary]>=3.2,<4' --with 'pytest>=8,<10' \
  pytest -q tests/test_jobs_database.py
```

This temporary `uv --no-project` environment does not modify the parent's dependency files. The normal project test setup should add `psycopg[binary]>=3.2,<4` as a dev dependency; CI service/dependency configuration belongs to the parent workstream. `pytest.importorskip` reports the missing dependency honestly if it is absent.

Only `CADMIUM_TEST_DATABASE_URL` is read by the harness. It never imports application Settings, dotenv, or the provider. URL validation runs **before connection**; it rejects remote hosts, generic database names, Unix sockets, libpq key/value DSNs, URL query overrides, fragments, and encoded database-path tricks. It pins `hostaddr` to literal IPv4/IPv6 loopback, supplies explicit credentials or a harmless local placeholder, disables password-file loading, and applies short connection/statement/lock timeouts.

A read-only identity query checks the actual server address/database/version before reset. A session advisory lock rejects a second test suite trying to reset the same database concurrently. Within a suite, independent connections really commit so lock/contention tests are genuine. Per-test TRUNCATE is permitted only after the guarded fixture has established the disposable database.

### What was executed

A temporary `pgserver` package supplied PostgreSQL **16.2** because no `psql`/`postgres` binary or running Docker daemon was initially available. A fresh temporary cluster was initialized, bound only to `127.0.0.1` on an ephemeral port, and given a newly created `cadmium_jobs_test` database. No external database was contacted. After verification, that cluster was stopped and its session-created temporary data directory removed; no test server was left running.

The final run rebuilt the minimal Auth/Storage fixture, replayed **all migrations 001–009**, and reported:

```text
61 passed in 3.74s
```

The explicit no-opt-in run reported:

```text
13 passed, 48 skipped in 0.15s
```

Covered behaviors include:

- Real role/column privileges, owner RLS, no anonymous/job-write/internal-table access, every definer's grants/search path, and temporary-schema shadowing.
- Concurrent duplicate enqueues/claims, shared owner quotas across both job kinds, hourly quota, alias conflicts, and immutable reservation snapshots.
- Exact generated keys, pending-before-commit requirement, initial-model/revision atomicity, forced outbox failure rollback, simultaneous expected-version conflicts, and completion repeat safety.
- Monotonic progress, cancellation/stale/expired-lease fencing, three-attempt retry/recovery bounds, exact backoff, and absolute deadline protection.
- Current access revoked through privacy, either block direction, either account's deletion flag, pinned-version deletion, or model deletion.
- Outbox SKIP LOCKED behavior, publisher-lease replacement, stale/duplicate ack handling, lost-message replay, and duplicate notification delivery.
- Archive expiration, retained/active/current-and-historical-source cleanup protection, failed deletion reclaim, job-lock serialization, and pending inventory surviving account cascade.

### Not established by these tests

They do not run Supabase Auth JWT verification, the real Storage service, actual byte uploads/deletion/signing, PostgREST HTTP serialization, RabbitMQ confirms, Celery process recovery, the converter sandbox, frontend polling, or production migration/application compatibility. `SETOF jsonb` is deliberately the PostgreSQL shape PostgREST exposes as a list, but an HTTP-level PostgREST round trip is parent integration work. No performance/load/SLA or hardware-failure durability claim follows from the short local test runtime.

## 10. Source walkthrough conventions

The following tables cover **every nonblank line** in the migration, tests, and bootstrap fixture. Related continuation lines are explained as a range rather than repeating the same explanation for each comma. Blank lines separate concepts and have no runtime effect.

SQL syntax used throughout:

- `create function ... returns ...` fixes the callable name, parameter types, and return type. `language plpgsql` enables procedural control flow; `language sql` is a single-query helper.
- `security definer` executes the function with its owner's SQL privileges; the caller's JWT claims still supply `auth.uid()`. The fixed `search_path` and explicit final REVOKE/GRANT block are mandatory safeguards.
- `declare` creates typed locals; a `public.table_name` local copies that table's row type. `select ... into` fills a local; `perform` executes for its side effect/lock. `FOUND` reports whether the preceding SQL command affected/found rows. Simple assignments do not reset `FOUND`.
- `begin/end`, `if/elsif/else/end if`, `loop/end loop`, parentheses, commas, semicolons, and closing `$$` delimit the block/expression/function already explained by the range.
- `->` extracts JSONB, `->>` extracts text, `#>`/`#>>` traverse a path, `||` combines JSONB objects or text depending on operands, and `@>` tests JSON containment. `IS DISTINCT FROM` treats SQL NULL explicitly rather than letting a missing field slip through three-valued logic.
- `raise exception using errcode='P0001', message='...'` aborts the statement/transaction and returns a stable code. `return null/false` is an intentional no-op, not an exception. `returning *` returns the actual changed row.
- `for update`/`for share` hold row locks until transaction end; `skip locked` avoids waiting on another queue consumer. `on conflict do nothing` is used only where a preceding identity check or immutable key makes duplicates safe.

The line numbers below correspond to the source delivered with this guide. When changing either source, update the relevant walkthrough ranges too.

## 11. Migration line-by-line/range walkthrough

Source: [migration 009](/Users/softage/Designer%20Projects/starter/cadmium/supabase/migrations/009_background_jobs.sql).

### Tables, constraints, indexes, and permissions

| Lines | Explanation |
| --- | --- |
| 1-3 | State the additive/no-credentials/at-least-once design, then open a transaction so schema, functions, and grants become visible together. |
| 5-7 | Explain why target UUIDs are snapshots instead of destructive cascading links, then begin the authoritative job table. |
| 8-10 | Generate a random primary-key job UUID, require an owning profile with account-deletion cascade, and restrict the two job kinds. |
| 11-15 | Default new jobs to queued; enumerate lifecycle statuses and user-facing stages so arbitrary strings cannot become persisted state. |
| 16-19 | Start actual attempts at zero, cap the configurable maximum at three, and store the current/final fencing UUID and live-lease deadline separately. |
| 20-24 | Store dispatch eligibility, creation/update/completion timestamps, and download expiry. Nullable completion/expiry fields are constrained below. |
| 25-28 | Save target model/version/reservation identities and the first/canonical caller request key. They are metadata, not URLs or credentials. |
| 29-30 | Require an object-shaped, bounded 64 KiB input and optional object-shaped result. Source/detail validation provides the stricter nested schema. |
| 31-33 | Allow only safe worker codes plus recovery-only `queue_expired`; SQL NULL means no current error. |
| 34-35 | Enforce canonical owner/key uniqueness and prohibit negative attempts or counts above the maximum even if application code is wrong. |
| 36-37 | Model jobs require a reservation and no result TTL; downloads require a pinned version/TTL and no reservation. |
| 38-39 | A running job must have a token and deadline; non-running jobs cannot have a live deadline. A final successful token may remain for repeat detection. |
| 40-41 | Unfinished jobs have no completion time; every terminal row has one. This prevents half-finished lifecycle records. |
| 42-44 | Restrict running stages, map succeeded to ready, otherwise require stage to equal the lifecycle status; close the table definition. |
| 45-46 | A partial unique index permits only one model job per reservation, independently of the supplied request key. |
| 47 | Index owner/history pagination without indexing large JSON input/results. |
| 48-51 | Small partial indexes support owner unfinished-job quotas and age-based recovery without scanning all terminal history. |
| 52-56 | Index due queued/retrying jobs, expired running leases, and ready-download expirations; terminal history stays out of these work indexes. |
| 58-60 | Explain and declare the small alias-key ledger needed when one reservation is retried under multiple UUID request keys. |
| 61-66 | Store owner, request key, referenced job, and real acceptance time; enforce permanent owner/key uniqueness and cascade explicit account/job deletion. |
| 67-68 | Support rolling-hour counts and efficient job-reference deletion/lookups. |
| 70-74 | Create outbox event identity, owning job, execute/notify type, and bounded generation. Outbox rows disappear only with explicit job/account deletion. |
| 75-79 | Store event due time, publisher lease pair, publication acknowledgment time, and publication-attempt count independently of job attempts. |
| 80-83 | Deduplicate event intent by job/type/generation, require publisher token/deadline to be present together, and index unpublished due work. |
| 85-90 | Create the persistent notification ID/owner, unique job relationship, job kind, and bounded message text. One job cannot insert multiple notifications. |
| 91-94 | Store first read time and creation time; index owner/time ordering for the inbox. |
| 96-103 | Explain orphan inventory, create an artifact ID, detach its job on deletion instead of deleting inventory, retain owner UUID, make paths unique/owner-prefixed/bounded, and bind them to an attempt lease. |
| 104-109 | Restrict artifact lifecycle, require ordinary expiry, add cleanup claim expiry and creation time, and permit a cleanup deadline only while deleting. |
| 110-111 | Index per-job artifacts and just the pending/deleting expiry candidates, not retained/deleted history. |
| 113-117 | Enable RLS separately on every new table, including the private request ledger. |
| 118-120 | Remove public/anon/authenticated table defaults and grant service-role table access explicitly. This does not grant caller writes. |
| 121-124 | Define owner-only SELECT policies for jobs and notifications using the caller's actual `auth.uid()`. |
| 125-128 | Grant only the listed safe job columns and notification SELECT. No input/result/lease column or direct mutation is granted. |
| 129-133 | Explicit service-only all-row policies support internal access even in a role setup that uses policies rather than relying solely on BYPASSRLS. |

### Snapshot guard and enqueue RPCs

| Lines | Explanation |
| --- | --- |
| 135-139 | Explain immutable reservation snapshots and define a fixed-search-path definer trigger. |
| 140-144 | Compare old/new reservation identity, owner, and manifest using null-safe comparison; reject a real change if any model job references the reservation, otherwise return the row unchanged. |
| 145-148 | Close the function and attach it only to updates of the guarded reservation fields; changing `finalized` is still allowed. |
| 150-152 | Declare the frozen model-enqueue RPC returning one JSONB job document. |
| 153-156 | Capture the caller UUID and declare fresh-clock, reservation-row, and job-row locals. |
| 157-166 | Declare normalized details, raw manifest, optional revision, source/component loop values, vector name, source index, accumulated size, resolved model UUID, and owned path prefix. |
| 167-172 | Begin execution, share-lock an active profile, and reject missing caller/profile, null reservation/request keys, or non-object details. |
| 173-181 | Bound details bytes, reject unknown fields, require a valid trimmed title, string description within its limit, array tags, and an allowed visibility. All rejection paths use `invalid_request`. |
| 182-184 | Construct a canonical details object: trimmed title plus explicit defaults. This is the value later compared for idempotency and used for initial model metadata. |
| 185-188 | Enforce tag count and each string's nonempty/40-character bounds before considering a job write. |
| 190-191 | Take the shared per-owner transaction advisory lock used by both enqueue functions; it covers identity lookup and quota/insertion races. |
| 192-199 | Resolve canonical or alias keys through the ledger, compare kind/reservation/details, reject changed reuse, and return the existing row on a true retry. |
| 200-204 | Look up an existing job for the same owned reservation even if the key is new; require identical normalized details. |
| 205-211 | Apply the hourly accepted-key limit to the new alias, bind it to the existing job, and return that job without inserting another execute event or consuming another unfinished slot. |
| 212-216 | Lock the owned reservation, then read wall-clock time; require unfinalized and younger than 24 hours. A foreign/missing reservation has the same safe error. |
| 217-225 | Load the stored manifest; require object shape, model/server flags, a sources array, at most 48 KiB, and 1–32 sources. |
| 226-230 | Build the authoritative owner/reservation source prefix; iterate source objects with one-based ordinality and reject non-object entries. |
| 231-241 | Whitelist source fields; validate filename type/length/no controls or separators, STEP/STP format and filename extension agreement, allowed unit, exact zero-based source path, and integer-shaped numeric size. |
| 242-245 | Validate a positive size no greater than 100 MiB before bigint casting, then accumulate total bytes. |
| 246-252 | Check translation and rotation independently: each must exist as an array of exactly three components. |
| 253-263 | Require numeric components, apply translation/rotation magnitude bounds, close both nested loops, and enforce the aggregate 100 MiB limit. |
| 264-269 | Normalize a missing revision to JSON null; use reservation UUID as the initial model UUID; non-null revision data must be an object. |
| 270-277 | Reject unknown revision fields and malformed model UUID, expected integer, label, or notes. The checks precede casts so invalid values produce safe errors. |
| 278-280 | Bound expected version to a positive PostgreSQL integer. |
| 281-288 | Resolve the revision model UUID, require caller ownership, and reject an already-stale expected version before spending worker resources. Finish checks again under a lock. |
| 289-292 | Under the owner lock, reject a fifth unfinished job or twenty-first accepted key within the rolling hour. |
| 293-295 | Insert the job using only normalized details and copied sources/revision, reserving the correct model UUID; capture the full inserted row. |
| 296-300 | Bind its request key, insert generation-zero execute intent, return the job, and close the function. All writes share the caller transaction. |
| 302-309 | Declare download enqueue, caller/time/version/job locals, and begin execution. The nullable version argument means current version, not a floating future pointer. |
| 310-315 | Share-lock an active profile, require model/key and glb/original format, then take the same owner advisory lock as model enqueue. |
| 316-325 | Resolve an existing key, compare kind/model/format and any explicit version, recheck current caller visibility, and return the pinned prior job rather than repinning it. |
| 326-330 | Authorize a new request using `can_view_model`; resolve exact version ID and current model number in one join/snapshot, rejecting missing/cross-model versions. |
| 331-335 | Capture current time and enforce the same owner quotas across both job kinds. |
| 336-343 | Insert a version-pinned download with format-only input and initial 24-hour deadline, bind the key, atomically add execute intent, and return the row. Success later starts a fresh ready TTL. |

### Claims, progress, registration, and fenced completion

| Lines | Explanation |
| --- | --- |
| 345-350 | Declare claim, lock the requested job, and capture wall-clock time after acquiring the lock. |
| 351-353 | Return null unless the job is due, queued/retrying, younger than 24 hours, below its attempt limit, and owned by an active profile. |
| 354-359 | Set running/validating, increment actual attempts once, generate a fresh UUID and 15-minute lease, clear the prior error, return the changed row, and close. |
| 361-368 | Define progress with job/stage-array/clock locals; lock the row and reject missing, non-running, wrong-token, expired-lease, or expired-age calls. |
| 369-372 | Choose the model or download stage sequence; reject null/foreign stages and backward movement by comparing array positions. |
| 373-376 | Update only stage/time, return true, and close. No heartbeat or fake success transition is hidden in progress. |
| 378-385 | Define artifact registration; lock the job and require a live matching attempt, legal job age, and a non-null path. |
| 386-393 | Permit only the two exact model-output names or the exact original-download ZIP name under the current lease namespace. |
| 394-395 | Insert pending inventory with a 24-hour expiry, ignoring only a duplicate unique path. |
| 396-400 | Confirm a duplicate actually belongs to this job/owner/lease and is still unexpired pending. Never resurrect deleting/deleted inventory; return boolean and close. |
| 402-415 | Declare model finish and typed job/model/reservation rows, clock/prefix, reconstructed payload, revision/version ID, bounding-box component, and artifact-row counter. |
| 416-422 | Find the owner, take the profile lock before the job lock, reread the job after locking, capture current time, and reject missing/wrong-kind rows. |
| 423-425 | Return the previously succeeded row for the same final lease; otherwise require a running, matching, unexpired lease within job age. |
| 426-432 | Recheck active ownership, derive the only legal output prefix, and require an object payload. |
| 433-439 | Reject unexpected payload fields, wrong GLB/PNG keys, missing/non-numeric counts, and non-integer/negative count spellings. |
| 440-442 | Bound triangle count to the JavaScript safe-integer range and part count to PostgreSQL integer range before casting. These are representation bounds, not converter resource limits. |
| 443-452 | If bbox is supplied and non-null, require exactly three numeric nonnegative extents within the declared bound; close the component loop/optional block. |
| 453-462 | Load the snapshotted revision. Lock and authorize its model, compare actual versus stored expected number, or reject an initial UUID collision. |
| 463-466 | Lock and revalidate the owned, unfinalized reservation against its own 24-hour lifetime. |
| 467-470 | Lock exactly the two matching unexpired pending artifacts for this job/owner/lease; require the affected-row count to be two. |
| 471-474 | Reconstruct original path, assembly/single original format, source files, and total size exclusively from immutable job input; merge only the permitted worker geometry fields. |
| 475-482 | Insert an initial model with reserved ID/owner, stored title/description/tags/visibility, reconstructed originals, and validated generated metadata; perform necessary array/enum/integer casts. |
| 483-489 | Reuse existing initial-version/activity triggers, obtain version-one ID and finalize the reservation, or invoke the existing atomic revision RPC with stored label/notes/expected version. |
| 490-492 | Check the real clock again after potentially waiting on model/reservation/artifact locks; an expired lease/deadline aborts and rolls back all preceding writes. |
| 493-494 | Promote only this winning lease's exact generated paths to retained, preventing job cleanup from selecting them. |
| 495-502 | Store succeeded/ready and exact model/version result, clear live lease expiry/error, set completion/update times, atomically add one notify event, return, and close. |
| 504-513 | Declare download finish and typed job/model/version rows, clock, archive flag, and result path. |
| 514-523 | Discover owner, lock requester/model-owner profiles in UUID order then the job, permit same-lease terminal reads without revival, and fence stale active attempts. |
| 524-532 | Share-lock the model and explicitly re-evaluate permission for the saved job owner: both accounts active, public/unlisted or owned, and no blocking in either direction. Do not accidentally authorize as service JWT. |
| 533-537 | Share-lock the exact pinned version belonging to that model; reject its deletion/mismatch and a non-object result payload. |
| 538-544 | Whitelist path/filename/archive, require correct JSON types, and prohibit unsafe empty/overlong/control/separator/dot filenames. |
| 545-550 | Extract the validated flag/path and, for archives, require original format plus the exact requester/job/lease ZIP key. |
| 551-554 | Lock the archive's unexpired pending registration and extend its retention to 24 hours from success time. |
| 555-562 | Otherwise accept only the pinned GLB or a single original, additionally checking the model-owner prefix; reject any other direct path or incomplete assembly original. |
| 563-572 | Recheck lease/deadline after locks, atomically store succeeded/ready/result and 24-hour expiry, clear live lease, add notify intent, return, and close. |

### Failure, cancellation, outbox, and notifications

| Lines | Explanation |
| --- | --- |
| 574-578 | Introduce the private shared failure transition with row/time/delay/retry locals; it receives no service/public execute grant. |
| 579-584 | Lock and require unfinished state; choose 10- or 60-second backoff and permit retry only when requested, already attempted, below the attempt budget, and still before the absolute deadline. |
| 585-590 | Set matching status/stage, safe error, next availability, terminal-only completion time, clear both lease fields, and capture the updated row. Attempts are deliberately not reset. |
| 591-597 | Insert execute intent at generation `attempts` and the delayed due time for retries, otherwise generation-zero notify intent; ignore duplicate intent, return, and close. |
| 599-606 | Define the public worker failure RPC; lock and reject any caller without the exact still-live running lease and valid job age. Recovery uses the private helper for expired leases instead. |
| 607-611 | Map only the fixed safe-code allowlist through unchanged, replace anything else with `internal_error`, invoke the shared transition, and close. |
| 613-619 | Define caller cancellation; lock only an owned job, return null for invisible/missing rows, and return a terminal row unchanged. |
| 620-625 | Cancel unfinished work, clear the fence/error, set completion/time, insert one notify intent, return, and close. Conversion may still be physically running but can no longer commit. |
| 627-635 | Declare list-returning event claim and current time; select due unpublished events with absent/expired publisher leases, skip locked rows, and clamp batch size to 0–100 with default 20. |
| 636-640 | Atomically assign fresh event UUID leases for 60 seconds, increment publisher attempts, and return full event JSON enriched with the job's kind for routing. |
| 641-642 | Close the event query/function; it returns a row set, not one JSON-wrapped list. |
| 644-651 | Define acknowledgment; require matching current live event token and unpublished state, stamp publication, clear lease fields, return whether an update occurred, and close. |
| 653-662 | Define notification delivery; resolve the job, lock an active owner then the job, and reject nonterminal/missing rows. The broker cannot supply message text. |
| 663-670 | Insert exactly one fixed message chosen from model-ready, download-ready, cancelled, expired, model-failed, or download-failed; unique job conflict is a harmless duplicate. |
| 671-673 | Return whether a new notification was inserted and close. False is expected for duplicate or ineligible delivery. |
| 675-681 | Mark only the caller's notification read; preserve an existing first read time via `coalesce`, return existence/success, and close. |

### Recovery, cleanup, and final grants

| Lines | Explanation |
| --- | --- |
| 683-693 | Declare recovery's job/result/clock locals and four zeroed counters; begin one recovery transaction. |
| 694-698 | Select at most 100 unfinished jobs that exceeded age, lost a running lease, or lost an active owner; order deterministically and skip locked jobs. |
| 699-707 | Fail aged jobs with `queue_expired`, inactive accounts with `permission_revoked`, otherwise retry/fail an expired lease as `dependency_unavailable`; increment the relevant count without resetting attempts. |
| 708-712 | Lock at most 100 expired succeeded downloads, change their status/stage to expired, preserve completion/result/history, and count them. |
| 713-719 | Explain lost-message replay; choose acknowledged events older than two minutes whose publisher lease is inactive; execute replay must match the due unfinished job's current attempt generation and age. |
| 720-724 | Notify replay requires a terminal job, active owner, and absent notification; lock at most 100 eligible outbox rows without waiting. |
| 725-730 | Reopen selected events by clearing publication/lease and making them due now, capture affected count, return named counts, and close. |
| 732-739 | Define an ungranted stable reference-check helper. Search current models and all historical versions, comparing primary asset columns and JSON containment for every source path. |
| 741-750 | Declare cleanup's candidate/locked artifact/job rows, fresh time, clamped batch limit, and result count. |
| 751-756 | Explain global job-before-artifact lock order; discover expired pending or stale deleting candidates without row locks, scan at most four times the requested batch, and stop once enough are claimed. |
| 757-761 | Lock each surviving owning job first with SKIP LOCKED; skip contention. Orphan inventory with null job ID needs no job lock. |
| 762-765 | Lock/reread the artifact, capture fresh time, and reject changed, unexpired, terminal, or still-claimed inventory. |
| 766-769 | Check the related job: protect its active matching attempt and its current successful download until expiry transition; also protect every currently referenced path. |
| 770-776 | Mark only an eligible artifact deleting for 60 seconds, count it, return one JSON row, and close the loop/function. No object bytes are deleted in SQL. |
| 778-784 | Define cleanup acknowledgment and explain why an immutable non-resurrectable path allows tokenless idempotent ack; set a deleting unreferenced row to deleted and clear cleanup expiry. |
| 785-788 | Return true for a changed or already-deleted row and false otherwise; close. |
| 790-802 | Explain role defaults, enumerate every new definer signature—including three private helpers—and revoke all execute privileges from PUBLIC, anon, authenticated, and service_role before selective grants. |
| 803-804 | Grant only enqueue/cancel/read-notification caller entry points to authenticated. |
| 805-809 | Grant only claim/progress/register/finish/fail/event/notification/recovery/cleanup worker entry points to service_role; helpers remain ungranted. |
| 810-811 | Notify PostgREST to reload its schema after commit, then atomically commit the complete additive migration. |

## 12. Test line-by-line/range walkthrough

Source: [PostgreSQL tests](/Users/softage/Designer%20Projects/starter/cadmium/backend/tests/test_jobs_database.py).

These tests use real SQL exceptions, real transactions, real roles, and independent connections. Direct admin UPDATEs deliberately move timestamps or simulate a privacy/version change; they are **test setup**, not worker implementation patterns. There are no real file bytes or broker messages in these fixtures.

### Harness and safety

| Lines | Explanation |
| --- | --- |
| 1-8 | Document explicit local opt-in, example invocation, absence of application/provider imports, and destructive schema-reset scope. The triple quotes delimit the module documentation. |
| 10-13 | Import concurrent execution, context-manager support, independent mutable manifest copies, and timestamp parsing. |
| 14-19 | Import the one explicit environment lookup, filesystem paths, regex validation, thread-start barrier, URL parsing/decoding, and random UUID generation. |
| 21-25 | Load pytest; skip honestly if psycopg is missing; import safe SQL identifier composition and JSONB adaptation rather than interpolating caller values into SQL. |
| 27-33 | Resolve the repository/fixture locations from this file, define the exact caller-safe column projection, and create deterministic harmless detail values. |
| 36-44 | Parse a supplied URL before connecting; whitelist scheme and loopback host, forbid query/fragment/unsafe database names, and normalize localhost to a literal loopback address. |
| 45-51 | Return explicit host/hostaddr/port/database/user/password settings, disable password-file loading, choose a three-second connect timeout, disable TLS only for the local fixture, label connections, and bound SQL/lock waits. |
| 54-56 | Define a small test-only database wrapper storing validated connection options; it is not a production adapter. |
| 58-66 | Open a real transactional connection, restrict role names to three test roles, safely SET LOCAL ROLE, install caller/role claims for the minimal auth functions, and yield. Context exit commits or rolls back. |
| 68-71 | Execute one statement with bound parameters and return rows only when the cursor has a result description. Each call gets its own committed transaction. |
| 73-75 | Convenience helper returns the first scalar or None, keeping assertions readable. |
| 77-82 | Build a function call using quoted identifiers and one placeholder per argument; adapt Python dictionaries as JSONB and pass role/owner context. |
| 84-86 | Call a SETOF-returning RPC with a bound limit and unwrap each JSONB row into a Python list matching the intended HTTP list contract. |
| 88-91 | Insert a random fake Auth user with a `.invalid` email; existing migration triggers create its profile. |
| 93-103 | Build exact owner/reservation/ordinal source paths, bounded size/units/placements, and a server-model manifest; insert the reservation with JSONB adaptation and return both ID and manifest. |
| 105-108 | Create a reservation and invoke model enqueue as its authenticated owner, returning the job plus original snapshot for comparison. |
| 110-120 | Seed an existing public/private model with one or more harmless source keys; let the real initial-version trigger create its version and return those IDs. |
| 122-123 | Enqueue a download as the real requester with explicit or current version, chosen format, and stable/generated key. |
| 125-132 | Derive exact current-lease model output keys and bounded geometry metadata; optionally register both paths through the real RPC before returning the payload. No bytes are uploaded. |
| 134-135 | Read an internal full job as the local test administrator for invariant checks. |
| 138-143 | Define a module fixture; read only the named test URL; skip all DB work if absent; validate before connecting. |
| 144-148 | Open the control connection in autocommit mode, verify actual database/address/PostgreSQL version, and acquire a session-level exclusivity lock before destructive setup. |
| 149-156 | Set the explicit bootstrap opt-in, execute the local fixture, require all nine ordered migration files, replay them unchanged, and yield the database wrapper. |
| 157-159 | Roll back a failed migration transaction before releasing the advisory lock, preserving the original failure instead of masking it with “transaction aborted.” |
| 162-166 | Before each database test, truncate fake users/artifacts/maintenance with cascade. This keeps tests independent while allowing their concurrent connections to commit. |
| 169-174 | Context manager expects a real psycopg error and asserts exact SQLSTATE `P0001` and the safe primary message. |
| 177-185 | Create a barrier so independent threads begin together, fail a stuck start after 15 seconds, run one operation per worker, and collect results/exceptions. |
| 188-199 | Enumerate ten unsafe DSNs: remote host, generic/default database, production name, socket form, libpq form, host/service override, fragment, lookalike hostname, and encoded path. |
| 200-202 | Each unsafe DSN must raise before any connection is attempted. |
| 205-211 | For localhost/IPv4/IPv6, assert literal hostaddr pinning, the exact disposable suffix/port, and disabled password file. These thirteen URL cases run without a database opt-in. |

### Authorization, enqueue identity, and quota cases

| Lines | Explanation |
| --- | --- |
| 214-220 | Seed two owners/jobs, SELECT the safe columns as one owner, assert only that owner's row, and prove they cannot cancel the other job. |
| 221-229 | Expect genuine privilege errors for full/internal-column SELECT, direct DELETE across every new table, and reads of the request ledger/outbox/artifact tables. |
| 230-236 | Reject direct job UPDATE/INSERT and anonymous projection reads; confirm service-role internal read access still works. |
| 239-243 | Extract every new function name directly from the migration and declare the intended caller/private sets, preventing a newly added function from being forgotten by the ACL test. |
| 244-250 | Inspect PostgreSQL's actual definer flag, configured search path, and execute privileges for all roles; compare each function to the intended minimal grant matrix. |
| 251-254 | Additionally execute forbidden caller worker-claim and anonymous enqueue calls and require privilege errors, not just catalog assertions. |
| 257-267 | Enqueue once, reorder JSON keys, and retry with an alias key; prove all return the same row/snapshot/model ID and create only one execute event. |
| 268-278 | Change title/visibility, reuse canonical or alias key for another reservation, and reuse an alias for the other job kind; each must give `idempotency_conflict`. |
| 279-285 | Attempt a service-role mutation of the stored source size and require the snapshot trigger to reject it; cancel and retry the original key, proving terminal identity persists without resetting attempts. |
| 288-295 | Parameterize nine bad/unavailable reservation cases and create a fresh owned manifest for each. |
| 296-313 | Mutate exactly one property: foreign prefix, unsupported format, client mode, explicit token field, oversize source, bad placement, empty sources, expired age, or prior finalization. |
| 314-318 | Persist that deliberately bad fixture, invoke enqueue, require the exact safe code, and assert no job or outbox side effects leaked. |
| 321-328 | Prove a different caller cannot consume a reservation, then mark the owner deleting and prove its own enqueue is rejected too. |
| 331-337 | Race six identical enqueues and assert one job identity and one execute event. |
| 338-343 | Race six worker claims for that job, require one winner/one attempt/validating stage, reject another duplicate, and assert the lease is exactly 900 seconds. |
| 346-358 | Prepare mixed model/download requests; the nested callable chooses a kind and converts only the expected quota rejection into a None result. Other exceptions still fail the test. |
| 360-363 | Race eight mixed requests and require exactly four successful jobs and four execute events, demonstrating the shared owner lock rather than separate per-kind quotas. |
| 366-374 | Create/cancel twenty downloads, retaining the first key; verify a true duplicate is still allowed although all twenty accepted keys remain in the quota window. |
| 375-378 | Reject the twenty-first new key; move only ledger acceptance times past the hour and verify a new request becomes legal. |

### Completion, snapshots, and permission revocation

| Lines | Explanation |
| --- | --- |
| 381-386 | Create/claim a model job, register outputs, and retain its lease for deliberate stale-operation tests. |
| 387-391 | Reject fake ready/foreign packaging stages, accept converting then thumbnail, and reject backward movement to validating. |
| 392-400 | Cancel, verify fence clearing/idempotent terminal cancel, reject all old progress/registration/finish/fail calls, and confirm no model plus exactly one notify event. |
| 403-410 | Create a two-source model, construct unregistered outputs, reject a token-suffixed path, and register only the GLB. |
| 411-417 | Finish must fail without both registrations and leave model/reservation untouched; after registering PNG, reject a forged original-path payload field. |
| 418-423 | Finish successfully, check exact result shape, repeat with the same lease without duplication, reject another lease, and prove terminal jobs cannot be claimed. |
| 424-432 | Inspect persisted originals/sources/total bytes/assembly format and details; assert one model version, one upload activity, one notify event, two retained outputs, and finalized reservation. |
| 435-443 | Prepare a live job and install a local-only trigger that throws precisely when a notify outbox insert is attempted. |
| 444-451 | Attempt finish and require the injected exception; assert running state, no model/version, no retained promotion, and unfinalized reservation. This exercises transactional rollback after earlier inserts. |
| 452-454 | Always remove the fault trigger/function, then finish successfully to prove the fixture did not permanently damage the schema. |
| 457-463 | Prepare two independent revision jobs with the same stored expected version and register both attempts' outputs. |
| 464-474 | Commit one revision, reject the second, check exactly version two/two retained versions, preserve existing title, use stored label, leave loser reservation/job unchanged, and verify repeat completion. |
| 477-485 | Enqueue a current-version download, then advance the model to a distinct v2 asset in the test database. The job must remain pinned to v1. |
| 486-491 | A null-version retry must return v1; changing explicit version or requested format under the same key must conflict. |
| 492-498 | Claim and attempt wrong current-version path, traversal filename, incorrect archive flag, and extra URL field; each must be rejected. |
| 499-503 | Accept only the pinned GLB, verify idempotent repeated finish, exact 86,400-second ready lifetime, and no new artifact for a direct retained-asset download. |
| 506-511 | Parameterize seven access-revocation modes and begin a download requested by someone other than the model owner. |
| 512-523 | Revoke through privacy, either block direction, deletion of either profile, deletion of the pinned version, or deletion of the model. |
| 524-528 | Finish must return `permission_revoked`, leave the job uncommitted/running, and create no success notification event. |
| 531-543 | Mark a model-job owner deleting, reject publication, recover to terminal permission failure, suppress notification delivery, and prove lost-message recovery does not endlessly replay notification work for that inactive account. |

### Outbox, retry, and cleanup cases

| Lines | Explanation |
| --- | --- |
| 546-554 | Begin a two-source original download; reject pretending its first source alone is the whole download. |
| 555-560 | Build the exact archive result, reject finish before registration, register it, and commit ready state. |
| 561-570 | Age both job/archive; cleanup still refuses while the job is succeeded. Recovery marks it expired, only the ZIP is claimed, repeated cleanup ack is safe, and model/version rows remain. |
| 573-580 | Lock one of two execute events on a separate open transaction; another claimant must skip it and obtain only the other event. |
| 581-589 | Claim the formerly locked event, prove active claims are not repeated, expire its publisher lease, reclaim with a new token/incremented attempt, reject stale ack, accept current ack, and reject duplicate ack. |
| 590-595 | Simulate an acknowledged but lost message by aging publication; recovery reopens it, publication attempts increase, but worker claiming still increments the job only once. |
| 598-607 | Reject early notification delivery, cancel the job, acknowledge then age the notify event, and require lost-notification replay. |
| 608-612 | Race five notification tasks; exactly one inserts. Verify fixed cancellation text and owner-only notification RLS. |
| 613-619 | Reject another owner's mark-read, permit repeated own mark-read without changing first read time, reject duplicate delivery, and prove no conversion attempt was triggered. |
| 622-631 | For three actual claims, verify monotonically increasing attempt count, report a transient failure (then unsafe text on the last), reject repeated stale failure, and clear lease fields without resetting attempts. |
| 632-642 | Check exact 10/60-second availability delays, block early claims, simulate due time, require terminal sanitized failure on attempt three, and assert execute generations 0/1/2 plus one notify event. |
| 645-656 | Mark a genuinely invalid file non-retryable and verify immediate failure; age another queued job beyond 24 hours, deny claim, and recover with `queue_expired` and no retry. |
| 659-668 | Repeatedly claim a crash-test job, register outputs, and ensure the prior attempt's completion cannot win after a replacement lease exists. |
| 669-678 | Expire each live lease, reject finish/progress, recover the first two to retry and the third to failed, make retries due without sleeping, and prove repeated recovery does not add attempts. |
| 681-689 | Prepare both a currently active registered attempt and a successfully completed retained attempt. |
| 690-697 | Add current secondary-source and historical-only source references, then deliberately insert expired pending inventory for those referenced paths to test defensive reference checks. |
| 698-701 | Age all artifacts; require zero cleanup claims, two retained outputs, and no deleting rows, even with adversarial inventory timestamps. |
| 704-712 | Fail one attempt retryably, claim its replacement, and prove the replacement has a new UUID. |
| 713-717 | Expire old outputs, claim a deleting artifact, reject registering it through the new lease, and reject the old worker's finish. |
| 718-724 | Do not reclaim an active cleanup lease; expire it, reclaim the same immutable artifact, allow duplicate acknowledgment, and reject a nonexistent artifact ID. |
| 727-737 | Cancel a job with expired inventory, hold its job row lock on another connection, and prove cleanup skips it until the lock is released; then both outputs become claimable. |
| 740-752 | Delete a fake account after registration; jobs cascade away but both pending artifacts retain owner/path with null job IDs, stay protected until expiry, and then can be claimed as orphans. |
| 755-765 | Complete and notify a model, delete it, and prove the job's historical version ID and notification survive; existing model cleanup is queued and job cleanup does not select retained assets. |
| 768-779 | Bind nineteen aliases in addition to the canonical key, reject a twenty-first accepted key, permit the original true retry, and verify twenty bindings but only one job/event. |
| 782-790 | For STEP and STP, normalize whitespace/default details and prove explicitly supplied canonical defaults produce the same request identity. |
| 793-803 | Reject another user's private download, allow the owner's, allow an exact unlisted download, then reject after blocking. |
| 806-818 | Prepare two expected-v1 revision attempts and a threaded finish helper that accepts only success or the specific revision-conflict error. |
| 820-824 | Race their actual commits; exactly one may succeed, leaving two versions, one finalized reservation, and one notification intent. |
| 827-834 | Give a running job only five seconds of absolute lifetime; a ten-second retry delay must instead end in failed state without creating another execute event. |
| 837-846 | As authenticated, create misleading temporary tables and set the caller search path to pg_temp; the definer must still use real public tables and create the correctly owned job. |
| 849-857 | Finish a single-original direct download with the pinned source path; assert exact result/version and no generated-artifact registration. |

## 13. Bootstrap fixture line-by-line/range walkthrough

Source: [local bootstrap](/Users/softage/Designer%20Projects/starter/cadmium/backend/tests/fixtures/jobs_local_bootstrap.sql). This fixture is **never a production migration**.

| Lines | Explanation |
| --- | --- |
| 1-3 | Prominently label destructive local-only setup and begin a transaction. |
| 4-9 | In an anonymous procedural block, require the exact disposable database naming pattern and explicit session opt-in; otherwise raise before any schema reset. |
| 10-14 | Require a local superuser for role/schema creation, then close the safety block. This is fixture privilege, not application runtime privilege. |
| 16-18 | Explain that test roles model Supabase and existing cluster roles must not be altered; begin role setup. |
| 19-24 | Create only missing anon/authenticated/service_role roles, all without login; service_role models Supabase BYPASSRLS. Do not change existing role definitions. |
| 26-31 | Drop and recreate only this disposable database's public/auth/storage schemas. No remote/global application schema is targeted. |
| 32 | Grant schema usage to the modeled roles so migrations can exercise real object privileges/RLS. |
| 34-35 | Explain the local JWT-claim stand-ins and explicitly disclaim real Auth/JWT verification. |
| 36-38 | Implement stable `auth.uid()` using the transaction-local claim; empty/missing claim becomes SQL NULL before UUID casting. |
| 39-41 | Implement stable `auth.role()` from the local role claim, matching the existing block helper's expectations. |
| 42-46 | Create minimal fake users with UUID, email, and default JSON metadata; existing profile triggers run against this table. |
| 48-49 | Explain that Storage mocks include only migration-referenced metadata, not file IO or signing. |
| 50-55 | Define minimal storage buckets with ID/name/privacy/size-limit fields used by the original migration. |
| 56-62 | Define object metadata with generated ID, bucket relationship, path/name, JSON metadata, and unique bucket/name; no file bytes column exists. |
| 63-65 | Reproduce the folder-name helper using slash splitting and omit the final filename component, sufficient for existing ownership/storage-usage policies. |
| 66-69 | Enable object RLS, grant modeled caller/service operations needed by existing migrations, and commit the guarded local setup. |

## 14. Parent integration checklist

- Apply migration 009 only after 001–008 through the normal reviewed migration workflow; **no remote application was performed here**. It is an apply-once migration, not a schema-repair script to rerun blindly.
- Add the psycopg dev dependency and a disposable PostgreSQL CI service; do not run the bootstrap against an application database.
- Use caller JWTs for enqueue/cancel/read-notification and the explicit safe job projection for polling. Do not request `SELECT *` as authenticated.
- Preserve exactly the documented source/revision/details shapes and the literal `attempts/<lease>` generated path convention. Server originals always use the `sources/` namespace, including a single STEP.
- Route server-mode reservations away from legacy foreground finalization; validate actual originals before enqueue/processing and generated bytes before finish.
- Claim events in small batches; publish only job identity/routing metadata; wait for publisher confirmation before acknowledging the event with its event lease.
- Claim the job before work. Respect null claims and all lease fences. Let SQL schedule retries and record safe errors; never reset attempts directly.
- Register generated artifacts before upload; use immutable keys/non-upsert writes. Use exact finish payloads without original/source fields or signed URLs.
- Enforce worker runtime/resource/process isolation, run recovery repeatedly, and run cleanup with idempotent physical deletion followed by ack.
- Keep existing account/model/source cleanup reference-aware and aware of active background reservations. Retained files remain under that existing deletion workflow.
- Authorize again at result download and sign a fresh short-lived URL. A notification is a job link, not a permanent asset capability.

## 15. Authoritative background reading

The implementation above is verified by its source and local tests. These external references explain the underlying primitives, not a claim that those external systems were deployed:

- [PostgreSQL row security policies](https://www.postgresql.org/docs/current/ddl-rowsecurity.html): RLS adds row filtering to normal privileges; owners/BYPASSRLS roles are privileged.
- [PostgreSQL privileges](https://www.postgresql.org/docs/current/ddl-priv.html): table/column/function privileges and PUBLIC function-execute defaults.
- [PostgreSQL CREATE FUNCTION: security-definer safety](https://www.postgresql.org/docs/current/sql-createfunction.html): trusted search paths and revoking default execute grants.
- [PostgreSQL SELECT locking clauses](https://www.postgresql.org/docs/current/sql-select.html): SKIP LOCKED is appropriate for queue-like consumers, not consistent reporting.
- [PostgreSQL explicit locking](https://www.postgresql.org/docs/current/explicit-locking.html) and [transaction isolation](https://www.postgresql.org/docs/current/transaction-iso.html): row/advisory locks, blocking, and READ COMMITTED behavior.
- [RabbitMQ acknowledgments and publisher confirms](https://www.rabbitmq.com/docs/confirms): publication confirmation and consumer acknowledgment solve different failure windows.
- [Celery task behavior](https://docs.celeryq.dev/en/stable/userguide/tasks.html) and [configuration](https://docs.celeryq.dev/en/stable/userguide/configuration.html): late acknowledgments, retry/worker-loss behavior, and configuration tradeoffs. Late ack alone is not a complete killed-worker recovery strategy; PostgreSQL leases are the additional recovery authority here.

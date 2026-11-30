# Background jobs, from the basics to CADmium

**Start here.** This tutorial explains Celery and RabbitMQ with ordinary examples first, then the implemented CADmium architecture and its six reliability mechanisms. Status on **30 November 2026 (IST): implemented and locally tested; production activation remains disabled/not performed.** Examples below are lessons, not commands or emails executed by this documentation task.

[Final verification and screenshots](/Users/softage/Designer%20Projects/starter/cadmium/backend/docs/jobs/VERIFIED.md) consolidate the last parent reruns and cleanup, including the unchanged legacy viewer suite. Read that ledger for current acceptance rather than adding overlapping historical test counts.

## 1. First principles: why put work in a queue?

Imagine an online shop. A customer pays, and the shop needs to prepare a receipt. Doing everything inside the checkout request makes the customer wait for a slow email service. Instead, checkout records the order and arranges for a worker to handle the receipt later.

Three different things are involved:

| Term | Ordinary meaning | What it is not |
| --- | --- | --- |
| **Task** | A named function plus the arguments needed to run it, such as `add(2, 3)` or `send_receipt(order_id)`. | Not a new thread created automatically by Python. |
| **Celery** | The Python task framework: constructs task messages, registers named functions, and runs them in worker processes. | Not the database or file store; not RabbitMQ itself. |
| **RabbitMQ** | The message broker: receives, routes, stores and delivers messages to consumers. | Not the process that converts CAD or sends an email. |
| **Worker** | A separate, long-running process that consumes messages and executes task functions. | Not the browser, and not a Vercel request function. |
| **Result backend** | An optional Celery facility for retrieving task states/return values. | Not automatically configured just because a broker exists. |
| **Business database** | The authoritative record of orders, jobs, ownership and committed results. | Not interchangeable with an ephemeral task-result handle. |

A Python `async def` function is different again. It lets a process await I/O without blocking its event loop. It does **not** persist work, restart it after a crash, or make it independent of the HTTP request. Even an in-process background callback can disappear with that process. A durable queue design needs persistence and recovery, not merely the word “async.”

### Example A: the standard addition task

This is an **illustrative standalone lesson**, not a file added to CADmium. It assumes an independently prepared disposable RabbitMQ instance and an installed Celery package. The invented password is deliberately unusable; it is not a production credential or an instruction to connect to any existing broker.

Conceptual lesson module, named `lesson_tasks`:

```python
from celery import Celery
app = Celery("lesson", broker="amqp://lesson:NOT_A_REAL_PASSWORD@127.0.0.1:5672/lesson", backend="rpc://")
@app.task
def add(x: int, y: int) -> int:
    return x + y
```

Every nonblank line:

| Line | Explanation |
| --- | --- |
| 1 | Imports the class used to configure a Celery application. Importing it does not start a worker. |
| 2 | Creates an application named `lesson`. `amqp` selects RabbitMQ transport; the user/password, loopback host/port and `lesson` virtual host identify an illustrative broker connection. `backend="rpc://"` deliberately enables an RPC result channel for this lesson so a caller can read `5`; it is **not CADmium's production choice** or a durable order database. |
| 3 | The decorator registers the following function as a Celery task. Registration gives it a name that a separately started worker can resolve. |
| 4 | Defines two task arguments and an integer return annotation. Python type hints explain intent; they are not a complete untrusted-input validator. |
| 5 | Computes and returns the sum wherever the task actually executes. Celery does not change this arithmetic. |

A separate lesson worker would be started with:

```sh
celery -A lesson_tasks:app worker --loglevel=INFO --concurrency=1
```

This one line invokes Celery's CLI; `-A lesson_tasks:app` imports that module's app; `worker` starts consumption; `--loglevel=INFO` requests lesson diagnostics; `--concurrency=1` asks for one execution slot. It is a foreground, long-running process. These illustrative flags are not CADmium's complete security configuration. Do not copy real broker URLs or signed links into logs.

Now compare two calls in a separate client interpreter:

```python
from lesson_tasks import add
immediate = add(2, 3)
pending = add.delay(2, 3)
print(immediate)
print(pending.id)
print(pending.get(timeout=10))
```

| Line | Explanation |
| --- | --- |
| 1 | Imports the registered task object in the client. The worker separately imports the same task definition. |
| 2 | Calls the task **directly**. Its body executes synchronously in this client process, and `immediate` becomes `5`. A slow body would block this caller. No message is sent. |
| 3 | `.delay(2, 3)` serializes task arguments and publishes a message. It returns an `AsyncResult` handle, not the computed sum. Publication itself involves I/O and can fail; “asynchronous” does not mean “cannot block or fail while sending.” |
| 4 | Prints the already-computed direct result. |
| 5 | Prints the queued task's identifier. An identifier is not proof of successful execution. |
| 6 | Waits up to ten seconds for the lesson's configured result channel. This deliberately blocks the client and is useful for a tiny lesson, not inside a normal checkout request or another worker task. A timeout does not prove the task was cancelled. |

`.delay(...)` is the convenient form of `apply_async(args=..., kwargs=...)`; use `apply_async` when execution options are needed. `.delay`'s keyword arguments are **function arguments**, not arbitrary scheduling options. A missing worker leaves queued work waiting. A missing/ignored result backend means this result-retrieval demonstration is not available as shown; do not use a default/unknown Celery state as evidence that a business job exists or succeeded.

**CADmium deliberately uses `backend=None` and ignores Celery task results.** It reads PostgreSQL job rows through authenticated HTTP endpoints instead of calling `AsyncResult.get()`. Redis is an unrelated, optional public-revision cache, not a jobs result backend.

### Example B: a realistic receipt workflow

The ordinary business sequence is: **commit a paid order → durably record receipt intent → worker loads the order → deliver the receipt → record the outcome**. Pass an order ID, not a whole customer record or mail-provider secret, in the message.

The following is **pseudocode** showing the task body. `orders` and `receipt_provider` are hypothetical services, not imports/functions present in CADmium. Nothing here sends real email, and provider-side idempotency is an assumed contract that a real shop would have to verify.

```python
@app.task(ignore_result=True)
def send_receipt(order_id: str) -> None:
    order = orders.get_paid(order_id)
    if order is None:
        return
    receipt_provider.send(order.email, order.receipt, idempotency_key=f"receipt:{order_id}")
```

| Line | Explanation |
| --- | --- |
| 1 | Registers a task but declines to store its return value in Celery. A shop would track delivery separately. |
| 2 | Accepts only the paid order's identity. The worker retrieves authoritative details rather than trusting stale message contents. |
| 3 | Loads a currently eligible paid order from the hypothetical application database. |
| 4 | Handles a missing/ineligible order before contacting an external service. |
| 5 | Ends that invocation without sending anything. This is a deliberate no-op, not a fabricated successful receipt. |
| 6 | Calls the hypothetical provider with a stable receipt identity. Only a provider that actually honors that key can make an ambiguous resend safe within its documented retention window. |

Why not just call `send_receipt.delay(order.id)` after checkout? Because a crash between the order commit and `.delay()` loses receipt intent. Reversing the order is also unsafe: the worker may run before checkout commits. A **transactional outbox** stores the order and the intention to publish in one database transaction; a separate publisher sends it later. We use the same idea below.

Why isn't `if not sent: send(); mark_sent()` enough? Two workers can both see “not sent.” Even with a lock, the process can die after the mail provider accepted the message but before `mark_sent()`. One SQL uniqueness constraint cannot atomically control an external mail service. CADmium avoids claiming this solved: its implemented notification is a **single database-backed in-app notice**, not email, web push or SMS.

## 2. RabbitMQ vocabulary, without conflating the guarantees

```text
Publisher → exchange -- routing key + binding --> queue → consumer/worker
              ↑ publisher confirm                 ← consumer acknowledgment
```

- **Virtual host (vhost):** a broker namespace and permission boundary for exchanges/queues. It is not a separate machine or automatic high availability.
- **Exchange:** the routing point a publisher addresses. A `direct` exchange uses exact routing-key/binding matches; a `fanout` exchange routes to its bound queues without choosing by key.
- **Routing key:** a short routing label on a publication. It is not the job UUID, queue storage or an authorization token.
- **Queue:** holds messages until delivery/acknowledgment according to its configured policies. Multiple consumers may compete; retries, prefetch and parallel work mean business completion order is not a strict FIFO promise.
- **Consumer acknowledgment:** tells RabbitMQ that this delivery has been handled and can be removed. With late acknowledgment, it normally follows task execution, but configured failure/worker-loss behavior also matters.
- **Publisher confirm:** tells the publisher that the broker accepted the publication according to its persistence/replication rules. It does **not** mean the worker ran it or the model is ready.
- **SQL outbox acknowledgment:** CADmium's own database update recording that the publisher observed confirmation. This is a third acknowledgment, not part of RabbitMQ's protocol.

A durable exchange/queue survives a broker restart; persistent message delivery and confirms address message persistence. Quorum queues replicate through a majority of their members. **A single local RabbitMQ node using quorum queues is still one failure domain, not HA.** Disk loss, administrative deletion and an unqualified cluster remain real risks. There is no exactly-once execution promise: a publisher or worker can complete one step and die before its acknowledgment, causing another delivery.

Official background: [Celery task calling](https://docs.celeryq.dev/en/v5.7.0/userguide/calling.html), [task behavior](https://docs.celeryq.dev/en/stable/userguide/tasks.html), [RabbitMQ confirms and acknowledgments](https://www.rabbitmq.com/docs/confirms), [quorum queues](https://www.rabbitmq.com/docs/quorum-queues). The local implementation and tests, not those general documents, establish the CADmium-specific behavior below.

## 3. What CADmium actually adds—and deliberately does not

| User action | Current implementation |
| --- | --- |
| Signed-in STEP/STP upload, with jobs enabled | Transfer **1–32 originals, at most 100 MiB total**, then enqueue server validation/conversion, Meshopt GLB and real CPU-rendered thumbnail. |
| Revision upload | Same job pipeline, with the reservation's stored model ID/expected version/label/notes. A revision preserves existing title, description, tags and visibility; it does not replace intervening metadata edits. |
| Signed-in **non-sample/community model** download, with jobs enabled | Queue GLB or original preparation for a pinned revision, regardless of which original format that existing model uses. STEP-only is an **upload-conversion** limit, not a restriction on existing model downloads. |
| Existing GLB or a single original | Worker checks and reuses that retained object; it does not reconvert or duplicate it just to use a queue. This adds queue latency by design. |
| Multi-original download | Worker prepares an originals ZIP and placement manifest. The **finished ZIP, including headers/manifest/ZIP overhead, must be ≤100 MiB**. A 100 MiB source set can exceed that finished-archive limit and fail safely. |
| Guests and bundled samples | Keep direct downloads, including samples viewed while signed in. |
| Unsupported/mixed server-upload formats, or jobs disabled/unavailable | Preserve the existing browser preparation/direct-download paths. No new server IGES/BREP/etc. support is claimed; native F3D remains retired. |
| Full account ZIP export | **Still the existing FastAPI HTTP export stream. It was not migrated to the queue.** The current `download` job kind is a model-revision request, not an account export or arbitrary new export format. |
| Notifications | Persistent **in-app only** bell/inbox. No email, web push, closed-browser alert or automatic save-to-disk. |

**Transfer and processing are separate lifetimes.** TUS transfer can resume only in the same open tab using the same in-memory upload objects. Reload/reselect resume is not implemented. Closing a tab stops its file transfer; no worker can fetch bytes still only on the device. Once Storage has acknowledged every original and the API has returned **202 with a job ID**, processing no longer depends on that tab. If the response is lost, the job may nevertheless have committed: retry the same request key/body while available, or check Jobs before creating another request.

The optional upload `resume` API renews exact-key authorizations only for an owned, unfinalized, unqueued, unexpired server reservation. Its existence does **not** mean the frontend implements reload resume. The current UI does not call it.

### Reading map and source ownership

Read the tutorial in order, then open the reference matching your question:

| Guide | What it explains |
| --- | --- |
| [Backend line reference](/Users/softage/Designer%20Projects/starter/cadmium/backend/docs/jobs/BACKEND-LINES.md) | Every nonblank line in the six new parent modules, every jobs-specific edit in five existing modules, and the dependency changes. |
| [Database contracts and SQL lines](/Users/softage/Designer%20Projects/starter/cadmium/backend/docs/jobs/DATABASE.md) | Migration 009, all RPC arguments/results, RLS, locking, transactions, request aliases, artifact lifecycle and real SQL tests. |
| [Converter and sandbox lines](/Users/softage/Designer%20Projects/starter/cadmium/backend/docs/jobs/CONVERSION.md) | Actual STEP engine, coordinate policy, GLB/PNG validation, isolation, resource limits and native probes. |
| [Frontend behavior and lines](/Users/softage/Designer%20Projects/starter/cadmium/backend/docs/jobs/FRONTEND.md) | Signed TUS, request identity, polling, stage labels, download actions, inbox and browser fixtures. |
| [Offline API/runtime test lines](/Users/softage/Designer%20Projects/starter/cadmium/backend/docs/jobs/TESTS-API.md) | Auth/projections, sanitized failures, mocks' limits and the fixed filename-policy regression. |
| [Real local integration](/Users/softage/Designer%20Projects/starter/cadmium/backend/docs/jobs/INTEGRATION.md) | Real PostgreSQL/RabbitMQ/Celery process boundaries with explicitly emulated Auth/REST/Storage HTTP. |
| [Operations and startup](/Users/softage/Designer%20Projects/starter/cadmium/backend/docs/jobs/OPERATIONS.md) | Separate processes, image/preflight, dedicated vhost, migration authorization, drain/recovery, CI wiring and staging gates. |
| [Existing backend setup](/Users/softage/Designer%20Projects/starter/cadmium/backend/README.md) · [HLD](/Users/softage/Designer%20Projects/starter/cadmium/backend/HLD.md) · [LLD](/Users/softage/Designer%20Projects/starter/cadmium/backend/LLD.md) · [Redis lesson](/Users/softage/Designer%20Projects/starter/cadmium/backend/REDIS.md) | Pre-existing FastAPI architecture and optional revision cache; read this jobs tutorial for the later additions. |

This documentation pass changes no application code. Companion guides have independently dated verification sections; an earlier failure is history when superseded by the explicitly identified newer run in §11, not a reason to claim an unexecuted Linux or hosted test passed.

## 4. Follow one real model job through the architecture

```text
Browser → Next same-origin /api relay → FastAPI
   │                                    │ caller JWT
   │ signed TUS originals               ▼
   └─────────────────────────→ Storage  PostgreSQL: job + execute outbox (one commit)
                                           │
                                    separate dispatcher
                                           │ confirm publication, then SQL ack
                                           ▼
                                       RabbitMQ
                                           │ model-processing queue
                                           ▼
                                  Celery model worker
                                  ├─ claim SQL lease
                                  ├─ fetch/validate originals
                                  ├─ sandboxed Node STEP → GLB + PNG
                                  ├─ register outputs, then upload
                                  └─ fenced SQL finish: model/version + job + notify outbox
                                                                                │
                                              dispatcher → notifications queue ─┘
                                                              │
                                                    notification worker
                                                              ▼
                                                   one in-app SQL notice
Browser ← authenticated jobs/inbox reads ← FastAPI ← PostgreSQL
```

1. **Reserve:** the authenticated upload route validates source names/sizes/placements, existing storage usage and optional revision ownership. Server mode accepts STEP/STP only and now rejects DEL, colon and names over 180 UTF-16 code units **before reservation/signing**. Paths are generated by the server, not accepted from client authority hints.
2. **Transfer:** the browser receives only original-source tokens, never permission to upload a trusted server GLB/thumbnail. Single server originals also use the indexed `sources/0.step` convention. TUS uses scoped signatures and bounded chunks; see the frontend guide for its exact origin/header rules.
3. **Accept:** `POST /api/jobs` validates a ≤32 KiB JSON request. For model work it passes a reservation UUID, request UUID and normalized details to caller-scoped `enqueue_model_job`. SQL snapshots the stored manifest; it does not accept arbitrary paths/credentials from a job request. A 202 means **durable acceptance**, not successful conversion or even completed geometric validation.
4. **Publish intent:** a supervised dispatcher claims one event at a time, publishes only its job UUID with the outbox UUID as Celery task ID, waits for a broker confirm, then acknowledges that event's live SQL lease. It publishes at most 20 events per cycle.
5. **Claim work:** the task bridge creates a bounded HTTP context. The runtime checks UUID/kind, then calls `claim_background_job`. Only a successful claim proceeds; running, terminal, too-early or unavailable jobs are no-ops.
6. **Process:** a private attempt directory receives exact-size originals via freshly signed, streamed reads. Their STEP signatures are checked. The converter validates/hashes all inputs, tessellates with OCCT WASM, writes self-contained Meshopt GLB and a real 384×384 triangle-rendered PNG, then validates outputs and unchanged inputs before returning metadata. Embedded STEP units become millimetres; source XYZ placements and one shared display recenter are preserved.
7. **Publish outputs:** register each exact generated key **before** its non-upsert Storage upload. The path includes the worker's lease UUID. Registration alone is not proof of valid/present bytes.
8. **Commit:** `finish_model_job` checks current eligibility again and atomically creates the initial model/version or expected-version revision, finalizes the reservation, retains winning outputs, records success, and inserts notification intent. The runtime never repairs a refused finish with direct table writes.
9. **Notify and read:** the notification task invokes `deliver_job_notification`. SQL permits one terminal-state notice per job for an active owner. The API exposes only minimal owner-scoped projections. The browser displays confirmed stages and links to the model, not privileged input/result/lease metadata.

### Follow a download instead

`enqueue_download_job` authorizes the current model and pins `version_id` at acceptance. An omitted/null version chooses the then-current version; an identical retry reuses that already-pinned choice even if the model advances. The export worker checks the requester, model owner, visibility, blocking and pinned revision again. It either checks the retained object or streams each original into a stored ZIP, signing each source immediately before reading it rather than pre-signing a batch that may expire.

After `finish_download_job`, the job is ready for **24 hours from successful finish**. Clicking **Get download** makes a new API request: owned job → succeeded/download/expiry checks → current model visibility → internal result and pinned revision checks → exact path/filename validation → a fresh **60-second signed URL**. A completed job is not permanent permission. An already issued signed URL can remain valid until its expiry; downloaded bytes cannot be recalled.

### Small HTTP surface, separate long-running processes

| Endpoint | Meaning |
| --- | --- |
| `GET /api/jobs/capabilities` | Read-only flag/config/schema probe; advertises STEP/STP and resumable capability, not end-to-end health. |
| `POST /api/jobs` | Create/reuse one model or model-download job; returns `{job}` with 202. |
| `GET /api/jobs` / `GET /api/jobs/{id}` | Latest 50 owned jobs or one owned job, safe columns only. |
| `POST /api/jobs/{id}/cancel` | Ask SQL to cancel/fence unfinished work; does not reset attempts. |
| `GET /api/jobs/{id}/download` | Freshly authorize and sign a ready, unexpired download. |
| `GET /api/notifications` | Latest 50 owned notices plus the full unread count. |
| `POST /api/notifications/{id}/read` | Idempotently mark the owned notice read. |
| `POST /api/uploads` | Existing reserve/finalize plus server-mode reserve and restricted optional resume. Server reservations cannot use client finalization. |

All except capabilities require the existing authenticated active-user dependency; the shared HTTP boundary still supplies private/no-store responses and hosted gateway protection. Workers/dispatcher use the existing HTTPS Supabase adapter and service role, **not a new ORM/direct production SQL connection**. Direct psycopg is for the guarded local test database. The explicit migration operator has a separate workflow.

## 5. Reliability 1 — durable records and the transactional outbox

### The problem and failure timeline

Suppose the API inserts a job, then sends a RabbitMQ message. It crashes after the insert but before publication. The user sees a job that no consumer will ever learn about. Sending first creates the opposite race: a worker sees a job that never committed.

The implemented solution is a **short SQL transaction** containing both `background_jobs` and `job_outbox`, plus its request-key binding. All commit, or none commit. The API never publishes directly to RabbitMQ. A dispatcher can restart later and find the unsent intention.

| Crash/failure point | Persistent evidence | Recovery |
| --- | --- | --- |
| Before enqueue commit | Neither accepted job nor its execute event exists. | Client can retry the same request. |
| After commit, before publication | Job and unpublished event exist. | Dispatcher claims the event later. |
| Broker confirms, then SQL acknowledgment fails | Message may already be queued; SQL event is still unacknowledged. | After its 60-second event lease expires, republish. **Duplicates are expected.** |
| Result files upload, then worker dies before finish | Pending artifact inventory, but no committed result. | Job lease recovery; old output cleanup after retention. |
| SQL finish commits, then worker dies before consumer ack | Durable success plus notify outbox already exist. | Redelivery cannot claim another execution. |
| Notify publication is acknowledged, but no notification arrives | Terminal job and notify intention still exist. | Recovery can reopen missing-notification intent after two minutes. |

Completion has its own transaction. Model metadata/version, job success, reservation finalization, retained outputs and notification outbox are committed together. A “ready” notice is not queued alongside conversion at the initial click; otherwise a fast notification worker could announce readiness before conversion even begins. Failed/cancelled jobs also get appropriate terminal-notification intent, never a fake success message.

**Code path:** [enqueue API](/Users/softage/Designer%20Projects/starter/cadmium/backend/cadmium_api/features/jobs.py:104) → [SQL enqueue](/Users/softage/Designer%20Projects/starter/cadmium/supabase/migrations/009_background_jobs.sql:150) → [dispatcher](/Users/softage/Designer%20Projects/starter/cadmium/backend/cadmium_api/dispatcher.py:16) → [confirmed publisher](/Users/softage/Designer%20Projects/starter/cadmium/backend/cadmium_api/broker.py:66); [model finish](/Users/softage/Designer%20Projects/starter/cadmium/supabase/migrations/009_background_jobs.sql:402) / [download finish](/Users/softage/Designer%20Projects/starter/cadmium/supabase/migrations/009_background_jobs.sql:504).

**Test evidence:** real SQL tests inject failure at notification-outbox insertion and verify rollback of all earlier model/version/finalization/retention/success effects. Real integration terminates one fixture PostgreSQL connection **after actual confirmed Rabbit publication but before SQL ack**; the event republishes and only one version commits. Offline mocks separately check publish-before-ack ordering; they are not substitutes for that real boundary test.

**Remaining boundary:** SQL and Storage are different systems. PostgreSQL cannot roll back uploaded bytes, nor prove that a registered object is geometrically valid. Runtime validation/upload must finish first, then SQL publishes the reference; orphans are cleaned later. Database/broker backup, hardware durability and restore objectives still depend on the operator. If the dispatcher stays down, durable intent waits; it does not schedule itself.

## 6. Reliability 2 — idempotency, leases and current authorization

### “At least once” must not mean “create another revision”

Consider worker A: it uploads a GLB, commits version 2, then crashes before acknowledging its Rabbit delivery. Rabbit delivers again to worker B. Deduplicating only by Celery task ID is insufficient—Celery does not make arbitrary application effects unique merely because IDs match.

The implementation has distinct identities and checks:

| Identity | Mechanism and effect |
| --- | --- |
| Owner + request key | Unique durable key binding plus normalized-payload comparison. Same request returns the same job; changed details under that key produce `idempotency_conflict`. |
| Model reservation | One model job per reservation. An equivalent retry with a new key binds that **alias** to the existing job; the alias cannot later name unrelated work. |
| Job execution claim | SQL row lock checks status, eligibility and attempts before assigning one fresh lease UUID. Only one concurrent claimant wins; duplicate messages while running/terminal do no work. |
| Attempt output | Model keys are exactly `<owner>/<reservation>/attempts/<lease>/model.glb` and `thumbnail.png`; ZIP keys are `<requester>/jobs/<job>/<lease>/export.zip`. **`attempts` is literal, not the numeric attempt count.** Writes never upsert. |
| Result commit | Requires the same running job/lease, unexpired lease and job deadline, active profiles and live reservation/revision/permission checks. A stale worker cannot publish over a replacement. |
| In-app notification | Unique `notifications.job_id` and terminal-state gating yield one insert, even with concurrent notify deliveries. |

### Why a lease is more than a timeout

A lease is time-limited permission to commit. Worker A holds lease L1, then stalls. After expiry, SQL recovers the job and worker B receives L2. A may later wake up. Its stage, registration, finish and failure RPCs no longer have authority. Its L1 files cannot overwrite B's L2 files because the keys differ. A refused finish is not success, but also must not overwrite B's status with a stale failure.

A repeated finish by the **same successful lease** may read the already-committed outcome; it does not create another revision. Failure/cancellation clear the active lease. No renewal RPC extends it, and progress updates do not secretly renew it.

Two revision jobs prepared from version 1 can both legitimately do expensive conversion. At finish, the model row is locked and compared with each reservation's stored expected version. One creates v2; the other fails with `revision_conflict`, rather than silently creating v3 from stale intent. This prevents duplicate **committed effects**, not all duplicate computation/storage requests.

Enqueue's per-owner advisory lock also serializes requests before a row exists. It makes the **four unfinished jobs across both kinds** and **20 accepted distinct request keys per rolling hour, including aliases** limits meaningful under concurrency. Repeating an already-bound identical key does not consume another key. The existing upload-reservation quota is separate. Storage usage checks use actual current bytes, including pending originals, but **are not atomic cross-system byte reservations**; concurrent transfers can race an account allowance.

### Authorization is checked at the relevant time

Caller-scoped RPCs use the caller JWT/`auth.uid()`, not an owner chosen in a body. RLS protects owned jobs/notices; explicit column grants and API projection exclude internal input/result/lease data from normal polling. Caller enqueue/cancel RPCs themselves return a full **owned** row internally, so projection is not a claim that direct RPC callers can never see their own metadata. Service-only transition functions remain privileged even if someone knows a lease UUID.

Workers recheck current requester/model-owner profiles, model visibility, bidirectional blocking and pinned version. SQL rechecks before finish, and the result API reauthorizes before signing. A service-role credential bypasses normal RLS: operator credential custody, narrow process environments and trusted-worker code are essential. RLS cannot rescue a compromised privileged key.

**Code path:** [claim](/Users/softage/Designer%20Projects/starter/cadmium/supabase/migrations/009_background_jobs.sql:345), [runtime execution](/Users/softage/Designer%20Projects/starter/cadmium/backend/cadmium_api/job_runtime.py:248), [immutable upload](/Users/softage/Designer%20Projects/starter/cadmium/backend/cadmium_api/job_runtime.py:128), [result access](/Users/softage/Designer%20Projects/starter/cadmium/backend/cadmium_api/features/jobs.py:155), [notification insertion](/Users/softage/Designer%20Projects/starter/cadmium/supabase/migrations/009_background_jobs.sql:653).

**Test evidence:** real SQL races duplicate enqueues, claims, quota admission, revision commits and notification delivery; tests assert alias permanence, denied cross-owner access, actual column/function privileges and stale fences. Integration replays real task messages, cancels or expires a lease after real uploads but before finish, and verifies pinned v1 downloads after a real v2 conversion. It also verifies that newly revoked access prevents another signed link.

**Remaining boundary:** this is not exactly-once execution, email-provider exactly-once delivery, or instant revocation of an already issued 60-second URL. Request/job/outbox histories are not automatically pruned here; any future retention policy must preserve the promised idempotency horizon.

## 7. Reliability 3 — bounded retries, not endless expensive work

### The problem and the counters that must stay separate

A short Storage outage can resolve on retry. A malformed STEP or exhausted geometry budget generally cannot. Blind retries amplify cost and block healthy work. Conversely, treating every network error as permanent discards recoverable work.

The [failure classifier](/Users/softage/Designer%20Projects/starter/cadmium/backend/cadmium_api/job_runtime.py:228) stores safe categories, never raw filenames, URLs, provider bodies or exception messages. Explicit file/conversion/resource/permission/revision problems are permanent by policy. Transport timeouts and eligible dependency responses can be transient. Unknown exceptions become permanent `internal_error`. The converter's own errors are nonretryable by default, including missing isolation infrastructure; operator repair is not a reason to run unsandboxed.

| Mechanism | Implemented limit / meaning |
| --- | --- |
| **Actual model/download attempts** | Maximum **3** successful SQL claims. Delivery without a claim does not increment this. |
| Retry delay | After attempt 1: **10 seconds**; after attempt 2: **60 seconds**, only if marked retryable and enough deadline remains. |
| Absolute unfinished-job lifetime | **24 hours from job creation**; no new claim/valid finish after it. Recovery records `queue_expired`. |
| Original reservation eligibility | Separately **24 hours from reservation creation**; an old reservation can expire before its younger job. |
| Runtime work block | **600 seconds (10 minutes)** via `asyncio.timeout`, around local preparation/processing. Not a preemptive CPU/RSS limit. |
| Celery prefork timers | Soft **660 seconds (11 minutes)**; hard **720 seconds (12 minutes)**. |
| SQL worker lease | **900 seconds (15 minutes)**, no renewal; leaves grace beyond the hard task limit. |
| Converter subprocess | Default **180 seconds**, configurable only **1–300**; its own CPU/wall/process-group limits sit inside the wider job budget. |
| Outbox lease / cleanup claim | **60 seconds**, separate from the worker lease. |
| Broker delivery limit | **5** for the configured quorum work queues before dead-letter handling; not the SQL three-attempt budget. |

An example: attempt 1 gets a temporary Storage 503 → SQL sets `retrying` and `available_at = now + 10 seconds`, creating execute generation 1 → a later claim increments attempts to 2. Another transient failure schedules 60 seconds. Attempt 3 fails terminally. If the next delay would cross the job's 24-hour deadline, it fails earlier. Permanent invalid CAD fails on its first actual attempt.

The dispatcher uses **database `available_at`**, not Celery ETA/countdown tasks or `self.retry()`, as the business retry clock. A killed worker cannot report failure; periodic SQL recovery sees the expired lease and applies the same attempt/deadline policy. Consumer late ack and `task_reject_on_worker_lost` help transport recovery, but SQL remains authoritative.

### What is intentionally *not* limited to three tries

Publishing durable outbox intent, delivering an absent notice and deleting an orphan after a storage outage can need retries for an arbitrarily long outage. Their attempts are **not globally capped at three**. The dispatcher does bounded work per cycle (20 one-at-a-time publications, 10 generated-artifact cleanup claims; SQL recovery has bounded batches), waits about five seconds after a healthy cycle, and backs off to at most 60 seconds after failures. This bounds a cycle and retry rate, not total lifetime attempts. Individual provider/broker operations also have timeouts; it is not a strict single five-second cycle deadline.

Recovery reopens confirmed execute intent after **two minutes** when the matching-generation job is still due/unclaimed; it reopens notify intent when an active owner's terminal job still lacks a notice. A genuine queue backlog can look exactly like a lost message at that threshold. That can produce **harmless-to-business-state duplicate deliveries**, though they still consume broker capacity. Monitor backlog age and capacity; do not claim the heuristic proves a message was lost or guarantees two-minute completion.

**Code path:** [failure transition](/Users/softage/Designer%20Projects/starter/cadmium/supabase/migrations/009_background_jobs.sql:575), [recovery](/Users/softage/Designer%20Projects/starter/cadmium/supabase/migrations/009_background_jobs.sql:683), [dispatcher loop](/Users/softage/Designer%20Projects/starter/cadmium/backend/cadmium_api/dispatcher.py:30), [broker configuration](/Users/softage/Designer%20Projects/starter/cadmium/backend/cadmium_api/broker.py:35).

**Test evidence:** SQL tests check 10/60-second eligibility, three actual attempts, deadline refusal, stale failure no-ops and lost-message replay. Integration causes a real SQL connection loss during progress, waits the real ten-second delay and observes attempt two succeed. Forged STEP tests fail permanently without a retry generation. Offline tests exercise failure classification, bounded dispatch and cleanup ordering.

**Remaining boundary:** infrastructure retries need supervision and alerts. The API has no “reset attempts” or terminal-job retry endpoint. Changing counters or blindly redriving dead letters breaks the intended protocol. A permanently stuck dispatcher/broker is an operator incident, not a UI “retry until success” feature.

## 8. Reliability 4 — isolate the untrusted CAD parser

### The threat and the trust split

A STEP file is untrusted parser input. A parser bug, huge expansion or malicious reference could exhaust resources or expose files. Python validation and WASM alone are **not a complete security boundary**. Database isolation protects rows, not the parser process.

The trusted Python worker holds service credentials and performs download/upload/RPC operations. The untrusted-input Node converter receives a fresh private work directory and **no parent cloud/broker secrets**. It cannot request arbitrary paths/URLs from a job message. All input files and the manifest are regular, single-link, bounded files; symlinks/hardlinks/extra inventory are rejected. The adapter hashes **the manifest and every source**, then requires those hashes unchanged at finish—not merely the first source's hash.

### Actual Linux recipe, not an invented sandbox flag

The adapter builds a Bubblewrap command with `--die-with-parent`, `--unshare-user`, `--unshare-ipc`, `--unshare-pid`, `--unshare-net`, `--unshare-uts`, `--unshare-cgroup`, `--disable-userns`, `--cap-drop ALL` and `--clearenv`. Bubblewrap creates the mount namespace; there is no whole-host-root bind. It binds only validated Node, trusted converter code and required system-library locations read-only, private dev/proc/tmp, and the one writable work directory. Manifest/source files are overmounted read-only. It does **not** mount all of the host, home, application source, `.env` files or service sockets.

Only fixed PATH/locale/timezone/HOME/TMPDIR values enter the child. `close_fds=True` closes inherited file descriptors, stdin is disabled, and a new process group permits group termination/reaping on timeout, cancellation, bad protocol or callback failure. A trusted stdlib-only bootstrap applies CPU/file-size/descriptor/core limits before exec; it avoids a thread-unsafe `preexec_fn`. No shell command is assembled from filenames. Missing or denied isolation fails closed; no unsafe environment flag bypasses it.

### Layered bounds and their limits

- **Input:** 1–32 STEP/STP sources, 100 MiB aggregate; exact sizes/signatures/manifest shape and source placement limits.
- **Output:** validated self-contained GLB ≤100 MiB, PNG ≤2 MiB, bounded result JSON; no external URIs or unexpected artifact files. Geometry/hierarchy/raster budgets reject excessive work rather than silently truncate the model or substitute a thumbnail icon.
- **CPU/time/files:** converter wall deadline and CPU soft/hard limits; 100 MiB per-file output limit; 64 descriptors; no core dumps; bounded stdout/stderr and recognized stage/error vocabulary only.
- **JS/WASM:** 512 MiB V8 old-space limit and 16,384 WASM pages (1 GiB **per memory**). Neither is a total RSS cap; buffers/native runtime/Python/tmpfs memory still count elsewhere.
- **Outer deployment:** the model container definition specifies a **2 GiB total memory cap**, one CPU, bounded PIDs and **384 MiB scratch tmpfs**, non-root/read-only/no-new-privileges/capability-drop controls. These are **defined, not executed/qualified** on the current host because no Docker engine is available.
- **Worker recycling:** one execution slot/prefetch multiplier one, recycle after 20 tasks and a 1,500,000-KiB post-task memory threshold. Recycling is not live memory enforcement and does not replace the cgroup.

**Code path:** [sandbox construction and process limits](/Users/softage/Designer%20Projects/starter/cadmium/backend/cadmium_api/job_conversion.py:161), [worker private scratch and execution](/Users/softage/Designer%20Projects/starter/cadmium/backend/cadmium_api/job_runtime.py:58); full bounds and line explanations are in the [converter guide](/Users/softage/Designer%20Projects/starter/cadmium/backend/docs/jobs/CONVERSION.md).

**Test evidence:** 32 Node cases inspect real OCCT conversion, decoded geometry and real PNG pixels. 81 Python converter cases include native macOS conversion and probes that actually deny outside reads/writes, source mutation and connection to a listening host socket. Process-group timeout/cancellation and stripped environment/closed-FD limits are also tested. Linux command construction/fail-closed cases are tested; this is **not native Linux isolation evidence**.

**Remaining boundary:** qualify the actual Linux image under its host seccomp/LSM/user-namespace rules, including cgroup enforcement, OOM and maximum-input stress. Do not resolve a denied namespace by privileged mode, host-root mounts, unconfined security or disabling the sandbox. WASM/OS sandboxes are not proof against kernel exploits, nor is structural GLB validation an independent full CAD correctness/security certification. macOS development uses its actual `sandbox-exec` profile and has different descendant/host-death boundaries.

### Why the task-registration fix matters

A factory-local decorated function may appear registered in the initial process but be missing when a Mac prefork child starts by importing modules. The actual integration regression exposed `celery.exceptions.NotRegistered`. [Top-level shared tasks](/Users/softage/Designer%20Projects/starter/cadmium/backend/cadmium_api/tasks.py) now define all three names in an importable module; the [Celery factory](/Users/softage/Designer%20Projects/starter/cadmium/backend/cadmium_api/broker.py:35) includes and imports it, and the [worker entry](/Users/softage/Designer%20Projects/starter/cadmium/backend/cadmium_api/worker.py) creates the app. The separate-process native prefork regression now passes in the newer 80-case run. This is a structural app fix, **not a monkeypatch to installed Celery** and not a Linux-pool qualification claim.

## 9. Reliability 5 — honest progress and cancellation

### The problem

A spinning bar labelled “95% complete” implies measured remaining work. A parser generally cannot know how long the next CAD face will take. Likewise, sending all bytes is not proof that Storage accepted them, and a ready ZIP is not proof that the user's browser saved it.

The UI therefore separates:

| Evidence | Honest label / behavior |
| --- | --- |
| TUS byte callbacks | Bytes sent / total original bytes, with a clamped, floored percentage. At 100%, Storage/job acknowledgment can still be pending. Resume reconciliation may correct the count. |
| Storage success for every source | Originals transferred; wait for job acceptance. |
| API 202 with job ID | Job acknowledged; processing no longer needs this page. |
| `queued`, `running`, `retrying` state | Server-confirmed lifecycle plus attempts/max attempts, not a fabricated ETA. |
| Running model stages | `validating → converting → thumbnail → publishing`. |
| Running download stages | `validating → packaging → publishing`; direct existing files can skip packaging. |
| SQL `succeeded` | Display **Ready**. A stage alone cannot manufacture success. |
| Failed, cancelled, expired | Display the authoritative terminal state, not a stale “publishing” stage. |
| Ready download action | **Get download**, followed by fresh authorization; never “saved successfully” merely from job completion. |

The stage RPC checks the current lease and rejects invalid/backwards stages within an attempt; a retry starts validating again. The converter emits only `converting` then `thumbnail`, once each. Progress callbacks and publication boundaries check the SQL fence. Polling can miss brief stages and is not an append-only stage history.

### Cancellation timeline

1. A user requests cancellation while the worker is converting.
2. SQL locks the job, sets `cancelled`, clears the lease and inserts terminal-notification intent.
3. The worker's next stage/registration/finish check is rejected; it must not publish a result.
4. Process deadlines and normal cleanup still bound the remaining work.

**There is no promise of an instant physical kill on the cancel click.** The parser may be between stage callbacks. SQL fencing prevents a cancelled attempt becoming the current result; it does not itself signal a running OS process. Cancellation after a completed result returns the existing terminal state rather than undoing success.

The frontend pauses reads while hidden, aborts obsolete reads on account/path changes, retains last confirmed data on temporary read failures and says the connection failure does **not** prove the job failed. Job reads use six-second intervals after completion of the previous read; notifications use 15 seconds. Transient read backoff caps at 60 seconds and stops after five failures until manual refresh. Terminal details stop polling. User request resends preserve the same serialized request/key; they are not new worker attempts.

**Code path:** [stage fence](/Users/softage/Designer%20Projects/starter/cadmium/backend/cadmium_api/job_runtime.py:86), [SQL stage progression](/Users/softage/Designer%20Projects/starter/cadmium/supabase/migrations/009_background_jobs.sql:361), [cancel](/Users/softage/Designer%20Projects/starter/cadmium/supabase/migrations/009_background_jobs.sql:613), [frontend contract](/Users/softage/Designer%20Projects/starter/cadmium/backend/docs/jobs/FRONTEND.md).

**Test evidence:** SQL denies backward/forged stages and stale progress/finish. Real integration cancels after uploaded outputs and observes no committed model. Frontend unit/browser fixtures check no worker percentage, confirmation-first cancellation, byte-only transfer, hidden-tab polling, retained state on errors, retry exhaustion and explicit download clicks.

**Remaining boundary:** frontend fixtures are not real hosted auth/TUS/CORS or physical-phone performance tests. An in-app notification remains available when the user returns; it cannot alert a closed browser by itself. A prior “ready” notice may link to a now-expired job; the detail response is authoritative.

## 10. Reliability 6 — cleanup without deleting useful work

### The orphan problem

Database rows and object bytes cannot be committed atomically together. A worker can upload two files and crash before the database references either. Conversely, cleanup that deletes every “old-looking” prefix can erase a slow active attempt or a historical revision.

The protocol is **register pending → write bytes → finish/retain**, never write first and hope to discover the object later. Pending registration reserves an exact lease-specific key before any upload. A crash before writing leaves an inventory entry for an absent object; deleting an absent object can be retried idempotently. A crash after writing leaves a known orphan, not an invisible one.

### Three separate cleanup owners

| Data | Owner and safe eligibility |
| --- | --- |
| Generated attempt GLB/PNG and generated ZIP | Dispatcher plus `job_artifacts` RPCs. Pending artifacts expire after **24 hours**; a successful ZIP's expiry is reset to its **24-hour ready lifetime**. Winning model outputs become retained and are never selected by generated-job cleanup. |
| Abandoned originals/reservations; deleted model/account retained assets | Existing protected maintenance workflow. Abandoned-original sweep uses **48-hour grace** versus 24-hour reservation eligibility. Existing schedule is **08:50 IST** (`03:20 UTC`); this feature adds no second legacy scheduler/beat. Schedule configuration is not evidence it ran in production. |
| Local temporary files | Attempt context cleanup normally, conservative stale-directory reaping on a later worker invocation, and the deployment's bounded scratch filesystem. |

### What the generated-artifact claimant actually checks

Under consistent **job-before-artifact** locks, it requires expired pending inventory or an expired deleting claim; skips a live matching attempt and a still-succeeded download's result; excludes retained/deleted states; and checks references in **all current models and all retained historical revisions, including every source path**. A timestamp alone is never permission to delete. An old L1 orphan may be removed while L2 runs because the exact immutable paths differ.

It marks eligible inventory `deleting` with a 60-second cleanup lease. Python validates the returned UUID/owner path, removes that exact Storage object, then calls `ack_job_cleanup`. Delete failure means no successful acknowledgment. If delete succeeds but ack is lost, repeat deletion targets the same immutable key. That key cannot be re-registered/promoted after deletion is claimed, so a stale cleaner cannot delete a replacement object at the same key. Ack defensively rechecks references too.

A ready archive is not physically deleted merely because its expiry timestamp passed: recovery first changes its job to `expired`; the result API independently checks the clock and denies expired access. Direct retained GLB/original downloads create no new artifact to delete. Model/account deletion retains pending orphan inventory even if the job disappears; existing legacy maintenance owns retained-asset deletion, not the generated-artifact cleaner.

Legacy maintenance remains bounded and reference-aware; it is not replaced with arbitrary bucket-prefix deletion. Its 48-hour sweep is later than valid reservation finalization, and it protects committed model/version references. It is a separate multi-request workflow, not a new atomic SQL/Storage transaction or a new jobs-table lease checker. Do not remove its schedule just because the dispatcher exists.

### Local scratch, including hard crashes

The runtime uses a private worker-owned root with no group/other permission bits and a unique `job-<job UUID>-<lease UUID>-<random suffix>` directory per claimed attempt. `TemporaryDirectory` removes normal success/error/stale-attempt work on scope exit. Stream responses close in `finally`; the converter supervisor kills/reaps its process group in its cleanup paths.

SIGKILL/power loss can bypass Python finalizers. The next actual worker invocation considers at most the first **200 root entries**, accepts only the strict private directory naming pattern, rejects symlinks/non-directories/wrong owners, requires age **at least 30 minutes**, and queries the job's current lease before removal. It does not run a generic glob-and-recursive-delete on arbitrary paths. The current implementation materializes the root listing before slicing to 200; that is a bounded candidate/deletion pass, **not a proof of constant-memory directory enumeration**. There is no independent local reaper daemon: scratch may remain until another invocation or container teardown. Outer temporary-storage bounds remain necessary; the configured container tmpfs has not yet been runtime-qualified.

**Code path:** [registration/upload](/Users/softage/Designer%20Projects/starter/cadmium/backend/cadmium_api/job_runtime.py:128), [SQL reference-aware cleanup](/Users/softage/Designer%20Projects/starter/cadmium/supabase/migrations/009_background_jobs.sql:733), [physical cleanup/ack](/Users/softage/Designer%20Projects/starter/cadmium/backend/cadmium_api/job_runtime.py:278), [local reaper](/Users/softage/Designer%20Projects/starter/cadmium/backend/cadmium_api/job_runtime.py:69), [existing reservation sweep](/Users/softage/Designer%20Projects/starter/cadmium/backend/cadmium_api/features/operations.py:191).

**Test evidence:** SQL tests protect live/retained/current/historical/secondary-source paths, skip locked work, reclaim expired cleanup claims and retain account-deleted orphan inventory. Integration deletes actual emulated-Storage orphan bytes after cancellation/stale attempts while preserving winning outputs. Offline runtime tests verify registration-before-write, no upsert, exact delete-before-ack ordering, rejection of foreign paths and normal work-directory cleanup. These are not a claim that every host-crash/reaper interleaving or real object-store retention policy was exercised.

**Remaining boundary:** a compromised service credential or an unbounded rogue uploader outside the protocol can violate these assumptions. SQL fencing cannot physically stop such a process; qualified worker hard limits and operator security matter. Cleanup failures may retry indefinitely with bounded cycles/backoff and require monitoring, not silent success reporting.

## 11. Verification: implemented, locally proved, still gated

Counts below are **separate runs with overlapping coverage; do not add them into a unique test total**. They are local evidence, not production activation. The newer parent integration run supersedes the earlier Mac prefork failure recorded during discovery.

| Evidence | Observed result and boundary |
| --- | --- |
| Parent full Python offline run, current fixes | **415 passed, 59 skipped**, one existing httpx TestClient deprecation warning. Skips: **48 database + 10 integration + 1 Redis**, because service opt-in variables were not set. Skips are not passes. |
| Documentation-pass offline regression recheck, **14:01 IST** | **330 passed**, no failures/skips/xfails, one same warning: **282 new API/runtime cases + 7 unchanged lifecycle + 41 selected converter boundary cases**. No real provider/broker was used. Exact command and fixed-bug proof: [API/runtime report](/Users/softage/Designer%20Projects/starter/cadmium/backend/docs/jobs/TESTS-API.md). |
| Parent real local combined run after importable-task fix | **80 passed, no failures/skips: 61 SQL + 19 integration/safety cases**, in 154.14 seconds. Real PostgreSQL **16.2**, RabbitMQ **4.2.9**, Celery **5.7.0**, separate worker processes, real STEP/native Mac sandbox, including the explicit prefork regression. Auth/REST/Storage remain a labelled local HTTP emulation, not hosted Supabase. Business scenarios on Mac use separate solo workers plus the explicit prefork case; not every scenario was rerun under prefork. |
| Newer verification-wiring full local run | **473 passed, 1 Redis opt-in skip, 1 same warning in 159.92 seconds**, using the guarded temporary-database runner's `--all-tests` mode. One pytest invocation included SQL, real RabbitMQ/Celery and native prefork. The runner reported its PostgreSQL cluster stopped/removed; the shared broker was left untouched. See the updated [integration evidence](/Users/softage/Designer%20Projects/starter/cadmium/backend/docs/jobs/INTEGRATION.md). This supersedes neither hosted nor Linux acceptance. |
| Converter-owner runs | **32 Node + 81 Python passed**; actual STEP/GLB/PNG, native Mac file/network-denial probes and resource/protocol tests. This is not Linux container proof. |
| Frontend-owner runs | **100 unit + 38 desktop/mobile-emulated Chromium fixture cases passed**. These use dummy auth/API/TUS fixtures, not real hosted services. |
| Newer isolated compiled-browser rerun | The verification-wiring agent subsequently reported **38 passed, zero skipped/failed/flaky, in 85.32 seconds**, against an isolated production build, plus **10 separate stub-harness lifecycle/cleanup checks**. This resolves the earlier pending compiled run; it does not turn fixture auth/TUS into hosted compatibility or phone performance evidence. See the [frontend verification guide](/Users/softage/Designer%20Projects/starter/cadmium/backend/docs/jobs/FRONTEND.md). |
| Parent Next production build | Passed, including new jobs routes. A successful build is not browser acceptance or hosted deployment. |
| Final parent legacy browser / relay / frontend reruns | **17 unchanged legacy browser cases + 10 actual Next-to-FastAPI smoke checks + 100 frontend unit tests passed; strict TypeScript passed.** The first legacy run's dummy-auth configuration caused one expected-message mismatch; a credential-free rebuild passed the whole unchanged suite. Details and preserved reports are in the [final ledger](/Users/softage/Designer%20Projects/starter/cadmium/backend/docs/jobs/VERIFIED.md). |
| CI/workers/production | Configuration authored locally; **not pushed or remotely executed**, no Docker engine/image execution, no production activation. |

Two discovered bugs are resolved in current source and local evidence: **JOBS-API-001** (server upload filenames now match converter restrictions; the three strict xfails were removed) and **spawn/prefork task registration** (top-level importable shared tasks). Their historical failing runs must not be relabelled as successful runs; the newer passing runs are the proof.

### What must still happen before enabling the feature

1. Qualify a supported Linux host and actual worker image: non-root/read-only security, real Bubblewrap namespaces/mount policy, cgroup memory/CPU/PID/scratch enforcement, prefork execution, forced-loss/OOM/timeout recovery and bounded large-input testing.
2. Obtain separate authorization for migration 009 and staging access. Use the checksum/target/permission-guarded migration workflow, backups and preservation checks. No remote migration was performed by this documentation task.
3. Test actual hosted Supabase Auth/PostgREST/Storage and signed TUS **POST/PATCH/HEAD/OPTIONS/CORS**, real sessions/relay, token expiry and in-tab interruption/resume. Local emulation does not prove hosted compatibility.
4. Complete real phone/Safari/performance and hosted-browser acceptance. The newer compiled fixture run passed, but desktop/mobile emulation and software-GPU screenshots are not physical-device performance measurements.
5. Qualify durable broker restart/failover, worker/dispatcher supervision, backup/restore and capacity. A single-node local quorum broker is not production HA.
6. Review monitoring/alerts and separately authorize any deployment/production enablement. Keep the API's `CADMIUM_JOBS_ENABLED=false` until those gates pass. Worker settings can be enabled in an isolated test environment without enabling the API's production admission flag.

### Startup and observability, without false health claims

Use the [operations startup/runbook](/Users/softage/Designer%20Projects/starter/cadmium/backend/docs/jobs/OPERATIONS.md), not the toy addition commands, for real configuration. The intended roles are a model consumer, export consumer, notification consumer and dispatcher, each long-running and separately supervised. None runs inside Vercel functions. The existing API/frontend still need their own setup.

The app uses a durable direct tasks exchange, three durable quorum work queues and a separate fanout/quorum dead-letter queue, excluded from normal task consumers. **Celery 5.7 also automatically created 28 `celery_delayed_0` … `celery_delayed_27` housekeeping queues** in the actual local broker, despite this app using SQL `available_at` rather than ETA tasks. A queue prefix is therefore not complete topology isolation: use a **dedicated vhost**, allow/review framework housekeeping there, and requalify on upgrades. Do not monkeypatch installed Celery or delete framework queues behind live workers to make an inventory look smaller.

`/healthz` is HTTP liveness; `/readyz` probes API configuration/a Supabase read; capabilities probes flag/config/schema. A broker ping or an empty queue likewise does not prove conversion, publication, notifications or cleanup are healthy. Remote Celery control is disabled; do not treat an unavailable `inspect ping` as an implemented health API.

Useful **proposed operator observations**, not a delivered dashboard/exporter, are oldest due outbox age, queued/retrying age by kind, expected consumers, ready/unacknowledged broker depth, expired leases, retry/error codes, missing terminal notices, dead letters, pending/deleting artifact age, scratch/OOM pressure and the last successful legacy maintenance cycle. Monitor identifiers/counts/safe categories; do not publish secrets, raw provider errors, signed URLs or customer CAD names. The [operations guide](/Users/softage/Designer%20Projects/starter/cadmium/backend/docs/jobs/OPERATIONS.md) distinguishes defined configuration, executed checks and remaining operating work.

## 12. The mental model to keep

**RabbitMQ delivers an invitation to try work. Celery runs the function. PostgreSQL decides whether this caller/attempt may act and whether the business result committed. Storage holds bytes. The sandbox confines untrusted conversion. The UI reports only the evidence it has.**

That separation is why a duplicate message, an interrupted browser, a stale worker or a lost acknowledgment can be recoverable without pretending that every operation happens exactly once—or that local implementation is already a production release.

# Offline jobs API, runtime, broker and dispatcher tests

## Scope and result

Implemented only [test_jobs_api.py](/Users/softage/Designer%20Projects/starter/cadmium/backend/tests/test_jobs_api.py), [test_jobs_runtime.py](/Users/softage/Designer%20Projects/starter/cadmium/backend/tests/test_jobs_runtime.py), and this report. Parent application sources, SQL, converter sources/tests, the integration agent's files, dependency manifests, environment files and deployment settings were not edited. No database, Storage, RabbitMQ, Redis, production environment, remote write, deployment or commit was used.

Initial test-author execution was on **30 November 2026, 12:48 IST** in the existing locked Python 3.11 environment: pytest **9.2.0**, Celery **5.7.0**, psycopg **3.3.9**, httpx **0.28.1**, FastAPI **0.165.0**. The documentation-pass proof below reran that installed environment after the parent fix, without installing packages, loading dotenv files or updating the lock.

**Current combined verification, 30 November 2026, 14:01 IST: 330 passed, 1 warning in 2.57 seconds; zero failures, skips or xfails.** The parent added the server-only filename guard and removed JOBS-API-001's strict xfail marker. All three filename regressions now pass normally. The earlier **327 passed, 3 xfailed in 2.69 seconds** is preserved as pre-fix history, not relabelled as a successful run. The warning remains FastAPI/Starlette's existing httpx TestClient deprecation; dependencies were not changed to suppress it.

Historical discovery: the first, smaller implementation run passed 261 cases. A separate unpaired-Unicode probe passed all three cases: title, description and tags already rejected lone surrogates safely. Before its expected-failure marker, the filename-policy probe executed **3 failed, 174 deselected**, each at `assert 200 == 400`. Those were real pre-fix failures, distinct from the passing Unicode probe and the current passing regression.

### Executed combined command

Working directory: [backend](/Users/softage/Designer%20Projects/starter/cadmium/backend).

```sh
env -i PATH=/usr/local/bin:/usr/bin:/bin PYTHONDONTWRITEBYTECODE=1 PYTEST_DISABLE_PLUGIN_AUTOLOAD=1 \
  '/Users/softage/Designer Projects/starter/cadmium/backend/.venv/bin/python' -m pytest -p no:cacheprovider -q \
  tests/test_jobs_api.py \
  tests/test_jobs_runtime.py \
  tests/test_model_lifecycle.py \
  tests/test_job_conversion.py::test_manifest_filename_is_canonical \
  tests/test_job_conversion.py::test_manifest_rejects_extras_and_nonfinite_or_unsupported_values \
  tests/test_job_conversion.py::test_manifest_count_total_unknown_keys_and_duplicate_json_keys \
  tests/test_job_conversion.py::test_input_paths_are_private_regular_and_exact \
  tests/test_job_conversion.py::test_missing_sandbox_is_fail_closed_even_with_unsafe_test_environment \
  tests/test_job_conversion.py::test_supervisor_strips_secrets_closes_fds_disables_stdin_and_sets_limits \
  tests/test_job_conversion.py::test_supervisor_only_accepts_safe_bounded_stage_protocol
```

The two new modules now contribute **282 passing cases with no expected-failure marker**. The unchanged lifecycle module contributes seven passing cases, and the explicitly selected converter tests contribute 41. The converter subset exercises canonical/private local files, manifest bounds, fail-closed sandbox setup, minimal child environment, closed descriptors/stdin, resource limits and sanitized subprocess protocol. It does not run native-network isolation probes or actual CAD conversion. The command clears inherited configuration, uses the existing virtualenv directly, disables plugin auto-discovery/bytecode/pytest cache writes, and relies on the tests' fail-fast socket guards; no package resolver or real service is invoked.

**Current isolated rerun at 14:11 IST:** the same cleared-environment/interpreter command with only the two new modules produced **282 passed, 1 warning in 2.06 seconds**, with no failures, skips or xfails. The old 12:53 IST isolated run had **279 passed, 3 xfailed in 2.17 seconds**; that is pre-fix evidence only. These overlapping runs must not be added into a unique test total.

## Isolation and evidence boundaries

- HTTP tests reuse the existing lifecycle `app()` / `httpx.MockTransport` helper, with synthetic users, keys and the `.test` origin. The active-profile tests construct their own equally mocked app because the shared helper always supplies an active profile. Every HTTP interaction stays inside TestClient/MockTransport.
- Autouse fixtures fail on DNS resolution and socket connection attempts, including `connect_ex`. A test cannot silently fall through to a real Supabase or AMQP service. The runtime fixture also forbids invoking the real converter unless a test explicitly replaces it with a tiny stub.
- Runtime work directories live only under pytest's temporary directory through a temporary `CADMIUM_JOB_TMPDIR` override. Real local file I/O and ZIP writing are exercised; successful, failed and fenced jobs must remove their per-attempt directories. A stub converter emits small fixture bytes, not verified CAD output.
- `MemoryProvider` is deliberately a small protocol fake: it records filters, stages, claims, lease arguments, registrations, streams and uploads. `OutboxStore` models claim/ack bookkeeping with explicitly simulated lease expiry; `CleanupStore` records deletion/ack order. They are not alternative database implementations.
- Owner filtering, safe column selection, caller JWTs, RPC arguments and call ordering are verified at the application boundary. PostgreSQL RLS, quota concurrency, row locks, transactional cancellation, reservation races and real lease expiry require the independently owned database/integration suites.
- Celery/Kombu configuration is instantiated locally. Broker publication calls use mocks. The tests prove JSON-only configuration, routing, acknowledgement flags, publisher-confirm options and sanitized message arguments, not real RabbitMQ persistence, confirms, worker death or redelivery timing.
- The post-publish crash scenario actually calls `execute_job` twice with the same job/event identity. The fake's second SQL claim is rejected; the real runtime therefore performs the pinned-file work once. This is application duplicate-handling evidence, not distributed exactly-once execution.
- No production data was loaded. `RAW`, synthetic tokens and synthetic keys are deliberate leakage canaries. Logs and error bodies are checked for those canaries, not for undisclosed real secrets.

## Parent bug: JOBS-API-001

**Status: fixed in parent source; independently reverified offline.** Server-mode reservation now applies the converter's DEL/colon/180-UTF-16-unit restrictions before any storage-usage/reservation/signing call. The parent replaced the strict xfail with a regression comment; this documentation task changed no source or assertion. Legacy client-conversion filename policy is unchanged.

| Reproduction ID | Exact Python filename expression | Before fix | Current reserve result | Converter manifest result |
| --- | --- | --- | --- | --- |
| `del-control` | `"gear\x7f.step"` | HTTP 200 and source token | HTTP 400; no business/storage calls | `ConversionError("invalid_file")` |
| `colon` | `"gear:part.step"` | HTTP 200 and source token | HTTP 400; no business/storage calls | `ConversionError("invalid_file")` |
| `utf16-limit` | `"\U0001f600" * 90 + ".step"` | HTTP 200 and source token | HTTP 400; no business/storage calls | `ConversionError("invalid_file")` |

Each request is `POST /api/uploads` as the active fixture owner, with JSON `{"action":"reserve","processing":"server","files":[{"name":<filename>,"size":21}]}`. The regression retains its old zero-usage/reservation/manifest/token fake so an accidental return to the unsafe acceptance path is detectable. **Current success requires that none of those business calls occur.** The same name is separately passed to the real pure converter manifest validator with a canonical `source-0.step` local filename, STEP format, size 21, millimetres and zero placement; it must still reject the incompatible name. No converter process or real upload is used for this proof.

Fix location: [server-only guard](/Users/softage/Designer%20Projects/starter/cadmium/backend/cadmium_api/features/uploads.py:79), alongside unchanged [shared source-name validation](/Users/softage/Designer%20Projects/starter/cadmium/backend/cadmium_api/validation.py:112) and [converter manifest policy](/Users/softage/Designer%20Projects/starter/cadmium/backend/cadmium_api/job_conversion.py:91). The shared validator checks Python character count and rejects C0 controls, surrogates and path separators. The new server guard additionally rejects DEL and colon and checks `len(name.encode("utf-16-le")) // 2 > 180`. The emoji case is 95 Python characters but 185 UTF-16 code units. The fixed mismatch concerned validation/UX and unnecessary uploads; the original repro did **not** establish privilege escalation or unsafe conversion.

Implemented policy is rejection, not silent filename canonicalization. Keep the three regression assertions: safe HTTP 400, zero business/storage calls and matching pure converter rejection. SQL concurrency/real broker behavior remains outside this offline proof. The [backend line reference](/Users/softage/Designer%20Projects/starter/cadmium/backend/docs/jobs/BACKEND-LINES.md#7-jobs-only-changes-in-existing-uploads) explains each added guard line.

Focused rerun command (no `--runxfail` is needed because no xfail marker remains):

```sh
env -i PATH=/usr/local/bin:/usr/bin:/bin PYTHONDONTWRITEBYTECODE=1 PYTEST_DISABLE_PLUGIN_AUTOLOAD=1 \
  '/Users/softage/Designer Projects/starter/cadmium/backend/.venv/bin/python' -m pytest -p no:cacheprovider -q \
  tests/test_jobs_api.py -k converter_incompatible --tb=short
```

Historical negative proof: `--runxfail` at **12:54 IST** reported **3 failed, 174 deselected, 1 warning in 0.34 seconds**, each HTTP 200 rather than 400. Current positive proof is the normal-marker-free **330-case and 282-case runs above**, both including these three cases. The focused command is supplied for future reproduction, not claimed as an additional executed run here.

## Explanation coverage

The following inclusive range tables explain **every nonblank line in both added Python files**, including imports, decorators, fixture constructors, local callbacks, branch bodies, assertions and the current regression comment replacing the old expected-failure marker. Blank separators have no behavior. A grouped row explains the individual actions within its range, not just the function's name. This is explanation coverage, **not a claim of production-code line or branch coverage**.

| File | Physical lines | Nonblank lines explained | SHA-256 of documented file |
| --- | ---: | ---: | --- |
| [API tests](/Users/softage/Designer%20Projects/starter/cadmium/backend/tests/test_jobs_api.py) | 637 | 544 | `cc47eba1de5fd8e2795b7fbffc1f8530a6d07b242aae77f935c13fe65c5ed4d8` |
| [Runtime tests](/Users/softage/Designer%20Projects/starter/cadmium/backend/tests/test_jobs_runtime.py) | 619 | 525 | `006ef0bfe09608eb50253aa50faad31f19ce97c0874c8905ce1a9dbdd8b723bf` |

An executed read-only audit parsed the range tables and checked **1,069/1,069 nonblank lines**, each covered exactly once, with no out-of-file ranges. It also checked both Python ASTs, the SHA-256 fingerprints above and absence of trailing whitespace. The audit created no additional source or report file.

## API line-by-line

Source: [test_jobs_api.py](/Users/softage/Designer%20Projects/starter/cadmium/backend/tests/test_jobs_api.py).

| Lines | Explanation |
| --- | --- |
| 1 | Defines the module's evidence boundary: actual HTTP application contracts, not a fake proof of PostgreSQL RLS. |
| 3-5 | Import JSON for wire payloads, sockets for the fail-fast offline guard, and timezone-aware date arithmetic for fresh/aged fixtures. |
| 7-9 | Import mocked HTTP responses/transport, pytest parametrization and assertions, and FastAPI's in-process TestClient. |
| 11-13 | Import explicit settings and the real app factory; reuse lifecycle fixture identities, two auth headers, STEP bytes, reservation ID, mocked app helper and signed-URL builder. |
| 15-18 | Assign distinct valid UUIDs to the job, idempotency key, worker lease and notification; using different values exposes argument mix-ups. |
| 19-20 | Define an unmistakable private-provider canary and the exact generic public dependency-error message. |
| 21-23 | Independently specify allowed job and notification fields instead of importing production projection constants; added sensitive fields therefore fail tests. |
| 26-29 | Register an automatic per-test fixture and define a callback that fails immediately if any real network operation is attempted. |
| 30-32 | Replace DNS lookup, normal socket connection and `connect_ex` for the duration of each API test; monkeypatch restores them afterwards. |
| 35-36 | Fail unexpected provider requests using only method/path diagnostics; this detects extra database, mutation or signing work. |
| 39-41 | Require the anon API key and the chosen user's Authorization header together for every caller-scoped request. |
| 44-46 | Separately require the synthetic service API key and its matching service bearer token for privileged reads/signing. |
| 49-50 | Produce an aware ISO timestamp offset from now in hours, allowing robust fresh, future and older-than-24-hour fixtures. |
| 53-56 | Build a complete queued-job row with identity, attempts, pinned references, timestamps and public error state. |
| 57-58 | Add owner, request key, lease and secret-bearing input/result/provider data, then apply case overrides; projection must remove these private fields. |
| 61-63 | Build a valid model request with padded title/tag values so the test can prove normalization, plus caller-supplied case overrides. |
| 66-67 | Build a valid explicitly pinned GLB download request and permit individual test mutations. |
| 70-72 | Compare the returned job to the independent exact public-field dictionary and explicitly check that neither raw canary nor lease leaked. |
| 75-77 | Check exact HTTP status and a single stable `error` property rather than accepting arbitrary provider-shaped error bodies. |
| 78-80 | Require private/no-store and nosniff headers and exclude the raw canary and service key from every shared error assertion. |
| 83-86 | Enumerate list, enqueue, detail, cancel, prepared-download, notification-list and notification-read operations for reusable auth tests. |
| 87-88 | Add server reservation and resume requests to the same protected-route matrix, using only tiny STEP metadata. |
| 91-94 | Parameterize absent settings, enabled-but-unconfigured combinations and fully configured-but-disabled jobs; name the no-database capability test. |
| 95-98 | Construct an explicitly configured mocked app whose provider always fails if called, GET capabilities, and require HTTP 200 with both availability flags false and the STEP/STP format list. |
| 101-104 | Parameterize a successful schema probe, missing relation and dependency outage; initialize request tracking and the mock provider callback. |
| 105-109 | Require a service-role GET of only `background_jobs.id` with `limit=0`, record it, and return either an empty success or a private `42P01` failure. |
| 110-114 | GET capabilities without user auth; equate availability to probe success, keep the public response 200 and private text absent, and require exactly one schema-only call. |
| 117-119 | Cross every protected operation with absent and invalid credentials. |
| 120-121 | Use a business-provider fail trap and require the exact safe 401 response; the shared helper supplies only the mocked auth denial. |
| 124-128 | Cross protected operations with missing or deletion-requested profiles; create an independent provider so the shared active-profile shortcut cannot mask denial. |
| 129-133 | Assert the fixture host and caller credentials, record calls, and accept authentication as the known owner. |
| 134-136 | Permit only a caller-filtered, single-row profile-deletion lookup and return the selected unavailable-profile fixture. |
| 137-140 | Construct fully synthetic enabled settings and transport; require 403 and exactly auth/profile requests, excluding all business work. |
| 143-146 | Select the seven jobs/notifications routes, leave jobs disabled, and require safe 503 responses without querying jobs tables/RPCs; auth/profile checks still occur in the shared helper. |
| 149-152 | Set up a server-upload success test with STEP and STP sources, explicit placements and canonical indexed keys under owner/reservation. |
| 153-157 | Define the exact server manifest, signing/write histories, and request decoding used by the provider callback. |
| 158-161 | Accept only caller-authenticated empty-argument usage/reservation RPCs, returning zero usage and the server-selected upload UUID. |
| 162-168 | Switch to service-role checks; require owner/reservation/unfinalized filters, compare the PATCH to the exact manifest, record its single write and acknowledge it. |
| 169-173 | Return the saved manifest for resume; allow only the exact reservation-job lookup and report that no job is queued. |
| 174-179 | Restrict upload-token requests to the two canonical source keys, require POST/empty body/no upsert header, and issue distinguishable synthetic tokens. |
| 180-183 | Supply forged client paths, wrong format hints and an unrelated client ID, then reserve and require success; the server must ignore those authority hints. |
| 184-186 | Require the server reservation ID, derived source manifest and exactly two source-only token slots, excluding GLB/thumbnail tokens. |
| 187-190 | Resume with another forged source suggestion; require unchanged paths/sources, renewed tokens, only one manifest write and the same two keys signed twice. |
| 193-194 | Enumerate unsupported server formats, C0 controls, traversal, backslash and a lone surrogate in source names. |
| 195-198 | Send escaped JSON through the real route, trap all business provider calls, require safe 400/error shape and ensure filenames are not echoed into messages. |
| 201-204 | Enumerate disabled server mode, legacy single-filename server mode and invalid processing mode with their expected 503/400 outcomes. |
| 205-206 | Execute each reservation with provider access forbidden, proving capability/shape validation precedes storage/database work. |
| 209-211 | Begin the server-reservation client-finalization rejection case with a call ledger and mock provider. |
| 212-216 | Permit only the service-role owner-filtered reservation lookup and return a current server-processing reservation. |
| 217-220 | Attempt normal client finalization, require the exact 409 instruction to use background processing, and prove no stored-file validation or model writes occurred. |
| 223-226 | Parameterize foreign, finalized, aged, queued, legacy-client and forged-path resume failures; start a fresh request ledger for each. |
| 227-233 | Require service-role read-only access; verify that even a foreign caller's lookup is scoped to their own user ID and to the unfinalized requested reservation. |
| 234-237 | Build a forged or legitimate stored key, a 25-hour-old or fresh timestamp, and server/client processing type; return no row for foreign/finalized cases. |
| 238-239 | Permit only the exact queued-job lookup and return an existing job solely for the queued case. |
| 240-243 | Resume as the appropriate caller, require the case's denial status/error shape, and verify exactly one or two reads with no token signing. |
| 246-249 | Run the enqueue contract for model and download, create a deliberately full private row and prepare request recording. |
| 250-256 | Require caller JWT POSTs, decode each body, and allow the empty-argument storage-usage RPC only when the model path asks for it. |
| 257-262 | Check the precise enqueue RPC name and arguments: normalized model details or explicit model/version/format; return the full row to challenge safe projection. |
| 263-267 | POST the corresponding public request, require 202 and one `job` property, validate projection, and assert exact call order with no service-role enqueue. |
| 270-275 | Define a provider that only accepts caller-scoped download enqueue with `p_version=None`, original format, the selected model and unchanged request key. |
| 276-279 | Remove the optional version from the public body and require 202, proving revision selection is delegated to the SQL RPC instead of guessed by HTTP. |
| 282-288 | Set up a replay ledger and one stable row; validate caller/RPC identity and save each decoded enqueue payload. |
| 289-291 | Simulate SQL returning `P0001/idempotency_conflict` when details differ, while identical requests return the same job; this does not test real SQL idempotency. |
| 292-298 | Submit the same request twice successfully, change format under the same key and require safe 409, then prove all three RPC calls retained that key. |
| 301-304 | Define exact public messages/statuses for invalid requests/files, unavailable reservations and idempotency conflicts. |
| 305-308 | Add quota 429, revoked-access 404, revision-conflict 409 and dependency 503 mappings; the expectations are independent of production's map. |
| 309-313 | Inject each allowlisted `P0001` reason with private details/hints from the caller download RPC. |
| 314-316 | Require the exact safe response and absence of private upstream detail in captured logs. |
| 319-324 | Supply wrong SQLSTATE, unknown/suffixed/non-string reasons and missing SQLSTATE, verifying caller credentials before emitting private provider failures. |
| 325-327 | Require generic 503 rather than treating untrusted reason text as a public message, and ensure logs do not reveal it. |
| 330-333 | Return null, list, invalid-ID or null-ID enqueue results from a successful upstream; require a generic safe 503 rather than returning malformed/private rows. |
| 336-339 | Enumerate empty/truncated JSON, arrays, null, NaN, invalid UTF-8 and 32,769-byte bodies, with explicit 400 or 413 messages. |
| 340-341 | Send the exact bytes into the real body reader with business calls forbidden and check the stable error contract. |
| 344-348 | Enumerate malformed request/reservation/model/revision UUIDs, blank/long title, excess tags, bad visibility/format/kind, forged owner and unexpected nested path/input fields. |
| 349-351 | Require schema-level safe 400 for every malformed body before any business RPC. |
| 354-357 | Inject NUL independently into title, description and tags; require `Invalid model details.` and no storage-usage lookup. |
| 360-363 | Enumerate malformed route IDs across job detail, cancel, download and notification read with endpoint-specific not-found text. |
| 364-365 | Require 404 without provider access, preventing malformed identifiers from reaching database filters/RPCs. |
| 368-372 | Accept only the caller storage-usage RPC and report usage of 101 bytes. |
| 373-375 | Configure a 100-byte allowance and require the precise safe over-quota error before enqueue is called. |
| 378-384 | Store one job per owner, derive expected caller identity from the request header, validate caller credentials and obtain query parameters. |
| 385-391 | Require read-only exact public columns and owner filter; enforce detail limit 1 or list limit 50/stable descending order, then return only rows matching those asserted filters. |
| 392-396 | List separately as both users, require one result each and exact safe projection. |
| 397-399 | Read the owner's detail successfully, then require foreign detail/cancel/download all to return 404 before any RPC/signing branch can run. |
| 402-406 | Prepare a running job and request history for cancellation; every request must carry caller credentials. |
| 407-410 | Require an owner-and-job-filtered GET before cancel and return the current full row. |
| 411-414 | Accept only the cancel RPC with `p_job`; simulate cancellation/lease clearing and return its row, never allowing a direct table PATCH. |
| 415-420 | Cancel twice with forged lease/status body fields, require cancelled safe projections both times, and verify the repeated lookup-then-RPC sequence. Real lease fencing belongs to SQL tests. |
| 423-428 | Create an owner notification and a foreign notification containing the raw canary, initialize read history and enforce caller credentials. |
| 429-437 | Require POST/read RPC with only the notification ID; mark the owner fixture read idempotently and return false for a foreign ID. |
| 438-442 | Require owner filtering on notification queries; for HEAD, additionally require `read_at is null`, exact-count preference and a fixture-derived unread count. |
| 443-445 | Require only safe notification columns, a 50-row limit and deterministic descending order, then return the owner row in that selected shape. |
| 446-450 | List notifications and require 200, unread count one, the exact public row and neither owner IDs nor foreign private message text. |
| 451-455 | Read the owner's notification twice, reject reading the foreign one, recheck zero unread and prove the foreign record was never marked read. |
| 458-460 | Define a reusable download HTTP provider with an already-succeeded, not-yet-expired owned job. |
| 461-462 | Keep the currently visible model at a newer GLB path while storing distinct pinned old revision paths owned by another public model owner. |
| 463-465 | Select the exact job/lease archive key or pinned direct path, build internal-only format/lease/result metadata, and initialize visibility/call/signing state. |
| 467-473 | Decode incoming requests; for the public job lookup require caller role, exact public columns and owner/job filters, record the stage and return the full fixture row. |
| 474-478 | Require caller-authorized current visibility via the exact model RPC, record it and return either the public model or no access. |
| 479-483 | Only later branches use the service role; require the internal lookup to retain owner/job/succeeded filters and return only internal metadata or a missing row. |
| 484-487 | Require the exact pinned revision ID and model ID plus narrowly selected paths/source metadata; track the read and allow missing-revision simulation. |
| 488-492 | Accept only Storage sign POSTs with 60-second TTL, record the exact requested key, and return a distinguishable fresh signed token on every call. |
| 495-497 | Parameterize direct GLB, direct original and original ZIP downloads using that same boundary-checking provider. |
| 498-504 | Request twice, require both successes, preserved filename, different short-lived download URLs and private/no-store response headers. |
| 505-506 | Revoke visibility immediately in the fixture and require a fresh 404 on the next request. |
| 507-509 | Assert visibility precedes privileged metadata and signing each time, revoked access stops after visibility, only the pinned/result key is signed and the newer model key is never used. |
| 512-515 | Enumerate terminal expiry, elapsed TTL, queued/wrong-kind jobs and null/malformed/naive timestamps with safe 410, 409 or 503 responses. |
| 516-521 | Apply one state mutation, GET the download, check the exact error and prove validation stops after the owner-job read with no visibility or signing call. |
| 524-529 | Enumerate archive/direct-path tampering cases, select an appropriate valid starting fixture and obtain its mutable internal result. |
| 530-535 | Independently replace archive owner, job or lease in the output key; each must fail exact job-owned archive matching. |
| 536-539 | Make an archive claim GLB format or use string `true` instead of boolean true, testing strict archive/format semantics. |
| 540-543 | Substitute a different same-owner object or the current revision path, proving ownership alone is not enough without exact pinned-path equality. |
| 544-547 | Make result and revision agree on a foreign-owned or traversal path, so ownership/path syntax checks must still deny access. |
| 548-551 | Add multiple sources to an allegedly direct original download or inject an invalid stored format. |
| 552-554 | Require a generic safe 503 after the four permitted checks, with no signing for any tampered path/metadata case. |
| 557-560 | Enumerate empty/overlong/control-containing/path-like/non-string download filenames and apply each to otherwise valid internal metadata. |
| 561-563 | Require generic safe 503 and an empty signing log for unsafe download names. |
| 566-569 | Independently remove the internal job metadata or pinned revision using the provider's missing-record branches. |
| 570-572 | Require the specific revision-unavailable 404 and no signing, even though the outer job says succeeded. |
| 575-578 | Cross five authorization/storage boundaries with JSON, non-JSON and network failures, using a valid download fixture for all earlier steps. |
| 579-582 | First let the provider verify credentials/filters and record the request; pass through responses until the selected failing boundary is reached. |
| 583-587 | At that boundary inject a raw-text HTTP timeout, raw non-JSON 503 or private JSON 500 response. |
| 588-592 | Require generic safe 503, an exact prefix of the normal call sequence with no later work, and no raw upstream text in captured logs. |
| 595-600 | Parameterize title/description/tags surrogate input and prepare a caller-only storage-usage callback to detect whether validation got too far. |
| 601-604 | Record any usage access, prepare a valid model body, and inject a lone high surrogate as a scalar or tag list. |
| 605-608 | Send escaped JSON rather than attempting to encode the surrogate directly; require safe 400 and prove no business call occurred. |
| 611-613 | Line 611 records the fixed JOBS-API-001 regression instead of an xfail; line 612 parametrizes DEL, colon and UTF-16-limit names with readable IDs; line 613 defines the ordinary failing-on-regression test. |
| 614-616 | Import the pure real converter validator locally and build its complete canonical manifest entry using the problematic display name. |
| 617-619 | Prove the converter rejects that entry specifically as `invalid_file`; no subprocess is invoked. |
| 620-625 | Record subsequent mocked reservation requests, validate caller credentials and supply a zero-usage/new-reservation response. |
| 626-630 | Retain the old service-role manifest-PATCH branch and unchanged-name assertion in the fake. The fixed route must never reach it; recorded calls would fail the final assertion. |
| 631-633 | Retain the canonical source token-signing branch solely to expose a return to the old acceptance path. Current passing behavior mints no token. |
| 634-637 | Submit the server reservation; require safe HTTP 400 and an empty business-call ledger. All three parameter cases now pass without xfail. |

## Runtime line-by-line

Source: [test_jobs_runtime.py](/Users/softage/Designer%20Projects/starter/cadmium/backend/tests/test_jobs_runtime.py).

| Lines | Explanation |
| --- | --- |
| 1 | State that the module tests runtime/orchestration behavior offline and does not implement or prove SQL locking or AMQP. |
| 3-6 | Import event-loop execution, deep copies for immutable call snapshots, in-memory byte buffers and JSON manifest handling. |
| 7-11 | Import socket guards, TLS constants, a minimal context object, publication mocks and the real ZIP reader. |
| 13-14 | Import HTTP error/stream types and pytest fixtures, parametrization and exception assertions. |
| 16-20 | Import the real broker, dispatcher and runtime under test, explicit settings/error types, converter error classification and shared tiny lifecycle byte/identity fixtures. |
| 22-26 | Define distinct job/event/first-lease/retry-lease UUIDs and an artificial private exception canary. |
| 29-34 | Register the automatic local-safety fixture; define fail-fast callbacks for any real network attempt or unstubbed converter call. |
| 35-38 | Patch DNS, both socket connection entry points and runtime conversion for each test, automatically restoring them afterwards. |
| 39-41 | Choose a child of pytest's temporary directory, temporarily set the worker scratch-root environment variable to it and return it for cleanup assertions. |
| 44-46 | Construct an indexed, owner/reservation-scoped STEP source with actual fixture size, millimetres and nonzero translation/rotation; allow targeted mutations. |
| 49-52 | Construct a queued job with fixed owner/model/revision/reservation/lease; choose source input for model work or original format for download work. |
| 55-57 | Define an HTTPX async byte stream holding fixture data, without opening a socket or creating a provider. |
| 59-61 | Yield that data in three-byte pieces, making stream-copy tests operate on fragmented input rather than an already-materialized HTTP response body. |
| 64-69 | Define the in-memory provider and initialize job existence/claim/artifact gates, stale-stage/network-error controls, and inactive/block authorization fixtures. |
| 70-74 | Set a public model owned by another user, distinct pinned revision paths, one STEP asset and separate request/RPC/response/upload histories. |
| 76-80 | Record every single-row query; permit the worker's preliminary job-kind lookup only with the correct job ID and simulate a missing job if requested. |
| 81-83 | Derive the requested profile owner from its equality filter and return active or deletion-requested profile data. |
| 84-88 | Require exact model and pinned-revision/model filters; deep-copy fixture records so runtime mutations cannot silently modify expected stored state. |
| 90-96 | Snapshot each RPC and its call order; verify claim arguments and return no claim when duplicate work is fenced out. |
| 97-99 | Consume the fake's one allowed claim, mark its job running and return an isolated copy. This models a result, not SQL concurrency. |
| 100-102 | Verify requester/model-owner order in the `users_blocked` authorization RPC and return the chosen block state. |
| 103-107 | Require job and lease on all subsequent work RPCs; return false for the chosen stale stage or denied artifact registration. |
| 108-113 | Record successful model/download completion in the fake, or require the failure RPC and set retrying versus failed from its retryability flag. |
| 115-118 | Record signing, refuse unknown assets and return a synthetic signed URL used only by this fake. |
| 120-127 | Decode the fake signed key, record opening, optionally raise the injected transport error, or create/retain a real HTTPX streamed response for closure assertions. |
| 129-131 | Record a direct-file existence/info check and return a tiny synthetic object size without downloading bytes. |
| 133-135 | Supply the Provider-compatible bucket-prefix helper needed by real runtime upload construction. |
| 137-140 | Require object POSTs, consume the actual asynchronous local-file chunk generator and extract the exact storage key. |
| 141-143 | Assert the immediately preceding RPC registered that same job/lease/path before retaining uploaded bytes/headers and recording the write. |
| 146-147 | Run the real worker entry point against a minimal context containing only this provider, choosing explicit or fixture job kind. |
| 150-151 | Extract failure payloads from recorded RPCs for concise exact assertions. |
| 154-155 | Extract both types of completion payloads while keeping failures/stages/claims separate. |
| 158-160 | Exercise invalid UUID, unsupported task kind and null ID with a context lacking even `admin`; any provider access would fail. |
| 163-169 | Simulate a missing job or a download routed to the model worker; require only the preliminary kind lookup, no claim/upload and no scratch-root creation. |
| 172-178 | For both worker kinds, reject the claim and require exactly the kind read plus claim RPC, no artifact activity and no local work directory. |
| 181-186 | For model/download work, force validating/packaging to return false and provide two sources so the download enters the archive stage; execute the real runtime. |
| 187-190 | Require no publication, completion or failure override after a stale stage; verify the exact fenced stage payload, no asset operations and empty per-attempt scratch space. |
| 193-196 | Start the successful model/redelivery case and define an explicit converter stub that reads the runtime-generated manifest. |
| 197-200 | Require the exact source filename/name/format/size/unit/placement, unchanged STEP bytes, and only source/manifest inputs at converter entry. |
| 201-206 | Record the work directory, invoke real fenced stage callbacks for converting/thumbnail, write tiny output fixtures and return deterministic geometry metadata. These bytes are not real conversion evidence. |
| 207-210 | Install the stub, deliver the same job twice and compute the expected immutable owner/reservation/lease output prefix. |
| 211-212 | Require one conversion, deleted work directories and exactly one GLB plus one PNG upload with original fixture bytes. |
| 213-215 | For both uploads require exact MIME type, actual content length and `x-upsert=false`. |
| 216-217 | Require two delivery claims but one set of artifact registrations matching the upload keys; the fake upload method additionally checks registration order. |
| 218-220 | Require one exact lease-fenced finish payload containing metadata and immutable output paths, no failure and all asset responses closed. |
| 223-225 | Prepare a model whose publishing-stage check is stale after otherwise valid conversion. |
| 226-231 | Stub conversion to produce both local outputs and metadata, then run the real worker through the later publishing fence. |
| 232-234 | Require no artifact registration, uploads, completion or failure overwrite and confirm local output cleanup even after conversion produced files. |
| 237-242 | Enumerate malformed inputs and initialize the source fixture; replace the source list with empty, non-list or 33-entry data for structural/count cases. |
| 243-246 | Inject unsupported STL, another owner's key or the wrong canonical source index. |
| 247-250 | Inject a boolean or actual integer zero size, corrupted same-length bytes or shorter-than-declared bytes. |
| 251-255 | Execute and require exact permanent `invalid_file` reporting, no publication/completion, failed state, closed streams, empty scratch root and no private-log canary. |
| 258-261 | Parameterize connect/read timeout, provider 503, provider 404 and unknown exception into their required retryable/permanent safe categories. |
| 262-267 | Raise each error while opening an asset; assert the exact fenced failure payload, no publication/completion, local cleanup and no raw exception in RPCs or logs. |
| 270-274 | Specify pure classification expectations for explicit JobFailure, retryable ConversionError and reservation/idempotency/request SQL reasons. |
| 275-278 | Cover categorized dependency failure, HTTP 429/403, input ApiError, timeout, OS error and out-of-memory without using their raw text. |
| 279-280 | Call the real classification function and require the exact `(code, retryable)` pair for each case. |
| 283-284 | Define stream cases for exact success, actual-byte maximum overflow, declared-size overflow, short payload and empty payload. |
| 285-290 | Set asset bytes and an in-memory sink, reduce output chunk size to two bytes, and call the real copy function with maximum/expected limits. |
| 291-296 | On failure require the intended permanent JobFailure code; on success require exact copied count and content. |
| 297-298 | Independently check that accepted output never exceeds its maximum, all HTTP responses close, and signing happens immediately before opening the asset. |
| 301-305 | Add a second model source, shrink the aggregate budget to one source's actual length and run processing. |
| 306-308 | Require permanent resource-limit failure before signing/downloading the second source, no artifacts/completion and cleanup of the first local source. |
| 311-315 | Enumerate requester/model/owner/block/revision authorization failures and mark either requester or source owner unavailable where appropriate. |
| 316-323 | Independently remove the model, make it another user's private model, block the users or remove the pinned revision. |
| 324-327 | Require exact permanent permission-revoked reporting and no signing, byte access, info request, upload or completion. |
| 330-335 | Run direct GLB/original preparation, select the requested format and derive the expected exact path from the pinned revision. |
| 336-339 | Require only a direct-object info check, no archive upload or failure, exact lease-fenced completion/filename with `archive=False`, and no signed asset download. |
| 342-347 | Build a two-source public-model archive fixture with traversal/backslash/newline or blank-like display names, another owner's valid keys and a private extra canary; supply each asset's STEP bytes. |
| 350-356 | Execute archive preparation, require one upload/no failure, and check the output is under requester/job/lease with exact ZIP MIME, length and no-upsert headers. |
| 357-361 | Read the actual generated ZIP in memory, require sanitized indexed names plus a manifest, byte-for-byte source contents, stored compression mode and valid manifest JSON. |
| 362-363 | Require manifest schema version, millimetres, degree rotations and an explicit XYZ-rotation-then-translation policy. |
| 364-366 | Construct expected public source metadata/placements and archive names independently; require an exact match with no extra private field or storage-owner UUID. |
| 367-370 | Require the precise archive completion payload, closed streams, removed work directory and interleaved per-source sign/open calls rather than pre-signing all URLs. |
| 373-379 | Enumerate archive total-byte overflow, output ZIP overhead overflow, foreign source path and 34-source count; mutate count/ownership independently. |
| 380-384 | For byte-limit cases provide actual six-byte or one-byte payloads while declaring one byte and reduce MAX_BYTES to ten, keeping the test tiny and exposing actual-byte accounting. |
| 385-390 | Require permanent resource-limit or invalid-file failure as appropriate, no output registration/upload/finish, empty scratch root and closed asset responses. ZIP overhead is bounded separately from source bytes. |
| 393-396 | Check exact filename sanitization for traversal/control characters, an all-dot/space fallback, 140-character truncation and non-ASCII/colon replacement. |
| 399-402 | Parameterize empty, oversized, symlink and denied-registration output cases and create only a tiny local fixture file. |
| 403-410 | Lower the byte ceiling, substitute a local symlink, or deny the fake registration depending on the case. |
| 411-415 | Require StaleJob specifically for registration loss and JobFailure for invalid local files; no storage write is permitted, and only the registration-loss case may call an RPC. |
| 418-421 | Test disabled, enabled-but-unconfigured and missing-service-key worker settings by replacing `Settings.from_env`, never consulting production configuration. |
| 422-429 | Forbid HTTP-client construction, try entering the worker context, forbid yielding, and require the explicit configuration RuntimeError before any client exists. |
| 432-436 | Reject empty, non-AMQP, hostless, zero/bad-port, query and fragment broker URLs, matching the safe configuration-error label without making a connection. |
| 439-442 | Reject uppercase, traversal/dotted, overlong, spaced or digit-leading queue namespaces using an explicit inert broker URL. |
| 445-449 | Create a real local Celery configuration for AMQP and AMQPS and retain it inside a try/finally for guaranteed closure. |
| 450-451 | Require task/result JSON serializers and JSON-only acceptance, ignored results, no stored ignored-task errors and no result backend. |
| 452-454 | Require late acknowledgements, failure/timeout acknowledgement, worker-lost rejection, one-at-a-time prefetch/concurrency, child task cap and memory cap. |
| 455-458 | Disable remote control, implicit queue creation and publication retries; require 660/720-second limits outside the runtime's 600-second bound, persistence, connection/heartbeat limits and publish-confirm/read/write options. |
| 459-461 | Require certificate validation only for AMQPS, UTC configuration and exactly the three namespaced work queues. |
| 462-467 | For each kind require its durable queue/routing key, durable direct exchange, quorum/delivery/dead-letter arguments and matching task route. |
| 468-473 | Require a separate durable fanout/quorum dead-letter queue with seven-day TTL, exclude it from normal worker queues and close the Celery instance even on assertion failure. |
| 476-478 | Enumerate model execution, download execution and notification publication with independent expected task names and queue suffixes. |
| 479-483 | Create mock app/connection/producer objects, deterministic queue descriptors and context-manager return values; no actual AMQP connection can occur. |
| 484-485 | Pass a full private outbox-like event containing lease/input/path canaries into the real publication function. |
| 486-490 | Require one no-retry connection check, bound dead-letter declaration and an exact send call containing only the job UUID, stable outbox task ID, producer, queue/routing and persistent/confirm options. |
| 491 | Explicitly reject private event data or lease tokens in the broker send arguments. |
| 494-498 | Corrupt event UUID, job UUID, kind or event type and require a safe ValueError from the real publisher. |
| 499-500 | Prove validation precedes opening a connection or sending a task. |
| 503-507 | Define a minimal outbox protocol store with deterministic event UUIDs, claim/done/call ledgers, current lease, a one-shot ack crash and a configurable ack result. |
| 509-512 | Record RPC snapshots and require dispatcher claims to request exactly one event, avoiding later leases aging while publication is blocked. |
| 513-517 | Select the first unacknowledged/unclaimed event, attach the current lease and return it, or return no events once the fake has no eligible row. |
| 518-524 | Require acknowledgement of the actually claimed lease; optionally raise one provider failure before persistence, otherwise record completion only for a true ack and return that acceptance. |
| 526-528 | Explicitly simulate lease expiry by clearing claims and switching to a distinct token; no sleep or fabricated real-time-expiry proof is involved. |
| 531-536 | Create one event, inject publication failure and require dispatch to propagate that exception. |
| 537-540 | Verify the failure left only a claim and no acknowledgement, simulate expiry, then define a successful publication recorder. |
| 541-543 | Retry and require one acknowledged event published under the new lease and the matching durable-done ledger. |
| 546-549 | Prepare a real-runtime download, one outbox event and a one-shot post-publication acknowledgement failure; route the event to the download kind. |
| 550-554 | Record each publication and immediately run `execute_job`; then require the first dispatch attempt to fail only at database acknowledgement. |
| 555-559 | Confirm one delivery but no acknowledged outbox row, simulate lease expiry, retry successfully and require the same event ID with a new outbox lease. |
| 560-564 | Require two worker claims but one completion/info operation, no failure, clean scratch storage and acknowledgement using only the new event lease. |
| 567-573 | Run with accepted or rejected acks against 25 events; each publication must immediately follow a single-row claim, and its ID is recorded. |
| 574-576 | Require a cycle limit of 20 distinct publications/40 claim-ack calls and count only true acknowledgements, yielding 20 or zero sent records. |
| 579-582 | Define the cleanup protocol fixture with supplied artifact rows, call recording, optional delete failure and configurable ack acceptance. |
| 584-590 | Record cleanup RPCs, require the ten-artifact claim bound, return fixture rows, and validate that acknowledgements reference a claimed artifact ID. |
| 592-595 | Record the exact delete path list before optionally raising a provider error; this makes acknowledgement ordering observable. |
| 598-601 | Enumerate invalid artifact UUID, foreign/empty owner, traversal, backslash, control character, null and URL paths, starting from an otherwise job-owned artifact. |
| 602-605 | Require permanent invalid-file refusal and only the cleanup claim call, proving no foreign/malformed key reaches deletion or acknowledgement. |
| 608-613 | Parameterize failed deletion, successful deletion with false ack and full success; create one exact owned artifact and set the fake's two outcome controls. |
| 614-619 | Require delete errors to propagate without ack; otherwise check the zero/one removal count and exact claim-then-delete-then-optional-ack sequence. |

## Maintenance notes

Keep these tests offline and retain the independent expected field/message/queue lists. Do not replace boundary assertions with mocks of the route or worker function being tested. When changing fixtures or adding code, update the inclusive explanation ranges and file fingerprints; verify that every nonblank line belongs to exactly one range. Preserve JOBS-API-001's exact regression inputs and **do not restore the removed xfail**: the parent policy fix and both new-module/selected-unchanged reruns now pass normally.

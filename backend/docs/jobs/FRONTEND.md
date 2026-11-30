# Background jobs: frontend implementation and line-by-line guide

## Scope and release boundary

This is the **frontend-only** RabbitMQ/Celery job experience for CADmium, implemented on 30 November 2026. RabbitMQ transports backend task messages; Celery runs backend work. Neither is contacted directly by the browser. The browser transfers originals to signed Storage locations and uses the existing same-origin authenticated `/api` relay for everything else.

The backend feature flag remains owned by the backend and **must default OFF until migration and infrastructure staging verification**. This frontend does not enable it. No deployment, remote application/database write, environment-secret inspection, or Git commit was performed. Existing FastAPI migration changes, SQL/converter work, and unrelated uncommitted work are outside this change.

### What the user gets

- Signed-in users can submit **STEP/STP originals** for background processing. Mixed/unsupported selections retain local preparation. The existing 32-source / 100 MiB aggregate limits, units, translations and rotations are reused without reinterpretation.
- A compact background form supplies title, private/unlisted/public visibility, and revision name/notes. Description and tags remain optional API fields; this form intentionally does not duplicate the full legacy publishing form. A revision retains its existing model link and visibility.
- Signed-in downloads of **non-sample models** queue GLB or original preparation and include the displayed `versionId`, or `null` for backend pinning. Multi-original ZIP preparation belongs to the worker, not this new UI.
- Guest downloads, local samples (including signed-in sample downloads), disabled/unavailable jobs, and unsupported-format local conversion retain existing paths.
- `/jobs` contains the latest 50 jobs and an in-app notification inbox; `/jobs/<id>` shows one job. The signed-in header bell opens this workspace and exposes unread count to assistive technology.
- No email, browser push, automatic file download, or saved-to-disk claim is made. In-app notifications are visible when the user returns.

## Upload API flow

1. Fetch `GET /api/jobs/capabilities` for the signed-in account. Only an enabled capability, supported all-STEP/STP selection, resumable upload support and a valid public Storage origin select background transfer. A missing/unavailable capability displays a useful fallback note rather than breaking global UI.
2. On the explicit submit action, validate the existing source inputs and call `POST /api/uploads` with `action: 'reserve'`, `processing: 'server'`, `files: [{name,size,unit,translation,rotation}]`, and optional revision fields. File order and placements are preserved. The browser does **not** submit a pre-converted GLB or thumbnail.
3. Require one `source_<index>` signed target per original and no additional targets. Hold this reservation, its files, and its tokens in component memory only. Reserve is not automatically replayed: its contract has no request key.
4. Transfer each original sequentially using real `tus-js-client` **4.3.1**, pinned exactly. The endpoint is derived exclusively from `NEXT_PUBLIC_SUPABASE_URL`. Standard Supabase project hosts become the recommended direct `project.storage.supabase.co` hostname; HTTPS custom origins and explicit loopback development origins also work.
5. Authorize TUS with the returned **`x-signature` header only**. No service-role key, generic Storage INSERT, bearer token, or client-generated storage authorization is introduced. Each source uses its own reserved object path. A request guard rejects a TUS Location on a different origin/path before forwarding its signature.
6. TUS uses 6 MiB maximum chunks, upload-during-creation, and retry delays of 1, 3 and 7 seconds for transport/temporary responses. Permission and other permanent responses are not automatically retried. Fingerprint persistence is disabled; no TUS URL, signed URL or signed token is placed in localStorage/sessionStorage/IndexedDB by this feature.
7. After **each Storage success acknowledgment**, mark that source complete. Only after every original is acknowledged, call `POST /api/jobs` with `{kind:'model',reservationId,requestKey,details:{title,visibility}}`. Source metadata is taken from the reservation by the backend, not supplied again to the job API.
8. On the accepted `{job}` response, navigate to `/jobs/<job.id>`. Only now does the UI say the page can be left. Server processing can continue independently of this tab.

### Exact transfer/resume expectations

**Browser transfer is not background processing.** A worker cannot transfer bytes that still exist only on the user's device. Keep this page open until both storage and job acknowledgment are confirmed. The UI also installs a native before-unload warning while the operation is unresolved; browsers do not guarantee that warning on every close/navigation. Normal in-app navigation can still leave the page, so the warning text explicitly covers leaving it.

Only **in-tab transient resume** is implemented and fixture-tested. Cancel transfer calls `Upload.abort(false)` without deleting the remote partial upload. Resume restarts the **same in-memory Upload instance and reservation**, and TUS reads the accepted offset with HEAD. Completed sources are not uploaded again. A cancelled transfer has not submitted processing; the code also guards the boundary where a stale cancel button could otherwise abort a just-submitted job request.

Reload/reselect resume is **not implemented**. Neither nonsecret reservation/source identity nor request keys are persisted across page loss. The optional `POST /api/uploads {action:'resume',id}` endpoint is therefore not used. If a signature expires, discard an unqueued transfer and make a new explicit request; abandoned-file retention/cleanup remains the backend's responsibility. After losing a page during submission, **check Jobs before making another request**, because aborting HTTP cannot roll back a job the server may already have accepted.

## Progress, identity and reliability

### Honest progress

The only new percentage is the aggregate **bytes sent / selected original bytes**, from TUS `onProgress`. The native progress element also uses those byte values. The displayed percentage is floored to two decimals and clamped to 0–100, so an incomplete fraction cannot round up to 100. This is transport progress, not proof of durable storage: a sent chunk may still await acknowledgment, and retry/HEAD reconciliation may correct the displayed count. The UI says this explicitly.

Worker state has **no percentage or ETA**. Allowed labels are `queued`, `validating`, `converting`, `thumbnail`, `packaging`, `publishing`, `ready`, `retrying`, `failed`, `cancelled`, and `expired`. Status takes precedence over a stale stage. In particular, only `status: 'succeeded'` becomes `ready`; unknown/inconsistent running stages fall back to `queued`, not fabricated completion. Attempts and maximum attempts come directly from the job response.

The legacy local converter and legacy signed upload progress display were not rewritten. They remain confined to the old flow and are never shown as background-worker progress.

### Stable submission identity

`prepareJobRequest` creates one UUID and **serializes the entire body once**. Its returned `{requestKey, body}` object is frozen. Later form edits cannot mutate the already-serialized body; background form/source controls are also locked once reserved. Download requests are retained separately per GLB/original choice, with component lifetime keyed by account, model and version.

`submitJob` sends that exact string on every attempt. It makes at most three automatic POST attempts: immediately, then after 1.2 and 3 seconds, with a 15-second timeout per request. After exhaustion, an explicit resend retains the same object/key/body while the page remains mounted. This is **submission recovery**, not a worker retry or attempt reset. Server idempotency must still map duplicate keys to the same durable job; the frontend does not claim exactly-once execution.

### Polling and errors

- Job list/detail reads use a 6-second interval **after the previous read completes**. Notifications use 15 seconds. A successful capability read is one-shot for that account until explicitly refreshed.
- Hidden tabs perform no poll. Visibility changes clear scheduled timers and abort in-flight reads; returning visible resumes unless the resource is terminal or retries have exhausted.
- Every resource has an AbortController. Cleanup on account/path changes or unmount aborts reads and removes listeners/timers. Resource keys contain account ID and path, so old account data is not exposed in a new account's render.
- Transient failures preserve the last confirmed data and explicitly say **this does not mean the job failed**. Consecutive failures back off exponentially, capped at 60 seconds, and polling stops after five failures. Manual Refresh starts a new bounded read cycle. Permission/not-found errors stop immediately and clear stale data.
- Terminal job details stop automatic polling. The list continues while visible to discover new jobs. A finished download still undergoes a fresh access check on every explicit Get download click.
- Cancel job posts `{}` to `/api/jobs/<id>/cancel`, then refreshes authoritative state. No optimistic cancellation or worker-attempt reset is performed.
- Error messages are status-based and do not echo response bodies, signed tokens or storage paths. A terminal `error_code` is displayed only if it is a short alphanumeric/underscore/hyphen reference.

Durable state, broker redelivery, worker isolation, transactional publication and cleanup are backend responsibilities. The UI contributes stable request identity, bounded transport work, honest state and cleanup—not substitutes for those backend guarantees.

## Download and notification contracts

An enabled signed-in non-sample Download selection sends `{kind:'download',modelId,versionId,format,requestKey}` to `/api/jobs`. The existing viewer download callback remains the direct-download fallback, including its existing multi-source ZIP behavior when the job feature is not in use.

A succeeded download job displays **Get download**, not “downloaded”. Only that click fetches `GET /api/jobs/<id>/download`. The fresh `{url,filename}` is used immediately in a temporary anchor and is not retained in React state or persistent storage. HTTPS is required except for same-origin HTTP development fixtures. `rel=noopener noreferrer` and `referrerPolicy=no-referrer` limit referrer exposure. Browser response headers and browser settings still control the actual save/open behavior; the app cannot confirm disk persistence.

403/404 show unavailable/revoked access; 410 shows expiry. There is no automatic link refresh/download loop. Model jobs link to the existing model ID (`model_id`, with `result.modelId` fallback), including revisions.

The inbox reads `{notifications,unread}` from `/api/notifications`, renders at most 50 returned records, and uses the supplied unread total rather than inferring it from the displayed slice. Mark read explicitly posts `{}` to `/api/notifications/<id>/read` and refreshes the inbox. Notifications link to their jobs and are rendered as text, not HTML.

## Verification and limitations

**Current verification-wiring follow-up — 30 November 2026 (IST):** executed locally with dummy auth/API/TUS fixtures, **not a live hosted integration**. The canonical command is now **`npm run test:jobs`**, using root `playwright.jobs.config.ts` and a fresh isolated **production** build, not Next dev or the unconfigured legacy `localhost:5175` server.

- **Fresh `next build --webpack` → `next start`: 38 passed (19 scenarios × 2 viewports) in 85.32 seconds**, including build/server startup and teardown. JSON reports **0 unexpected, 0 skipped, 0 flaky**; retries are disabled. The root config collects jobs only; the legacy config still collects **17 cases in five files**, excluding only the new jobs spec. Legacy execution was not rerun in this follow-up.
- Scoped strict TypeScript validation of the changed server/new jobs config/legacy config **and the full root `tsc --noEmit --incremental false` check passed**. The copy's actual production build also passed Next compilation/type validation. Checksums confirm the checkout's `tsconfig.json`, `next-env.d.ts`, Next config, npm lock and existing `.next` / `.next-jobs-check` build markers were not changed.
- **10 disposable stub-Next lifecycle checks passed**: copy failure, source-symlink refusal, build/start failures, SIGTERM during copy, SIGTERM/SIGINT during build and start, and an uncooperative child requiring the five-second process-group SIGKILL fallback. These checks also assert dotenv exclusion, model-byte preservation, identical production public configuration and absence of inherited service/DB/proxy/Node-options values. They are harness failure-path checks, separate from the real browser run. An initial checker rejected macOS-generated `__CF_USER_TEXT_ENCODING`; the checker was corrected to accept only its numeric OS metadata shape on macOS. Server allowlists were not changed.
- Current compiled screenshots of **desktop job stages/revision upload and mobile dark/light inboxes** were inspected in Designer. The inbox/account-menu tests still verify keyboard focus/navigation and no horizontal document overflow. No UI or test assertion was rewritten.
- Cleanup verified no frontend copy from this run, no listener on 5187, and no checkout mutation. An older unrelated `cadmium-jobs-fixture-7dIp2R` directory, modified before this run, was deliberately **not** removed; cleanup never scans/deletes other owners' temp copies.
- A read-only documentation audit now covers **all 1,058 nonblank lines across 16 new code files** (including the preserved older alternate config and new root config). The previous frontend count was 959 across 15 files; the changed server and root config account for the difference. Scoped legacy-config and package-script lines are explained separately below; generated lock data is exempt from checksum-by-checksum prose.

**Earlier frontend-pass history, retained rather than re-counted:** full TypeScript and **100 Vitest tests (27 new jobs tests)** passed after the TUS dependency pin; the then-development-server browser run passed 38 cases plus 2 focused theme-screenshot checks. That is not an additional 40 cases in the current compiled run. The separate Python/SQL/RabbitMQ results are recorded in INTEGRATION.md; browser fixtures do not certify those services.

Temporary visual evidence (regenerated by the browser tests and subject to OS temp cleanup): [desktop job stages](/var/folders/jf/hn853mps2tvd7xjl4sjm8b800000gn/T/cadmium-jobs-desktop-progress.png), [mobile job stages](/var/folders/jf/hn853mps2tvd7xjl4sjm8b800000gn/T/cadmium-jobs-mobile-progress.png), [mobile inbox, dark](/var/folders/jf/hn853mps2tvd7xjl4sjm8b800000gn/T/cadmium-jobs-mobile-inbox.png), [mobile inbox, light](/var/folders/jf/hn853mps2tvd7xjl4sjm8b800000gn/T/cadmium-jobs-mobile-inbox-light.png), [desktop revision upload](/var/folders/jf/hn853mps2tvd7xjl4sjm8b800000gn/T/cadmium-jobs-desktop-upload.png). Current screenshots come from the compiled production copy and have no development “Insight” badge. [Machine-readable result](/var/folders/jf/hn853mps2tvd7xjl4sjm8b800000gn/T/cadmium-jobs-results.json); failure screenshot/trace directory is `node:os.tmpdir()/cadmium-jobs-results`. On another OS, obtain its actual root with `node -p 'require("node:os").tmpdir()'`, not a hard-coded `/tmp` assumption.

The browser harness copies an explicit frontend/config allowlist, **all public assets including the real 3D models**, into a fresh OS-temp directory. It recursively excludes every `.env*` basename and refuses source symlinks rather than following them into unrelated content. Only the installed dependency tree is intentionally linked. It creates private HOME/TMPDIR directories and a new explicit environment: fixed trusted PATH, locale/timezone, telemetry off, **`NODE_ENV=production`**, **`NEXT_PUBLIC_SUPABASE_URL=https://jobsfixture.supabase.co`**, the fake anon key and **`NEXT_PUBLIC_SITE_URL=http://127.0.0.1:5187`**. The identical env is used for build and start; no caller's service/DB/proxy/Node settings or root dotenv file reaches either. Next's tsconfig/generated-type adjustments happen only inside the copy.

The unchanged browser fixture supplies an invented public session, fulfills known API/auth/TUS traffic and **aborts every unknown external request**, including unhandled paths on the fake Supabase hosts. The new Playwright config blocks service workers so they cannot evade interception. Fake STEP bytes exercise frontend validation and transport, not the server converter. The unsupported-STL regression does exercise the existing local conversion/thumbnail flow. This is production-compiled frontend verification with local emulation, **not** a live Supabase connection, hosted auth write or end-to-end browser-to-worker deployment.

The earlier dependency install and `npm ci --ignore-scripts --no-audit --no-fund` aligned `node_modules` with the existing lockfile. This verification follow-up changes **only scripts** in root package.json: no npm dependency or lock changes. A production frontend build is now verified, but **real signed Storage policy/CORS, database migration, hosted auth, physical-phone/Safari and reload resume remain unverified**. The separate native SQL/RabbitMQ run is not browser-to-broker staging. The earlier dev pass recorded an existing local-thumbnail React empty-`src` warning during initialization; unrelated thumbnail/UI source remains untouched.

Run from the project directory without loading environment-secret files:

```sh
cd '/Users/softage/Designer Projects/starter/cadmium'
npm ci --ignore-scripts --no-audit --no-fund
npx playwright install chromium
npm test
npm run test:jobs
# Equivalent explicit command:
# npx playwright test --config playwright.jobs.config.ts
# Collection only (no server or auth IO):
npm run test:jobs -- --list --reporter=list
npm run test:e2e -- --list --reporter=list
```

The canonical root config owns **fixed loopback port 5187**, refuses to reuse an existing listener and waits up to **180 seconds** for build/start readiness. It runs Chromium at **1440×1000** and **Pixel 7 emulation**, serially with one worker. Its webServer command is exactly `node --import tsx tests/browser/jobs-server.ts`. SIGTERM/SIGINT handlers are installed before setup, forwarded to the owned detached build/start process group, and escalate after five seconds only if needed; `finally` removes only that unique copy on success, copy/spawn/build/start failure or handled interruption. Playwright allows 15 seconds for graceful shutdown. SIGKILL/host loss cannot run JavaScript cleanup and is not certified by the signal tests.

`playwright.config.ts` retains all legacy behavior except `testIgnore: '**/jobs.spec.ts'`; CI still executes the legacy suite first and the jobs suite afterward. The older `tests/jobs.playwright.config.ts` remains unmodified historical/alternate source, not the package-script or CI target. Never supply a production base URL to the fixture; its fixed origin is also baked into the fake auth cookies/routes.

## Verified external guidance

- [Supabase resumable uploads](https://supabase.com/docs/guides/storage/uploads/resumable-uploads): direct Storage endpoint, TUS metadata, 6 MiB chunks, and signed `x-signature` uploads.
- [Supabase createSignedUploadUrl](https://supabase.com/docs/reference/javascript/file-buckets-createsigneduploadurl): server-issued scoped signed upload authorization.
- [tus-js-client API](https://github.com/tus/tus-js-client/blob/main/docs/api.md): `abort(false)`, restarting the same Upload, bounded retry delays and disabling fingerprint persistence.
- [tus-js-client releases](https://github.com/tus/tus-js-client/releases): the public npm registry reported 4.3.1 with Node >=18; CADmium targets Node 24. The dependency is pinned, not a floating latest range.

## Line-by-line explanation

Line numbers refer to the final authored files in this change. Every nonblank authored line is accounted for below. Where adjacent lines only close a block/type/JSX fragment, a range explains that closure together; blank lines are readability separators with no runtime effect. Existing long JSX lines were not wholesale redesigned: their new condition/component is described and the unchanged portions are identified. Pre-existing FastAPI/API-client migration edits are **not** presented as this agent's work. The generated lockfile is explained as dependency data rather than printing every checksum.

### `/Users/softage/Designer Projects/starter/cadmium/src/lib/jobs.ts`

| Line | Explanation |
|---|---|
| 1 | Imports TUS types only; the runtime library is loaded later by the upload component. |
| 2 | Reuses the existing validated assembly-source shape. |
| 4 | Enumerates the backend's seven authoritative job statuses. |
| 5 | Opens the safe job response type. |
| 6 | Declares job identity, kind, status and stage without internal worker inputs. |
| 7 | Declares attempt limits and immutable model/version references. |
| 8 | Declares reservation identity and creation/update timestamps. |
| 9 | Declares completion/expiry timestamps and safe error code. |
| 10 | Allows the optional published model/version result helper. |
| 11 | Closes Job. |
| 12 | Opens the notification response type. |
| 13 | Declares notification identity, linked job, kind and text. |
| 14 | Declares read state and creation timestamp. |
| 15 | Closes JobNotification. |
| 16 | Types the backend capability switch and supported upload behavior. |
| 17 | Types optional metadata helpers while constraining visibility values. |
| 18 | Starts a discriminated union of allowed job creation inputs. |
| 19 | Model submissions reference a reservation and model details, not files again. |
| 20 | Download submissions specify model, nullable pinned version and allowed format. |
| 21 | Makes the request key and serialized body readonly. |
| 22 | Types a temporary signed source target. |
| 23 | Types the upload reservation and source-indexed targets. |
| 25 | Defines the complete permitted display-stage vocabulary. |
| 26 | Opens a pure status/stage projection function. |
| 27 | Maps succeeded status to ready regardless of stale stage. |
| 28 | Makes other non-running statuses authoritative. |
| 29 | Accepts a running stage only from the whitelist and rejects contradictory terminal/retry labels. |
| 30 | Returns that permitted stage or the conservative queued fallback. |
| 31 | Closes stage projection. |
| 32 | Opens the terminal-state predicate. |
| 33 | Identifies succeeded, failed, cancelled and expired as terminal. |
| 34 | Closes the predicate. |
| 35 | Opens background-upload eligibility checking. |
| 36 | Requires enabled resumable capability and a nonempty selection, then checks every source. |
| 37 | Normalizes only the filename extension for format comparison. |
| 38 | Restricts the implementation to STEP/STP also advertised by the server. |
| 39-40 | Close the all-sources check and function. |
| 41 | Opens byte-percentage calculation. |
| 42 | Bounds byte fraction, floors to two decimals and safely handles an empty total. |
| 43 | Closes the calculation. |
| 44 | Opens the HTTP-status error class. |
| 45 | Stores status and a generic message without copying response contents. |
| 46 | Closes the class. |
| 47 | Opens transport-error classification. |
| 48 | Treats network/timeout errors, 408/425/429 and 5xx as potentially temporary. |
| 49 | Closes classification. |
| 50 | Opens safe user-facing error projection. |
| 51 | Branches only when an HTTP status is known. |
| 52 | Explains expired authentication without calling a job failed. |
| 53 | Gives one unavailable/revoked message for 403/404. |
| 54 | Explains an expired result for 410. |
| 55 | Directs the user to check jobs on a state conflict instead of allocating a replacement automatically. |
| 56 | Gives a safe generic validation/permanent-error message. |
| 57 | Closes HTTP-specific error mapping. |
| 58 | Describes a temporary communication problem while preserving job truth. |
| 59 | Closes error projection. |
| 60 | Opens the typed same-origin API helper. |
| 61 | Caps each request at 15 seconds. |
| 62 | Combines caller cancellation with the timeout signal. |
| 63 | Fetches without cache and sends cookies only to the same origin. |
| 64 | Throws a status-only error on non-success without echoing server payloads. |
| 65 | Parses successful JSON. |
| 66 | Closes the helper. |
| 67 | Opens the common JSON POST initializer. |
| 68 | Supplies JSON method/header/body and the caller's signal. |
| 69 | Closes the initializer. |
| 70 | Opens request construction, generating a UUID only when one is not supplied. |
| 71 | Serializes once and freezes key/body, preserving identity despite later input mutation. |
| 72 | Closes request construction. |
| 73 | Opens a cancellable delay helper. |
| 74 | Creates a promise for timer completion or cancellation. |
| 75 | Rejects immediately if cancellation already occurred. |
| 76 | On abort, clears the scheduled timer and rejects with the abort reason. |
| 77 | On normal completion, removes the abort listener and resolves. |
| 78 | Registers the one-shot cancellation listener. |
| 79-80 | Close the promise and delay helper. |
| 81 | Opens idempotent job-submission transport. |
| 82 | Limits a call to three attempts with the listed delays. |
| 83 | Waits cancellably before subsequent attempts. |
| 84 | Prevents a POST after cancellation. |
| 85 | Begins an individual attempt. |
| 86 | Sends the stable request to the jobs endpoint and types its envelope. |
| 87 | Uses the already-serialized body unchanged with JSON headers and signal. |
| 88 | Closes fetch options/call. |
| 89 | Returns the acknowledged safe job. |
| 90 | Catches the attempt's transport/HTTP error. |
| 91 | Stops on cancellation, permanent error, or final permitted attempt. |
| 92-93 | Close catch and the bounded loop. |
| 94 | Defensive unreachable fallback if no iteration returns/throws. |
| 95 | Closes submission transport. |
| 96 | Opens polling-delay calculation. |
| 97 | Stops at five failures; otherwise exponentially backs off with a 60-second ceiling. |
| 98 | Closes polling-delay calculation. |
| 100 | Opens public Storage endpoint validation/construction. |
| 101 | Rejects missing configuration instead of inventing an endpoint. |
| 102 | Parses the configured origin. |
| 103 | Recognizes explicit loopback development hosts. |
| 104 | Rejects insecure nonlocal origins, embedded credentials, queries, fragments and path-bearing configuration. |
| 105 | Provides a configuration error without exposing configuration contents. |
| 106 | Closes validation. |
| 107 | Uses Supabase's direct Storage hostname for standard project URLs. |
| 108 | Appends the official resumable endpoint path. |
| 109 | Closes endpoint construction. |
| 110 | Opens creation of scoped TUS options. |
| 111 | Validates/builds the endpoint using the helper. |
| 112 | Requires both the reserved path and its signed token. |
| 113 | Starts the options object. |
| 114 | Sets endpoint, six-MiB chunk ceiling and three bounded retry delays. |
| 115 | Uses only the reservation signature for authorization and allows bytes in creation. |
| 116 | Disables persisted resume fingerprints and requests cleanup on success. |
| 117 | Supplies bucket/path/content type/cache metadata; the token is not metadata. |
| 118 | Opens the pre-request destination guard. |
| 119 | Parses the actual outbound URL, including resumed Location requests. |
| 120 | Parses the configured trusted endpoint for comparison. |
| 121 | Allows only its origin and exact resumable path or descendants. |
| 122 | Rejects an unexpected destination before forwarding the signature. |
| 123-124 | Close the destination check and hook. |
| 125 | Opens TUS retry classification. |
| 126 | Reads HTTP status, using zero for transport failure. |
| 127 | Retries only network/408/423/429/5xx failures within the configured delays. |
| 128-130 | Close retry hook, options object and function. |
| 131 | Opens the promise adapter for a reusable in-memory Upload instance. |
| 132 | Creates the transfer-completion promise. |
| 133 | Rejects pre-cancelled runs. |
| 134 | Removes the cancellation listener before settling success/error. |
| 135 | Pauses with abort(false), retaining remote partial data and the instance's URL for same-tab resume. |
| 136 | Forwards actual byte events only while this run is not cancelled. |
| 137 | Resolves only on the TUS success callback. |
| 138 | Converts upload errors to safe text without exposing a signed URL/header. |
| 139 | Registers one cancellation listener for the run. |
| 140 | Starts or resumes the same Upload object. |
| 141-142 | Close the promise and adapter. |
| 143 | Opens explicit browser download initiation. |
| 144 | Resolves an authorized URL against the current origin if needed. |
| 145 | Rejects unsafe schemes and cross-origin insecure HTTP. |
| 146 | Creates a temporary anchor, not a stored download record. |
| 147 | Assigns URL/name and suppresses opener/referrer exposure. |
| 148 | Appends, activates and removes the anchor immediately. |
| 149 | Closes download initiation. |

### `/Users/softage/Designer Projects/starter/cadmium/src/components/job-provider.tsx`

| Line | Explanation |
|---|---|
| 1 | Marks this as a client component because polling depends on browser lifecycle. |
| 2 | Imports context, state, refs and lifecycle/memoization hooks. |
| 3 | Imports app-router links. |
| 4 | Reuses the existing icon library for the bell. |
| 5 | Reads the existing auth context, without creating another auth client. |
| 6 | Imports shared API/retry helpers and response types. |
| 8 | Stores a resource's account/path key, optional confirmed data/error and loading flag. |
| 9 | Opens the reusable visible-only polling hook with a six-second default and optional stopping predicate. |
| 10 | Reads the current signed-in user. |
| 11 | Namespaces resource state by user identity and endpoint. |
| 12 | Holds a manual-refresh generation. |
| 13 | Initializes an unbound empty resource. |
| 14 | Keeps the latest stop predicate without restarting polling on every render. |
| 15 | Exposes a stable explicit-refresh callback. |
| 16 | Opens the resource lifecycle effect. |
| 17 | Does no work for disabled features or guests. |
| 18 | Initializes disposal, terminal/exhausted and consecutive-failure state. |
| 19 | Holds one scheduled timer and the current request controller. |
| 20 | Retains data only when its account/path key is unchanged, then marks loading. |
| 21 | Opens one poll attempt. |
| 22 | Avoids network work after disposal, stop, or while hidden. |
| 23 | Gives this read its own controller. |
| 24 | Marks the current read active without discarding confirmed data. |
| 25 | Begins the read's error-handling block. |
| 26 | Calls the timed same-origin helper with cancellation. |
| 27 | Ignores results belonging to an aborted/disposed run. |
| 28 | Clears failure count on success and checks terminal/one-shot completion. |
| 29 | Replaces confirmed data and clears error/loading. |
| 30 | Catches read failures. |
| 31 | Suppresses lifecycle cancellation as a user error. |
| 32 | Increments only consecutive transport failures. |
| 33 | Stops on permanent errors or the fifth consecutive temporary failure. |
| 34 | Preserves confirmed data only for temporary failures and records a separate read error. |
| 35 | Begins scheduling cleanup. |
| 36 | Schedules the next bounded delay only for a live, uncancelled, nonterminal resource. |
| 37-38 | Close finally and the poll function. |
| 39 | Opens the visibility-change handler. |
| 40 | Removes a pending timer and aborts the current request when visibility changes. |
| 41 | Immediately checks again on returning visible, respecting the stop guard. |
| 42 | Closes visibility handling. |
| 43 | Subscribes to browser visibility changes. |
| 44 | Performs the initial visible read. |
| 45 | Disposes the effect, clearing timer/controller/listener. |
| 46 | Restarts only when account, resource, enablement, interval or refresh generation changes. |
| 47 | Returns data/errors only for the matching enabled account/path; exposes loading and refresh. |
| 48 | Closes the hook. |
| 50 | Types the notification array and server unread total. |
| 51 | Opens safe context defaults. |
| 52 | Defaults to no capability and disabled jobs. |
| 53 | Supplies a nonbreaking disabled-feature explanation. |
| 54 | Defaults to an empty/unloaded inbox without fabricated notifications. |
| 55 | Provides harmless refresh callbacks outside a mounted provider. |
| 56 | Closes context construction. |
| 57 | Opens the provider inside the existing auth provider. |
| 58 | Reads the account used to gate all background-job resources. |
| 59 | Loads capabilities once on successful response, using bounded polling only on transient failure. |
| 60 | Names the raw capability response. |
| 61 | Rejects malformed enablement/format containers instead of enabling broken globals. |
| 62 | Requires literal true to enable jobs. |
| 63 | Polls one shared inbox every 15 seconds only for an enabled signed-in account. |
| 64 | Selects checking versus unavailable/disabled explanatory copy. |
| 65 | Explains missing/unreachable capability while retaining old flows. |
| 66 | Explains a valid but disabled capability. |
| 67 | Shares capability, note, inbox and refresh controls with descendants. |
| 68 | Closes the provider. |
| 69 | Exports the small context-access hook. |
| 70 | Opens the authenticated header navigation component. |
| 71 | Reads existing auth. |
| 72 | Reads the shared inbox without adding another poller. |
| 73 | Renders no jobs bell for guests. |
| 74 | Bounds negative/missing unread counts to zero. |
| 75 | Links to Jobs with a full accessible unread label; caps only the visual badge at 99+. |
| 76 | Closes header navigation. |

### `/Users/softage/Designer Projects/starter/cadmium/src/components/background-upload.tsx`

| Line | Explanation |
|---|---|
| 1 | Enables client-side file access, state and effects. |
| 2 | Imports lifecycle, mutable refs and rendering state. |
| 3 | Imports navigation links. |
| 4 | Imports programmatic navigation after acknowledgment. |
| 5 | Imports only the TUS instance type up front. |
| 6 | Reuses existing source validation and placement types. |
| 7 | Imports shared safe API, submission, TUS and byte-progress helpers/types. |
| 9 | Adds a browser File to the existing source metadata shape. |
| 10 | Opens component props. |
| 11 | Accepts selected sources and current model/revision defaults from the existing page. |
| 12 | Accepts parent editing-lock and explicit local-fallback callbacks. |
| 13 | Closes props. |
| 14 | Defines the in-memory reservation, immutable request, file instances, TUS instances, completed count, byte counts and submission-boundary flag. |
| 15 | Opens the background form and destructures its inputs. |
| 16 | Creates the router used after job acknowledgment. |
| 17 | Initializes editable title and visibility from the existing upload page. |
| 18 | Initializes revision name/notes. |
| 19 | Separates displayed phase, currently active operation and reserved-input locking. |
| 20 | Tracks real sent bytes, safe error text and the acknowledged job ID. |
| 21 | Keeps transfer secrets and the active controller in memory, not persistent storage. |
| 22 | Tracks whether this component can still receive asynchronous updates. |
| 23 | Accepts late-loading revision defaults only before reserving an immutable transfer. |
| 24 | On disposal, marks inactive, aborts work, drops signed-transfer references and releases the parent lock. |
| 25 | Opens the page-close warning effect. |
| 26 | Installs no warning when there is no unresolved operation. |
| 27 | Requests the browser's standard before-unload confirmation. |
| 28 | Subscribes while transfer/submission remains unresolved. |
| 29 | Removes the listener on cleanup. |
| 30 | Re-evaluates the warning when lock state changes. |
| 31 | Sums the actual selected file sizes as the progress denominator. |
| 32 | Opens the form's start/resume/resubmit handler. |
| 33 | Prevents browser form navigation. |
| 34 | Prevents concurrent starts or resubmission after acknowledgment. |
| 35 | Creates this action's abort controller and synchronously locks concurrent calls. |
| 36 | Marks active, locks details/placements and clears the old error. |
| 37 | Begins guarded transfer/submission work. |
| 38 | Reserves only when this page has no existing reservation. |
| 39 | Displays the reservation phase without invented progress. |
| 40 | Reuses source validation, retaining name/size/units/vectors/order. |
| 41 | Requests server processing and original-only signed source targets, with revision metadata. |
| 42 | Stops before using a response if the action was cancelled. |
| 43 | Requires an ID and exactly one valid signed source target per selected file; extra GLB/thumbnail targets are rejected. |
| 44 | Snapshots the small title/visibility helper object. |
| 45 | Creates the request key/body exactly once and retains this reservation/files/transfer state in memory. |
| 46 | Closes initial-reservation setup. |
| 47 | Names the existing transfer for both first run and resume. |
| 48 | Skips byte transfer entirely when every original is already acknowledged. |
| 49 | Displays the upload phase. |
| 50 | Lazily imports the actual TUS runtime only for transfer. |
| 51 | Honors cancellation during dynamic import. |
| 52 | Starts at the first source not yet acknowledged. |
| 53 | Reads that source without changing its file or metadata. |
| 54 | Creates each Upload once from its own signed target; resume reuses the same object. |
| 55 | Awaits TUS success and updates aggregate bytes from actual per-file progress events. |
| 56 | Checks cancellation at the transfer/acknowledgment boundary. |
| 57 | Records the full acknowledged source size and advances completed-source count. |
| 58 | Updates aggregate bytes after storage confirmation. |
| 59-60 | Close source iteration and the incomplete-transfer branch. |
| 61 | Checks cancellation immediately before creating processing work. |
| 62 | Displays stored/waiting-for-job state and records that submission may now have reached the backend. |
| 63 | Submits the retained key/body through bounded retry transport. |
| 64 | Ignores an acknowledgment from an action cancelled on page disposal. |
| 65 | Stores the acknowledged job, permits leaving and releases editing locks. |
| 66 | Opens the durable job URL. |
| 67 | Catches transfer/submission problems. |
| 68 | Avoids updates after unmount/account change. |
| 69 | Describes cancellation as unqueued only when no processing submission was attempted. |
| 70 | Separates uncertain job acknowledgment, resumable storage interruption and initial reserve error; never displays raw signed-upload errors. |
| 71 | Releases locks when no reservation exists, allowing local fallback. |
| 72 | Starts operation cleanup. |
| 73 | Clears active-operation state only for this still-mounted action. |
| 74-75 | Close finally and the submit handler. |
| 76 | Opens explicit unqueued-transfer discard. |
| 77 | Refuses discard while busy or after a possibly accepted submission. |
| 78 | Drops memory references, resets display/bytes/error and unlocks selection; backend cleanup owns abandoned remote objects. |
| 79 | Closes discard. |
| 80 | Opens a named accessible background-upload section. |
| 81 | Identifies the supported STEP background workflow. |
| 82 | States the storage-plus-job acknowledgment condition for leaving. |
| 83 | Explicitly limits resume to the current page and promises in-app notifications only. |
| 84 | Connects the form to the start/resume handler. |
| 85 | Freezes metadata once reserved. |
| 86 | Labels, requires and length-limits model title input. |
| 87 | Labels the three visibility choices and forbids changing inherited revision visibility. |
| 88 | For revisions, explains retained identity and supplies bounded name/notes inputs. |
| 89 | Closes the locked field group. |
| 90 | Opens the live transfer-only status panel after work starts. |
| 91 | Displays reservation, transfer, paused, stored/uncertain or acknowledged phases honestly. |
| 92 | Uses byte value/max in a native, labelled progress element. |
| 93 | Displays exact byte counts and the derived floored percentage. |
| 94 | Explicitly distinguishes 100% bytes sent from storage/job acknowledgment. |
| 95 | Closes transfer status. |
| 96 | Shows submission actions only until a job is acknowledged. |
| 97 | Uses one guarded submit button for start, in-tab resume or same-request resend. |
| 98 | Allows transfer cancellation but checks the live submission boundary before aborting. |
| 99 | Allows explicit discard only for idle, never-submitted transfers. |
| 100 | Offers the old local workflow only when no reserved inputs are locked. |
| 101 | Closes the action group. |
| 102 | Announces safe errors and explains that uncertain acknowledgment retries preserve attempts/key/details. |
| 103 | Gives an explicit link to the acknowledged job or Jobs workspace. |
| 104-106 | Close form, section and component. |

### `/Users/softage/Designer Projects/starter/cadmium/src/components/job-download.tsx`

| Line | Explanation |
|---|---|
| 1 | Declares browser-interactive UI. |
| 2 | Imports lifecycle, accessible unique IDs, refs and state. |
| 3 | Imports the recovery link to Jobs. |
| 4 | Imports navigation after accepted submission. |
| 5 | Reuses dropdown/download icons. |
| 6 | Reads existing authentication and toast behavior. |
| 7 | Reads the shared capability without another API call. |
| 8 | Imports safe errors and stable job submission helpers. |
| 10 | Types model/version/sample inputs and the untouched legacy direct callback. |
| 11 | Opens the public wrapper. |
| 12 | Reads the current account. |
| 13 | Keys the inner component by account/model/version, preventing request reuse across those identities. |
| 14 | Closes the wrapper. |
| 15 | Opens the keyed download control. |
| 16 | Gets auth, notifications, capability, fallback copy and router. |
| 17 | Tracks disclosure state, active submission and user-visible error. |
| 18 | References the disclosure, focus-return trigger and in-flight action. |
| 19 | Keeps one immutable request per format during this component's lifetime. |
| 20 | Creates the disclosure ID and enables queueing only for signed-in, enabled, non-sample requests. |
| 21 | Aborts unresolved submission when the keyed component unmounts. |
| 22 | Opens disclosure event wiring. |
| 23 | Avoids global listeners for a closed disclosure. |
| 24 | Closes on outside pointer input. |
| 25 | Closes on Escape and returns keyboard focus to the trigger. |
| 26 | Registers outside/keyboard listeners. |
| 27 | Removes both listeners on cleanup. |
| 28 | Rewires only when disclosure state changes. |
| 29 | Opens format selection. |
| 30 | Blocks concurrent queued submissions. |
| 31 | Branches to the existing direct behavior when queueing is inapplicable. |
| 32 | Closes the direct-download disclosure. |
| 33 | Explains unavailable/disabled jobs for signed-in non-sample fallback. |
| 34 | Invokes the retained direct callback with the original-format flag, then stops. |
| 35 | Closes direct fallback. |
| 36 | Creates and records a cancellable queue submission. |
| 37 | Reuses an existing format request or generates exactly one model/version/format key/body. |
| 38 | Disables competing actions and clears the previous error. |
| 39 | Begins guarded submission. |
| 40 | Runs bounded submission retries using the retained object. |
| 41 | Announces preparation, not disk saving, and navigates to the acknowledged job. |
| 42 | Catches transport/server rejection. |
| 43 | Shows safe recovery instructions and explicitly states that reselecting this format reuses its request. |
| 44 | Begins action cleanup. |
| 45 | Releases the action lock if the component was not disposed. |
| 46-47 | Close finally and format selection. |
| 48 | Opens the existing-design dropdown wrapper. |
| 49 | Provides an accessible expanded/controls trigger. |
| 50 | Names the open format-button group without pretending it implements menu-specific arrow-key behavior. |
| 51 | Explains queued, disabled/unavailable or direct behavior before selection. |
| 52 | Queues/directly downloads GLB; disables while busy or checking relevant capability. |
| 53 | Does the same for the actual original-format label. |
| 54 | Announces request transport activity without a fake processing percentage. |
| 55 | Shows safe submission errors and the recovery Jobs link. |
| 56-58 | Close disclosure, wrapper and component. |

### `/Users/softage/Designer Projects/starter/cadmium/src/components/job-card.tsx`

| Line | Explanation |
|---|---|
| 1 | Enables interactive action controls. |
| 2 | Imports action state, cancellation refs and cleanup. |
| 3 | Imports model/job navigation links. |
| 4 | Reuses existing action icons. |
| 5 | Reuses existing in-app toast feedback. |
| 6 | Imports stage/status, safe error, API and explicit-download helpers/types. |
| 8 | Opens a reusable list/detail card with a parent refresh callback. |
| 9 | Reads toast behavior. |
| 10 | Holds the current action name and separate action error. |
| 11 | Provides a synchronous single-action lock/controller. |
| 12 | Aborts outstanding action transport when the card unmounts. |
| 13 | Projects the honest stage and resolves the existing published model ID. |
| 14 | Opens the cancel/get-download action handler. |
| 15 | Rejects overlapping actions. |
| 16 | Creates the action's cancellation handle. |
| 17 | Shows activity and clears an old action error. |
| 18 | Begins guarded action transport. |
| 19 | Selects cancellation behavior. |
| 20 | Posts the required empty JSON cancellation body for this exact job. |
| 21 | Announces acknowledgment and refreshes server truth rather than optimistically marking cancelled. |
| 22 | Selects explicit download authorization instead. |
| 23 | Fetches one fresh URL/name only in response to the user's click. |
| 24 | Immediately opens the returned link and accurately describes browser-controlled saving. |
| 25 | Closes action-kind branching. |
| 26 | Catches action failure. |
| 27 | Displays safe status-derived error unless lifecycle cancellation caused it. |
| 28 | Begins cleanup. |
| 29 | Releases the live action lock and activity label. |
| 30-31 | Close cleanup and the action handler. |
| 32 | Chooses an explanatory stage list for model versus download work, never numerical progress. |
| 33 | Names the card accessibly using safe job identity/kind. |
| 34 | Displays kind, shortened ID/link and live authoritative stage. |
| 35 | Displays creation time and server-owned attempt counters. |
| 36 | In detail mode, lists stages with aria-current on the current label only. |
| 37 | Explains server continuation/bounded worker retry and hidden-tab polling pause. |
| 38 | Distinguishes model-ready from download-prepared-without-disk-save. |
| 39 | Explains real terminal failure without resetting attempts and allows only a bounded safe error-code reference. |
| 40 | Displays confirmed cancellation. |
| 41 | Displays confirmed expiry. |
| 42 | Shows supplied expiry time and reiterates fresh authorization on access. |
| 43 | Opens the action group. |
| 44 | Offers cancellation only for nonterminal jobs, with busy protection. |
| 45 | Offers Get download only for succeeded download jobs, with fresh-access activity feedback. |
| 46 | Opens the existing model link only for succeeded model jobs with an ID. |
| 47 | Closes actions. |
| 48 | Announces separate action errors without altering confirmed worker state. |
| 49-50 | Close article and component. |

### `/Users/softage/Designer Projects/starter/cadmium/src/components/notification-inbox.tsx`

| Line | Explanation |
|---|---|
| 1 | Enables client-side mark-read behavior. |
| 2 | Imports cancellation/lifecycle/state hooks. |
| 3 | Imports links from notifications to their jobs. |
| 4 | Consumes the shared inbox resource. |
| 5 | Imports safe JSON action and error helpers. |
| 7 | Opens the inbox component. |
| 8 | Reads records/read error/loading and the shared refresh callback. |
| 9 | Tracks the active notification and action error separately from polling errors. |
| 10 | Holds a controller/synchronous mark-read lock. |
| 11 | Cancels unfinished transport on unmount or account-key replacement. |
| 12 | Opens explicit mark-read. |
| 13 | Blocks simultaneous duplicate actions. |
| 14 | Creates and records the controller. |
| 15 | Displays saving for the selected item and clears the previous action error. |
| 16 | Begins guarded transport. |
| 17 | Posts the required empty JSON body to this notification's read endpoint. |
| 18 | Refreshes the authoritative inbox/unread total after success. |
| 19 | Catches action failure. |
| 20 | Displays only a safe non-disposal error. |
| 21 | Begins cleanup. |
| 22 | Releases the action lock and saving label while still mounted. |
| 23-24 | Close cleanup and mark-read. |
| 25 | Opens the named section and stable in-page anchor. |
| 26 | Displays the in-app heading and server unread total. |
| 27 | States the 50-item window and absence of email/push. |
| 28 | Explains temporary inbox read trouble and offers bounded manual refresh. |
| 29 | Announces initial loading only when neither data nor error exists. |
| 30 | Distinguishes an actually empty inbox from loading. |
| 31 | Renders at most 50 keyed notifications, styling unread items. |
| 32 | Escapes notification text through React, links to the job and provides semantic/localized time. |
| 33 | Offers explicitly labelled Mark read only for unread items and prevents overlapping requests. |
| 34 | Closes item iteration and list. |
| 35 | Announces mark-read errors separately. |
| 36-37 | Close the section and component. |

### `/Users/softage/Designer Projects/starter/cadmium/src/components/job-workspace.tsx`

| Line | Explanation |
|---|---|
| 1 | Declares the authenticated, polling client workspace. |
| 2 | Imports internal links. |
| 3 | Reuses the unchanged platform header design. |
| 4 | Reads existing authentication/readiness. |
| 5 | Imports shared capability and visible-only resource hooks. |
| 6 | Imports the common job card. |
| 7 | Imports the shared in-app inbox UI. |
| 8 | Imports safe errors, terminal detection and Job typing. |
| 10 | Opens a shared list/detail workspace, selected by optional ID. |
| 11 | Reads user and auth initialization state. |
| 12 | Reads feature availability, useful copy and explicit capability refresh. |
| 13 | Loads only authenticated/enabled jobs; stops detail polling at terminal state, but keeps list discovery active. |
| 14 | Normalizes a detail envelope or bounds the latest list to 50. |
| 15 | Constructs a same-site post-sign-in destination. |
| 16 | Opens the common header and styled main landmark. |
| 17 | Selects list/detail headings and describes preparation versus disk saving. |
| 18 | Provides upload/all-jobs navigation and an inbox anchor where applicable. |
| 19 | Separates auth-loading, guest sign-in, disabled/unavailable capability, and enabled UI without leaking another account's data. |
| 20 | Names the job region appropriately for list or detail. |
| 21 | Displays the bounded-list/confirmed-state heading and busy-guarded Refresh jobs. |
| 22 | Shows safe read errors separately from job status and explains manual recovery. |
| 23 | Announces initial data loading. |
| 24 | Displays a genuine no-jobs state only after a successful empty response. |
| 25 | Keys cards by account/job and wires their cancellation refresh back to the resource. |
| 26 | Closes the job region. |
| 27 | Mounts one account-keyed inbox only on the list page. |
| 28-30 | Close authenticated content, main/fragment and component. |

### `/Users/softage/Designer Projects/starter/cadmium/src/app/jobs/page.tsx`

| Line | Explanation |
|---|---|
| 1 | Imports the shared jobs workspace. |
| 2 | Supplies the app-router page title. |
| 3 | Renders list/inbox mode without an ID. |

### `/Users/softage/Designer Projects/starter/cadmium/src/app/jobs/[id]/page.tsx`

| Line | Explanation |
|---|---|
| 1 | Imports the shared workspace rather than duplicating client state. |
| 2 | Supplies the detail page title. |
| 3 | Uses the existing Next async-params page convention. |
| 4 | Resolves the route's job ID. |
| 5 | Passes that ID into authenticated detail mode. |
| 6 | Closes the page component. |

### `/Users/softage/Designer Projects/starter/cadmium/src/app/jobs.css`

Every selector is scoped to the added job UI, apart from narrowly scoped signed-in header layout adjustments. Existing semantic theme variables and native focus behavior are reused.

| Line | Explanation |
|---|---|
| 1 | Centers the jobs workspace with bounded width and existing-style page spacing. |
| 2 | Separates page heading from navigation/content. |
| 3 | Gives job/upload explanatory text readable line height and theme-aware muted color. |
| 4 | Allows grid/flex content to shrink instead of forcing horizontal overflow. |
| 5 | Makes action groups wrap with consistent alignment/gaps. |
| 6 | Aligns section headings, counts and refresh controls. |
| 7 | Uses the site's restrained heading weight/spacing. |
| 8 | Vertically spaces job cards with a simple grid. |
| 9 | Shares semantic surface, border, radius and padding across new panels. |
| 10 | Separates card identity from its stage badge. |
| 11 | Styles the compact uppercase job-kind eyebrow. |
| 12 | Sizes the short job title. |
| 13 | Aligns the title link and external-arrow icon. |
| 14 | Spaces descriptions and wraps long references safely. |
| 15 | Makes metadata secondary to status and actions. |
| 16 | Styles stage labels as compact, nonwrapping text pills. |
| 17 | Uses the existing accent to distinguish ready. |
| 18 | Adds a dashed border for failed/expired, not color alone. |
| 19 | Wraps the semantic stage list without a progress-bar metaphor. |
| 20 | Gives each stage a small outlined chip. |
| 21 | Highlights the aria-current stage using theme-aware accent tokens. |
| 22 | Avoids excess bottom spacing inside cards. |
| 23 | Keeps new error copy readable with the theme's text token. |
| 24 | Separates inbox from jobs and preserves anchor clearance. |
| 25 | Removes redundant top margin within the inbox panel. |
| 26 | Styles the server unread count as quiet metadata. |
| 27 | Resets list bullets/padding while preserving semantic list markup. |
| 28 | Separates notification rows and aligns each action. |
| 29 | Allows long notification messages to wrap within the panel. |
| 30 | Sets notification-link text size. |
| 31 | Places semantic timestamps below their messages. |
| 32 | Distinguishes unread notification links with the existing accent. |
| 33 | Prevents Mark read controls collapsing horizontally. |
| 34 | Anchors the unread badge to a nonshrinking header bell. |
| 35 | Positions/sizes a compact contrasting count badge. |
| 36 | Separates the background form from existing source controls. |
| 37 | Spaces the form's expectation/limitation paragraphs. |
| 38 | Makes the metadata fieldset a borderless stacked group that can shrink responsively. |
| 39 | Visually indicates that reserved metadata is locked, in addition to native disabled semantics. |
| 40 | Avoids double margins around upload actions. |
| 41 | Allows longer resume/request labels to wrap in narrow forms. |
| 42 | Separates and stacks byte-transfer status with a border and readable spacing. |
| 43 | Gives the native byte progress element a theme-aware accent. |
| 44 | Styles byte output and the acknowledgment warning as wrapping helper text. |
| 45 | Bounds the viewer dropdown to the viewport width. |
| 46 | Makes queue/direct/fallback explanations wrap within that dropdown. |
| 47 | Pads and wraps download-request error copy. |
| 48 | Gives new action controls a 40px minimum interaction height. |
| 49 | Starts the existing site's mobile breakpoint adjustments. |
| 50 | Uses percentage side padding on small screens. |
| 51 | Reduces page heading size for mobile. |
| 52 | Reduces panel padding without removing borders/spacing. |
| 53 | Stacks notification text and action instead of squeezing either. |
| 54 | Slightly reduces job title size. |
| 55 | Fits stage badges alongside titles. |
| 56 | Lets a signed-in header with a bell wrap naturally instead of overflowing a fixed height. |
| 57 | Places the existing main navigation on a second row; it remains available. |
| 58 | Keeps account/theme/bell actions right aligned. |
| 59 | Preserves the viewer's compact header minimum. |
| 60 | Closes the mobile breakpoint. |
| 61 | Starts the narrow-phone adjustments. |
| 62 | Hides only the account trigger's visible name, retaining avatar, accessible account label and the untouched account-menu name. |
| 63 | Lets section headings/counts wrap rather than overlap. |
| 64 | Closes the narrow-phone breakpoint. |

### `/Users/softage/Designer Projects/starter/cadmium/src/components/upload.tsx`

Only these lines changed; local conversion, preview, placement math, reserve/finalize and legacy upload code are otherwise retained.

| Line | Explanation |
|---|---|
| 14 | Imports the isolated background-transfer form. |
| 15 | Imports the shared capability context. |
| 16 | Imports public-origin validation and all-STEP selection checking. |
| 28 | Reads capability/availability state and fallback copy. |
| 29 | Remembers an explicit or already-started local preparation choice. |
| 30 | Checks only the public Storage URL; catches invalid/missing configuration so the old UI remains usable. |
| 31 | Selects background UI only for signed-in eligible originals, configured storage and no local choice/existing conversion. |
| 32 | Explains local selection, capability checking/disablement, storage misconfiguration or unsupported formats before the user acts. |
| 37 | Adds resetting localMode when selection is invalidated; every existing preview/history/progress reset remains unchanged. |
| 53 | Latches localMode before beginning the existing worker flow so late capability recovery cannot replace an active local preparation. |
| 91 | Displays the useful signed-in status note using existing notice styling. |
| 92 | Adds disabled=busy to the existing file input; accepted formats, label, selection handler and surrounding layout remain unchanged. |
| 96 | Adds !background to the existing Prepare-button condition; undo/redo and local visual placement preview remain unchanged. |
| 97 | Mounts an account-keyed background form with the original ordered source objects and revision defaults; parent busy locks selection/placements and explicit local fallback is available. |
| 100 | Hides the old local conversion/progress panel during background transfer; legacy errors, cancellation and format badges are otherwise unchanged. |
| 101 | Updates only the final help sentence to distinguish eligible background STEP/STP from other local formats; the original privacy/coordinate notes and surrounding structure remain unchanged. |

### `/Users/softage/Designer Projects/starter/cadmium/src/components/model-viewer.tsx`

The pre-existing `apiJson` migration for bookmarks/annotations was read and preserved, not authored here.

| Line | Explanation |
|---|---|
| 16 | Imports the new queue-aware download disclosure. |
| 49 | Removes only the old downloadOpen state; info/help/bookmark state remains unchanged because the new control owns disclosure state. |
| 149 | Replaces only the old Download dropdown with JobDownload, passing canonical model ID, displayed nullable version, local-sample identity, original format and the existing direct callback. Breadcrumb, visibility label and Save control remain unchanged. |

One deleted line formerly called `setDownloadOpen(false)` at the start of the direct `download` function (now beginning at line 111). Closing the disclosure is now the new control's responsibility. **The remaining direct-download function is unchanged**, preserving guest authorization and multi-source ZIP behavior.

### `/Users/softage/Designer Projects/starter/cadmium/src/components/platform-header.tsx`

| Line | Explanation |
|---|---|
| 8 | Imports the authenticated jobs/inbox navigation component. |
| 12 | Inserts JobNavigation immediately before the existing AccountNav; theme toggle, Upload link and account-menu implementation are retained. |

### `/Users/softage/Designer Projects/starter/cadmium/src/app/layout.tsx`

| Line | Explanation |
|---|---|
| 7 | Loads the new scoped styles after the existing stylesheet stack. |
| 8 | Imports the shared jobs provider. |
| 16 | Wraps the existing ErrorMonitor/children with JobProvider inside the existing auth Providers, retaining the document/body/theme setup and metadata. |

### `/Users/softage/Designer Projects/starter/cadmium/package.json`

| Line | Explanation |
|---|---|
| 8 | Opens the existing scripts object; only one script is added by the verification follow-up. |
| 9-11 | Preserve legacy dev/build/start commands and their port/webpack settings. Jobs tests do not use or change these root build outputs. |
| 12-14 | Preserve normal TypeScript, Vitest and legacy Playwright scripts. The jobs spec is separated in configuration, not hidden by a shell test filter. |
| 15 | Add `test:jobs`, selecting the new root production-fixture Playwright config explicitly. No environment/credential loader or remote URL is included. |
| 16-17 | Preserve sample/thumbnail generator commands; this follow-up does not execute them. |
| 18-20 | Preserve existing explicit dotenv-based seed, DB-check and live-test commands, but **do not run them** in local fixture verification or CI. No production authorization is implied by their presence. |
| 21 | Close the scripts object and retain its JSON separator. |
| 43 | Earlier frontend dependency change: separator after unchanged Three.js; now shifted one line by the added test script. |
| 44 | Earlier frontend exact tus-js-client 4.3.1 pin, unchanged by this follow-up. No npm dependency versions change. |

### `/Users/softage/Designer Projects/starter/cadmium/package-lock.json`

This is the **generated dependency record** from the earlier frontend dependency work, produced by npm's lockfile-only install. Its changed root dependency line mirrors the exact 4.3.1 pin. Its additional package records describe TUS and its transitive base64/buffer/URL parsing, error aggregation, throttling/de-duplication and Node-side file-lock dependencies. Each `version` fixes a resolved release; `resolved` identifies the public npm artifact; `integrity` verifies the artifact; `license`, `engines` and `funding` preserve upstream metadata; each `dependencies` object records that package's dependency edges. Opening/closing braces and separators structure those generated records. Existing resolved package versions are retained. The verification follow-up leaves this file byte-for-byte unchanged because package scripts are not dependency-lock data. Generated checksums are not reproduced line by line.

### `/Users/softage/Designer Projects/starter/cadmium/tests/unit/jobs.test.ts`

| Line | Explanation |
|---|---|
| 1 | Imports Vitest grouping, assertions, mocks and cleanup. |
| 2 | Imports TUS types for typed helper stubs without making real transfers. |
| 3 | Imports the actual production helpers being tested. |
| 5 | Restores timers and globals after every case so tests cannot contaminate one another. |
| 6 | Opens stage/progress contract tests. |
| 7 | Parameterizes the authoritative non-running statuses against a stale converting stage. |
| 8 | Asserts that status wins. |
| 9 | Closes the parameterized status case. |
| 10 | Parameterizes every normal running worker stage. |
| 11 | Asserts that each confirmed stage is projected unchanged. |
| 12 | Closes that stage case. |
| 13 | Opens terminal-state consistency tests. |
| 14 | Proves a running job cannot become ready just because its stage says ready. |
| 15 | Proves an unknown stage falls back conservatively. |
| 16 | Proves succeeded becomes ready despite stale publishing stage. |
| 17 | Proves retrying is not terminal. |
| 18 | Verifies every true terminal status. |
| 19 | Closes terminal-state tests. |
| 20 | Opens background-upload eligibility tests. |
| 21 | Defines an enabled all-STEP/STP fixture capability. |
| 22 | Accepts mixed-case supported extensions. |
| 23 | Rejects a STEP/STL mixture. |
| 24 | Rejects an empty selection. |
| 25 | Rejects a disabled capability. |
| 26 | Rejects absent capability. |
| 27 | Rejects missing resumable support. |
| 28 | Closes eligibility tests. |
| 29 | Opens exact-byte fraction/bounds tests. |
| 30 | Checks a repeating fraction is floored to two decimals. |
| 31 | Prevents unfinished bytes rounding up to 100%. |
| 32 | Allows exactly complete bytes to report 100%. |
| 33 | Bounds over-reported counts to the selected total. |
| 34 | Bounds negative counts to zero. |
| 35 | Handles an empty total without division by zero. |
| 36-37 | Close byte tests and the stage/progress group. |
| 38 | Opens request identity/retry tests. |
| 39 | Defines the lost-response immutability test. |
| 40 | Uses fake timers so backoff is tested without real waiting. |
| 41 | Creates mutable caller metadata. |
| 42 | Creates a stable request with a deterministic test key. |
| 43 | Mutates the caller's original object after serialization. |
| 44 | Simulates one lost response followed by an accepted job. |
| 45 | Replaces fetch only in the test environment. |
| 46 | Starts production submission logic with a real controller signal. |
| 47 | Advances all retry timers. |
| 48 | Verifies recovery returns the acknowledged job. |
| 49 | Verifies exactly two calls were needed. |
| 50 | Examines every actual attempt. |
| 51 | Requires byte-for-byte identical serialized body. |
| 52 | Requires same-origin credential scope. |
| 53 | Requires the original title, same key and reservation-only model input. |
| 54 | Closes attempt inspection. |
| 55 | Verifies the request envelope is frozen. |
| 56 | Closes lost-response recovery. |
| 57 | Opens automatic-exhaustion/manual-resend identity testing. |
| 58 | Enables deterministic retry timing. |
| 59 | Simulates persistent temporary 503 failures. |
| 60 | Installs the fetch fixture. |
| 61 | Creates one immutable version-pinned original-download request. |
| 62 | Captures the eventual rejection as a value for timer-safe assertions. |
| 63 | Advances through automatic retries. |
| 64 | Requires a status error after exactly three attempts. |
| 65 | Makes the next explicit attempt succeed. |
| 66 | Resends the same retained request and checks its acknowledgment. |
| 67 | Verifies all automatic and manual attempts used one unique body. |
| 68 | Closes that case. |
| 69 | Opens permission/no-secret-error behavior testing. |
| 70 | Supplies a deliberately secret-like response body with 403. |
| 71 | Installs that fetch fixture. |
| 72 | Requires a permanent 403 rejection for a nullable-version GLB request. |
| 73 | Verifies no permission retry occurred. |
| 74 | Requires clear revoked-access wording. |
| 75 | Requires clear expired-result wording. |
| 76 | Proves arbitrary error text is not echoed. |
| 77 | Proves network loss is not labelled job failure. |
| 78 | Closes safe-error tests. |
| 79 | Opens cancellation-during-backoff testing. |
| 80 | Enables fake timers. |
| 81 | Simulates an offline initial request. |
| 82 | Creates the cancellation controller. |
| 83 | Starts the real submission helper and captures its rejection. |
| 84 | Reaches the scheduled retry, aborts, then advances all remaining timers. |
| 85 | Requires AbortError and no second POST. |
| 86 | Closes cancellation testing. |
| 87 | Opens pure polling-backoff validation. |
| 88 | Verifies 6/12/24/48/60 seconds and stop at five failures. |
| 89 | Closes polling-backoff validation. |
| 90 | Opens request-signal/cache verification. |
| 91 | Installs a successful response fixture. |
| 92 | Calls the API helper with a real signal and then aborts it. |
| 93 | Proves cancellation reaches the combined fetch signal. |
| 94 | Requires no-store caching. |
| 95-96 | Close the cache test and request group. |
| 97 | Opens signed TUS option/lifecycle tests. |
| 98 | Defines scoped authorization/chunk/persistence assertions. |
| 99 | Builds real production options from an invented reserved target. |
| 100 | Requires the direct Supabase Storage endpoint. |
| 101 | Requires x-signature as the only authorization header. |
| 102 | Requires a 6 MiB chunk and the finite 1/3/7-second delays. |
| 103 | Requires disabled fingerprint persistence and success cleanup. |
| 104 | Requires the intended bucket and exact reserved source path. |
| 105 | Proves the signature is not copied into metadata. |
| 106 | Closes option testing. |
| 107 | Parameterizes missing, insecure, credential-bearing, query-bearing and path-bearing configuration. |
| 108 | Requires every unsafe origin fixture to be rejected. |
| 109 | Closes origin rejection. |
| 110 | Opens local-development and Location-scope testing. |
| 111 | Explicitly permits a loopback HTTP origin. |
| 112 | Constructs trusted hosted-origin options. |
| 113 | Extracts the actual TUS hook request type for minimal test doubles. |
| 114 | Rejects an attempted cross-origin resumed URL. |
| 115 | Accepts a Location below the trusted resumable endpoint. |
| 116 | Closes destination validation. |
| 117 | Opens same-instance in-tab cancellation/resume testing. |
| 118 | Creates a minimal typed callback holder. |
| 119 | Stubs start/abort while recording progress calls. |
| 120 | Creates the first run's controller. |
| 121 | Starts production runSignedUpload against the stub. |
| 122 | Proves byte events are forwarded, then cancels. |
| 123 | Requires AbortError and abort(false), not remote deletion. |
| 124 | Starts again using the same Upload object with a fresh run signal. |
| 125 | Fires success and proves the same object's start was called twice. |
| 126-127 | Close resume testing and the TUS group. |

### `/Users/softage/Designer Projects/starter/cadmium/tests/browser/jobs-fixture.ts`

This entire file is test-only. Its fake credentials and fake server results are never used by production UI code.

| Line | Explanation |
|---|---|
| 1 | Imports Playwright's Page type. |
| 2 | Uses the real safe API types for fixture records. |
| 3 | Exports deterministic invented job/model/version UUIDs for assertions. |
| 4 | Defines invented account/reservation UUIDs. |
| 5 | Restricts the fixture to loopback and a clearly fake Storage project host. |
| 6 | Opens fixture installation with signed-in mode enabled by default. |
| 7 | Generates current fixture timestamps. |
| 8 | Constructs a complete safe queued job record with bounded attempts. |
| 9 | Constructs one unread in-app notification. |
| 10 | Exposes controllable capability/failure/status state and records all relevant calls/errors/external attempts. |
| 11 | Constructs an invented user; the .test email is not a real account. |
| 12 | Gates fake session setup for guest cases. |
| 13 | Gives the fake session one hour of local validity. |
| 14 | Encodes a dummy JWT-shaped value with an intentionally fake signature. |
| 15 | Builds a Supabase-compatible fake session envelope without a real refresh credential. |
| 16 | Installs the session cookie only on the loopback test origin. |
| 17 | Closes signed-in setup. |
| 18 | Opts out of the existing diagnostic sender inside the fixture browser. |
| 19 | Records browser runtime exceptions instead of hiding them. |
| 20 | Holds simulated TUS offsets/lengths solely in test memory. |
| 21 | Intercepts browser requests before they reach real services. |
| 22 | Extracts URL/path/method for deterministic fixture routing. |
| 23 | Blocks and records every nonlocal/nonfixture origin. |
| 24 | Supplies fake Supabase getUser output without contacting Supabase. |
| 25 | Selects only the fake host's resumable endpoint. |
| 26 | Supplies fixture CORS and TUS protocol headers so the real browser TUS client can run. |
| 27 | Completes preflight locally. |
| 28 | Measures actual browser request-body bytes and headers. |
| 29 | Records each TUS request for chunk/auth/resume assertions. |
| 30 | Selects TUS creation handling. |
| 31 | Allocates a deterministic fake Location and reads declared upload length. |
| 32 | Stores bytes accepted during creation. |
| 33 | Acknowledges creation with Location and offset. |
| 34 | Closes creation handling. |
| 35 | Resolves a resumed/patch upload by its fake URL. |
| 36 | Returns uniform not-found for an unknown TUS object. |
| 37 | Returns accepted offset and total length for the real client's HEAD resume. |
| 38 | Selects PATCH continuation. |
| 39 | Can simulate temporary storage failure without advancing accepted bytes. |
| 40 | Advances the simulated acknowledged offset on success. |
| 41 | Returns the acknowledged offset and successful PATCH status. |
| 42-43 | Close PATCH and TUS routing. |
| 44 | Blocks any unhandled external fixture-host request instead of letting it escape. |
| 45 | Supplies the existing profile component with a matching fake account profile. |
| 46 | Supplies enabled/disabled/unavailable capability responses controlled by tests. |
| 47 | Supplies notification records and their server-style unread count. |
| 48 | Simulates a persistent mark-read acknowledgment. |
| 49 | Selects upload reservation handling. |
| 50 | Records the real posted reservation body for placement/revision assertions. |
| 51 | Generates only ordered source targets with unmistakably fake signatures. |
| 52 | Returns the existing reservation envelope and sources. |
| 53 | Closes reservation handling. |
| 54 | Selects job creation POSTs. |
| 55 | Records the exact posted body and reflects model/download kind in the result. |
| 56 | Optionally simulates a lost HTTP acknowledgment after accepting the request. |
| 57 | Returns the same job ID with 202 for duplicate recovery. |
| 58 | Closes creation handling. |
| 59 | Simulates authoritative cancellation without changing attempt counters. |
| 60 | Selects explicit download authorization. |
| 61 | Counts each access-link request, detecting unwanted automatic loops. |
| 62 | Returns a fresh local fixture URL/name or controlled revoked/expired status. |
| 63 | Closes link authorization. |
| 64 | Selects known list/detail reads. |
| 65 | Counts actual poll requests. |
| 66 | Can fail reads temporarily to test retained state/backoff. |
| 67 | Returns the correct list or detail envelope. |
| 68 | Closes job reads. |
| 69 | Selects the single fixture model. |
| 70 | Supplies existing viewer metadata/version/revision details and real local sample geometry, with a fake original endpoint. |
| 71 | Closes model routing. |
| 72 | Satisfies the preserved bookmark API contract. |
| 73 | Satisfies the preserved workspace component's collections/history/limits contract; this avoids unrelated fixture-induced viewer crashes. |
| 74 | Rejects unknown API routes locally, including foreign/unknown job IDs. |
| 75 | Supplies only fake attachment bytes with a download filename; no production file is requested. |
| 76 | Allows remaining local Next/static asset requests through. |
| 77 | Closes interception. |
| 78 | Returns controllable state to the browser test. |
| 79 | Closes fixture installation. |

### `/Users/softage/Designer Projects/starter/cadmium/tests/browser/jobs-server.ts`

| Line | Explanation |
|---|---|
| 1-4 | Import only Node filesystem/temp/path/subprocess helpers and the child-process type: recursive copy/removal, lstat for symlink refusal, private-directory creation and intentionally linked dependencies. |
| 6-12 | Resolve the checkout from this script and track only the owned copy, active child, first interruption, escalation timer and signal-failure status. No service configuration is read. |
| 13-22 | Signal only the active child-created process group via its negative PID. An already-gone group is harmless; every other signaling failure is reported with a fixed message and records a failing exit status. |
| 23-29 | Latch the first shutdown signal; if a child exists forward it and start one five-second SIGKILL escalation, unrefed so the timer cannot keep a finished runner alive. |
| 30-34 | Register SIGTERM/SIGINT before async setup, enter cleanup-protected code, create one unique OS-temp directory and print only its nonsecret evidence path. |
| 35-45 | Copy only src/public and four required frontend configuration/manifest files; check interruption between copies. Recursively exclude `.env*` names, reject source symlinks, retain every other asset including GLBs, and close the filter/copy loop. |
| 46-49 | Stop before further setup if interrupted; create private HOME/scratch subdirectories and intentionally link only installed root node_modules into the copy. Root source/config/build files are not linked or rewritten. |
| 50-57 | Build a new explicit environment: trusted Node/system executable paths, private HOME/TMPDIR, C locale/UTC, production mode, telemetry disabled, fixed local site origin and dummy public jobsfixture Supabase origin/anon key. No inherited env spread, proxy, backend/service/DB values or Node options. |
| 58-62 | Define one common phase runner, guard against starting after interruption, invoke the installed Next CLI with the current Node executable, private cwd, disabled stdin/inherited output and an owned detached process group, using the same clean env for both phases. |
| 63-70 | Await child close (not merely exit), retain a spawn-error indicator without raw error contents, forward any interruption observed at startup, and reject nonzero/signal exits unless shutdown was requested. Build failure cannot proceed to start. |
| 71-76 | In each phase's finally, kill only any lingering members of that owned process group, clear the escalation timer and child reference, then close the helper. This covers ordinary build exit and error paths. |
| 77-80 | Complete real production `build --webpack` first, stop if interrupted, then serve that compiled copy via `start --hostname 127.0.0.1 --port 5187`. Even an unexpected successful start-process exit is a fixture failure. |
| 81-91 | Outer finally recursively removes exactly the owned copy, including Next's generated config/types/cache; a nested finally clears timers/listeners and sets conventional 130/143 signal status or 1 for signal failures even if removal raises. No wildcard temp deletion or checkout mutation. |
| 92-93 | Close main and invoke it; failures emit the Error message only (or generic fallback), not a full stack, and set nonzero status rather than silently passing a failed build/server. |

### `/Users/softage/Designer Projects/starter/cadmium/playwright.jobs.config.ts`

| Line | Explanation |
|---|---|
| 1-3 | Import typed Playwright configuration/device emulation and OS-temp/path helpers; no auth configuration is loaded. |
| 5-7 | Fix the exact origin used by cookies/routes and select only the new jobs spec under the existing browser directory. |
| 8-9 | Disable parallel execution, use one worker, fail focused-only declarations, disable retries and bound tests/assertions to 90/15 seconds. A failed case cannot be converted to a flaky pass. |
| 10-11 | Store failure artifacts plus machine-readable JSON in OS temp and retain the readable list reporter. Neither uses root build output or the legacy result file. |
| 12-16 | Set Chromium/fixed base origin, block service workers to preserve route interception, retain failure screenshots/traces and the established software-WebGL launch flags, then close shared settings. |
| 17-20 | Declare `jobs-desktop` at 1440×1000 and `jobs-mobile` with Pixel 7 emulation; both run every jobs scenario, serially. |
| 21-25 | Own `node --import tsx tests/browser/jobs-server.ts` from the repo root, wait for the exact local jobs page, refuse listener reuse, allow 180 seconds for production build/start and 15 seconds for graceful SIGTERM cleanup. |
| 26 | Close/export the independent jobs configuration. |

### `/Users/softage/Designer Projects/starter/cadmium/playwright.config.ts`

Only line 3 changes; all legacy defaults/reporting stay intact. Complete small-config explanation:

| Line | Explanation |
|---|---|
| 1-2 | Preserve typed config import and default export. |
| 3 | Exclude **only** `jobs.spec.ts` from this unconfigured legacy frontend target; its full coverage is now provided by the separate production jobs config, not discarded. |
| 4 | Preserve the browser directory, serial one-worker policy and 90/15-second test/assertion budgets for legacy cases. |
| 5-6 | Preserve configurable legacy base URL/default localhost:5175, 1440×1000 viewport, software-WebGL flags and failure screenshots/traces. Jobs never inherit that base URL. |
| 7-8 | Preserve list/legacy JSON reporters and close/export the config. |

### `/Users/softage/Designer Projects/starter/cadmium/tests/jobs.playwright.config.ts`

Preserved, unmodified older alternate configuration; **not** the current package-script/CI target. Its server script now performs the production pipeline described above too. The root configuration is canonical because it is explicitly selected and independently separates legacy collection.

| Line | Explanation |
|---|---|
| 1 | Imports typed Playwright configuration and standard device emulation. |
| 2 | Uses the OS temporary directory for artifacts. |
| 3 | Builds platform-correct paths. |
| 4 | Opens the older alternate fixture-only configuration; the follow-up does not edit this file. |
| 5 | Selects only the new jobs spec, runs one worker and bounds each case. |
| 6 | Sets assertion timeout and temporary artifact/list-reporter output. |
| 7 | Uses loopback only, keeps failure screenshots/traces, and enables the existing software-WebGL testing path. |
| 8 | Runs both a wide desktop viewport and Pixel 7 emulation. |
| 9 | Preserves its older tsx-command/cwd/server readiness and 180-second startup/10-second graceful policy; current CI/script instead use the root config's explicit Node import and 15-second cleanup budget. |
| 10 | Closes/export the configuration. |

### `/Users/softage/Designer Projects/starter/cadmium/tests/browser/jobs.spec.ts`

Each scenario runs on desktop and mobile-emulated Chromium. These are frontend behavior tests using the fixture above, not real server/broker/converter acceptance tests.

| Line | Explanation |
|---|---|
| 1 | Imports Playwright test declarations and retrying assertions. |
| 2 | Builds platform-correct screenshot paths. |
| 3 | Keeps screenshots in the OS temp directory. |
| 4 | Imports isolated HTTP/auth/TUS fixtures and deterministic IDs. |
| 5 | Defines a minimal original with the expected STEP signature for frontend transport tests; it is not claimed to be converter-valid geometry. |
| 7 | Opens the stage/retry/completion scenario. |
| 8 | Installs fixtures and opens the detail route. |
| 9 | Requires the initial queued status. |
| 10 | Advances fixture server truth to converting on attempt one. |
| 11 | Refreshes through the UI and requires converting. |
| 12 | Rejects any percentage in worker-job presentation. |
| 13 | Saves a full stage screenshot for each viewport. |
| 14 | Advances server truth to retrying on attempt two. |
| 15 | Requires the retrying label after refresh. |
| 16 | Verifies the actual bounded attempt count. |
| 17 | Marks the fixture job succeeded. |
| 18 | Requires ready only after that confirmed status. |
| 19 | Requires the published model link to retain model identity. |
| 20 | Requires no automatic download-link reads, runtime exceptions or escaped external requests. |
| 21 | Closes stage/completion testing. |
| 22 | Opens server-confirmed cancellation testing. |
| 23 | Starts a validating job on attempt one. |
| 24 | Uses the real Cancel job control. |
| 25 | Requires confirmed cancelled and disappearance of the cancellation action. |
| 26 | Requires unchanged attempts, no replacement submission and no runtime exception. |
| 27 | Closes cancellation testing. |
| 28 | Opens ready/download-revocation/expiry behavior testing. |
| 29 | Starts a succeeded download whose current authorization is revoked. |
| 30 | Opens the job and finds the explicit Get download button. |
| 31 | Proves no URL was fetched merely because the job is ready and requires honest disk-save copy. |
| 32 | Makes one explicit request, requires revoked-access text and exactly one read; scopes the alert to the card, not Next's route announcer. |
| 33 | Changes the fixture to expiry and requires a second explicit request with expiry wording. |
| 34 | Restores access, waits for the real browser download event and verifies the returned filename. |
| 35 | Requires the temporary signed-link anchor to be removed, exactly three explicit reads and no runtime exception. |
| 36 | Closes download access testing. |
| 37 | Opens responsive inbox/account-menu/keyboard testing. |
| 38 | Starts with a completed model and opens the list/inbox page. |
| 39 | Requires a visible bell with the full accessible unread count. |
| 40 | Opens the existing account menu and proves it still works. |
| 41 | Uses Escape and verifies focus returns to its original trigger. |
| 42 | Marks the notification read and requires the authoritative zero count. |
| 43 | Requires removal of the visual unread badge. |
| 44 | Measures document width to reject horizontal overflow. |
| 45 | Saves the dark inbox screenshot. |
| 46 | Toggles the actual theme control and requires the light theme attribute. |
| 47 | Waits for the existing button background transition to settle, preventing a misleading mid-transition screenshot. |
| 48 | Saves the settled light screenshot. |
| 49 | Navigates from a focused notification using Enter and verifies the job URL. |
| 50 | Rejects runtime exceptions. |
| 51 | Closes inbox/theme/accessibility testing. |
| 52 | Opens multi-original/revision/idempotency testing. |
| 53 | Simulates one lost job acknowledgment and opens a revision upload. |
| 54 | Waits for fixture auth readiness through the real account control. |
| 55 | Selects two differently cased supported source names. |
| 56 | Requires the background form instead of a local conversion flow. |
| 57 | Edits the first source's existing X-translation control. |
| 58 | Edits its existing Z-rotation control. |
| 59 | Supplies model title through the compact form. |
| 60 | Supplies revision label and notes. |
| 61 | Requires inherited revision visibility to be immutable. |
| 62 | Saves the complete source/form screenshot. |
| 63 | Submits originals and waits for acknowledged job navigation. |
| 64 | Requires exactly one reservation and inspects its body. |
| 65 | Verifies server-processing mode and unchanged revision metadata. |
| 66 | Deep-compares ordered source names, sizes, units and all placement vectors. |
| 67 | Requires two identical job POST bodies after the simulated lost acknowledgment. |
| 68 | Requires reservation-only job input keys; source metadata/tokens cannot leak into job creation. |
| 69 | Requires one TUS creation per original and no GLB/thumbnail transfer. |
| 70 | Requires each actual TUS request to use its source signature and no Authorization bearer header. |
| 71 | Rejects persisted signed tokens, resumable URLs or TUS object IDs in localStorage. |
| 72 | Rejects runtime errors and unhandled external service attempts. |
| 73 | Closes original-only/idempotent upload testing. |
| 74 | Opens real-client in-tab TUS cancel/resume testing. |
| 75 | Simulates PATCH failure while retaining an accepted creation chunk. |
| 76 | Waits for signed-in UI readiness. |
| 77 | Creates a file larger than six MiB so the real client must use multiple chunks. |
| 78 | Selects that file through the existing input. |
| 79 | Starts the background transfer. |
| 80 | Waits until an actual PATCH request demonstrates multi-chunk transfer. |
| 81 | Cancels through the user-visible transfer control. |
| 82 | Requires resumability and proves no processing request was submitted before storage completion. |
| 83 | Requires the progress denominator to equal the actual file size. |
| 84 | Restores storage availability, resumes the same tab and waits for job acknowledgment. |
| 85 | Requires only one reservation and one TUS creation across cancellation/resume. |
| 86 | Requires a HEAD request for accepted-offset recovery. |
| 87 | Verifies every measured request body respects the six-MiB chunk ceiling. |
| 88 | Rejects runtime exceptions. |
| 89 | Closes in-tab resume testing. |
| 90 | Parameterizes queued download coverage over GLB and original. |
| 91 | Opens the non-sample fixture model. |
| 92 | Waits for actual local sample geometry in the viewer, then opens Download. |
| 93 | Requires the preparation-not-auto-download explanation. |
| 94 | Chooses the requested format and requires job navigation. |
| 95 | Requires exactly one version-pinned submission of that format, no automatic result access and no runtime exception. |
| 96 | Closes the parameterized download scenario. |
| 97 | Parameterizes sample regressions over guest and signed-in users. |
| 98 | Opens the actual bundled sample and requires its ten rendered part rows. |
| 99 | Opens Download and arms a browser download event listener before the action. |
| 100 | Downloads GLB directly and verifies its extension. |
| 101 | Requires zero jobs and zero runtime errors for both auth states. |
| 102 | Closes local-sample regression testing. |
| 103 | Opens guest non-sample direct-download testing. |
| 104 | Opens the fixture model without authentication and waits for geometry. |
| 105 | Opens Download and waits for an explicit browser download event. |
| 106 | Chooses original, receives the fixture attachment and requires zero job submissions. |
| 107 | Closes guest direct-download testing. |
| 108 | Opens the unsupported-server-format local-conversion regression. |
| 109 | Opens upload with jobs enabled and waits for authentication. |
| 110 | Defines a real tiny ASCII STL triangle accepted by the existing converter. |
| 111 | Selects it through the normal input. |
| 112 | Requires useful STEP/STP-only fallback copy. |
| 113 | Runs the actual old local preparation/thumbnail flow and waits for its Save your model control. |
| 114 | Requires no server reservation/job and no runtime exception merely from local preparation. |
| 115 | Closes actual local-conversion testing. |
| 116 | Parameterizes fallback over valid disabled capability and unavailable 503 capability. |
| 117 | Configures those server responses. |
| 118 | Waits for auth and selects a STEP original. |
| 119 | Requires the old Prepare control and absence of the background form. |
| 120 | Requires explanatory available-fallback text and no broken globals/runtime exception. |
| 121 | Closes capability fallback testing. |
| 122 | Opens visibility/transient-error/backoff testing. |
| 123 | Starts a converting job and installs controllable browser time. |
| 124 | Waits for confirmed state and records read count. |
| 125 | Simulates the document becoming hidden and dispatches its real visibility event. |
| 126 | Advances a minute and requires no hidden-tab job reads. |
| 127 | Configures one temporary read failure. |
| 128 | Simulates returning visible through the same event path. |
| 129 | Requires honest network-error wording while retaining converting state. |
| 130 | Advances only six seconds and proves the first failure's 12-second delay is respected. |
| 131 | Supplies succeeded state, advances the rest of the delay and requires ready. |
| 132 | Advances a further minute and proves terminal detail polling stopped without errors. |
| 133 | Closes visibility/transient-state testing. |
| 134 | Opens the guest Jobs authorization-boundary test. |
| 135 | Requires sign-in guidance and proves no job API read was made for a guest. |
| 136 | Closes guest gating. |
| 137 | Opens authenticated unknown-job behavior testing. |
| 138 | Requests an invented unknown UUID. |
| 139 | Requires uniform unavailable wording, zero job cards and no exception. |
| 140 | Closes unknown-job testing. |
| 141 | Opens disabled-jobs signed-in direct-download testing. |
| 142 | Disables the feature, opens the model and waits for its existing viewer geometry. |
| 143 | Requires a disabled-feature explanation inside the real download disclosure. |
| 144 | Downloads GLB through the old direct path and waits for browser acknowledgment. |
| 145 | Requires no job submission or runtime error. |
| 146 | Closes disabled download regression. |
| 147 | Opens the polling-exhaustion/manual-refresh test. |
| 148 | Opens a queued job with controllable browser time. |
| 149 | Configures persistent read failure and records the successful initial read count. |
| 150 | Iterates the normal interval plus each bounded backoff delay. |
| 151 | Advances time and requires exactly one new read at each step. |
| 152 | Waits for each read to finish before advancing again. |
| 153 | Closes the delay loop. |
| 154 | Advances five more minutes, requires exactly five failures and preserves queued as last confirmed truth. |
| 155 | Restores transport and supplies a real failed job with safe error code. |
| 156 | Uses explicit Refresh jobs and requires failed only from that response. |
| 157 | Requires the safe error reference and proves there is no reset-attempts Retry job control. |
| 158 | Closes polling-exhaustion testing. |

## Handoff inventory and contract deviations

All authored runtime lines, stylesheet rules, test lines and scoped integration edits are explained above. The original frontend dependency change was the exact TUS pin plus generated lock records. The verification follow-up adds only a root test script/config, the tiny legacy exclusion and a production test-server rewrite, with **no npm dependency changes or application/UI edits**. The Python dev-only pgserver pin is documented separately in OPERATIONS.md. No other source ownership was assumed.

There are **no required HTTP contract changes**. The existing `action:'reserve'` field is retained alongside `processing:'server'`. The optional resume endpoint is intentionally unused because reload resume is not delivered. Metadata helper fields description/tags remain supported by the shared type but are intentionally omitted by the compact background form. All backend migration/worker isolation/outbox/cleanup/infrastructure verification remains with the parent/backend implementation.

The remaining release blockers are integration-level: verify real signed TUS Storage authorization/CORS against the restricted policy, verify server job idempotency/version pinning and broker/worker publication/notifications, then enable the backend capability only after approved staging. None of those checks can be inferred from passing browser fixtures.

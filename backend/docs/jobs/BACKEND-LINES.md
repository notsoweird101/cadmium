# Background jobs: every parent-backend line explained

Read the [basics-first jobs tutorial](/Users/softage/Designer%20Projects/starter/cadmium/backend/JOBS.md) before this reference. It explains ordinary Celery/RabbitMQ examples and the full failure model; this document explains **what each added/changed source line actually does**.

**Snapshot: 30 November 2026 (IST), after the importable shared-task fix, server-only filename guard and verification follow-up's locked pgserver development dependency.** This is an explanation ledger, not a test-coverage report or deployment claim. The sources were read, not changed by this documentation task. Empty separator lines have no behavior and are excluded from the nonblank count. Comments, docstrings, imports, decorators, signatures, returns, error branches and closing delimiters are included.

## Scope, baseline and counting rules

The six new parent modules are explained in full. For the five pre-existing FastAPI modules, only the jobs-specific additions/replacements are explained. The current Git checkout reports the entire backend as untracked relative to the earlier Node release: **`git diff HEAD` is not a valid jobs-only baseline**. The incremental baseline was established from the parent implementation's recorded source replacements and the prior FastAPI content, not by calling every line of that earlier port new.

The baseline comparison is explicit:

- Uploads previously had reserve/finalize and shared source validation. The jobs delta adds server-mode gates, STEP/STP/name restrictions, a local manifest variable and server marker, original-only signing, the new resume function, server-finalize rejection and resume dispatch. The update call at current line 112 is a **replacement** of the prior inline manifest expression; its unchanged owner/finalized filter at line 113 is context, not a new line.
- Settings adds exactly the false-default field and its environment mapping. Existing Redis/security/settings validation is unchanged.
- Errors adds the frozen reason allowlist, extends the ProviderError constructor signature and adds reason filtering. The existing safe exception message/status/code assignments remain unchanged.
- Provider adds extraction of the candidate reason and replaces the raise to pass it through the allowlisting constructor. It does **not** make arbitrary provider messages public.
- Main adds `jobs` to the feature import and router tuple. Existing middleware, HTTP client, cache, auth/error handling and health endpoints are not re-authored here.
- Dependencies add Celery to runtime requirements and psycopg's binary extra to the existing pytest development group. The later verification follow-up pins pgserver on that same changed development-group line; this ledger was refreshed when that source/lock changed. AnyIO, Redis, HTTPX, FastAPI and the other existing requirements predate this change.

“Physical lines” below uses `read_text().splitlines()`: a final newline does not invent another source line. Each nonblank line in the stated scope must occur exactly once in its explanation table. Numeric ranges are inclusive; explanations explicitly distinguish the actions on each line when a row spans more than one.

| Source | Physical lines | Jobs scope in this snapshot | Nonblank lines explained |
| --- | ---: | --- | ---: |
| [Jobs API](/Users/softage/Designer%20Projects/starter/cadmium/backend/cadmium_api/features/jobs.py) | 209 | Whole new module | 175 |
| [Runtime](/Users/softage/Designer%20Projects/starter/cadmium/backend/cadmium_api/job_runtime.py) | 287 | Whole new module | 249 |
| [Broker](/Users/softage/Designer%20Projects/starter/cadmium/backend/cadmium_api/broker.py) | 78 | Whole new module | 69 |
| [Tasks](/Users/softage/Designer%20Projects/starter/cadmium/backend/cadmium_api/tasks.py) | 35 | Whole new module | 22 |
| [Worker entry](/Users/softage/Designer%20Projects/starter/cadmium/backend/cadmium_api/worker.py) | 5 | Whole new module | 3 |
| [Dispatcher](/Users/softage/Designer%20Projects/starter/cadmium/backend/cadmium_api/dispatcher.py) | 73 | Whole new module | 62 |
| [Uploads](/Users/softage/Designer%20Projects/starter/cadmium/backend/cadmium_api/features/uploads.py) | 276 | 70–74, 77–81, 109–112, 115–116, 127–151, 219–220, 272–273 | 45 |
| [Config](/Users/softage/Designer%20Projects/starter/cadmium/backend/cadmium_api/config.py) | 100 | 28, 99 | 2 |
| [Errors](/Users/softage/Designer%20Projects/starter/cadmium/backend/cadmium_api/errors.py) | 23 | 10–13, 19, 23 | 6 |
| [Provider](/Users/softage/Designer%20Projects/starter/cadmium/backend/cadmium_api/provider.py) | 229 | 60–61 | 2 |
| [Main](/Users/softage/Designer%20Projects/starter/cadmium/backend/cadmium_api/main.py) | 115 | 20, 77 | 2 |
| [Python dependency manifest](/Users/softage/Designer%20Projects/starter/cadmium/backend/pyproject.toml) | 22 | 8, 18 | 2 |
| **Total** | | **580 new-module lines + 59 scoped additions/replacements** | **639** |

Generated lock metadata is summarized separately, not counted as hand-authored source. SQL/converter/frontend/integration/operations lines belong to their [modular guides](/Users/softage/Designer%20Projects/starter/cadmium/backend/JOBS.md#reading-map-and-source-ownership); this document does not claim to replace those ledgers.

## 1. Jobs HTTP API

Source: [jobs API](/Users/softage/Designer%20Projects/starter/cadmium/backend/cadmium_api/features/jobs.py). Its responsibility is validate/authorize/project, not broker publication or conversion.

<!-- backend-lines: cadmium_api/features/jobs.py -->
| Line | Explanation |
| --- | --- |
| 1 | The module docstring states its boundary: caller-owned durable jobs, with no HTTP-to-Rabbit publication gap. |
| 3 | Imports timezone-aware datetime parsing/comparison for ready-download expiry. |
| 4 | Imports `Annotated` for dependency/validation metadata and `Literal` for closed string choices. |
| 5 | Imports Pydantic-compatible UUID typing for request identities. |
| 7 | Imports router creation, dependency injection and request access from FastAPI. |
| 8 | Imports an explicit JSON response so enqueue can guarantee status 202. |
| 9 | Imports Pydantic model/config/field/string constraints and the validation exception caught at the HTTP boundary. |
| 11 | Reuses request context, UUID/body validators, active authenticated-user dependency and current model-visibility check. |
| 12 | Imports deliberately public API errors separately from sanitized upstream failures. |
| 13 | Reuses object-key ownership validation; knowing a path is not permission to sign it. |
| 14 | Reuses existing actual-storage-usage checking rather than inventing a second byte-accounting function. |
| 16 | Creates a feature router tagged `jobs`; main later attaches the `/api` prefix. |
| 17 | Starts the explicit job projection with identity, kind, lifecycle, attempt counters and model/version/reservation IDs. |
| 18 | Completes that projection with lifecycle timestamps, expiry and safe error code; internal input/result/lease fields are absent. |
| 19 | Defines the notification projection without owner/internal provider data. |
| 20 | Opens the mapping from allowlisted SQL reasons to stable public HTTP messages/statuses. |
| 21 | Maps invalid request data to 400 with a generic correction instruction. |
| 22 | Maps invalid file/manifest data to 400 without repeating its contents. |
| 23 | Maps unavailable reservation to 409 and advises checking Jobs instead of blindly creating duplicate work. |
| 24 | Maps a reused key with different details to 409 rather than silently changing the accepted request. |
| 25 | Maps SQL admission limits to 429; this is job quota, not an exception stack. |
| 26 | Maps revoked/unavailable model/account access to uniform 404. |
| 27 | Maps stale revision expectations to 409, requiring new revision intent. |
| 28 | Maps recognized dependency unavailability to a safe 503. |
| 29 | Closes the fixed error map; arbitrary upstream messages cannot add entries. |
| 30 | Defines trimmed nonempty title text with a 140-character ceiling. |
| 31 | Defines trimmed nonempty tag text with a 40-character ceiling. |
| 34 | Opens the model-detail schema used within an enqueue request. |
| 35 | Forbids unknown detail fields, preventing unnoticed internal-path/owner fields. |
| 36 | Requires a title satisfying the constrained type. |
| 37 | Defaults description to empty and caps it at 5,000 characters. |
| 38 | Creates an independent default tag list per model and permits at most 12 constrained tags. |
| 39 | Allows only private/unlisted/public visibility and defaults to private. |
| 42 | Opens the model-job request schema; the model's original manifest is referenced by reservation rather than resubmitted. |
| 43 | Forbids extra top-level model-job fields. |
| 44 | Requires the exact discriminator `model`. |
| 45 | Requires a UUID idempotency key. |
| 46 | Requires a UUID upload-reservation identity. |
| 47 | Requires nested validated model details. |
| 50 | Opens the model-download request schema, not an account-export schema. |
| 51 | Forbids extra download fields such as arbitrary output paths. |
| 52 | Requires the exact discriminator `download`. |
| 53 | Requires that request's UUID idempotency key. |
| 54 | Requires the model's UUID. |
| 55 | Accepts an explicit revision UUID or null/omission so SQL can pin the current revision. |
| 56 | Restricts preparation to existing GLB or original assets; no arbitrary conversion target. |
| 59 | Defines a shared feature-gate check returning no value on success. |
| 60 | Tests the context's jobs-enabled setting. |
| 61 | Refuses with safe 503 while disabled; this does not secretly enable infrastructure. |
| 64 | Defines projection of an internal/provider job dictionary to the public shape. |
| 65 | Returns only the named fields using `get`; even an RPC returning a full row cannot leak extras through this function. |
| 68 | Defines an async wrapper for caller-scoped SQL RPCs. |
| 69 | Starts the upstream-error boundary around that call. |
| 70 | Awaits `ctx.db`, which carries the caller role/JWT, and returns the SQL result unchanged to its caller. |
| 71 | Catches only categorized provider failures for local mapping. |
| 72 | Checks membership in the fixed public mapping; the exception constructor has already allowlisted reasons. |
| 73 | Raises the mapped API error with status/message unpacked; suppresses exception chaining at this public boundary. |
| 74 | Re-raises all other provider failures for the existing generic upstream handler instead of exposing their text. |
| 77 | Defines the reusable owned-job lookup. |
| 78 | Applies the feature gate before job-table access. |
| 79 | Tests the route string as a UUID. |
| 80 | Uses the same not-found response for malformed identities. |
| 81 | Documents/narrows the authenticated-context invariant; the dependency, not this assert alone, performs authentication. |
| 82 | Reads one job with the safe projection and opens explicit filters. |
| 83 | Filters by both job ID and caller owner ID in addition to database RLS. |
| 84 | Closes the filtered read; no service-role lookup replaces it. |
| 85 | Handles an absent/not-owned row. |
| 86 | Returns uniform not-found rather than revealing another owner's job existence. |
| 87 | Projects the row again before returning it. |
| 90 | Registers the static capabilities GET before dynamic job-ID routes. |
| 91 | Defines its unauthenticated request-based handler; shared gateway policy still applies. |
| 92 | Reads the app's already-constructed settings. |
| 93 | Requires jobs enabled, ordinary provider configuration and a service key before trying the schema probe. |
| 94 | Avoids provider I/O entirely if those prerequisites are false. |
| 95 | Opens a failure boundary for the optional probe. |
| 96 | Explains that probing does not publish, recover jobs or mutate data. |
| 97 | Builds a context from the existing app HTTP client; no user is invented. |
| 98 | Requests only the `id` column with limit zero using the privileged adapter, proving schema access rather than reading jobs. |
| 99 | Treats API/provider probe failure as unavailable capability. |
| 100 | Sets availability false instead of surfacing raw probe errors. |
| 101 | Returns enablement and resumable flags together plus the fixed STEP/STP format list; the list alone does not imply enabled/healthy workers. |
| 104 | Registers job creation with the accepted-work status 202. |
| 105 | Defines the async handler and injects the existing active authenticated-user context. |
| 106 | Rejects disabled admission first. |
| 107 | Reads strict bounded JSON with a 32,768-byte ceiling. |
| 108 | Opens schema-validation handling. |
| 109 | Chooses model validation only for the exact model discriminator; all other input must satisfy the download schema, so unknown kinds still fail. |
| 110 | Catches schema validation failures rather than forwarding Pydantic's full data-bearing errors. |
| 111 | Raises a fixed 400 with suppressed chaining. |
| 112 | Branches only for the parsed model request type. |
| 113 | Converts normalized nested details to a plain dictionary for the SQL JSON argument. |
| 114 | Checks every title/description/tag for NUL, which must not enter the stored detail contract. |
| 115 | Rejects such details with a safe 400. |
| 116 | Documents that actual pending originals count toward usage, but this read is not atomic byte booking across systems. |
| 117 | Checks current usage against the configured allowance; equality is allowed, strictly greater is refused here. |
| 118 | Returns a storage-allowance message before enqueueing more model work. |
| 119 | Calls the caller-scoped model enqueue RPC, which owns transactional identity/quota/state rules. |
| 120 | Passes canonical string UUIDs and normalized details; source paths/revision intent come from the stored reservation. |
| 121 | Closes that RPC argument/call block. |
| 122 | Selects the parsed download alternative. |
| 123 | Calls the separate caller-scoped download enqueue RPC. |
| 124 | Supplies model ID and either an explicit revision string or SQL-null selection; the API does not guess a current version. |
| 125 | Supplies only the permitted format and stable request key. |
| 126 | Closes download arguments/call. |
| 127 | Validates that the provider returned a dictionary with a valid job UUID. |
| 128 | Converts malformed successful-provider output into a generic provider failure. |
| 129 | Returns only `{job: safe_projection}` with 202, including when SQL reused an idempotent existing job. |
| 132 | Registers the caller's jobs list GET. |
| 133 | Defines that handler with active-user dependency injection. |
| 134 | Applies the jobs gate. |
| 135 | Narrows the required caller identity. |
| 136 | Reads only safe columns and only this owner. |
| 137 | Orders newest-first with ID tie-breaking and limits the response to 50 jobs. |
| 138 | Projects every returned row into the list envelope. |
| 141 | Registers detail lookup by job ID. |
| 142 | Defines the typed route argument and authenticated context. |
| 143 | Delegates all gate/UUID/ownership/projection work to `own_job` and returns one-job envelope. |
| 146 | Registers the cancellation POST. |
| 147 | Defines its job ID and authenticated context; no client lease/status is accepted. |
| 148 | Establishes current ownership before calling the cancel RPC. |
| 149 | Lets SQL cancel/fence by job identity under the caller role. |
| 150 | Checks for a missing/non-dictionary result, including a row removed between checks. |
| 151 | Uses safe not-found in that case. |
| 152 | Returns the authoritative projected row; terminal completion may remain terminal rather than become cancelled. |
| 155 | Registers retrieval of a prepared download link, not the file transfer itself. |
| 156 | Defines the authenticated handler. |
| 157 | Obtains the caller-owned safe job row first. |
| 158 | Recognizes explicit expired state. |
| 159 | Returns HTTP 410, distinguishing expired preparation from pending work. |
| 160 | Requires both succeeded status and download kind. |
| 161 | Returns 409 if the object is not a ready download; a succeeded model job is not an export result. |
| 162 | Starts robust expiry parsing. |
| 163 | Converts the stored ISO timestamp, including `Z`, to an aware datetime. |
| 164 | Compares it with actual current UTC time, independently of recovery having marked expired. |
| 165 | Refuses elapsed readiness with 410. |
| 166 | Catches malformed/missing/naive incompatible timestamp values as provider-contract failures. |
| 167 | Raises sanitized provider failure without leaking the stored value. |
| 168 | Checks current caller visibility of the model before any privileged result/path read. |
| 169 | Narrows caller identity for those internal owner filters. |
| 170 | Documents that authorization ordering explicitly. |
| 171 | Reads only internal result/input/final lease identity needed to validate the output key. |
| 172 | Retains job ID, caller owner and succeeded-state filters on that privileged read. |
| 173 | Closes the internal job query. |
| 174 | Reads only asset paths/source inventory from the pinned revision. |
| 175 | Requires both the job's revision ID and the currently authorized model ID. |
| 176 | Closes the revision query. |
| 177 | Handles a deleted/inconsistent internal job or revision after the public lookup. |
| 178 | Refuses unavailable revision with 404 instead of signing an unrelated current object. |
| 179 | Extracts the stored result object, defaulting an absent value to an empty dictionary. |
| 180 | Reads its path and strict archive flag for subsequent validation. |
| 181 | Reads the internally snapshotted requested format. |
| 182 | Enters generated-archive validation only for actual boolean true. |
| 183 | Requires original format and exact requester/job/final-lease ZIP path; another same-owner file is not accepted. |
| 184 | Selects direct retained-object validation otherwise. |
| 185 | Chooses the expected pinned GLB or original path, not the model's newer current path. |
| 186 | Requires actual boolean false, exact expected path equality and model-owner path ownership. |
| 187 | Allows GLB or a single-source original only; multiple-original assemblies must not masquerade as a direct first-source download. |
| 188 | Extracts the suggested download filename separately from the storage key. |
| 189 | Requires validated path and a 1–200-character string without CR/LF, separators or NUL; invalid metadata must not reach signing. |
| 190 | Raises generic provider failure for a broken internal result contract. |
| 191 | Mints a fresh 60-second download URL only now and returns it with the checked name; nothing here confirms browser disk saving. |
| 194 | Registers the notification inbox GET. |
| 195 | Defines it with the active authenticated-user dependency. |
| 196 | Applies the same jobs gate. |
| 197 | Narrows caller identity. |
| 198 | Builds one owner filter reused for list and count. |
| 199 | Reads explicit notice columns, newest-first with deterministic tie-breaking, at most 50 rows. |
| 200 | Counts all unread owned notices using `read_at is null`, not just the returned page. |
| 201 | Returns the records and authoritative unread total. |
| 204 | Registers explicit mark-read POST. |
| 205 | Defines the notification-ID argument and authenticated context. |
| 206 | Refuses the feature while disabled. |
| 207 | Short-circuits invalid UUIDs, otherwise asks the caller-scoped SQL RPC to mark only an owned notice; false means not found. |
| 208 | Returns uniform 404 for invalid/foreign/missing notices. |
| 209 | Returns a simple true acknowledgment; SQL preserves the first read timestamp on repeats. |
<!-- /backend-lines -->

## 2. Trusted worker runtime

Source: [job runtime](/Users/softage/Designer%20Projects/starter/cadmium/backend/cadmium_api/job_runtime.py). This code orchestrates privileged I/O and SQL fences. The parser itself runs through the separate sandbox adapter.

<!-- backend-lines: cadmium_api/job_runtime.py -->
| Line | Explanation |
| --- | --- |
| 1 | States the runtime's responsibilities: bounded files, current authorization and fenced SQL completion. |
| 3 | Imports event-loop timeouts, thread offloading and cancellation shielding. |
| 4 | Imports the decorator for an async context manager with reliable client cleanup. |
| 5 | Imports aware UTC datetime parsing/comparison for lease protection. |
| 6 | Imports an HTTP cookie jar and deny-domain policy so worker HTTP does not retain/forward provider cookies. |
| 7 | Imports JSON manifest encoding with nonfinite-number rejection. |
| 8 | Imports sanitized operational logging. |
| 9 | Imports explicit environment and effective-UID access for settings/private scratch checks. |
| 10 | Imports filesystem paths for local attempt work. |
| 11 | Imports regular expressions for private directory patterns and safe display filenames. |
| 12 | Imports recursive directory removal, used only after conservative path/ownership checks. |
| 13 | Imports file-mode predicates and permission-bit interpretation. |
| 14 | Imports private temporary-root defaults and attempt directories. |
| 15 | Imports wall time for conservative scratch-age checks. |
| 16 | Imports the standard ZIP writer for multi-original exports. |
| 18 | Imports asynchronous local-file access for streaming uploads without loading the whole output in memory. |
| 19 | Imports bounded async HTTP clients and transport-error classes. |
| 21 | Imports the existing runtime settings type; no dotenv loader is introduced. |
| 22 | Imports request/provider context plus strict UUID validation reused for jobs and cleanup. |
| 23 | Imports public-validation and sanitized provider exception categories. |
| 24 | Imports the actual sandboxed converter entry point and its safe error type. |
| 25 | Imports the provider type and object-key owner check. |
| 26 | Imports existing file-signature validation for fetched originals. |
| 28 | Creates this module's logger; it later records safe categories, not raw exceptions. |
| 29 | Defines the 100 MiB input/output/archive ceiling as bytes. |
| 30 | Defines 65,536-byte streaming chunks. |
| 31 | Defines the enclosing work budget as 600 seconds. |
| 34 | Declares a dedicated stale-attempt exception, separate from processing failure. |
| 35 | Documents why stale work must stop quietly: cancellation/lease loss cannot overwrite the current owner. |
| 38 | Declares the controlled runtime-failure type. |
| 39 | Accepts a safe category and defaults retryability to false; repeating deterministic bad work is not the default. |
| 40 | Stores those two attributes for SQL failure classification. |
| 41 | Gives the base exception only the category, not user/provider diagnostic text. |
| 44 | Makes the following async generator usable in `async with`. |
| 45 | Defines a fresh bounded provider context for a task or dispatcher lifetime. |
| 46 | Reads explicit process settings through the existing constructor. |
| 47 | Requires enabled jobs, ordinary provider configuration and the privileged service key. |
| 48 | Refuses misconfigured worker operation with fixed setup text before opening an HTTP client. |
| 49 | Iterates only HTTPX/httpcore logger names. |
| 50 | Suppresses their informational URI logging, which could contain signed tokens. |
| 51 | Opens an async client with 20-second HTTP timeout and a 5-second connect timeout. |
| 52 | Caps connections at eight and keep-alive connections at four for this context. |
| 53 | Disables environment proxy/config inheritance and redirect following. |
| 54 | Installs the rejecting cookie policy and completes client creation inside its cleanup context. |
| 55 | Yields the application context; leaving the async context closes the HTTP pool. |
| 58 | Defines validation/creation of the worker's shared scratch root. |
| 59 | Uses only the named scratch override or a `cadmium-jobs` child of the OS temp directory. |
| 60 | Rejects a relative root or a symlink at the root itself. |
| 61 | Categorizes unsafe scratch placement as permanent resource failure. |
| 62 | Creates a mode-0700 root if needed without recursively creating arbitrary parent directories; an existing root is checked next. |
| 63 | Reads the resulting filesystem metadata. |
| 64 | Requires a directory owned by the effective worker UID with no group/other permissions. |
| 65 | Refuses an unsafe existing root instead of chmodding somebody else's directory. |
| 66 | Returns the canonical root, including harmless system temp-path aliases. |
| 69 | Defines the conservative old-attempt reaper, using database truth before deleting. |
| 70 | Explains that only named private worker directories older than task lifetimes are candidates. |
| 71 | Considers the first 200 entries; the whole listing is materialized before slicing, so this bounds candidate work, not enumeration memory. |
| 72 | Requires the exact job/lease UUID-shaped prefix and safe tempfile suffix; arbitrary names do not qualify. |
| 73 | Validates both captured UUIDs and rejects symlink entries. |
| 74 | Skips an entry failing those checks; it is not deleted. |
| 75 | Reads candidate metadata. |
| 76 | Requires an owned directory at least 1,800 seconds old; fresh work and wrong owners are skipped. |
| 77 | Continues without removal when that age/type/owner condition fails. |
| 78 | Reads only status/current lease/lease expiry for the captured job UUID. |
| 79 | Protects a running job only when this directory belongs to its current lease. |
| 80 | Parses that live lease's expiry as an aware timestamp. |
| 81 | Tests whether it is still in the future. |
| 82 | Leaves such current live work untouched. |
| 83 | Removes only the validated stale directory, offloading filesystem deletion to a thread. Reaping runs on a later claimed invocation, not its own daemon. |
| 86 | Defines a stage update carrying the current attempt identity. |
| 87 | Calls the SQL progress RPC with job ID, lease UUID and stage; SQL validates state/time/order. |
| 88 | Converts false into `StaleJob`, stopping the attempt without a stale failure overwrite. |
| 91 | Defines active-profile revalidation for either requester or asset owner. |
| 92 | Reads only existence/deletion-request state for that exact profile. |
| 93 | Treats missing or deleting profiles as ineligible. |
| 94 | Raises permanent `permission_revoked`, not a retrying network-like failure. |
| 97 | Defines current authorization of a download's pinned revision. |
| 98 | Verifies the requesting job owner's profile first. |
| 99 | Loads the actual model's identity/owner/visibility/title, not a message-supplied model record. |
| 100 | Rejects a missing model or someone else's private model. |
| 101 | Reports safe permission revocation for that condition. |
| 102 | Checks the model owner's profile is also active. |
| 103 | Invokes the existing bidirectional-block helper for requester and model owner. |
| 104 | Rejects blocked access permanently. |
| 105 | Reads the exact job-pinned version within that model; a newer current revision is irrelevant. |
| 106 | Checks that retained version still exists. |
| 107 | Refuses deleted/unavailable version access. |
| 108 | Returns the currently authorized model and the pinned revision together. |
| 111 | Defines a streamed copy into any writable destination, with keyword-only actual-byte maximum and optional exact expected length. |
| 112 | Explains why each signed URL is minted immediately before its own download, not in an expiring batch. |
| 113 | Signs the internal key, then opens the resulting asset through the provider's restricted signed-URL reader. |
| 114 | Starts the actual byte counter at zero. |
| 115 | Begins a cleanup scope for the opened streamed response. |
| 116 | Iterates response bytes in bounded chunks. |
| 117 | Counts actual received bytes rather than trusting source metadata or Content-Length. |
| 118 | Checks both the caller's maximum and, if supplied, the exact reservation ceiling before writing the chunk. |
| 119 | Raises permanent resource failure on overflow. |
| 120 | Writes only a chunk that passed the limits to the destination file/ZIP entry. |
| 121 | Rejects empty content or a final actual length different from the required length. |
| 122 | Categorizes empty/truncated exact-size input as invalid file. |
| 123 | Returns the verified copied byte count. |
| 124 | Runs response cleanup on success or failure. |
| 125 | Shields response closure from normal cancellation so the HTTP stream is not simply abandoned. |
| 128 | Defines generated-artifact upload with explicit provider, job/lease, key, local file and content type. |
| 129 | Rejects symlinks, missing/nonfiles, empty files and outputs over 100 MiB before registration/upload. |
| 130 | Uses permanent resource failure for those unusable outputs. |
| 131 | Registers the exact job/lease/key in SQL **before** sending Storage bytes. |
| 132 | Tests whether registration was refused by its fence/contract. |
| 133 | Stops stale work before any upload if registration did not succeed. |
| 135 | Defines an async byte generator local to this artifact upload. |
| 136 | Opens the local file for async binary reads with scope-based closure. |
| 137 | Reads the next 64 KiB chunk until EOF; the assignment expression retains only that chunk. |
| 138 | Yields each chunk to HTTPX rather than building a whole-file bytes object. |
| 140 | Documents lease-specific immutable output keys and the no-overwrite rule. |
| 141 | POSTs streamed content to the provider-validated exact object endpoint and opens explicit headers. |
| 142 | Supplies content type, actual local length and `x-upsert:false`; a retry cannot overwrite an existing key. |
| 143 | Closes and awaits the upload request; no SQL success commit occurs in this function. |
| 146 | Defines model work inside an already-claimed attempt directory. |
| 147 | Checks the owner remains active before consuming originals. |
| 148 | Reads the source snapshot captured by SQL at enqueue. |
| 149 | Requires a list with 1–32 sources even though SQL already validates admission. |
| 150 | Refuses a malformed stored list as invalid file. |
| 151 | Creates the converter's local-manifest source list. |
| 152 | Starts aggregate original-byte accounting. |
| 153 | Processes each stored source in its immutable index order. |
| 154 | Reads the stored format discriminator. |
| 155 | Reads the declared source size. |
| 156 | Reconstructs the only permitted owner/reservation/index/extension Storage key. |
| 157 | Requires STEP/STP, exact path equality and a real positive integer size ≤100 MiB; booleans do not pass the `type(size) is int` check. |
| 158 | Rejects any of those snapshot/path/size mismatches before download. |
| 159 | Adds the source's size to the aggregate. |
| 160 | Enforces the total 100 MiB ceiling across all originals, not per file only. |
| 161 | Stops with permanent resource failure before fetching a source that exceeds the aggregate allowance. |
| 162 | Checks the live SQL fence at validating stage before each original. |
| 163 | Creates a trusted ordinal local basename instead of using the user's display filename as a path. |
| 164 | Opens a new binary file exclusively; an existing same-name output is not overwritten. |
| 165 | Streams that original with both maximum and exact expected size equal to the reservation size. |
| 166 | Reopens the staged file read-only for prefix validation. |
| 167 | Checks its format signature using at most the first chunk and the known size. |
| 168 | Builds the local converter entry with trusted filename plus preserved name/size/format. |
| 169 | Completes the entry with millimetre placement/output convention and the snapshotted translation/rotation arrays. |
| 170 | Clarifies that OCCT reads embedded STEP units; forcing placement convention to mm does not reinterpret STEP geometry. |
| 171 | Writes a UTF-8 manifest with only the source list, rejecting NaN/Infinity through `allow_nan=False`. |
| 172 | Calls the real sandbox adapter and sends its recognized stages through the same lease-fenced callback. Only a successful validated return yields metadata. |
| 173 | Rechecks the fence at publishing before generating external outputs. |
| 174 | Builds a prefix containing owner, reservation and the **lease UUID** under literal `attempts`. |
| 175 | Derives the exact GLB and PNG keys from that attempt prefix. |
| 176 | Registers/uploads the validated local GLB with its binary glTF MIME. |
| 177 | Rechecks publishing after the first upload so cancellation can stop the second. |
| 178 | Registers/uploads the actual local thumbnail as PNG. |
| 179 | Explains the atomic finish RPC's business/result/notification transaction. |
| 180 | Invokes finish with only the job identity and current lease, opening the payload. |
| 181 | Supplies converter metadata plus generated keys. A null stale finish is not followed by direct writes or a fabricated success; SQL is authoritative. |
| 184 | Defines safe human-facing filenames for exports; these are not Storage path authority. |
| 185 | Replaces non-ASCII-safe filename characters with underscores, strips surrounding spaces/dots, caps at 140 characters and falls back to `model` if empty. |
| 188 | Defines preparation of an existing-model download. |
| 189 | Loads/revalidates requester/model-owner permissions and the pinned revision. |
| 190 | Reads the accepted format from the stored input. |
| 191 | Uses the pinned source inventory, defaulting absent inventory to an empty list for legacy single originals. |
| 192 | Requires GLB/original and a list of at most 32 sources. |
| 193 | Rejects unsupported or corrupt internal download inputs. |
| 194 | Sanitizes the current model title for the eventual download name. |
| 195 | Chooses archive creation only for original format with more than one source. |
| 196 | Enters the multi-original ZIP path. |
| 197 | Announces packaging through SQL, which also checks the current lease. |
| 198 | Chooses the fixed private local ZIP filename. |
| 199 | Initializes actual source-byte total and public placement-manifest entries. |
| 200 | Opens a ZIP with stored/uncompressed entries and ZIP64 support; byte caps still apply, and compression expansion is not introduced. |
| 201 | Iterates source records in pinned order. |
| 202 | Requires each source object key to belong to the model owner. |
| 203 | Rejects a foreign/unsafe source path before signing it. |
| 204 | Checks packaging stage/fence again before the next potentially slow source. |
| 205 | Makes a traversal-safe, indexed archive entry name from the display name, avoiding collisions and paths. |
| 206 | Opens that ZIP entry for streamed writing with ZIP64 framing permitted. |
| 207 | Copies actual bytes with only the remaining aggregate allowance and accumulates the verified count. |
| 208 | Copies only public name/format/size/unit/placement metadata when present and adds the archive entry name; internal Storage paths do not enter the manifest. |
| 209 | Starts the manifest envelope with schema version, millimetre placement units, degree rotations and ordered sources. |
| 210 | Documents source-coordinate preservation, XYZ rotation then translation and shared display-only recentering. |
| 211 | Writes the JSON manifest, forbidding nonfinite numbers; closing the ZIP scope finalizes headers/central directory. |
| 212 | Checks publishing eligibility after ZIP construction. |
| 213 | Uses the requester's job/lease namespace for the archive, not the source model owner's generated-attempt path. |
| 214 | Registers/uploads only if the **finished ZIP including overhead** is within the output ceiling enforced by `upload_artifact`. |
| 215 | Sets a safe `-sources.zip` download name. |
| 216 | Selects direct reuse for GLB or a single/legacy original. |
| 217 | Uses the pinned revision's exact GLB/original key. |
| 218 | Requires that retained key to belong to the model owner. |
| 219 | Refuses unsafe/foreign stored keys. |
| 220 | Checks object metadata/existence without downloading or duplicating a retained file. |
| 221 | Appends `glb` or a stripped/bounded lowercase original-format extension, falling back to `bin`; it is a filename, not a new format conversion. |
| 222 | Advances directly to publishing; packaging is unnecessary for reused files. |
| 223 | Explains that authorization/version checks repeat inside the final SQL transaction. |
| 224 | Calls the download finish RPC with current job and lease. |
| 225 | Supplies only path, filename and boolean archive metadata; it stores no signed URL, and a stale/null finish is not forced through. |
| 228 | Defines conversion from internal exceptions to safe SQL failure category and retryability. |
| 229 | Recognizes explicit runtime/converter errors first. |
| 230 | Preserves their deliberate code/retryability instead of guessing from exception text. |
| 231 | Handles categorized HTTP/provider failures separately. |
| 232 | Prefers an allowlisted SQL reason when present. |
| 233 | Starts remapping unavailable reservations to revision conflict and invalid requests to invalid files for worker outcomes. |
| 234 | Maps idempotency conflict to revision conflict too; other allowed reasons keep their safe category. |
| 235 | Makes only the resulting dependency-unavailable reason automatically retryable in this branch. |
| 236 | Handles missing upstream objects explicitly. |
| 237 | Treats 404 as permanent invalid-file rather than repeatedly requesting absent bytes. |
| 238 | Otherwise reports dependency failure, retryable only for 408/425/429 or 5xx statuses. |
| 239 | Recognizes existing API/file-validation failures. |
| 240 | Converts them to permanent invalid-file without copying public/raw message strings into job state. |
| 241 | Recognizes timeout and HTTP transport exception types. |
| 242 | Classifies those as transient dependency failure. |
| 243 | Recognizes filesystem/OS and memory exhaustion errors. |
| 244 | Makes resource failures permanent; repeating the same oversized work is not a default recovery strategy. |
| 245 | Falls back to permanent internal error for unknown exceptions. |
| 248 | Defines execution for a task's job UUID and expected route kind. |
| 249 | Validates both before even accessing a provider. |
| 250 | Makes malformed/unsupported task messages a no-op. |
| 251 | Gets the privileged adapter from the trusted context. |
| 252 | Reads only the job's actual kind before claiming. |
| 253 | Detects missing jobs or routing to the wrong kind of worker. |
| 254 | Returns without incrementing attempts or creating scratch for those cases. |
| 255 | Asks SQL for the exclusive due execution claim; SQL increments attempts only on success. |
| 256 | Recognizes refused claims, including duplicate/running/terminal/too-early work. |
| 257 | Returns with no processing side effects. |
| 258 | Starts the processing/failure-handling boundary after a real claim. |
| 259 | Applies the 600-second async work timeout; earlier reads/claim and later failure reporting are outside this inner block. |
| 260 | Creates/checks the private scratch root. |
| 261 | Conservatively reaps older named attempts before creating the current directory. |
| 262 | Creates a unique job/lease-labelled temporary directory; its context removes normal completed/error/stale work. |
| 263 | Represents that directory as a Path for processing helpers. |
| 264 | Selects model processing according to the previously checked task kind. |
| 265 | Awaits actual validation/conversion/publish/finish orchestration. |
| 266 | Selects the only other permitted kind, download. |
| 267 | Awaits pinned direct-file/ZIP preparation and finish. |
| 268 | Handles cancellation/lease loss separately from a job failure. |
| 269 | Stops quietly; it must not overwrite a newer attempt or cancelled state. |
| 270 | Catches ordinary processing exceptions; hard process death is instead handled by lease recovery. |
| 271 | Produces only a safe category and retryability bit. |
| 272 | Logs those two safe fields, deliberately not `str(error)`/traceback/provider URI. |
| 273 | Explains the uncertain-success case: if finish committed but its response was lost, a fenced failure cannot undo it. |
| 274 | Calls failure reporting with the claimed job and that exact lease. |
| 275 | Supplies the safe classification; SQL decides bounded retry/deadline/terminal state. Failure of this reporting call itself can escape and leave recovery to the lease. |
| 278 | Defines generated-artifact cleanup, not a generic bucket sweep or legacy account maintenance runner. |
| 279 | Starts the acknowledged-removal count. |
| 280 | Requests at most ten eligible artifacts through SQL's reference-aware cleanup claim. |
| 281 | Extracts the internally returned exact path. |
| 282 | Requires a valid artifact UUID and an owner-qualified safe path before any destructive call. |
| 283 | Refuses malformed/foreign cleanup inventory rather than attempting a best-effort delete. |
| 284 | Removes only this one exact object through Storage. |
| 285 | Acknowledges SQL cleanup only after physical deletion succeeds; false ack is not counted as complete. |
| 286 | Counts the accepted cleanup acknowledgment. |
| 287 | Returns that count to the dispatcher's sanitized cycle log. |
<!-- /backend-lines -->

## 3. Broker topology and publication

Source: [broker factory/publisher](/Users/softage/Designer%20Projects/starter/cadmium/backend/cadmium_api/broker.py). Configuration does not prove an actual broker/image is running. A dedicated vhost is an operator/preflight requirement; the URL parser alone is not a full deployment-credential validator.

<!-- backend-lines: cadmium_api/broker.py -->
| Line | Explanation |
| --- | --- |
| 1 | Declares that messages contain routing/job identity, not file/database payloads. |
| 3 | Imports explicit broker/namespace environment lookup. |
| 4 | Imports strict namespace validation. |
| 5 | Imports the certificate-required TLS constant. |
| 6 | Imports URL decomposition without logging the supplied connection string. |
| 8 | Imports Celery's app factory. |
| 9 | Imports Kombu exchange/queue declarations used by Celery's AMQP layer. |
| 11 | Reuses strict UUID validation for publisher event/job identities. |
| 13 | Fixes the only three logical task names and their kind mapping. |
| 16 | Defines a factory accepting explicit fixture/operator values or process configuration. |
| 17 | Uses an explicitly passed broker URL even if empty, otherwise reads the named variable with no broker fallback. |
| 18 | Chooses explicit namespace or the named variable/default `cadmium`. |
| 19 | Opens safe URL-parsing error handling. |
| 20 | Parses the broker URL into components. |
| 21 | Requires AMQP(S), a host, nonzero port if supplied, and no query/fragment overrides. This line alone does not require a non-guest user or non-root vhost. |
| 22 | Catches invalid URL/port syntax. |
| 23 | Marks such parsing invalid rather than echoing it. |
| 24 | Tests the final validation result. |
| 25 | Raises a fixed broker-configuration error; the dedicated-vhost/credential policy is additionally enforced by deployment preflight. |
| 26 | Requires 1–32 characters beginning with a lowercase letter and then lowercase letters/digits/underscore/hyphen. |
| 27 | Refuses unsafe namespaces without interpolating the supplied value into logs. |
| 28 | Defines the durable direct tasks exchange under that namespace. |
| 29 | Defines a separate durable fanout dead-letter exchange. |
| 30 | Opens the logical-kind→queue declaration comprehension. |
| 31 | Names each durable work queue and attaches its exact suffix routing key to the tasks exchange. |
| 32 | Selects quorum storage, a broker delivery limit of five, and the dead-letter exchange; these are transport rules, not the SQL attempt counter. |
| 33 | Enumerates exactly model-processing, exports and notifications queues with their logical kinds. |
| 34 | Closes the queue map. |
| 35 | Creates the app with no result backend and an importable task-module include, enabling spawned children to load the same registry. |
| 36 | Opens Celery configuration. |
| 37 | Supplies only the three intended work queues as normal task queues. |
| 38 | Routes each fixed task name to its queue and suffix routing key. |
| 39 | Sets the default queue to notifications; explicit known-task routes still determine ordinary application traffic. |
| 40 | Sets the default exchange name consistently with the declaration. |
| 41 | Sets default exchange type to direct. |
| 42 | Sets the default routing key to the notifications suffix. |
| 43 | Disables silently creating missing task queues. Celery 5.7 framework delayed-delivery housekeeping is a separate bootstep, not disabled by this flag. |
| 44 | Uses JSON serialization and accepts only JSON rather than executable pickle payloads; result serialization is specified consistently although results are unused. |
| 45 | Ignores Celery results and declines to store ignored-task errors; PostgreSQL owns business state. |
| 46 | Acknowledges tasks late, acknowledges normal failure/timeout outcomes, and rejects/requeues worker-loss deliveries. No combination of these alone makes side effects exactly once. |
| 47 | Uses prefetch multiplier one, default concurrency one and child replacement after 20 tasks. |
| 48 | Sets the 1,500,000-KiB post-task memory-recycle threshold and disables remote-control commands. This is not a live RSS hard cap. |
| 49 | Sets 660-second soft and 720-second hard task timers, outside the runtime's inner 600-second work block but inside the SQL lease. |
| 50 | Disables nested Celery publish retries and makes ordinary delivery persistent; the SQL outbox owns publication recovery. |
| 51 | Requires publisher confirms and bounds transport read/write waits to ten seconds. |
| 52 | Sets five-second connection timeout, retry-on-startup and 30-second AMQP heartbeat; startup retry is not a conversion attempt. |
| 53 | Requires certificate verification on AMQPS and uses no TLS for explicitly selected plain local AMQP. |
| 54 | Uses UTC for scheduler timestamps/timezone handling. |
| 55 | Closes the configuration update. |
| 56 | Documents why dead letters must not be included in a normal task consumer's queue set. |
| 57 | Defines that separate durable dead-letter queue behind the fanout exchange. |
| 58 | Makes it quorum-backed with 604,800,000 ms (seven days) message TTL; this does not prune SQL job history. |
| 59 | Retains the queue map on the app for the controlled publisher. |
| 61 | Documents the task-registration fix for spawn-based prefork imports. |
| 62 | Explicitly imports the task module through Celery's loader so shared tasks register in this app as well as child imports. |
| 63 | Returns the configured app without claiming it is connected/healthy. |
| 66 | Defines publication of one claimed SQL outbox event. |
| 67 | States the crucial sequencing contract: return only after confirmation; SQL acknowledgment happens in the caller. |
| 68 | Routes notification events to notify, otherwise uses the event's job kind. |
| 69 | Requires execute/notify event type, an allowed kind and valid event/job UUIDs before connecting. |
| 70 | Refuses malformed internal events with fixed text. |
| 71 | Selects the already-defined queue for the validated logical kind. |
| 72 | Opens a scoped broker write connection. |
| 73 | Makes one explicit connection attempt without hidden retries; an error leaves the outbox unacknowledged. |
| 74 | Declares the separate dead-letter queue/exchange before publishing work that might dead-letter. |
| 75 | Opens a scoped AMQP producer on the same connection. |
| 76 | Sends the fixed task name with exactly one argument, the job UUID, and reuses the outbox UUID as the Celery task ID. |
| 77 | Supplies this producer and the known queue/routing key, not values from an untrusted client. |
| 78 | Disables send retries/results again, selects persistent delivery mode 2 and ten-second confirm timeout. No lease/input/path/token is copied into arguments. |
<!-- /backend-lines -->

## 4. Importable task functions

Source: [tasks](/Users/softage/Designer%20Projects/starter/cadmium/backend/cadmium_api/tasks.py). These are thin synchronous Celery entry points around async business I/O, not a second state machine.

<!-- backend-lines: cadmium_api/tasks.py -->
| Line | Explanation |
| --- | --- |
| 1 | States that top-level imports provide the same named registry to spawn/fork children. |
| 3 | Imports the sync-to-async event-loop runner. |
| 5 | Imports Celery's shared-task decorator, avoiding factory-local task definitions. |
| 7 | Imports UUID validation for notification messages. |
| 8 | Imports the trusted runtime execution helper and bounded provider context. |
| 11 | Defines async business-task delegation with a job ID and fixed kind. |
| 12 | Opens/closes a fresh worker HTTP context around that task. |
| 13 | Awaits the runtime, whose SQL claim gates actual work. |
| 16 | Defines the separate notification delivery coroutine. |
| 17 | Rejects invalid notification job UUIDs before provider access. |
| 18 | Returns without work for invalid identities. |
| 19 | Opens the same explicitly configured worker context for valid delivery. |
| 20 | Calls the terminal-state/uniqueness-guarded SQL notice insertion; no mail provider or model reprocessing occurs. |
| 23 | Registers the exact `cadmium.process_model` name and ignores Celery results. |
| 24 | Defines its one-argument synchronous task function. |
| 25 | Runs async model orchestration in this worker invocation; `asyncio.run` does not make SQL state optional. |
| 28 | Registers the exact `cadmium.prepare_download` name separately. |
| 29 | Defines its one-argument synchronous task function. |
| 30 | Runs async download orchestration with the fixed download kind. |
| 33 | Registers the exact `cadmium.notify` name separately. |
| 34 | Defines the notification task's one argument. |
| 35 | Runs only notification delivery, so a failed/lost notice does not rerun conversion. |
<!-- /backend-lines -->

## 5. Worker CLI composition root

Source: [worker entry](/Users/softage/Designer%20Projects/starter/cadmium/backend/cadmium_api/worker.py).

<!-- backend-lines: cadmium_api/worker.py -->
| Line | Explanation |
| --- | --- |
| 1 | Documents the module/app import path and model-queue example; the operations guide supplies the full qualified process/security setup. |
| 3 | Imports the shared broker/task-registration factory rather than duplicating configuration. |
| 5 | Constructs the exported `app` when Celery imports this module. Missing explicit broker configuration fails; this line does not deploy or start a daemon by itself. |
<!-- /backend-lines -->

## 6. Supervised dispatcher and recovery loop

Source: [dispatcher](/Users/softage/Designer%20Projects/starter/cadmium/backend/cadmium_api/dispatcher.py). It repeatedly recovers SQL state, publishes intent and cleans generated artifacts; it is neither an HTTP background callback nor the legacy daily maintenance scheduler.

<!-- backend-lines: cadmium_api/dispatcher.py -->
| Line | Explanation |
| --- | --- |
| 1 | Identifies this as a separately supervised process, away from HTTP and CPU-heavy conversion. |
| 3 | Imports command-line parsing for the optional single cycle. |
| 4 | Imports event-loop execution, stop events, bounded waits and thread offloading. |
| 5 | Imports sanitized cycle logging. |
| 6 | Imports SIGTERM/SIGINT names for graceful stopping. |
| 7 | Imports callable/awaitable types for an injectable asynchronous publish operation. |
| 9 | Imports the real app factory and confirm-waiting publisher. |
| 10 | Imports generated-artifact cleanup and the shared worker HTTP context. |
| 11 | Imports the provider type for the testable single-cycle core. |
| 13 | Creates this module's logger. |
| 16 | Defines one bounded dispatch pass; its publish callback can be tested independently of AMQP. |
| 17 | Initializes the count of publications whose SQL acknowledgments were accepted. |
| 18 | Explains one-at-a-time event claiming: a slow first publication must not consume later messages' 60-second leases. |
| 19 | Limits the pass to 20 publication opportunities. |
| 20 | Requests one due outbox event using SQL's locking/lease RPC. |
| 21 | Checks whether there is any claimable event. |
| 22 | Ends the pass early if not; no busy empty-queue loop. |
| 23 | Selects the one claimed event. |
| 24 | Awaits publication/confirmation before any SQL acknowledgment. |
| 25 | Acknowledges only this event ID and its current publisher lease; a stale/expired ack returns false. |
| 26 | Counts a publication only when that SQL acknowledgment is true. |
| 27 | Returns the accepted-ack count; exceptions propagate so unacknowledged intent remains recoverable. |
| 30 | Defines continuous operation or an explicitly requested one-cycle run. |
| 31 | Creates one configured Celery app for the publisher lifetime. |
| 32 | Creates an async event to represent requested shutdown. |
| 33 | Gets the running loop for signal registration. |
| 34 | Iterates termination and interactive-interrupt signals. |
| 35 | Registers stop-event setting rather than abruptly killing an in-flight publication. |
| 36 | Initializes the bounded consecutive-failure counter. |
| 37 | Starts final cleanup protection for the app/signal handlers. |
| 38 | Opens the explicit jobs-enabled provider context once for the dispatcher loop. |
| 39 | Starts another cycle only while shutdown has not been requested. |
| 40 | Opens a per-cycle failure boundary. |
| 41 | Runs bounded SQL recovery of abandoned/deadline jobs, expired downloads and lost-intent replay first. |
| 42 | Dispatches with synchronous AMQP work offloaded to a thread, keeping the asyncio loop available for signals/I/O. |
| 43 | Runs only generated-artifact cleanup after publication. A publication exception can defer cleanup until a later successful cycle. |
| 44 | Logs published/removed counts, not event inputs, names, paths or provider text. |
| 45 | Resets failure backoff after a complete successful cycle. |
| 46 | Handles ordinary cycle exceptions uniformly; it does not discard the durable intent. |
| 47 | Documents the forbidden log data explicitly. |
| 48 | Emits one fixed recovery-oriented warning without the original exception. |
| 49 | Caps the failure exponent counter at four so backoff cannot grow unbounded. |
| 50 | Detects single-cycle operator/test mode. |
| 51 | Makes a failed single cycle exit non-successfully with a sanitized RuntimeError and no chained provider traceback message. |
| 52 | Checks single-cycle mode after a successful cycle. |
| 53 | Exits that loop rather than scheduling another pass. |
| 54 | Begins an interruptible inter-cycle wait. |
| 55 | Waits for shutdown or a delay: 5 seconds healthy, then 10/20/40/60-second capped failure backoff. This is not a whole-cycle deadline. |
| 56 | Recognizes a normal wait timeout. |
| 57 | Continues to the next cycle; timeout here is not a job failure. |
| 58 | Runs lifetime cleanup on return or exception. |
| 59 | Closes the Celery application's resources. |
| 60 | Iterates the two signal registrations owned by this function. |
| 61 | Removes them from the event loop rather than leaving stale handlers. |
| 64 | Defines the command-line entry wrapper. |
| 65 | Uses the module docstring as the parser's description. |
| 66 | Adds `--once` as a boolean opt-in to one bounded cycle; absence means continuous supervision is expected. |
| 67 | Parses actual command arguments and rejects unknown options normally. |
| 68 | Configures concise level/message logging without adding provider-body diagnostics. |
| 69 | Runs the async dispatcher with the parsed one-cycle flag. |
| 72 | Ensures the CLI executes only when invoked as the main module, not on ordinary import. |
| 73 | Calls the CLI wrapper. |
<!-- /backend-lines -->

## 7. Jobs-only changes in existing uploads

Source: [upload handler](/Users/softage/Designer%20Projects/starter/cadmium/backend/cadmium_api/features/uploads.py). All other lines belong to the pre-existing FastAPI port. Shared validators, reservation quota, revision snapshotting, bounded token fanout and stored-file/client-finalize logic were preserved.

<!-- backend-lines: cadmium_api/features/uploads.py -->
| Line | Explanation |
| --- | --- |
| 70 | Detects the explicit `processing:"server"` request; omitted processing remains the legacy client path. |
| 71 | Allows only omission/null or the exact server value, not an invented processing mode. |
| 72 | Rejects invalid mode with 400 before business I/O. |
| 73 | Requires jobs enabled and the ordered `files` array shape for server mode, including a single source. |
| 74 | Returns 503 when server processing is unavailable in that shape/deployment. |
| 77 | After shared source validation, rejects any non-STEP/STP source only for background mode. |
| 78 | Gives the supported-server-formats message without changing legacy format support. |
| 79 | Adds the JOBS-API-001 server-only display-name guard for colon and DEL. Shared validation already rejects C0 controls, separators and lone surrogates. |
| 80 | Continues that same condition with a **UTF-16 code-unit** ceiling of 180 for every source, matching JavaScript/converter semantics rather than Python code-point count. |
| 81 | Returns safe 400 before storage usage/reservation/signing when any name is incompatible. It does not echo the rejected filename. |
| 109 | Replaces the old inline request-payload expression with a named manifest holding unchanged model kind, stored sources and optional revision snapshot. |
| 110 | Selects only the new server-processing path. |
| 111 | Adds `processing:"server"` to that stored manifest so SQL enqueue/foreground-finalize can distinguish it. |
| 112 | Persists the named manifest using the same existing service update and unchanged owner/reservation/unfinalized filter on line 113. |
| 115 | Selects server mode after the legacy GLB/thumbnail token targets were initialized. |
| 116 | Clears those client-generated-output targets. The existing next line still adds the indexed originals, so server users receive source tokens only. |
| 127 | Defines the new optional resume authorization endpoint helper. |
| 128 | States that it renews exact-key tokens and never reopens queued/finalized input identity. |
| 129 | Checks the feature gate before reservation lookup. |
| 130 | Refuses while disabled with the existing background-unavailable message. |
| 131 | Narrows the already-authenticated caller. |
| 132 | Reads only the reservation ID from the body; source/path replacements are not accepted. |
| 133 | Checks it as a UUID. |
| 134 | Returns safe 400 for invalid identity. |
| 135 | Reads the reservation's age and stored manifest using the privileged adapter, opening exact filters. |
| 136 | Requires this ID, this caller's owner ID and `finalized=false`; service privilege is not used as permission to access other users. |
| 137 | Closes that filtered lookup. |
| 138 | Refuses missing or older-than-24-hour reservations using the pre-existing timestamp helper/lifetime. |
| 139 | Uses a generic unavailable message rather than exposing foreign/finalized/expired distinctions. |
| 140 | Extracts the saved manifest, not a body-supplied replacement. |
| 141 | Requires a dictionary explicitly marked server processing. |
| 142 | Refuses legacy/client reservations through this new resume helper. |
| 143 | Checks whether any background job already references this reservation. |
| 144 | Treats even an existing terminal job as consumed identity rather than reopening its originals. |
| 145 | Returns 409 directing the user to Jobs, without issuing new tokens. |
| 146 | Reuses canonical stored-source/path validation against the caller/reservation prefix, with no body metadata fallback. |
| 147 | Creates the response's upload-target dictionary. |
| 148 | Iterates the validated stored sources in their original order. |
| 149 | Renews a scoped token for only that saved exact key. |
| 150 | Records each indexed source slot with its unchanged key and new token. |
| 151 | Returns reservation ID, source-only upload targets and the validated original source list. This backend helper does not implement frontend reload resume. |
| 219 | Detects a server-processing manifest during the existing client-finalize path, after ownership/age checks. |
| 220 | Refuses with 409 so client-supplied generated bytes cannot bypass the background worker/SQL finish protocol. |
| 272 | Adds recognition of the new `action:"resume"` branch inside the existing bounded upload route. |
| 273 | Delegates that action to the restricted resume helper; reserve/finalize behavior otherwise remains unchanged. |
<!-- /backend-lines -->

## 8. Feature flag, safe errors, provider extraction and routing

### Settings

Source: [config](/Users/softage/Designer%20Projects/starter/cadmium/backend/cadmium_api/config.py).

<!-- backend-lines: cadmium_api/config.py -->
| Line | Explanation |
| --- | --- |
| 28 | Adds an immutable settings field defaulting jobs to false; existing callers/tests need not opt in accidentally. |
| 99 | Enables only when the explicit environment value lowercases to `true`; absent/other values remain false. It reads the process environment, not a dotenv file or public browser flag. |
<!-- /backend-lines -->

### Safe provider reason vocabulary

Source: [errors](/Users/softage/Designer%20Projects/starter/cadmium/backend/cadmium_api/errors.py).

<!-- backend-lines: cadmium_api/errors.py -->
| Line | Explanation |
| --- | --- |
| 10 | Starts an immutable set of allowed SQL business reasons. |
| 11 | Permits exactly invalid-request/file, unavailable-reservation and idempotency-conflict categories on this line. |
| 12 | Adds exactly quota, permission, revision and dependency categories; arbitrary provider prose is not accepted. |
| 13 | Closes the frozen allowlist. |
| 19 | Extends the existing constructor with optional `reason` while preserving status/code defaults and compatibility with existing callers. |
| 23 | Stores a reason **only** for SQLSTATE `P0001`, an actual string and exact allowlist membership; otherwise stores None. The base exception message remains the unchanged fixed `Upstream request failed`. |
<!-- /backend-lines -->

### Provider response extraction

Source: [provider](/Users/softage/Designer%20Projects/starter/cadmium/backend/cadmium_api/provider.py).

<!-- backend-lines: cadmium_api/provider.py -->
| Line | Explanation |
| --- | --- |
| 60 | Extracts a candidate `message` only from a dictionary response body; non-JSON/other shapes produce None. This temporary extraction is not public disclosure. |
| 61 | Replaces the old two-argument raise with status, a string-only code and that candidate reason; `ProviderError` immediately filters it to the fixed vocabulary. Existing response parsing and generic failure handling remain unchanged. |
<!-- /backend-lines -->

### Main router integration

Source: [main](/Users/softage/Designer%20Projects/starter/cadmium/backend/cadmium_api/main.py).

<!-- backend-lines: cadmium_api/main.py -->
| Line | Explanation |
| --- | --- |
| 20 | Adds the jobs feature module to the existing feature import; it does not import the Celery worker app into the HTTP process. |
| 77 | Adds that module to the existing router loop. The unchanged next line attaches its routes under `/api`, retaining shared middleware/error/auth policy. |
<!-- /backend-lines -->

## 9. Dependencies and the generated lock

Source: [Python manifest](/Users/softage/Designer%20Projects/starter/cadmium/backend/pyproject.toml).

<!-- backend-lines: pyproject.toml -->
| Line | Explanation |
| --- | --- |
| 8 | Adds runtime `celery>=5.6,<6`: permits the intended major-version family while the lock pins a concrete install. Celery brings its messaging/pool/CLI dependencies; RabbitMQ is still a separate server, not a Python package installed by this line. |
| 18 | Preserves the existing pytest requirement, adds `psycopg[binary]>=3.2,<4` for the SQL-test driver and pins `pgserver==0.1.4` for reproducible packaged PostgreSQL binaries in the guarded temporary-cluster runner. Both additions are development-only, excluded by production `--no-dev`; production workers still use the HTTPS Provider, not a direct application database URL. The runner owns explicit loopback cluster startup/cleanup, rather than adopting a system database service. |
<!-- /backend-lines -->

The [uv lock](/Users/softage/Designer%20Projects/starter/cadmium/backend/uv.lock) is **generated dependency metadata**, not application logic. It currently contains **47 package records including the virtual project**, not 47 newly authored dependencies. The initial jobs lock had 43; the later pgserver pin adds four development package records. Resolution added the following package families to the existing environment:

| Locked addition | Purpose |
| --- | --- |
| Celery **5.7.0** | Task application, task registry, worker lifecycle and configuration. |
| Kombu **5.7.0**, amqp **5.4.2**, vine **5.1.0** | Messaging abstractions, AMQP transport/protocol and asynchronous promise utilities used by the framework. |
| Billiard **4.3.2** | Celery's process-pool implementation; the app's importable-task fix matters for child registration. |
| click-didyoumean **0.3.1**, click-plugins **1.1.1.2**, click-repl **0.4.1** | Celery command-line completion/plugins/interactive helpers; the existing Click dependency is reused. |
| prompt-toolkit **3.0.53**, wcwidth **0.9.5** | Terminal interaction and character-width support pulled by those CLI helpers, not CAD parsing. |
| python-dateutil **2.9.0.post0**, six **1.17.0**, tzlocal **5.4.5** | Framework date/time parsing, compatibility and timezone discovery; application scheduling remains UTC/SQL availability. |
| psycopg **3.3.9**, psycopg-binary **3.3.9** | Development SQL-test client and its locked platform implementation. |
| pgserver **0.1.4**, fasteners **0.20**, platformdirs **4.14.9**, psutil **7.2.2** | Later verification-only packaged PostgreSQL dependency and its locking/platform-directory/process-utility dependencies. The lock includes Python/platform-specific binary wheels; it does not install a global PostgreSQL service or authorize remote SQL. See the [guarded runner contract](/Users/softage/Designer%20Projects/starter/cadmium/backend/docs/jobs/INTEGRATION.md#reproduce-safely). |

Project dependency edges and required-version metadata now mention Celery, the psycopg binary extra and the exact pgserver pin. Each generated package record identifies version/source, dependency edges/markers, distributions, wheel compatibility, URLs, sizes and integrity hashes. These support repeatable compatible installs across platforms; they are not broker connections, runtime file downloads or secrets. Do not hand-edit every wheel hash or describe hashes as business-code lines. The Python version requirement and unrelated existing package requirements are preserved. Converter npm dependencies and frontend TUS dependencies are documented in their owners' guides, not reclassified as these Python changes.

`uv sync --locked` checks that the lock satisfies the manifest instead of silently resolving a different graph; operator installation still requires explicit environment/setup approval. No install, lock rewrite, deployment or dependency downgrade was performed by this documentation pass. The ordinary TestClient deprecation warning was not suppressed by changing dependencies.

## 10. Snapshot fingerprints and verification method

These are **SHA-256 of complete UTF-8 source bytes**, not editor mutation tokens. They make line-number drift detectable. A changed hash requires rereading the source, refreshing its explanations and recounting before claiming the ledger still matches. For partial modules the hash covers the whole file, but the line count above covers only the explicit jobs delta.

| Source | SHA-256 |
| --- | --- |
| [Jobs API](/Users/softage/Designer%20Projects/starter/cadmium/backend/cadmium_api/features/jobs.py) | `3ced0db110ad50186b2edb43e55cf8c94f233b3786e70890c8b5adbf1494ffe8` |
| [Runtime](/Users/softage/Designer%20Projects/starter/cadmium/backend/cadmium_api/job_runtime.py) | `ccb9b1ee36b4c3596dc9e08614700137e34abdf351880ce6630b3d1e66da6e27` |
| [Broker](/Users/softage/Designer%20Projects/starter/cadmium/backend/cadmium_api/broker.py) | `4f085eb8f6cc8ad7a7a16a4dcc310b5c44ead8a5691c98eaeddbd4daa112c53a` |
| [Tasks](/Users/softage/Designer%20Projects/starter/cadmium/backend/cadmium_api/tasks.py) | `aa79b0688f86817f3e8606fddc9edba38cf2edc9825af6528f1846be3c909a7f` |
| [Worker](/Users/softage/Designer%20Projects/starter/cadmium/backend/cadmium_api/worker.py) | `087bf6a197fd08e80a5a2fec67d28d55c38d7d8fb7df315279c82f21c3c8d183` |
| [Dispatcher](/Users/softage/Designer%20Projects/starter/cadmium/backend/cadmium_api/dispatcher.py) | `7ca4f81377ba18cf0de451c1a60e0a2548892943ca35fc7818d39b89cef4ac09` |
| [Uploads](/Users/softage/Designer%20Projects/starter/cadmium/backend/cadmium_api/features/uploads.py) | `7a9cc2afb45d238c22d9e4b2e16fdeeaa964de3a1981d488abb68ef2baa05fb2` |
| [Config](/Users/softage/Designer%20Projects/starter/cadmium/backend/cadmium_api/config.py) | `77883d29bd5022642b3fbd346be16faaebe595321969224def808672d01a998e` |
| [Errors](/Users/softage/Designer%20Projects/starter/cadmium/backend/cadmium_api/errors.py) | `b971d471c13a4106a2271223d028fa3406e6988bdefa58530fdbdcb711533956` |
| [Provider](/Users/softage/Designer%20Projects/starter/cadmium/backend/cadmium_api/provider.py) | `681c3b63b5304725379cc5e73c22a526dc733f50bae7b984dad2163d562951cc` |
| [Main](/Users/softage/Designer%20Projects/starter/cadmium/backend/cadmium_api/main.py) | `d5603126670e982a4402b687ecdb059e8d84e4f281c39e874b630df01913fd62` |
| [Python manifest](/Users/softage/Designer%20Projects/starter/cadmium/backend/pyproject.toml) | `01a303f4e124427b116f9e3dc7a9c8993ca597da74c4cb6584167bd730c317ee` |
| [uv lock (mechanical metadata only)](/Users/softage/Designer%20Projects/starter/cadmium/backend/uv.lock) | `ed66d720a3843f05ed9e91bed62900a0b6ee3d1dc938aceba40af31cde562c20` |

The executed read-only audit passed **639/639 in-scope nonblank lines across 12 files**, with no missing/duplicate/out-of-file explanations, current source fingerprints and the current 47-package lock fingerprint. It also rechecked the API/runtime test guide's **1,069/1,069 nonblank test lines** and both test-file fingerprints. The audit parses each `backend-lines` section's numeric rows, expands any inclusive ranges and compares coverage to full modules or the exact incremental maps. It measures **explanation completeness**, not execution/branch coverage. Local links, Python/TOML parseability and whitespace are checked separately without importing the application, reading credentials or connecting to services. The [primary tutorial's verification ledger](/Users/softage/Designer%20Projects/starter/cadmium/backend/JOBS.md#11-verification-implemented-locally-proved-still-gated) and [offline test report](/Users/softage/Designer%20Projects/starter/cadmium/backend/docs/jobs/TESTS-API.md) distinguish actual tests from remaining Linux/hosted/production acceptance.

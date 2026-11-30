# CADmium FastAPI — Low-level design

**Later opt-in jobs extension:** [JOBS.md](/Users/softage/Designer%20Projects/starter/cadmium/backend/JOBS.md) documents the additional `/jobs` and `/notifications` APIs, original-only STEP reservations, Celery/RabbitMQ workers and migration 009. Its [database contract](/Users/softage/Designer%20Projects/starter/cadmium/backend/docs/jobs/DATABASE.md) and [backend line guide](/Users/softage/Designer%20Projects/starter/cadmium/backend/docs/jobs/BACKEND-LINES.md) are authoritative for that extension. The existing foreground and streaming paths described below remain; full account exports are not queued. Jobs default off pending staging/hosting qualification.

## Modules and call graph

```text
Next /api/[...path] — same-origin relay; /auth/callback unchanged
  → main.py: app factory, lifespan HTTP pool, no-store and gateway checks
    → deps.py: optional caller / active user / operator dependencies
      → features/: application use cases and APIRouters
        → validation.py: bounded model metadata and CAD signatures
        → provider.py: caller- or service-scoped Auth, PostgREST and Storage I/O
        → media.py: signed Cloudinary adapter (photos only)
```

`Context` is immutable and specific to one request. It produces an invoker adapter (`db`) using the verified user token, or a privileged adapter (`admin`) used after feature-specific authorization. It never mutates a shared client's credentials. The common HTTP client has 32 connections (16 idle keep-alive), a 5 s connect timeout, and 20 s I/O defaults. The client follows no redirects and does not inherit proxy environment variables. Feature-owned limits are below. Tests inject a transport at the app boundary rather than changing business code.

## HTTP compatibility

All paths below are relative to `/api`. Existing body property names, response envelopes, attachment names, and frontend routes remain in use. New routes replace direct browser/PostgREST application calls. Supabase Auth and signed Storage transfer are still direct by design.

| Path and methods | Handler module and contract | Access |
|---|---|---|
| `GET /models?scope=catalog\|uploads\|saved` **New** | `models`; `{models}` with signed thumbnails when available. Catalog excludes six seeded copies; curated samples stay local. | Catalog public-only; other scopes self-only |
| `GET /models/{id}?version=` | `models`; `{record, versions, glbUrl, originalUrl, sources, annotations, uploader, uploaderHandle}`. | Exact model RPC. Prior revisions inherit current visibility and blocks. |
| `PATCH /models/{id}` **New**, `DELETE /models/{id}` | `models`; edit only title, description or visibility; delete returns `{deleted, cleanupPending}`. | Owner filter plus RLS |
| `GET/POST/DELETE /models/{id}/bookmark`, `POST /models/{id}/annotations` **New** | `models`; `{saved}` or `{annotation}`; note vectors are finite. | Self-only bookmarks of public models; model-owner notes |
| `GET/POST/DELETE /models/{id}/views?view=`, `POST /models/{id}/thumbnail` | `views` and `models`; list or exact saved view, set opening view, update PNG (`thumbnail` form field). | A shared exact view requires current model access; newest opening view and thumbnail are owner-only. |
| `POST /uploads` | `uploads`; `action=reserve` → `{id, uploads, sources}`; `action=finalize` → `{id, versionId?}`. Legacy single-file fields remain available. | Active user, owner-bound upload reservation |
| `GET /featured/wireless`, `GET/POST /conversions/f3d` | `models`; public GLB stream or 404; retired F3D status/410. | No service role or account required |
| `GET/PATCH /profile`, `GET/POST /profile/avatar`, `GET /activity/{id}` | `community`, `media`; profile, JPG/PNG/WebP (`photo` form field), and DB-scoped activity. | Self profile edits; public avatar capability; activity RPC decides exposure |
| `GET /people`, `GET/POST/DELETE /people/{handle}`, `GET /feed` | `community`; search and relationship, follow/unfollow, public uploads and revision notifications. | Public search/profile; active user for follows/feed; blocks enforced |
| `GET/POST /workspace`, `POST /reports`, `POST /diagnostics` **New** (diagnostics only) | `workspace`; collections, storage, recent models, blocks, reports, allowlisted diagnostic codes. | Self-only workspace, authorized report target, guest diagnostics no-op |
| `GET /account?files=true`, `DELETE /account` | `account`; JSON or streaming ZIP, confirmed deletion via RPC. | Active user, own records and asset keys |
| `GET /maintenance?dryRun=true`, `GET/POST /operations` | `operations`; durable cleanup, moderation, diagnostics counters. | Exact operator bearer, separate from identity |

Validation and domain failures use `{ "error": "..." }`; 401 is unauthenticated, 403 denied, 404 absent or inaccessible, 409 conflicts, 413 oversized, 429 avatar quota, and 503 unavailable dependency/config. F3D intentionally returns 410. The unauthorized operator dashboard and unavailable featured asset keep their legacy empty responses. Some formerly generic 400 failures now have more specific statuses. FastAPI publishes route discovery at `/docs` and `/openapi.json` when enabled. Stream errors after response headers can only terminate the stream, not turn it into a JSON error.

## State and consistency

- **Upload reservation**: the SQL `reserve_upload` RPC enforces 10 per rolling hour. `request_payload.kind=model` contains normalized source names, unit, 3D placement, sizes, paths, and optional `{modelId, expected, label, notes}`. The client may not choose Storage paths. Finalization reads the owner-bound manifest, rejects reuse or age over 24 h, validates all files, and checks actual storage usage around the write. Scope is at most 32 originals and 100 MiB of original bytes; GLB and thumbnail are checked separately.
- **Byte validation**: query object info, verify length against reserved size, obtain a signed read, and inspect at most 64 KiB using a range request. Check extension-specific magic and structure; do not treat this as malware scanning or full geometric validation. Cap verification fan-out at four and disable upload overwrites. Asset link TTL is 60 s for models/originals and 120–300 s for card images. File buffers do not contain the entire model.
- **Commit**: initial model insert is unique on the reservation UUID; a trigger writes version 1 in the same transaction. The separate `finalized` mark can lag. Cleanup checks for an existing model and protects current/retained asset references. Existing `commit_model_revision` locks the model, checks the stored expected number, appends the retained revision, resets the opening view, and marks the reservation finalized. Conflicts are surfaced rather than retried automatically.
- **Views**: persist only a versioned, bounded state DTO (view/camera/part fields, no URLs or tokens). Exact shared-view RPC must resolve to the same model in the request. Opening view writes compare the model's current version number. Current and retained versions stay backed by existing policies.
- **Public revision cache**: `GET /models/{id}` calls `get_visible_model` first. Only a currently public record can use `RevisionCache.get_or_load`. Key syntax is `cadmium:<namespace>:<project-hash>:public-revisions:v1:<model-id>:<current-version>`. A miss reads the projection with caller RLS and caps revision numbers at the current snapshot, then validates the list and attempts `SET ... EX` (default 60 s, max serialized value 256 KiB). The next revision changes the lookup key; no write-side Redis transaction is needed. A 150 ms command budget and 5 s per-process cooldown on Redis failures preserve fall-through to Supabase. The usual authorization check, exact-version lookups, and asset signing are never cached. [Redis lesson and lab](REDIS.md).
- **Model and media deletion**: deletion hides the model before attempting owner-scoped Storage cleanup; its SQL trigger queues retained paths. Thumbnail replacements compare the observed pointer and version before setting a new pointer. Avatar replacements verify the Cloudinary signature and delivery host; ambiguous writes must not delete a possibly active photo. Maintenance retries detached assets, never arbitrary client paths.
- **Maintenance**: sweep unfinalized reservations past 48 h; list bounded owner prefixes and exclude live/retained keys. Claim pending jobs by conditional update; reclaim leases past an hour. Account deletion first disables visibility, then the worker deletes verified owner Storage keys and profile photo before removing auth. Dry-run inspects only. Reference scans/deletes and storage-quota/report count check/writes are not cross-system transactions; use one scheduler and do not claim total race elimination. A transactional initial-finalize RPC and atomic report quota can be added later if justified.
- **Portability**: `account.json` and owner-relative `files/` entries inside a ZIP64 stream. Reject potentially unsafe archive paths. Page owner-scoped metadata deterministically, cap metadata and entry counts, and forward bounded chunks with backpressure. Data deleted during export is not a snapshot and may require a retry; no local disk or separate archive bucket is used.

## Bounded inputs and operations

Next accepts at most 2 MiB + 64 KiB per API request; FastAPI further caps JSON by route (e.g. upload JSON 32 KiB, a view 256 KiB) and verifies multipart byte count and image magic. All IDs and scope parameters are bounded or validated before building PostgREST filters. Supabase grants and RLS remain defense in depth, not something the Python adapter reimplements. Dynamic responses are `no-store`. Provider errors log status only; keep default URI/access logging disabled on the backend and avoid logging uploaded file names, bearer headers, or signed URLs in the gateway/host.

See [HLD](HLD.md) and the [deployment and verification runbook](README.md).
# CADmium FastAPI — High-level design

**Background-jobs extension:** the later, opt-in [Celery/RabbitMQ implementation](/Users/softage/Designer%20Projects/starter/cadmium/backend/JOBS.md) adds migration 009, an outbox dispatcher, isolated server STEP workers, queued model downloads and in-app notifications. It is locally implemented/tested, not activated in production. That extension supersedes the original port's no-broker/no-new-migration constraints below; the foreground conversion and guest paths remain supported.

## Goals and constraints of the original FastAPI port

- Move application behavior out of Next.js without changing the site, its URLs, or its 3D/CAD pipeline.
- Keep the existing Supabase project, user IDs, grants and row-level security (RLS), model and revision IDs, private Storage bucket, and Cloudinary assets. **No new database migration** is part of this port. The existing schema through migration 008 is the baseline.
- Support public samples without accounts or an API dependency. Signed-in uploads, saved views, collections, profiles, and operations must use the same access rules as the prior implementation.
- Keep potentially large original files out of application servers. Do not add a second database, an ORM that bypasses RLS, a message broker, or independent microservices for this workload.

## System boundaries

```mermaid
flowchart LR
    Browser["Browser: Next.js UI, Three.js, CAD workers"]
    Web["Next.js: same-origin API relay and OAuth callback"]
    Api["FastAPI: application rules and authorization"]
    Auth["Supabase Auth"]
    Data["Supabase PostgREST + PostgreSQL RLS/RPCs"]
    Cache["Optional Redis: public revision summaries"]
    Storage["Supabase private model storage"]
    Media["Cloudinary: profile photos"]
    Cron["One scheduled maintenance caller"]
    Browser -->|"Cookie + /api/*"| Web
    Browser -->|"Sign-in / refresh"| Auth
    Web -->|"PKCE and OTP callback"| Auth
    Web -->|"Access token + gateway key"| Api
    Api -->|"Verify caller"| Auth
    Api -->|"User token or narrowly scoped service action"| Data
    Api -->|"GET or SET EX after live authorization"| Cache
    Api -->|"Sign, validate, stream, clean"| Storage
    Browser -->|"Signed upload / download"| Storage
    Api -->|"Sign photo upload / delete"| Media
    Cron -->|"Operator bearer"| Web
```

### Security model

1. Supabase owns identity, passwords, OAuth, magic links, and refresh. The existing web origin owns the session cookie and callback, so no cookie-sharing or CORS migration is needed.
2. Next checks mutation origins, strips browser-supplied authorization and internal headers from user traffic, and forwards **only the Supabase access token** and the server-to-server gateway secret. For the exact operator routes it relays only the caller's separate cron bearer. It does not make business or ownership decisions.
3. FastAPI verifies a supplied bearer at Supabase Auth. Ordinary requests pass the same bearer and public project key to PostgREST. Anonymous reads use the public project role. The DB remains the authority for row visibility, ownership, blocks, and database-enforced quotas.
4. Only FastAPI holds privileged application credentials. A route may read immutable asset paths or sign with the service role only after establishing visibility or ownership; operator-only work requires the separate cron bearer. The gateway key is not user authentication and never reaches browser code. Existing database policies still apply to direct untrusted Supabase clients; moving app calls does not revoke those grants.
5. Private reads and signed URLs are never cached by the application. A URL already issued remains usable until expiry; changing visibility prevents new signing, not revocation of an in-flight download.

### The write path for models

```mermaid
sequenceDiagram
    participant UI as Browser CAD worker/UI
    participant API as FastAPI via Next.js
    participant DB as Supabase PostgreSQL
    participant Files as Supabase Storage
    UI->>UI: Convert CAD locally and render thumbnail
    UI->>API: Reserve with filenames, sizes, units, placements
    API->>DB: Verify quota and save owner-scoped reservation manifest
    API->>Files: Mint upload tokens for exact immutable keys
    API-->>UI: Reservation ID and per-file upload tokens
    UI->>Files: Upload original(s), GLB and thumbnail directly
    UI->>API: Finalize with reservation ID and display metadata
    API->>Files: Verify object metadata and bounded file prefixes
    API->>DB: Insert model or commit revision through existing RPC
    API-->>UI: Model ID (and revision ID for a revision)
```

## Reliability and scaling

| Concern | Design and trade-off |
|---|---|
| Independent releases | Two deployable processes: Next and one modular FastAPI API. No application worker depends on local disk for durable state. Deploy staging first, then cut over the frontend. Roll back to the previous Next release without rolling back the DB. |
| Latency and load | Keep the API near the Supabase region. Async pooled connections, bounded pages, batch thumbnail signing, and four-way upload verification limit fan-out. User verification adds one Auth request for a bearer; do not cache access decisions. No throughput or uptime SLA has been measured. |
| Shared read cache | Optional Redis lets API replicas reuse one short-lived copy of a public model's revision summaries. Supabase always checks access first. Keys include the current revision number, and timeouts fall back to Supabase; Redis is not part of readiness or durable data. No signed links, private or unlisted revisions, or full API responses are cached. [Beginner walkthrough](REDIS.md). |
| Storage and streaming | Direct uploads/downloads use expiring Storage capabilities. Featured GLB and account ZIP are streamed rather than staged on disk. Vercel/host request timeouts remain part of the contract; benchmark large exports before cutover. |
| Durability | PostgreSQL is authoritative. Revisions use a DB transaction; deletion creates durable cleanup work. Object storage and Postgres are not one transaction. Expired reservations are reconciled; a previously committed model is protected even if the reservation mark was interrupted. |
| Background work | Keep the existing job table, conditional claim, bounded batches, leases, and retry path. Run one destructive maintenance schedule, not two during cutover or rollback. Dry-run makes no writes. |
| Dependency failure | Guest assets still work if the API is offline. Return sanitized errors for cloud failures and avoid automatic mutation retries. Readiness probes a small public query and checks required config; check privileged operations in staging separately. |

See [LLD](LLD.md) for concrete route contracts, state transitions, and failure behavior, and [the runbook](README.md) for rollout gates.
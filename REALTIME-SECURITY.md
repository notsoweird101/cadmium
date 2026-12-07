# CADmium — live community and account security

This branch extends the **pre-FastAPI Next.js / Supabase application**. It does not install Celery, apply the FastAPI branch’s migration `009`, or use a long-running socket process in Vercel. The CAD viewer, signed Storage transfers, and browser conversion remain in place. The original CADmium site and database have **not** been changed. This branch has its own [Vercel site](https://cadmium-realtime.vercel.app) and separate [Supabase project](https://supabase.com/dashboard/project/qusjpwkiqlsbxwlkaguq).

## Try it locally

Requires Node 24, running Docker, and Docker Compose (plugin or standalone). Use this worktree, not the FastAPI checkout:

```sh
npm ci
node scripts/local-stack.mjs up
node scripts/local-web.mjs build
node scripts/local-web.mjs start
```

- [Sign in or create an account](http://localhost:5185/sign-in). For signup confirmation and password recovery, open [local Mailpit](http://127.0.0.1:54324). Use the confirmation link in the **same browser profile** that requested it (PKCE).
- [Chat](http://localhost:5185/chat): use two browser profiles for a live send. General is for all active members. Team rooms are private to the explicit roster and verified administrators. Messages are text-only, with paginated history and removal.
- [Upload a CAD model](http://localhost:5185/upload). The owner gets an alert **after** the model or revision commits, not when transfer starts or conversion completes. Another account following the owner gets a separate alert **only** for a public release. Click the bell to read or mark the displayed page read. Existing follow-alert preferences are preserved; new accounts start with following alerts on and can opt out in the workspace.
- [Account security](http://localhost:5185/settings/security): enroll a TOTP authenticator, verify the current session, remove a factor, or sign out other sessions.
- [Administration](http://localhost:5185/admin): with an enrolled admin, search members and change roles, create team rooms, and add/remove room access. The admin account menu link is also available after sign-in. There is no open enrollment to team rooms.

### Assign the first admin

1. Create and confirm your account, then enroll and verify an authenticator in **Account security**.
2. Find your **Auth user UUID**. For this disposable local stack, run `node scripts/local-stack.mjs sql "select id, email from auth.users where confirmed_at is not null"` and match the confirmed account. In staging, verify the UUID via the Supabase Auth admin console.
3. Locally, run `node scripts/local-stack.mjs bootstrap-admin <verified-auth-uuid>` (replace the placeholder), then open [Administration](http://localhost:5185/admin). For staging, use the [operator transaction at the end of migration 010](supabase/migrations/010_realtime_rbac_security.sql#L545) as the migration owner. Both refuse to create another admin if one is already active. Later changes go through **Administration**.

Promotion never comes from editable profile/signup metadata. Keep a second MFA-enabled admin for recovery from identity-provider lockout or account removal.

Local Auth, PostgreSQL, Realtime, PostgREST, and Storage are actual Supabase components. Mailpit catches mail locally. The local gateway and its generated test secrets are **not a production deployment**; they bind to loopback only. `node scripts/local-stack.mjs down` stops services without deleting their data; `reset` removes the local volumes. No production `.env.local` is needed or should be copied into this worktree. The local Google provider uses a placeholder client ID, so it can verify the PKCE redirect but not consent.

## Roles and permissions

| Permission | Member | Team leader | Admin with current MFA (AAL2) |
| --- | --- | --- | --- |
| Use General, own inbox, own model workspace | Yes | Yes | Yes |
| Read/send in a private team room | Only when assigned | Only when assigned | Yes |
| Remove another person’s room message | No | Only in an assigned team room | Yes |
| Change roles / create team rooms / change room roster | No | No | Yes |
| Read someone else’s inbox or private CAD files | No | No | No |

An admin at AAL1 keeps ordinary member permissions until verified. Team leader is a stored role plus an explicit room assignment; neither alone grants moderation everywhere. Model permissions are still determined by original CADmium ownership/visibility rules. Admin role changes and room membership changes are serialized in SQL and checked against the live role, active account, and current AAL2 session. Application admins cannot edit the metadata-only audit trail or change their own admin role. An operator using database-owner privileges is a separate trust boundary; the audit is append-only to application callers, not an externally anchored tamper-proof ledger.

## Real-time and transactional design

- **Chat:** `POST /api/chat/{room}` verifies the Supabase user, encrypts the message on the Next server, and uses a service-only SQL function to recheck room access and enforce per-user send limits. A client message UUID makes retries idempotent. PostgreSQL persists the message, then a private Realtime channel tells clients to refetch. Reads use a bounded cursor, recheck membership and blocks, and decrypt only authorized messages. Browser sessions never receive the key or stored ciphertext. Blocked accounts’ messages are filtered, but already legitimately seen content cannot be recalled.
- **Uploads:** Existing direct-to-Storage signed transfers are validated before finalization. One SQL transaction commits the model/version, reservation receipt, and notification rows. Retrying a finalized reservation returns the same receipt. The browser can retry finalization in the same tab without retransferring successful files. It is not a server conversion queue or resumable transfer after closing the browser.
- **Notifications:** Unique recipient/model/version/event keys suppress duplicates. Following alerts check current visibility, follow, block, account state, and preference on reads. Private and unlisted models never go into a follower’s inbox just because they were uploaded. When visibility is revoked, the next inbox read filters the record; an already-open panel refreshes when focused or periodically. Titles and paths are not stored in historical event rows. Daily maintenance prunes notifications over 90 days old in bounded batches.
- **Realtime access:** Private topics are scoped to a verified user or permitted room. Wire payloads are refresh signals, not plaintext chat or model data. PostgreSQL is authoritative: disconnects or a lost signal do not discard history. Clients resync after joining/reconnecting, on focus, and with periodic refresh. Supabase can cache channel authorization until rejoin/refresh, so removal immediately changes SQL authorization, not necessarily an already-open socket’s ability to receive a content-free refresh signal. This design deliberately does not rely on WebSocket access alone.

## What is encrypted

Chat **text** is encrypted at the application layer using AES-256-GCM, a fresh 96-bit random nonce and a 128-bit authentication tag. Associated data binds each encrypted value to the room, sender and message IDs, so copied or altered ciphertext fails verification. PostgreSQL still needs unencrypted routing metadata (IDs, timestamps, room names). This is **not end-to-end encryption**: an authorized Next.js server decrypts the text for permitted recipients. The existing Auth provider manages email and password hashes. Supabase Auth uses bcrypt; **Argon2 is a password hash, not encryption**. No new app-owned password store or hash migration was introduced. This release does not add application-layer encryption to CAD binaries, profile fields or backups; verify the provider’s underlying database/Storage/backup encryption for the actual deployment.

Set `CADMIUM_DATA_KEYS` only as a server secret: `k1:<base64 encoding of 32 cryptographically random bytes>`. A missing, malformed, or unknown key fails closed (including history reads). For rotation, first deploy `old,new` to **all** replicas so every reader knows both keys, then deploy `new,old` to switch writes. Keep the old key available for historical reads and restore drills until all affected rows and retained backups are retired or migrated. Rotating the active write key does not automatically re-encrypt old rows. Keep an isolated copy of the keyring under least-privilege managed secrets or KMS; do not store it with the database, in Git, or in a `NEXT_PUBLIC_` variable.

## Staging and release checklist

1. **Use a separate staging project first.** Snapshot the target database and check existing migrations through `008`. Confirm the migration operator can create policies on `realtime.messages`. Hosted Supabase [manages the table and delegates policy DDL](https://supabase.com/kb/troubleshooting/realtime-must-be-owner-of-table-messages); `010` checks that RLS and the standard grant already exist without altering the managed table. Apply [010](supabase/migrations/010_realtime_rbac_security.sql) and [011](supabase/migrations/011_model_notifications.sql) in order using a controlled DB session/SQL editor. Do not replay `setup.sql` over a live upgraded schema or grant ownership privileges to browser roles. On rollback restore the previous app first and retain new data/tables for later roll-forward; take a DB backup before any destructive cleanup.
2. In Supabase Auth, enable email confirmation, secure password change, production SMTP, TOTP MFA, provider-side login/rate limits and bot controls as appropriate. Enforce the password floor on the **provider**, not just in the browser: at least 10 characters with mixed case and a digit for this application’s existing UI policy (prefer longer unique passwords with a password manager), and enable Supabase leaked-password protection if available. Audit Auth session/refresh settings. Supabase owns password verification. Browser-readable session cookies are required by the current Supabase SSR client and are Secure on HTTPS, SameSite=Lax; the recovery marker is HttpOnly.
3. Set `NEXT_PUBLIC_SITE_URL` to the canonical HTTPS origin and allowlist its `/auth/callback` URL in Supabase. Put the Supabase OAuth callback URI into Google’s OAuth client and its client secret in Supabase, not in the web client. Test actual Google consent, fresh email signup, reset, admin step-up, and sign-out against staging; local mail and a PKCE redirect are not proof of hosted provider settings.
4. Configure server-only data keyring, Supabase service key, and cron secret. Deploy behind an HTTPS ingress that overwrites `X-Forwarded-Proto`; the app enforces nonce CSP, no framing, no-store APIs/auth pages, same-origin checks on cookie-authenticated mutations, byte-bounded JSON and least-privilege provider access. The compiled CAD worker scripts have a separate policy for their existing runtime code generation. Enable private-only channels in Supabase Realtime when all apps sharing that project are compatible. Review the [Realtime authorization guide](https://supabase.com/docs/guides/realtime/authorization), [Auth password security](https://supabase.com/docs/guides/auth/password-security), and [Auth MFA guide](https://supabase.com/docs/guides/auth/auth-mfa).
5. Validate upload/read/retry, ACLs, private socket joins, notification privacy after block/unfollow/unpublish, encrypted-history restoration, and key rotation against that staging project. Run representative load tests for concurrent rooms and high-follower publications before calling production capacity verified. Chat send writes briefly serialize by room, and model fan-out is a synchronous indexed operation proportional to opted-in followers. Track slow SQL, errors, Realtime disconnect/authorization rates, storage finalization latency and notification purge backlog; if fan-out is too expensive, move notifications behind a transactional outbox and bounded worker rather than dropping recipients. Chat is in-app text (no DMs, attachments, browser push or email notifications). Establish moderation/retention and backup/restore policies before public access; the existing model/workspace export does not export chat history.

The existing Vercel deployment-access issue is documented separately in [DEPLOYMENT.md](DEPLOYMENT.md). Nothing here grants access to that hosting account or changes the live site.

## Repeat the verification

With the loopback stack and compiled server running:

```sh
npm test
npm run typecheck
npx playwright install chromium
node scripts/local-web.mjs verify
```

The test suite refuses a non-loopback target and creates/cleans up its disposable accounts and files. A measured local delivery smoke is not a production latency SLA or a scale benchmark. See [verification](VERIFIED-REALTIME.md) for executed results. Local screenshots are saved under `artifacts/verification/realtime/` and are excluded from Git.

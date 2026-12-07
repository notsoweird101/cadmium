# CADmium Realtime — separate hosted release

Released 7 December 2026. The original CADmium Vercel site and Supabase project were not modified.

- [Public site](https://cadmium-realtime.vercel.app) · [Chat](https://cadmium-realtime.vercel.app/chat)
- [GitHub source branch](https://github.com/notsoweird101/cadmium/tree/feature/realtime-rbac-security) · deployed source commit `59c9080`
- [Vercel project](https://vercel.com/notsoweird101s-projects/cadmium-realtime) · [verified deployment](https://vercel.com/notsoweird101s-projects/cadmium-realtime/2QPqPMgk7qCz98xey4UBpzDqHqRC)
- [Dedicated Supabase project](https://supabase.com/dashboard/project/qusjpwkiqlsbxwlkaguq), provisioned on the free plan. No existing users, model records, or credentials were copied. Vercel was deployed explicitly from the committed snapshot; automatic Git deployment was not enabled.

## Verified against the public URL

The production build and TypeScript checks passed. The public pages and CAD sample returned 200; signed-out inbox calls returned 401. All ten migrations (`001`–`008`, `010`, `011`) applied atomically to the new PostgreSQL project with verified TLS. The migration installs all six private Realtime policies without modifying the provider-owned table.

Two temporary confirmed accounts signed in with passwords. Cross-account chat delivered an authenticated WebSocket signal, the recipient read the persisted message, and PostgreSQL stored ciphertext. Another user could not join the private inbox, and a cross-origin write was rejected. A signed upload wrote real GLB/PNG bytes and triggered live uploader and follower inbox entries. Role changes denied a member and an unverified admin, then succeeded with real TOTP step-up. Test accounts and Storage files were removed. The original site still responds separately. This is a hosted functionality smoke, not a scale benchmark.

## Owner settings still needed

- In [Auth URL Configuration](https://supabase.com/dashboard/project/qusjpwkiqlsbxwlkaguq/auth/url-configuration), set the site URL to `https://cadmium-realtime.vercel.app` and allow `https://cadmium-realtime.vercel.app/auth/callback**`. The recovery-link check showed the hosted callback was not yet allowlisted.
- Configure Supabase SMTP for public confirmation and recovery emails and verify both flows with a real inbox. The hosted test used disposable accounts pre-confirmed by the operator; it did not test public email delivery. Google is not enabled on this new project: configure [Google in Auth providers](https://supabase.com/dashboard/project/qusjpwkiqlsbxwlkaguq/auth/providers) and authorize `https://qusjpwkiqlsbxwlkaguq.supabase.co/auth/v1/callback` in Google.
- Bootstrap the intended admin only after confirming the new account's UUID and MFA. Use the operator transaction at the end of [migration 010](supabase/migrations/010_realtime_rbac_security.sql). No persistent admin was assigned automatically.

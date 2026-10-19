# CADmium production deployment

## Addresses

- Public website: [cadmium-exoticmushboom101.vercel.app](https://cadmium-exoticmushboom101.vercel.app)
- Private source repository: [ExoticMushboom101/cadmium](https://github.com/ExoticMushboom101/cadmium)
- Deployments and checks: [GitHub Actions](https://github.com/ExoticMushboom101/cadmium/actions)
- Vercel project: [Salt's projects / CADmium](https://vercel.com/salts-projects-0a32feea/cadmium-exoticmushboom101)

Deployed 2026-10-19 through the user's authenticated GitHub and Vercel accounts. This is a public Vercel production site, not a localhost link. The source repository is private.

## Required Supabase production callback setting

The Google OAuth registration update was verified: Google's authorization endpoint now opens its sign-in page instead of returning `redirect_uri_mismatch`. Completing Google consent with a personal account is not automated.

A separate Supabase allowlist check found that production redirects currently fall back to `http://localhost:5175`. In [Supabase Authentication -> URL Configuration](https://supabase.com/dashboard/project/airyqfgsjiecweafrnie/auth/url-configuration), set:

- **Site URL:** `https://cadmium-exoticmushboom101.vercel.app`
- **Redirect URLs:** add `https://cadmium-exoticmushboom101.vercel.app/auth/callback**`
- Preserve `http://localhost:5175/auth/callback**` if local development login is still needed.

The trailing wildcard allows the application's `?next=` return-path query. Do not allow every Vercel deployment or a global wildcard. Keep Google's Authorized redirect URI set to `https://airyqfgsjiecweafrnie.supabase.co/auth/v1/callback`; that is Google's callback to Supabase, not the application callback above.

Until the Supabase setting is saved, Google and email-link returns can still land on localhost. Password login for confirmed accounts was verified against production. Actual SMTP/inbox delivery and full Google consent remain unverified.

## Deployment flow and credentials

Pushes to `main` trigger [the production workflow](.github/workflows/deploy.yml): install with Node 24, run unit tests, then submit the source to Vercel for its production build. The [checks workflow](.github/workflows/checks.yml) also verifies unit tests and a fresh Next.js build. Both workflows passed for the initial release.

Vercel's existing GitHub App installation could not access the newly created private repository, so GitHub Actions is the deployment connection. The Vercel project is intentionally not represented as a native Git-linked import. Repo secrets `VERCEL_TOKEN`, `VERCEL_ORG_ID`, and `VERCEL_PROJECT_ID` are configured; no secret values are committed.

Production Vercel environment:

- `NEXT_PUBLIC_SUPABASE_URL` and `NEXT_PUBLIC_SUPABASE_ANON_KEY`: browser-safe Supabase configuration.
- `NEXT_PUBLIC_SITE_URL`: the canonical production origin above.
- `SUPABASE_SERVICE_ROLE_KEY`: encrypted server-only runtime credential for signed uploads/downloads and owner-authorized storage cleanup.

`DATABASE_URL` and Google client credentials are not needed by the deployed application and were not uploaded as Vercel environment values. Google's client secret stays in Supabase's provider configuration. Local environment files, build outputs, Vercel state and verification captures are excluded from Git and deployment. The example environment was sanitized before the first commit. A scan of the initial 102 repository candidates found no private credential matches.

Preview deployments intentionally have no production Supabase service key. Do not add production secrets to pull-request build jobs or fork previews.

## Production verification

- GitHub deployment job and clean-build checks passed.
- **71 live lifecycle/security checks passed against the public Vercel origin**: real browser password login, saved models, signed uploads/finalization/downloads, private/unlisted/public access boundaries, immutable paths, annotations, quota, cross-origin/non-owner deletion rejection, and browser deletion of the record plus its three files.
- All disposable test accounts and associated test data/files were cleaned up. Six public CADmium originals remain available.
- Four further hosted Playwright scenarios passed: catalog search/filter/reset, loading sample GLBs and checking their part counts, real invalid-login rejection, and theme/reduced-motion behavior.
- Nine hosted page/API/worker/WASM URL checks returned HTTP 200.
- These checks do not certify Google consent, email delivery, full viewer performance, Lighthouse score or manufacturing accuracy of the illustrative gear assets.

Local-only evidence is kept under the ignored verification artifact directory. To repeat the live check deliberately (creates and cleans up disposable remote test data):

```sh
TEST_BASE_URL=https://cadmium-exoticmushboom101.vercel.app npm run test:live
```

Do not run multiple live database tests concurrently. Public content is served by Vercel; authentication, records and private model storage remain in the configured CADmium Supabase project.

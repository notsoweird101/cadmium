# CADmium production deployment

**FastAPI migration (local source, not promoted):** follow the [FastAPI runbook](backend/README.md) before attempting a new deployment. The notes below describe the existing hosted Next.js release and its account/callback history. The service-role key and Cloudinary keys are no longer used by the migrated Next runtime.

## Addresses

- Public website: [cadmium-exoticmushboom101.vercel.app](https://cadmium-exoticmushboom101.vercel.app)
- Private source repository: [notsoweird101/cadmium](https://github.com/notsoweird101/cadmium)
- Deployments and checks: [GitHub Actions](https://github.com/notsoweird101/cadmium/actions)
- Vercel project: [Salt's projects / CADmium](https://vercel.com/salts-projects-0a32feea/cadmium-exoticmushboom101)

Deployed 2026-10-19 through the user's authenticated GitHub and Vercel accounts. This is a public Vercel production site, not a localhost link. The source repository is private.

## GitHub account change - 2026-10-22

- The user selected **notsoweird101** as the new GitHub account for CADmium. Its private repository now contains `main` and the separate `docker/standalone-verification` branch, with their existing history preserved.
- Local `origin` points to the new repository. The former repository is retained as `legacy-origin`; it was not deleted or transferred. Other application remotes were not changed.
- GitHub CLI authentication uses the OS keyring; credentials must never appear in source, remote URLs, or logs. The token shared in chat should be revoked and replaced through secure authentication because it is exposed and broadly privileged.
- The Vercel account/project was **not transferred**. Keeping it preserves the production URL, runtime environment, stored files, and authentication callbacks.
- Native Git linking was rejected with `repo_not_found` even though GitHub authenticated access confirms the repository exists. The current Vercel GitHub App does not have access to the new private repository.
- Creating a CI token with the local Vercel OAuth session was rejected with `Cannot create tokens for this app`. Existing encrypted GitHub secrets cannot be read back or copied from the former repository. `VERCEL_ORG_ID` and `VERCEL_PROJECT_ID` were configured for the new repository; `VERCEL_TOKEN` remains missing.
- The subsequent deployment of a commit authored by **notsoweird101** was explicitly **BLOCKED** with `TEAM_ACCESS_REQUIRED`: "The deployment was blocked because the commit author doesn't have permission to create deployments for this project." The new GitHub identity must be authorized by the existing Vercel project/team before its commits can deploy. No authorship spoofing or access-check bypass was attempted.

**Deployment from the new GitHub identity remains blocked.** First authorize **notsoweird101** with the existing Vercel account/project as described in [Vercel's collaboration troubleshooting guide](https://vercel.com/docs/deployments/troubleshoot-project-collaboration#team-configuration). To connect it natively, authorize the [Vercel GitHub App](https://github.com/apps/vercel) for **notsoweird101/cadmium**, then select that repository in the existing [Vercel project's Git settings](https://vercel.com/salts-projects-0a32feea/cadmium-exoticmushboom101/settings/git). For the Actions-based connection instead, create a suitable Vercel deployment token in [Vercel account settings](https://vercel.com/account/tokens) and add it as `VERCEL_TOKEN` through [the new repository's Actions secrets settings](https://github.com/notsoweird101/cadmium/settings/secrets/actions). The two project ID secrets are already configured. Never post tokens in chat. Use one production deployment connection, not both.

Local verification during the account change passed all 71 unit tests. The preceding source release's GitHub browser job had 12 passing and 5 timed-out scenarios; that pre-existing CI issue is not certified as fixed by copying the repository.

An initial manual CLI deployment of the pre-existing application commit succeeded on 2026-10-22; Vercel's production build and TypeScript validation passed. After committing the repository-change documentation under **notsoweird101**, the next deployment was blocked by the author permission check above. The canonical home and Explore pages still return HTTP 200 from the successful deployment. The latest account-change commit is uploaded to GitHub but **not deployed**. No live database-write tests were run during this account change.

## Authorization retry - 2026-10-22

After the user reported authorizing Vercel, the existing project was checked again:

- Local GitHub authentication still identifies **notsoweird101**, with administrator access to the private repository. Local Vercel authentication still identifies **exoticmushboom101**, the existing project owner's Vercel account.
- The project still has no native Git link. Both the project-link API and `vercel git connect` rejected **notsoweird101/cadmium**.
- Vercel's GitHub namespace lookup returned **401 / `github_response_error`**, with upstream GitHub **`Bad credentials`**. This is Vercel's stored Git provider connection, not the local GitHub CLI credential.
- A new production deployment was again **BLOCKED** because the new commit author lacks permission for the existing Vercel project. The canonical production home still returns HTTP 200; no new release was promoted.

**Next required account action:** in the Vercel account that owns this project, open [Account Settings -> Authentication](https://vercel.com/account/authentication) and reconnect the GitHub provider using **notsoweird101**. GitHub App installation/repository selection alone does not repair the saved account-level OAuth connection. Confirm that the new commit identity is authorized for this project/team, then connect the repository in [Project Settings -> Git](https://vercel.com/salts-projects-0a32feea/cadmium-exoticmushboom101/settings/git). Vercel's [commit troubleshooting guide](https://vercel.com/kb/guide/commits-not-triggering-deployments) explains the account identity restrictions. No authentication removal, team transfer, identity substitution, or access-check bypass was performed by the agent.

## Required Supabase production callback setting

The Google OAuth registration update was verified: Google's authorization endpoint now opens its sign-in page instead of returning `redirect_uri_mismatch`. Completing Google consent with a personal account is not automated.

A separate Supabase allowlist check found that production redirects currently fall back to `http://localhost:5175`. In [Supabase Authentication -> URL Configuration](https://supabase.com/dashboard/project/airyqfgsjiecweafrnie/auth/url-configuration), set:

- **Site URL:** `https://cadmium-exoticmushboom101.vercel.app`
- **Redirect URLs:** add `https://cadmium-exoticmushboom101.vercel.app/auth/callback**`
- Preserve `http://localhost:5175/auth/callback**` if local development login is still needed.

The trailing wildcard allows the application's `?next=` return-path query. Do not allow every Vercel deployment or a global wildcard. Keep Google's Authorized redirect URI set to `https://airyqfgsjiecweafrnie.supabase.co/auth/v1/callback`; that is Google's callback to Supabase, not the application callback above.

Until the Supabase setting is saved, Google and email-link returns can still land on localhost. Password login for confirmed accounts was verified against production. Actual SMTP/inbox delivery and full Google consent remain unverified.

## Deployment flow and credentials

Once the new repository's deployment credentials are configured, pushes to `main` trigger [the production workflow](.github/workflows/deploy.yml): check credential availability, install with Node 24, run unit tests, then submit the source to Vercel for its production build. The [checks workflow](.github/workflows/checks.yml) also verifies unit tests, a fresh Next.js build, and browser regressions. Both workflows passed for the initial release in the former repository; see the current account-change status above.

The former repository deployed using GitHub Actions rather than a native Git-linked import. Its repository secrets were not migrated automatically. The new repository requires its own `VERCEL_TOKEN`, `VERCEL_ORG_ID`, and `VERCEL_PROJECT_ID`; no secret values are committed. Local authenticated CLI deployment remains separate from automatic Git deployment.

Production Vercel environment:

- `NEXT_PUBLIC_SUPABASE_URL` and `NEXT_PUBLIC_SUPABASE_ANON_KEY`: browser-safe Supabase configuration.
- `NEXT_PUBLIC_SITE_URL`: the canonical production origin above.
- `SUPABASE_SERVICE_ROLE_KEY`: encrypted server-only runtime credential for signed uploads/downloads and owner-authorized storage cleanup.

`DATABASE_URL` and Google client credentials are not needed by the deployed application and were not uploaded as Vercel environment values. Google's client secret stays in Supabase's provider configuration. Local environment files, build outputs, Vercel state and verification captures are excluded from Git and deployment. The example environment was sanitized before the first commit. A scan of the initial 102 repository candidates found no private credential matches.

Preview deployments intentionally have no production Supabase service key. Do not add production secrets to pull-request build jobs or fork previews.

## Historical production verification - initial release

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

# CADmium — Engineering, unfolded.

A visual-first CAD viewing platform, built alongside the existing workspace apps without modifying them. Original art direction: deep olive/near-black, warm machined metal, pale sage typography, and molten orange. The six-chapter story borrows only the idea of continuous cinematic scroll from Resn's [Pioneer experience](https://www.awwwards.com/resns-pioneer-corn-revolutionized-wins-site-of-the-month-july-2020.html), not its branding, assets, words, or code.

**Local source now uses FastAPI for the application backend.** The frontend, browser CAD conversion, Supabase project/schema, and OAuth callback remain unchanged. The public Vercel release still uses its previous backend; the Python service has not been deployed. Start here: [backend setup and cutover](backend/README.md) · [high-level design](backend/HLD.md) · [low-level design](backend/LLD.md).

**Local background-job implementation:** [learn Celery/RabbitMQ first, then CADmium's architecture and reliability](/Users/softage/Designer%20Projects/starter/cadmium/backend/JOBS.md) · [every added backend line explained](/Users/softage/Designer%20Projects/starter/cadmium/backend/docs/jobs/BACKEND-LINES.md). Covers STEP/STP processing, signed-in model-download preparation and in-app notices. Jobs default **off**; this is not production activation or a queued account-export implementation. The tutorial links all companion guides and verified/unverified release gates.

## Run

**Public site: [cadmium-exoticmushboom101.vercel.app](https://cadmium-exoticmushboom101.vercel.app)**

[Private GitHub repository](https://github.com/notsoweird101/cadmium) · [Deployment guide and production callback setting](DEPLOYMENT.md)

The source moved to **notsoweird101/cadmium** on 2026-10-22; local `origin` now targets that private repository. The existing Vercel project and canonical site remain unchanged. Deployment from the new identity is **blocked**: its commit author lacks Vercel project permission, Vercel's GitHub App cannot access the private repository, and the CLI OAuth session cannot create a CI token. The existing production site remains online. See the deployment guide for the exact remaining setup. The hosted site's earlier release passed 71 live lifecycle/security checks and four focused browser scenarios. Google now reaches its sign-in page, but Supabase still needs the production callback allowlisted as described in the deployment guide. Password login for confirmed accounts is verified.

Local development requires Node.js 24 for the website and Python 3.11+ with `uv` for the API.

The authorization retry still failed: Vercel's saved GitHub provider returns **401 / Bad credentials**, and deployment remains blocked for the new commit author. Reconnect **notsoweird101** in the existing project owner's [Vercel account authentication settings](https://vercel.com/account/authentication), then reconnect the project repository. See the deployment guide's authorization retry section; the live site was not replaced by a blocked deployment.

Start FastAPI and Next in separate terminals as shown in [local setup](backend/README.md#local-development). The same-origin Next relay defaults to the backend at `http://127.0.0.1:8015`.

Open **[localhost:5175](http://localhost:5175)**. No credentials are needed for the story, sample catalog, or guest viewer.

The supplied database connection is verified and all six originals are seeded. The earlier [local connection report](artifacts/verification/supabase/VERIFIED.md) is retained in the workspace; local verification artifacts are intentionally excluded from GitHub. Current public deployment status is in the [deployment guide](DEPLOYMENT.md).

When running parallel development sessions, use `CADMIUM_DIST_DIR=.next-verified npm run build` followed by `CADMIUM_DIST_DIR=.next-verified npm start` so another build does not replace the serving instance's output. The default build commands below still work for a single session.

```sh
npm run build
npm start
npm test
npm run typecheck
npm run test:e2e  # requires a running app and Playwright Chromium
```

For production-build testing on a second port, run `npx next start --port 5176`, then `TEST_BASE_URL=http://localhost:5176 npm run test:e2e`.

## What is implemented

The [product workspace upgrade](PRODUCT-UPGRADE.md) adds hierarchical/windowed
assembly trees, permission-respecting shared inspection views, adaptive rendering,
visual placement/undo, retained revisions with synchronized comparison, a Following
feed/in-app updates, organized viewer categories, presentation/opening-view and
thumbnail controls, recent models/private collections, and operational account
export/deletion, cleanup, storage usage, reports/blocking and privacy-safe error
counts. Apply migrations 006–008 with the documented checksum-aware runner.

The [assembly/community release guide](FEATURES-ASSEMBLIES-COMMUNITY.md) describes
multi-file uploads (up to 32 files, 100 MiB total), per-source placement, combined
preview and original ZIP downloads; consistent all-component X-ray; editable
usernames/display names/bios; People search, public profiles and follow/unfollow.
Existing users choose their public username in `/settings`. Public profiles never
enumerate private/unlisted models. Migration 004 adds these features without
replacing existing accounts or model records.

Native `.f3d` upload has been **removed at the user's request**; use a STEP/GLB
export. The [account/media release guide](ACCOUNT-MEDIA-FINALE.md) describes the
shared profile-name navigation, Cloudinary photo upload setup, private/public
upload activity grids, restrained X-ray, animation-speed and recording controls,
and the real 755-component Wireless assembly featured in the landing finale.
Cloudinary photo upload/replacement was verified with the supplied server
credentials; blank deployments show a setup message. Standard CAD formats still
convert locally.

- **Landing:** one fixed R3F canvas; Lenis + one scrubbed GSAP master timeline; explicit Catmull-Rom camera/target curves; camera-only parallax; exploded planetary assembly; SDF wordmark with stepped shader reveal, sampled-outline particles and instanced connectors; focal-distance point particles; live capped section sweep; drag/flick spur train with correct ratios and damped inertia; footer before an optional seamless scroll reset; keyboard-trapped menu with shader-based scene blur/darken. Reduced motion disables the camera choreography, parallax and loop. A local poster is displayed while the hero initializes.
- **Explore:** six samples, local pre-rendered thumbnails, on-hover 3D previews, search, category filters, sort, dark/light theme. When configured, reads up to 100 public community models from Supabase. Unlisted models are excluded from enumeration.
- **Viewer:** local or signed GLB loading with byte progress; camera-controls orbit/pan/zoom; view cube and keyboard-focusable view buttons; double-click surface recenter; select/frame/highlight, hide/isolate/show-all; animated explode; X/Y/Z section slider with stencil caps; two-point triangle-vertex/edge snapping and mm labels; realistic/clay/wireframe/X-ray/edges; original/steel/aluminum/brass/plastic/carbon materials; ratio-correct spur/planetary animation; turntable; PNG screenshot; fullscreen; metadata; authenticated saves and owner annotations. Mobile drawers and aspect-aware framing preserve viewport space. Idle platform viewports render on demand.
- **Conversion:** local OpenCascade WASM in a dedicated worker, plus Three.js format loaders and a separate optimization worker; STEP/STP, IGES/IGS, BREP, STL, OBJ, PLY, 3MF, FBX and self-contained glTF/GLB dispatch paths; Meshopt GLB output; offscreen thumbnail; source-unit selection; clear errors and cancellation timeout. STEP uses its embedded units and converts to mm. Numeric STL/OBJ/PLY units default to mm; glTF defaults to meters. Conversion labels are milestone progress, not invented per-triangle percentages.
- **Accounts/storage code:** email/password, magic-link and Google flows; callback exchange; upload metadata, private by default; original + GLB + thumbnail storage via signed upload URLs; server-side signature/size checks; atomic ten-upload-per-hour reservation; dashboard editing, visibility, deletion and share links; private/unlisted/public authorization, 60-second model download URLs and private buckets.

## Connect Supabase deliberately

The local environment is now connected to the user's Supabase project, and the setup SQL has been installed. **Email/password sign-in and real STEP/STL uploads passed live verification**, including private-access isolation. See the [auth/upload report](artifacts/verification/AUTH-UPLOAD-VERIFIED.md), [56-check live results](artifacts/verification/live-auth-upload.json), and [6-check callback results](artifacts/verification/auth-callback.json).

**Google's `redirect_uri_mismatch` is resolved.** The provider opens its sign-in page with the configured OAuth client. Supabase's production Site URL/Redirect URLs still need updating from localhost to the Vercel origin; exact values are in [DEPLOYMENT.md](DEPLOYMENT.md). Full Google consent and SMTP/inbox delivery are not certified.

The current [setup.sql](supabase/setup.sql) is rerunnable: it reuses compatible types/tables/indexes, refreshes only CADmium's named policies/functions/trigger, and preserves users and uploaded records. Two consecutive executions were verified against the configured database without changing existing records or storage objects: [replay results](artifacts/verification/setup-replay.json). If an older SQL Editor tab reports `model_visibility already exists`, replace its contents with this updated file. Do not drop the type or tables.

For initial setup:

1. Create a **separate** Supabase project for CADmium. Do not reuse the existing apps' databases or credentials.
2. Copy [.env.example](.env.example) to `.env.local`; provide the URL, anon key, and server-only service-role key. Never put the service-role key in a `NEXT_PUBLIC_` variable.
3. Run the rerunnable [setup.sql](supabase/setup.sql), or apply all three historical migrations once in order. Historical migrations are not intended for manual replay; use the setup file when repairing or rerunning setup:
   - [001 — schema, private bucket, RLS and upload quota](supabase/migrations/001_cadmium.sql)
   - [002 — non-enumerable unlisted access and immutable asset paths](supabase/migrations/002_access_hardening.sql)
   - [003 — existing-profile backfill and explicit grants](supabase/migrations/003_existing_profiles_and_grants.sql)
   - Then apply [004 — multi-file assemblies, profiles/follows and F3D jobs](supabase/migrations/004_assemblies_profiles_follows.sql) after either the consolidated setup or historical migrations. The consolidated setup currently covers 001–003 only.
   - Apply [005 — profile media and upload history](supabase/migrations/005_profile_media_activity.sql) last, including when replaying old setup grants.
4. Enable email authentication, configure production SMTP, and enable/configure Google OAuth. Allow `http://localhost:5175/auth/callback` and the corresponding HTTPS production callback in Supabase's redirect settings.
5. Run `npm run seed` explicitly. The [seed script](scripts/seed-supabase.ts) creates a CADmium system account and upserts six public model records with their actual GLBs and thumbnails. It is never run automatically by app startup or builds.
6. Restart the app after changing environment variables.

The optional server-only `DATABASE_URL` enables `npm run db:check`, a read-only TLS-verified inspection of the existing schema. The application itself uses the Supabase API URL and keys. `npm run test:live` explicitly creates and cleans up disposable test accounts/files; never run it concurrently with another live integration script. [Latest live results](artifacts/verification/supabase/live-results.json).

### Access boundaries

The browser has no generic storage INSERT policy and cannot change immutable asset-path columns. Only an authenticated, rate-limited reservation issues signed upload tokens; finalize rechecks stored file bytes before inserting a model. Model lists reveal public or owned models only. An exact-ID RPC authorizes public/unlisted/owned models; the server only signs files **after** that authorization. An unknown or another user's private UUID returns a uniform not-found response. Model responses use `private, no-store`. Already-issued signed URLs remain valid until expiration.

The [live integration script](scripts/verify-live-auth-upload.ts) tested two real accounts: owner uploads/downloads, denial to another user and guests, direct table/storage RLS, public/unlisted visibility, saves, annotation ownership, forged-file rejection and quota enforcement. Temporary accounts and files were cleaned up. Run it explicitly with `node --env-file=.env.local --import tsx scripts/verify-live-auth-upload.ts --run-live` when re-verification is needed; it performs temporary remote writes and must not be run concurrently. [Read-only auth configuration check](scripts/check-auth-config.ts) reports schema/provider readiness without printing credentials.

## Assets & source

- [Procedural generator](src/lib/geometry.ts): analytic involute flanks, mm parameters, named parts, explode vectors and kinematic ratios. The original six sample assets are dedicated to CC0; [license](public/models/LICENSE.txt).
- [Compressed asset manifest](public/models/manifest.json): generated triangle/part counts, measured bounds and actual byte sizes.
- `npm run generate:samples` regenerates GLBs. With the app running, `npm run generate:thumbnails` renders its real browser models through the no-index render route.
- Fonts are local Space Grotesk and IBM Plex Mono; their OFL licenses are retained under the fonts folder. OpenCascade JS/WASM and decoder assets are served locally, with their license files preserved.
- Shader post-processing has no depth-of-field pass and no chromatic aberration. No stock product images or proprietary vendor CAD were substituted for the six samples.

## Verification

The 2026-10-20 rendering repair passed a fresh production build, TypeScript, 25 unit tests and all 11 browser scenarios. The [scroll/rendering regressions](tests/browser/scroll-rendering.spec.ts) exercise direct and postprocessed section views, live X/Y/Z cap and stencil alignment, wheel/orbit interactions and fixed-size highlights. The full browser suite now also runs in GitHub checks without cloud writes. Older verification artifacts remain local and may describe earlier interrupted runs.

Section caps now use a stencil-enabled compositor target, per-component winding passes, live clipping-plane references and bounded, non-pickable caps. Selection/hover uses the actual shaded surface rather than expanded outline meshes. Wheel zoom is gentler; transient hover clears during navigation. Scroll parallax/damping is frame-rate independent, and automatic story looping remains available but is off by default. These changes preserve the section tool, component selection, measurement and downloads; they do not turn them off to hide the artifacts.

- The final production Next.js build and TypeScript checks passed.
- 25 unit tests: sample geometry, gear ratios, file validation and safe authentication return paths. Live authentication/upload and callback reports are linked above.
- [Browser tests](tests/browser/platform.spec.ts): navigation/menu, catalog, all sample loads, viewer actions, guest gating, auth disclosure, themes, reduced motion and mobile overflow.
- [Conversion probe](scripts/verify-conversion.ts): real Web Workers converting an STL fixture and an existing local STEP fixture, plus explicit rejection of forged STEP. It reads the original CAD fixture without modifying or uploading it. [Results](artifacts/verification/conversion-results.json).
- [Visual verification script](scripts/visual-check.ts) and screenshots are kept in the verification artifact folder.

The browser runner uses SwiftShader in headless Chromium for functional checks. Those timings are **not** representative GPU frame-rate measurements. A Lighthouse >=80 score and sustained 60 fps are not claimed without an actual benchmark report.

## Remaining work / scope boundaries

This is a substantial working first implementation, not a claim that every production acceptance criterion has been certified.

- The hero uses local PBR lighting/reflections, **not** the requested 3–4 Blender/Cycles lighting bakes. Its camera uses the explicitly allowed curve fallback. A true baked-texture blend pipeline remains asset-production work.
- Large-model progressive mesh simplification/LOD streaming, a complete KTX2 texture pipeline, and broader complex-FBX/3MF/IGES fixture coverage remain. Conversion rejects external texture/buffer references instead of silently loading unknown remote dependencies. Draco source conversion is not currently configured in the conversion worker; the viewer has a local Draco decoder.
- The viewer now preserves nested source hierarchy; missing source hierarchy is not inferred. Assembly legend labels are HTML rather than individually tracked 3D callouts. Render-mode material changes ease, but there is no dual-render cross-fade for wireframe topology.
- Measurements are tessellated-surface measurements, not exact analytic B-rep metrology. Stencil section caps assume closed, consistently wound meshes. The slider positions the section plane; an in-canvas translation gizmo is not yet included.
- Gears are educational visualization assets, not production-certified components. Root fillets, conjugate bevel/worm contact, bearing grooves, hardware fits and collision/strength validation are not manufacturing-verified.
- Remaining operating work: verify current Google/SMTP delivery on configured domains, review reports and maintenance failures, choose operator contact/alerting coverage, malware-scanning certification, expanded accessibility checks and measured native-GPU/Lighthouse performance. The product upgrade supplies account export/deletion and scheduled orphan cleanup; those are no longer just planned features.

## Project boundaries

All application implementation lives here. Only the workspace overview was updated outside this folder. Existing PartShelf, FlowType and CAD source were preserved. Remote verification deliberately created temporary users/files in the configured CADmium Supabase project and removed them afterward. No unrelated databases or credentials were changed.
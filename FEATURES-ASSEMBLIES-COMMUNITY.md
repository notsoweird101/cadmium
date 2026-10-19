# Multi-file assemblies, X-ray and community profiles

**Current update:** Native F3D upload/conversion has been removed at the user's
request. The F3D section below is historical integration documentation, not an
active feature. See [the account/media release](ACCOUNT-MEDIA-FINALE.md) for the
current Cloudinary, profile-navigation, upload-history and animation features.

## Assembly uploads

The upload page accepts up to **32 source files / 100 MiB total** in one assembly.
Single-file uploads continue to work. Add files through multi-select/drop or the
Add files button; remove files independently before publishing. Each file has
units plus XYZ translation (mm) and XYZ rotation (degrees), applied around its
source origin. STEP/IGES use embedded units. Coordinates are preserved until one
shared assembly centering operation; files are never centered individually.

This is **placement**, not automatic mechanical mating/constraint solving. For
parts exported around separate local origins, set their offsets and regenerate
the combined interactive preview. Preparation never uploads standard CAD files;
they are converted locally in workers. Cancellation stops preparation and does
not publish a partially combined model. Generated GLB and source totals remain
subject to existing storage limits; large translations/complex tessellations can
still exceed memory or timeout budgets.

On save, the server stores an immutable reservation manifest before issuing
signed tokens, validates every stored source's size/signature, validates GLB and
PNG, then creates one model. All source originals share that model's access
policy. Model API URLs are authorized before signing; extra originals are not
made publicly readable in the bucket. Downloads bundle the untouched source
bytes and a placement manifest as a ZIP; sanitized prefixed archive names avoid
collisions/path traversal while original filenames remain in the manifest.
Deleting a model removes all its originals, GLB and thumbnail. Abandoned upload
reservations are not published; automatic orphan-file cleanup remains operator
work, as before this release.

## Native Fusion F3D — integration prepared, NOT enabled/verified

The user selected Autodesk cloud translation rather than requiring a companion
STEP export. F3D is not parsed by OpenCascade in the browser. The adapter uses
APS server authentication, OSS signed S3 upload, an asynchronous Model Derivative
STEP job, manifest polling, signed derivative download and the existing local
STEP-to-GLB pipeline. Native F3D stays available as the original download.

**No Autodesk application credentials are configured, and no real F3D translation
has been executed.** The UI and API explicitly refuse native preparation/upload
while unavailable. Mock transport tests validate orchestration, not Autodesk
compatibility. Do not claim native F3D support is live just because the extension
is listed or a ZIP header is accepted. At runtime the adapter checks Autodesk's
actual supported translation matrix for `f3d -> step` and fails without substituting
geometry if that conversion is unavailable to the configured account.

Configure these **server-only** environment variables in Vercel (or the independent
host), never public browser variables or source control:

```dotenv
APS_F3D_ENABLED=false
APS_CLIENT_ID=
APS_CLIENT_SECRET=
APS_BUCKET_KEY=
```

Before enabling for users:

1. Create an Autodesk APS app with Data Management/OSS and Model Derivative access
   and the required billing/entitlements. Use a dedicated, globally unique
   lowercase OSS bucket name; the adapter requires a transient bucket, not a
   bucket holding unrelated persistent files. This implementation provisions in
   the US region; verify that location and Autodesk terms meet your data policy.
2. Store the ID/secret securely, set the feature flag to `true` on a test deployment,
   and redeploy. No Autodesk secrets were generated, guessed, or added by this task.
3. Verify a real self-contained F3D archive: consent, upload, asynchronous job,
   translated STEP, parts/units/placements/materials, GLB preview, unchanged native
   original, cancellation and cleanup. F3D timelines/constraints are not editable
   in the web viewer. Linked Fusion F3Z assemblies are not supported here.
4. Confirm quotas/costs and vendor availability. One F3D conversion consumes an
   existing upload-quota reservation in addition to the final assembly reservation.
5. Verify cleanup and retention. Completion/cancel requests delete the temporary
   Supabase source/STEP and APS source/derivatives best-effort. Browser termination
   or a network failure can leave jobs behind; operate an expiry cleanup process
   over owner-scoped `cad_conversion_jobs` before enabling broad public access.
   The explicit [expiry cleanup script](scripts/cleanup-f3d.ts) processes up to
   100 jobs older than 24 hours per run, preserves failed cleanup jobs for retry,
   and never touches published models. Schedule it on a trusted runner with
   `node --conditions=react-server --env-file=.env.local --import tsx scripts/cleanup-f3d.ts --apply`.
   The transient APS bucket is not a substitute for Supabase/derivative cleanup.
6. Requests are owner-authenticated; users must explicitly authorize sending F3D
   bytes to Autodesk. No files are silently sent while the flag is disabled.

References: [Model Derivative](https://aps.autodesk.com/model-derivative-api-2d-3d-conversions),
[supported formats API](https://aps.autodesk.com/en/docs/model-derivative/v2/reference/http/formats-GET),
[OSS signed upload](https://aps.autodesk.com/en/docs/data/v2/reference/http/buckets-:bucketKey-objects-:objectKey-signeds3upload-GET),
[derivative signed cookies](https://aps.autodesk.com/en/docs/model-derivative/v2/reference/http/urn-manifest-derivativeUrn-signedcookies-GET/).
The adapter is portable Node code, but the separate Docker branch has not been
merged/retested with this feature release.

## X-ray

X-ray now replaces every component's material with the same low-opacity,
double-sided, additive inspection material. Original metallic materials,
textures, depth writes and ordinary transparency sorting no longer make selected
components appear opaque. All component edges use the same transparent treatment.
Hidden parts remain hidden; selection, explode and clipping remain usable. Solid
section cap overlays are suppressed in X-ray to avoid opaque cut surfaces and
return in normal render modes. Changing back restores the standard material path.
This is visual inspection, not physical radiographic/density simulation; many
superimposed surfaces can accumulate brightness.

## Profiles and following

- `/settings`: set a unique lowercase @username (3–30 letters/digits/underscores,
  starting with a letter), display name and bio. The existing `profiles.username`
  remains the display name; the new `handle` field is the unique public identity.
- `/people`: literal substring search by @username or display name with paging.
- `/users/<handle>`: profile, counts, follow/unfollow and **public** model uploads.
  Private/unlisted models never appear, including when an owner visits their own
  public profile. Model attribution links to the uploader's profile when set.
- Follow edges are public and owner-controlled, self-follow is rejected, and
  duplicate follows are idempotent. Email addresses/auth records are not returned
  by public profile/search endpoints.
- Existing users are not assigned invented handles or renamed. They become
  discoverable after choosing a handle in Settings. Changing a handle changes
  the profile URL; old URLs are not retained as aliases. Moderation, blocking,
  notifications and a personalized follow feed are not part of this release.

## Migration and verification

After the existing setup/migrations 001–003, apply
[004_assemblies_profiles_follows.sql](supabase/migrations/004_assemblies_profiles_follows.sql).
This adds `models.source_files`, immutable reservation metadata, profile
handle/bio, RLS-protected follows and server-only conversion jobs. Existing users,
models and storage inventory were preserved (3 users, 8 models, 18 objects at the
migration checkpoint). The old single-file API remains supported during rollout.
The existing consolidated setup file still covers 001–003; **apply 004 after it**
for new installations. Do not drop/reseed a live project.

Explicit verification commands from the CADmium directory:

```sh
npm test
npm run build
# Against a correctly configured running test instance, using local credentials:
node --env-file=.env.local --import tsx scripts/verify-feature-release.ts
TEST_BASE_URL=http://127.0.0.1:5192 npm run test:live
TEST_BASE_URL=http://127.0.0.1:5192 npm run test:e2e
```

Live tests create disposable users/files and remove them; never run multiple
suites concurrently. The feature test uses the existing workspace STEP fixture
read-only. Local verification passed 39 new integration checks (actual two-STEP
conversion, 300 mm relative placement and 450 mm envelope, unchanged original ZIP,
source privacy/deletion, usernames/search/follows/profile visibility), all 71
legacy lifecycle checks, and all 13 browser scenarios including X-ray inspection.
Autodesk tests are mocked until real credentials and a representative F3D file are
provided. Verification reports/screenshots are retained in the ignored local
artifact directory; secrets and disposable account credentials are not committed.

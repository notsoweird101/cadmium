# Account navigation, photos, activity and animation release

## Delivered behavior

- **F3D removed:** no file-picker entry, format badge or Autodesk consent flow.
  Upload validation rejects new F3D sources; the old conversion endpoint returns
  HTTP 410 for POST. Historical conversion/cleanup code and database tables are
  retained rather than destructively deleting possible old data. Autodesk
  credentials are no longer needed for website uploads.
- **Shared signed-in account navigation:** every main header, including the
  landing page, shows the saved profile display name and avatar/initial. The
  account dropdown contains profile/workspace/settings/People and Sign out, never
  Sign in for an authenticated user. Landing's full menu also replaces Sign in
  with Profile settings. A stale initial auth response can no longer overwrite a
  newer sign-in event. Saving a profile refreshes shared navigation immediately.
- **Cloudinary profile photos:** Settings has an upload control for JPG/PNG/WebP,
  maximum 2 MiB. The authenticated server validates bytes, reserves an atomic
  5/hour quota, signs the Cloudinary upload and verifies its response. Photos are
  cropped/re-encoded to 256 x 256 WebP; only the verified HTTPS delivery URL is
  saved. Users cannot bypass the API by writing arbitrary avatar URLs. Replacing
  a photo attempts deletion of the old Cloudinary resource. Photo delivery is
  public, consistent with public profile images.
- **Upload activity:** a light-green, 365-day contribution grid on the workspace
  and profile, with UTC tooltips and an accessible daily list. An insert trigger
  records successful model uploads; history is not fabricated from reservations.
  Owners see all their uploads and retain activity after model deletion. Other
  viewers see only currently public models—private/unlisted/deleted uploads never
  leak through public counts. Existing currently stored models are backfilled;
  historical uploads deleted before this migration cannot be reconstructed.
- **X-ray:** cooler and more restrained blue-grey transmission, reduced edge
  brightness, while retaining the consistent material override for all parts.
  Inspection meshes no longer scale in on load, preventing apparent geometry
  growth when hovering a still-settling viewer.
- **Animation recording:** the scene settings expose 0.25x–3x speed, affecting
  authored gear motion and turntable rotation. Record animation captures the 3D
  canvas locally, without microphone/screen permission or server upload. An idle
  model starts turntable automatically and restores it afterward. Stop then
  download WebM/MP4 according to browser encoder support. Limits: 60 seconds or
  50 MiB, requested 30 fps (actual performance is device dependent). HTML toolbars,
  measurement labels and other DOM overlays are not part of a canvas recording.
  Uploaded STEP geometry does not gain invented mechanical joints or motion.
- **Landing finale:** the public Wireless assembly upload (755 components) is
  loaded after Inspection. Gears travel off screen only after the wireless model
  is ready, with an overlap interval rather than abruptly disappearing. The model
  opens into display layers through the last chapter. Load failure retains the
  gears instead of blanking the story.

## Real wireless model provenance

**Product-upgrade update:** the static public GLB was removed. The live feature
now goes through `/api/featured/wireless`, which rechecks source visibility and
refuses private/deleted models. The paragraph below records the earlier release;
see [PRODUCT-UPGRADE.md](PRODUCT-UPGRADE.md) for current revocation behavior.

Source: [Wireless assembly](https://cadmium-exoticmushboom101.vercel.app/model/14d126ff-2066-402c-acd1-bd3c71f4215e).
Both the original STEP and the existing optimized GLB were downloaded through the
website's authorized public model endpoint, as requested. The local Downloads
file was not substituted. The original STEP is retained only in ignored
verification artifacts; the 2.6 MB GLB is a dedicated public landing asset.

[Provenance](public/models/wireless-assembly.provenance.json) records source IDs,
part count and hashes. This upload is **not** relicensed as one of CADmium's six
CC0 originals. The user's requested homepage feature is a separate static copy;
changing/deleting the original model later does not automatically remove the
homepage asset—remove the feature/asset explicitly if it should no longer be
publicly featured.

The finale preserves geometry and original colors, then batches equivalent
materials within physical display layers to avoid 755 draw calls/React objects.
Quantized GLB attributes are dequantized before baking transforms; tests verify
unchanged assembled bounds and triangle count. The exploded layer offsets are a
visual presentation, not a validated physical disassembly/mating simulation.

## Cloudinary configuration and verified upload

Cloudinary credentials were supplied locally during implementation. A real
signed upload and replacement passed eight checks: verified delivery URL,
256px browser image, owner association, persistence across navigation and old
photo cleanup. Temporary Cloudinary photos and the test account were removed.
Private values are not in source; the example file was sanitized before commit.
For another environment, configure the service as follows:

1. Create/sign in to a Cloudinary account at https://cloudinary.com/console.
2. In the relevant product environment's **API Keys** area, get its Cloud name,
   API Key and API Secret. Use that environment's actual values, not examples.
3. For local development, add these server-only variables to `.env.local`. For
   the deployed site add them to **Vercel -> CADmium -> Settings -> Environment
   Variables -> Production**, then redeploy:

   ```dotenv
   CLOUDINARY_CLOUD_NAME=
   CLOUDINARY_API_KEY=
   CLOUDINARY_API_SECRET=
   ```

   Alternatively use `CLOUDINARY_URL=cloudinary://API_KEY:API_SECRET@CLOUD_NAME`
   provided by Cloudinary. Do not set conflicting forms. Never use NEXT_PUBLIC_
   prefixes, commit real values to the example file, or paste secrets into chat.
4. No unsigned upload preset is required; this flow signs server-side. Ensure the
   account permits authenticated image uploads, and check its usage/billing and
   retention policy.
5. Sign in, open Settings, upload a small photo, confirm it updates the header,
   profile and People cards, then test replacement and old-resource cleanup.
   Check `/api/profile/avatar` for `available`; this detects configuration presence
   only, not credential validity. A real photo test is mandatory after setup.

The 2 MiB request limit is deliberately below Vercel's request-body ceiling.
Cloudinary upload-signature/response logic has unit tests and the real remote
upload/replacement check above. Private credentials stay on
servers. Operational logs must never contain uploaded image bodies or secrets.

## Database change

Apply [migration 005](supabase/migrations/005_profile_media_activity.sql) after
migration 004. It adds upload events, the upload trigger/activity RPC, avatar
metadata and atomic avatar rate-limit reservations. It narrows client profile
UPDATE grants to username/handle/bio and keeps avatar writes server-only. Existing
users/models/storage are preserved. Keep 005 last when replaying old setup SQL;
older grants alone do not include these restrictions.

```sh
node --env-file=.env.local --import tsx scripts/migrate-005.ts --apply
```

## Verification and limitations

- Unit tests cover all 755 source parts, exact assembled bounds/triangle counts,
  F3D rejection, photo signatures/size/types, Cloudinary signing and calendar data.
- Browser checks capture a real animation, decode the result, inspect all four
  finale scroll positions, and exercise prior section/X-ray interactions.
- The live account/activity verification uses disposable users and checks header
  identity on multiple routes, authenticated menus, profile refresh, public versus
  private counts, retained owner history, client-write denial, quota and sign-out.
- No Safari/Firefox encoder compatibility, 60-second
  stress recording, native-GPU FPS target, or physical assembly/disassembly fit
  certification is claimed.
- Existing Supabase storage, uploads, profiles/follows and the Vercel deployment
  pipeline remain; the independent Docker branch is not merged with this release.

Repeatable commands (one live-data suite at a time):

```sh
npm test
npm run build
TEST_BASE_URL=http://127.0.0.1:5193 node --env-file=.env.local --import tsx scripts/verify-account-media.ts
TEST_BASE_URL=http://127.0.0.1:5193 npx playwright test tests/browser/account-media.spec.ts
```

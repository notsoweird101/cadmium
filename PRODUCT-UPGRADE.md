# CADmium product workspace upgrade

All ten product-review areas are implemented. This guide distinguishes working
features from scope boundaries and operational responsibilities. Existing models,
accounts and files are retained by additive migrations. Docker stays separate.

## What changed and where to use it

### 1. Hierarchical assembly tree

The model viewer preserves the real loaded group/subassembly hierarchy. Group
rows select/highlight all descendant parts, hide/show, isolate and frame. Expand
or collapse groups, search their names, and use Find selected / Frame selected.
Large trees are windowed (32 rendered rows around the scroll position rather
than hundreds). Component path IDs are deterministic within a saved revision;
random loader UUIDs are no longer persisted as part references.

Some source files contain redundant wrapper groups or no meaningful subassembly
names. CADmium preserves what exists; it does not invent a mechanical hierarchy.

### 2. Saved and shared inspection views

Open **Saved & shared views** in Scene settings. Capture camera, target, hidden
components, selected part/group, explosion, section axis/position, render/material
mode and grid. Save privately or copy a shareable URL. Each view pins the current
revision; opening it restores that version and state.

A link is NOT a permission grant. Private models/views remain owner-only. A known
unlisted link works, but shared views and revisions cannot be enumerated through
their tables. Changing a model to private restricts its previous revisions and
shared views too. Previously issued short-lived file links can remain valid until
expiry; already downloaded public files cannot be recalled.

### 3. Measured adaptive rendering

**Performance & quality** shows download/decode timing, byte size, main-scene draw
calls, triangles, geometry count and pixel ratio. These are observations, not a
hardware performance promise. Adaptive mode lowers pixel ratio during navigation
and, for large models, temporarily omits subpixel solid parts. Selected parts,
X-ray, clipped parts and recordings are not simplified by that culling path.
Full geometry returns at rest; Full detail disables the navigation reduction.
Hidden browser tabs stop rendering. Per-frame temporary vector allocation was
removed from the repeated component loop, and loader cleanup includes textures
and cancelled decodes.

Measured on the same 755-part Wireless assembly using Chromium SwiftShader:
- Previous tree: 755 DOM rows. Upgraded tree: 32 windowed rows.
- Previous main-scene rendering: 756 draw calls / 408,603 triangles.
- Navigation sample: 719 calls / 407,299 triangles; full scene returns at rest.
- Adaptive navigation pixel ratio: 0.8; restored to the device-appropriate ratio.

Public-network and localhost load timings are not directly comparable. No native
GPU FPS or universal speedup is claimed. This is adaptive rendering and small-part
culling, not a new progressive mesh-streaming/decimation backend.

### 4. Visual source placement

After preparing a multi-file upload, the **Visual assembly placement** preview
provides source selection, move/rotate handles, numeric controls, reset, undo and
redo (30-step local history). A handle drag updates the source transform.
**Arrange separately** is inspection-only and never changes saved coordinates.
Any edited placement requires Re-prepare before Save is enabled. Re-preparation
rebuilds the combined GLB and thumbnail from original source files and updated
placements, preserving the original bytes and one common recenter.

This is visual/manual placement, not automatic mating or constraint solving.
Changing units invalidates the preview; changing the file list clears placement
history. Transform helpers are excluded from camera-fit bounds.

### 5. Retained revisions and comparison

Owners use **Model revisions -> Upload new revision**. The model ID, public page,
followers/saves and visibility remain stable; original files, GLB, thumbnail,
counts/bounds, label and change notes are retained per revision. Revision commits
lock the model row and reject stale competing updates instead of silently
clobbering newer geometry. Existing models receive an Initial version snapshot.

Choose two revisions to open a side-by-side viewer. Cameras synchronize after
orbit/pan/zoom and both models use the same scale. This is visual comparison, not
an analytic CAD feature diff. New revisions reset the opening view because part
paths may change. Old shared views remain pinned to their original revision.
Model-level annotations are not a new threaded/versioned discussion system.

### 6. Following feed and in-app updates

Explore now has **Discover / Following**. Following lists recent public models
from followed makers with paging. Workspace lets users opt into **Following
updates**, including initial uploads and subsequent revisions; mark updates read.
The inbox is derived from currently authorized model/version records, not copied
private metadata. Unlisted/private content disappears from it immediately on a
fresh read. Notifications are in-app, not email/push or discussion-reply delivery.

### 7. Organized viewer controls

Scene settings have **Inspect / Appearance / Motion** categories. Presentation,
version and sharing panels are collapsible. Existing quick tools remain present.
Shortcuts outside text fields: `1/2/3` categories, `F` frame selected, `H` hide/show
selection, `R` reset, Space play/pause, Escape deselect/exit measurement. Standard
keyboard button activation is preserved. Mobile settings remain a drawer.

### 8. Presentation presets and thumbnails

Choose **Clean studio**, **Exploded technical**, **Muted X-ray** or **Section
inspection**. Owners can save the current opening view on the latest revision and
capture a new PNG thumbnail from the rendered canvas. Thumbnail writes are
owner-authenticated and use a new storage path to avoid stale cache. Referenced
historical thumbnails are preserved; obsolete paths are queued for cleanup.

### 9. Resume work and collections

A signed-in landing page offers **Continue viewing** without forcing a redirect.
Workspace shows recent models, clear-history, private named collections and
storage usage. Add a model from its viewer's collection panel. Removing a
collection or collection item does not delete the model. Unavailable models are
not disclosed by title in another user's saved collection/history.

Recent viewing is account-based; guests are not tracked in server history.
Collections are private organizational folders, not collaborative workspaces.

### 10. Operational and trust features

- Measured storage usage from actual Supabase object metadata, including pending
  originals/previews and retained revisions. Default per-user allowance: **2 GiB**,
  configurable by server-only `STORAGE_LIMIT_BYTES`. Both reserve and finalize
  check the limit. Existing data is never removed simply for exceeding it.
- **Settings -> Your data & account** exports JSON records or a streamed ZIP with
  model originals, previews, retained versions and account records. Large exports
  can exceed the hosting time budget; retry or use per-revision original downloads
  if that occurs. Keep exported private data secure. Profile photo URLs are in
  metadata; the full model archive does not copy external identity-provider data.
- Account deletion requires the user's email and typed `DELETE MY ACCOUNT`.
  A transaction marks the account unavailable and makes models private, then
  queues permanent cleanup. The job removes storage, the profile photo and auth
  account. This is irreversible. Failed cleanup is retried; never claim completion
  while a job is pending.
- Report model/user from its page. Reports are private to the reporter/operator;
  they enter a review queue, not automatic content removal. Blocking hides
  signed-in access and prevents following. It does not make public material
  private to signed-out visitors. Unblock from Workspace.
- First-party error counts record ONLY an allowed category/day/count associated
  with the signed-in account. No message, stack, model ID, file name, URL, auth
  token or uploaded contents are sent. Counts are capped and retained 30 days.
  Device opt-out: set localStorage `cadmium-diagnostics` to `off` and reload.
- Featured Wireless geometry is no longer an unconditional static public asset.
  `/api/featured/wireless` checks the source model's current public status and
  proxies its current GLB with no-store. Private/deleted/disabled accounts cause a
  refusal and the landing keeps its gear fallback. A test-only fixture remains
  outside the public tree. Old Vercel deployments and prior downloads cannot be
  recalled; a model already loaded in an open browser can remain in memory.

## Database installation

After migrations 001–005, run:

```sh
node --env-file=.env.local --import tsx scripts/migrate-006.ts --apply
```

The runner applies **006, 007 and 008** in order, with advisory lock/checksums and
transactional inventory checks. It refuses changed applied migration files.
006 adds the workspace/version/job schema; 007 hardens limits/block lookup;
008 enforces non-enumerable unlisted view/version access. Initial application and
replays preserved the existing account/model/storage inventory. Do not rerun old
setup grants in place of later migrations or drop a live schema.

## Scheduled maintenance and operator workflow

Vercel runs `/api/maintenance` daily at **03:20 UTC** using server-only
`CRON_SECRET`. A strong value must be configured in the hosting environment.
The endpoint requires `Authorization: Bearer <secret>` and refuses requests when
unconfigured. No secret is committed or embedded in browser code.

Maintenance:
1. Finds unfinalized reservations older than 48 hours (finalize already rejects
   reservations after 24 hours), queues their exact prefix files, then closes the
   reservation. It never treats current/retained model paths as orphans.
2. Claims durable cleanup jobs and retries failures/interrupted leases.
3. Before deleting queued storage paths, excludes ALL paths referenced by current
   models and retained revisions.
4. Processes only explicitly requested account deletion jobs, with a fresh
   confirmation check before removing any account assets.
5. Expires 30-day diagnostic counts and completed maintenance metadata.

To inspect safely from a trusted terminal with `CRON_SECRET` already supplied by
its secret manager (do not paste the token into shell history):

```sh
SITE=https://cadmium-exoticmushboom101.vercel.app
curl --fail -H "Authorization: Bearer $CRON_SECRET" "$SITE/api/maintenance?dryRun=true"
curl --fail -H "Authorization: Bearer $CRON_SECRET" "$SITE/api/operations"
# Execute cleanup; this is a deliberate remote deletion operation:
curl --fail -H "Authorization: Bearer $CRON_SECRET" "$SITE/api/maintenance"
# Mark an reviewed report resolved (does not delete content):
curl --fail -X POST -H "Authorization: Bearer $CRON_SECRET" \
  -H 'Content-Type: application/json' \
  --data '{"id":"REPORT_UUID","status":"resolved"}' "$SITE/api/operations"
```

Operators must review reports/pending jobs and configure external uptime alerts
if desired. This release provides the protected queue/metrics interface; it does
not invent a staffed support team, external alerting service, or malware-scanning
certification. For independent hosting, schedule the same protected endpoint with
your platform scheduler. The separate Docker branch is not automatically rebased
or reverified by this release.

## Verification

- 71 unit tests passed (view validation, hierarchy identity, transforms and prior
  suites); production build/TypeScript passed.
- 47 live integration assertions passed locally: privacy across revisions/views,
  unlisted enumeration, concurrent version conflicts, collections, feed/inbox,
  reports/blocks, account export, and complete deletion of a disposable account.
- A real pointer drag updated a source translation in the placement editor;
  undo/redo/arrange and re-prepared geometry bounds were checked.
- Actual pointer orbit synchronized both revision comparison cameras.
- All 17 browser scenarios passed in a complete local run after correcting test
  assumptions about hidden pre-render content and the narrower canvas beside
  wider settings panels. Exact cap/stencil alignment assertions remain active.
  Release evidence is maintained in the ignored product-upgrade artifact
  directory; do not infer a native GPU FPS guarantee from SwiftShader.
- Credential-free CI uses an explicitly marked public geometry fixture for
  rendering tests. Live integration runs use real permissions and disposable
  users, not API mocks. Never run live-data suites concurrently.

```sh
npm test
npm run build
TEST_BASE_URL=http://127.0.0.1:5194 npx playwright test --reporter=list
node --env-file=.env.local --import tsx scripts/verify-placement.ts
node --env-file=.env.local --import tsx scripts/verify-product-upgrade.ts
```

No new CAD geometry is fabricated by these web features. Mechanical fit,
strength, manufacturing dimensions and exact B-rep metrology remain outside this
viewer upgrade.

# Bounded server-side STEP conversion

## Scope and integration boundary

This implementation owns only the standalone converter package, `cadmium_api/job_conversion.py`, its focused Python tests, and this guide. It does not import a provider, broker, HTTP client, application configuration, or database module. It does not implement Celery tasks, RabbitMQ configuration, RPCs, API routes, deployment, or frontend feature gates. Those remain the parent/frontend agents' work. Nothing here changes the existing browser conversion path for other formats.

**Production entry point:** `async convert_step(workdir: pathlib.Path, on_stage: Callable[[str], Awaitable[None]] | None = None) -> dict`.

The caller must create a fresh, exclusively owned, local directory with mode `0700`, outside the converter installation, containing only `manifest.json` and the numbered source files. Pass an absolute `Path`; the final work directory itself must not be a symlink. System aliases in ancestors, such as macOS `/var`, are canonicalized. Files must be regular, nonempty, single-link files, not symlinks, hardlinks, devices, or FIFOs. Copy staged inputs rather than hardlinking stored originals. Do not put credentials, sockets, nested directories, scripts, or stale outputs in this directory. Keep it private and exclusive until the adapter returns.

The adapter validates and hashes inputs, starts the sandboxed subprocess, streams only recognized stage names to the optional callback, waits for successful termination, kills/reaps the process group, checks the exact output inventory and unchanged input hashes, validates artifacts, and returns metadata. The caller alone handles persistence, publication, retries, and cleanup. On failure, discard the whole temporary directory; partial outputs are not usable. Do not reuse a directory for a retry. `result.json` is written last, but its existence alone is not success: only a successful adapter return is success.

The callback receives `converting`, then `thumbnail`, at most once each. It runs in the parent process, not inside the sandbox. `thumbnail` announces the start of rendering, not job completion. Keep callbacks brief; callback waits count toward the subprocess wall deadline. Callback exceptions propagate after process cleanup. Cancellation also kills the process group, including cancellation during process creation.

### Manifest

The following example uses the included 3,048-byte original fixture. Each field is mandatory; no additional root/source keys are accepted.

```json
{
  "sources": [
    {
      "file": "source-0.step",
      "name": "Calibration.step",
      "format": "STEP",
      "size": 3048,
      "unit": "mm",
      "translation": [0, 0, 0],
      "rotation": [0, 0, 0]
    }
  ]
}
```

- `sources` is an ordered array of 1–32 sources. Its order supplies `sourceIndex` and placement labels.
- `file` is exactly `source-{zero-based-index}.step` or `source-{zero-based-index}.stp`. It is a local basename, never a user filename, URL, URI, absolute path, or traversal expression.
- `name` is a display/source filename, at most 180 UTF-16 code units, ending in STEP/STP case-insensitively, without control characters, DEL, separators, or a colon. It is never used as a filesystem path.
- `format` is `STEP` or `STP`; both select the same STEP reader. Mixed STEP/STP assemblies are supported. Other formats are rejected, not silently converted by another engine.
- `size` is an integer byte count matching the file; source sizes together must not exceed 100 MiB.
- `unit` must be `mm`, declaring the placement/output coordinate contract. STEP's embedded units are still respected by OCCT and converted to millimetres; this flag does not reinterpret STEP coordinates.
- `translation` contains three finite millimetre offsets, each with absolute value at most 1,000,000.
- `rotation` contains intrinsic XYZ angles in degrees, each with absolute value at most 36,000. It uses Three.js's default XYZ convention, not three arbitrary world-axis rotations.
- JSON punctuation/array delimiters group this one manifest and its source record. Python additionally rejects duplicate JSON keys and nonstandard NaN/Infinity constants. There is no URL/download field or external-resource resolver.

### CLI and output contract

The executable contract is `node convert.mjs /work/manifest.json /work`, with the work directory as cwd. The adapter supplies absolute runtime/script paths and the required memory flags; the bare CLI is **not an OS sandbox** and must not be substituted for the adapter in a job worker.

Normal stdout is exactly:

```text
STAGE converting
STAGE thumbnail
```

The first line announces engine/import/export work; the second announces the actual CPU thumbnail pass. Expected failures append only `ERROR invalid_file`, `ERROR conversion_failed`, `ERROR resource_limit`, or `ERROR dependency_unavailable` and exit nonzero. Source names, paths, parser messages, tokens, and stacks are never deliberately logged by the converter. OCCT and library console output are silenced. Native runtime/OS diagnostics may still reach stderr on fatal failure; the adapter bounds, discards, and never propagates that text.

Successful output is exactly these additional files:

| File | Contract |
| --- | --- |
| `model.glb` | Self-contained glTF 2.0 GLB with required `EXT_meshopt_compression`, embedded binary geometry, named hierarchy, and textureless PBR materials. Requires the existing Meshopt-capable viewer. |
| `thumbnail.png` | Actual 384 × 384, 8-bit RGBA, opaque PNG rendered from the tessellated triangles and source placements. No icon or external image asset. |
| `result.json` | Exactly `{ "tri_count": integer, "part_count": integer, "bbox": [x, y, z] }`; `bbox` is millimetre dimensions, not min/max coordinates. |

Both the returned dictionary and `result.json` use those three metadata keys only. `part_count` counts mesh occurrences, not assembly/group nodes. `tri_count` includes every occurrence. Counts must be positive; dimensions must be finite and nonnegative, with at least one positive dimension. The GLB assembly root separately retains `extras.unit = "mm"` and `extras.sourceCenter`. Source placements and mesh nodes retain `extras.sourceIndex`; parts also retain a browser-compatible explode vector. Original input bytes are never rewritten.

`ConversionError(code: str, retryable: bool = False)` exposes only one of the four safe codes. Unknown internal codes are normalized to `conversion_failed`. This adapter does not mark any failure automatically retryable: invalid input and exhausted budgets will not improve by retrying, while missing sandbox/runtime installation needs operator action. Parent policy may schedule a fresh attempt after fixing infrastructure; it must not disable isolation.

## Geometry and renderer policy

The engine is **occt-import-js 0.0.23**, the same WASM engine used by the existing public CAD import worker. Its installed WASM SHA-256 was checked against the publicly served local copy: `33391fc9d94ea5c869a6718488bf0a9a464222bac9bdc764dfe1690cef281952`.

The importer uses the browser worker's exact parameters: `linearUnit: 'millimeter'`, bounding-box-ratio linear deflection `0.001`, angular deflection `0.35`, and `ReadStepFile`. OCCT supplies the CAD hierarchy and already-positioned local mesh geometry. Source placements are added above that hierarchy. Rotation is encoded with the standard intrinsic-XYZ quaternion formula; a point equivalently receives Rz, then Ry, then Rx, followed by source translation. No up-axis conversion is introduced.

Recentring follows `placeAssemblySource` and `centerAssembly` from the existing assembly geometry policy: transform each local mesh bounding box's eight corners, union the boxes, and subtract **one shared centre** from every source placement. This intentionally matches the default, conservative Three.js `Box3.setFromObject` policy rather than changing to a tighter per-triangle box. Rotated non-box shapes can therefore have conservative reported dimensions. Files are never independently recentered. The standard glTF metre convention is intentionally not applied; CADmium's existing model pipeline stores millimetre coordinates.

A direct glTF Transform `Document`/`NodeIO.writeBinary` path avoids browser workers, DOM, FileReader, GLTFExporter shims, and intermediate uncompressed GLBs. Position/normal arrays use Float32 and indices use Uint32. Meshopt's QUANTIZE encoder mode is used **without a quantization transform or lossy filters**: it compresses those already-typed arrays, rather than lowering coordinate precision again. No flattening, geometry merging, or name-pruning transform is applied. Each hierarchy occurrence gets its own node, with reusable mesh references where appropriate. Mesh colors and CAD names are preserved where present; missing names receive bounded fallback names. Per-face BREP colors are not expanded into extra primitives, matching the current browser path's mesh-color policy.

The thumbnail renderer is an explicitly implemented bounded CPU rasterizer, not a browser screenshot and not a substitute icon. It uses an orthographic camera looking along normalized `[1.6, 1.2, 2]`, an 82% fitted frame, the exact shared placement transforms, flat two-sided diffuse lighting from triangle cross products, a depth buffer, and a dark opaque background. It shades actual indexed triangles and encodes PNG chunks/CRC/DEFLATE with Node's built-in zlib. It has no GPU, shadows, textures, transparency, antialiasing, floor mesh, or arbitrary CAD annotations. A triangle projection with no screen area is skipped; an entirely invisible/degenerate result fails. Excessive overdraw fails with `resource_limit` **before** the offending pixel loops; there is no decimation, generic thumbnail, or truncated successful model fallback.

## Budgets and enforcement

| Budget | Enforcement |
| --- | --- |
| Sources | 1–32, STEP/STP only; exact canonical basenames and field allowlists in Node and Python. |
| Total inputs | At most 104,857,600 bytes (100 MiB); actual file sizes checked, not just manifest claims. |
| Manifest / result JSON | 65,536 bytes / 4,096 bytes. |
| GLB / PNG | At most 104,857,600 bytes / 2,097,152 bytes; output length checked before writing and again by the adapter. |
| GLB JSON / declared geometry buffers | 8 MiB JSON; at most 100 MiB per declared buffer and summed uncompressed buffer-view data. |
| Geometry | At most 1,000,000 triangle occurrences, 10,000 parts and unique meshes, and 3,000,000 unique and occurrence vertices. |
| Hierarchy | At most 20,000 CAD group nodes and depth 64; at most 30,033 total serialized nodes including parts/source roots/assembly root. |
| Coordinates | Absolute local and pre-recenter transformed bound coordinates at most 1e9 mm; dimensions at most 2e9 mm. |
| Raster | Fixed 384² pixels; at most 25,000,000 total triangle bounding-rectangle pixel candidates, checked before raster loops. |
| Wall time | 180 seconds by default; integer configuration from 1 through 300 seconds, including stage callbacks and pipe draining. Input/output validation is separately byte-bounded. |
| CPU | `RLIMIT_CPU` soft deadline equal to configured wall seconds, hard deadline one second later, inherited by descendants. Default 180/181 seconds. |
| File output / descriptors / cores | `RLIMIT_FSIZE = 100 MiB` per file; `RLIMIT_NOFILE = 64`; `RLIMIT_CORE = 0`; restrictive umask. |
| JS / WASM | `--max-old-space-size=512`; `--wasm-max-mem-pages=16384` (1 GiB per WebAssembly memory). Both were exercised with the real engine on Node 24.14.1. |
| Logs | Maximum 16 KiB per stdout/stderr stream, 1 KiB read chunks, 128-byte incomplete stdout line, and only a 2 KiB stderr diagnostic tail for OOM classification. Raw stderr is discarded. |

Triangle/part limits are checked after OCCT produces its tessellation; hostile CAD may consume substantial resources inside the kernel first. CPU, wall, JS/WASM, and the deployment's total memory constraint are therefore essential, not optional. V8's old-generation limit is not a total RSS limit, and the WASM cap is per memory, not a process-wide memory quota. Array buffers, native runtime overhead, and the parent process also consume memory.

**The parent must enforce a 2 GiB total container/cgroup memory limit separately.** This adapter does not claim to enforce it. It deliberately does not set a small `RLIMIT_AS`, because Node/WASM reserve large virtual address ranges, and does not pretend Linux `RLIMIT_RSS` enforces resident memory. `RLIMIT_FSIZE` is per file, not an aggregate disk quota. Parent deployment should also bound worker concurrency, PIDs, and temporary-storage usage. Worker hard timeouts must leave enough time beyond this adapter's deadline for group termination, validation, and cleanup.

## Real sandbox and runtime requirements

### Configuration read by this module

| Variable | Default / validation |
| --- | --- |
| `CADMIUM_CONVERTER_ROOT` | Sibling `backend/converter`; absolute existing non-symlink installation, disjoint from the job directory, with the four runtime modules, package files, and installed dependencies. |
| `CADMIUM_CONVERTER_NODE` | `/usr/local/bin/node`; absolute executable path with basename `node`, resolved to a regular executable owned by root or the worker UID, not group/world writable. No command strings or PATH search. |
| `CADMIUM_CONVERTER_TIMEOUT_SECONDS` | `180`; ASCII integer text of at most three digits, accepted only in 1–300. |

No `.env` file is loaded. The child receives only fixed PATH, C locale, UTC timezone, nonexistent HOME, and TMPDIR settings. Cloud, service-role, database, broker, credential, proxy, and `NODE_OPTIONS` variables are not copied. macOS may inject its non-secret `__CF_USER_TEXT_ENCODING` locale marker during runtime startup; tests account for that OS behavior without admitting arbitrary inherited keys.

There is **no unsafe bypass in this implementation**. In particular, `CADMIUM_CONVERTER_UNSAFE_TEST=1` has no effect, including when gateway/hosted flags are set. Unit tests inject trusted fixture commands through monkeypatches; that is not a production execution mode and is not evidence of OS isolation.

### Linux (mandatory for production)

Use an unprivileged worker UID, Python 3.11+, official Node 24 with its standard system-library dependencies, and non-setuid `/usr/bin/bwrap` supporting the documented flags (Bubblewrap 0.8+ is the intended baseline). The host/container policy must actually permit the requested user, PID, network, IPC, UTS, mount, and cgroup namespaces. `--disable-userns` prevents further user namespaces inside the sandbox. Missing binary, unsupported flag, unavailable namespace, or denied startup fails closed as an error; it never retries outside the sandbox.

The constructed command uses explicit namespace-unshare flags, `--die-with-parent`, `--cap-drop ALL`, and `--clearenv`. It starts with an empty mount namespace and binds only:

- The validated Node executable read-only at `/runtime/node`.
- The trusted standalone converter tree read-only at `/converter`.
- Existing `/usr/lib`, `/usr/lib64`, `/lib`, `/lib64`, and the single loader-cache file `/etc/ld.so.cache`, read-only, for the trusted runtime. It does not bind all of `/usr`, `/etc`, the application directory, or host root.
- The one private job directory writable at `/work`, with manifest/source files over-mounted read-only to prevent source replacement or writes.
- A minimal private `/dev`, private PID namespace `/proc` remounted read-only, and a private tmpfs `/tmp`. No service sockets, host home directories, env files, or network namespace are shared.

The Python subprocess already starts a new session/process group with disabled stdin and `close_fds=True`. The Bubblewrap command intentionally does not start another session that would complicate group termination. Python sends SIGKILL to the whole group on timeout, overflow, cancellation, callback failure, and final cleanup; Bubblewrap's parent-death behavior and private PID namespace add Linux descendant containment.

Resource limits are set by re-executing this standalone Python module with `-I -S`, applying `resource.setrlimit`, and then `execv`-ing the sandbox. This trusted, stdlib-only bootstrap runs before loading untrusted CAD and avoids thread-unsafe Python `preexec_fn` hooks in a worker process. There is no imaginary Bubblewrap `--rlimit-as` flag. Do not weaken the worker to privileged mode, mount host root, copy broker/cloud secrets into the converter tree, or silently fall back if namespaces are blocked. Validate the actual image under the intended host seccomp/LSM policy. This is not a VM or a claim of kernel-exploit immunity; outer container restrictions remain necessary.

### macOS development

The adapter requires `/usr/bin/sandbox-exec`; otherwise it fails closed. The profile denies by default and denies networking, permits execution of only the validated Node binary, reads only trusted system runtime/library locations plus converter/work trees, and permits filesystem writes only inside the exact work directory, with explicit write denials for manifest/sources. `/dev/null` output is allowed as a special device. Only ancestor metadata and the literal root directory's entry data are additionally allowed for the dynamic loader; there is no `(subpath "/")` host-tree read allowance. Sysctl reads are restricted to hardware information and named OS-version/hostname/runtime-limit/CPU-type/CPU-brand values, not blanket process-argument/environment queries. Node's OS-information initialization required the hostname query in native testing. Process forking is not allowed. The globally named `/tmp` is not writable in this profile; the converter renders in memory and uses the work directory for artifacts.

This profile was actually exercised on the current Mac with the official `/usr/local/bin/node`. Other Node installations with libraries outside the allowlisted system locations may fail closed. Unlike Linux, macOS development does not provide Bubblewrap PID namespaces or Linux parent-death containment; forcibly killing the entire Python host can bypass its orderly cleanup. The running supervisor's timeout/cancellation/group cleanup was tested. Do not treat this Mac run as Linux deployment qualification.

### Pinned standalone dependencies

| Dependency | Exact version | Purpose / declared package license |
| --- | --- | --- |
| `occt-import-js` | 0.0.23 | Actual OpenCascade WASM STEP reader; LGPL-2.1. |
| `@gltf-transform/core` | 4.5.1 | Document graph and NodeIO binary writer; MIT. |
| `@gltf-transform/extensions` | 4.5.1 | Required Meshopt extension writer/reader registration; MIT. |
| `meshoptimizer` | 0.25.0 | Meshopt WASM encoder; decoder used for tests; MIT. |
| `property-graph` (transitive) | 4.1.0 | glTF Transform graph; MIT. |
| `ktx-parse` (transitive) | 1.1.0 | Extensions package dependency, not used to emit textures; MIT. |

The package-lock includes exact integrity hashes for all six installed packages. Install from this package's directory with `npm ci --ignore-scripts --no-audit --no-fund`; do not modify/install through the frontend root package. The flags use the lockfile, suppress lifecycle scripts, and avoid audit/funding network side work. The only production Python requirement added here is the existing Python 3.11+ standard library; pytest is a test requirement already present in the backend development setup. No Three, glTF functions package, Sharp, PNG package, Chromium, canvas, display server, or GPU driver is required. Retain upstream license/notices when distributing the worker image, especially the OCCT package; no licensing exception is assumed here.

A parent-authored image should install this lockfile, copy the four runtime `.mjs` files, keep converter code/dependencies read-only to the worker, provide Node and Bubblewrap/system libraries, and enforce the external limits above. Do not copy the whole backend or environment files into `/converter`. Dockerfile changes and image/deployment validation are deliberately outside this handoff.

## Executed verification and remaining limitations

Verified locally on **30 November 2026 (IST)** with Node **24.14.1**, Python **3.11.16**, and the real macOS sandbox:

- Clean standalone `npm ci --ignore-scripts --no-audit --no-fund`: installed exactly six packages successfully.
- `npm test` in the converter package: **32 passed, zero skipped**. Includes actual OCCT conversions with one, two, and all 32 sources; embedded metre units; XYZ math; shared conservative recenter; decompressed GLB names/hierarchy/positions/indices; required Meshopt extension; PNG signature/CRC/DEFLATE/foreground colors; changed geometry producing changed image bytes; traversal/URL/field/number rejection; and geometry/raster budgets.
- `python -m pytest tests/test_job_conversion.py -q` from the backend virtual environment: **81 passed, zero skipped**. Includes both Linux/macOS missing-sandbox branches, hosted/unsafe-flag denial, bounded outputs/metadata, input fingerprints, stripped environment, descriptor/stdin/resource limits, stage protocol, actual descendant group kills on timeout/cancellation/callback failure, spawn-cancellation cleanup, and two native sandbox tests.
- The native sandbox converted the real fixture and denied reading an unrelated local fixture, writing outside the job directory, opening a source writable, and connecting to a listening parent loopback socket. Work-directory artifact writes still succeeded. These are actual macOS policy probes, not just argument-string assertions.
- The generated PNG was opened and visually inspected: it depicts the cuboid's three differently shaded visible faces against the dark background, consistent with its 10 × 20 × 30 mm geometry. This is image evidence in addition to pixel/geometry assertions, not a generic icon.
- `npm run verify:lines`: **passed, 1,711 editor lines across all 13 authored source/config/fixture/test files covered without gaps or overlaps**. Coverage includes tests, fixture text, package-lock, blank lines, and the checker itself. Re-run it after any source edit.

The original ISO-10303-21/AP214 fixture is authored by the included deterministic Node generator: eight Cartesian corners, six polygon-bounded planar faces, one closed shell, and one named faceted BREP. No private CAD assets or downloaded CAD samples were copied. The tracked STEP is 3,048 bytes with SHA-256 `01835ccb028294ac2f356c7bc3f5dc242321688f0b8bbdc2c7071b19456faff6`. The generator refuses to overwrite a different fixture and verifies byte equality when rerun.

The inspected native fixture result is `{ "tri_count": 12, "part_count": 1, "bbox": [10, 20, 30] }`. Local review copies are retained in the ignored converter `artifacts/verified-block` directory: GLB 2,328 bytes (SHA-256 `961bd464b3c687085654b5414494318a89e0eac5e886622a935d11c8e5b1b595`), PNG 3,407 bytes (SHA-256 `8e6f6d390b1e187f5755e235d3b7bae9d3c1638772c6931896135527d6c7570d`), and result JSON 50 bytes. They are generated review artifacts, not required runtime assets. The tests regenerate outputs in temporary directories.

**Not verified here:** native Linux/Bubblewrap execution, an OCI worker image, Linux seccomp/LSM/user-namespace compatibility, 2 GiB cgroup enforcement, maximum-size hostile STEP stress/soak, or queue/API/storage integration. The Docker executable exists, but the local daemon socket was unavailable; no container or production deployment was attempted. Linux command construction and fail-closed behavior were unit-tested, not passed off as native isolation proof. The same native tests are portable to a suitably provisioned Linux image and must execute there before enabling the server feature. A skipped native test is not deployment approval.

The Python artifact check is a bounded structural/content check, not a full independent Khronos validator or a second Meshopt decoder: it checks GLB framing, no external URIs/textures, bounded buffer/accessor spans, mesh/index modes, finite JSON numbers, acyclic reachable hierarchy, and part/triangle metadata agreement; Node tests actually decompress and inspect geometry. Tessellation remains approximate Float32 rendering geometry, not a replacement for original engineering BREP. Per-face styling, photorealistic thumbnails, arbitrary formats, and large-model simplification are intentionally excluded. No frontend/root-package, backend main/config/provider/pyproject, DB, job-worker, API, or deployment file was edited by this task; no production env read, remote DB write, git commit, or deploy was performed.

### References checked

- [OCCT importer Node usage and result hierarchy](https://github.com/kovacsv/occt-import-js#use-as-a-nodejs-module).
- [glTF Transform Meshopt extension](https://gltf-transform.dev/modules/extensions/classes/EXTMeshoptCompression) and its installed source examples for direct Document/NodeIO registration.
- [Bubblewrap manual, including namespace, bind, capability, environment, proc, tmpfs, and user-namespace flags](https://manpages.debian.org/bookworm/bubblewrap/bwrap.1.en.html).
- [Bubblewrap security-model caveats](https://github.com/containers/bubblewrap/blob/main/README.md).
- [Python Unix resource limits](https://docs.python.org/3/library/resource.html) and [asyncio subprocess API](https://docs.python.org/3/library/asyncio-subprocess.html).
- [Chromium macOS sandbox runtime allowances](https://chromium.googlesource.com/chromium/src/+/HEAD/sandbox/policy/mac/common.sb) were consulted while diagnosing the Mac loader. The implemented profile remains narrower and was tested directly rather than copied wholesale.

## Exhaustive explanation ledger

Ranges below explain **every editor line of every added authored source/config/test/fixture file**, with no gaps or overlaps. A range includes its punctuation, closing delimiters, blank separators, and the editor's trailing empty line as applicable; those structural lines delimit the described construct rather than adding hidden behavior. The prose guide is itself the explanation; its manifest, commands, variables, and output examples are explained immediately above. Unmodified installed third-party packages and generated binary review artifacts are not authored source. `check-explanations.mjs` inventories all converter files except installed dependencies and generated artifacts, adds the two Python files, and verifies this coverage mechanically.

### Standalone package and entry point

| File (relative to backend) | Lines | Explanation |
| --- | --- | --- |
| `converter/.gitignore` | 1-3 | Exclude installed dependencies and generated local review outputs from source control; keep authored code, deterministic fixtures, and the lockfile visible; include the terminal blank line. |
| `converter/package.json` | 1-6 | Define a private, independently versioned ESM package and require Node 24, without changing the frontend package. JSON braces delimit these package properties. |
| `converter/package.json` | 7-11 | Register serial Node tests, deterministic fixture generation, and the line-explanation checker as separate npm commands; close the script map. |
| `converter/package.json` | 12-19 | Pin the four direct runtime dependencies exactly, rather than semver ranges, and close the dependency/package objects and trailing line. |
| `converter/package-lock.json` | 1-19 | Record npm lock format 3, package identity, root dependency pins, and the Node engine requirement so clean installs reproduce this package independently. |
| `converter/package-lock.json` | 20-31 | Lock glTF core's version, public registry tarball, integrity checksum, MIT license, property-graph dependency, and upstream funding metadata; these URLs are installation metadata, not converter requests. |
| `converter/package-lock.json` | 32-44 | Lock glTF extensions with its checksum/license, matching core and ktx-parse requirements, and funding metadata; JSON boundaries close that package record. |
| `converter/package-lock.json` | 45-50 | Pin the transitive ktx-parse tarball/version/checksum and MIT license; its presence does not authorize texture input or output. |
| `converter/package-lock.json` | 51-56 | Pin Meshopt 0.25.0 and its public tarball checksum/license, making encoder and test decoder byte sources reproducible. |
| `converter/package-lock.json` | 57-62 | Pin the actual OCCT importer/WASM package and its integrity checksum, retaining its declared LGPL-2.1 license metadata. |
| `converter/package-lock.json` | 63-71 | Pin property-graph and its checksum/license, then close the package map and lock document, including its final empty editor line. |
| `converter/convert.mjs` | 1-6 | Import only built-in path and local safety helpers statically, create the exact stage-line writer, silence library console methods, and open the guarded main routine. |
| `converter/convert.mjs` | 7-11 | Require Node 24 and exactly two CLI arguments; validate the absolute manifest/work pair before announcing conversion; reserve dependency bindings for guarded loading. |
| `converter/convert.mjs` | 12-22 | Dynamically load the pinned GLB/mesh/thumbnail/OCCT implementations, silence OCCT output, await encoder readiness, map initialization failures to a safe dependency code, and create the assembly builder. |
| `converter/convert.mjs` | 23-30 | Read each bounded numbered source, verify STEP framing, execute real OCCT with browser-equivalent millimetre tessellation parameters, preserve each source hierarchy, then finish the shared placement/recenter pass. |
| `converter/convert.mjs` | 31-36 | Require the Meshopt extension, choose non-filtered compression, register its encoder with NodeIO, serialize directly to GLB, and enforce binary and embedded-JSON output budgets. |
| `converter/convert.mjs` | 37-42 | Announce and execute real thumbnail rendering; exclusively write GLB, PNG, then the small newline-terminated metadata commit marker; finish main only after writes close. |
| `converter/convert.mjs` | 43-50 | Catch application failures, classify memory/range and file/signature failures without echoing messages, emit only an allowlisted error code, set nonzero exit status, and close the handler/file. |

### Input and geometry implementation

| File (relative to backend) | Lines | Explanation |
| --- | --- | --- |
| `converter/limits.mjs` | 1-4 | Import filesystem open flags, asynchronous descriptor/path inspection, and path operations; separate imports from the shared contract. |
| `converter/limits.mjs` | 5-10 | Freeze source/byte/JSON/triangle/part/vertex/hierarchy/coordinate/thumbnail/raster ceilings so runtime input cannot raise the budgets. |
| `converter/limits.mjs` | 11-17 | Define the only public error codes, normalize unexpected codes in the local error class, and centralize condition failures through a safe code rather than input-derived messages. |
| `converter/limits.mjs` | 18-25 | Check exact plain-record field presence and three-element finite numeric vectors, disallowing arrays-as-objects, missing/extra fields, booleans, NaN, infinities, and excessive magnitudes. |
| `converter/limits.mjs` | 26-32 | Require a root containing only a bounded source list, initialize its byte sum, and check every record's exact keys and ordinal local basename. |
| `converter/limits.mjs` | 33-42 | Validate display filename length/characters/extension, STEP family, mm contract, integer size, finite placement limits, and aggregate input bytes; return only validated records. |
| `converter/limits.mjs` | 43-50 | Open without following symlinks or blocking on special files; inspect the descriptor for regular single-link nonempty input, cap size, compare expected length, and allocate only that capped size. |
| `converter/limits.mjs` | 51-61 | Read into the bounded allocation with explicit offsets, reject premature EOF or growth, return exact bytes, and close the descriptor even on failure. |
| `converter/limits.mjs` | 62-72 | Require absolute paths, reject a symlink work-directory leaf, canonicalize its root, pin the manifest basename, parse/check bounded JSON, and require an exact flat input inventory without stale outputs. |
| `converter/limits.mjs` | 73-77 | Inspect only bounded STEP header/trailer slices, tolerate BOM/outer whitespace, and require ISO STEP opening, schema declaration, and closing markers before OCCT reads. |
| `converter/limits.mjs` | 78-80 | Remove control characters, trim and cap imported CAD labels, and supply a deterministic fallback for absent or empty names. |
| `converter/limits.mjs` | 81-86 | Enforce output byte caps, open only a fixed destination exclusively with mode 0600 and no symlink following, write/close it reliably, and finish the module. |
| `converter/geometry.mjs` | 1-3 | Import direct glTF graph construction, a silent logger, and local budgets/name/condition guards; no browser objects are loaded. |
| `converter/geometry.mjs` | 4-10 | Convert degrees to half-angle radians, compute sine/cosine terms, and return the XYZW quaternion for Three-compatible intrinsic XYZ rotation. |
| `converter/geometry.mjs` | 11-19 | Rotate a vector with quaternion cross-product expansion and enumerate the eight combinations of an axis-aligned box's minima/maxima. |
| `converter/geometry.mjs` | 20-29 | Expand bounded finite three-axis extrema, initialize empty boxes, apply the standard sRGB-to-linear transfer, and establish the browser-equivalent default grey material color. |
| `converter/geometry.mjs` | 30-41 | Allocate fallback normals, walk indexed triangles, form two edge vectors, and add their cross product to all three vertex normals, giving area-weighted smoothing when OCCT omits normals. |
| `converter/geometry.mjs` | 42-47 | Normalize each nonzero accumulated vector, leave zero vectors finite, return the typed normal array, and finish fallback-normal generation. |
| `converter/geometry.mjs` | 48-58 | Validate position/index array shapes, account for unique vertex/triangle budgets before copying, check finite coordinates/index ranges, create typed arrays, and compute their local Float32 bounds. |
| `converter/geometry.mjs` | 59-66 | Validate optional OCCT normals and mesh RGB values, generate normals only when missing, choose the default material only when needed, and return a bounded geometry record. |
| `converter/geometry.mjs` | 67-76 | Create the silent glTF document, shared buffer, named scene/assembly root, global bounds, occurrence lists and counters, and an accessor helper binding typed arrays to the shared buffer. |
| `converter/geometry.mjs` | 77-86 | Reject empty/failed imports and excess unique meshes, build a named source placement with XYZ rotation/mm translation/source index, attach it above CAD hierarchy, and validate every imported mesh. |
| `converter/geometry.mjs` | 87-93 | Create textureless opaque double-sided PBR materials, position/normal/index accessors, and one triangle primitive per named OCCT mesh without flattening or pruning geometry. |
| `converter/geometry.mjs` | 94-105 | Traverse CAD nodes iteratively using visited/reference sets and a bounded stack; reject cycles, excessive depth/groups, malformed child/reference arrays, and create preserved named groups. |
| `converter/geometry.mjs` | 106-116 | Validate each mesh reference, count occurrence vertices/triangles/parts before accepting it, enforce occurrence budgets, and attach a separately named part node with source metadata. |
| `converter/geometry.mjs` | 117-130 | Transform all local box corners into the placed source frame, expand common/per-part bounds, retain actual geometry for rendering, push children in stable order, bound pending work, and reject orphan meshes. |
| `converter/geometry.mjs` | 131-135 | Compute finite nonempty overall dimensions and one union-box centre, then subtract that same centre from every source root without altering relative offsets. |
| `converter/geometry.mjs` | 136-147 | Apply the same recenter to raster placements, derive safe browser-style explode directions, retain mm/source-centre extras, return exact part/triangle/bbox metadata and the document, and expose only builder operations. |

### Actual thumbnail and original fixture

| File (relative to backend) | Lines | Explanation |
| --- | --- | --- |
| `converter/thumbnail.mjs` | 1-4 | Import built-in CRC/DEFLATE, shared limits, and the same transform/box math used for the GLB; no image assets or graphics runtime are dependencies. |
| `converter/thumbnail.mjs` | 5-13 | Define dot/cross/normalization helpers, a fixed orthographic camera basis and light, linear-to-sRGB conversion, and the oriented triangle-edge function used by barycentric coverage. |
| `converter/thumbnail.mjs` | 14-19 | Build each PNG chunk from a four-byte tag, big-endian length, payload, and CRC over tag plus payload, returning one complete binary chunk. |
| `converter/thumbnail.mjs` | 20-30 | Encode square 8-bit RGBA IHDR values, prepend a zero filter byte per scanline, compress bounded rows with DEFLATE, and concatenate PNG signature/IHDR/IDAT/IEND. |
| `converter/thumbnail.mjs` | 31-41 | Validate a non-escalating raster budget, allocate fixed image/depth arrays, fill an opaque dark background, project the common bounds, derive an 82%-frame fit, and initialize work/visibility counters. |
| `converter/thumbnail.mjs` | 42-48 | Iterate actual part vertices, apply their shared-centred source rotations/translations, and cache camera-space coordinates in a bounded typed array for each part. |
| `converter/thumbnail.mjs` | 49-57 | Gather each indexed triangle, map to pixels, skip zero screen area, clip its integer rectangle to the viewport, and charge every candidate pixel before entering nested raster loops. |
| `converter/thumbnail.mjs` | 58-60 | Derive a geometric face normal from the projected triangle, compute two-sided ambient/diffuse brightness, and convert the actual material color into display RGB. |
| `converter/thumbnail.mjs` | 61-71 | Evaluate barycentric weights at pixel centres, reject uncovered pixels, interpolate depth, keep the closest surface, paint its color, count drawn pixels, and close the bounded loops. |
| `converter/thumbnail.mjs` | 72-77 | Refuse a blank/degenerate model instead of supplying an icon, encode the actual rendered pixels, enforce the PNG byte ceiling, and return the image. |
| `converter/fixtures/generate.mjs` | 1-4 | Import only Node file/URL/path tools to create and verify an original deterministic local fixture, not download an external model. |
| `converter/fixtures/generate.mjs` | 5-7 | Default to a 10 × 20 × 30 cuboid, require finite positive dimensions, and allocate consecutive STEP entity identifiers while collecting text records. |
| `converter/fixtures/generate.mjs` | 8-15 | Create AP214 application/product contexts, an explicitly original named product, its formation/design definition, and product shape relationship. |
| `converter/fixtures/generate.mjs` | 16-20 | Declare millimetre or metre length units, radians/steradians, numerical uncertainty, and a three-dimensional representation context referencing those units. |
| `converter/fixtures/generate.mjs` | 21-24 | Derive the eight original rectangular-cuboid vertices, render integers as STEP real literals, and create one Cartesian-point entity for each corner. |
| `converter/fixtures/generate.mjs` | 25-36 | Order each face outward, create its polygon/outer bound, derive edge and normal directions, define a local placement/plane, and create a real planar FACE_SURFACE rather than a topology-only placeholder. |
| `converter/fixtures/generate.mjs` | 37-40 | Assemble six faces into a closed shell and named FACETED_BREP, create its shape representation, and associate it with the product shape definition. |
| `converter/fixtures/generate.mjs` | 41-44 | Wrap entity records in deterministic ISO STEP header/schema/data/trailer text with a fixed fixture timestamp and provenance statement, returning the reproducible string. |
| `converter/fixtures/generate.mjs` | 45-51 | Run file generation only when invoked as the CLI; create the fixture exclusively, accept an existing byte-identical fixture, and refuse to overwrite any differing file. |
| `converter/fixtures/block.step` | 1-7 | Identify ISO-10303-21 exchange syntax, deterministic original-fixture provenance and filename, AP214 AUTOMOTIVE_DESIGN schema, and start the entity data section. |
| `converter/fixtures/block.step` | 8-15 | Encode application/product/design contexts and the named Calibration block product/formation/shape graph, using the generator's original identifiers. |
| `converter/fixtures/block.step` | 16-20 | Declare mm length, radian plane angle, steradian solid angle, uncertainty, and three-dimensional unit-aware representation context. |
| `converter/fixtures/block.step` | 21-28 | Encode all eight corners at x=0/10, y=0/20, and z=0/30 mm; these coordinates determine the independently checked known dimensions. |
| `converter/fixtures/block.step` | 29-35 | Define the z=0 face's ordered polygon, outer bound, outward negative-Z normal, in-plane direction, placement, geometric plane, and oriented face surface. |
| `converter/fixtures/block.step` | 36-42 | Define the z=30 face through its ordered top corners, positive-Z normal, reference direction, plane placement, and bounded face surface. |
| `converter/fixtures/block.step` | 43-49 | Define the y=0 face with its outward negative-Y direction, original corner loop, outer bound, planar coordinate frame, and face surface. |
| `converter/fixtures/block.step` | 50-56 | Define the x=10 face with an outward positive-X direction, polygon boundary, in-plane axis, placement, plane, and bounded surface. |
| `converter/fixtures/block.step` | 57-63 | Define the y=20 face using the outward positive-Y normal and negative-X in-plane direction, preserving its ordered boundary and planar surface. |
| `converter/fixtures/block.step` | 64-70 | Define the x=0 face using the outward negative-X normal and negative-Y in-plane direction, closing the remaining side of the cuboid. |
| `converter/fixtures/block.step` | 71-77 | Reference the six real surfaces from a closed shell, name the faceted BREP and representation, connect it to the product, and close the STEP data/exchange document. |

### Python sandbox adapter

| File (relative to backend) | Lines | Explanation |
| --- | --- | --- |
| `cadmium_api/job_conversion.py` | 1-18 | State the local-only module boundary, defer annotations, and import stdlib concurrency/hash/JSON/path/math/OS/regex/resource/signal/struct/type/zlib tools; no application services or configuration are imported. |
| `cadmium_api/job_conversion.py` | 19-34 | Define byte/count/node/image/log ceilings, exact output/error allowlists, the sibling converter default, fixed Node memory flags, and a minimal child environment; blank lines separate definitions. |
| `cadmium_api/job_conversion.py` | 35-46 | Store a normalized safe error code and explicit retryability, expose only the code as exception text, and centralize condition checks without attaching untrusted detail. |
| `cadmium_api/job_conversion.py` | 47-56 | Distinguish integers from booleans and validate exactly three bounded finite numeric vector elements; these helpers are shared by input and result checks. |
| `cadmium_api/job_conversion.py` | 57-70 | Build JSON objects while rejecting duplicate keys, reject nonstandard numeric constants, and decode through those guards so malformed metadata cannot hide repeated fields. |
| `cadmium_api/job_conversion.py` | 71-82 | Open input/output files with no-follow and nonblocking flags, validate regular single-link length on the descriptor, perform a capped read plus one growth-detection byte, recheck size, and close automatically. |
| `cadmium_api/job_conversion.py` | 83-101 | Enforce the exact manifest shape, 1–32 source records, ordinal filenames, UTF-16 name length and unsafe-character exclusions, STEP/mm policy, strict byte sizes/placements, and cumulative input cap. |
| `cadmium_api/job_conversion.py` | 102-117 | Canonicalize a non-symlink absolute private worker-owned directory, validate its manifest and exact flat contents, check source lengths/STEP prefix, and hash manifest plus every source for post-run integrity. |
| `cadmium_api/job_conversion.py` | 118-126 | Validate an absolute resolved regular executable, trusted ownership, non-group/world-writable mode, and executable access, returning its fixed canonical path. |
| `cadmium_api/job_conversion.py` | 127-144 | Read only the three converter settings, forbid root/work overlap and missing/symlink runtime entries, validate Node's fixed basename/path, and reject non-integer or out-of-range deadlines before launch. |
| `cadmium_api/job_conversion.py` | 145-160 | Quote sandbox paths; allow trusted read trees/ancestor metadata, hardware sysctls and explicitly named OS version/variant/compatibility/hostname, argument/stack/file limits and CPU-type/brand sysctls, not process environments; deny default/network/source writes; permit only work writes, Node execution and the tested literal-root loader read. |
| `cadmium_api/job_conversion.py` | 161-176 | Build the real Linux Bubblewrap vector with strict namespace isolation, no capabilities, cleared/rebuilt environment, narrow readonly runtime/library/code mounts, private dev/proc/tmp, writable work and readonly input overlays, fixed cwd, and fixed Node arguments. |
| `cadmium_api/job_conversion.py` | 177-183 | Select the required macOS sandbox-exec binary/profile and fixed Node arguments; reject every unsupported platform instead of using a raw subprocess fallback. |
| `cadmium_api/job_conversion.py` | 184-199 | Implement the isolated trusted bootstrap: validate its internal invocation, apply CPU/file-size/descriptor/core limits and umask, exec the sandbox without a shell, and emit only a safe dependency code if setup fails. |
| `cadmium_api/job_conversion.py` | 200-207 | Kill the whole process group immediately, tolerate an already-gone group, and reap the subprocess so failures do not leave the direct child running. |
| `cadmium_api/job_conversion.py` | 208-220 | Launch the isolated Python bootstrap with fixed minimal env, disabled stdin, bounded pipes, closed inherited FDs, and a new session; shield process creation so cancellation still obtains and kills the child; map spawn OS errors safely. |
| `cadmium_api/job_conversion.py` | 221-231 | Drain each pipe in small chunks, cap total bytes, keep only a short stderr tail for OOM classification, and never forward diagnostics or source-derived messages. |
| `cadmium_api/job_conversion.py` | 232-248 | Parse complete stdout lines, enforce ordered unique stages, await only the caller's recognized stage callbacks, accept only four safe error codes, and reject unknown/oversized/unterminated protocol lines. |
| `cadmium_api/job_conversion.py` | 249-268 | Run both drains and child wait under a wall deadline, require successful stages/exit, classify direct or wrapper-forwarded limit signals, translate timeout to resource_limit, and always kill/reap the group and settle reader tasks. |
| `cadmium_api/job_conversion.py` | 269-275 | Accept only the three result fields, bounded positive integer counts, and a finite nonnegative nonempty three-axis dimension vector; return the validated dictionary. |
| `cadmium_api/job_conversion.py` | 276-288 | Traverse bounded-depth GLB JSON, forbid any URI field, recursively inspect dictionaries/lists, and reject nonfinite or absurdly large numeric metadata without evaluating arbitrary content. |
| `cadmium_api/job_conversion.py` | 289-301 | Validate GLB signature/version/chunk types/alignment/exact total length, cap JSON, parse it safely, require only the Meshopt extension, and reject image/texture/animation/skin/camera payloads. |
| `cadmium_api/job_conversion.py` | 302-318 | Bound embedded/fallback buffers and total view data, enforce view offsets and compression ranges/counts/strides, require declared decoded byte lengths to agree, and allow only supported attribute/triangle modes without filters. |
| `cadmium_api/job_conversion.py` | 319-331 | Bound accessor counts and types, reject sparse accessors, check packed component widths/strides/byte spans against views, and require bounded mesh/node inventories plus one default scene. |
| `cadmium_api/job_conversion.py` | 332-345 | Require one indexed triangle primitive per mesh, Uint32 triangle indices, exactly Float32 POSITION/NORMAL attributes with equal vertex counts, and derive triangle counts from index accessor lengths. |
| `cadmium_api/job_conversion.py` | 346-364 | Walk the actual serialized scene graph with bounded depth/stack, reject invalid references, cycles/shared-parent reuse and unreachable nodes, count mesh occurrences, and require counts to agree with result metadata. |
| `cadmium_api/job_conversion.py` | 365-391 | Verify PNG framing and every chunk CRC, require exactly the fixed RGBA header and IHDR/IDAT/IEND order, cap DEFLATE expansion to the exact expected scanline size, and reject trailing compressed data or unsupported row filters. |
| `cadmium_api/job_conversion.py` | 392-401 | Require only original input names plus the three outputs, rehash the staged manifest/sources, validate bounded result JSON, GLB, and PNG, and return metadata only after all checks pass. |
| `cadmium_api/job_conversion.py` | 402-425 | Expose the async integration function, offload bounded file/hash validation, normalize unsafe input/setup/output failures, run the mandatory sandbox while preserving callback exceptions, and invoke the limits bootstrap only for direct module execution. |

### Node tests and explanation checker

| File (relative to backend) | Lines | Explanation |
| --- | --- | --- |
| `converter/tests/converter.test.mjs` | 1-16 | Import Node's test/assert/tempfile/process/PNG tools, the real Meshopt decoder/NodeIO, and only the converter's public helpers and original fixture generator. |
| `converter/tests/converter.test.mjs` | 17-21 | Locate the standalone package/fixture, define a canonical source-record factory with controlled overrides, and define safe-code assertion predicates. |
| `converter/tests/converter.test.mjs` | 22-28 | Create isolated temporary flat workspaces, register recursive cleanup, write selected original fixture bytes, and construct the matching manifest. |
| `converter/tests/converter.test.mjs` | 29-33 | Execute the real CLI with actual memory flags, controlled cwd/env, empty stdin, a 20-second fixture deadline, and bounded captured output; this helper tests conversion, not OS isolation. |
| `converter/tests/converter.test.mjs` | 34-42 | Read actual output bytes, initialize/register the real Meshopt decoder, decompress through NodeIO, parse the GLB JSON chunk and result metadata, and return inspection data. |
| `converter/tests/converter.test.mjs` | 43-57 | Independently compute world-space bounds from every decoded vertex and serialized node matrix, rather than trusting the converter's reported metadata. |
| `converter/tests/converter.test.mjs` | 58-73 | Validate PNG signature/chunk CRCs, inspect width/height/bit depth/color model, collect IDAT data, and require the exact expected chunk order. |
| `converter/tests/converter.test.mjs` | 74-87 | Inflate only a bounded image, check scanline filters/opacity, and count foreground pixels/distinct colors so an empty or single-color output cannot masquerade as a thumbnail. |
| `converter/tests/converter.test.mjs` | 88-95 | Define a tiny synthetic triangle only for guard/math tests, then verify that the separately tracked real STEP fixture exactly matches its original six-plane generator and valid framing. |
| `converter/tests/converter.test.mjs` | 96-108 | Execute real OCCT conversion, assert the safe stdout/empty stderr protocol, known 12/1/10×20×30 result, actual required compressed views, absent external URI/textures, and bounded GLB bytes. |
| `converter/tests/converter.test.mjs` | 109-123 | Inspect decompressed part/ancestor names, source index and shared centre, vertex-derived bounds/indices/normals, actual shaded PNG pixels/colors, and unchanged original STEP bytes. |
| `converter/tests/converter.test.mjs` | 124-139 | Convert a real mixed STEP/STP two-source assembly, apply a 90° placement, verify exact counts/dimensions/names/relative root translations, and check that the assembly has one common centre. |
| `converter/tests/converter.test.mjs` | 140-146 | Exercise all 32 real input slots with distinct offsets and verify 384 triangles, 32 occurrences, and the known 475×20×30 mm assembled envelope. |
| `converter/tests/converter.test.mjs` | 147-157 | Rotate a non-box triangle and verify conservative eight-corner bounding dimensions and the translated shared centre, matching Three Box3's default policy rather than tight-vertex bounds. |
| `converter/tests/converter.test.mjs` | 158-165 | Independently apply Z, Y, then X trigonometric point rotations and compare to the intrinsic-XYZ quaternion implementation at tight numerical tolerance. |
| `converter/tests/converter.test.mjs` | 166-177 | Generate real STEP with embedded metre units and changed dimensions, verify mm results through OCCT, and prove the thumbnail changes with geometry rather than returning a fixed image. |
| `converter/tests/converter.test.mjs` | 178-182 | Parameterize traversal, absolute/URL/URI, slash suffix, NUL, percent-encoding, and incorrect-index filenames; each must produce only invalid_file. |
| `converter/tests/converter.test.mjs` | 183-189 | Parameterize unknown URL fields, nonfinite/oversized placements, unsupported units/formats, dangerous display names, booleans and invalid sizes; all are rejected by the manifest validator. |
| `converter/tests/converter.test.mjs` | 190-195 | Check the valid 32-source boundary, reject empty/33-source sets, enforce the aggregate 100 MiB ceiling, and reject root-level URL extras. |
| `converter/tests/converter.test.mjs` | 196-209 | Exercise real symlink/hardlink inputs, declared-size mismatch, and stale output inventory rejection with deterministic temporary-file cleanup. |
| `converter/tests/converter.test.mjs` | 210-217 | Submit an extra URL containing a non-secret sentinel and assert the CLI emits only its safe failure line, no filename, URL, token, or stderr detail. |
| `converter/tests/converter.test.mjs` | 218-224 | Replace source bytes with non-STEP content and assert safe invalid_file handling before actual tessellation, preserving the stage/error protocol. |
| `converter/tests/converter.test.mjs` | 225-232 | Mutate geometry into NaN positions, invalid indices, empty imports, and malformed/infinite normals, verifying that none can become an accepted mesh. |
| `converter/tests/converter.test.mjs` | 233-246 | Exceed triangle/part/depth budgets using bounded synthetic structures, force the raster budget to one candidate pixel, and require explicit resource failures instead of simplification or a placeholder. |
| `converter/tests/check-explanations.mjs` | 1-7 | Import assertion/filesystem/path utilities, locate the backend relative to this script, and read this explanation guide as text only. |
| `converter/tests/check-explanations.mjs` | 8-18 | Recursively inventory authored converter files while excluding only dependency/artifact directories, reject symlinks, and preserve all remaining filenames for coverage checking. |
| `converter/tests/check-explanations.mjs` | 19-29 | Add both Python files, parse only well-formed ledger rows, reject unknown files or vacuous descriptions, and collect numeric explanation ranges for each real file. |
| `converter/tests/check-explanations.mjs` | 30-42 | Require the exact complete file inventory, count editor lines including the final empty line, and check every interval is valid/contiguous/nonoverlapping with no unexplained tail. |
| `converter/tests/check-explanations.mjs` | 43-44 | Print the verified line/file total as a developer check result, then end the checker; no production CAD or credential content is logged. |

### Python tests

| File (relative to backend) | Lines | Explanation |
| --- | --- | --- |
| `tests/test_job_conversion.py` | 1-25 | Declare the isolation-evidence distinction, import stdlib/pytest and only this adapter, locate the original fixture, and resolve Node for test provisioning without using application env/config files. |
| `tests/test_job_conversion.py` | 26-39 | Build canonical source records and private mode-0700 workspaces with real fixture bytes and matching manifests; return canonical paths and separate helper definitions. |
| `tests/test_job_conversion.py` | 40-51 | Override only converter settings per test and create per-test work directories, keeping host/deployment values from affecting fixture behavior. |
| `tests/test_job_conversion.py` | 52-63 | Generate real GLB/PNG/result bytes once with the actual Node CLI and constrained env/stdin/timeout; explicitly skip if dependencies are missing, and require successful safe output before sharing fixture artifacts. |
| `tests/test_job_conversion.py` | 64-76 | Define a reusable safe-code/nonretryable assertion and parameterize canonical filename rejection for traversal, absolute paths, URLs, URI schemes, NUL, suffixes, encoding tricks and wrong indices. |
| `tests/test_job_conversion.py` | 77-94 | Reject extra/invalid source fields, nonfinite/out-of-range values and unsupported formats/units; verify 32-source acceptance, count/byte limits, extra root URLs, duplicate JSON keys, and NaN constants. |
| `tests/test_job_conversion.py` | 95-116 | Construct actual source/manifest symlinks, outside hardlinks, size mismatches, extra files and nonprivate directory permissions, then require safe rejection by the public adapter. |
| `tests/test_job_conversion.py` | 117-126 | Parameterize zero/excess/boolean counts, NaN/infinite/negative/empty/excess bounds and unexpected metadata URLs to enforce the exact finite bounded result contract. |
| `tests/test_job_conversion.py` | 127-135 | Validate real CLI artifacts through the adapter's output audit and independently compare the original source fingerprint and known cuboid dimensions/counts. |
| `tests/test_job_conversion.py` | 136-145 | Repack only test GLB JSON while preserving its binary chunk, repairing padding/chunk/total lengths so subsequent corruption tests exercise semantic validation rather than accidental framing errors. |
| `tests/test_job_conversion.py` | 146-166 | Inject external buffer URIs, inconsistent index counts, a cyclic graph, infinity, images, missing required compression or absurd decoded counts and require rejection of each manipulated GLB. |
| `tests/test_job_conversion.py` | 167-178 | Accept the genuine PNG, reject bad signature/truncation/CRC, construct valid-CRC oversized dimensions, and prove the decoder refuses that decompression-risk image. |
| `tests/test_job_conversion.py` | 179-203 | Inject a trusted fake subprocess result solely for output-boundary unit tests, then remove/symlink/corrupt outputs, mutate input bytes, or make sparse oversized GLB/PNG/JSON files; assert public safe error mappings. |
| `tests/test_job_conversion.py` | 204-222 | Simulate both Linux and macOS missing sandbox binaries, forbid subprocess launch entirely, set hosted/gateway and purported unsafe flags, and prove no branch executes unsandboxed. |
| `tests/test_job_conversion.py` | 223-230 | Override deadline, Node command-string, and installation settings with invalid values and require dependency_unavailable before any CAD processing. |
| `tests/test_job_conversion.py` | 231-247 | Inspect the Linux command vector for real isolation/capability/environment flags, narrow readonly mounts/input overlays, private proc/tmp, correct output cwd arguments, and absence of invented rlimit flags or an extra child session. |
| `tests/test_job_conversion.py` | 248-256 | Inspect macOS deny-default/network rules, filtered rather than blanket sysctl reads, work-only write allowlisting, protected source paths, and absence of a whole-host read tree or process-fork permission. |
| `tests/test_job_conversion.py` | 257-285 | Seed non-secret cloud/broker/Node-option sentinels and an inheritable FD, execute a controlled child that asserts only minimal env plus macOS's locale marker, EOF stdin and exact CPU/FD/file/core limits, and verify recognized callback stages while closing the parent FD. |
| `tests/test_job_conversion.py` | 286-297 | Separate tests and parameterize unexpected stdout, reordered/duplicate stages, excessive stderr, safe child errors, pre/post-stage failure exits and an actual CPU-limit signal, checking only safe classifications. |
| `tests/test_job_conversion.py` | 298-312 | Create a controlled descendant that ignores SIGTERM and records its PID, then inspect only that PID's process state; permit absent/reaped-or-zombie status and kill/fail if a live descendant survives. |
| `tests/test_job_conversion.py` | 313-317 | Enforce a real one-second wall timeout against the sleeping parent/descendant fixture and verify whole-group termination rather than merely canceling an await. |
| `tests/test_job_conversion.py` | 318-331 | Wait for a real child stage event, cancel the running supervisor, require CancelledError propagation, and verify its descendant is stopped. |
| `tests/test_job_conversion.py` | 332-353 | Delay delivery of an actually created subprocess handle with events, cancel during spawn, release the handle, and verify shielded creation still leads to SIGKILL and reaping. |
| `tests/test_job_conversion.py` | 354-361 | Raise a controlled callback exception, require it to reach the caller unchanged, and verify the already-spawned descendant is nevertheless terminated. |
| `tests/test_job_conversion.py` | 362-366 | Detect native sandbox/runtime/dependency availability solely to label native tests as runnable or explicitly skipped; this is not an execution bypass. |
| `tests/test_job_conversion.py` | 367-378 | Run the original STEP through the actual installed OS sandbox and public adapter, assert exact metadata and callback stages, unchanged source bytes, and a substantive real thumbnail. |
| `tests/test_job_conversion.py` | 379-389 | Create only public isolation sentinels and a listening parent loopback socket, build the actual sandbox command, and choose the correct sandbox-local work path for a trusted probe. |
| `tests/test_job_conversion.py` | 390-405 | Execute the controlled Node probe under real sandbox/limits: reject outside read/write and writable-source opens (including Linux EROFS), allow an in-work artifact, reject connection to the listening host socket, and emit only safe stage/error protocol lines. |
| `tests/test_job_conversion.py` | 406-415 | Confirm outside/source files are unchanged and the intended work write succeeded, then ensure an arbitrary secret-shaped internal exception string normalizes to a safe nonretryable code; close the test file. |

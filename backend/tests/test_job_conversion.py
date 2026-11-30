"""Converter/supervisor tests; mocked commands are NOT OS-isolation evidence."""

import asyncio
import hashlib
import json
import os
from pathlib import Path
import shutil
import signal
import socket
import struct
import subprocess
import sys
import zlib

import pytest

from cadmium_api import job_conversion as conversion
from cadmium_api.job_conversion import ConversionError, convert_step

ROOT = Path(__file__).resolve().parents[1] / "converter"
FIXTURE = (ROOT / "fixtures" / "block.step").read_bytes()
NODE = Path(shutil.which("node") or "/usr/local/bin/node").resolve()


def source(index=0, **overrides):
    return {"file": f"source-{index}.step", "name": f"Block-{index}.step", "format": "STEP", "size": len(FIXTURE),
            "unit": "mm", "translation": [0, 0, 0], "rotation": [0, 0, 0], **overrides}


def prepare(work, sources=None):
    work.mkdir(mode=0o700)
    sources = sources or [source()]
    for item in sources:
        (work / item["file"]).write_bytes(FIXTURE)
    (work / "manifest.json").write_text(json.dumps({"sources": sources}))
    return work.resolve()


@pytest.fixture(autouse=True)
def controlled_configuration(monkeypatch):
    monkeypatch.setenv("CADMIUM_CONVERTER_ROOT", str(ROOT))
    monkeypatch.setenv("CADMIUM_CONVERTER_NODE", str(NODE))
    monkeypatch.setenv("CADMIUM_CONVERTER_TIMEOUT_SECONDS", "180")


@pytest.fixture
def work(tmp_path):
    return prepare(tmp_path / "work")


@pytest.fixture(scope="module")
def real_outputs(tmp_path_factory):
    if not NODE.exists() or not (ROOT / "node_modules").exists():
        pytest.skip("Node 24 and converter npm ci are required for real geometry tests")
    directory = prepare(tmp_path_factory.mktemp("converter-output") / "work")
    result = subprocess.run([str(NODE), *conversion.NODE_FLAGS, str(ROOT / "convert.mjs"), str(directory / "manifest.json"), str(directory)],
        cwd=directory, env=conversion.CHILD_ENV, stdin=subprocess.DEVNULL, capture_output=True, timeout=30, close_fds=True)
    assert result.returncode == 0 and result.stderr == b""
    assert result.stdout == b"STAGE converting\nSTAGE thumbnail\n"
    return {name: (directory / name).read_bytes() for name in conversion.OUTPUTS}


def assert_code(code, function, *args):
    with pytest.raises(ConversionError) as caught:
        function(*args)
    assert caught.value.code == code and str(caught.value) == code
    assert caught.value.retryable is False


@pytest.mark.parametrize("filename", ["../source-0.step", "/etc/passwd", "https://example.test/a.step", "file:///secret",
    "source-0.step\0", "source-0.step/extra", "source-1.step", "source-0%2estep", "..\\source-0.step"])
def test_manifest_filename_is_canonical(filename):
    assert_code("invalid_file", conversion._manifest, {"sources": [source(file=filename)]})


@pytest.mark.parametrize("override", [{"url": "https://example.test/?token=not-real"}, {"name": "https:secret.step"},
    {"size": True}, {"size": -1}, {"size": conversion.MAX_INPUT + 1}, {"translation": [float("nan"), 0, 0]},
    {"rotation": [float("inf"), 0, 0]}, {"translation": [1e6 + 1, 0, 0]}, {"rotation": [36001, 0, 0]},
    {"unit": "m"}, {"format": "STL"}, {"name": "not-cad.png"}])
def test_manifest_rejects_extras_and_nonfinite_or_unsupported_values(override):
    assert_code("invalid_file", conversion._manifest, {"sources": [source(**override)]})


def test_manifest_count_total_unknown_keys_and_duplicate_json_keys():
    assert len(conversion._manifest({"sources": [source(index) for index in range(32)]})) == 32
    for sources in ([], [source(index) for index in range(33)]):
        assert_code("invalid_file", conversion._manifest, {"sources": sources})
    assert_code("resource_limit", conversion._manifest, {"sources": [source(size=conversion.MAX_INPUT), source(1)]})
    assert_code("invalid_file", conversion._manifest, {"sources": [source()], "url": "https://example.test/"})
    assert_code("invalid_file", conversion._json, b'{"sources":[],"sources":[]}')
    assert_code("invalid_file", conversion._json, b'{"value":NaN}')


@pytest.mark.parametrize("mutation", ["symlink", "hardlink", "size", "extra", "permissions", "manifest-symlink"])
def test_input_paths_are_private_regular_and_exact(work, tmp_path, mutation):
    item = work / "source-0.step"
    if mutation == "symlink":
        item.unlink()
        item.symlink_to(ROOT / "fixtures" / "block.step")
    elif mutation == "hardlink":
        os.link(item, tmp_path / "outside-link")
    elif mutation == "size":
        item.write_bytes(FIXTURE + b" ")
    elif mutation == "extra":
        (work / "unused.url").write_text("https://example.test/")
    elif mutation == "permissions":
        work.chmod(0o755)
    else:
        original = (work / "manifest.json").read_bytes()
        (work / "manifest.json").unlink()
        (tmp_path / "manifest-copy").write_bytes(original)
        (work / "manifest.json").symlink_to(tmp_path / "manifest-copy")
    assert_code("invalid_file", asyncio.run, convert_step(work))


@pytest.mark.parametrize("metadata", [{"tri_count": 0, "part_count": 1, "bbox": [1, 2, 3]},
    {"tri_count": 1_000_001, "part_count": 1, "bbox": [1, 2, 3]}, {"tri_count": 1, "part_count": 10001, "bbox": [1, 2, 3]},
    {"tri_count": True, "part_count": 1, "bbox": [1, 2, 3]}, {"tri_count": 1, "part_count": 1, "bbox": [float("nan"), 2, 3]},
    {"tri_count": 1, "part_count": 1, "bbox": [1, float("inf"), 3]}, {"tri_count": 1, "part_count": 1, "bbox": [-1, 2, 3]},
    {"tri_count": 1, "part_count": 1, "bbox": [0, 0, 0]}, {"tri_count": 1, "part_count": 1, "bbox": [2e9 + 1, 1, 1]},
    {"tri_count": 1, "part_count": 1, "bbox": [1, 2, 3], "url": "https://example.test/"}])
def test_metadata_is_finite_bounded_and_exact(metadata):
    assert_code("invalid_file", conversion._metadata, metadata)


def test_real_binary_outputs_and_input_hashes_validate(work, real_outputs):
    resolved, sources, hashes = conversion._inputs(work)
    for name, data in real_outputs.items():
        (work / name).write_bytes(data)
    metadata = conversion._outputs(resolved, sources, hashes)
    assert metadata == {"tri_count": 12, "part_count": 1, "bbox": [10, 20, 30]}
    assert hashlib.sha256((work / "source-0.step").read_bytes()).hexdigest() == hashes["source-0.step"]


def repack_glb(data, mutate):
    length = struct.unpack_from("<I", data, 12)[0]
    model = json.loads(data[20:20 + length])
    mutate(model)
    encoded = json.dumps(model, separators=(",", ":")).encode()
    encoded += b" " * (-len(encoded) % 4)
    binary = data[20 + length:]
    return b"glTF" + struct.pack("<4I", 2, 20 + len(encoded) + len(binary), len(encoded), 0x4E4F534A) + encoded + binary


@pytest.mark.parametrize("mutation", ["uri", "triangles", "cycle", "infinity", "image", "compression", "huge-buffer"])
def test_glb_rejects_external_resources_inconsistent_geometry_and_unbounded_data(real_outputs, mutation):
    def mutate(model):
        if mutation == "uri":
            model["buffers"][0]["uri"] = "https://example.test/secret"
        elif mutation == "triangles":
            next(accessor for accessor in model["accessors"] if accessor["type"] == "SCALAR")["count"] = 3
        elif mutation == "cycle":
            model["nodes"][0]["children"] = [0]
        elif mutation == "infinity":
            model["nodes"][0]["translation"] = [float("inf"), 0, 0]
        elif mutation == "image":
            model["images"] = [{"bufferView": 0, "mimeType": "image/png"}]
        elif mutation == "compression":
            model["extensionsRequired"] = []
        else:
            model["bufferViews"][0]["extensions"]["EXT_meshopt_compression"]["count"] = 10**15
    data = repack_glb(real_outputs["model.glb"], mutate)
    assert_code("invalid_file", conversion._validate_glb, data, {"tri_count": 12, "part_count": 1, "bbox": [10, 20, 30]})


def test_png_crc_dimensions_and_deflate_are_checked(real_outputs):
    png = real_outputs["thumbnail.png"]
    conversion._validate_png(png)
    for data in (b"generic icon", png[:-1], png[:12] + b"x" + png[13:]):
        assert_code("invalid_file", conversion._validate_png, data)
    def chunk(tag, body):
        return struct.pack(">I", len(body)) + tag + body + struct.pack(">I", zlib.crc32(tag + body))
    header = struct.pack(">IIBBBBB", 100000, 100000, 8, 6, 0, 0, 0)
    oversized = png[:8] + chunk(b"IHDR", header) + chunk(b"IDAT", zlib.compress(b"")) + chunk(b"IEND", b"")
    assert_code("invalid_file", conversion._validate_png, oversized)


@pytest.mark.parametrize("mutation", ["missing", "symlink", "metadata", "changed-source", "oversized-glb", "oversized-png", "oversized-metadata"])
def test_public_adapter_checks_outputs_after_subprocess_exit(work, tmp_path, monkeypatch, real_outputs, mutation):
    async def fake_run(*_):
        for name, data in real_outputs.items():
            (work / name).write_bytes(data)
        if mutation == "missing":
            (work / "model.glb").unlink()
        elif mutation == "symlink":
            (work / "thumbnail.png").unlink()
            (tmp_path / "image.png").write_bytes(real_outputs["thumbnail.png"])
            (work / "thumbnail.png").symlink_to(tmp_path / "image.png")
        elif mutation == "metadata":
            (work / "result.json").write_text('{"tri_count":12,"part_count":1,"bbox":[NaN,20,30]}')
        elif mutation == "changed-source":
            (work / "source-0.step").write_bytes(FIXTURE.replace(b"Calibration block", b"Different block!!"))
        else:
            name, maximum = {"oversized-glb": ("model.glb", conversion.MAX_GLB), "oversized-png": ("thumbnail.png", conversion.MAX_PNG),
                             "oversized-metadata": ("result.json", 4096)}[mutation]
            with (work / name).open("wb") as stream:
                stream.truncate(maximum + 1)
    monkeypatch.setattr(conversion, "_run", fake_run)
    monkeypatch.setattr(conversion, "_sandbox_command", lambda *_: ["/unit-test-only"])
    assert_code("resource_limit" if mutation.startswith("oversized") else "conversion_failed", asyncio.run, convert_step(work))


@pytest.mark.parametrize("hosted", [False, True])
@pytest.mark.parametrize("platform", ["linux", "darwin"])
def test_missing_sandbox_is_fail_closed_even_with_unsafe_test_environment(work, monkeypatch, hosted, platform):
    monkeypatch.setattr(conversion.sys, "platform", platform)
    original = conversion._executable
    def missing(filename):
        if filename.name in ("bwrap", "sandbox-exec"):
            raise FileNotFoundError("missing test sandbox")
        return original(filename)
    async def forbidden(*_, **__):
        pytest.fail("The subprocess must not start without a real sandbox")
    monkeypatch.setattr(conversion, "_executable", missing)
    monkeypatch.setattr(conversion.asyncio, "create_subprocess_exec", forbidden)
    monkeypatch.setenv("CADMIUM_CONVERTER_UNSAFE_TEST", "1")
    monkeypatch.setenv("CADMIUM_REQUIRE_GATEWAY", "true" if hosted else "false")
    monkeypatch.setenv("RENDER", "true" if hosted else "false")
    assert_code("dependency_unavailable", asyncio.run, convert_step(work))


@pytest.mark.parametrize("key,value", [("CADMIUM_CONVERTER_TIMEOUT_SECONDS", "301"), ("CADMIUM_CONVERTER_TIMEOUT_SECONDS", "0"),
    ("CADMIUM_CONVERTER_TIMEOUT_SECONDS", "nan"), ("CADMIUM_CONVERTER_NODE", "node --eval unsafe"),
    ("CADMIUM_CONVERTER_ROOT", "/nonexistent/converter")])
def test_runtime_configuration_is_fixed_and_bounded(work, monkeypatch, key, value):
    monkeypatch.setenv(key, value)
    assert_code("dependency_unavailable", asyncio.run, convert_step(work))


def test_bubblewrap_uses_real_flags_and_narrow_mounts(work, monkeypatch):
    monkeypatch.setattr(conversion.sys, "platform", "linux")
    monkeypatch.setattr(conversion, "_executable", lambda filename: filename)
    args = conversion._sandbox_command(ROOT, NODE, work, [source()])
    assert args[0] == "/usr/bin/bwrap"
    for flag in ("--unshare-user", "--unshare-pid", "--unshare-net", "--disable-userns", "--cap-drop", "--clearenv", "--die-with-parent"):
        assert flag in args
    assert "--rlimit-as" not in args and "--new-session" not in args
    mounts = [args[index + 1:index + 3] for index, value in enumerate(args) if value in ("--ro-bind", "--bind")]
    assert [str(ROOT), "/converter"] in mounts and [str(work), "/work"] in mounts
    assert [str(work / "source-0.step"), "/work/source-0.step"] in mounts
    assert all(origin != "/" and origin != str(ROOT.parent) for origin, _ in mounts)
    assert args[-3:] == ["/converter/convert.mjs", "/work/manifest.json", "/work"]
    assert args[args.index("--cap-drop") + 1] == "ALL"
    assert args[args.index("--proc") + 1] == "/proc" and args[args.index("--tmpfs") + 1] == "/tmp"


def test_macos_profile_has_no_host_tree_or_network_allowance(work):
    profile = conversion._mac_profile(ROOT, NODE, work, ["manifest.json", "source-0.step"])
    assert "(deny default)" in profile and "(deny network*)" in profile and "(allow sysctl-read)" not in profile
    assert '(subpath "/")' not in profile and "(allow network" not in profile
    assert "(allow process-fork" not in profile
    assert f'(subpath {json.dumps(str(work))})' in profile
    assert '(deny file-write* ' in profile and str(work / "source-0.step") in profile


def test_supervisor_strips_secrets_closes_fds_disables_stdin_and_sets_limits(work, tmp_path, monkeypatch):
    for key in ("SUPABASE_SERVICE_ROLE_KEY", "DATABASE_URL", "CELERY_BROKER_URL", "NODE_OPTIONS", "AWS_SECRET_ACCESS_KEY"):
        monkeypatch.setenv(key, "fixture-sentinel-not-a-secret")
    descriptor = os.open(tmp_path / "inherited", os.O_CREAT | os.O_RDWR, 0o600)
    os.set_inheritable(descriptor, True)
    code = f"""import os,sys,resource
assert set(os.environ) <= {set(conversion.CHILD_ENV)!r} | ({{'__CF_USER_TEXT_ENCODING'}} if sys.platform == 'darwin' else set())
assert sys.stdin.read() == ''
assert resource.getrlimit(resource.RLIMIT_NOFILE) == (64,64)
assert resource.getrlimit(resource.RLIMIT_FSIZE) == ({conversion.MAX_GLB},{conversion.MAX_GLB})
assert resource.getrlimit(resource.RLIMIT_CPU) == (5,6)
assert resource.getrlimit(resource.RLIMIT_CORE) == (0,0)
try:
 os.fstat({descriptor})
except OSError:
 pass
else:
 raise AssertionError('inherited descriptor')
print('STAGE converting',flush=True)
print('STAGE thumbnail',flush=True)
"""
    stages = []
    async def on_stage(stage):
        stages.append(stage)
    try:
        asyncio.run(conversion._run([sys.executable, "-I", "-S", "-c", code], work, 5, on_stage))
    finally:
        os.close(descriptor)
    assert stages == ["converting", "thumbnail"]


@pytest.mark.parametrize("code,expected", [("print('private-model-name')", "conversion_failed"),
    ("print('STAGE thumbnail')", "conversion_failed"), ("print('STAGE converting'); print('STAGE converting')", "conversion_failed"),
    ("import sys; sys.stderr.write('x'*20000); sys.stderr.flush()", "resource_limit"),
    ("print('ERROR invalid_file'); raise SystemExit(1)", "invalid_file"),
    ("raise SystemExit(3)", "dependency_unavailable"), ("print('STAGE converting'); raise SystemExit(3)", "conversion_failed"),
    ("import os,signal; os.kill(os.getpid(),signal.SIGXCPU)", "resource_limit")])
def test_supervisor_only_accepts_safe_bounded_stage_protocol(work, code, expected):
    assert_code(expected, asyncio.run, conversion._run([sys.executable, "-I", "-S", "-c", code], work, 5, None))


def descendant_command(work):
    child = "import signal,time; signal.signal(signal.SIGTERM,signal.SIG_IGN); time.sleep(30)"
    program = f"import subprocess,sys,pathlib,time; p=subprocess.Popen([sys.executable,'-I','-S','-c',{child!r}]); pathlib.Path({str(work / 'descendant.pid')!r}).write_text(str(p.pid)); print('STAGE converting',flush=True); time.sleep(30)"
    return [sys.executable, "-I", "-S", "-c", program]


def assert_descendant_stopped(work):
    pid = int((work / "descendant.pid").read_text())
    result = subprocess.run(["/bin/ps", "-o", "stat=", "-p", str(pid)], capture_output=True, text=True, timeout=5)
    status = result.stdout.strip()
    if status and not status.startswith("Z"):
        os.kill(pid, signal.SIGKILL)
        pytest.fail("The descendant survived process-group termination")


def test_wall_timeout_kills_entire_process_group(work):
    assert_code("resource_limit", asyncio.run, conversion._run(descendant_command(work), work, 1, None))
    assert_descendant_stopped(work)


def test_cancellation_kills_entire_process_group(work):
    async def scenario():
        ready = asyncio.Event()
        async def on_stage(_):
            ready.set()
        task = asyncio.create_task(conversion._run(descendant_command(work), work, 10, on_stage))
        await asyncio.wait_for(ready.wait(), 5)
        task.cancel()
        with pytest.raises(asyncio.CancelledError):
            await task
    asyncio.run(scenario())
    assert_descendant_stopped(work)


def test_cancellation_during_spawn_still_reaps_process(work, monkeypatch):
    original = conversion.asyncio.create_subprocess_exec
    processes = []
    async def scenario():
        created, release = asyncio.Event(), asyncio.Event()
        async def delayed(*args, **kwargs):
            process = await original(*args, **kwargs)
            processes.append(process)
            created.set()
            await release.wait()
            return process
        monkeypatch.setattr(conversion.asyncio, "create_subprocess_exec", delayed)
        task = asyncio.create_task(conversion._run([sys.executable, "-I", "-S", "-c", "import time; time.sleep(30)"], work, 10, None))
        await asyncio.wait_for(created.wait(), 5)
        task.cancel()
        release.set()
        with pytest.raises(asyncio.CancelledError):
            await task
    asyncio.run(scenario())
    assert len(processes) == 1 and processes[0].returncode == -signal.SIGKILL


def test_callback_failure_kills_group_and_propagates_to_caller(work):
    async def on_stage(_):
        raise RuntimeError("fixture callback failure")
    with pytest.raises(RuntimeError, match="fixture callback failure"):
        asyncio.run(conversion._run(descendant_command(work), work, 5, on_stage))
    assert_descendant_stopped(work)


def native_sandbox_available():
    sandbox = Path("/usr/bin/bwrap") if sys.platform == "linux" else Path("/usr/bin/sandbox-exec")
    return sys.platform in ("linux", "darwin") and sandbox.exists() and NODE.exists() and (ROOT / "node_modules").exists()


@pytest.mark.skipif(not native_sandbox_available(), reason="Native sandbox, Node 24, and npm ci required; no unsafe fallback")
def test_real_fixture_through_native_sandbox(work):
    stages = []
    async def on_stage(stage):
        stages.append(stage)
    result = asyncio.run(convert_step(work, on_stage))
    assert result == {"tri_count": 12, "part_count": 1, "bbox": [10, 20, 30]}
    assert stages == ["converting", "thumbnail"]
    assert (work / "source-0.step").read_bytes() == FIXTURE
    assert (work / "thumbnail.png").stat().st_size > 1000


@pytest.mark.skipif(not native_sandbox_available(), reason="Native isolation test unavailable on this host")
def test_native_sandbox_denies_outside_read_write_network_and_source_mutation(work, tmp_path, monkeypatch):
    outside = tmp_path / "outside-fixture.txt"
    outside.write_text("public isolation sentinel, not a secret")
    monkeypatch.setenv("SUPABASE_SERVICE_ROLE_KEY", "fixture-not-real")
    with socket.socket() as listener:
        listener.bind(("127.0.0.1", 0))
        listener.listen(1)
        port = listener.getsockname()[1]
        args = conversion._sandbox_command(ROOT.resolve(), NODE, work, [source()])
        script_index = args.index(conversion.NODE_FLAGS[0]) + len(conversion.NODE_FLAGS)
        child_work = "/work" if sys.platform == "linux" else str(work)
        program = f"""const fs = require('node:fs'), net = require('node:net');
const deny = fn => {{ try {{ fn(); }} catch(e) {{ if(['EPERM','EACCES','ENOENT','EROFS'].includes(e.code)) return; throw e; }} throw Error('sandbox allowed access'); }};
(async()=>{{
process.stdout.write('STAGE converting\\n');
if(process.env.SUPABASE_SERVICE_ROLE_KEY !== undefined) throw Error('environment leak');
deny(()=>fs.readFileSync({json.dumps(str(outside))}));
deny(()=>fs.writeFileSync({json.dumps(str(tmp_path / 'outside-write'))},'x'));
deny(()=>fs.openSync({json.dumps(child_work + '/source-0.step')},'r+'));
fs.writeFileSync({json.dumps(child_work + '/probe.tmp')},'allowed');
await new Promise((resolve,reject)=>{{const s=net.createConnection({{host:'127.0.0.1',port:{port}}}); s.once('error',()=>{{s.destroy();resolve();}}); s.once('connect',()=>{{s.destroy();reject(Error('network allowed'));}}); s.setTimeout(1500,()=>{{s.destroy();reject(Error('network probe timed out'));}});}});
process.stdout.write('STAGE thumbnail\\n');
}})().catch(()=>{{process.stdout.write('ERROR conversion_failed\\n');process.exitCode=1;}});
"""
        asyncio.run(conversion._run([*args[:script_index], "-e", program], work, 10, None))
    assert outside.read_text() == "public isolation sentinel, not a secret"
    assert not (tmp_path / "outside-write").exists()
    assert (work / "probe.tmp").read_text() == "allowed"
    assert (work / "source-0.step").read_bytes() == FIXTURE


def test_error_never_exposes_arbitrary_internal_text():
    error = ConversionError("https://example.test/?secret=not-real")
    assert error.code == str(error) == "conversion_failed"
    assert error.retryable is False

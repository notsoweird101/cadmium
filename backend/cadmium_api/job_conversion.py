"""Local, fail-closed STEP conversion; no provider, broker, HTTP, or database imports."""

from __future__ import annotations

import asyncio
import hashlib
import json
import math
import os
from pathlib import Path
import re
import resource
import signal
import stat
import struct
import sys
from typing import Awaitable, Callable
import zlib

MAX_INPUT = MAX_GLB = 100 * 1024 * 1024
MAX_PNG = 2 * 1024 * 1024
MAX_MANIFEST = 64 * 1024
MAX_LOG = 16 * 1024
MAX_TRIANGLES = 1_000_000
MAX_PARTS = 10_000
MAX_NODES = 30_033
THUMBNAIL_SIZE = 384
OUTPUTS = {"model.glb", "thumbnail.png", "result.json"}
CODES = {"invalid_file", "conversion_failed", "resource_limit", "dependency_unavailable"}
DEFAULT_ROOT = Path(__file__).resolve().parents[1] / "converter"
NODE_FLAGS = ["--max-old-space-size=512", "--wasm-max-mem-pages=16384"]
CHILD_ENV = {"PATH": "/usr/bin:/bin", "LANG": "C", "LC_ALL": "C", "TZ": "UTC", "HOME": "/nonexistent", "TMPDIR": "/tmp"}


class ConversionError(Exception):
    def __init__(self, code: str, retryable: bool = False) -> None:
        self.code = code if code in CODES else "conversion_failed"
        self.retryable = bool(retryable)
        super().__init__(self.code)


def _check(condition: bool, code: str = "invalid_file") -> None:
    if not condition:
        raise ConversionError(code)


def _integer(value: object, minimum: int, maximum: int) -> bool:
    return type(value) is int and minimum <= value <= maximum


def _vector(value: object, limit: float) -> bool:
    return isinstance(value, list) and len(value) == 3 and all(
        type(number) in (int, float) and math.isfinite(number) and abs(number) <= limit for number in value
    )


def _pairs(pairs: list[tuple[str, object]]) -> dict:
    result: dict = {}
    for key, value in pairs:
        _check(key not in result)
        result[key] = value
    return result


def _json(data: bytes) -> object:
    def reject_constant(_: str) -> None:
        raise ConversionError("invalid_file")
    return json.loads(data, object_pairs_hook=_pairs, parse_constant=reject_constant)


def _read_regular(filename: Path, maximum: int, expected: int | None = None) -> bytes:
    descriptor = os.open(filename, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK)
    with os.fdopen(descriptor, "rb") as stream:
        info = os.fstat(stream.fileno())
        _check(stat.S_ISREG(info.st_mode) and info.st_nlink == 1 and info.st_size > 0)
        _check(info.st_size <= maximum, "resource_limit")
        _check(expected is None or expected == info.st_size)
        data = stream.read(info.st_size + 1)
        _check(len(data) == info.st_size and os.fstat(stream.fileno()).st_size == info.st_size)
        return data


def _manifest(value: object) -> list[dict]:
    _check(isinstance(value, dict) and set(value) == {"sources"})
    sources = value["sources"]
    _check(isinstance(sources, list) and 1 <= len(sources) <= 32)
    total = 0
    for index, source in enumerate(sources):
        _check(isinstance(source, dict) and set(source) == {"file", "name", "format", "size", "unit", "translation", "rotation"})
        _check(source["file"] in (f"source-{index}.step", f"source-{index}.stp"))
        name = source["name"]
        _check(isinstance(name, str) and len(name.encode("utf-16-le")) // 2 <= 180
               and not re.search(r"[\x00-\x1f\x7f/\\:]", name) and re.search(r"\.(step|stp)$", name, re.I) is not None)
        _check(source["format"] in ("STEP", "STP") and source["unit"] == "mm")
        _check(_integer(source["size"], 1, MAX_INPUT))
        _check(_vector(source["translation"], 1e6) and _vector(source["rotation"], 36000))
        total += source["size"]
    _check(total <= MAX_INPUT, "resource_limit")
    return sources


def _inputs(workdir: Path) -> tuple[Path, list[dict], dict[str, str]]:
    _check(workdir.is_absolute() and not workdir.is_symlink())
    work = workdir.resolve(strict=True)
    info = work.stat()
    _check(stat.S_ISDIR(info.st_mode) and info.st_uid == os.geteuid() and info.st_mode & 0o077 == 0)
    manifest = _read_regular(work / "manifest.json", MAX_MANIFEST)
    sources = _manifest(_json(manifest))
    _check({entry.name for entry in work.iterdir()} == {"manifest.json", *(source["file"] for source in sources)})
    hashes = {"manifest.json": hashlib.sha256(manifest).hexdigest()}
    for source in sources:
        data = _read_regular(work / source["file"], MAX_INPUT, source["size"])
        _check(data[:65536].decode("utf-8", errors="replace").lstrip("\ufeff \t\r\n").startswith("ISO-10303-21;"))
        hashes[source["file"]] = hashlib.sha256(data).hexdigest()
    return work, sources, hashes


def _executable(filename: Path) -> Path:
    _check(filename.is_absolute(), "dependency_unavailable")
    resolved = filename.resolve(strict=True)
    info = resolved.stat()
    _check(stat.S_ISREG(info.st_mode) and info.st_uid in (0, os.geteuid())
           and info.st_mode & 0o022 == 0 and os.access(resolved, os.X_OK), "dependency_unavailable")
    return resolved


def _settings(work: Path) -> tuple[Path, Path, int]:
    root_path = Path(os.environ.get("CADMIUM_CONVERTER_ROOT", str(DEFAULT_ROOT)))
    _check(root_path.is_absolute() and not root_path.is_symlink(), "dependency_unavailable")
    root = root_path.resolve(strict=True)
    _check(root.is_dir() and root != Path("/") and not root.is_relative_to(work) and not work.is_relative_to(root), "dependency_unavailable")
    for name in ("convert.mjs", "geometry.mjs", "thumbnail.mjs", "limits.mjs", "package.json", "package-lock.json", "node_modules"):
        target = root / name
        _check(target.exists() and not target.is_symlink(), "dependency_unavailable")
    node_path = Path(os.environ.get("CADMIUM_CONVERTER_NODE", "/usr/local/bin/node"))
    _check(node_path.name == "node", "dependency_unavailable")
    node = _executable(node_path)
    timeout_string = os.environ.get("CADMIUM_CONVERTER_TIMEOUT_SECONDS", "180")
    _check(len(timeout_string) <= 3 and timeout_string.isascii() and timeout_string.isdecimal(), "dependency_unavailable")
    timeout = int(timeout_string)
    _check(1 <= timeout <= 300, "dependency_unavailable")
    return root, node, timeout


def _mac_profile(root: Path, node: Path, work: Path, inputs: list[str]) -> str:
    quote = lambda value: json.dumps(str(value), ensure_ascii=True)
    readonly = [f'(subpath {quote(value)})' for value in ("/System/Library", "/usr/lib", root, work)]
    readonly += [f'(literal {quote(value)})' for value in (node, "/dev/null", "/dev/urandom", "/dev/random")]
    ancestors = {ancestor for value in (root, node, work) for ancestor in value.parents}
    metadata = " ".join(f'(literal {quote(value)})' for value in sorted(ancestors))
    protected = " ".join(f'(literal {quote(work / name)})' for name in inputs)
    return "\n".join([
        "(version 1)", "(deny default)", "(deny network*)", '(allow sysctl-read (sysctl-name-prefix "hw.") (sysctl-name "kern.osrelease") (sysctl-name "kern.ostype") (sysctl-name "kern.osversion") (sysctl-name "kern.osproductversion") (sysctl-name "kern.version") (sysctl-name "kern.osvariant_status") (sysctl-name "kern.maxfilesperproc") (sysctl-name "kern.usrstack64") (sysctl-name "kern.argmax") (sysctl-name "sysctl.proc_cputype") (sysctl-name "kern.hostname") (sysctl-name "machdep.cpu.brand_string") (sysctl-name "kern.iossupportversion"))',
        f'(allow process-exec (literal {quote(node)}))',
        f'(allow file-read* {" ".join(readonly)})', f'(allow file-read-metadata {metadata})',
        f'(allow file-write* (subpath {quote(work)}))', f'(deny file-write* {protected})',
        '(allow file-write-data (literal "/dev/null"))', '(allow file-read-data (literal "/"))',
    ])


def _sandbox_command(root: Path, node: Path, work: Path, sources: list[dict]) -> list[str]:
    inputs = ["manifest.json", *(source["file"] for source in sources)]
    if sys.platform == "linux":
        bwrap = _executable(Path("/usr/bin/bwrap"))
        args = [str(bwrap), "--die-with-parent", "--unshare-user", "--unshare-ipc", "--unshare-pid",
                "--unshare-net", "--unshare-uts", "--unshare-cgroup", "--disable-userns", "--cap-drop", "ALL", "--clearenv"]
        for key, value in CHILD_ENV.items():
            args += ["--setenv", key, value]
        for library in ("/usr/lib", "/usr/lib64", "/lib", "/lib64", "/etc/ld.so.cache"):
            if Path(library).exists():
                args += ["--ro-bind", library, library]
        args += ["--ro-bind", str(node), "/runtime/node", "--ro-bind", str(root), "/converter",
                 "--dev", "/dev", "--proc", "/proc", "--remount-ro", "/proc", "--tmpfs", "/tmp", "--bind", str(work), "/work"]
        for name in inputs:
            args += ["--ro-bind", str(work / name), f"/work/{name}"]
        return [*args, "--chdir", "/work", "--", "/runtime/node", *NODE_FLAGS, "/converter/convert.mjs", "/work/manifest.json", "/work"]
    if sys.platform == "darwin":
        sandbox = _executable(Path("/usr/bin/sandbox-exec"))
        return [str(sandbox), "-p", _mac_profile(root, node, work, inputs), str(node), *NODE_FLAGS,
                str(root / "convert.mjs"), str(work / "manifest.json"), str(work)]
    raise ConversionError("dependency_unavailable")


def _limit_exec() -> None:
    try:
        _check(len(sys.argv) > 4 and sys.argv[1] == "--limit-exec", "dependency_unavailable")
        cpu = int(sys.argv[2])
        _check(1 <= cpu <= 300 and Path(sys.argv[3]).is_absolute(), "dependency_unavailable")
        resource.setrlimit(resource.RLIMIT_CPU, (cpu, cpu + 1))
        resource.setrlimit(resource.RLIMIT_FSIZE, (MAX_GLB, MAX_GLB))
        resource.setrlimit(resource.RLIMIT_NOFILE, (64, 64))
        resource.setrlimit(resource.RLIMIT_CORE, (0, 0))
        os.umask(0o077)
        os.execv(sys.argv[3], sys.argv[3:])
    except Exception:
        os.write(1, b"ERROR dependency_unavailable\n")
        os._exit(1)


async def _kill_group(process: asyncio.subprocess.Process) -> None:
    try:
        os.killpg(process.pid, signal.SIGKILL)
    except ProcessLookupError:
        pass
    await process.wait()


async def _run(command: list[str], work: Path, timeout: int, on_stage: Callable[[str], Awaitable[None]] | None) -> None:
    bootstrap = [sys.executable, "-I", "-S", str(Path(__file__).resolve()), "--limit-exec", str(math.ceil(timeout)), *command]
    spawning = asyncio.create_task(asyncio.create_subprocess_exec(*bootstrap, cwd=work, env=dict(CHILD_ENV), stdin=asyncio.subprocess.DEVNULL,
        stdout=asyncio.subprocess.PIPE, stderr=asyncio.subprocess.PIPE, close_fds=True, start_new_session=True, limit=4096))
    try:
        process = await asyncio.shield(spawning)
    except asyncio.CancelledError:
        await asyncio.shield(_kill_group(await spawning))
        raise
    except OSError:
        raise ConversionError("dependency_unavailable") from None
    state: dict = {"stages": [], "error": None, "oom": False}

    async def drain(reader: asyncio.StreamReader, stdout: bool) -> None:
        total = 0
        pending = b""
        while chunk := await reader.read(1024):
            total += len(chunk)
            _check(total <= MAX_LOG, "resource_limit")
            if not stdout:
                pending = (pending + chunk)[-2048:]
                state["oom"] |= b"heap out of memory" in pending.lower() or b"allocation failed" in pending.lower()
                continue
            pending += chunk
            while b"\n" in pending:
                line, pending = pending.split(b"\n", 1)
                _check(state["error"] is None, "conversion_failed")
                if line in (b"STAGE converting", b"STAGE thumbnail"):
                    name = line[6:].decode("ascii")
                    _check(state["stages"] == ([] if name == "converting" else ["converting"]), "conversion_failed")
                    state["stages"].append(name)
                    if on_stage is not None:
                        await on_stage(name)
                elif line.startswith(b"ERROR ") and line[6:].decode("ascii", errors="replace") in CODES:
                    state["error"] = line[6:].decode("ascii")
                else:
                    raise ConversionError("conversion_failed")
            _check(len(pending) <= 128, "conversion_failed")
        if stdout:
            _check(not pending, "conversion_failed")

    tasks = [asyncio.create_task(drain(process.stdout, True)), asyncio.create_task(drain(process.stderr, False)), asyncio.create_task(process.wait())]
    try:
        async with asyncio.timeout(timeout):
            await asyncio.gather(*tasks)
        if state["error"]:
            raise ConversionError(state["error"])
        limit_signals = (signal.SIGKILL, signal.SIGXCPU, signal.SIGXFSZ, signal.SIGABRT)
        if state["oom"] or process.returncode in {code for sig in limit_signals for code in (-sig, 128 + sig)}:
            raise ConversionError("resource_limit")
        _check(process.returncode == 0, "conversion_failed" if state["stages"] else "dependency_unavailable")
        _check(state["stages"] == ["converting", "thumbnail"], "conversion_failed")
    except TimeoutError:
        raise ConversionError("resource_limit") from None
    finally:
        await asyncio.shield(_kill_group(process))
        for task in tasks:
            task.cancel()
        await asyncio.gather(*tasks, return_exceptions=True)


def _metadata(value: object) -> dict:
    _check(isinstance(value, dict) and set(value) == {"tri_count", "part_count", "bbox"})
    _check(_integer(value["tri_count"], 1, MAX_TRIANGLES) and _integer(value["part_count"], 1, MAX_PARTS))
    _check(_vector(value["bbox"], 2e9) and all(number >= 0 for number in value["bbox"]) and any(value["bbox"]))
    return value


def _finite_tree(value: object, depth: int = 0) -> None:
    _check(depth <= 32)
    if isinstance(value, dict):
        _check("uri" not in value)
        for child in value.values():
            _finite_tree(child, depth + 1)
    elif isinstance(value, list):
        for child in value:
            _finite_tree(child, depth + 1)
    elif type(value) in (int, float):
        _check(math.isfinite(value) and abs(value) <= 1e12)


def _validate_glb(data: bytes, metadata: dict) -> None:
    _check(len(data) >= 28 and data[:4] == b"glTF")
    version, length, json_length, kind = struct.unpack_from("<4I", data, 4)
    _check(version == 2 and length == len(data) and kind == 0x4E4F534A and 0 < json_length <= 8 * 1024 * 1024 and json_length % 4 == 0)
    end_json = 20 + json_length
    _check(end_json + 8 <= len(data))
    binary_length, binary_kind = struct.unpack_from("<2I", data, end_json)
    _check(binary_kind == 0x004E4942 and binary_length % 4 == 0 and end_json + 8 + binary_length == len(data))
    model = _json(data[20:end_json])
    _check(isinstance(model, dict) and model.get("asset", {}).get("version") == "2.0")
    _finite_tree(model)
    _check(model.get("extensionsRequired") == ["EXT_meshopt_compression"] and model.get("extensionsUsed") == ["EXT_meshopt_compression"])
    _check(not any(model.get(key) for key in ("images", "textures", "animations", "skins", "cameras")))
    buffers, views, accessors = model.get("buffers"), model.get("bufferViews"), model.get("accessors")
    _check(isinstance(buffers, list) and 1 <= len(buffers) <= 2 and buffers[0].get("byteLength", -1) <= binary_length)
    _check(all(isinstance(buffer, dict) and _integer(buffer.get("byteLength"), 1, MAX_GLB) for buffer in buffers))
    _check(0 <= binary_length - buffers[0]["byteLength"] <= 3)
    _check(isinstance(views, list) and 1 <= len(views) <= MAX_PARTS * 3)
    _check(sum(view.get("byteLength", MAX_GLB + 1) for view in views) <= MAX_GLB, "resource_limit")
    for view in views:
        _check(_integer(view.get("buffer"), 0, len(buffers) - 1) and _integer(view.get("byteLength"), 1, MAX_GLB))
        _check(_integer(view.get("byteOffset", 0), 0, MAX_GLB)
               and view.get("byteOffset", 0) + view["byteLength"] <= buffers[view["buffer"]]["byteLength"])
        compressed = view.get("extensions", {}).get("EXT_meshopt_compression", {})
        _check(compressed.get("buffer") == 0 and _integer(compressed.get("byteOffset", 0), 0, binary_length)
               and _integer(compressed.get("byteLength"), 1, binary_length))
        _check(compressed.get("byteOffset", 0) + compressed["byteLength"] <= binary_length)
        _check(_integer(compressed.get("count"), 1, MAX_TRIANGLES * 3) and _integer(compressed.get("byteStride"), 1, 256))
        _check(compressed["count"] * compressed["byteStride"] == view["byteLength"])
        _check(compressed.get("mode") in ("ATTRIBUTES", "TRIANGLES") and compressed.get("filter", "NONE") == "NONE")
    _check(isinstance(accessors, list) and 1 <= len(accessors) <= MAX_PARTS * 3)
    for accessor in accessors:
        _check(_integer(accessor.get("bufferView"), 0, len(views) - 1) and _integer(accessor.get("count"), 1, MAX_TRIANGLES * 3))
        _check(accessor.get("type") in ("SCALAR", "VEC3") and accessor.get("componentType") in (5125, 5126) and "sparse" not in accessor)
        view = views[accessor["bufferView"]]
        packed = 4 if accessor["type"] == "SCALAR" else 12
        stride = view.get("byteStride", packed)
        _check(_integer(stride, packed, 256) and _integer(accessor.get("byteOffset", 0), 0, MAX_GLB))
        _check(accessor.get("byteOffset", 0) + (accessor["count"] - 1) * stride + packed <= view["byteLength"])
    meshes, nodes, scenes = model.get("meshes"), model.get("nodes"), model.get("scenes")
    _check(isinstance(meshes, list) and 1 <= len(meshes) <= MAX_PARTS)
    _check(isinstance(nodes, list) and 1 <= len(nodes) <= MAX_NODES)
    _check(isinstance(scenes, list) and len(scenes) == 1 and model.get("scene") == 0)
    triangles_by_mesh = []
    for mesh in meshes:
        primitives = mesh.get("primitives")
        _check(isinstance(primitives, list) and len(primitives) == 1)
        primitive = primitives[0]
        _check(primitive.get("mode", 4) == 4 and _integer(primitive.get("indices"), 0, len(accessors) - 1))
        indices = accessors[primitive["indices"]]
        _check(indices["type"] == "SCALAR" and indices["componentType"] == 5125 and indices["count"] % 3 == 0)
        attributes = primitive.get("attributes", {})
        _check(set(attributes) == {"POSITION", "NORMAL"})
        for index in attributes.values():
            _check(_integer(index, 0, len(accessors) - 1) and accessors[index]["type"] == "VEC3" and accessors[index]["componentType"] == 5126)
        _check(accessors[attributes["POSITION"]]["count"] == accessors[attributes["NORMAL"]]["count"])
        triangles_by_mesh.append(indices["count"] // 3)
    seen: set[int] = set()
    stack = [(index, 0) for index in scenes[0].get("nodes", [])]
    triangles = parts = 0
    while stack:
        index, depth = stack.pop()
        _check(_integer(index, 0, len(nodes) - 1) and index not in seen and depth <= 68)
        seen.add(index)
        node = nodes[index]
        if "mesh" in node:
            _check(_integer(node["mesh"], 0, len(meshes) - 1))
            triangles += triangles_by_mesh[node["mesh"]]
            parts += 1
        children = node.get("children", [])
        _check(isinstance(children, list) and len(children) <= MAX_NODES)
        stack.extend((child, depth + 1) for child in children)
        _check(len(stack) <= MAX_NODES)
    _check(len(seen) == len(nodes) and triangles == metadata["tri_count"] and parts == metadata["part_count"])


def _validate_png(data: bytes) -> None:
    _check(data.startswith(b"\x89PNG\r\n\x1a\n"))
    offset, tags, image = 8, [], bytearray()
    while offset < len(data):
        _check(offset + 12 <= len(data))
        length = struct.unpack_from(">I", data, offset)[0]
        tag = data[offset + 4:offset + 8]
        _check(offset + 12 + length <= len(data))
        body = data[offset + 8:offset + 8 + length]
        checksum = struct.unpack_from(">I", data, offset + 8 + length)[0]
        _check(zlib.crc32(tag + body) == checksum)
        tags.append(tag)
        if tag == b"IHDR":
            _check(body == struct.pack(">IIBBBBB", THUMBNAIL_SIZE, THUMBNAIL_SIZE, 8, 6, 0, 0, 0))
        elif tag == b"IDAT":
            image.extend(body)
        else:
            _check(tag == b"IEND" and length == 0)
        offset += 12 + length
    _check(tags == [b"IHDR", b"IDAT", b"IEND"])
    expected = THUMBNAIL_SIZE * (THUMBNAIL_SIZE * 4 + 1)
    decoder = zlib.decompressobj()
    pixels = decoder.decompress(image, expected + 1)
    _check(len(pixels) == expected and decoder.eof and not decoder.unused_data and not decoder.unconsumed_tail)
    _check(all(pixels[row * (THUMBNAIL_SIZE * 4 + 1)] == 0 for row in range(THUMBNAIL_SIZE)))


def _outputs(work: Path, sources: list[dict], hashes: dict[str, str]) -> dict:
    _check({entry.name for entry in work.iterdir()} == set(hashes) | OUTPUTS)
    for name, digest in hashes.items():
        _check(hashlib.sha256(_read_regular(work / name, MAX_MANIFEST if name == "manifest.json" else MAX_INPUT)).hexdigest() == digest)
    metadata = _metadata(_json(_read_regular(work / "result.json", 4096)))
    _validate_glb(_read_regular(work / "model.glb", MAX_GLB), metadata)
    _validate_png(_read_regular(work / "thumbnail.png", MAX_PNG))
    return metadata


async def convert_step(workdir: Path, on_stage: Callable[[str], Awaitable[None]] | None = None) -> dict:
    try:
        work, sources, hashes = await asyncio.to_thread(_inputs, workdir)
    except ConversionError:
        raise
    except (OSError, ValueError, TypeError, OverflowError, RecursionError):
        raise ConversionError("invalid_file") from None
    try:
        root, node, timeout = _settings(work)
        command = _sandbox_command(root, node, work, sources)
    except OSError:
        raise ConversionError("dependency_unavailable") from None
    await _run(command, work, timeout, on_stage)
    try:
        return await asyncio.to_thread(_outputs, work, sources, hashes)
    except ConversionError as error:
        raise ConversionError("resource_limit" if error.code == "resource_limit" else "conversion_failed") from None
    except (OSError, ValueError, TypeError, KeyError, IndexError, AttributeError, OverflowError, RecursionError, struct.error, zlib.error):
        raise ConversionError("conversion_failed") from None


if __name__ == "__main__":
    _limit_exec()

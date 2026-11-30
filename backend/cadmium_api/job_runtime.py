"""Business work behind Celery: bounded files, live authorization, fenced SQL commits."""

import asyncio
from contextlib import asynccontextmanager
from datetime import datetime, timezone
from http.cookiejar import CookieJar, DefaultCookiePolicy
import json
import logging
import os
from pathlib import Path
import re
import shutil
import stat
import tempfile
import time
import zipfile

import anyio
import httpx

from .config import Settings
from .deps import Context, is_uuid
from .errors import ApiError, ProviderError
from .job_conversion import ConversionError, convert_step
from .provider import Provider, owned_path
from .validation import validate_signature

LOG = logging.getLogger(__name__)
MAX_BYTES = 100 * 1024 * 1024
CHUNK = 65536
WORK_SECONDS = 600


class StaleJob(Exception):
    """Cancellation/lease loss: do not publish or override the current owner."""


class JobFailure(Exception):
    def __init__(self, code: str, retryable: bool = False):
        self.code, self.retryable = code, retryable
        super().__init__(code)


@asynccontextmanager
async def worker_context():
    settings = Settings.from_env()
    if not settings.jobs_enabled or not settings.configured or not settings.supabase_service_role_key:
        raise RuntimeError("Enable jobs and configure the worker's Supabase credentials explicitly.")
    for name in ("httpx", "httpcore"):
        logging.getLogger(name).setLevel(logging.WARNING)
    async with httpx.AsyncClient(timeout=httpx.Timeout(20, connect=5),
                                 limits=httpx.Limits(max_connections=8, max_keepalive_connections=4),
                                 trust_env=False, follow_redirects=False,
                                 cookies=CookieJar(policy=DefaultCookiePolicy(allowed_domains=()))) as http:
        yield Context(settings, http)


def temporary_root() -> Path:
    root = Path(os.environ.get("CADMIUM_JOB_TMPDIR", str(Path(tempfile.gettempdir()) / "cadmium-jobs")))
    if not root.is_absolute() or root.is_symlink():
        raise JobFailure("resource_limit")
    root.mkdir(mode=0o700, parents=False, exist_ok=True)
    info = root.stat()
    if not stat.S_ISDIR(info.st_mode) or info.st_uid != os.geteuid() or info.st_mode & 0o077:
        raise JobFailure("resource_limit")
    return root.resolve()


async def reap_local_files(admin: Provider, root: Path) -> None:
    # Only this worker's named, private directories, older than the hard task limit.
    for entry in list(root.iterdir())[:200]:
        match = re.fullmatch(r"job-([a-f0-9-]{36})-([a-f0-9-]{36})-[a-z0-9_]+", entry.name)
        if not match or not all(is_uuid(value) for value in match.groups()) or entry.is_symlink():
            continue
        info = entry.stat()
        if not stat.S_ISDIR(info.st_mode) or info.st_uid != os.geteuid() or time.time() - info.st_mtime < 1800:
            continue
        row = await admin.one("background_jobs", "status,lease_token,lease_expires_at", filters={"id": f"eq.{match[1]}"})
        if row and row["status"] == "running" and row["lease_token"] == match[2]:
            expiry = datetime.fromisoformat(row["lease_expires_at"].replace("Z", "+00:00"))
            if expiry > datetime.now(timezone.utc):
                continue
        await asyncio.to_thread(shutil.rmtree, entry)


async def stage(admin: Provider, job: dict, name: str) -> None:
    if not await admin.rpc("advance_background_job", {"p_job": job["id"], "p_lease": job["lease_token"], "p_stage": name}):
        raise StaleJob()


async def active_profile(admin: Provider, owner: str) -> None:
    profile = await admin.one("profiles", "id,deletion_requested_at", filters={"id": f"eq.{owner}"})
    if not profile or profile.get("deletion_requested_at"):
        raise JobFailure("permission_revoked")


async def authorized_revision(admin: Provider, job: dict) -> tuple[dict, dict]:
    await active_profile(admin, job["owner_id"])
    model = await admin.one("models", "id,owner_id,visibility,title", filters={"id": f"eq.{job['model_id']}"})
    if not model or (model["visibility"] == "private" and model["owner_id"] != job["owner_id"]):
        raise JobFailure("permission_revoked")
    await active_profile(admin, model["owner_id"])
    if await admin.rpc("users_blocked", {"a": job["owner_id"], "b": model["owner_id"]}):
        raise JobFailure("permission_revoked")
    revision = await admin.one("model_versions", filters={"id": f"eq.{job['version_id']}", "model_id": f"eq.{model['id']}"})
    if not revision:
        raise JobFailure("permission_revoked")
    return model, revision


async def copy_asset(admin: Provider, path: str, output, *, maximum: int, expected: int | None = None) -> int:
    # Mint each URL immediately before use, not one batch that expires during a ZIP.
    response = await admin.open_asset(await admin.storage_sign(path))
    size = 0
    try:
        async for chunk in response.aiter_bytes(CHUNK):
            size += len(chunk)
            if size > maximum or expected is not None and size > expected:
                raise JobFailure("resource_limit")
            output.write(chunk)
        if size == 0 or expected is not None and size != expected:
            raise JobFailure("invalid_file")
        return size
    finally:
        await asyncio.shield(response.aclose())


async def upload_artifact(admin: Provider, job: dict, path: str, file: Path, content_type: str) -> None:
    if file.is_symlink() or not file.is_file() or not 0 < file.stat().st_size <= MAX_BYTES:
        raise JobFailure("resource_limit")
    registered = await admin.rpc("register_job_artifact", {"p_job": job["id"], "p_lease": job["lease_token"], "p_path": path})
    if not registered:
        raise StaleJob()

    async def chunks():
        async with await anyio.open_file(file, "rb") as stream:
            while data := await stream.read(CHUNK):
                yield data

    # No overwrite: every lease owns a new immutable output key.
    await admin._request("POST", f"/storage/v1/object/{admin._object(path)}", content=chunks(), headers={
        "Content-Type": content_type, "Content-Length": str(file.stat().st_size), "x-upsert": "false",
    })


async def process_model(admin: Provider, job: dict, work: Path) -> None:
    await active_profile(admin, job["owner_id"])
    stored = job["input"]["sources"]
    if not isinstance(stored, list) or not 1 <= len(stored) <= 32:
        raise JobFailure("invalid_file")
    sources = []
    total = 0
    for index, source in enumerate(stored):
        fmt = source.get("format")
        size = source.get("size")
        expected_path = f"{job['owner_id']}/{job['reservation_id']}/sources/{index}.{str(fmt).lower()}"
        if fmt not in {"STEP", "STP"} or source.get("path") != expected_path or type(size) is not int or not 0 < size <= MAX_BYTES:
            raise JobFailure("invalid_file")
        total += size
        if total > MAX_BYTES:
            raise JobFailure("resource_limit")
        await stage(admin, job, "validating")
        filename = f"source-{index}.{fmt.lower()}"
        with (work / filename).open("xb") as stream:
            await copy_asset(admin, expected_path, stream, maximum=size, expected=size)
        with (work / filename).open("rb") as stream:
            validate_signature(fmt, stream.read(CHUNK), size)
        sources.append({"file": filename, "name": source["name"], "size": size, "format": fmt,
                        "unit": "mm", "translation": source["translation"], "rotation": source["rotation"]})
    # STEP embedded units are converted by OCCT. The placement/output convention is mm.
    (work / "manifest.json").write_text(json.dumps({"sources": sources}, allow_nan=False), encoding="utf-8")
    metadata = await convert_step(work, lambda name: stage(admin, job, name))
    await stage(admin, job, "publishing")
    prefix = f"{job['owner_id']}/{job['reservation_id']}/attempts/{job['lease_token']}"
    glb, thumbnail = f"{prefix}/model.glb", f"{prefix}/thumbnail.png"
    await upload_artifact(admin, job, glb, work / "model.glb", "model/gltf-binary")
    await stage(admin, job, "publishing")
    await upload_artifact(admin, job, thumbnail, work / "thumbnail.png", "image/png")
    # The RPC atomically commits initial/revision data, marks the job, and enqueues notification intent.
    await admin.rpc("finish_model_job", {"p_job": job["id"], "p_lease": job["lease_token"],
                                        "p_payload": {**metadata, "glb_path": glb, "thumbnail_path": thumbnail}})


def safe_filename(value: str) -> str:
    return (re.sub(r"[^a-zA-Z0-9_. -]", "_", value).strip(" .")[:140] or "model")


async def prepare_download(admin: Provider, job: dict, work: Path) -> None:
    model, revision = await authorized_revision(admin, job)
    fmt = job["input"]["format"]
    sources = revision.get("source_files") or []
    if fmt not in {"glb", "original"} or not isinstance(sources, list) or len(sources) > 32:
        raise JobFailure("invalid_file")
    title = safe_filename(model["title"])
    archive = fmt == "original" and len(sources) > 1
    if archive:
        await stage(admin, job, "packaging")
        file = work / "export.zip"
        total, manifest = 0, []
        with zipfile.ZipFile(file, "w", compression=zipfile.ZIP_STORED, allowZip64=True) as bundle:
            for index, source in enumerate(sources):
                if not owned_path(source.get("path"), model["owner_id"]):
                    raise JobFailure("invalid_file")
                await stage(admin, job, "packaging")
                name = f"{index + 1:02d}-{safe_filename(source.get('name') or 'source')}"
                with bundle.open(name, "w", force_zip64=True) as stream:
                    total += await copy_asset(admin, source["path"], stream, maximum=MAX_BYTES - total)
                manifest.append({key: source[key] for key in ("name", "format", "size", "unit", "translation", "rotation") if key in source} | {"archiveName": name})
            metadata = {"version": 1, "units": "mm", "rotationUnits": "degrees", "sources": manifest,
                        "coordinatePolicy": "Source coordinates preserved; XYZ rotation then translation; shared recenter for display only"}
            bundle.writestr("assembly-manifest.json", json.dumps(metadata, allow_nan=False))
        await stage(admin, job, "publishing")
        path = f"{job['owner_id']}/jobs/{job['id']}/{job['lease_token']}/export.zip"
        await upload_artifact(admin, job, path, file, "application/zip")
        filename = f"{title}-sources.zip"
    else:
        path = revision["glb_path"] if fmt == "glb" else revision["original_path"]
        if not owned_path(path, model["owner_id"]):
            raise JobFailure("invalid_file")
        await admin.storage_info(path)
        filename = title + "." + ("glb" if fmt == "glb" else re.sub(r"[^a-z0-9]", "", revision["original_format"].lower())[:12] or "bin")
        await stage(admin, job, "publishing")
    # SQL rechecks permission and pinned revision again after preparation.
    await admin.rpc("finish_download_job", {"p_job": job["id"], "p_lease": job["lease_token"],
                                           "p_result": {"path": path, "filename": filename, "archive": archive}})


def failure_category(error: Exception) -> tuple[str, bool]:
    if isinstance(error, (JobFailure, ConversionError)):
        return error.code, error.retryable
    if isinstance(error, ProviderError):
        if error.reason:
            code = {"reservation_unavailable": "revision_conflict", "invalid_request": "invalid_file",
                    "idempotency_conflict": "revision_conflict"}.get(error.reason, error.reason)
            return code, code == "dependency_unavailable"
        if error.status == 404:
            return "invalid_file", False
        return "dependency_unavailable", error.status in {408, 425, 429} or error.status >= 500
    if isinstance(error, ApiError):
        return "invalid_file", False
    if isinstance(error, (TimeoutError, httpx.HTTPError)):
        return "dependency_unavailable", True
    if isinstance(error, (OSError, MemoryError)):
        return "resource_limit", False
    return "internal_error", False


async def execute_job(ctx: Context, job_id: str, expected_kind: str) -> None:
    if not is_uuid(job_id) or expected_kind not in {"model", "download"}:
        return
    admin = ctx.admin
    before = await admin.one("background_jobs", "kind", filters={"id": f"eq.{job_id}"})
    if not before or before["kind"] != expected_kind:
        return
    job = await admin.rpc("claim_background_job", {"p_job": job_id})
    if not job:
        return
    try:
        async with asyncio.timeout(WORK_SECONDS):
            root = temporary_root()
            await reap_local_files(admin, root)
            with tempfile.TemporaryDirectory(prefix=f"job-{job_id}-{job['lease_token']}-", dir=root) as directory:
                work = Path(directory)
                if expected_kind == "model":
                    await process_model(admin, job, work)
                else:
                    await prepare_download(admin, job, work)
    except StaleJob:
        return
    except Exception as error:
        code, retryable = failure_category(error)
        LOG.warning("Background job attempt ended (code=%s, retryable=%s)", code, retryable)
        # A lost success response is safe: this fails only a still-running matching lease.
        await admin.rpc("fail_background_job", {"p_job": job_id, "p_lease": job["lease_token"],
                                              "p_code": code, "p_retryable": retryable})


async def clean_artifacts(admin: Provider) -> int:
    removed = 0
    for artifact in await admin.rpc("claim_job_cleanup", {"p_limit": 10}):
        path = artifact.get("path")
        if not is_uuid(artifact.get("id")) or not owned_path(path, artifact.get("owner_id", "")):
            raise JobFailure("invalid_file")
        await admin.storage_remove([path])
        if await admin.rpc("ack_job_cleanup", {"p_artifact": artifact["id"]}):
            removed += 1
    return removed

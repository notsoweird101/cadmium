"""Reserve immutable Storage keys, then validate and commit uploaded model metadata."""

import asyncio
import logging
from collections.abc import Awaitable
from datetime import datetime, timedelta, timezone
from typing import Annotated, TypeVar

import httpx
from fastapi import APIRouter, Depends, Request
from pydantic import ValidationError

from cadmium_api.deps import Context, is_uuid, json_body, require_user
from cadmium_api.errors import ApiError, ProviderError
from cadmium_api.provider import Provider
from cadmium_api.validation import MIB, FinalizeInput, file_size, validate_signature, validate_sources

router = APIRouter(tags=["uploads"])
_LOG = logging.getLogger(__name__)
_PREFIX_BYTES = 65_536
_FANOUT = 4
_RESERVATION_AGE = timedelta(hours=24)
T = TypeVar("T")


async def _bounded_batch(calls: list[Awaitable[T]]) -> list[T]:
    results = await asyncio.gather(*calls, return_exceptions=True)
    for result in results:
        if isinstance(result, BaseException):
            raise result
    return results


def _source_path(base: str, fmt: str, index: int | None) -> str:
    return f"{base}/original.{fmt.lower()}" if index is None else f"{base}/sources/{index}.{fmt.lower()}"


def _stored_sources(base: str, files: object, multi: bool) -> list[dict]:
    return [
        {**file, "path": _source_path(base, file["format"], i if multi else None)}
        for i, file in enumerate(validate_sources(files))
    ]


def _stamp(value: str) -> datetime:
    try:
        timestamp = datetime.fromisoformat(value.replace("Z", "+00:00"))
        if timestamp.tzinfo is not None:
            return timestamp
    except (TypeError, AttributeError, ValueError):
        pass
    raise ProviderError()


async def _storage_usage(ctx: Context) -> int:
    try:
        usage = int(await ctx.db.rpc("model_storage_usage"))
        if usage >= 0:
            return usage
    except (ProviderError, TypeError, ValueError):
        pass
    raise ApiError(503, "Cannot verify storage usage.")


async def reserve_upload(ctx: Context, body: dict) -> dict:
    assert ctx.user is not None
    user = ctx.user.id
    admin = ctx.admin
    multi = "files" in body
    background = body.get("processing") == "server"
    if body.get("processing") not in (None, "server"):
        raise ApiError(400, "Invalid processing mode.")
    if background and (not ctx.settings.jobs_enabled or not multi):
        raise ApiError(503, "Background processing is not available.")
    files = body["files"] if multi else [{"name": body.get("filename"), "size": body.get("size")}]
    sources = validate_sources(files)
    if background and any(source["format"] not in {"STEP", "STP"} for source in sources):
        raise ApiError(400, "Background conversion currently accepts STEP and STP originals only.")
    if background and any(":" in source["name"] or "\x7f" in source["name"]
                          or len(source["name"].encode("utf-16-le")) // 2 > 180 for source in sources):
        raise ApiError(400, "Use a STEP filename of at most 180 UTF-16 units without control characters or colons.")
    revision = None
    if model_id := body.get("revisionOf"):
        if not is_uuid(model_id):
            raise ApiError(400, "Invalid model revision.")
        model = await ctx.db.one("models", "id,version_number", filters={"id": f"eq.{model_id}", "owner_id": f"eq.{user}"})
        if not model:
            raise ApiError(400, "Only the owner can upload a revision.")
        revision = {
            "modelId": model["id"], "expected": model["version_number"],
            "label": (str(body.get("revisionLabel") or "").strip() or "New revision")[:80],
            "notes": str(body.get("revisionNotes") or "")[:2_000],
        }
    if await _storage_usage(ctx) + sum(source["size"] for source in sources) > ctx.settings.storage_limit_bytes:
        raise ApiError(400, "Storage limit reached. Remove unused models or contact the operator.")
    try:
        reservation = await ctx.db.rpc("reserve_upload")
    except ProviderError as exc:
        if exc.code == "P0001":
            raise ApiError(400, "Upload limit reached. Try again in an hour.") from None
        raise
    if not is_uuid(reservation):
        raise ProviderError()
    base = f"{user}/{reservation}"
    stored = [
        {**file, "path": _source_path(base, file["format"], i if multi else None)}
        for i, file in enumerate(sources)
    ]
    manifest = {"kind": "model", "sources": stored, "revision": revision}
    if background:
        manifest["processing"] = "server"
    await admin.update("upload_reservations", {"request_payload": manifest},
                       filters={"id": f"eq.{reservation}", "user_id": f"eq.{user}", "finalized": "eq.false"})
    paths = {"glb": f"{base}/model.glb", "thumbnail": f"{base}/thumbnail.png"}
    if background:
        paths = {}
    paths.update({f"source_{i}" if multi else "original": file["path"] for i, file in enumerate(stored)})
    uploads = {}
    items = list(paths.items())
    for i in range(0, len(items), _FANOUT):
        group = items[i:i + _FANOUT]
        tokens = await _bounded_batch([admin.storage_signed_upload(path) for _, path in group])
        uploads.update({key: {"path": path, "token": token} for (key, path), token in zip(group, tokens, strict=True)})
    return {"id": reservation, "uploads": uploads, "sources": stored}


async def resume_upload(ctx: Context, body: dict) -> dict:
    """Renew exact-key tokens, never reopen a queued or finalized input manifest."""
    if not ctx.settings.jobs_enabled:
        raise ApiError(503, "Background processing is not available.")
    assert ctx.user is not None
    reservation = body.get("id")
    if not is_uuid(reservation):
        raise ApiError(400, "Invalid upload request.")
    row = await ctx.admin.one("upload_reservations", "created_at,request_payload", filters={
        "id": f"eq.{reservation}", "user_id": f"eq.{ctx.user.id}", "finalized": "eq.false",
    })
    if not row or datetime.now(timezone.utc) - _stamp(row.get("created_at")) > _RESERVATION_AGE:
        raise ApiError(400, "This reservation is unavailable.")
    manifest = row.get("request_payload")
    if not isinstance(manifest, dict) or manifest.get("processing") != "server":
        raise ApiError(400, "This reservation is not a background upload.")
    queued = await ctx.admin.one("background_jobs", "id", filters={"reservation_id": f"eq.{reservation}"})
    if queued:
        raise ApiError(409, "This upload already has a job. Open Jobs to check its status.")
    sources, _ = _finalize_sources(f"{ctx.user.id}/{reservation}", manifest, {})
    uploads = {}
    for index, source in enumerate(sources):
        token = await ctx.admin.storage_signed_upload(source["path"])
        uploads[f"source_{index}"] = {"path": source["path"], "token": token}
    return {"id": reservation, "uploads": uploads, "sources": sources}


def _finalize_sources(base: str, manifest: object, body: dict) -> tuple[list[dict], dict | None]:
    if manifest is None:
        # Reservations made by older releases don't always have a manifest.
        return _stored_sources(base, [{"name": body.get("filename"), "size": body.get("size")}], False), None
    if not isinstance(manifest, dict) or manifest.get("kind") != "model":
        raise ApiError(400, "Wrong reservation type.")
    listed = manifest.get("sources")
    validated = validate_sources(listed)
    single = len(validated) == 1 and listed[0].get("path") == _source_path(base, validated[0]["format"], None)
    stored = _stored_sources(base, listed, not single)
    if any(expected["path"] != actual.get("path") for expected, actual in zip(stored, listed, strict=True)):
        raise ApiError(400, "Invalid upload manifest.")
    return stored, manifest.get("revision")


async def validate_stored_file(admin: Provider, path: str, fmt: str, expected_size: int | None = None) -> None:
    try:
        info = await admin.storage_info(path)
    except ProviderError as exc:
        if exc.status in {400, 404}:
            raise ApiError(400, "An uploaded source file is missing.") from None
        raise
    value = (info.get("metadata") or {}).get("size", info.get("size"))
    size = int(value) if isinstance(value, str) and value.isascii() and value.isdigit() and len(value) < 16 else value
    if fmt == "PNG":
        if type(size) is not int or not 0 < size <= 5 * MIB:
            raise ApiError(400, "Thumbnail must be a PNG of at most 5 MB.")
    else:
        file_size(size)
    if expected_size is not None and expected_size != size:
        raise ApiError(400, "Uploaded file size does not match its reservation.")
    header = bytearray()
    try:
        async with asyncio.timeout(15):
            url = await admin.storage_sign(path)
            response = await admin.open_asset(url, range_header=f"bytes=0-{_PREFIX_BYTES - 1}")
            try:
                # Ignore any extra data even if Storage does not honor the range.
                async for chunk in response.aiter_bytes(_PREFIX_BYTES):
                    header.extend(chunk[:_PREFIX_BYTES - len(header)])
                    if len(header) == _PREFIX_BYTES:
                        break
            finally:
                await response.aclose()
    except (TimeoutError, httpx.HTTPError, ProviderError):
        raise ApiError(503, "Could not validate uploaded bytes.") from None
    validate_signature(fmt, bytes(header), size)


async def finalize_upload(ctx: Context, body: dict) -> dict:
    assert ctx.user is not None
    if not is_uuid(body.get("id")):
        raise ApiError(400, "Invalid upload request.")
    try:
        details = FinalizeInput.model_validate(body)
    except ValidationError:
        raise ApiError(400, "Check the upload title (1–140 characters), visibility and model metadata.") from None
    user, upload_id = ctx.user.id, details.id.lower()
    admin = ctx.admin
    filters = {"id": f"eq.{upload_id}", "user_id": f"eq.{user}", "finalized": "eq.false"}
    reservation = await admin.one("upload_reservations", "created_at,request_payload", filters=filters)
    if not reservation:
        raise ApiError(400, "This upload reservation is invalid or already used.")
    if datetime.now(timezone.utc) - _stamp(reservation.get("created_at")) > _RESERVATION_AGE:
        raise ApiError(400, "This reservation expired. Prepare a new upload.")
    if (reservation.get("request_payload") or {}).get("processing") == "server":
        raise ApiError(409, "Submit this original to background processing instead of client finalization.")
    base = f"{user}/{upload_id}"
    sources, revision = _finalize_sources(base, reservation.get("request_payload"), body)
    glb, thumbnail = f"{base}/model.glb", f"{base}/thumbnail.png"
    files = [(file["path"], file["format"], file["size"]) for file in sources] + [(glb, "GLB", None), (thumbnail, "PNG", None)]
    for i in range(0, len(files), _FANOUT):
        await _bounded_batch([validate_stored_file(admin, *args) for args in files[i:i + _FANOUT]])
    if await _storage_usage(ctx) > ctx.settings.storage_limit_bytes:
        raise ApiError(400, "Storage limit exceeded, including pending files. Remove unused models or contact the operator.")
    payload = {
        "original_path": sources[0]["path"], "original_format": "ASSEMBLY" if len(sources) > 1 else sources[0]["format"],
        "source_files": sources, "glb_path": glb, "thumbnail_path": thumbnail, "file_size": sum(f["size"] for f in sources),
        "tri_count": details.tri_count, "part_count": details.part_count, "bbox": details.bbox,
    }
    if revision:
        try:
            version = await admin.rpc("commit_model_revision", {
                "p_model": revision["modelId"], "p_owner": user, "p_reservation": upload_id,
                "p_payload": payload, "p_label": revision["label"], "p_notes": revision["notes"], "p_expected": revision["expected"],
            })
        except ProviderError as exc:
            if exc.code == "P0001":
                raise ApiError(409, "Revision or reservation changed. Reload and prepare a new upload.") from None
            raise
        return {"id": revision["modelId"], "versionId": version}
    try:
        await admin.insert("models", {
            **payload, "id": upload_id, "owner_id": user, "title": details.title, "description": (details.description or "")[:5_000],
            "tags": [tag[:40] for tag in details.tags[:12]], "visibility": details.visibility,
        })
    except ProviderError as exc:
        if exc.code == "23505":
            raise ApiError(409, "This upload reservation is already used.") from None
        raise
    # Existing schema: the model insert/initial revision is atomic, but marking
    # the reservation is separate. Maintenance protects committed model IDs.
    try:
        await admin.update("upload_reservations", {"finalized": True}, filters=filters)
    except ProviderError:
        _LOG.warning("Model committed; reservation mark needs reconciliation")
    return {"id": upload_id}


@router.post("/uploads")
async def uploads(request: Request, ctx: Annotated[Context, Depends(require_user)]) -> dict:
    body = await json_body(request, max_bytes=32_768)
    try:
        async with asyncio.timeout(150):
            if body.get("action") == "reserve":
                return await reserve_upload(ctx, body)
            if body.get("action") == "finalize":
                return await finalize_upload(ctx, body)
            if body.get("action") == "resume":
                return await resume_upload(ctx, body)
    except TimeoutError:
        raise ApiError(503, "Upload processing timed out; check your workspace before retrying.") from None
    raise ApiError(400, "Invalid upload request.")

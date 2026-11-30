"""Cloudinary profile photos and conservative, retryable photo cleanup."""

import asyncio
import hashlib
import hmac
import json
import re
import time
from dataclasses import dataclass, field
from datetime import datetime, timezone
from typing import Annotated, Any, TypeGuard
from urllib.parse import unquote, urlsplit, urlunsplit
from uuid import uuid4

import httpx
from fastapi import APIRouter, Depends, Request
from starlette.responses import JSONResponse

from cadmium_api.deps import Context, is_uuid, require_user, upload_bytes
from cadmium_api.errors import ApiError, ProviderError

router = APIRouter(tags=["media"])

MAX_AVATAR_BYTES = 2 * 1024**2
_PRIVATE = {"Cache-Control": "private, no-store"}
_CLOUD_NAME = re.compile(r"[a-zA-Z0-9_-]+")
_PICK_PHOTO = "Choose a photo of at most 2 MB."
_NOT_CONFIGURED = "Profile photo uploads require the site owner to configure Cloudinary."
_UPLOAD_FAILED = "Cloudinary could not process this image. Check the photo and Cloudinary account settings."
_INVALID_UPLOAD = "Cloudinary returned an invalid image response."
_DELETE_FAILED = "Old profile photo cleanup needs a retry."
_SAVE_FAILED = "Could not save profile photo."
_MAX_RESPONSE_BYTES = 64 * 1024


class CloudinaryError(RuntimeError):
    """A fixed, safe error; never constructed from an upstream response."""


@dataclass(frozen=True)
class _CloudinaryConfig:
    cloud: str
    key: str = field(repr=False)
    secret: str = field(repr=False)


def _cloudinary_config(settings: Any) -> _CloudinaryConfig | None:
    cloud = settings.cloudinary_cloud_name
    key = settings.cloudinary_api_key
    secret = settings.cloudinary_api_secret
    if not cloud or not key or not secret or not _CLOUD_NAME.fullmatch(cloud):
        return None
    return _CloudinaryConfig(cloud, key, secret)


def _validate_photo(photo: bytes) -> None:
    if not photo or len(photo) > MAX_AVATAR_BYTES:
        raise ApiError(400, "Choose a JPG, PNG or WebP image of at most 2 MB.")
    if photo.startswith((b"\xff\xd8\xff", b"\x89PNG\r\n\x1a\n")) or (photo.startswith(b"RIFF") and photo[8:12] == b"WEBP"):
        return
    raise ApiError(400, "Unsupported photo. Upload a real JPG, PNG or WebP image; SVG and animated GIF are not accepted.")


def cloudinary_signature(values: dict[str, str], secret: str) -> str:
    # Cloudinary's legacy scheme is SHA-1(sorted key=value pairs + secret), not HMAC.
    canonical = "&".join(f"{key}={values[key]}" for key in sorted(values))
    return hashlib.sha1((canonical + secret).encode("utf-8")).hexdigest()


def owned_avatar_id(public_id: object, owner: str) -> TypeGuard[str]:
    prefix = f"cadmium/avatars/{owner}/"
    return isinstance(public_id, str) and is_uuid(owner) and public_id.startswith(prefix) and is_uuid(public_id[len(prefix) :])


async def _cloudinary_request(
    ctx: Context, config: _CloudinaryConfig, params: dict[str, str], *, photo: bytes | None = None
) -> dict:
    is_upload = photo is not None
    endpoint = "upload" if is_upload else "destroy"
    failure = _UPLOAD_FAILED if is_upload else _DELETE_FAILED
    invalid = _INVALID_UPLOAD if is_upload else _DELETE_FAILED
    form = {**params, "api_key": config.key, "signature": cloudinary_signature(params, config.secret)}
    files = {"file": ("avatar", photo, "application/octet-stream")} if is_upload else None
    try:
        async with asyncio.timeout(25 if is_upload else 15):
            async with ctx.http.stream(
                "POST",
                f"https://api.cloudinary.com/v1_1/{config.cloud}/image/{endpoint}",
                data=form,
                files=files,
                headers={"Accept-Encoding": "identity"},
                follow_redirects=False,
            ) as response:
                if not response.is_success:
                    raise CloudinaryError(failure)
                if response.headers.get("content-encoding", "identity").lower() != "identity":
                    raise CloudinaryError(invalid)
                body = bytearray()
                async for chunk in response.aiter_bytes(chunk_size=4096):
                    if len(body) + len(chunk) > _MAX_RESPONSE_BYTES:
                        raise CloudinaryError(invalid)
                    body.extend(chunk)
                try:
                    result = json.loads(body)
                except (ValueError, RecursionError):
                    raise CloudinaryError(invalid) from None
    except (httpx.HTTPError, TimeoutError):
        raise CloudinaryError(failure) from None
    if not isinstance(result, dict) or "error" in result:
        raise CloudinaryError(invalid)
    return result


def _delivery_url(raw: object, cloud: str) -> str:
    error = "Unexpected image delivery host."
    if not isinstance(raw, str) or not raw.isascii() or "\\" in raw or any(ord(c) <= 32 or ord(c) == 127 for c in raw):
        raise CloudinaryError(error)
    try:
        url = urlsplit(raw)
        path = unquote(url.path, errors="strict")
        safe = (
            url.scheme == "https"
            and url.hostname == "res.cloudinary.com"
            and url.username is None
            and url.password is None
            and url.port in (None, 443)
            and url.path.startswith(f"/{cloud}/")
            and not any(part in {".", ".."} for part in path.split("/"))
            and "\\" not in path
            and not any(ord(c) < 32 or ord(c) == 127 for c in path)
        )
    except ValueError:
        raise CloudinaryError(error) from None
    if not safe:
        raise CloudinaryError(error)
    return urlunsplit(("https", "res.cloudinary.com", url.path, url.query, url.fragment))


async def _upload_avatar(ctx: Context, config: _CloudinaryConfig, public_id: str, photo: bytes) -> str:
    result = await _cloudinary_request(
        ctx,
        config,
        {
            "timestamp": str(int(time.time())),
            "public_id": public_id,
            "overwrite": "false",
            "transformation": "c_fill,g_auto,h_256,w_256",
            "format": "webp",
        },
        photo=photo,
    )
    version = result.get("version")
    if not isinstance(version, (int, str)) or not str(version).isascii() or not str(version).isdigit():
        raise CloudinaryError(_INVALID_UPLOAD)
    expected = cloudinary_signature({"public_id": public_id, "version": str(version)}, config.secret)
    actual = result.get("signature")
    if (
        not isinstance(actual, str)
        or not actual.isascii()
        or not hmac.compare_digest(actual, expected)
        or result.get("public_id") != public_id
        or result.get("resource_type") != "image"
        or result.get("format") != "webp"
    ):
        raise CloudinaryError(_INVALID_UPLOAD)
    return _delivery_url(result.get("secure_url"), config.cloud)


async def delete_avatar(ctx: Context, public_id: object, owner: str) -> None:
    if not owned_avatar_id(public_id, owner):
        return
    config = _cloudinary_config(ctx.settings)
    if config is None:
        raise CloudinaryError("Cloudinary unavailable")
    result = await _cloudinary_request(
        ctx, config, {"timestamp": str(int(time.time())), "public_id": public_id, "invalidate": "true"}
    )
    if result.get("result") not in ("ok", "not found"):
        raise CloudinaryError(_DELETE_FAILED)


async def _queue_cleanup(ctx: Context, owner: str, public_id: object, *, defer: bool = False) -> None:
    if not owned_avatar_id(public_id, owner):
        return
    job: dict[str, Any] = {"kind": "avatar", "user_id": owner, "paths": [public_id]}
    if defer:
        # Give an ambiguous upload time to finish before a worker destroys it.
        job.update(status="running", updated_at=datetime.now(timezone.utc).isoformat())
    await ctx.admin.insert("maintenance_jobs", job)


@router.get("/profile/avatar")
async def avatar_status(request: Request) -> JSONResponse:
    return JSONResponse(
        {"available": _cloudinary_config(request.app.state.settings) is not None, "maxBytes": MAX_AVATAR_BYTES},
        headers=_PRIVATE,
    )


@router.post("/profile/avatar")
async def replace_avatar(request: Request, ctx: Annotated[Context, Depends(require_user)]) -> JSONResponse:
    assert ctx.user is not None
    owner = ctx.user.id
    config = _cloudinary_config(ctx.settings)
    if config is None:
        raise ApiError(503, _NOT_CONFIGURED)
    try:
        length = int(request.headers.get("content-length", "0"))
    except ValueError:
        length = 0
    if length > MAX_AVATAR_BYTES + 65536:
        raise ApiError(400, "Photo exceeds 2 MB.")
    photo = await upload_bytes(request, "photo", MAX_AVATAR_BYTES, _PICK_PHOTO)
    _validate_photo(photo)
    try:
        await ctx.db.rpc("reserve_avatar_upload")
    except ProviderError as exc:
        if exc.code == "P0001" or exc.status == 429:
            raise ApiError(429, "Profile photo limit reached. Try again in an hour.") from None
        raise

    admin = ctx.admin
    scope = {"id": "eq." + owner, "deletion_requested_at": "is.null"}
    try:
        profile = await admin.one("profiles", "avatar_public_id", filters=scope)
    except ProviderError:
        raise ApiError(400, "Profile unavailable.") from None
    if profile is None:
        raise ApiError(400, "Profile unavailable.")
    previous = profile.get("avatar_public_id")
    if previous is not None and not isinstance(previous, str):
        raise ApiError(400, _SAVE_FAILED)

    public_id = f"cadmium/avatars/{owner}/{uuid4()}"
    try:
        url = await _upload_avatar(ctx, config, public_id, photo)
    except CloudinaryError as exc:
        # This ID has never been published, even if Cloudinary processed it.
        try:
            await _queue_cleanup(ctx, owner, public_id, defer=True)
        except ProviderError:
            pass
        raise ApiError(400, str(exc)) from None

    # Replace only the previously read value on the still-active owned profile.
    try:
        saved = await admin.update(
            "profiles",
            {"avatar_url": url, "avatar_public_id": public_id},
            filters={**scope, "avatar_public_id": "is.null" if previous is None else "eq." + previous},
            returning=True,
        )
    except ProviderError:
        # A failed reply is not proof that the profile update rolled back. Do
        # not delete or queue an ID that may now be live, including for legacy
        # workers that don't recheck the profile before retrying a cleanup job.
        raise ApiError(400, _SAVE_FAILED) from None
    if not saved:
        # An acknowledged zero-row CAS could not have published our new ID.
        try:
            await delete_avatar(ctx, public_id, owner)
        except CloudinaryError:
            try:
                await _queue_cleanup(ctx, owner, public_id)
            except ProviderError:
                pass
        raise ApiError(400, _SAVE_FAILED)

    cleanup_pending = False
    try:
        await delete_avatar(ctx, previous, owner)
    except CloudinaryError:
        cleanup_pending = True
        try:
            await _queue_cleanup(ctx, owner, previous)
        except ProviderError:
            raise ApiError(503, "Profile photo changed, but cleanup could not be queued.") from None
    return JSONResponse({"avatar_url": url, "cleanupPending": cleanup_pending}, headers=_PRIVATE)

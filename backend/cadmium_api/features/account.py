"""Owner-scoped data portability and the existing account-deletion RPC."""

import asyncio
import json
from collections import deque
from collections.abc import AsyncGenerator, Iterator
from datetime import datetime, timezone
from itertools import chain
from typing import Annotated, Any, TypeGuard
from zipfile import ZIP_STORED, ZipFile

import anyio
from fastapi import APIRouter, Depends, Request
from starlette.responses import JSONResponse, StreamingResponse
from starlette.types import Send

from cadmium_api.deps import Context, is_uuid, json_body, require_user
from cadmium_api.errors import ApiError, ProviderError
from cadmium_api.provider import asset_paths, owned_path

router = APIRouter(tags=["account"])

_PRIVATE = {"Cache-Control": "private, no-store"}
_OWNER_TABLES = (
    ("profiles", "id", "id.asc"),
    ("saved_models", "user_id", "model_id.asc"),
    ("annotations", "author_id", "id.asc"),
    ("collections", "user_id", "id.asc"),
    ("recent_models", "user_id", "model_id.asc"),
    ("saved_views", "user_id", "id.asc"),
    ("follows", "follower_id", "followed_id.asc"),
    ("blocks", "blocker_id", "blocked_id.asc"),
    ("upload_events", "user_id", "id.asc"),
    ("reports", "reporter_id", "id.asc"),
)
_PAGE = 100
_METADATA_ROWS = 100_000
_METADATA_BYTES = 64 * 1024**2
_MAX_ARCHIVE_FILES = 20_000
_MAX_ARCHIVE_NAME_BYTES = 2 * 1024**2
_MAX_ASSET_BYTES = 100 * 1024**2  # Existing models bucket object limit.
_MIN_EXPORT_BYTES = 2 * 1024**3  # Do not strand older exports after a quota reduction.
_CHUNK = 64 * 1024
_EXPORT_SECONDS = 300
_TOO_LARGE = "Result is too large; contact the operator."
_INTERRUPTED = "Account export interrupted; retry or download originals per revision."
_COMPACT_JSON = json.JSONEncoder(ensure_ascii=False, allow_nan=False, separators=(",", ":"))


def safe_storage_path(path: object, owner: str) -> TypeGuard[str]:
    """Accept only exact, owner-relative object keys safe as POSIX ZIP names."""
    if not isinstance(path, str) or len(path) > 1024 or not owned_path(path, owner):
        return False
    if not path.startswith(owner + "/") or any(c in path for c in "\\:%"):
        return False
    if any(ord(c) < 32 or 127 <= ord(c) < 160 for c in path):
        return False
    if any(part in {"", ".", ".."} for part in path.split("/")):
        return False
    try:
        return len(path.encode("utf-8")) <= 1024
    except UnicodeError:
        return False


async def _account_metadata(ctx: Context) -> dict[str, Any]:
    user = ctx.user
    assert user is not None  # require_user
    row_count = 0
    encoded_size = 0

    async def collect(table: str, filters: dict[str, str], order: str) -> list[dict]:
        nonlocal row_count, encoded_size
        rows: list[dict] = []
        while True:
            batch = await ctx.db.rows(table, filters=filters, order=order, limit=_PAGE, offset=len(rows))
            for row in batch:
                row_count += 1
                encoded_size += len(_COMPACT_JSON.encode(row).encode("utf-8")) + 1
                if row_count > _METADATA_ROWS or encoded_size > _METADATA_BYTES:
                    raise ApiError(400, _TOO_LARGE)
            rows.extend(batch)
            if len(batch) < _PAGE:
                return rows

    async def linked(table: str, field: str, parents: list[dict], order: str) -> list[dict]:
        # The bounded IN expressions contain only verified DB UUIDs, never input.
        ids = [row.get("id") for row in parents]
        if not all(is_uuid(value) for value in ids):
            raise ApiError(400, "Database read failed.")
        result: list[dict] = []
        for start in range(0, len(ids), _PAGE):
            values = ",".join(ids[start : start + _PAGE])
            result.extend(await collect(table, {field: f"in.({values})"}, order))
        return result

    scope = "eq." + user.id
    try:
        models = await collect("models", {"owner_id": scope}, "id.asc")
        versions = await linked("model_versions", "model_id", models, "id.asc")
        tables = {
            table: await collect(table, {field: scope}, order)
            for table, field, order in _OWNER_TABLES
        }
        tables["collection_items"] = await linked(
            "collection_items", "collection_id", tables["collections"], "collection_id.asc,model_id.asc"
        )
    except ProviderError:
        raise ApiError(400, "Database read failed.") from None

    account = {"id": user.id, "created_at": user.created_at}
    if user.email is not None:
        account["email"] = user.email
    return {
        "format": "cadmium-account-export-v1",
        "exportedAt": datetime.now(timezone.utc).isoformat(timespec="milliseconds").replace("+00:00", "Z"),
        "account": account,
        "models": models,
        "versions": versions,
        **tables,
    }


def _archive_paths(metadata: dict[str, Any], owner: str) -> list[str]:
    paths: dict[str, None] = {}
    name_bytes = 0
    for row in chain(metadata["models"], metadata["versions"]):
        for path in asset_paths(row):
            if not safe_storage_path(path, owner) or path in paths:
                continue
            paths[path] = None
            name_bytes += len(path.encode("utf-8"))
            if len(paths) > _MAX_ARCHIVE_FILES or name_bytes > _MAX_ARCHIVE_NAME_BYTES:
                raise ApiError(400, _TOO_LARGE)
    return list(paths)


class _ZipSink:
    """Non-seekable zipfile target. Drain full chunks as the client consumes them."""

    def __init__(self) -> None:
        self.tail = bytearray()
        self.ready: deque[bytes] = deque()

    def write(self, data: bytes) -> int:
        view = memoryview(data)
        while view:
            length = min(_CHUNK - len(self.tail), len(view))
            self.tail.extend(view[:length])
            view = view[length:]
            if len(self.tail) == _CHUNK:
                self.ready.append(bytes(self.tail))
                self.tail.clear()
        return len(data)

    def flush(self) -> None:
        pass

    def drain(self, *, final: bool = False) -> Iterator[bytes]:
        while self.ready:
            yield self.ready.popleft()
        if final and self.tail:
            yield bytes(self.tail)
            self.tail.clear()


async def _zip_stream(ctx: Context, metadata: dict[str, Any], paths: list[str]) -> AsyncGenerator[bytes, None]:
    sink = _ZipSink()
    remaining = max(_MIN_EXPORT_BYTES, ctx.settings.storage_limit_bytes)
    try:
        with ZipFile(sink, "w", compression=ZIP_STORED, allowZip64=True) as archive:
            with archive.open("account.json", "w", force_zip64=True) as entry:
                for fragment in json.JSONEncoder(ensure_ascii=False, allow_nan=False, indent=2).iterencode(metadata):
                    # iterencode can emit a long individual string, so bound writes too.
                    step = _CHUNK // 4
                    for start in range(0, len(fragment), step):
                        entry.write(fragment[start : start + step].encode("utf-8"))
                        for data in sink.drain():
                            yield data
            if paths:
                admin = ctx.admin
                for path in paths:
                    url = await admin.storage_sign(path, 60)
                    asset = await admin.open_asset(url)
                    try:
                        if asset.status_code != 200 or asset.headers.get("content-encoding", "identity").lower() != "identity":
                            raise ValueError("Invalid asset response")
                        length = asset.headers.get("content-length")
                        expected = int(length) if length is not None else None
                        cap = min(remaining, _MAX_ASSET_BYTES)
                        if expected is not None and not 0 <= expected <= cap:
                            raise ValueError("Invalid asset length")
                        size = 0
                        name = "files/" + path.split("/", 1)[1]
                        with archive.open(name, "w", force_zip64=True) as entry:
                            async for chunk in asset.aiter_bytes(chunk_size=_CHUNK):
                                size += len(chunk)
                                if size > cap or (expected is not None and size > expected):
                                    raise ValueError("Invalid asset length")
                                entry.write(chunk)
                                for data in sink.drain():
                                    yield data
                            if expected is not None and size != expected:
                                raise ValueError("Truncated asset")
                        remaining -= size
                    finally:
                        with anyio.move_on_after(5, shield=True):
                            await asset.aclose()
        # zipfile writes the directory at close; its memory is bounded by the
        # count and aggregate member-name limits checked before starting the body.
        for data in sink.drain(final=True):
            yield data
    except Exception:
        # The headers may already be sent. Abort the ZIP without emitting a valid
        # directory for a partial archive or putting upstream URLs in a traceback.
        raise RuntimeError(_INTERRUPTED) from None


class _ArchiveResponse(StreamingResponse):
    def __init__(self, archive: AsyncGenerator[bytes, None], *, deadline: float) -> None:
        super().__init__(
            archive,
            media_type="application/zip",
            headers={**_PRIVATE, "Content-Disposition": 'attachment; filename="cadmium-account-files.zip"'},
        )
        self._archive = archive
        self._deadline = deadline

    async def stream_response(self, send: Send) -> None:
        try:
            async with asyncio.timeout_at(self._deadline):
                await super().stream_response(send)
        except TimeoutError:
            raise RuntimeError(_INTERRUPTED) from None
        finally:
            # A disconnect can occur in send() while the generator is suspended.
            with anyio.CancelScope(shield=True):
                await self._archive.aclose()


@router.get("/account")
async def export_account(request: Request, ctx: Annotated[Context, Depends(require_user)]):
    deadline = asyncio.get_running_loop().time() + _EXPORT_SECONDS
    try:
        async with asyncio.timeout_at(deadline):
            metadata = await _account_metadata(ctx)
    except TimeoutError:
        raise ApiError(400, "Database read failed.") from None
    if request.query_params.getlist("files")[:1] != ["true"]:
        return JSONResponse(
            metadata,
            headers={**_PRIVATE, "Content-Disposition": 'attachment; filename="cadmium-account.json"'},
        )
    assert ctx.user is not None
    paths = _archive_paths(metadata, ctx.user.id)
    if paths:
        # Verify service configuration before committing a streaming 200.
        _ = ctx.admin
    return _ArchiveResponse(_zip_stream(ctx, metadata, paths), deadline=deadline)


@router.delete("/account")
async def request_deletion(request: Request, ctx: Annotated[Context, Depends(require_user)]):
    user = ctx.user
    assert user is not None
    body = await json_body(request, max_bytes=1024)
    email = body.get("email")
    if (
        body.get("confirm") != "DELETE MY ACCOUNT"
        or not isinstance(email, str)
        or not user.email
        or email.lower() != user.email.lower()
    ):
        raise ApiError(400, "Enter your account email and DELETE MY ACCOUNT to confirm.")
    try:
        await ctx.db.rpc("request_account_deletion")
    except ProviderError:
        raise ApiError(400, "Could not request deletion. Contact the operator.") from None
    return JSONResponse(
        {"queued": True, "message": "Access is disabled. Files, profile photo and account are queued for permanent deletion."},
        headers=_PRIVATE,
    )

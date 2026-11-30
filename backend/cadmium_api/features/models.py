"""Catalog, model detail, editable metadata, saves, notes and model assets."""

import asyncio
from typing import Annotated, Literal
from uuid import uuid4

import anyio
from fastapi import APIRouter, Depends, Request
from fastapi.responses import Response, StreamingResponse

from cadmium_api.cache import REVISION_COLUMNS, REVISION_HISTORY_LIMIT
from cadmium_api.deps import Context, is_uuid, optional_context, require_user, upload_bytes, validated_body, visible_model
from cadmium_api.errors import ApiError, ProviderError
from cadmium_api.provider import asset_paths, owned_path
from cadmium_api.validation import AnnotationInput, MAX_IMAGE_BYTES, ModelEdits, PNG_SIGNATURE

router = APIRouter(tags=["models"])
_SAMPLE_IDS = ",".join(f"ca000000-0000-4000-8000-{i:012d}" for i in range(1, 7))
_FEATURED_ID = "14d126ff-2066-402c-acd1-bd3c71f4215e"
_CARD = "id,title,description,tags,part_count,thumbnail_path,visibility,owner_id,created_at"
_MISSING = "Model not found, or you do not have access."


@router.get("/models")
async def list_models(
    ctx: Annotated[Context, Depends(optional_context)], scope: Literal["catalog", "uploads", "saved"] = "catalog",
) -> dict:
    if scope == "catalog":
        models = await ctx.db.rows("models", _CARD, filters={"visibility": "eq.public", "id": f"not.in.({_SAMPLE_IDS})"},
                                   order="created_at.desc,id.desc", limit=100)
    else:
        await require_user(ctx)
        assert ctx.user is not None
        if scope == "uploads":
            models = await ctx.db.rows("models", _CARD, filters={"owner_id": f"eq.{ctx.user.id}"},
                                       order="created_at.desc,id.desc", limit=1_000)
        else:
            saves = await ctx.db.rows("saved_models", f"models({_CARD})", filters={"user_id": f"eq.{ctx.user.id}"},
                                      order="created_at.desc,model_id.desc", limit=1_000)
            models = [row["models"] for row in saves if isinstance(row.get("models"), dict)]
    paths = [row["thumbnail_path"] for row in models if owned_path(row.get("thumbnail_path"), row["owner_id"])]
    try:
        thumbnail_urls = await ctx.db.storage_sign_many(paths, 300)
    except ProviderError:
        thumbnail_urls = {}  # Unavailable thumbnails must not blank the catalog.
    return {"models": [
        {**row, "parts": row["part_count"], "category": "Community" if scope == "catalog" else row["visibility"],
         "thumbnail_url": thumbnail_urls.get(row.get("thumbnail_path"))}
        for row in models
    ]}


@router.get("/models/{model_id}")
async def model_details(model_id: str, ctx: Annotated[Context, Depends(optional_context)], version: str | None = None) -> dict:
    record = await visible_model(ctx, model_id)
    model_id = record["id"]
    if version and not is_uuid(version):
        raise ApiError(404, "Revision not found.")
    matches = {"model_id": f"eq.{model_id}"}
    admin = ctx.admin  # Unlisted exact-link access is established above, not via a list policy.
    public = record.get("visibility") == "public"
    current_version = record.get("version_number")
    has_version = type(current_version) is int and current_version > 0

    async def load_versions() -> list[dict]:
        # For public reads use caller RLS, and never store a newer revision
        # under an older key if a commit happened after visible_model().
        filters = {**matches, "number": f"lte.{current_version}"} if public and has_version else matches
        db = ctx.db if public else admin
        return await db.rows("model_versions", REVISION_COLUMNS, filters=filters, order="number.desc", limit=REVISION_HISTORY_LIMIT)

    cache = ctx.revision_cache
    if cache is not None and public and has_version and is_uuid(model_id):
        versions = await cache.get_or_load(model_id, current_version, load_versions)
    else:
        versions = await load_versions()
    if version:
        revision = await admin.one("model_versions", filters={**matches, "id": f"eq.{version}"})
        if revision is None:
            raise ApiError(404, "Revision not found.")
        record = {**record, **revision, "id": model_id, "version_id": revision["id"], "version_number": revision["number"],
                  "opening_view": record.get("opening_view") if revision["number"] == record["version_number"] else None}
    elif versions:
        # The list and the current record may be separated by a revision commit.
        current = next((v for v in versions if v["number"] == record["version_number"]), None)
        if current:
            record["version_id"] = current["id"]

    owner = record["owner_id"]
    glb, original = record["glb_path"], record["original_path"]
    sources = record.get("source_files") or []
    if not all(owned_path(path, owner) for path in [glb, original, *(file.get("path") for file in sources)]):
        raise ApiError(503, "Model files are temporarily unavailable.")
    glb_url, downloads, annotations, uploader = await asyncio.gather(
        admin.storage_sign(glb),
        admin.storage_sign_many([original, *(file["path"] for file in sources)], 60, download=True),
        admin.rows("annotations", filters=matches, order="created_at.asc,id.asc", limit=1_000),
        admin.one("profiles", "username,handle", filters={"id": f"eq.{owner}"}),
    )
    if original not in downloads or any(file["path"] not in downloads for file in sources):
        raise ApiError(503, "Model files are temporarily unavailable.")
    return {"record": record, "versions": versions, "glbUrl": glb_url, "originalUrl": downloads[original],
            "sources": [{**file, "url": downloads[file["path"]]} for file in sources], "annotations": annotations,
            "uploader": (uploader or {}).get("username") or "Maker", "uploaderHandle": (uploader or {}).get("handle")}


@router.patch("/models/{model_id}")
async def edit_model(model_id: str, request: Request, ctx: Annotated[Context, Depends(require_user)]) -> dict:
    if not is_uuid(model_id):
        raise ApiError(404, _MISSING)
    assert ctx.user is not None
    changes = (await validated_body(request, ModelEdits, 32_768)).model_dump(exclude_unset=True)
    if not changes or any(value is None or isinstance(value, str) and "\x00" in value for value in changes.values()):
        raise ApiError(400, "Provide valid model details to update.")
    rows = await ctx.db.update("models", changes, filters={"id": f"eq.{model_id}", "owner_id": f"eq.{ctx.user.id}"}, returning=True)
    if not rows:
        raise ApiError(404, _MISSING)
    return {"updated": True}


@router.delete("/models/{model_id}")
async def delete_model(model_id: str, ctx: Annotated[Context, Depends(require_user)]) -> dict:
    if not is_uuid(model_id):
        raise ApiError(404, _MISSING)
    assert ctx.user is not None
    user = ctx.user.id
    rows = await ctx.db.delete("models", filters={"id": f"eq.{model_id}", "owner_id": f"eq.{user}"}, returning=True)
    if not rows:
        raise ApiError(404, _MISSING)
    # SQL enqueues all retained paths on deletion. Try an immediate cleanup for
    # parity; if it fails the durable job remains in the queue.
    try:
        jobs = await ctx.admin.rows("maintenance_jobs", "paths", filters={"kind": "eq.storage", "subject_id": f"eq.{model_id}",
                                                                           "user_id": f"eq.{user}", "status": "eq.pending"})
        paths = dict.fromkeys([*asset_paths(rows[0]), *(path for job in jobs for path in job["paths"] if isinstance(path, str))])
        eligible = [path for path in paths if owned_path(path, user)]
        for start in range(0, len(eligible), 100):
            await ctx.admin.storage_remove(eligible[start:start + 100])
    except (ApiError, ProviderError):
        return {"deleted": True, "cleanupPending": True}
    return {"deleted": True, "cleanupPending": False}


async def _queue_thumbnail(ctx: Context, path: object, user: str) -> None:
    if owned_path(path, user):
        await ctx.admin.insert("maintenance_jobs", {"kind": "storage", "user_id": user, "paths": [path]})


@router.post("/models/{model_id}/thumbnail")
async def replace_thumbnail(model_id: str, request: Request, ctx: Annotated[Context, Depends(require_user)]) -> dict:
    assert ctx.user is not None
    record = await visible_model(ctx, model_id)
    user = ctx.user.id
    if record["owner_id"] != user:
        raise ApiError(403, "Only the owner can change the thumbnail.")
    data = await upload_bytes(request, "thumbnail", MAX_IMAGE_BYTES, "Choose a PNG thumbnail below 2 MB.")
    if not data.startswith(PNG_SIGNATURE):
        raise ApiError(400, "Invalid PNG thumbnail.")
    old = record.get("thumbnail_path")
    path = f"{user}/{record['id']}/thumbnails/{uuid4()}.png"
    admin = ctx.admin
    await admin.storage_upload(path, data, "image/png")
    try:
        saved = await admin.update("models", {"thumbnail_path": path}, filters={
            "id": f"eq.{record['id']}", "owner_id": f"eq.{user}", "version_number": f"eq.{record['version_number']}",
            "thumbnail_path": f"eq.{old}" if old else "is.null",
        }, returning=True)
    except ProviderError:
        # An upstream timeout may occur after commit. Do not delete a potentially active asset.
        try:
            await _queue_thumbnail(ctx, path, user)
        except ProviderError:
            pass
        raise
    if not saved:
        await _queue_thumbnail(ctx, path, user)
        raise ApiError(409, "Model thumbnail or revision changed. Reload and retry.")
    try:
        await _queue_thumbnail(ctx, old, user)
    except ProviderError:
        return {"saved": True, "cleanupPending": True}
    return {"saved": True}


@router.get("/models/{model_id}/bookmark")
async def bookmark_status(model_id: str, ctx: Annotated[Context, Depends(require_user)]) -> dict:
    assert ctx.user is not None
    if not is_uuid(model_id):
        raise ApiError(404, _MISSING)
    return {"saved": bool(await ctx.db.one("saved_models", "model_id", filters={"user_id": f"eq.{ctx.user.id}", "model_id": f"eq.{model_id}"}))}


@router.post("/models/{model_id}/bookmark")
async def save_model(model_id: str, ctx: Annotated[Context, Depends(require_user)]) -> dict:
    assert ctx.user is not None
    model = await visible_model(ctx, model_id)
    if model["visibility"] != "public":
        raise ApiError(400, "Only listed public models can be saved.")
    try:
        await ctx.db.insert("saved_models", {"user_id": ctx.user.id, "model_id": model["id"]})
    except ProviderError as exc:
        if exc.code != "23505":
            raise
    return {"saved": True}


@router.delete("/models/{model_id}/bookmark")
async def unsave_model(model_id: str, ctx: Annotated[Context, Depends(require_user)]) -> dict:
    assert ctx.user is not None
    if not is_uuid(model_id):
        raise ApiError(404, _MISSING)
    await ctx.db.delete("saved_models", filters={"user_id": f"eq.{ctx.user.id}", "model_id": f"eq.{model_id}"})
    return {"saved": False}


@router.post("/models/{model_id}/annotations")
async def add_annotation(model_id: str, request: Request, ctx: Annotated[Context, Depends(require_user)]) -> dict:
    assert ctx.user is not None
    model = await visible_model(ctx, model_id)
    if model["owner_id"] != ctx.user.id:
        raise ApiError(403, "Only the owner can annotate this model.")
    note = await validated_body(request, AnnotationInput, 16_384)
    if "\x00" in note.text:
        raise ApiError(400, "Invalid annotation.")
    rows = await ctx.db.insert("annotations", {**note.model_dump(), "author_id": ctx.user.id, "model_id": model["id"]}, returning=True)
    if not rows:
        raise ApiError(503, "Could not save the annotation.")
    return {"annotation": rows[0]}


@router.get("/featured/wireless")
async def featured_wireless(request: Request) -> Response:
    # Never use service-role access for this anonymous stream. A private or
    # unlisted model must become unavailable on the landing page immediately.
    ctx = Context(request.app.state.settings, request.app.state.http)
    if not ctx.settings.configured:
        return Response(status_code=404)
    model = await ctx.db.one("models", "glb_path,visibility,owner_id", filters={"id": f"eq.{_FEATURED_ID}", "visibility": "eq.public"})
    if not model or model["visibility"] != "public" or not owned_path(model.get("glb_path"), model["owner_id"]):
        return Response(status_code=404)
    try:
        url = await ctx.db.storage_sign(model["glb_path"])
    except ProviderError as exc:
        if exc.status in {400, 403, 404}:
            return Response(status_code=404)
        raise
    upstream = await ctx.db.open_asset(url)

    async def stream():
        try:
            async for chunk in upstream.aiter_bytes(65_536):
                yield chunk
        finally:
            with anyio.CancelScope(shield=True):
                await upstream.aclose()

    return StreamingResponse(stream(), media_type="model/gltf-binary")


@router.get("/conversions/f3d")
async def f3d_status() -> dict:
    return {"available": False, "message": "Native F3D upload has been removed. Export STEP or GLB instead."}


@router.post("/conversions/f3d")
async def f3d_retired() -> None:
    raise ApiError(410, "F3D conversion has been removed. Export STEP or GLB instead.")

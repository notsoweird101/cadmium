"""Private workspace data, trust actions, and first-party diagnostics."""

import asyncio
from datetime import datetime, timedelta, timezone
from typing import Annotated

from fastapi import APIRouter, Depends, Request
from fastapi.responses import JSONResponse

from cadmium_api.deps import Context, is_uuid, json_body, optional_context, require_user, visible_model
from cadmium_api.errors import ApiError, ProviderError

router = APIRouter(tags=["workspace"])

_NO_STORE = {"Cache-Control": "private, no-store"}
_COLLECTION_LIMIT = 200
_DIAGNOSTIC_CODES = {"runtime", "promise", "model-load", "webgl"}


def _bounded_text(value: object, minimum: int, maximum: int, message: str) -> str:
    text = value.strip() if isinstance(value, str) else ""
    if len(text) < minimum or "\x00" in text:
        raise ApiError(400, message)
    try:
        length = len(text.encode("utf-16-le")) // 2
    except UnicodeEncodeError:
        raise ApiError(400, message) from None
    if length > maximum:
        raise ApiError(400, message)
    return text


async def _checked_model(ctx: Context, model_id: object) -> dict:
    if not is_uuid(model_id):
        raise ApiError(404, "Model not found.")
    model = await visible_model(ctx, model_id)
    if model is None:
        raise ApiError(404, "Model not found.")
    return model


async def _model_summary(ctx: Context, model_id: str) -> dict | None:
    try:
        model = await _checked_model(ctx, model_id)
    except ApiError as exc:
        if exc.status != 404:
            raise
        return None
    return {key: model[key] for key in ("id", "title", "visibility", "part_count")}


@router.get("/workspace")
async def get_workspace(ctx: Annotated[Context, Depends(require_user)]) -> JSONResponse:
    assert ctx.user is not None
    user_filter = f"eq.{ctx.user.id}"
    collections, item_rows, recent, usage, blocks, prefs = await asyncio.gather(
        ctx.db.rows(
            "collections", filters={"user_id": user_filter}, order="created_at.desc,id.desc", limit=_COLLECTION_LIMIT,
        ),
        ctx.db.rows(
            "collection_items", "collection_id,model_id,collections!inner()",
            filters={"collections.user_id": user_filter}, order="collection_id.asc,model_id.asc", limit=5_000,
        ),
        ctx.db.rows(
            "recent_models", "model_id,viewed_at", filters={"user_id": user_filter},
            order="viewed_at.desc,model_id.asc", limit=20,
        ),
        ctx.db.rpc("model_storage_usage"),
        ctx.db.rows("blocks", "blocked_id", filters={"blocker_id": user_filter}, order="blocked_id.asc", limit=1_000),
        ctx.db.one("profiles", "notify_following", filters={"id": user_filter}),
    )
    if prefs is None:
        raise ApiError(503, "Workspace unavailable.")
    try:
        usage_bytes = int(usage)
    except (TypeError, ValueError, OverflowError):
        raise ApiError(503, "Workspace unavailable.") from None

    items = [{"collection_id": row["collection_id"], "model_id": row["model_id"]} for row in item_rows]
    ids = list(dict.fromkeys(ref["model_id"] for ref in [*recent, *items]))[:200]
    models = []
    # Exact-ID visibility includes known unlisted links, unlike a model list.
    # Keep the user's references for removal, but omit inaccessible metadata.
    for start in range(0, len(ids), 20):
        batch = await asyncio.gather(*(_model_summary(ctx, model_id) for model_id in ids[start:start + 20]))
        models.extend(model for model in batch if model is not None)

    return JSONResponse({
        "collections": collections,
        "items": items,
        "recent": recent,
        "models": models,
        "blocks": blocks,
        "usageBytes": usage_bytes,
        "limitBytes": ctx.settings.storage_limit_bytes,
        "notifyFollowing": prefs["notify_following"],
    }, headers=_NO_STORE)


async def _insert_once(ctx: Context, table: str, values: dict) -> None:
    try:
        await ctx.db.insert(table, values)
    except ProviderError as exc:
        if exc.code != "23505":
            raise


@router.post("/workspace")
async def update_workspace(request: Request, ctx: Annotated[Context, Depends(require_user)]) -> JSONResponse:
    assert ctx.user is not None
    user_id = ctx.user.id
    user_filter = f"eq.{user_id}"
    body = await json_body(request, max_bytes=8_192)
    action = body.get("action")
    data = None
    try:
        match action:
            case "recent":
                model_id = body.get("modelId")
                await _checked_model(ctx, model_id)
                await ctx.db.insert("recent_models", {
                    "user_id": user_id, "model_id": model_id, "viewed_at": datetime.now(timezone.utc).isoformat(),
                }, upsert=True)
            case "clearRecent":
                await ctx.db.delete("recent_models", filters={"user_id": user_filter})
            case "createCollection":
                title = _bounded_text(body.get("title"), 1, 80, "Name a collection (1–80 characters).")
                if await ctx.db.count("collections", filters={"user_id": user_filter}) >= _COLLECTION_LIMIT:
                    raise ApiError(400, "Collection limit reached.")
                try:
                    rows = await ctx.db.insert("collections", {"user_id": user_id, "title": title}, returning=True)
                except ProviderError as exc:
                    # Migration 007 also enforces the cap inside the insert transaction.
                    if exc.code == "P0001":
                        raise ApiError(400, "Collection limit reached.") from exc
                    raise
                if not rows:
                    raise ApiError(503, "Could not update your workspace.")
                data = rows[0]
            case "deleteCollection":
                collection_id = body.get("collectionId")
                if not is_uuid(collection_id):
                    raise ApiError(404, "Collection not found.")
                await ctx.db.delete("collections", filters={"id": f"eq.{collection_id}", "user_id": user_filter})
            case "addToCollection" | "removeFromCollection":
                collection_id = body.get("collectionId")
                model_id = body.get("modelId")
                if not is_uuid(collection_id) or not is_uuid(model_id):
                    raise ApiError(400, "Invalid collection item.")
                owned = await ctx.db.one(
                    "collections", "id", filters={"id": f"eq.{collection_id}", "user_id": user_filter},
                )
                if not owned:
                    raise ApiError(404, "Collection not found.")
                if action == "addToCollection":
                    await _checked_model(ctx, model_id)
                    await _insert_once(ctx, "collection_items", {"collection_id": collection_id, "model_id": model_id})
                else:
                    await ctx.db.delete("collection_items", filters={
                        "collection_id": f"eq.{collection_id}", "model_id": f"eq.{model_id}",
                    })
            case "notifications" | "markRead":
                fields = {"notifications_seen_at": datetime.now(timezone.utc).isoformat()}
                if action == "notifications":
                    fields["notify_following"] = body.get("enabled") is True
                await ctx.db.update("profiles", fields, filters={"id": user_filter})
            case "block" | "unblock":
                target_id = body.get("userId")
                if not is_uuid(target_id) or target_id.lower() == user_id.lower():
                    raise ApiError(400, "Choose another user.")
                target_filter = f"eq.{target_id}"
                if action == "block":
                    await _insert_once(ctx, "blocks", {"blocker_id": user_id, "blocked_id": target_id})
                    # RLS only allows deleting the caller's outgoing follow.
                    await ctx.db.delete("follows", filters={"follower_id": user_filter, "followed_id": target_filter})
                else:
                    await ctx.db.delete("blocks", filters={"blocker_id": user_filter, "blocked_id": target_filter})
            case _:
                raise ApiError(400, "Unknown workspace action.")
    except ProviderError as exc:
        if exc.code in ("23503", "23514", "42501"):
            raise ApiError(400, "Could not update your workspace.") from exc
        raise
    return JSONResponse({"ok": True, "data": data}, headers=_NO_STORE)


@router.post("/reports")
async def file_report(request: Request, ctx: Annotated[Context, Depends(require_user)]) -> JSONResponse:
    assert ctx.user is not None
    reporter_id = ctx.user.id
    body = await json_body(request, max_bytes=8_192)
    reason = _bounded_text(body.get("reason"), 10, 2_000, "Describe the issue in 10–2000 characters.")
    model_id = body.get("modelId")
    reported_user = body.get("userId")
    if reported_user not in (None, "") and not is_uuid(reported_user):
        raise ApiError(400, "Choose a model or user to report.")
    if model_id not in (None, ""):
        model = await _checked_model(ctx, model_id)
        if reported_user and reported_user.lower() != model["owner_id"].lower():
            raise ApiError(400, "The reported user must own the reported model.")
    elif reported_user:
        target = await ctx.db.one("profiles", "id", filters={
            "id": f"eq.{reported_user}", "deletion_requested_at": "is.null",
        })
        if target is None or await ctx.db.rpc("users_blocked", {"a": reporter_id, "b": reported_user}):
            raise ApiError(404, "User not found.")
    else:
        raise ApiError(400, "Choose a model or user to report.")

    cutoff = (datetime.now(timezone.utc) - timedelta(hours=1)).isoformat()
    if await ctx.db.count("reports", filters={"reporter_id": f"eq.{reporter_id}", "created_at": f"gte.{cutoff}"}) >= 5:
        raise ApiError(400, "Report limit reached. Try again later.")
    # Authenticated users can count their own reports via RLS, but only the
    # service role may insert. Do not acquire it until validation is complete.
    try:
        await ctx.admin.insert("reports", {
            "reporter_id": reporter_id, "model_id": model_id or None, "reported_user": reported_user or None,
            "reason": reason,
        })
    except ProviderError as exc:
        if exc.code == "23503":
            raise ApiError(404, "Report target not found.") from exc
        raise
    return JSONResponse({"submitted": True}, headers=_NO_STORE)


@router.post("/diagnostics")
async def record_diagnostic(request: Request, ctx: Annotated[Context, Depends(optional_context)]) -> JSONResponse:
    if ctx.user is not None:
        body = await json_body(request, max_bytes=1_024)
        code = body.get("code")
        if not isinstance(code, str) or code not in _DIAGNOSTIC_CODES:
            raise ApiError(400, "Unknown diagnostic code.")
        # Send only the code; SQL attributes the count to auth.uid().
        await ctx.db.rpc("record_client_error", {"error_code": code})
    return JSONResponse({"ok": True}, headers=_NO_STORE)

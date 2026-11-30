"""Saved inspection views are pinned to a revision and inherit model visibility."""

from typing import Annotated

from fastapi import APIRouter, Depends, Request

from cadmium_api.deps import Context, is_uuid, json_body, optional_context, require_user, validated_body, visible_model
from cadmium_api.errors import ApiError, ProviderError
from cadmium_api.validation import SaveView

router = APIRouter(tags=["inspection views"])


@router.get("/models/{model_id}/views")
async def read_views(model_id: str, ctx: Annotated[Context, Depends(optional_context)], view: str | None = None) -> dict:
    model = await visible_model(ctx, model_id)
    if view:
        if not is_uuid(view):
            raise ApiError(404, "View not found.")
        rows = await ctx.db.rpc("get_saved_view", {"view_uuid": view})
        if not rows or rows[0]["model_id"] != model["id"]:
            raise ApiError(404, "View not found.")
        return {"view": rows[0]}
    if ctx.user is None:
        return {"views": []}
    views = await ctx.db.rows("saved_views", filters={"model_id": f"eq.{model['id']}", "user_id": f"eq.{ctx.user.id}"},
                             order="created_at.desc,id.desc", limit=100)
    return {"views": views}


@router.post("/models/{model_id}/views")
async def create_view(model_id: str, request: Request, ctx: Annotated[Context, Depends(require_user)]) -> dict:
    assert ctx.user is not None
    model = await visible_model(ctx, model_id)
    data = await validated_body(request, SaveView)
    user, model_id = ctx.user.id, model["id"]
    if data.opening and model["owner_id"] != user:
        raise ApiError(403, "Only the owner can set an opening view.")
    filters = {"model_id": f"eq.{model_id}"}
    if data.versionId:
        if not is_uuid(data.versionId):
            raise ApiError(404, "Revision not found.")
        filters["id"] = f"eq.{data.versionId}"
    else:
        filters["number"] = f"eq.{model['version_number']}"
    # Exact-model visibility was checked; unlisted revisions cannot be listed via RLS.
    revision = await ctx.admin.one("model_versions", "id,number", filters=filters)
    if not revision:
        raise ApiError(404, "Revision not found.")
    state = data.state.model_dump()
    if data.opening:
        if revision["number"] != model["version_number"]:
            raise ApiError(400, "Opening view must use the latest revision.")
        updated = await ctx.admin.update("models", {"opening_view": state}, filters={
            "id": f"eq.{model_id}", "owner_id": f"eq.{user}", "version_number": f"eq.{revision['number']}",
        }, returning=True)
        if not updated:
            raise ApiError(409, "The model changed. Reload before setting the opening view.")
        return {"saved": True}
    title = ((data.title or "").strip() or "Saved view")[:80]
    if "\x00" in title:
        raise ApiError(400, "Invalid view name.")
    try:
        rows = await ctx.db.insert("saved_views", {"model_id": model_id, "version_id": revision["id"], "user_id": user,
                                                   "title": title, "state": state, "shared": data.shared}, returning=True)
    except ProviderError as exc:
        if exc.code == "P0001":  # Migration 007 enforces the quota under a DB lock.
            raise ApiError(400, "Saved view limit reached (500). Delete unused views first.") from None
        raise
    if not rows:
        raise ApiError(503, "Could not save this view.")
    return {"view": rows[0]}


@router.delete("/models/{model_id}/views")
async def delete_view(model_id: str, request: Request, ctx: Annotated[Context, Depends(require_user)]) -> dict:
    assert ctx.user is not None
    view = (await json_body(request, max_bytes=1_024)).get("id")
    if not is_uuid(view) or not is_uuid(model_id):
        raise ApiError(404, "View not found.")
    await ctx.db.delete("saved_views", filters={"id": f"eq.{view}", "model_id": f"eq.{model_id}", "user_id": f"eq.{ctx.user.id}"})
    return {"deleted": True}
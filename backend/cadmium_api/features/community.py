"""Profiles, people, upload activity, and the signed-in following feed."""

import asyncio
import re
from datetime import datetime, timezone
from typing import Annotated

from fastapi import APIRouter, Depends, Request
from fastapi.responses import JSONResponse

from cadmium_api.deps import Context, is_uuid, json_body, optional_context, require_user
from cadmium_api.errors import ApiError, ProviderError

router = APIRouter(tags=["community"])

_NO_STORE = {"Cache-Control": "private, no-store"}
_PROFILE_FIELDS = "id,username,handle,bio,avatar_url"
_CARD_FIELDS = "id,title,description,tags,part_count,thumbnail_path,visibility"
_HANDLE = re.compile(r"[a-z][a-z0-9_]{2,29}")
_RESERVED_HANDLES = {"admin", "administrator", "api", "auth", "cadmium", "support", "settings", "people", "system"}
_NAME_CONTROLS = re.compile(r"[\x00-\x1f\ud800-\udfff]")
_BIO_CONTROLS = re.compile(r"[\x00-\x08\x0b\x0c\x0e-\x1f\ud800-\udfff]")
_PAGE_SIZE = 24
_NEWEST_FIRST = "created_at.desc,id.desc"


def _page_offset(raw: str) -> int:
    try:
        offset = float(raw)
    except ValueError:
        return 0
    # Also defaults NaN to zero and clamps infinity before converting to int.
    return int(min(offset, 10_000)) if offset > 0 else 0


def _text(value: object) -> str:
    return value.strip() if isinstance(value, str) else ""


def _profile_input(body: dict) -> dict[str, str]:
    handle = _text(body.get("handle")).lower()
    username = _text(body.get("username"))
    bio = _text(body.get("bio"))
    if not _HANDLE.fullmatch(handle) or handle in _RESERVED_HANDLES:
        raise ApiError(400, "Choose an available username: 3–30 letters, digits or underscores, starting with a letter.")
    # Match the form's UTF-16 length limits and don't send invalid text to Postgres.
    if not username or _NAME_CONTROLS.search(username) or len(username.encode("utf-16-le")) > 120:
        raise ApiError(400, "Display name must have 1–60 characters.")
    if _BIO_CONTROLS.search(bio) or len(bio.encode("utf-16-le")) > 1_000:
        raise ApiError(400, "Bio must have at most 500 characters.")
    return {"handle": handle, "username": username, "bio": bio}


def _profile_payload(row: dict) -> dict:
    # UPDATE ... RETURNING may include non-public fields; never return them here.
    return {field: row[field] for field in _PROFILE_FIELDS.split(",")}


@router.get("/profile")
async def get_profile(ctx: Annotated[Context, Depends(require_user)]) -> JSONResponse:
    assert ctx.user is not None
    profile = await ctx.db.one("profiles", _PROFILE_FIELDS, filters={"id": f"eq.{ctx.user.id}"})
    if profile is None:
        raise ApiError(503, "Profile is temporarily unavailable.")
    return JSONResponse({"profile": _profile_payload(profile)}, headers=_NO_STORE)


@router.patch("/profile")
async def update_profile(request: Request, ctx: Annotated[Context, Depends(require_user)]) -> JSONResponse:
    assert ctx.user is not None
    fields = _profile_input(await json_body(request, max_bytes=8_192))
    try:
        rows = await ctx.db.update(
            "profiles", fields, filters={"id": f"eq.{ctx.user.id}", "deletion_requested_at": "is.null"}, returning=True
        )
    except ProviderError as exc:
        if exc.code == "23505":
            raise ApiError(409, "That username is already taken.") from exc
        raise
    if not rows:
        raise ApiError(400, "Could not save your profile.")
    return JSONResponse({"profile": _profile_payload(rows[0])}, headers=_NO_STORE)


@router.get("/people")
async def search_people(
    ctx: Annotated[Context, Depends(optional_context)], q: str = "", offset: str = ""
) -> JSONResponse:
    query = q.strip().removeprefix("@")[:60]
    if "\x00" in query:
        raise ApiError(400, "Invalid people search.")
    # The RPC handles literal substring matching, active profiles, and blocks.
    profiles = await ctx.db.rpc("search_profiles", {"search_text": query, "page_offset": _page_offset(offset)})
    return JSONResponse({"profiles": profiles or []}, headers={"Cache-Control": "no-store"})


async def _profile_by_handle(ctx: Context, handle: str, fields: str = _PROFILE_FIELDS) -> dict:
    if not _HANDLE.fullmatch(handle):
        raise ApiError(404, "User not found.")
    profile = await ctx.db.one(
        "profiles", fields, filters={"handle": f"eq.{handle}", "deletion_requested_at": "is.null"}
    )
    if profile is None:
        raise ApiError(404, "User not found.")
    if ctx.user is not None and await ctx.db.rpc("users_blocked", {"a": ctx.user.id, "b": profile["id"]}):
        raise ApiError(404, "User not found.")
    return profile


async def _model_cards(ctx: Context, models: list[dict], category: str, ttl: int) -> list[dict]:
    paths = list(dict.fromkeys(row["thumbnail_path"] for row in models if row.get("thumbnail_path")))
    signed = {}
    if paths:
        try:
            signed = await ctx.db.storage_sign_many(paths, ttl)
        except ProviderError:
            # Thumbnails are optional. The card can render its default image.
            pass
    cards = []
    for model in models:
        card = {**model, "parts": model["part_count"], "category": category}
        path = model.get("thumbnail_path")
        if path and (url := signed.get(path)):
            card["thumbnail_url"] = url
        cards.append(card)
    return cards


@router.get("/people/{handle}")
async def get_person(
    handle: str, ctx: Annotated[Context, Depends(optional_context)], offset: str = ""
) -> JSONResponse:
    profile = await _profile_by_handle(ctx, handle)
    person_id = profile["id"]
    followers, following, models = await asyncio.gather(
        ctx.db.count("follows", filters={"followed_id": f"eq.{person_id}"}),
        ctx.db.count("follows", filters={"follower_id": f"eq.{person_id}"}),
        # Even the owner sees only public uploads on this page.
        ctx.db.rows(
            "models", _CARD_FIELDS, filters={"owner_id": f"eq.{person_id}", "visibility": "eq.public"},
            order=_NEWEST_FIRST, limit=_PAGE_SIZE, offset=_page_offset(offset),
        ),
    )
    relationship = None
    if ctx.user is not None:
        relationship = await ctx.db.one(
            "follows", "followed_id", filters={"follower_id": f"eq.{ctx.user.id}", "followed_id": f"eq.{person_id}"}
        )
    return JSONResponse({
        "profile": _profile_payload(profile),
        "followers": followers,
        "following": following,
        "isFollowing": relationship is not None,
        "isOwner": ctx.user is not None and ctx.user.id == person_id,
        "models": await _model_cards(ctx, models, "Community", 300),
    }, headers=_NO_STORE)


async def _change_follow(ctx: Context, handle: str, following: bool) -> JSONResponse:
    assert ctx.user is not None
    target = await _profile_by_handle(ctx, handle, "id")
    if target["id"] == ctx.user.id:
        raise ApiError(400, "You cannot follow yourself.")
    pair = {"follower_id": ctx.user.id, "followed_id": target["id"]}
    try:
        if following:
            await ctx.db.insert("follows", pair)
        else:
            await ctx.db.delete("follows", filters={key: f"eq.{value}" for key, value in pair.items()})
    except ProviderError as exc:
        if exc.code in ("23503", "42501"):
            raise ApiError(400, "Could not update follow.") from exc
        if not (following and exc.code == "23505"):
            raise
    return JSONResponse({"following": following}, headers=_NO_STORE)


@router.post("/people/{handle}")
async def follow_person(handle: str, ctx: Annotated[Context, Depends(require_user)]) -> JSONResponse:
    return await _change_follow(ctx, handle, following=True)


@router.delete("/people/{handle}")
async def unfollow_person(handle: str, ctx: Annotated[Context, Depends(require_user)]) -> JSONResponse:
    return await _change_follow(ctx, handle, following=False)


@router.get("/activity/{id}")
async def get_activity(id: str, ctx: Annotated[Context, Depends(optional_context)]) -> JSONResponse:
    if not is_uuid(id):
        raise ApiError(404, "Profile not found.")
    # The invoker RPC lets the owner see their retained history; everyone else's
    # counts come only from models that are still public and visible under RLS.
    days = await ctx.db.rpc("get_upload_activity", {"profile_id": id})
    return JSONResponse({"days": days or []}, headers=_NO_STORE)


def _timestamp(value: object) -> datetime | None:
    if not isinstance(value, str):
        return None
    try:
        stamp = datetime.fromisoformat(value.replace("Z", "+00:00"))
    except ValueError:
        return None
    return stamp if stamp.tzinfo is not None else stamp.replace(tzinfo=timezone.utc)


async def _feed_events(ctx: Context, owners: str, seen: object) -> list[dict]:
    try:
        # Inner embed and model RLS recheck current visibility and blocks.
        events = await ctx.db.rows(
            "model_versions", "id,model_id,number,label,created_at,models!inner(title,visibility,owner_id)",
            filters={"models.visibility": "eq.public", "models.owner_id": owners}, order=_NEWEST_FIRST, limit=30,
        )
    except ProviderError:
        return []  # The optional inbox should not take down the feed.
    seen_at = _timestamp(seen)
    for event in events:
        created_at = _timestamp(event.get("created_at"))
        event["unread"] = seen_at is not None and created_at is not None and created_at > seen_at
    return events


@router.get("/feed")
async def get_feed(ctx: Annotated[Context, Depends(require_user)], offset: str = "") -> JSONResponse:
    assert ctx.user is not None
    user_filter = f"eq.{ctx.user.id}"
    follows, prefs = await asyncio.gather(
        ctx.db.rows("follows", "followed_id", filters={"follower_id": user_filter}, limit=1_000),
        ctx.db.one("profiles", "notify_following,notifications_seen_at", filters={"id": user_filter}),
    )
    prefs = prefs or {}
    enabled = prefs.get("notify_following") is True
    ids = [f["followed_id"] for f in follows if is_uuid(f.get("followed_id"))]
    if not ids:
        return JSONResponse({"models": [], "events": [], "enabled": enabled}, headers=_NO_STORE)
    owners = f"in.({','.join(ids)})"
    models = await ctx.db.rows(
        "models", filters={"visibility": "eq.public", "owner_id": owners},
        order=_NEWEST_FIRST, limit=_PAGE_SIZE, offset=_page_offset(offset),
    )
    cards = await _model_cards(ctx, models, "Following", 120)
    events = await _feed_events(ctx, owners, prefs.get("notifications_seen_at")) if enabled else []
    return JSONResponse({"models": cards, "events": events, "enabled": enabled}, headers=_NO_STORE)

"""HTTP dependencies: caller roles, authorization and bounded request parsing."""

import hmac
import json
import re
from dataclasses import dataclass, field, replace
from typing import Annotated, TypeGuard, TypeVar

import httpx
from fastapi import Depends, Request
from fastapi.security import HTTPAuthorizationCredentials, HTTPBearer
from pydantic import BaseModel, ValidationError
from starlette.datastructures import UploadFile
from starlette.exceptions import HTTPException
from starlette.requests import ClientDisconnect

from .cache import RevisionCache
from .config import Settings
from .errors import ApiError, ProviderError
from .provider import Provider

_UUID = re.compile(r"[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}", re.I | re.ASCII)
_BEARER = HTTPBearer(auto_error=False)


def is_uuid(value: object) -> TypeGuard[str]:
    return isinstance(value, str) and _UUID.fullmatch(value) is not None


@dataclass(frozen=True, slots=True)
class User:
    id: str
    email: str | None
    created_at: str | None


@dataclass(frozen=True, slots=True)
class Context:
    settings: Settings
    http: httpx.AsyncClient
    user: User | None = None
    _token: str | None = field(default=None, repr=False)
    revision_cache: RevisionCache | None = field(default=None, repr=False)

    @property
    def db(self) -> Provider:
        if not self.settings.configured:
            raise ApiError(503, "Cloud services are not configured.")
        return Provider(self.http, self.settings.supabase_url.rstrip("/"), self.settings.supabase_anon_key, self._token)

    @property
    def admin(self) -> Provider:
        if not self.settings.supabase_url or not self.settings.supabase_service_role_key:
            raise ApiError(503, "Cloud storage is not configured.")
        return Provider(self.http, self.settings.supabase_url.rstrip("/"), self.settings.supabase_service_role_key)


def _context(request: Request) -> Context:
    return Context(request.app.state.settings, request.app.state.http, revision_cache=request.app.state.revision_cache)


async def optional_context(
    request: Request, credentials: Annotated[HTTPAuthorizationCredentials | None, Depends(_BEARER)],
) -> Context:
    ctx = _context(request)
    if not request.headers.get("authorization"):
        return ctx
    if (credentials is None or len(credentials.credentials) > 16_384
            or not re.fullmatch(r"[A-Za-z0-9._~+/-]+=*", credentials.credentials)):
        raise ApiError(401, "Sign in required.")
    ctx = replace(ctx, _token=credentials.credentials)
    try:
        user = await ctx.db.auth_user()
    except ProviderError as exc:
        if exc.status in {400, 401, 403, 404}:
            raise ApiError(401, "Sign in required.") from None
        raise
    if not is_uuid(user.get("id")):
        raise ApiError(401, "Sign in required.")
    return replace(ctx, user=User(user["id"], user.get("email"), user.get("created_at")))


async def require_user(ctx: Annotated[Context, Depends(optional_context)]) -> Context:
    if ctx.user is None:
        raise ApiError(401, "Sign in required.")
    profile = await ctx.db.one("profiles", "deletion_requested_at", filters={"id": "eq." + ctx.user.id})
    if profile is None or profile.get("deletion_requested_at"):
        raise ApiError(403, "Account is unavailable.")
    return ctx


async def require_operator(request: Request) -> Context:
    ctx = _context(request)
    secret = ctx.settings.cron_secret
    provided = request.headers.get("authorization", "")
    if not secret or not hmac.compare_digest(provided.encode(), ("Bearer " + secret).encode()):
        raise ApiError(401, "Unauthorized")
    return ctx


async def visible_model(ctx: Context, model_id: object) -> dict:
    if not is_uuid(model_id):
        raise ApiError(404, "Model not found.")
    models = await ctx.db.rpc("get_visible_model", {"model_uuid": model_id})
    if not models:
        raise ApiError(404, "Model not found, or you do not have access.")
    if not isinstance(models, list) or not isinstance(models[0], dict):
        raise ProviderError()
    return models[0]


async def _read_body(request: Request, max_bytes: int, overflow: str) -> bytes:
    length = request.headers.get("content-length")
    if length is not None:
        if len(length) > 15 or not length.isascii() or not length.isdigit():
            raise ApiError(400, "Invalid request length.")
        if int(length) > max_bytes:
            raise ApiError(413, overflow)
    result = bytearray()
    try:
        async for chunk in request.stream():
            if len(result) + len(chunk) > max_bytes:
                raise ApiError(413, overflow)
            result.extend(chunk)
    except ClientDisconnect:
        raise ApiError(400, "The request ended early.") from None
    return bytes(result)


def _non_json_number(_value: str) -> None:
    raise ValueError("Non-finite JSON number")


async def json_body(request: Request, max_bytes: int = 262_144) -> dict:
    body = await _read_body(request, max_bytes, "Request too large.")
    try:
        data = json.loads(body.decode("utf-8"), parse_constant=_non_json_number)
    except (ValueError, RecursionError):
        raise ApiError(400, "Invalid JSON request.") from None
    if not isinstance(data, dict):
        raise ApiError(400, "Expected a JSON object.")
    return data


Model = TypeVar("Model", bound=BaseModel)


async def validated_body(request: Request, model: type[Model], max_bytes: int = 262_144) -> Model:
    data = await _read_body(request, max_bytes, "Request too large.")
    try:
        return model.model_validate_json(data)
    except ValidationError:
        raise ApiError(400, "Invalid request.") from None


async def upload_bytes(request: Request, field: str, limit: int, message: str) -> bytes:
    if request.headers.get("content-type", "").split(";", 1)[0].lower() != "multipart/form-data":
        raise ApiError(400, message)
    # Bound even a chunked request before passing it to the multipart parser.
    data = await _read_body(request, limit + 65_536, message)

    async def receive():
        return {"type": "http.request", "body": data, "more_body": False}

    bounded = Request(request.scope, receive)
    try:
        async with bounded.form(max_files=1, max_fields=0) as form:
            item = form.get(field)
            if not isinstance(item, UploadFile) or item.size is None or not 0 < item.size <= limit:
                raise ApiError(400, message)
            return await item.read(limit)
    except (HTTPException, ValueError):
        raise ApiError(400, message) from None

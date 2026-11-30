"""Caller-scoped durable jobs; HTTP never publishes directly to RabbitMQ."""

from datetime import datetime, timezone
from typing import Annotated, Literal
from uuid import UUID

from fastapi import APIRouter, Depends, Request
from fastapi.responses import JSONResponse
from pydantic import BaseModel, ConfigDict, Field, StringConstraints, ValidationError

from cadmium_api.deps import Context, is_uuid, json_body, require_user, visible_model
from cadmium_api.errors import ApiError, ProviderError
from cadmium_api.provider import owned_path
from .uploads import _storage_usage

router = APIRouter(tags=["jobs"])
JOB_COLUMNS = ("id,kind,status,stage,attempts,max_attempts,model_id,version_id,reservation_id,"
               "created_at,updated_at,completed_at,expires_at,error_code")
NOTIFICATION_COLUMNS = "id,job_id,kind,message,read_at,created_at"
_ERRORS = {
    "invalid_request": (400, "Check the job details."),
    "invalid_file": (400, "The uploaded file or manifest is invalid."),
    "reservation_unavailable": (409, "This upload reservation is unavailable. Check Jobs before trying again."),
    "idempotency_conflict": (409, "This request key already belongs to different details."),
    "quota_exceeded": (429, "Your background-job limit is reached. Wait for current work to finish."),
    "permission_revoked": (404, "The requested model or account is unavailable."),
    "revision_conflict": (409, "The model has a newer revision. Prepare a new revision request."),
    "dependency_unavailable": (503, "Processing is temporarily unavailable."),
}
Text = Annotated[str, StringConstraints(strip_whitespace=True, min_length=1, max_length=140)]
Tag = Annotated[str, StringConstraints(strip_whitespace=True, min_length=1, max_length=40)]


class Details(BaseModel):
    model_config = ConfigDict(extra="forbid")
    title: Text
    description: str = Field(default="", max_length=5000)
    tags: list[Tag] = Field(default_factory=list, max_length=12)
    visibility: Literal["private", "unlisted", "public"] = "private"


class ModelJob(BaseModel):
    model_config = ConfigDict(extra="forbid")
    kind: Literal["model"]
    requestKey: UUID
    reservationId: UUID
    details: Details


class DownloadJob(BaseModel):
    model_config = ConfigDict(extra="forbid")
    kind: Literal["download"]
    requestKey: UUID
    modelId: UUID
    versionId: UUID | None = None
    format: Literal["glb", "original"]


def enabled(ctx: Context) -> None:
    if not ctx.settings.jobs_enabled:
        raise ApiError(503, "Background jobs are not enabled on this deployment.")


def projection(row: dict) -> dict:
    return {column: row.get(column) for column in JOB_COLUMNS.split(",")}


async def caller_rpc(ctx: Context, name: str, args: dict):
    try:
        return await ctx.db.rpc(name, args)
    except ProviderError as exc:
        if exc.reason in _ERRORS:
            raise ApiError(*_ERRORS[exc.reason]) from None
        raise


async def own_job(ctx: Context, job_id: str) -> dict:
    enabled(ctx)
    if not is_uuid(job_id):
        raise ApiError(404, "Job not found.")
    assert ctx.user is not None
    row = await ctx.db.one("background_jobs", JOB_COLUMNS, filters={
        "id": f"eq.{job_id}", "owner_id": f"eq.{ctx.user.id}",
    })
    if row is None:
        raise ApiError(404, "Job not found.")
    return projection(row)


@router.get("/jobs/capabilities")
async def capabilities(request: Request) -> dict:
    settings = request.app.state.settings
    available = settings.jobs_enabled and settings.configured and bool(settings.supabase_service_role_key)
    if available:
        try:
            # Schema probe only: no broker publication, job recovery, or data mutation.
            ctx = Context(settings, request.app.state.http)
            await ctx.admin.rows("background_jobs", "id", limit=0)
        except (ApiError, ProviderError):
            available = False
    return {"enabled": available, "serverFormats": ["STEP", "STP"], "resumableUploads": available}


@router.post("/jobs", status_code=202)
async def enqueue(request: Request, ctx: Annotated[Context, Depends(require_user)]) -> JSONResponse:
    enabled(ctx)
    body = await json_body(request, 32768)
    try:
        parsed = ModelJob.model_validate(body) if body.get("kind") == "model" else DownloadJob.model_validate(body)
    except ValidationError:
        raise ApiError(400, "Invalid background-job request.") from None
    if isinstance(parsed, ModelJob):
        details = parsed.details.model_dump()
        if any("\x00" in text for text in [details["title"], details["description"], *details["tags"]]):
            raise ApiError(400, "Invalid model details.")
        # Counts actual pending original bytes too. Cross-system byte booking is not atomic.
        if await _storage_usage(ctx) > ctx.settings.storage_limit_bytes:
            raise ApiError(400, "Storage allowance exceeded. Remove unused files before queuing more work.")
        row = await caller_rpc(ctx, "enqueue_model_job", {
            "p_reservation": str(parsed.reservationId), "p_request_key": str(parsed.requestKey), "p_details": details,
        })
    else:
        row = await caller_rpc(ctx, "enqueue_download_job", {
            "p_model": str(parsed.modelId), "p_version": str(parsed.versionId) if parsed.versionId else None,
            "p_format": parsed.format, "p_request_key": str(parsed.requestKey),
        })
    if not isinstance(row, dict) or not is_uuid(row.get("id")):
        raise ProviderError()
    return JSONResponse({"job": projection(row)}, status_code=202)


@router.get("/jobs")
async def list_jobs(ctx: Annotated[Context, Depends(require_user)]) -> dict:
    enabled(ctx)
    assert ctx.user is not None
    rows = await ctx.db.rows("background_jobs", JOB_COLUMNS, filters={"owner_id": f"eq.{ctx.user.id}"},
                             order="created_at.desc,id.desc", limit=50)
    return {"jobs": [projection(row) for row in rows]}


@router.get("/jobs/{job_id}")
async def get_job(job_id: str, ctx: Annotated[Context, Depends(require_user)]) -> dict:
    return {"job": await own_job(ctx, job_id)}


@router.post("/jobs/{job_id}/cancel")
async def cancel_job(job_id: str, ctx: Annotated[Context, Depends(require_user)]) -> dict:
    await own_job(ctx, job_id)
    row = await caller_rpc(ctx, "cancel_background_job", {"p_job": job_id})
    if not isinstance(row, dict):
        raise ApiError(404, "Job not found.")
    return {"job": projection(row)}


@router.get("/jobs/{job_id}/download")
async def job_download(job_id: str, ctx: Annotated[Context, Depends(require_user)]) -> dict:
    safe = await own_job(ctx, job_id)
    if safe["status"] == "expired":
        raise ApiError(410, "This prepared download has expired.")
    if safe["status"] != "succeeded" or safe["kind"] != "download":
        raise ApiError(409, "The download is not ready.")
    try:
        expiry = datetime.fromisoformat(safe["expires_at"].replace("Z", "+00:00"))
        if expiry <= datetime.now(timezone.utc):
            raise ApiError(410, "This prepared download has expired.")
    except (TypeError, ValueError, AttributeError):
        raise ProviderError() from None
    current = await visible_model(ctx, safe["model_id"])
    assert ctx.user is not None
    # Only after caller visibility succeeds may internal output metadata be read.
    internal = await ctx.admin.one("background_jobs", "result,input,lease_token", filters={
        "id": f"eq.{job_id}", "owner_id": f"eq.{ctx.user.id}", "status": "eq.succeeded",
    })
    revision = await ctx.admin.one("model_versions", "glb_path,original_path,source_files", filters={
        "id": f"eq.{safe['version_id']}", "model_id": f"eq.{current['id']}",
    })
    if not internal or not revision:
        raise ApiError(404, "The requested model revision is unavailable.")
    result = internal.get("result") or {}
    path, archive = result.get("path"), result.get("archive")
    fmt = (internal.get("input") or {}).get("format")
    if archive is True:
        valid = fmt == "original" and path == f"{ctx.user.id}/jobs/{job_id}/{internal['lease_token']}/export.zip"
    else:
        expected = revision["glb_path"] if fmt == "glb" else revision["original_path"]
        valid = (archive is False and path == expected and owned_path(path, current["owner_id"])
                 and (fmt == "glb" or fmt == "original" and len(revision.get("source_files") or []) <= 1))
    filename = result.get("filename")
    if not valid or not isinstance(filename, str) or not 1 <= len(filename) <= 200 or any(c in filename for c in "\r\n/\\\x00"):
        raise ProviderError()
    return {"url": await ctx.admin.storage_sign(path, 60, download=True), "filename": filename}


@router.get("/notifications")
async def notifications(ctx: Annotated[Context, Depends(require_user)]) -> dict:
    enabled(ctx)
    assert ctx.user is not None
    owner = {"owner_id": f"eq.{ctx.user.id}"}
    rows = await ctx.db.rows("notifications", NOTIFICATION_COLUMNS, filters=owner, order="created_at.desc,id.desc", limit=50)
    unread = await ctx.db.count("notifications", filters={**owner, "read_at": "is.null"})
    return {"notifications": rows, "unread": unread}


@router.post("/notifications/{notification_id}/read")
async def read_notification(notification_id: str, ctx: Annotated[Context, Depends(require_user)]) -> dict:
    enabled(ctx)
    if not is_uuid(notification_id) or not await caller_rpc(ctx, "read_job_notification", {"p_notification": notification_id}):
        raise ApiError(404, "Notification not found.")
    return {"read": True}

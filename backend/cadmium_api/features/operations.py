"""Operator dashboard and bounded cleanup using the existing SQL job leases.

The reference scans and exact-ID probes are not a transaction with Storage.
The 48-hour sweep grace (vs. 24-hour finalize eligibility), fresh probes and
immutable upload keys narrow races; an already in-flight writer is not fenced
by the schema. Run one destructive scheduler when switching from Next.
"""

import asyncio
from collections.abc import Awaitable, Callable
from datetime import datetime, timedelta, timezone
from time import monotonic
from typing import Annotated, Any

from fastapi import APIRouter, Depends, Request
from fastapi.routing import APIRoute
from starlette.responses import JSONResponse, Response

from cadmium_api.deps import Context, is_uuid, json_body, require_operator
from cadmium_api.errors import ApiError, ProviderError
from cadmium_api.features.account import safe_storage_path
from cadmium_api.features.media import CloudinaryError, delete_avatar
from cadmium_api.provider import asset_paths


class _OperatorRoute(APIRoute):
    def get_route_handler(self) -> Callable[[Request], Awaitable[Response]]:
        handler = super().get_route_handler()

        async def dispatch(request: Request) -> Response:
            try:
                return await handler(request)
            except ApiError as exc:
                if exc.status != 401:
                    raise
                # Next used an empty 401 for /operations, JSON for /maintenance.
                if self.path.endswith("/operations"):
                    return Response(status_code=401)
                return JSONResponse({"error": "Unauthorized"}, status_code=401)

        return dispatch


router = APIRouter(tags=["operations"], route_class=_OperatorRoute)

_NO_STORE = {"Cache-Control": "no-store"}
_PATH_COLUMNS = "id,original_path,glb_path,thumbnail_path,source_files"
_SCAN_PAGE = 500
_SCAN_LIMIT = 100_000
_STORAGE_PAGE = 1000
_STORAGE_LIST_PAGES = 250
_STORAGE_DEPTH = 24
_REMOVE_BATCH = 100
_RESERVATION_FILES = 100
_ACCOUNT_FILES = 5000
_MAX_JOB_PATHS = 20_000


class _MaintenanceError(RuntimeError):
    pass


def _now() -> datetime:
    return datetime.now(timezone.utc)


@router.get("/operations")
async def operations_status(ctx: Annotated[Context, Depends(require_operator)]) -> JSONResponse:
    admin = ctx.admin

    async def query(table: str, columns: str, **options: Any) -> list[dict] | None:
        try:
            return await admin.rows(table, columns, **options)
        except ProviderError:
            # Match the former client's per-query null on failure. Never expose
            # the underlying error or return a broader set of columns instead.
            return None

    reports, jobs, errors = await asyncio.gather(
        query(
            "reports", "id,model_id,reported_user,reason,status,created_at",
            filters={"status": "eq.open"}, order="created_at.asc,id.asc", limit=100,
        ),
        query(
            "maintenance_jobs", "kind,status,attempts,created_at",
            filters={"status": "neq.done"}, order="created_at.asc,id.asc", limit=100,
        ),
        query(
            "client_error_counts", "day,code,count",
            filters={"day": "gte." + (_now().date() - timedelta(days=7)).isoformat()},
            order="day.desc,code.asc,user_id.asc", limit=1000,
        ),
    )
    return JSONResponse({"reports": reports, "pendingJobs": jobs, "errorCounts": errors}, headers=_NO_STORE)


@router.post("/operations")
async def moderate_report(request: Request, ctx: Annotated[Context, Depends(require_operator)]) -> JSONResponse:
    body = await json_body(request, max_bytes=8192)
    report_id, status = body.get("id"), body.get("status")
    if not isinstance(report_id, str) or status not in ("resolved", "dismissed"):
        return JSONResponse({"error": "Invalid moderation action"}, status_code=400)
    if not is_uuid(report_id):
        return JSONResponse({"updated": False}, status_code=400, headers=_NO_STORE)
    try:
        await ctx.admin.update("reports", {"status": status}, filters={"id": "eq." + report_id})
    except ProviderError:
        return JSONResponse({"updated": False}, status_code=400, headers=_NO_STORE)
    return JSONResponse({"updated": True}, headers=_NO_STORE)


async def _list_storage(ctx: Context, owner: str, prefix: str, limit: int) -> tuple[list[str], bool]:
    """Return owner-validated object keys and whether this bounded walk finished."""
    if not is_uuid(owner) or (prefix != owner and not safe_storage_path(prefix, owner)):
        raise _MaintenanceError("Invalid storage scope")
    admin = ctx.admin
    paths: dict[str, None] = {}
    pages = 0

    async def walk(folder: str, depth: int) -> bool:
        nonlocal pages
        if depth > _STORAGE_DEPTH:
            return False
        offset = 0
        while True:
            if pages >= _STORAGE_LIST_PAGES:
                return False
            rows = await admin.storage_list(folder, limit=_STORAGE_PAGE, offset=offset)
            pages += 1
            for row in rows:
                name = row.get("name")
                if not isinstance(name, str) or "/" in name:
                    raise _MaintenanceError("Invalid storage listing")
                path = f"{folder}/{name}"
                if not safe_storage_path(path, owner):
                    raise _MaintenanceError("Invalid storage listing")
                if row.get("id") is None:
                    if not await walk(path, depth + 1):
                        return False
                else:
                    paths[path] = None
                    if len(paths) >= limit:
                        return False
            if len(rows) < _STORAGE_PAGE:
                return True
            offset += len(rows)

    complete = await walk(prefix, 0)
    return list(paths), complete


async def _referenced_paths(ctx: Context, candidates: set[str]) -> set[str]:
    """Scan all current and retained paths, remembering only candidate matches."""
    if not candidates:
        return set()
    found: set[str] = set()
    admin = ctx.admin
    for table in ("model_versions", "models"):
        cursor: str | None = None
        scanned = 0
        while True:
            # Keyset pagination cannot skip unrelated rows due to deletions ahead
            # of an offset; no unlocked multi-request scan is a DB snapshot.
            filters = {"id": "gt." + cursor} if cursor else None
            rows = await admin.rows(table, _PATH_COLUMNS, filters=filters, order="id.asc", limit=_SCAN_PAGE)
            if not rows:
                break
            next_id = rows[-1].get("id")
            scanned += len(rows)
            if not is_uuid(next_id) or (cursor is not None and next_id <= cursor) or scanned > _SCAN_LIMIT:
                raise _MaintenanceError("Could not complete path protection scan")
            for row in rows:
                found.update(path for path in asset_paths(row) if path in candidates)
            if found == candidates:
                return found
            cursor = next_id
    return found


async def _model_exists(ctx: Context, model_id: str) -> bool:
    return await ctx.admin.one("models", "id", filters={"id": "eq." + model_id}) is not None


async def _close_reservation(ctx: Context, owner: str, reservation: str) -> None:
    await ctx.admin.update(
        "upload_reservations", {"finalized": True},
        filters={"id": "eq." + reservation, "user_id": "eq." + owner, "finalized": "eq.false"},
    )


async def _sweep_reservations(ctx: Context, dry_run: bool, deadline: float) -> int:
    admin = ctx.admin
    expired = await admin.rows(
        "upload_reservations", "id,user_id",
        filters={"finalized": "eq.false", "created_at": "lt." + (_now() - timedelta(hours=48)).isoformat()},
        order="created_at.asc,id.asc", limit=100,
    )
    listed: list[tuple[str, str, list[str], bool]] = []
    for row in expired:
        if monotonic() >= deadline:
            break
        reservation, owner = row.get("id"), row.get("user_id")
        if not is_uuid(reservation) or not is_uuid(owner):
            raise _MaintenanceError("Invalid expired reservation")
        # Initial finalize uses the reservation UUID as models.id, but the INSERT
        # and finalized flag are separate in the legacy uploader.
        if await _model_exists(ctx, reservation):
            if not dry_run:
                await _close_reservation(ctx, owner, reservation)
            continue
        paths, complete = await _list_storage(ctx, owner, f"{owner}/{reservation}", _RESERVATION_FILES + 1)
        listed.append((reservation, owner, paths[:_RESERVATION_FILES], complete))

    protected = await _referenced_paths(ctx, {path for _, _, paths, _ in listed for path in paths})
    queued = 0
    for reservation, owner, paths, complete in listed:
        if monotonic() >= deadline:
            break
        eligible = [path for path in paths if path not in protected]
        if eligible:
            existing = await admin.one(
                "maintenance_jobs", "id",
                filters={"kind": "eq.storage", "user_id": "eq." + owner,
                         "subject_id": "eq." + reservation, "status": "neq.done"},
            )
            if await _model_exists(ctx, reservation):
                if not dry_run:
                    await _close_reservation(ctx, owner, reservation)
                continue
            if existing is not None:
                continue
            if not dry_run:
                # Persist first: interruption before the finalized flag may cause
                # an idempotent duplicate job, not forgotten cleanup. There is no
                # uniqueness constraint/transaction spanning these REST calls.
                await admin.insert("maintenance_jobs", {
                    "kind": "storage", "user_id": owner, "subject_id": reservation, "paths": eligible,
                })
            queued += len(eligible)
        if complete and not dry_run:
            await _close_reservation(ctx, owner, reservation)
    return queued


def _job_paths(job: dict) -> list:
    paths = job.get("paths")
    if not isinstance(paths, list) or len(paths) > _MAX_JOB_PATHS:
        raise _MaintenanceError("Invalid maintenance paths")
    return paths


async def _remove_paths(ctx: Context, paths: list[str], stats: dict[str, int | bool]) -> None:
    for offset in range(0, len(paths), _REMOVE_BATCH):
        batch = paths[offset : offset + _REMOVE_BATCH]
        await ctx.admin.storage_remove(batch)
        stats["removedFiles"] += len(batch)


async def _eligible_storage_paths(
    ctx: Context, job: dict, paths: list[str], protected: set[str]
) -> list[str]:
    targets = [path for path in paths if path not in protected]
    subject = job.get("subject_id")
    if targets and is_uuid(subject):
        # This also guards already-queued orphan jobs made by an older runner.
        prefix = f"{job['user_id']}/{subject}/"
        if any(path.startswith(prefix) for path in targets) and await _model_exists(ctx, subject):
            targets = [path for path in targets if not path.startswith(prefix)]
    return targets


async def _deletion_profile(ctx: Context, owner: str) -> dict | None:
    profile = await ctx.admin.one("profiles", "deletion_requested_at,avatar_public_id", filters={"id": "eq." + owner})
    if profile is not None and not profile.get("deletion_requested_at"):
        raise _MaintenanceError("Deletion is not requested")
    return profile


async def _clean_account(ctx: Context, owner: str, stats: dict[str, int | bool]) -> None:
    # An absent profile is expected if a previous Auth deletion already cascaded.
    # A present profile must be disabled before any owned data may be removed.
    await _deletion_profile(ctx, owner)
    paths, _ = await _list_storage(ctx, owner, owner, _ACCOUNT_FILES)
    await _remove_paths(ctx, paths, stats)
    remaining, complete = await _list_storage(ctx, owner, owner, 1)
    if remaining or not complete:
        raise _MaintenanceError("More account objects remain")
    profile = await _deletion_profile(ctx, owner)
    if profile is not None:
        await delete_avatar(ctx, profile.get("avatar_public_id"), owner)
        await ctx.admin.auth_delete_user(owner)


async def _clean_avatar(ctx: Context, job: dict, owner: str) -> None:
    profile = await ctx.admin.one("profiles", "avatar_public_id", filters={"id": "eq." + owner})
    current = profile.get("avatar_public_id") if profile is not None else None
    for public_id in _job_paths(job):
        if public_id != current:
            await delete_avatar(ctx, public_id, owner)


async def _process_jobs(ctx: Context, stats: dict[str, int | bool], deadline: float) -> None:
    admin = ctx.admin
    jobs = await admin.rows("maintenance_jobs", filters={"status": "eq.pending"}, order="created_at.asc,id.asc", limit=50)
    storage_paths: dict[str, list[str]] = {}
    for job in jobs:
        if job.get("kind") != "storage":
            continue
        job_id, owner = job.get("id"), job.get("user_id")
        if is_uuid(job_id) and is_uuid(owner):
            try:
                storage_paths[job_id] = list(dict.fromkeys(path for path in _job_paths(job) if safe_storage_path(path, owner)))
            except _MaintenanceError:
                pass  # Malformed jobs are counted as failures after claim, never deleted.
    protected = await _referenced_paths(ctx, {path for paths in storage_paths.values() for path in paths})

    for job in jobs:
        if monotonic() >= deadline:
            break
        job_id = job.get("id")
        paths = storage_paths.get(job_id) if isinstance(job_id, str) else None
        if stats["dryRun"]:
            if paths is not None:
                stats["removedFiles"] += len(await _eligible_storage_paths(ctx, job, paths, protected))
            continue

        attempts = job.get("attempts")
        if not is_uuid(job_id) or type(attempts) is not int or not 0 <= attempts < 2**31 - 1:
            stats["failedJobs"] += 1
            continue
        owner = job.get("user_id")
        scope = {"id": "eq." + job_id}
        claimed = await admin.update(
            "maintenance_jobs", {"status": "running", "attempts": attempts + 1, "updated_at": _now().isoformat()},
            filters={**scope, "status": "eq.pending", "attempts": f"eq.{attempts}"}, returning=True,
        )
        if not claimed:
            continue
        lease = {**scope, "status": "eq.running", "attempts": f"eq.{attempts + 1}"}
        try:
            if not is_uuid(owner):
                raise _MaintenanceError("Invalid maintenance owner")
            if job.get("kind") == "account":
                await _clean_account(ctx, owner, stats)
            elif job.get("kind") == "avatar":
                await _clean_avatar(ctx, job, owner)
            elif job.get("kind") == "storage" and paths is not None:
                await _remove_paths(ctx, await _eligible_storage_paths(ctx, job, paths, protected), stats)
            else:
                raise _MaintenanceError("Invalid maintenance job")
        except (_MaintenanceError, ProviderError, CloudinaryError):
            await admin.update("maintenance_jobs", {"status": "pending", "updated_at": _now().isoformat()}, filters=lease)
            stats["failedJobs"] += 1
        else:
            done = await admin.update(
                "maintenance_jobs", {"status": "done", "updated_at": _now().isoformat()}, filters=lease, returning=True,
            )
            stats["completedJobs" if done else "failedJobs"] += 1


async def maintenance_run(ctx: Context, *, dry_run: bool = False) -> dict[str, int | bool]:
    deadline = monotonic() + 200
    stats: dict[str, int | bool] = {"queued": 0, "removedFiles": 0, "completedJobs": 0, "failedJobs": 0, "dryRun": dry_run}
    stats["queued"] = await _sweep_reservations(ctx, dry_run, deadline)
    if monotonic() < deadline:
        await _process_jobs(ctx, stats, deadline)
    if not dry_run:
        # Reclaim after processing, so these jobs are not picked up on this run.
        admin = ctx.admin
        now = _now()
        purge = now - timedelta(days=30)
        await admin.update(
            "maintenance_jobs", {"status": "pending"},
            filters={"status": "eq.running", "updated_at": "lt." + (now - timedelta(hours=1)).isoformat()},
        )
        await admin.delete("client_error_counts", filters={"day": "lt." + purge.date().isoformat()})
        await admin.delete("maintenance_jobs", filters={"status": "eq.done", "updated_at": "lt." + purge.isoformat()})
    return stats


@router.get("/maintenance")
async def maintenance(request: Request, ctx: Annotated[Context, Depends(require_operator)]) -> JSONResponse:
    dry_run = request.query_params.getlist("dryRun")[:1] == ["true"]
    try:
        async with asyncio.timeout(240):
            stats = await maintenance_run(ctx, dry_run=dry_run)
    except (ApiError, ProviderError, _MaintenanceError, TimeoutError):
        return JSONResponse({"error": "Maintenance failed. Review sanitized operator metrics."}, status_code=503)
    return JSONResponse(stats, headers=_NO_STORE)

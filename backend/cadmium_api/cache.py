"""Optional cache-aside layer for listed-public model revision summaries only."""

import asyncio
import hashlib
import logging
from collections.abc import Awaitable, Callable
from time import monotonic
from typing import Annotated

from pydantic import BaseModel, ConfigDict, Field, StringConstraints, TypeAdapter, ValidationError
from pydantic_core import PydanticSerializationError
from redis.asyncio import Redis
from redis.asyncio.retry import Retry
from redis.backoff import NoBackoff
from redis.exceptions import RedisError

from .config import Settings
from .provider import Rows
from .validation import Vec3

_LOG = logging.getLogger(__name__)
_IO_BUDGET = 0.15  # Seconds per command, including connection/pool work.
_COOLDOWN = 5.0
_MAX_BYTES = 256 * 1024
REVISION_HISTORY_LIMIT = 1_000


class _RevisionSummary(BaseModel):
    # The names here also define the database projection. No signed URLs, object
    # keys, owner fields, or whole response can enter this cache.
    model_config = ConfigDict(strict=True, extra="forbid")
    id: Annotated[str, StringConstraints(pattern=r"^[a-fA-F0-9]{8}-[a-fA-F0-9]{4}-[a-fA-F0-9]{4}-[a-fA-F0-9]{4}-[a-fA-F0-9]{12}$")]
    number: Annotated[int, Field(ge=1)]
    label: Annotated[str, StringConstraints(min_length=1, max_length=80)]
    notes: Annotated[str, StringConstraints(max_length=2_000)]
    created_at: Annotated[str, StringConstraints(min_length=1, max_length=64)]
    part_count: Annotated[int, Field(ge=0)]
    tri_count: Annotated[int, Field(ge=0)]
    bbox: Vec3 | None


REVISION_COLUMNS = ",".join(_RevisionSummary.model_fields)
_SUMMARIES = TypeAdapter(Annotated[list[_RevisionSummary], Field(min_length=1, max_length=REVISION_HISTORY_LIMIT)])


def _matches_snapshot(revisions: list[_RevisionSummary], current_version: int) -> bool:
    return revisions[0].number == current_version and all(
        newer.number > older.number for newer, older in zip(revisions, revisions[1:])
    )


class RevisionCache:
    """One async Redis client/pool per FastAPI process. Not an authorization layer."""

    def __init__(self, client: Redis, settings: Settings) -> None:
        self._client = client
        self._ttl = settings.redis_ttl_seconds
        project = hashlib.sha256(settings.supabase_url.rstrip("/").encode()).hexdigest()[:16]
        self._prefix = f"cadmium:{settings.redis_namespace}:{project}:public-revisions:v1"
        self._skip_until = 0.0

    @classmethod
    def connect(cls, settings: Settings) -> "RevisionCache | None":
        if not settings.redis_url:
            return None
        # from_url builds the client but does not connect until the first GET/SET.
        client = Redis.from_url(
            settings.redis_url,
            socket_connect_timeout=_IO_BUDGET,
            socket_timeout=_IO_BUDGET,
            retry=Retry(NoBackoff(), 0),
            max_connections=16,
        )
        return cls(client, settings)

    async def aclose(self) -> None:
        await self._client.aclose()

    def key_for(self, model_id: str, current_version: int) -> str:
        return f"{self._prefix}:{model_id.lower()}:{current_version}"

    def _pause_redis(self) -> None:
        now = monotonic()
        if now >= self._skip_until:
            _LOG.warning("Redis revision cache unavailable; using Supabase for the next few seconds.")
            self._skip_until = now + _COOLDOWN

    async def get_or_load(
        self, model_id: str, current_version: int, load_from_db: Callable[[], Awaitable[Rows]],
    ) -> Rows:
        # A failing cache is optional; don't add a timeout to every request.
        if monotonic() < self._skip_until:
            return await load_from_db()
        key = self.key_for(model_id, current_version)
        try:
            async with asyncio.timeout(_IO_BUDGET):
                raw = await self._client.get(key)
        except (RedisError, TimeoutError, OSError):
            self._pause_redis()
            return await load_from_db()

        if raw is not None and len(raw) <= _MAX_BYTES:
            try:
                saved = _SUMMARIES.validate_json(raw)
                if _matches_snapshot(saved, current_version):
                    return [revision.model_dump() for revision in saved]
            except ValidationError:
                pass  # An old or malformed value behaves like a miss.

        rows = await load_from_db()
        try:
            checked = _SUMMARIES.validate_python(rows)
            if not _matches_snapshot(checked, current_version):
                return rows
            payload = _SUMMARIES.dump_json(checked)
        except (ValidationError, PydanticSerializationError):
            # Don't change what the existing API returns if a legacy row has a
            # different shape or the current snapshot has no revision rows.
            return rows
        if len(payload) <= _MAX_BYTES and monotonic() >= self._skip_until:
            try:
                async with asyncio.timeout(_IO_BUDGET):
                    await self._client.set(key, payload, ex=self._ttl)
            except (RedisError, TimeoutError, OSError):
                self._pause_redis()
        return rows

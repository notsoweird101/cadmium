"""Redis cache contract tests. All Supabase traffic is replaced by a local HTTP fixture."""

import asyncio
import json
import os
import socket
import time
from dataclasses import replace
from urllib.parse import urlsplit
from uuid import uuid4

import httpx
import pytest
from fastapi.testclient import TestClient
from redis import Redis as SyncRedis
from redis.exceptions import ConnectionError as RedisConnectionError

from cadmium_api import cache as cache_module
from cadmium_api.cache import REVISION_COLUMNS, RevisionCache
from cadmium_api.config import Settings
from cadmium_api.main import create_app

MODEL = "11111111-1111-4111-8111-111111111111"
OWNER = "22222222-2222-4222-8222-222222222222"
OTHER = "33333333-3333-4333-8333-333333333333"
URL = f"/api/models/{MODEL}"
PATH = f"{OWNER}/{MODEL}/model.glb"
OWNER_TOKEN = {"Authorization": "Bearer fixture-owner"}
OTHER_TOKEN = {"Authorization": "Bearer fixture-other"}


def revision(number: int) -> dict:
    return {"id": f"44444444-4444-4444-8444-{number:012d}", "number": number, "label": f"Revision {number}",
            "notes": "Public release notes", "created_at": "2026-11-26T00:00:00Z", "part_count": 2,
            "tri_count": 100, "bbox": [2, 3, 4]}


class SupabaseFixture:
    def __init__(self) -> None:
        self.visibility = "public"
        self.version = 1
        self.allowed = True
        self.block_other = False
        self.check_failed = False
        self.visibility_reads = 0
        self.version_reads = 0
        self.signs = 0
        self.annotation_reads = 0
        self.exact_revision_reads = 0
        self.extra_revision_field = False

    def __call__(self, request: httpx.Request) -> httpx.Response:
        path = request.url.path
        token = request.headers.get("Authorization")
        assert request.url.host == "fixture.test"
        if path == "/auth/v1/user":
            assert token in {OWNER_TOKEN["Authorization"], OTHER_TOKEN["Authorization"]}
            return httpx.Response(200, json={"id": OWNER if token == OWNER_TOKEN["Authorization"] else OTHER})
        if path.endswith("/get_visible_model"):
            self.visibility_reads += 1
            assert json.loads(request.content) == {"model_uuid": MODEL}
            assert request.headers["apikey"] == "guest-key"
            if self.check_failed:
                return httpx.Response(503, json={"error": "provider failure"})
            owner = token == OWNER_TOKEN["Authorization"]
            other_blocked = self.block_other and token == OTHER_TOKEN["Authorization"]
            if not self.allowed or other_blocked or (self.visibility == "private" and not owner):
                return httpx.Response(200, json=[])
            return httpx.Response(200, json=[{"id": MODEL, "owner_id": OWNER, "visibility": self.visibility,
                "version_number": self.version, "glb_path": PATH, "original_path": PATH}])
        if path == "/rest/v1/model_versions":
            params = request.url.params
            assert params["model_id"] == "eq." + MODEL
            if "id" in params:
                self.exact_revision_reads += 1
                assert request.headers["apikey"] == "service-key"
                record = next((revision(n) for n in range(1, self.version + 1) if params["id"] == "eq." + revision(n)["id"]), None)
                return httpx.Response(200, json=[{**record, "glb_path": PATH, "original_path": PATH}] if record else [])
            self.version_reads += 1
            assert params["select"] == REVISION_COLUMNS and params["order"] == "number.desc"
            if self.visibility == "public":
                assert request.headers["apikey"] == "guest-key"
                assert params["number"] == f"lte.{self.version}"
            else:
                assert request.headers["apikey"] == "service-key"
            rows = [revision(n) for n in range(self.version, 0, -1)]
            if self.extra_revision_field:
                rows[0]["internal_only"] = "do not copy to redis"
            return httpx.Response(200, json=rows)
        if path == "/rest/v1/annotations":
            self.annotation_reads += 1
            return httpx.Response(200, json=[])
        if path == "/rest/v1/profiles":
            return httpx.Response(200, json=[{"username": "Fixture Maker", "handle": None}])
        self.signs += 1
        url = f"/object/sign/models/{PATH}?token=fixture-{self.signs}"
        if path == "/storage/v1/object/sign/models":
            return httpx.Response(200, json=[{"path": PATH, "signedURL": url}])
        assert path == "/storage/v1/object/sign/models/" + PATH
        return httpx.Response(200, json={"signedURL": url})


class MemoryRedis:
    def __init__(self) -> None:
        self.values: dict[str, bytes] = {}
        self.gets: list[str] = []
        self.sets: list[tuple[str, int]] = []
        self.closed = False
        self.hang = False
        self.fail_writes = False

    async def get(self, key: str) -> bytes | None:
        self.gets.append(key)
        if self.hang:
            await asyncio.sleep(10)
        return self.values.get(key)

    async def set(self, key: str, data: bytes, *, ex: int) -> bool:
        self.sets.append((key, ex))
        if self.fail_writes:
            raise RedisConnectionError("pretend sensitive upstream connection string")
        self.values[key] = data
        return True

    async def aclose(self) -> None:
        self.closed = True


@pytest.fixture
def fake_redis(monkeypatch: pytest.MonkeyPatch) -> MemoryRedis:
    redis = MemoryRedis()
    monkeypatch.setattr(cache_module.Redis, "from_url", lambda *_args, **_kwargs: redis)
    return redis


def settings(**options) -> Settings:
    return Settings(supabase_url="https://fixture.test", supabase_anon_key="guest-key",
                    supabase_service_role_key="service-key", **options)


def api(source: SupabaseFixture, config: Settings) -> TestClient:
    return TestClient(create_app(config, transport=httpx.MockTransport(source)))


def test_cache_is_opt_in(fake_redis: MemoryRedis):
    provider = SupabaseFixture()
    with api(provider, settings()) as client:
        assert client.app.state.revision_cache is None
        assert client.get(URL).status_code == client.get(URL).status_code == 200
    assert provider.version_reads == 2
    assert not fake_redis.gets and not fake_redis.closed


def test_hit_skips_revision_query_but_permissions_and_signing_are_live(fake_redis: MemoryRedis):
    provider = SupabaseFixture()
    with api(provider, settings(redis_url="redis://127.0.0.1:16379/0")) as client:
        first, repeated = client.get(URL), client.get(URL, headers=OTHER_TOKEN)
        assert first.status_code == repeated.status_code == 200
        assert first.json()["versions"] == repeated.json()["versions"] == [revision(1)]
        assert first.json()["glbUrl"] != repeated.json()["glbUrl"]
        assert repeated.headers["cache-control"] == "private, no-store"
        key = client.app.state.revision_cache.key_for(MODEL, 1)
    assert fake_redis.closed
    assert fake_redis.gets == [key, key] and fake_redis.sets == [(key, 60)]
    assert provider.version_reads == 1 and provider.visibility_reads == provider.annotation_reads == 2
    assert set(json.loads(fake_redis.values[key])[0]) == set(REVISION_COLUMNS.split(","))
    assert PATH.encode() not in fake_redis.values[key]


def test_privacy_changes_bypass_or_deny_even_when_redis_has_the_old_public_value(fake_redis: MemoryRedis):
    provider = SupabaseFixture()
    with api(provider, settings(redis_url="redis://127.0.0.1:16379")) as client:
        assert client.get(URL).status_code == 200
        provider.block_other = True
        assert client.get(URL, headers=OTHER_TOKEN).status_code == 404
        provider.visibility = "unlisted"
        assert client.get(URL).status_code == 200  # Known link, but no shared cache.
        provider.visibility = "private"
        assert client.get(URL).status_code == 404
        assert client.get(URL, headers=OWNER_TOKEN).status_code == 200  # Owner reads uncached.
        provider.visibility = "public"
        provider.allowed = False  # Deleted model/owner no longer visible.
        assert client.get(URL).status_code == 404
        provider.check_failed = True
        assert client.get(URL).status_code == 503  # No Redis shortcut around a failed permission check.
    assert provider.visibility_reads == 7 and provider.version_reads == 3
    assert len(fake_redis.gets) == len(fake_redis.sets) == 1
    assert len(fake_redis.values) == 1  # Old value may remain until TTL; none of the later requests used it.


def test_new_revision_switches_keys_and_exact_older_detail_stays_live(fake_redis: MemoryRedis):
    provider = SupabaseFixture()
    with api(provider, settings(redis_url="redis://127.0.0.1:16379")) as client:
        assert client.get(URL).json()["record"]["version_id"] == revision(1)["id"]
        provider.version = 2
        assert client.get(URL).json()["versions"] == [revision(2), revision(1)]
        past = client.get(URL, params={"version": revision(1)["id"]}).json()
        assert past["record"]["version_id"] == revision(1)["id"]
        assert past["versions"][0]["id"] == revision(2)["id"]
        assert client.get(URL, params={"version": "bad"}).status_code == 404
    assert provider.version_reads == 2 and provider.exact_revision_reads == 1
    assert len(fake_redis.values) == 2
    assert fake_redis.gets[0].endswith(":1") and fake_redis.gets[1:] == [fake_redis.gets[1]] * 2
    assert fake_redis.gets[1].endswith(":2")


def test_bad_json_is_refilled_but_mismatched_db_schema_is_never_cached(fake_redis: MemoryRedis):
    provider = SupabaseFixture()
    with api(provider, settings(redis_url="redis://127.0.0.1:16379")) as client:
        key = client.app.state.revision_cache.key_for(MODEL, 1)
        fake_redis.values[key] = b"broken JSON"
        assert client.get(URL).json()["versions"] == [revision(1)]
        assert json.loads(fake_redis.values[key])[0]["number"] == 1
        provider.version = 2
        provider.extra_revision_field = True
        assert client.get(URL).status_code == client.get(URL).status_code == 200
    assert provider.version_reads == 3
    assert fake_redis.sets == [(key, 60)]


def test_timeout_falls_back_then_probes_after_cooldown(fake_redis: MemoryRedis, monkeypatch: pytest.MonkeyPatch):
    provider = SupabaseFixture()
    clock = [10.0]
    monkeypatch.setattr(cache_module, "monotonic", lambda: clock[0])
    fake_redis.hang = True
    with api(provider, settings(redis_url="redis://127.0.0.1:16379")) as client:
        start = time.monotonic()
        assert client.get(URL).status_code == 200
        assert time.monotonic() - start < 2
        assert client.get(URL).status_code == 200
        assert len(fake_redis.gets) == 1 and not fake_redis.sets
        fake_redis.hang = False
        clock[0] += 6
        assert client.get(URL).status_code == client.get(URL).status_code == 200
    assert provider.version_reads == 3 and len(fake_redis.gets) == 3 and len(fake_redis.sets) == 1


def test_failed_set_preserves_loaded_result_and_sanitizes_logging(fake_redis: MemoryRedis, caplog: pytest.LogCaptureFixture):
    provider = SupabaseFixture()
    fake_redis.fail_writes = True
    with api(provider, settings(redis_url="redis://127.0.0.1:16379")) as client:
        assert client.get(URL).json()["versions"] == [revision(1)]
        assert client.get(URL).status_code == 200
    assert provider.version_reads == 2 and len(fake_redis.sets) == len(fake_redis.gets) == 1
    assert "Redis revision cache unavailable" in caplog.text
    assert "pretend sensitive upstream connection string" not in caplog.text


def test_key_isolated_by_environment_and_supabase_project(fake_redis: MemoryRedis):
    dev = settings(redis_url="redis://127.0.0.1:16379")
    stage = replace(dev, redis_namespace="staging")
    other_project = replace(dev, supabase_url="https://another.test")
    keys = {RevisionCache(fake_redis, config).key_for(MODEL, 1) for config in (dev, stage, other_project)}
    assert len(keys) == 3


def test_real_connection_refusal_falls_back():
    provider = SupabaseFixture()
    # Bind a disposable port without a listener so we never contact another service.
    with socket.socket() as unavailable:
        unavailable.bind(("127.0.0.1", 0))
        port = unavailable.getsockname()[1]
        with api(provider, settings(redis_url=f"redis://127.0.0.1:{port}/0")) as client:
            assert client.get(URL).status_code == client.get(URL).status_code == 200
    assert provider.version_reads == 2


def test_real_redis_walkthrough():
    redis_url = os.getenv("CADMIUM_TEST_REDIS_URL")
    if not redis_url:
        pytest.skip("Set CADMIUM_TEST_REDIS_URL to a disposable loopback Redis to run this lab.")
    if urlsplit(redis_url).hostname not in {"127.0.0.1", "::1", "localhost"}:
        pytest.fail("Use only a disposable loopback Redis for this test.")
    provider = SupabaseFixture()
    config = settings(redis_url=redis_url, redis_namespace="test-" + uuid4().hex[:12], redis_ttl_seconds=3)
    with SyncRedis.from_url(redis_url, socket_timeout=1, socket_connect_timeout=1) as client:
        assert client.ping() is True
        with api(provider, config) as api_a, api(provider, config) as api_b:
            key = api_a.app.state.revision_cache.key_for(MODEL, 1)
            new_key = api_a.app.state.revision_cache.key_for(MODEL, 2)
            try:
                assert client.get(key) is None
                assert api_a.get(URL).status_code == 200
                assert provider.version_reads == 1
                assert 0 < client.ttl(key) <= config.redis_ttl_seconds
                print(f"MISS on API A: loaded from the fixture DB, then SET {key} (TTL 3 s).")
                assert api_b.get(URL).status_code == 200
                assert provider.version_reads == 1 and provider.visibility_reads == 2
                print("HIT on API B: both instances checked access; only one revision-history DB query.")
                provider.version = 2
                assert api_b.get(URL).json()["versions"][0]["number"] == 2
                assert provider.version_reads == 2 and client.get(new_key) is not None
                print("REVISION CHANGED: v2 used a different key immediately, not the old cached list.")
                until = time.monotonic() + 6
                while client.exists(new_key) and time.monotonic() < until:
                    time.sleep(0.05)
                assert client.ttl(new_key) == -2
                assert api_a.get(URL).status_code == 200 and provider.version_reads == 3
                print("EXPIRED: Redis reported TTL -2; the next read fetched v2 from the DB again.")
                provider.visibility = "private"
                assert api_b.get(URL).status_code == 404 and provider.version_reads == 3
                assert client.get(new_key) is not None
                print("MADE PRIVATE: guest got 404 even though the old public value was still in Redis.")
            finally:
                client.delete(key, new_key)  # Only this run's two temporary keys; never flush the database.

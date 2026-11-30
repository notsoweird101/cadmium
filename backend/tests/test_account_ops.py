"""Account, photo and operator contracts; no live provider or credentials."""

import asyncio
import hashlib
import io
import json
from contextlib import aclosing
from email import policy
from email.parser import BytesParser
from types import SimpleNamespace
from urllib.parse import parse_qs
from zipfile import ZipFile

import httpx
from fastapi.testclient import TestClient

from cadmium_api.features.account import _archive_paths, _ArchiveResponse, _zip_stream
from cadmium_api.features.operations import _clean_account, _MaintenanceError, maintenance_run
from cadmium_api.main import Settings, create_app

_OWNER = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa"
_OTHER = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb"
_MODEL = "cccccccc-cccc-4ccc-8ccc-cccccccccccc"
_REVISION = "dddddddd-dddd-4ddd-8ddd-dddddddddddd"
_ORPHAN = "eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee"
_JOB = "ffffffff-ffff-4fff-8fff-ffffffffffff"
_LATE = "11111111-1111-4111-8111-111111111111"
_NEW_JOB = "22222222-2222-4222-8222-222222222222"
_LOST_JOB = "33333333-3333-4333-8333-333333333333"
_OLD_AVATAR = f"cadmium/avatars/{_OWNER}/{_MODEL}"
_AUTH = {"Authorization": "Bearer fixture-owner"}
_CRON = {"Authorization": "Bearer fixture-cron"}
_CREATED = "2026-01-01T00:00:00.000Z"


def _client(handler, *, cloud=True):
    settings = Settings(
        supabase_url="https://fixture.test",
        supabase_anon_key="fixture-anon",
        supabase_service_role_key="fixture-service",
        cron_secret="fixture-cron",
        cloudinary_cloud_name="testcloud" if cloud else "",
        cloudinary_api_key="image-key" if cloud else "",
        cloudinary_api_secret="image-secret" if cloud else "",
    )

    def provider(request):
        if request.url.host == "fixture.test" and request.url.path == "/auth/v1/user":
            assert request.headers["authorization"] == _AUTH["Authorization"]
            return httpx.Response(200, json={"id": _OWNER, "email": "owner@example.test", "created_at": _CREATED})
        if (
            request.url.host == "fixture.test" and request.url.path == "/rest/v1/profiles" and request.method == "GET"
            and request.headers["authorization"] == _AUTH["Authorization"]
            and (
                "deletion_requested_at" in request.url.params.get("select", "")
                or request.url.params.get("deletion_requested_at") == "is.null"
            )
        ):
            assert request.url.params["id"] == "eq." + _OWNER
            return httpx.Response(200, json=[{"id": _OWNER, "deletion_requested_at": None}])
        return handler(request)

    return TestClient(create_app(settings, transport=httpx.MockTransport(provider)))


def test_account_export_and_confirmed_deletion_are_caller_scoped():
    owner_columns = {
        "models": "owner_id", "profiles": "id", "saved_models": "user_id", "annotations": "author_id",
        "collections": "user_id", "recent_models": "user_id", "saved_views": "user_id", "follows": "follower_id",
        "blocks": "blocker_id", "upload_events": "user_id", "reports": "reporter_id",
    }
    rpc_calls = []

    def provider(request):
        assert request.url.host == "fixture.test"
        assert request.headers["authorization"] == _AUTH["Authorization"]
        table = request.url.path.rsplit("/", 1)[-1]
        if request.method == "POST":
            assert table == "request_account_deletion"
            rpc_calls.append(table)
            return httpx.Response(204)
        if table == "model_versions":
            assert request.url.params["model_id"] == f"in.({_MODEL})"
            return httpx.Response(200, json=[{"id": _REVISION, "model_id": _MODEL}])
        if table == "collection_items":
            assert request.url.params["collection_id"] == f"in.({_ORPHAN})"
            return httpx.Response(200, json=[{"collection_id": _ORPHAN, "model_id": _MODEL}])
        assert request.url.params[owner_columns[table]] == "eq." + _OWNER
        assert request.url.params["order"].endswith(".asc")
        rows = {"models": [{"id": _MODEL, "owner_id": _OWNER}], "collections": [{"id": _ORPHAN}]}
        return httpx.Response(200, json=rows.get(table, []))

    with _client(provider, cloud=False) as client:
        assert client.get("/api/account").status_code == 401
        response = client.get("/api/account", headers=_AUTH)
        assert response.status_code == 200
        assert response.headers["Content-Type"] == "application/json"
        assert response.headers["Content-Disposition"] == 'attachment; filename="cadmium-account.json"'
        assert response.headers["Cache-Control"] == "private, no-store"
        export = response.json()
        assert export["format"] == "cadmium-account-export-v1"
        assert export["account"] == {"id": _OWNER, "email": "owner@example.test", "created_at": _CREATED}
        assert export["exportedAt"].endswith("Z")
        assert export["versions"] == [{"id": _REVISION, "model_id": _MODEL}]
        assert export["collection_items"] == [{"collection_id": _ORPHAN, "model_id": _MODEL}]
        assert client.request("DELETE", "/api/account", headers=_AUTH, json={"confirm": "DELETE", "email": "owner@example.test"}).status_code == 400
        response = client.request(
            "DELETE", "/api/account", headers=_AUTH,
            json={"confirm": "DELETE MY ACCOUNT", "email": "OWNER@EXAMPLE.TEST", "user_id": _OTHER},
        )
        assert response.json() == {
            "queued": True, "message": "Access is disabled. Files, profile photo and account are queued for permanent deletion."
        }
    assert rpc_calls == ["request_account_deletion"]


def test_archive_preserves_backpressure_and_closes_assets_on_disconnect():
    key = f"{_OWNER}/{_MODEL}/sources/0.step"
    metadata = {"models": [{"glb_path": key, "source_files": [
        {"path": f"{_OTHER}/private.glb"}, {"path": f"{_OWNER}/../escape.glb"},
        {"path": f"{_OWNER}/unsafe\\name.glb"}, {"path": f"{_OWNER}/%2e%2e/encoded.glb"},
    ]}], "versions": [{"original_path": key}]}
    assert _archive_paths(metadata, _OWNER) == [key]

    class Asset(httpx.AsyncByteStream):
        chunks = 0
        closed = False

        async def __aiter__(self):
            for _ in range(4):
                self.chunks += 1
                yield b"v" * (64 * 1024)

        async def aclose(self):
            self.closed = True

    async def verify():
        async def sign(path, ttl):
            assert (path, ttl) == (key, 60)
            return "https://fixture.test/signed?token=fixture"

        async def open_asset(url):
            return httpx.Response(asset_status, headers={"Content-Length": str(4 * 64 * 1024)}, stream=asset)

        ctx = SimpleNamespace(
            admin=SimpleNamespace(storage_sign=sign, open_asset=open_asset),
            settings=SimpleNamespace(storage_limit_bytes=2 * 1024**3),
        )
        asset = Asset()
        asset_status = 200
        async with aclosing(_zip_stream(ctx, metadata, [key])) as parts:
            first = await anext(parts)
            assert len(first) == 64 * 1024 and asset.chunks == 1
            output = [first] + [chunk async for chunk in parts]
        assert asset.closed
        assert all(len(chunk) == 64 * 1024 for chunk in output[:-1])
        with ZipFile(io.BytesIO(b"".join(output))) as archive:
            name = f"files/{_MODEL}/sources/0.step"
            assert archive.namelist() == ["account.json", name]
            assert archive.getinfo(name).extract_version >= 45  # ZIP64 local headers.
            assert json.loads(archive.read("account.json")) == metadata
            assert archive.read(name) == b"v" * (4 * 64 * 1024)

        asset = Asset()
        response = _ArchiveResponse(_zip_stream(ctx, metadata, [key]), deadline=asyncio.get_running_loop().time() + 30)
        assert response.headers["Content-Type"] == "application/zip"
        assert response.headers["Cache-Control"] == "private, no-store"
        assert response.headers["Content-Disposition"] == 'attachment; filename="cadmium-account-files.zip"'

        async def disconnected(message):
            if message["type"] == "http.response.body":
                raise OSError("client gone")

        try:
            await response.stream_response(disconnected)
        except OSError:
            pass
        else:
            raise AssertionError("expected interrupted send")
        assert asset.closed and asset.chunks == 1

        asset = Asset()
        asset_status = 502
        async with aclosing(_zip_stream(ctx, metadata, [key])) as parts:
            try:
                await anext(parts)
            except RuntimeError as exc:
                assert str(exc).startswith("Account export interrupted;") and exc.__suppress_context__
            else:
                raise AssertionError("expected asset response failure")
        assert asset.closed and asset.chunks == 0

    asyncio.run(verify())


def test_avatar_signatures_safe_response_and_durable_replacement():
    def signature(params):
        text = "&".join(f"{name}={params[name]}" for name in sorted(params)) + "image-secret"
        return hashlib.sha1(text.encode()).hexdigest()

    events = []
    invalid_host = False
    indeterminate_save = False

    def provider(request):
        path = request.url.path
        if request.url.host == "api.cloudinary.com":
            if path.endswith("/destroy"):
                assert path == "/v1_1/testcloud/image/destroy"
                form = {key: values[0] for key, values in parse_qs(request.content.decode()).items()}
                assert form.pop("api_key") == "image-key"
                digest = form.pop("signature")
                assert digest == signature(form) and form["invalidate"] == "true" and form["public_id"] == _OLD_AVATAR
                return httpx.Response(200, json={"result": "denied", "private": "do not disclose"})
            assert path == "/v1_1/testcloud/image/upload"
            message = BytesParser(policy=policy.default).parsebytes(
                b"Content-Type: " + request.headers["content-type"].encode() + b"\r\n\r\n" + request.content
            )
            form = {part.get_param("name", header="content-disposition"): part.get_payload(decode=True) for part in message.iter_parts()}
            assert form.pop("file") == b"\xff\xd8\xff"
            assert form.pop("api_key") == b"image-key"
            digest = form.pop("signature").decode()
            params = {name: value.decode() for name, value in form.items()}
            public_id = params["public_id"]
            assert public_id.startswith(f"cadmium/avatars/{_OWNER}/") and public_id != _OLD_AVATAR
            assert params["transformation"] == "c_fill,g_auto,h_256,w_256" and params["overwrite"] == "false"
            assert signature(params) == digest
            host = "res.cloudinary.com.attacker.test" if invalid_host else "res.cloudinary.com"
            return httpx.Response(200, json={
                "public_id": public_id, "version": 7, "format": "webp", "resource_type": "image",
                "signature": signature({"public_id": public_id, "version": "7"}),
                "secure_url": f"https://{host}/testcloud/image/upload/v7/{public_id}.webp",
            })
        assert request.url.host == "fixture.test"
        if path.endswith("/reserve_avatar_upload"):
            assert request.headers["authorization"] == _AUTH["Authorization"]
            return httpx.Response(204)
        assert request.headers["authorization"] == "Bearer fixture-service"
        if path.endswith("/profiles"):
            assert request.url.params["id"] == "eq." + _OWNER
            if request.method == "GET":
                return httpx.Response(200, json=[{"avatar_public_id": _OLD_AVATAR}])
            assert request.url.params["deletion_requested_at"] == "is.null"
            assert request.url.params["avatar_public_id"] == "eq." + _OLD_AVATAR
            if indeterminate_save:
                events.append("save result lost")
                return httpx.Response(504, json={"message": "private provider details"})
            events.append("profile saved")
            return httpx.Response(200, json=[{"id": _OWNER}])
        assert path.endswith("/maintenance_jobs") and request.method == "POST"
        body = json.loads(request.content)
        assert body["kind"] == "avatar" and body["user_id"] == _OWNER
        if body.get("status") == "running":
            assert len(body["paths"]) == 1 and _OLD_AVATAR not in body["paths"]
            events.append("unpublished upload deferred")
        else:
            assert body["paths"] == [_OLD_AVATAR]
            events.append("old photo queued")
        return httpx.Response(201)

    with _client(provider) as client:
        avatar = "/api/profile/avatar"
        assert client.get(avatar).json() == {"available": True, "maxBytes": 2 * 1024**2}
        assert client.post(avatar, headers=_AUTH, files={"photo": ("fake.svg", b"<svg/>")}).status_code == 400
        response = client.post(avatar, headers=_AUTH, files={"photo": ("a.jpg", b"\xff\xd8\xff")})
        assert response.status_code == 200
        assert response.json()["cleanupPending"] is True
        assert response.json()["avatar_url"].startswith("https://res.cloudinary.com/testcloud/")
        assert events == ["profile saved", "old photo queued"]
        invalid_host = True
        rejected = client.post(avatar, headers=_AUTH, files={"photo": ("a.jpg", b"\xff\xd8\xff")})
        assert rejected.status_code == 400 and rejected.json() == {"error": "Unexpected image delivery host."}
        assert events[-1] == "unpublished upload deferred" and events.count("profile saved") == 1
        invalid_host = False
        indeterminate_save = True
        rejected = client.post(avatar, headers=_AUTH, files={"photo": ("a.jpg", b"\xff\xd8\xff")})
        assert rejected.status_code == 400 and rejected.json() == {"error": "Could not save profile photo."}
        assert events == ["profile saved", "old photo queued", "unpublished upload deferred", "save result lost"]


def test_operator_auth_envelopes_and_moderation_only():
    changes = []

    def provider(request):
        assert request.url.host == "fixture.test" and request.headers["authorization"] == "Bearer fixture-service"
        table = request.url.path.rsplit("/", 1)[-1]
        if request.method == "PATCH":
            assert table == "reports" and request.url.params["id"] == "eq." + _JOB
            changes.append(json.loads(request.content))
            return httpx.Response(204)
        if table == "client_error_counts":
            return httpx.Response(503, json={"message": "private provider error"})
        if table == "reports":
            assert request.url.params["status"] == "eq.open"
            assert request.url.params["select"] == "id,model_id,reported_user,reason,status,created_at"
        return httpx.Response(200, json=[])

    with _client(provider) as client:
        unauth = client.get("/api/operations", headers=_AUTH)
        assert unauth.status_code == 401 and unauth.content == b""
        unauth = client.get("/api/maintenance")
        assert unauth.status_code == 401 and unauth.json() == {"error": "Unauthorized"}
        assert client.get("/api/operations", headers=_CRON).json() == {"reports": [], "pendingJobs": [], "errorCounts": None}
        invalid = client.post("/api/operations", headers=_CRON, json={"id": "x,or(...)", "status": "resolved"})
        assert invalid.status_code == 400 and invalid.json() == {"updated": False}
        assert client.post("/api/operations", headers=_CRON, json={"id": _JOB, "status": "dismissed"}).json() == {"updated": True}
    assert changes == [{"status": "dismissed"}]


def test_maintenance_dry_run_and_lease_protect_live_and_retained_paths():
    orphan = f"{_OWNER}/{_ORPHAN}/unused.glb"
    retained = f"{_OWNER}/{_ORPHAN}/retained.glb"
    late_live = f"{_OWNER}/{_LATE}/committed.glb"
    blocked_by_claim = f"{_OWNER}/{_MODEL}/skip.glb"
    expired = [{"id": value, "user_id": _OWNER} for value in (_ORPHAN, _MODEL)]
    jobs = [
        {"id": _JOB, "user_id": _OWNER, "subject_id": _LATE, "kind": "storage", "attempts": 2,
         "paths": [late_live, retained, f"{_OTHER}/forbidden.glb"]},
        {"id": _LOST_JOB, "user_id": _OWNER, "kind": "storage", "attempts": 0, "paths": [blocked_by_claim]},
    ]
    writes = []

    class Admin:
        async def rows(self, table, columns="*", *, filters=None, order=None, limit=None):
            assert order
            if table == "upload_reservations":
                return expired
            if table == "maintenance_jobs":
                return jobs
            if table == "model_versions":
                assert order == "id.asc"
                return [] if filters else [{"id": _REVISION, "source_files": [{"path": retained}]}]
            assert table == "models" and order == "id.asc"
            # The exact lookup below can see a fresh commit that the scan did not.
            return []

        async def one(self, table, columns, *, filters):
            if table == "models" and filters["id"] in (f"eq.{_MODEL}", f"eq.{_LATE}"):
                return {"id": filters["id"][3:]}
            return None

        async def storage_list(self, prefix, *, limit, offset):
            assert prefix == f"{_OWNER}/{_ORPHAN}" and offset == 0
            return [{"id": name, "name": name} for name in ("unused.glb", "retained.glb")]

        async def storage_remove(self, paths):
            writes.append(("remove", paths))

        async def insert(self, table, payload):
            assert table == "maintenance_jobs" and payload["paths"] == [orphan]
            writes.append(("queue", payload["paths"]))
            jobs.append({**payload, "id": _NEW_JOB, "attempts": 0})
            return []

        async def update(self, table, payload, *, filters, returning=False):
            writes.append((table, payload, filters))
            if payload.get("status") == "running":
                assert filters["status"] == "eq.pending" and filters["attempts"] == f"eq.{payload['attempts'] - 1}"
                if filters["id"] == f"eq.{_LOST_JOB}":
                    return []
            if payload.get("status") == "done":
                assert filters["status"] == "eq.running" and filters["attempts"] in ("eq.1", "eq.3")
            return [{"id": filters["id"][3:]}] if returning else []

        async def delete(self, table, *, filters):
            writes.append((table, filters))
            return []

    ctx = SimpleNamespace(admin=Admin())
    assert asyncio.run(maintenance_run(ctx, dry_run=True)) == {
        "queued": 1, "removedFiles": 1, "completedJobs": 0, "failedJobs": 0, "dryRun": True,
    }
    assert not writes
    assert asyncio.run(maintenance_run(ctx)) == {
        "queued": 1, "removedFiles": 1, "completedJobs": 2, "failedJobs": 0, "dryRun": False,
    }
    assert [entry[1] for entry in writes if entry[0] == "remove"] == [[orphan]]
    assert [entry[1] for entry in writes if entry[0] == "queue"] == [[orphan]]
    assert writes[-3][1] == {"status": "pending"} and writes[-3][2]["status"] == "eq.running"


def test_account_worker_requires_disabled_profile_and_empties_storage_before_auth():
    disabled = False
    events = []

    class Admin:
        async def one(self, table, columns, *, filters):
            assert table == "profiles" and filters == {"id": "eq." + _OWNER}
            return {"deletion_requested_at": _CREATED if disabled else None, "avatar_public_id": None}

        async def storage_list(self, prefix, *, limit, offset):
            assert prefix == _OWNER
            if events:
                return []
            return [{"name": "object.glb", "id": _MODEL}]

        async def storage_remove(self, paths):
            assert paths == [f"{_OWNER}/object.glb"]
            events.append("storage")

        async def auth_delete_user(self, owner):
            assert owner == _OWNER and events == ["storage"]
            events.append("auth")

    ctx = SimpleNamespace(admin=Admin())
    stats = {"removedFiles": 0}
    try:
        asyncio.run(_clean_account(ctx, _OWNER, stats))
    except _MaintenanceError:
        pass
    else:
        raise AssertionError("expected active profile to block account cleanup")
    assert not events
    disabled = True
    asyncio.run(_clean_account(ctx, _OWNER, stats))
    assert events == ["storage", "auth"] and stats["removedFiles"] == 1

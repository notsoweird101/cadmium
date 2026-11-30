"""Offline HTTP contracts for community and workspace. Supabase is a MockTransport."""

import json
from collections.abc import Callable

import httpx
from fastapi.testclient import TestClient

from cadmium_api.main import Settings, create_app

_ACTOR = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa"
_TARGET = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb"
_MODEL = "cccccccc-cccc-4ccc-8ccc-cccccccccccc"
_HIDDEN = "dddddddd-dddd-4ddd-8ddd-dddddddddddd"
_COLLECTION = "eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee"
_AUTH = {"Authorization": "Bearer fixture-user"}
_STORAGE_LIMIT = 3 * 1024**3
_SEEN = "2026-11-26T00:00:00+00:00"
_PROFILE = {"id": _ACTOR, "username": "Maker", "handle": "maker", "bio": "", "avatar_url": None}
_CARD = {
    "id": _MODEL, "title": "Bearing", "description": "", "tags": [], "part_count": 3,
    "thumbnail_path": f"{_ACTOR}/{_MODEL}/preview.png", "visibility": "public",
}


def _client(handler: Callable[[httpx.Request], httpx.Response]) -> TestClient:
    def provider(request: httpx.Request) -> httpx.Response:
        assert request.url.host == "fixture.test"
        path, params = request.url.path, request.url.params
        if path == "/auth/v1/user":
            assert request.headers["Authorization"] == _AUTH["Authorization"]
            return httpx.Response(200, json={"id": _ACTOR, "email": "maker@example.test", "created_at": _SEEN})
        if (
            path == "/rest/v1/profiles" and request.method == "GET" and params.get("id") == f"eq.{_ACTOR}"
            and (
                "deletion_requested_at" in params.get("select", "")
                or params.get("deletion_requested_at") == "is.null"
                or params.get("select") in (None, "*")
            )
        ):
            _caller(request)
            return httpx.Response(200, json=[{**_PROFILE, "deletion_requested_at": None}])
        return handler(request)

    settings = Settings(
        supabase_url="https://fixture.test", supabase_anon_key="fixture-anon",
        supabase_service_role_key="fixture-service", storage_limit_bytes=_STORAGE_LIMIT,
    )
    return TestClient(create_app(settings, transport=httpx.MockTransport(provider)))


def _caller(request: httpx.Request) -> None:
    assert request.headers["Authorization"] == _AUTH["Authorization"]
    assert request.headers["apikey"] == "fixture-anon"


def _count(n: int) -> httpx.Response:
    return httpx.Response(200, headers={"Content-Range": f"*/{n}"}, json=[])


def test_guest_search_is_bounded_and_activity_uses_invoker_rpc():
    days = [{"day": "2026-11-26", "uploads": 1}]
    calls = []

    def handler(request: httpx.Request) -> httpx.Response:
        assert request.headers["apikey"] == "fixture-anon"
        assert request.headers.get("Authorization") in (None, "Bearer fixture-anon")
        calls.append(request.url.path)
        if request.url.path.endswith("/search_profiles"):
            assert json.loads(request.content) == {"search_text": "%" * 60, "page_offset": 10_000}
            return httpx.Response(200, json=[_PROFILE])
        assert request.url.path == "/rest/v1/rpc/get_upload_activity"
        assert json.loads(request.content) == {"profile_id": _ACTOR}
        return httpx.Response(200, json=days)

    with _client(handler) as client:
        response = client.get("/api/people", params={"q": "  @" + "%" * 70 + "  ", "offset": "99999"})
        assert response.json() == {"profiles": [_PROFILE]}
        assert "no-store" in response.headers["Cache-Control"]
        assert client.get(f"/api/activity/{_ACTOR}").json() == {"days": days}
        assert client.get("/api/activity/------------------------------------").status_code == 404
    assert len(calls) == 2


def test_profile_edits_are_owner_scoped_normalized_and_projected():
    def handler(request: httpx.Request) -> httpx.Response:
        _caller(request)
        assert request.url.path == "/rest/v1/profiles"
        assert request.url.params["id"] == f"eq.{_ACTOR}"
        if request.method == "GET":
            return httpx.Response(200, json=[_PROFILE])
        assert request.method == "PATCH"
        fields = json.loads(request.content)
        if fields["handle"] == "taken":
            return httpx.Response(409, json={"code": "23505", "message": "provider-only details"})
        assert fields == {"handle": "new_maker", "username": "New Maker", "bio": "Hello"}
        return httpx.Response(200, json=[{**_PROFILE, **fields, "avatar_public_id": "internal"}])

    with _client(handler) as client:
        assert client.get("/api/profile").status_code == 401
        assert client.get("/api/profile", headers=_AUTH).json() == {"profile": _PROFILE}
        response = client.patch("/api/profile", headers=_AUTH, json={
            "handle": " New_Maker ", "username": " New Maker ", "bio": " Hello ", "id": _TARGET,
            "avatar_url": "https://ignored.test/image",
        })
        assert response.json() == {"profile": {**_PROFILE, "handle": "new_maker", "username": "New Maker", "bio": "Hello"}}
        taken = client.patch("/api/profile", headers=_AUTH, json={"handle": "taken", "username": "Maker"})
        assert taken.status_code == 409
        assert taken.json() == {"error": "That username is already taken."}
        assert client.patch("/api/profile", headers=_AUTH, json={"handle": "ADMIN", "username": "Maker"}).status_code == 400


def test_person_lists_only_public_models_and_hides_blocked_targets():
    def handler(request: httpx.Request) -> httpx.Response:
        _caller(request)
        path = request.url.path
        params = request.url.params
        if path == "/rest/v1/profiles":
            assert params["deletion_requested_at"] == "is.null"
            handle = params["handle"].removeprefix("eq.")
            profile = {**_PROFILE, "id": {"maker": _ACTOR, "other": _TARGET, "visible": _HIDDEN}[handle], "handle": handle}
            return httpx.Response(200, json=[profile])
        if path.endswith("/users_blocked"):
            pair = json.loads(request.content)
            assert pair["a"] == _ACTOR
            return httpx.Response(200, json=pair["b"] == _TARGET)
        if path == "/rest/v1/follows":
            if request.method == "POST":
                assert json.loads(request.content) == {"follower_id": _ACTOR, "followed_id": _HIDDEN}
                return httpx.Response(409, json={"code": "23505"})
            if request.method == "DELETE":
                assert params["follower_id"] == f"eq.{_ACTOR}" and params["followed_id"] == f"eq.{_HIDDEN}"
                return httpx.Response(204)
            return _count(0)
        if path == "/rest/v1/models":
            assert params["visibility"] == "eq.public" and params["owner_id"] == f"eq.{_ACTOR}"
            assert params["limit"] == "24" and params["offset"] == "2"
            return httpx.Response(200, json=[_CARD])
        assert path == "/storage/v1/object/sign/models"
        assert json.loads(request.content) == {"paths": [_CARD["thumbnail_path"]], "expiresIn": 300}
        return httpx.Response(200, json=[{
            "path": _CARD["thumbnail_path"], "signedURL": f"/object/sign/models/{_CARD['thumbnail_path']}?token=test",
        }])

    with _client(handler) as client:
        response = client.get("/api/people/maker?offset=2.7", headers=_AUTH)
        assert response.status_code == 200
        body = response.json()
        assert body["isOwner"] and not body["isFollowing"]
        assert body["followers"] == body["following"] == 0
        assert body["models"][0]["parts"] == 3 and body["models"][0]["category"] == "Community"
        assert body["models"][0]["thumbnail_url"].endswith("?token=test")
        for method in ("GET", "POST", "DELETE"):
            assert client.request(method, "/api/people/other", headers=_AUTH).status_code == 404
        assert client.post("/api/people/maker", headers=_AUTH).status_code == 400
        assert client.post("/api/people/visible", headers=_AUTH).json() == {"following": True}
        assert client.delete("/api/people/visible", headers=_AUTH).json() == {"following": False}


def test_feed_filters_public_followed_models_and_live_revision_events():
    public_model = {**_CARD, "owner_id": _TARGET, "thumbnail_path": None}
    event = {
        "id": _HIDDEN, "model_id": _MODEL, "label": "New bearing", "number": 2,
        "created_at": "2026-11-26T02:00:01+02:00",
        "models": {"title": "Bearing", "visibility": "public", "owner_id": _TARGET},
    }

    def handler(request: httpx.Request) -> httpx.Response:
        _caller(request)
        path = request.url.path
        params = request.url.params
        if path == "/rest/v1/follows":
            assert params["follower_id"] == f"eq.{_ACTOR}"
            return httpx.Response(200, json=[{"followed_id": _TARGET}])
        if path == "/rest/v1/profiles":
            assert params["id"] == f"eq.{_ACTOR}"
            return httpx.Response(200, json=[{"notify_following": True, "notifications_seen_at": _SEEN}])
        if path == "/rest/v1/models":
            assert params["visibility"] == "eq.public" and params["owner_id"] == f"in.({_TARGET})"
            return httpx.Response(200, json=[public_model])
        assert path == "/rest/v1/model_versions"
        assert "models!inner" in params["select"]
        assert params["models.visibility"] == "eq.public" and params["models.owner_id"] == f"in.({_TARGET})"
        assert params["limit"] == "30"
        return httpx.Response(200, json=[event])

    with _client(handler) as client:
        assert client.get("/api/feed").status_code == 401
        assert client.get("/api/feed", headers=_AUTH).json() == {
            "models": [{**public_model, "parts": 3, "category": "Following"}],
            "events": [{**event, "unread": True}], "enabled": True,
        }


def test_workspace_preserves_private_references_without_exposing_invisible_metadata():
    def handler(request: httpx.Request) -> httpx.Response:
        _caller(request)
        path, params = request.url.path, request.url.params
        caller_filter = f"eq.{_ACTOR}"
        if path == "/rest/v1/profiles":
            assert params["id"] == caller_filter
            return httpx.Response(200, json=[{"notify_following": True}])
        if path == "/rest/v1/collections":
            assert params["user_id"] == caller_filter
            return httpx.Response(200, json=[] if "id" in params else [{"id": _COLLECTION, "title": "Bench"}])
        if path == "/rest/v1/collection_items":
            assert request.method == "GET" and params["collections.user_id"] == caller_filter
            return httpx.Response(200, json=[{"collection_id": _COLLECTION, "model_id": _HIDDEN}])
        if path == "/rest/v1/recent_models":
            assert params["user_id"] == caller_filter
            return httpx.Response(200, json=[{"model_id": _MODEL, "viewed_at": _SEEN}])
        if path == "/rest/v1/blocks":
            assert params["blocker_id"] == caller_filter
            return httpx.Response(200, json=[{"blocked_id": _TARGET}])
        if path.endswith("/model_storage_usage"):
            return httpx.Response(200, json=2048)
        assert path == "/rest/v1/rpc/get_visible_model"
        model_id = json.loads(request.content)["model_uuid"]
        return httpx.Response(200, json=[{**_CARD, "visibility": "unlisted"}] if model_id == _MODEL else [])

    with _client(handler) as client:
        response = client.get("/api/workspace", headers=_AUTH)
        assert response.status_code == 200
        body = response.json()
        assert body["models"] == [{"id": _MODEL, "title": "Bearing", "visibility": "unlisted", "part_count": 3}]
        assert body["items"] == [{"collection_id": _COLLECTION, "model_id": _HIDDEN}]
        assert (body["usageBytes"], body["limitBytes"], body["notifyFollowing"]) == (2048, _STORAGE_LIMIT, True)
        foreign = client.post("/api/workspace", headers=_AUTH, json={
            "action": "addToCollection", "collectionId": _COLLECTION, "modelId": _MODEL,
        })
        assert foreign.status_code == 404


def test_workspace_create_and_idempotent_block_scope_all_mutations_to_the_caller():
    collection = {"id": _COLLECTION, "title": "Projects", "user_id": _ACTOR}
    unfollowed = []

    def handler(request: httpx.Request) -> httpx.Response:
        _caller(request)
        path, params = request.url.path, request.url.params
        if path == "/rest/v1/collections":
            if request.method == "POST":
                assert json.loads(request.content) == {"title": "Projects", "user_id": _ACTOR}
                return httpx.Response(201, json=[collection])
            assert params["user_id"] == f"eq.{_ACTOR}"
            return _count(0)
        if path == "/rest/v1/blocks":
            assert request.method == "POST"
            assert json.loads(request.content) == {"blocker_id": _ACTOR, "blocked_id": _TARGET}
            return httpx.Response(409, json={"code": "23505"})
        assert path == "/rest/v1/follows" and request.method == "DELETE"
        unfollowed.append((params["follower_id"], params["followed_id"]))
        return httpx.Response(204)

    with _client(handler) as client:
        created = client.post("/api/workspace", headers=_AUTH, json={
            "action": "createCollection", "title": " Projects ", "userId": _TARGET,
        })
        assert created.json() == {"ok": True, "data": collection}
        assert client.post("/api/workspace", headers=_AUTH, json={
            "action": "block", "userId": _ACTOR.upper(),
        }).status_code == 400
        assert client.post("/api/workspace", headers=_AUTH, json={
            "action": "block", "userId": _TARGET,
        }).json() == {"ok": True, "data": None}
    assert unfollowed == [(f"eq.{_ACTOR}", f"eq.{_TARGET}")]


def test_report_uses_service_role_only_for_validated_insert_and_applies_limit():
    inserts = []
    recent_count = 0

    def handler(request: httpx.Request) -> httpx.Response:
        path = request.url.path
        if path == "/rest/v1/reports" and request.method == "POST":
            assert request.headers["Authorization"] == "Bearer fixture-service"
            inserts.append(json.loads(request.content))
            return httpx.Response(201)
        _caller(request)
        if path == "/rest/v1/rpc/get_visible_model":
            return httpx.Response(200, json=[{**_CARD, "owner_id": _TARGET}])
        assert path == "/rest/v1/reports"
        assert request.url.params["reporter_id"] == f"eq.{_ACTOR}"
        assert request.url.params["created_at"].startswith("gte.")
        return _count(recent_count)

    payload = {"modelId": _MODEL, "userId": _TARGET, "reason": "  A fixture report reason.  "}
    with _client(handler) as client:
        assert client.post("/api/reports", json=payload).status_code == 401
        assert client.post("/api/reports", headers=_AUTH, json={**payload, "userId": _ACTOR}).status_code == 400
        assert not inserts
        assert client.post("/api/reports", headers=_AUTH, json=payload).json() == {"submitted": True}
        recent_count = 5
        assert client.post("/api/reports", headers=_AUTH, json=payload).status_code == 400
    assert inserts == [{
        "reporter_id": _ACTOR, "model_id": _MODEL, "reported_user": _TARGET, "reason": "A fixture report reason.",
    }]


def test_diagnostics_is_a_guest_noop_and_records_only_an_allowlisted_code():
    calls = []

    def handler(request: httpx.Request) -> httpx.Response:
        _caller(request)
        assert request.url.path == "/rest/v1/rpc/record_client_error"
        calls.append(json.loads(request.content))
        return httpx.Response(204)

    with _client(handler) as client:
        assert client.post("/api/diagnostics", json={"code": "runtime"}).json() == {"ok": True}
        assert client.post("/api/diagnostics", headers=_AUTH, json={"code": ["runtime"]}).status_code == 400
        assert client.post("/api/diagnostics", headers=_AUTH, json={"code": "unknown"}).status_code == 400
        assert client.post("/api/diagnostics", headers=_AUTH, json={
            "code": "model-load", "message": "not forwarded", "userId": _TARGET,
        }).json() == {"ok": True}
    assert calls == [{"error_code": "model-load"}]

"""Wire-level contracts for model visibility, revisions and direct Storage uploads."""

import json
import struct
from datetime import datetime, timezone

from fastapi.testclient import TestClient
import httpx
import pytest

from cadmium_api.config import Settings
from cadmium_api.main import create_app

OWNER = "11111111-1111-4111-8111-111111111111"
OTHER = "22222222-2222-4222-8222-222222222222"
MODEL = "33333333-3333-4333-8333-333333333333"
REVISION = "44444444-4444-4444-8444-444444444444"
UPLOAD = "55555555-5555-4555-8555-555555555555"
AUTH = {"Authorization": "Bearer fixture-owner"}
OTHER_AUTH = {"Authorization": "Bearer fixture-other"}
GLB = struct.pack("<4sII", b"glTF", 2, 12)
PNG = b"\x89PNG\r\n\x1a\n"
STEP = b"ISO-10303-21;\nHEADER;"


def app(handler, **options):
    def upstream(request):
        assert request.url.host == "fixture.test"
        assert "cookie" not in request.headers
        token = request.headers.get("authorization", "")
        if request.url.path == "/auth/v1/user":
            if token in {AUTH["Authorization"], OTHER_AUTH["Authorization"]}:
                return httpx.Response(200, json={"id": OWNER if token == AUTH["Authorization"] else OTHER},
                                      headers={"Set-Cookie": "upstream_session=fixture; Path=/; Secure"})
            return httpx.Response(401, json={"message": "never expose provider details"})
        if request.url.path == "/rest/v1/profiles" and request.url.params.get("select") == "deletion_requested_at":
            return httpx.Response(200, json=[{"deletion_requested_at": None}])
        return handler(request)

    settings = Settings(supabase_url="https://fixture.test", supabase_anon_key="anon-key", supabase_service_role_key="admin-key", **options)
    return TestClient(create_app(settings, transport=httpx.MockTransport(upstream)))


def signed_url(path):
    return f"/object/sign/models/{path}?token=fixture"


def test_guest_health_gateway_and_error_contract():
    with pytest.raises(ValueError, match="CADMIUM_GATEWAY_SECRET"):
        Settings(require_gateway=True)
    with app(lambda _request: httpx.Response(200, json=[]), gateway_secret="fixture-gateway") as client:
        assert client.get("/healthz").json() == {"status": "ok"}
        assert client.get("/readyz").json() == {"status": "ready"}
        assert client.get("/api/conversions/f3d").status_code == 401
        gateway = {"X-Cadmium-Gateway": "fixture-gateway"}
        assert client.get("/api/conversions/f3d", headers=gateway).json()["available"] is False
        assert client.post("/api/conversions/f3d", headers=gateway).status_code == 410
        response = client.get("/api/models", headers={**gateway, "Authorization": "Bearer invalid"})
        assert response.status_code == 401
        assert response.json() == {"error": "Sign in required."}
        assert "no-store" in response.headers["cache-control"]


def test_private_model_is_denied_before_admin_or_signing_and_version_stays_model_scoped():
    base = f"{OWNER}/{MODEL}"
    record = {"id": MODEL, "owner_id": OWNER, "visibility": "private", "version_number": 2,
              "opening_view": {"v": 1}, "glb_path": f"{base}/model.glb", "original_path": f"{base}/original.step"}
    old = {"id": REVISION, "number": 1, "model_id": MODEL, "source_files": [{"path": f"{base}/old.step", "name": "original.step"}],
           "glb_path": f"{base}/old.glb", "original_path": f"{base}/old.step"}
    calls = []

    def provider(request):
        path, params = request.url.path, request.url.params
        calls.append(path)
        if path.endswith("/get_visible_model"):
            assert request.headers["apikey"] == "anon-key"
            assert json.loads(request.content) == {"model_uuid": MODEL}
            return httpx.Response(200, json=[record] if request.headers["authorization"] == AUTH["Authorization"] else [])
        assert request.headers["apikey"] == "admin-key"
        if path.endswith("/model_versions"):
            assert params["model_id"] == "eq." + MODEL
            return httpx.Response(200, json=[old] if params.get("id") == "eq." + REVISION else [] if "id" in params else [old])
        if path.endswith("/annotations"):
            return httpx.Response(200, json=[{"text": "One owner annotation"}])
        if path.endswith("/profiles"):
            return httpx.Response(200, json=[{"username": "Fixture Maker", "handle": "fixture"}])
        if path == "/storage/v1/object/sign/models":
            assert json.loads(request.content) == {"paths": [f"{base}/old.step"], "expiresIn": 60}
            return httpx.Response(200, json=[{"path": f"{base}/old.step", "signedURL": signed_url(f"{base}/old.step")}])
        assert path.endswith("/old.glb")
        return httpx.Response(200, json={"signedURL": signed_url(f"{base}/old.glb")})

    with app(provider) as client:
        url = f"/api/models/{MODEL}?version={REVISION}"
        assert client.get(url).status_code == 404
        assert client.get(url, headers=OTHER_AUTH).status_code == 404
        assert calls == ["/rest/v1/rpc/get_visible_model"] * 2
        response = client.get(url, headers=AUTH)
        assert response.status_code == 200
        data = response.json()
        assert data["record"]["opening_view"] is None
        assert data["record"]["id"] == MODEL and data["record"]["version_id"] == REVISION
        assert data["originalUrl"].endswith("token=fixture&download=")
        assert data["sources"][0]["url"] == data["originalUrl"]
        assert data["annotations"] == [{"text": "One owner annotation"}]


def test_reserve_rejects_forged_finalize_and_checks_owned_file_bytes_then_saves():
    base = f"{OWNER}/{UPLOAD}"
    assets = {f"{base}/sources/0.step": STEP, f"{base}/model.glb": GLB, f"{base}/thumbnail.png": PNG}
    state = {"finalized": False}
    stored = []
    prefix_reads = []

    def provider(request):
        path = request.url.path
        payload = json.loads(request.content) if request.content else {}
        if path.endswith("/model_storage_usage") or path.endswith("/reserve_upload"):
            assert request.headers["authorization"] == AUTH["Authorization"]
            return httpx.Response(200, json=UPLOAD if path.endswith("/reserve_upload") else 100)
        if path.endswith("/upload_reservations"):
            assert request.headers["apikey"] == "admin-key"
            flags = request.url.params
            assert flags["id"] == f"eq.{UPLOAD}" and flags["finalized"] == "eq.false"
            if request.method == "PATCH":
                assert flags["user_id"] == f"eq.{OWNER}"
                state.update(payload)
                return httpx.Response(204)
            visible = flags["user_id"] == f"eq.{OWNER}" and not state["finalized"]
            return httpx.Response(200, json=[{**state, "created_at": datetime.now(timezone.utc).isoformat()}] if visible else [])
        if path.startswith("/storage/v1/object/upload/sign/models/"):
            key = path.split("/models/", 1)[1]
            assert key in assets and request.headers.get("x-upsert") is None
            return httpx.Response(200, json={"url": f"/object/upload/sign/models/{key}?token=up-token"})
        if path.startswith("/storage/v1/object/info/models/"):
            return httpx.Response(200, json={"metadata": {"size": len(assets[path.split('/models/', 1)[1]])}})
        if path.startswith("/storage/v1/object/sign/models/"):
            key = path.split("/models/", 1)[1]
            if request.method == "POST":
                return httpx.Response(200, json={"signedURL": signed_url(key)})
            assert request.headers.get("authorization") is None
            assert request.headers.get("range") == "bytes=0-65535"
            prefix_reads.append(key)
            return httpx.Response(206, content=assets[key])
        assert path.endswith("/models") and request.method == "POST" and request.headers["apikey"] == "admin-key"
        stored.append(payload)
        return httpx.Response(201)

    with app(provider) as client:
        reserve = client.post("/api/uploads", headers=AUTH, json={"action": "reserve", "files": [{"name": "gear.step", "size": len(STEP)}]})
        assert reserve.status_code == 200, reserve.text
        assert set(reserve.json()["uploads"]) == {"source_0", "glb", "thumbnail"}
        assert all(slot["token"] == "up-token" for slot in reserve.json()["uploads"].values())
        finalize = {"action": "finalize", "id": UPLOAD, "title": "Gear", "visibility": "private", "bbox": [3, 4, 5],
                    "source_files": [{"path": f"{OTHER}/foreign.step"}], "owner_id": OTHER}
        assert client.post("/api/uploads", headers=OTHER_AUTH, json=finalize).status_code == 400
        assert prefix_reads == []
        assets[f"{base}/sources/0.step"] = b"x" * len(STEP)
        assert client.post("/api/uploads", headers=AUTH, json=finalize).status_code == 400
        assert stored == []
        assets[f"{base}/sources/0.step"] = STEP
        result = client.post("/api/uploads", headers=AUTH, json=finalize)
        assert result.json() == {"id": UPLOAD}
        assert stored[0]["source_files"] == reserve.json()["sources"]
        assert stored[0]["owner_id"] == OWNER and stored[0]["visibility"] == "private"
        assert client.post("/api/uploads", headers=AUTH, json=finalize).status_code == 400


def test_view_is_pinned_and_unrelated_model_cannot_reuse_shared_id():
    state = {"v": 1, "camera": [1, 2, 3], "target": [0, 0, 0], "hidden": ["a", "a"], "selected": None,
             "explode": 0.25, "section": False, "axis": "z", "cut": 25, "mode": "xray", "preset": "original", "grid": True}

    def provider(request):
        path = request.url.path
        if path.endswith("/get_visible_model"):
            return httpx.Response(200, json=[{"id": MODEL, "version_number": 3, "owner_id": OWNER}])
        if path.endswith("/model_versions"):
            assert request.url.params["model_id"] == f"eq.{MODEL}"
            return httpx.Response(200, json=[{"id": REVISION, "number": 3}])
        if path.endswith("/get_saved_view"):
            return httpx.Response(200, json=[{"model_id": OTHER, "state": state}])
        assert path.endswith("/saved_views") and request.headers["authorization"] == AUTH["Authorization"]
        saved = json.loads(request.content)
        assert saved["version_id"] == REVISION and saved["user_id"] == OWNER
        assert saved["state"]["hidden"] == ["a"] and "credential" not in saved["state"]
        return httpx.Response(201, json=[saved])

    with app(provider) as client:
        url = f"/api/models/{MODEL}/views"
        assert client.get(url + f"?view={REVISION}").status_code == 404
        assert client.post(url, headers=AUTH, json={"state": {**state, "camera": [1e10, 0, 0]}}).status_code == 400
        saved = client.post(url, headers=AUTH, json={"state": {**state, "credential": "ignored"}, "shared": True})
        assert saved.status_code == 200, saved.text
        assert saved.json()["view"]["shared"] is True


def test_models_catalog_and_signed_in_bookmarks_are_filtered_server_side():
    listed = {"id": MODEL, "owner_id": OTHER, "visibility": "public", "part_count": 12, "thumbnail_path": None, "title": "Bearing"}

    def provider(request):
        path, params = request.url.path, request.url.params
        if path.endswith("/get_visible_model"):
            return httpx.Response(200, json=[listed])
        if path.endswith("/saved_models"):
            assert request.headers["authorization"] == AUTH["Authorization"]
            if request.method == "POST":
                assert json.loads(request.content) == {"user_id": OWNER, "model_id": MODEL}
                return httpx.Response(201)
            assert params["user_id"] == "eq." + OWNER
            return httpx.Response(200, json=[{"models": listed}, {"models": None}])
        assert path.endswith("/models") and params["visibility"] == "eq.public" and params["id"].startswith("not.in.(ca000000")
        return httpx.Response(200, json=[listed])

    with app(provider) as client:
        assert client.get("/api/models").json()["models"][0]["parts"] == 12
        assert client.get("/api/models?scope=saved").status_code == 401
        assert client.post(f"/api/models/{MODEL}/bookmark", headers=AUTH).json() == {"saved": True}
        assert len(client.get("/api/models?scope=saved", headers=AUTH).json()["models"]) == 1


def test_revision_commit_uses_reservation_version_and_maps_conflict():
    base = f"{OWNER}/{UPLOAD}"
    reservation = {
        "created_at": datetime.now(timezone.utc).isoformat(),
        "request_payload": {
            "kind": "model", "sources": [{"name": "gear.step", "size": len(STEP), "path": f"{base}/original.step"}],
            "revision": {"modelId": MODEL, "expected": 7, "label": "New cover", "notes": ""},
        },
    }
    assets = {f"{base}/original.step": STEP, f"{base}/model.glb": GLB, f"{base}/thumbnail.png": PNG}
    commits = []

    def provider(request):
        path = request.url.path
        if path.endswith("/upload_reservations"):
            assert request.url.params["user_id"] == f"eq.{OWNER}"
            assert request.method == "GET"
            return httpx.Response(200, json=[reservation])
        if path.endswith("/model_storage_usage"):
            return httpx.Response(200, json=1000)
        if path.startswith("/storage/v1/"):
            key = path.split("/models/", 1)[1]
            if "/info/" in path:
                return httpx.Response(200, json={"size": len(assets[key])})
            if request.method == "POST":
                return httpx.Response(200, json={"signedURL": signed_url(key)})
            return httpx.Response(206, content=assets[key])
        assert path.endswith("/commit_model_revision") and request.headers["apikey"] == "admin-key"
        payload = json.loads(request.content)
        assert payload["p_model"] == MODEL and payload["p_reservation"] == UPLOAD
        assert payload["p_owner"] == OWNER and payload["p_expected"] == 7
        assert payload["p_label"] == "New cover"
        commits.append(payload)
        return httpx.Response(200, json=REVISION) if len(commits) == 1 else httpx.Response(400, json={"code": "P0001"})

    with app(provider) as client:
        body = {"action": "finalize", "id": UPLOAD, "title": "New revision", "visibility": "private",
                "revisionOf": OTHER, "expected": 999}
        ok = client.post("/api/uploads", headers=AUTH, json=body)
        assert ok.json() == {"id": MODEL, "versionId": REVISION}
        assert client.post("/api/uploads", headers=AUTH, json=body).status_code == 409


def test_featured_stream_uses_anonymous_access_and_rechecks_public_visibility():
    key = f"{OWNER}/{MODEL}/model.glb"
    public = True
    rights = []

    def provider(request):
        assert request.headers.get("apikey") != "admin-key"
        if request.url.path.endswith("/rest/v1/models"):
            assert request.url.params["visibility"] == "eq.public"
            return httpx.Response(200, json=[{"glb_path": key, "owner_id": OWNER, "visibility": "public"}] if public else [])
        if request.method == "POST":
            rights.append(json.loads(request.content))
            return httpx.Response(200, json={"signedURL": signed_url(key)})
        assert not request.headers.get("authorization")
        return httpx.Response(200, content=GLB)

    with app(provider) as client:
        response = client.get("/api/featured/wireless", headers=AUTH)
        assert response.content == GLB and response.headers["content-type"] == "model/gltf-binary"
        assert "no-store" in response.headers["cache-control"]
        public = False
        assert client.get("/api/featured/wireless").status_code == 404
        assert rights == [{"expiresIn": 60}]

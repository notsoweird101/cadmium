"""Offline HTTP contracts; fake upstreams verify requests, not PostgreSQL RLS itself."""

import json
import socket
from datetime import datetime, timedelta, timezone

import httpx
import pytest
from fastapi.testclient import TestClient

from cadmium_api.config import Settings
from cadmium_api.main import create_app
from test_model_lifecycle import AUTH, MODEL, OTHER, OTHER_AUTH, OWNER, REVISION, STEP, UPLOAD, app, signed_url

JOB = "66666666-6666-4666-8666-666666666666"
KEY = "77777777-7777-4777-8777-777777777777"
LEASE = "88888888-8888-4888-8888-888888888888"
NOTICE = "99999999-9999-4999-8999-999999999999"
RAW = "provider-private-sentinel https://fixture.test/?token=do-not-disclose"
UNAVAILABLE = "A cloud service is temporarily unavailable. Please try again."
JOB_FIELDS = ("id", "kind", "status", "stage", "attempts", "max_attempts", "model_id", "version_id", "reservation_id",
              "created_at", "updated_at", "completed_at", "expires_at", "error_code")
NOTICE_FIELDS = ("id", "job_id", "kind", "message", "read_at", "created_at")


@pytest.fixture(autouse=True)
def offline(monkeypatch):
    def forbidden(*_args, **_kwargs):
        pytest.fail("Offline jobs tests must not resolve hosts or connect sockets")
    monkeypatch.setattr(socket, "getaddrinfo", forbidden)
    monkeypatch.setattr(socket.socket, "connect", forbidden)
    monkeypatch.setattr(socket.socket, "connect_ex", forbidden)


def unexpected(request):
    pytest.fail(f"Unexpected provider request: {request.method} {request.url.path}")


def caller(request, headers=AUTH):
    assert request.headers["apikey"] == "anon-key"
    assert request.headers["authorization"] == headers["Authorization"]


def service(request):
    assert request.headers["apikey"] == "admin-key"
    assert request.headers["authorization"] == "Bearer admin-key"


def stamp(hours=0):
    return (datetime.now(timezone.utc) + timedelta(hours=hours)).isoformat()


def job_row(**changes):
    return {"id": JOB, "kind": "model", "status": "queued", "stage": "queued", "attempts": 0, "max_attempts": 3,
            "model_id": MODEL, "version_id": REVISION, "reservation_id": UPLOAD, "created_at": stamp(),
            "updated_at": stamp(), "completed_at": None, "expires_at": None, "error_code": None,
            "owner_id": OWNER, "request_key": KEY, "lease_token": LEASE, "lease_expires_at": stamp(1),
            "input": {"path": RAW}, "result": {"path": RAW}, "provider_error": RAW, **changes}


def model_body(**changes):
    return {"kind": "model", "requestKey": KEY, "reservationId": UPLOAD,
            "details": {"title": " Assembly ", "description": "Fixture", "tags": [" gear "], "visibility": "private"}, **changes}


def download_body(**changes):
    return {"kind": "download", "requestKey": KEY, "modelId": MODEL, "versionId": REVISION, "format": "glb", **changes}


def assert_public(row, original):
    assert row == {field: original.get(field) for field in JOB_FIELDS}
    assert RAW not in json.dumps(row) and LEASE not in json.dumps(row)


def assert_error(response, status, message):
    assert response.status_code == status, response.text
    assert response.json() == {"error": message}
    assert response.headers["cache-control"] == "private, no-store"
    assert response.headers["x-content-type-options"] == "nosniff"
    assert RAW not in response.text and "admin-key" not in response.text


PROTECTED = [("GET", "/api/jobs", None), ("POST", "/api/jobs", model_body()),
             ("GET", f"/api/jobs/{JOB}", None), ("POST", f"/api/jobs/{JOB}/cancel", None),
             ("GET", f"/api/jobs/{JOB}/download", None), ("GET", "/api/notifications", None),
             ("POST", f"/api/notifications/{NOTICE}/read", None),
             ("POST", "/api/uploads", {"action": "reserve", "processing": "server", "files": [{"name": "gear.step", "size": len(STEP)}]}),
             ("POST", "/api/uploads", {"action": "resume", "id": UPLOAD})]


@pytest.mark.parametrize("options", [{}, {"jobs_enabled": True}, {"jobs_enabled": True, "supabase_url": "https://fixture.test"},
    {"jobs_enabled": True, "supabase_url": "https://fixture.test", "supabase_anon_key": "anon-key"},
    {"jobs_enabled": False, "supabase_url": "https://fixture.test", "supabase_anon_key": "anon-key", "supabase_service_role_key": "admin-key"}])
def test_unavailable_capability_never_calls_database(options):
    with TestClient(create_app(Settings(**options), transport=httpx.MockTransport(unexpected))) as client:
        response = client.get("/api/jobs/capabilities")
        assert response.status_code == 200
        assert response.json() == {"enabled": False, "serverFormats": ["STEP", "STP"], "resumableUploads": False}


@pytest.mark.parametrize("status", [200, 404, 503])
def test_capability_probes_only_schema_and_missing_migration_is_false(status):
    calls = []
    def provider(request):
        service(request)
        assert request.method == "GET" and request.url.path == "/rest/v1/background_jobs"
        assert dict(request.url.params) == {"select": "id", "limit": "0"}
        calls.append(request.url.path)
        return httpx.Response(status, json=[] if status == 200 else {"code": "42P01", "message": RAW})
    with app(provider, jobs_enabled=True) as client:
        response = client.get("/api/jobs/capabilities")
        assert response.json() == {"enabled": status == 200, "serverFormats": ["STEP", "STP"], "resumableUploads": status == 200}
        assert response.status_code == 200 and RAW not in response.text
    assert calls == ["/rest/v1/background_jobs"]


@pytest.mark.parametrize("method,path,body", PROTECTED)
@pytest.mark.parametrize("headers", [{}, {"Authorization": "Bearer invalid"}])
def test_jobs_require_authenticated_user(method, path, body, headers):
    with app(unexpected, jobs_enabled=True) as client:
        assert_error(client.request(method, path, json=body, headers=headers), 401, "Sign in required.")


@pytest.mark.parametrize("method,path,body", PROTECTED)
@pytest.mark.parametrize("profile", [[], [{"deletion_requested_at": "2026-01-01T00:00:00Z"}]])
def test_jobs_require_active_profile_before_business_access(method, path, body, profile):
    calls = []
    def provider(request):
        assert request.url.host == "fixture.test"
        caller(request)
        calls.append(request.url.path)
        if request.url.path == "/auth/v1/user":
            return httpx.Response(200, json={"id": OWNER})
        assert request.method == "GET" and request.url.path == "/rest/v1/profiles"
        assert dict(request.url.params) == {"select": "deletion_requested_at", "id": f"eq.{OWNER}", "limit": "1"}
        return httpx.Response(200, json=profile)
    settings = Settings(supabase_url="https://fixture.test", supabase_anon_key="anon-key", supabase_service_role_key="admin-key", jobs_enabled=True)
    with TestClient(create_app(settings, transport=httpx.MockTransport(provider))) as client:
        assert_error(client.request(method, path, json=body, headers=AUTH), 403, "Account is unavailable.")
    assert calls == ["/auth/v1/user", "/rest/v1/profiles"]


@pytest.mark.parametrize("method,path,body", PROTECTED[:7])
def test_disabled_jobs_do_not_touch_job_tables_or_rpcs(method, path, body):
    with app(unexpected) as client:
        assert_error(client.request(method, path, json=body, headers=AUTH), 503, "Background jobs are not enabled on this deployment.")


def test_server_reservation_and_resume_only_sign_immutable_source_keys():
    sources = [{"name": name, "size": len(STEP), "format": fmt, "unit": "mm", "translation": [0, 0, 0], "rotation": [0, 0, 0],
                "path": f"{OWNER}/{UPLOAD}/sources/{index}.{fmt.lower()}"}
               for index, (name, fmt) in enumerate((("gear.STEP", "STEP"), ("lid.stp", "STP")))]
    manifest = {"kind": "model", "processing": "server", "revision": None, "sources": sources}
    signed, writes = [], []
    def provider(request):
        path, params = request.url.path, request.url.params
        payload = json.loads(request.content) if request.content else None
        if path in {"/rest/v1/rpc/model_storage_usage", "/rest/v1/rpc/reserve_upload"}:
            caller(request)
            assert request.method == "POST" and payload == {}
            return httpx.Response(200, json=0 if path.endswith("model_storage_usage") else UPLOAD)
        service(request)
        if path == "/rest/v1/upload_reservations":
            assert params["id"] == f"eq.{UPLOAD}" and params["user_id"] == f"eq.{OWNER}" and params["finalized"] == "eq.false"
            if request.method == "PATCH":
                assert payload == {"request_payload": manifest}
                writes.append(payload)
                return httpx.Response(204)
            assert request.method == "GET" and params["select"] == "created_at,request_payload"
            return httpx.Response(200, json=[{"created_at": stamp(), "request_payload": manifest}])
        if path == "/rest/v1/background_jobs":
            assert dict(params) == {"select": "id", "reservation_id": f"eq.{UPLOAD}", "limit": "1"}
            return httpx.Response(200, json=[])
        assert path.startswith("/storage/v1/object/upload/sign/models/") and request.method == "POST"
        key = path.split("/models/", 1)[1]
        assert key in [source["path"] for source in sources] and payload == {}
        assert "x-upsert" not in request.headers
        signed.append(key)
        return httpx.Response(200, json={"url": f"/object/upload/sign/models/{key}?token=token-{len(signed)}"})
    files = [{"name": source["name"], "size": source["size"], "path": f"{OTHER}/forged", "format": "GLB"} for source in sources]
    with app(provider, jobs_enabled=True) as client:
        reserved = client.post("/api/uploads", headers=AUTH, json={"action": "reserve", "processing": "server", "files": files, "id": OTHER})
        assert reserved.status_code == 200, reserved.text
        first = reserved.json()
        assert first["id"] == UPLOAD and first["sources"] == sources
        assert first["uploads"] == {f"source_{i}": {"path": source["path"], "token": f"token-{i + 1}"} for i, source in enumerate(sources)}
        resumed = client.post("/api/uploads", headers=AUTH, json={"action": "resume", "id": UPLOAD, "files": [{"path": f"{OTHER}/forged"}]})
        assert resumed.status_code == 200 and resumed.json()["sources"] == sources
        assert resumed.json()["uploads"] == {f"source_{i}": {"path": source["path"], "token": f"token-{i + 3}"} for i, source in enumerate(sources)}
    assert len(writes) == 1 and signed == [source["path"] for source in sources] * 2


@pytest.mark.parametrize("filename", ["gear.stl", "gear.glb", "gear.iges", "bad\n.step", "bad\r.step", "bad\t.step", "bad\x00.step", "bad\x1f.step", "../gear.step", "bad\\gear.step", "bad\ud800.step"])
def test_server_reserve_rejects_unsupported_formats_and_unsafe_names_before_rpc(filename):
    with app(unexpected, jobs_enabled=True) as client:
        response = client.post("/api/uploads", headers=AUTH, content=json.dumps({"action": "reserve", "processing": "server", "files": [{"name": filename, "size": len(STEP)}]}))
        assert response.status_code == 400 and set(response.json()) == {"error"}
        assert filename not in response.json()["error"]


@pytest.mark.parametrize("enabled,body,status", [(False, {"processing": "server", "files": []}, 503),
    (True, {"processing": "server", "filename": "gear.step", "size": len(STEP)}, 503),
    (True, {"processing": "client", "files": []}, 400)])
def test_server_reservation_requires_explicit_capability_and_multi_manifest(enabled, body, status):
    with app(unexpected, jobs_enabled=enabled) as client:
        assert client.post("/api/uploads", headers=AUTH, json={"action": "reserve", **body}).status_code == status


def test_client_cannot_finalize_server_reservation():
    calls = []
    def provider(request):
        service(request)
        assert request.method == "GET" and request.url.path == "/rest/v1/upload_reservations"
        assert request.url.params["user_id"] == f"eq.{OWNER}" and request.url.params["id"] == f"eq.{UPLOAD}"
        calls.append(request.url.path)
        return httpx.Response(200, json=[{"created_at": stamp(), "request_payload": {"processing": "server"}}])
    with app(provider, jobs_enabled=True) as client:
        response = client.post("/api/uploads", headers=AUTH, json={"action": "finalize", "id": UPLOAD, "title": "Gear", "visibility": "private"})
        assert_error(response, 409, "Submit this original to background processing instead of client finalization.")
    assert calls == ["/rest/v1/upload_reservations"]


@pytest.mark.parametrize("case,status", [("foreign", 400), ("finalized", 400), ("aged", 400), ("queued", 409), ("client", 400), ("forged-path", 400)])
def test_resume_rejects_unavailable_reservations_without_signing(case, status):
    calls = []
    def provider(request):
        service(request)
        assert request.method == "GET"
        calls.append(request.url.path)
        if request.url.path == "/rest/v1/upload_reservations":
            expected_owner = OTHER if case == "foreign" else OWNER
            assert request.url.params["user_id"] == f"eq.{expected_owner}" and request.url.params["finalized"] == "eq.false"
            assert request.url.params["id"] == f"eq.{UPLOAD}"
            source = {"name": "gear.step", "size": len(STEP), "path": f"{OTHER if case == 'forged-path' else OWNER}/{UPLOAD}/sources/0.step"}
            row = {"created_at": stamp(-25 if case == "aged" else 0), "request_payload": {
                "kind": "model", "processing": "client" if case == "client" else "server", "sources": [source]}}
            return httpx.Response(200, json=[] if case in {"foreign", "finalized"} else [row])
        assert request.url.path == "/rest/v1/background_jobs" and request.url.params["reservation_id"] == f"eq.{UPLOAD}"
        return httpx.Response(200, json=[{"id": JOB}] if case == "queued" else [])
    with app(provider, jobs_enabled=True) as client:
        response = client.post("/api/uploads", headers=OTHER_AUTH if case == "foreign" else AUTH, json={"action": "resume", "id": UPLOAD})
        assert response.status_code == status and set(response.json()) == {"error"}
    assert len(calls) == (2 if case in {"queued", "forged-path"} else 1)


@pytest.mark.parametrize("kind", ["model", "download"])
def test_enqueue_202_uses_caller_rpc_normalizes_details_and_projects_full_row(kind):
    row, calls = job_row(kind=kind), []
    def provider(request):
        caller(request)
        assert request.method == "POST"
        calls.append(request.url.path)
        payload = json.loads(request.content)
        if request.url.path == "/rest/v1/rpc/model_storage_usage":
            assert payload == {}
            return httpx.Response(200, json=0)
        assert request.url.path == f"/rest/v1/rpc/enqueue_{kind}_job"
        expected = {"p_reservation": UPLOAD, "p_request_key": KEY, "p_details": {"title": "Assembly", "description": "Fixture", "tags": ["gear"], "visibility": "private"}}
        if kind == "download":
            expected = {"p_model": MODEL, "p_version": REVISION, "p_format": "glb", "p_request_key": KEY}
        assert payload == expected
        return httpx.Response(200, json=row)
    with app(provider, jobs_enabled=True) as client:
        response = client.post("/api/jobs", headers=AUTH, json=model_body() if kind == "model" else download_body())
        assert response.status_code == 202 and set(response.json()) == {"job"}
        assert_public(response.json()["job"], row)
    assert calls == (["/rest/v1/rpc/model_storage_usage"] if kind == "model" else []) + [f"/rest/v1/rpc/enqueue_{kind}_job"]


def test_download_without_version_delegates_revision_pinning_to_caller_rpc():
    def provider(request):
        caller(request)
        assert request.url.path == "/rest/v1/rpc/enqueue_download_job"
        assert json.loads(request.content) == {"p_model": MODEL, "p_version": None, "p_format": "original", "p_request_key": KEY}
        return httpx.Response(200, json=job_row(kind="download"))
    body = download_body(format="original")
    del body["versionId"]
    with app(provider, jobs_enabled=True) as client:
        assert client.post("/api/jobs", headers=AUTH, json=body).status_code == 202


def test_request_key_replay_and_changed_details_conflict_are_not_rewritten_by_http():
    requests, row = [], job_row(kind="download")
    def provider(request):
        caller(request)
        assert request.url.path == "/rest/v1/rpc/enqueue_download_job"
        payload = json.loads(request.content)
        requests.append(payload)
        if payload != requests[0]:
            return httpx.Response(400, json={"code": "P0001", "message": "idempotency_conflict", "details": RAW})
        return httpx.Response(200, json=row)
    with app(provider, jobs_enabled=True) as client:
        for _ in range(2):
            response = client.post("/api/jobs", headers=AUTH, json=download_body())
            assert response.status_code == 202 and response.json()["job"]["id"] == JOB
        conflict = client.post("/api/jobs", headers=AUTH, json=download_body(format="original"))
        assert_error(conflict, 409, "This request key already belongs to different details.")
    assert len(requests) == 3 and {request["p_request_key"] for request in requests} == {KEY}


@pytest.mark.parametrize("reason,status,message", [
    ("invalid_request", 400, "Check the job details."), ("invalid_file", 400, "The uploaded file or manifest is invalid."),
    ("reservation_unavailable", 409, "This upload reservation is unavailable. Check Jobs before trying again."),
    ("idempotency_conflict", 409, "This request key already belongs to different details."),
    ("quota_exceeded", 429, "Your background-job limit is reached. Wait for current work to finish."),
    ("permission_revoked", 404, "The requested model or account is unavailable."),
    ("revision_conflict", 409, "The model has a newer revision. Prepare a new revision request."),
    ("dependency_unavailable", 503, "Processing is temporarily unavailable.")])
def test_only_allowlisted_p0001_reasons_have_specific_safe_messages(reason, status, message, caplog):
    def provider(request):
        caller(request)
        assert request.url.path == "/rest/v1/rpc/enqueue_download_job"
        return httpx.Response(400, json={"code": "P0001", "message": reason, "details": RAW, "hint": RAW})
    with app(provider, jobs_enabled=True) as client:
        assert_error(client.post("/api/jobs", headers=AUTH, json=download_body()), status, message)
    assert RAW not in caplog.text


@pytest.mark.parametrize("code,reason", [("42501", "quota_exceeded"), ("P0001", RAW), ("P0001", "quota_exceeded " + RAW),
    ("P0001", {"private": RAW}), (None, "permission_revoked")])
def test_unknown_provider_errors_are_always_generic(code, reason, caplog):
    def provider(request):
        caller(request)
        return httpx.Response(400, json={"code": code, "message": reason, "details": RAW})
    with app(provider, jobs_enabled=True) as client:
        assert_error(client.post("/api/jobs", headers=AUTH, json=download_body()), 503, UNAVAILABLE)
    assert RAW not in caplog.text


@pytest.mark.parametrize("row", [None, [], {"id": "bad", "private": RAW}, {"id": None}])
def test_malformed_enqueue_response_is_not_returned_to_client(row):
    with app(lambda _request: httpx.Response(200, json=row), jobs_enabled=True) as client:
        assert_error(client.post("/api/jobs", headers=AUTH, json=download_body()), 503, UNAVAILABLE)


@pytest.mark.parametrize("raw,status,message", [(b"", 400, "Invalid JSON request."), (b"{", 400, "Invalid JSON request."),
    (b"[]", 400, "Expected a JSON object."), (b"null", 400, "Expected a JSON object."), (b' {"value": NaN}', 400, "Invalid JSON request."),
    (b"\xff", 400, "Invalid JSON request."), (b" " * 32769, 413, "Request too large.")])
def test_malformed_or_oversized_body_never_reaches_business_rpc(raw, status, message):
    with app(unexpected, jobs_enabled=True) as client:
        assert_error(client.post("/api/jobs", headers=AUTH, content=raw), status, message)


@pytest.mark.parametrize("body", [model_body(requestKey="bad"), model_body(reservationId="bad"), model_body(details={"title": " "}),
    model_body(details={"title": "x" * 141}), model_body(details={"title": "Gear", "tags": ["x"] * 13}),
    model_body(details={"title": "Gear", "visibility": "friends"}), model_body(owner_id=OTHER),
    model_body(details={"title": "Gear", "path": RAW}), download_body(modelId="bad"), download_body(versionId="bad"),
    download_body(format="zip"), download_body(kind="notify"), download_body(input={"path": RAW})])
def test_invalid_ids_fields_and_client_authority_are_rejected(body):
    with app(unexpected, jobs_enabled=True) as client:
        assert_error(client.post("/api/jobs", headers=AUTH, json=body), 400, "Invalid background-job request.")


@pytest.mark.parametrize("details", [{"title": "Gear\x00"}, {"title": "Gear", "description": "private\x00"}, {"title": "Gear", "tags": ["tag\x00"]}])
def test_nul_in_model_details_is_rejected_before_storage_usage(details):
    with app(unexpected, jobs_enabled=True) as client:
        assert_error(client.post("/api/jobs", headers=AUTH, json=model_body(details=details)), 400, "Invalid model details.")


@pytest.mark.parametrize("method,path,message", [("GET", "/api/jobs/not-a-uuid", "Job not found."),
    ("POST", "/api/jobs/not-a-uuid/cancel", "Job not found."), ("GET", "/api/jobs/not-a-uuid/download", "Job not found."),
    ("POST", "/api/notifications/not-a-uuid/read", "Notification not found.")])
def test_malformed_route_ids_do_not_query_provider(method, path, message):
    with app(unexpected, jobs_enabled=True) as client:
        assert_error(client.request(method, path, headers=AUTH), 404, message)


def test_model_enqueue_checks_actual_usage_before_calling_enqueue():
    def provider(request):
        caller(request)
        assert request.url.path == "/rest/v1/rpc/model_storage_usage"
        return httpx.Response(200, json=101)
    with app(provider, jobs_enabled=True, storage_limit_bytes=100) as client:
        assert_error(client.post("/api/jobs", headers=AUTH, json=model_body()), 400,
                     "Storage allowance exceeded. Remove unused files before queuing more work.")


def test_job_lists_and_details_are_owner_filtered_bounded_and_projected():
    rows = [job_row(), job_row(id=KEY, owner_id=OTHER)]
    def provider(request):
        headers = AUTH if request.headers["authorization"] == AUTH["Authorization"] else OTHER_AUTH
        caller(request, headers)
        owner = OWNER if headers == AUTH else OTHER
        params = request.url.params
        assert request.method == "GET" and request.url.path == "/rest/v1/background_jobs"
        assert params["select"] == ",".join(JOB_FIELDS) and params["owner_id"] == f"eq.{owner}"
        if "id" in params:
            assert params["limit"] == "1"
        else:
            assert params["order"] == "created_at.desc,id.desc" and params["limit"] == "50"
        return httpx.Response(200, json=[row for row in rows if row["owner_id"] == owner and params.get("id", f"eq.{row['id']}") == f"eq.{row['id']}"])
    with app(provider, jobs_enabled=True) as client:
        for headers, row in zip((AUTH, OTHER_AUTH), rows, strict=True):
            response = client.get("/api/jobs", headers=headers)
            assert response.status_code == 200 and len(response.json()["jobs"]) == 1
            assert_public(response.json()["jobs"][0], row)
        assert_public(client.get(f"/api/jobs/{JOB}", headers=AUTH).json()["job"], rows[0])
        for method, suffix in (("GET", ""), ("POST", "/cancel"), ("GET", "/download")):
            assert_error(client.request(method, f"/api/jobs/{JOB}{suffix}", headers=OTHER_AUTH), 404, "Job not found.")


def test_cancel_calls_owner_rpc_instead_of_patching_state_or_trusting_client_lease():
    row, calls = job_row(status="running"), []
    def provider(request):
        caller(request)
        calls.append(request.url.path)
        if request.method == "GET":
            assert request.url.path == "/rest/v1/background_jobs"
            assert request.url.params["owner_id"] == f"eq.{OWNER}" and request.url.params["id"] == f"eq.{JOB}"
            return httpx.Response(200, json=[row])
        assert request.method == "POST" and request.url.path == "/rest/v1/rpc/cancel_background_job"
        assert json.loads(request.content) == {"p_job": JOB}
        row.update(status="cancelled", stage="cancelled", lease_token=None)
        return httpx.Response(200, json=row)
    with app(provider, jobs_enabled=True) as client:
        for _ in range(2):
            response = client.post(f"/api/jobs/{JOB}/cancel", headers=AUTH, json={"lease_token": OTHER, "status": "succeeded"})
            assert response.status_code == 200 and response.json()["job"]["status"] == "cancelled"
            assert_public(response.json()["job"], row)
    assert calls == ["/rest/v1/background_jobs", "/rest/v1/rpc/cancel_background_job"] * 2


def test_notifications_list_count_and_read_keep_owner_scope_and_safe_columns():
    notices = [{"id": NOTICE, "owner_id": OWNER, "job_id": JOB, "kind": "succeeded", "message": "Processing finished.", "read_at": None, "created_at": stamp()},
               {"id": KEY, "owner_id": OTHER, "job_id": UPLOAD, "kind": "failed", "message": RAW, "read_at": None, "created_at": stamp()}]
    reads = []
    def provider(request):
        caller(request)
        if request.url.path == "/rest/v1/rpc/read_job_notification":
            assert request.method == "POST"
            payload = json.loads(request.content)
            assert set(payload) == {"p_notification"}
            reads.append(payload["p_notification"])
            if payload["p_notification"] == NOTICE:
                notices[0]["read_at"] = stamp()
                return httpx.Response(200, json=True)
            return httpx.Response(200, json=False)
        assert request.url.path == "/rest/v1/notifications" and request.url.params["owner_id"] == f"eq.{OWNER}"
        if request.method == "HEAD":
            assert dict(request.url.params) == {"select": "*", "owner_id": f"eq.{OWNER}", "read_at": "is.null"}
            assert request.headers["prefer"] == "count=exact"
            return httpx.Response(200, headers={"content-range": f"*/{int(notices[0]['read_at'] is None)}"})
        assert request.method == "GET" and request.url.params["select"] == ",".join(NOTICE_FIELDS)
        assert request.url.params["limit"] == "50" and request.url.params["order"] == "created_at.desc,id.desc"
        return httpx.Response(200, json=[{field: notices[0][field] for field in NOTICE_FIELDS}])
    with app(provider, jobs_enabled=True) as client:
        response = client.get("/api/notifications", headers=AUTH)
        assert response.status_code == 200 and response.json()["unread"] == 1
        assert response.json()["notifications"] == [{field: notices[0][field] for field in NOTICE_FIELDS}]
        assert RAW not in response.text and "owner_id" not in response.text
        for _ in range(2):
            assert client.post(f"/api/notifications/{NOTICE}/read", headers=AUTH).json() == {"read": True}
        assert_error(client.post(f"/api/notifications/{KEY}/read", headers=AUTH), 404, "Notification not found.")
        assert client.get("/api/notifications", headers=AUTH).json()["unread"] == 0
    assert reads == [NOTICE, NOTICE, KEY] and notices[1]["read_at"] is None


class DownloadProvider:
    def __init__(self, fmt="glb", archive=False):
        self.job = job_row(kind="download", status="succeeded", expires_at=stamp(1))
        self.current = {"id": MODEL, "owner_id": OTHER, "visibility": "public", "version_number": 9, "glb_path": f"{OTHER}/{MODEL}/latest.glb"}
        self.revision = {"glb_path": f"{OTHER}/{REVISION}/old.glb", "original_path": f"{OTHER}/{REVISION}/old.step", "source_files": []}
        path = f"{OWNER}/jobs/{JOB}/{LEASE}/export.zip" if archive else self.revision["glb_path" if fmt == "glb" else "original_path"]
        self.internal = {"input": {"format": fmt}, "lease_token": LEASE, "result": {"path": path, "archive": archive, "filename": "Assembly.zip" if archive else "Assembly." + fmt}}
        self.visible, self.calls, self.signs = True, [], []

    def __call__(self, request):
        path, params = request.url.path, request.url.params
        if path == "/rest/v1/background_jobs" and params["select"] == ",".join(JOB_FIELDS):
            caller(request)
            assert dict(params) == {"select": ",".join(JOB_FIELDS), "id": f"eq.{JOB}", "owner_id": f"eq.{OWNER}", "limit": "1"}
            self.calls.append("job")
            return httpx.Response(200, json=[self.job])
        if path == "/rest/v1/rpc/get_visible_model":
            caller(request)
            assert json.loads(request.content) == {"model_uuid": MODEL}
            self.calls.append("visibility")
            return httpx.Response(200, json=[self.current] if self.visible else [])
        service(request)
        if path == "/rest/v1/background_jobs":
            assert dict(params) == {"select": "result,input,lease_token", "id": f"eq.{JOB}", "owner_id": f"eq.{OWNER}", "status": "eq.succeeded", "limit": "1"}
            self.calls.append("internal")
            return httpx.Response(200, json=[self.internal] if self.internal else [])
        if path == "/rest/v1/model_versions":
            assert dict(params) == {"select": "glb_path,original_path,source_files", "id": f"eq.{REVISION}", "model_id": f"eq.{MODEL}", "limit": "1"}
            self.calls.append("revision")
            return httpx.Response(200, json=[self.revision] if self.revision else [])
        assert path.startswith("/storage/v1/object/sign/models/") and request.method == "POST"
        assert json.loads(request.content) == {"expiresIn": 60}
        self.calls.append("sign")
        self.signs.append(path.split("/models/", 1)[1])
        return httpx.Response(200, json={"signedURL": signed_url(self.signs[-1]).replace("token=fixture", f"token=fresh-{len(self.signs)}")})


@pytest.mark.parametrize("fmt,archive", [("glb", False), ("original", False), ("original", True)])
def test_download_freshly_checks_visibility_and_pinned_revision_before_each_short_signature(fmt, archive):
    provider = DownloadProvider(fmt, archive)
    with app(provider, jobs_enabled=True) as client:
        first = client.get(f"/api/jobs/{JOB}/download", headers=AUTH)
        second = client.get(f"/api/jobs/{JOB}/download", headers=AUTH)
        assert first.status_code == second.status_code == 200
        assert first.json()["filename"] == provider.internal["result"]["filename"]
        assert first.json()["url"].endswith("token=fresh-1&download=") and second.json()["url"].endswith("token=fresh-2&download=")
        assert second.headers["cache-control"] == "private, no-store"
        provider.visible = False
        assert_error(client.get(f"/api/jobs/{JOB}/download", headers=AUTH), 404, "Model not found, or you do not have access.")
    assert provider.calls == ["job", "visibility", "internal", "revision", "sign"] * 2 + ["job", "visibility"]
    assert provider.signs == [provider.internal["result"]["path"]] * 2
    assert provider.current["glb_path"] not in provider.signs


@pytest.mark.parametrize("changes,status,message", [({"status": "expired"}, 410, "This prepared download has expired."),
    ({"expires_at": stamp(-1)}, 410, "This prepared download has expired."), ({"status": "queued"}, 409, "The download is not ready."),
    ({"kind": "model"}, 409, "The download is not ready."), ({"expires_at": None}, 503, UNAVAILABLE),
    ({"expires_at": "not-a-time"}, 503, UNAVAILABLE), ({"expires_at": "2026-01-01T00:00:00"}, 503, UNAVAILABLE)])
def test_download_expiry_and_state_fail_before_visibility_or_signing(changes, status, message):
    provider = DownloadProvider()
    provider.job.update(changes)
    with app(provider, jobs_enabled=True) as client:
        assert_error(client.get(f"/api/jobs/{JOB}/download", headers=AUTH), status, message)
    assert provider.calls == ["job"] and provider.signs == []


@pytest.mark.parametrize("case", ["foreign-archive", "wrong-job", "wrong-lease", "archive-glb", "string-archive",
    "different-owned-path", "current-not-pinned", "foreign-direct", "traversal", "original-multiple-sources", "invalid-format"])
def test_download_rejects_paths_not_exactly_bound_to_job_or_pinned_revision(case):
    archive = case in {"foreign-archive", "wrong-job", "wrong-lease", "archive-glb", "string-archive"}
    provider = DownloadProvider("original" if archive or case == "original-multiple-sources" else "glb", archive)
    result = provider.internal["result"]
    if case == "foreign-archive":
        result["path"] = f"{OTHER}/jobs/{JOB}/{LEASE}/export.zip"
    elif case == "wrong-job":
        result["path"] = f"{OWNER}/jobs/{KEY}/{LEASE}/export.zip"
    elif case == "wrong-lease":
        result["path"] = f"{OWNER}/jobs/{JOB}/{KEY}/export.zip"
    elif case == "archive-glb":
        provider.internal["input"]["format"] = "glb"
    elif case == "string-archive":
        result["archive"] = "true"
    elif case == "different-owned-path":
        result["path"] = f"{OTHER}/{REVISION}/unrelated.glb"
    elif case == "current-not-pinned":
        result["path"] = provider.current["glb_path"]
    elif case == "foreign-direct":
        result["path"] = provider.revision["glb_path"] = f"{OWNER}/{REVISION}/old.glb"
    elif case == "traversal":
        result["path"] = provider.revision["glb_path"] = f"{OTHER}/../private.glb"
    elif case == "original-multiple-sources":
        provider.revision["source_files"] = [{}, {}]
    else:
        provider.internal["input"]["format"] = "zip"
    with app(provider, jobs_enabled=True) as client:
        assert_error(client.get(f"/api/jobs/{JOB}/download", headers=AUTH), 503, UNAVAILABLE)
    assert provider.calls == ["job", "visibility", "internal", "revision"] and provider.signs == []


@pytest.mark.parametrize("filename", ["", "x" * 201, "bad\r.glb", "bad\n.glb", "bad/part.glb", "bad\\part.glb", "bad\x00.glb", None])
def test_download_rejects_unsafe_content_disposition_name_without_signing(filename):
    provider = DownloadProvider()
    provider.internal["result"]["filename"] = filename
    with app(provider, jobs_enabled=True) as client:
        assert_error(client.get(f"/api/jobs/{JOB}/download", headers=AUTH), 503, UNAVAILABLE)
    assert provider.signs == []


@pytest.mark.parametrize("missing", ["internal", "revision"])
def test_download_missing_internal_record_or_pinned_revision_never_signs(missing):
    provider = DownloadProvider()
    setattr(provider, missing, None)
    with app(provider, jobs_enabled=True) as client:
        assert_error(client.get(f"/api/jobs/{JOB}/download", headers=AUTH), 404, "The requested model revision is unavailable.")
    assert provider.signs == []


@pytest.mark.parametrize("boundary", ["job", "visibility", "internal", "revision", "sign"])
@pytest.mark.parametrize("failure", ["json", "non-json", "network"])
def test_download_provider_failures_stop_at_boundary_without_raw_error_body(boundary, failure, caplog):
    provider = DownloadProvider()
    def upstream(request):
        response = provider(request)
        if provider.calls[-1] != boundary:
            return response
        if failure == "network":
            raise httpx.ReadTimeout(RAW, request=request)
        if failure == "non-json":
            return httpx.Response(503, text=RAW)
        return httpx.Response(500, json={"code": "XX000", "message": RAW, "details": RAW})
    with app(upstream, jobs_enabled=True) as client:
        assert_error(client.get(f"/api/jobs/{JOB}/download", headers=AUTH), 503, UNAVAILABLE)
    order = ["job", "visibility", "internal", "revision", "sign"]
    assert provider.calls == order[:order.index(boundary) + 1]
    assert RAW not in caplog.text


@pytest.mark.parametrize("field", ["title", "description", "tags"])
def test_unpaired_unicode_in_model_details_is_a_bad_request_not_a_server_crash(field):
    calls = []
    def provider(request):
        caller(request)
        assert request.url.path == "/rest/v1/rpc/model_storage_usage"
        calls.append(request.url.path)
        return httpx.Response(200, json=0)
    body = model_body()
    body["details"][field] = ["bad\ud800"] if field == "tags" else "bad\ud800"
    with app(provider, jobs_enabled=True) as client:
        response = client.post("/api/jobs", headers=AUTH, content=json.dumps(body))
        assert response.status_code == 400 and set(response.json()) == {"error"}
    assert calls == []


# Regression JOBS-API-001: reject incompatible names before minting upload tokens.
@pytest.mark.parametrize("filename", ["gear\x7f.step", "gear:part.step", "\U0001f600" * 90 + ".step"], ids=["del-control", "colon", "utf16-limit"])
def test_server_reserve_rejects_converter_incompatible_names(filename):
    from cadmium_api.job_conversion import ConversionError, _manifest
    entry = {"file": "source-0.step", "name": filename, "format": "STEP", "size": len(STEP),
             "unit": "mm", "translation": [0, 0, 0], "rotation": [0, 0, 0]}
    with pytest.raises(ConversionError) as caught:
        _manifest({"sources": [entry]})
    assert caught.value.code == "invalid_file"
    calls = []
    def provider(request):
        calls.append(request.url.path)
        if request.url.path in {"/rest/v1/rpc/model_storage_usage", "/rest/v1/rpc/reserve_upload"}:
            caller(request)
            return httpx.Response(200, json=0 if request.url.path.endswith("model_storage_usage") else UPLOAD)
        service(request)
        if request.url.path == "/rest/v1/upload_reservations":
            assert request.method == "PATCH"
            assert json.loads(request.content)["request_payload"]["sources"][0]["name"] == filename
            return httpx.Response(204)
        path = f"{OWNER}/{UPLOAD}/sources/0.step"
        assert request.url.path == "/storage/v1/object/upload/sign/models/" + path
        return httpx.Response(200, json={"url": f"/object/upload/sign/models/{path}?token=offline"})
    with app(provider, jobs_enabled=True) as client:
        response = client.post("/api/uploads", headers=AUTH, json={"action": "reserve", "processing": "server", "files": [{"name": filename, "size": len(STEP)}]})
        assert response.status_code == 400, response.text
    assert calls == []

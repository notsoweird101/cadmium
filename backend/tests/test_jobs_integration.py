"""Opt-in REAL local SQL / HTTP Provider / RabbitMQ / Celery / sandboxed STEP tests.

Required: CADMIUM_TEST_DATABASE_URL (disposable cadmium_jobs_test_integration) AND
CADMIUM_TEST_BROKER_URL (loopback cadmium_fixture / cadmium-test). No dotenv.
See backend/docs/jobs/INTEGRATION.md for the explicit HTTP emulation boundary.
"""

import io
import json
import os
from pathlib import Path
import struct
import sys
import tempfile
from urllib.parse import urlsplit
from uuid import uuid4
import zipfile

import pytest

pytest.importorskip("psycopg", reason="Install the local test dependency psycopg[binary]>=3.2,<4")
pytest.importorskip("celery", reason="Install backend dependencies, including Celery, for the local jobs harness")

from cadmium_api.broker import TASKS
from cadmium_api.errors import ProviderError
from fixtures.jobs_http_fixture import PUBLIC_KEY, SERVICE_KEY
from fixtures.jobs_integration_support import CONVERTER, NODE, IntegrationRig, local_broker_url, originals, wait_for
from test_jobs_database import local_connection_options, local_database  # Reuse the unchanged guarded SQL fixture.


@pytest.fixture(scope="module")
def local_optin():
    database = os.environ.get("CADMIUM_TEST_DATABASE_URL")
    broker = os.environ.get("CADMIUM_TEST_BROKER_URL")
    if not database or not broker:
        pytest.skip("REAL integration requires BOTH CADMIUM_TEST_DATABASE_URL and CADMIUM_TEST_BROKER_URL; no default services are contacted")
    options = local_connection_options(database)
    if options["dbname"] != "cadmium_jobs_test_integration":
        raise ValueError("Integration resets only the dedicated cadmium_jobs_test_integration database")
    broker = local_broker_url(broker)
    sandbox = Path("/usr/bin/sandbox-exec") if sys.platform == "darwin" else Path("/usr/bin/bwrap")
    if sys.platform not in {"darwin", "linux"} or not sandbox.is_file() or not NODE.is_file() or not (CONVERTER / "node_modules").is_dir():
        pytest.skip("REAL STEP integration needs Node 24, converter npm ci and a native sandbox; no unsafe fallback")
    return broker


@pytest.fixture(scope="module")
def integration_database(request, local_optin):
    # Resolve AFTER both opt-ins/guards, so a missing/unsafe broker cannot reset SQL.
    return request.getfixturevalue("local_database")


@pytest.fixture
def rig(integration_database, local_optin):
    db = integration_database
    reset = "truncate auth.users, public.job_artifacts, public.maintenance_jobs, storage.objects cascade"
    db.execute(reset)
    try:
        with tempfile.TemporaryDirectory(prefix="cadmium-integration-") as directory:
            with IntegrationRig(db, local_optin, Path(directory)) as fixture:
                yield fixture
    finally:
        # All owned consumers and HTTP connections have stopped before resetting rows.
        db.execute(reset)


@pytest.mark.parametrize("url", [
    "amqp://cadmium_fixture:fixture-only@remote.example:5672/cadmium-test",
    "amqp://cadmium_fixture:fixture-only@127.0.0.1:5672/production",
    "amqp://guest:guest@127.0.0.1:5672/cadmium-test",
    "amqp://cadmium_fixture:fixture-only@localhost/cadmium-test",
    "amqp://cadmium_fixture:fixture-only@localhost:5672/cadmium-test?heartbeat=1",
    "amqp://cadmium_fixture:fixture-only@localhost:5672/cadmium-test#fragment",
    "memory://", "amqp://cadmium_fixture:fixture-only@localhost.evil:5672/cadmium-test",
])
def test_broker_guard_rejects_non_fixture_endpoints(url):
    with pytest.raises(ValueError):
        local_broker_url(url)


def test_broker_guard_pins_localhost_without_dns():
    value = local_broker_url("amqp://cadmium_fixture:fixture-only@localhost:54084/cadmium-test")
    assert urlsplit(value).hostname == "127.0.0.1"
    assert urlsplit(value).port == 54084


def assert_safe_job(job):
    assert {"id", "kind", "status", "stage", "attempts", "model_id", "version_id"} <= set(job)
    assert not {"input", "result", "lease_token", "lease_expires_at", "request_key", "owner_id"} & set(job)
    assert "token=" not in json.dumps(job) and "amqp://" not in json.dumps(job)


def assert_wire(rig, message, job, event, kind):
    assert message["content_type"] == "application/json" and message["content_encoding"] == "utf-8"
    assert message["headers"]["task"] == TASKS[kind] and message["headers"]["id"] == event
    args, kwargs, embedded = message["payload"]
    assert args == [job] and kwargs == {}
    assert embedded == {"callbacks": None, "errbacks": None, "chain": None, "chord": None}
    suffix = {"model": "model-processing", "download": "exports", "notify": "notifications"}[kind]
    # Kombu can optimize a direct exchange to RabbitMQ's default exchange + exact queue name.
    assert (message["delivery"]["exchange"], message["delivery"]["routing_key"]) in {
        (rig.namespace + ".tasks", suffix), ("", rig.namespace + "." + suffix),
    }
    assert message["properties"]["delivery_mode"] == 2
    encoded = json.dumps(message["payload"])
    assert all(value not in encoded for value in ("sources", "lease_token", "supabase", "token=", "ISO-10303", "glTF"))


def committed_snapshot(rig, job):
    # One SQL statement snapshot, not independently timed table mocks/queries.
    return rig.db.scalar("""select jsonb_build_object(
        'status', b.status, 'stage', b.stage, 'version', b.version_id,
        'models', (select count(*) from public.models where id=b.model_id),
        'versions', (select count(*) from public.model_versions where model_id=b.model_id),
        'finalized', (select finalized from public.upload_reservations where id=b.reservation_id),
        'notify', (select count(*) from public.job_outbox where job_id=b.id and event='notify'))
        from public.background_jobs b where b.id=%s""", (job,))


def assert_real_outputs(rig, row, *, parts=2, bbox=(30, 20, 30)):
    model = rig.db.scalar("select to_jsonb(m) from public.models m where id=%s", (row["model_id"],))
    assert model["bbox"] == pytest.approx(bbox, abs=1e-6)
    assert model["part_count"] == parts and model["tri_count"] == parts * 12
    glb, mime = rig.http.files[model["glb_path"]]
    assert mime == "model/gltf-binary"
    magic, version, size, json_size, chunk = struct.unpack_from("<4s4I", glb)
    assert (magic, version, size, chunk) == (b"glTF", 2, len(glb), 0x4E4F534A)
    document = json.loads(glb[20:20 + json_size])
    assert document["asset"]["version"] == "2.0"
    assert document["extensionsRequired"] == ["EXT_meshopt_compression"]
    assert len(document["meshes"]) == parts
    assert sum(document["accessors"][primitive["indices"]]["count"] // 3
               for mesh in document["meshes"] for primitive in mesh["primitives"]) == parts * 12
    png, mime = rig.http.files[model["thumbnail_path"]]
    assert mime == "image/png" and png[:8] == b"\x89PNG\r\n\x1a\n"
    assert png[12:16] == b"IHDR" and struct.unpack_from(">2I", png, 16) == (384, 384)
    assert len(png) > 1000
    assert rig.db.scalar("select count(*) from public.job_artifacts where job_id=%s and state='retained'", (row["id"],)) == 2
    return model, glb


def test_sql_backed_http_enforces_roles_and_api_projections(rig):
    owner, auth = rig.http.add_user()
    other, other_auth = rig.http.add_user()
    assert rig.request("GET", "/jobs/capabilities", {}) == {"enabled": True, "serverFormats": ["STEP", "STP"], "resumableUploads": True}
    rig.request("GET", "/jobs", {}, expected=401)
    job, reservation, body = rig.enqueue_model(auth)
    assert_safe_job(job)
    assert job["status"] == "queued" and job["attempts"] == 0
    assert rig.queue_status("model") == (0, 0)  # HTTP never publishes.
    assert rig.event(job["id"])["published_at"] is None
    assert rig.request("POST", "/jobs", auth, expected=202, json=body)["job"]["id"] == job["id"]
    alias = {**body, "requestKey": str(uuid4())}
    assert rig.request("POST", "/jobs", auth, expected=202, json=alias)["job"]["id"] == job["id"]
    rig.request("POST", "/jobs", auth, expected=409, json={**body, "details": {**body["details"], "title": "Different details"}})
    assert rig.db.scalar("select count(*) from public.background_jobs") == 1
    assert rig.db.scalar("select count(*) from public.background_job_requests") == 2
    rig.request("GET", "/jobs/" + job["id"], other_auth, expected=404)
    assert rig.request("GET", "/jobs", other_auth) == {"jobs": []}
    assert rig.request("GET", "/notifications", other_auth) == {"notifications": [], "unread": 0}
    rig.request("POST", "/uploads", auth, expected=409, json={"action": "resume", "id": reservation["id"]})
    response = rig.assets.get(rig.http.url + "/rest/v1/background_jobs", params={"select": "*"}, headers={"apikey": PUBLIC_KEY, **auth})
    assert response.status_code == 403 and response.json()["code"] == "42501"
    response = rig.assets.post(rig.http.url + "/rest/v1/rpc/claim_background_job", json={"p_job": job["id"]}, headers={"apikey": PUBLIC_KEY, **other_auth})
    assert response.status_code == 403 and response.json()["code"] == "42501"
    response = rig.assets.patch(rig.http.url + "/rest/v1/upload_reservations", json={"finalized": True}, headers={"apikey": SERVICE_KEY})
    assert response.status_code == 405  # Even this local emulation refuses unfiltered writes.
    assert rig.db.scalar("select finalized from public.upload_reservations where id=%s", (reservation["id"],)) is False
    assert rig.db.row(job["id"])["attempts"] == 0
    assert all(item["role"] == "authenticated" and item["owner"] == owner
               for item in rig.http.observations("enqueue_model_job"))
    assert other != owner


def test_real_step_commit_notification_and_duplicate_delivery(rig):
    owner, auth = rig.http.add_user()
    _, other_auth = rig.http.add_user()
    job, reservation, _ = rig.enqueue_model(auth)
    job_id = job["id"]
    execute = rig.event(job_id)
    gate = rig.http.pause_once("finish_model_job")
    rig.start_worker("notify")
    rig.publish(job_id, event="notify")  # Real premature delivery: SQL must NOT insert.
    early = rig.wait_rpc("deliver_job_notification", job_id)
    assert early[0]["outcome"] is False and rig.notice_count(job_id) == 0
    assert rig.dispatch() == 1
    assert rig.event(job_id)["published_at"] is not None
    assert_wire(rig, rig.raw_messages("model")[0], job_id, execute["id"], "model")
    rig.start_worker("model")
    wait_for(gate.entered.is_set, "worker before atomic model finish", workers=rig.workers)
    assert committed_snapshot(rig, job_id) == {"status": "running", "stage": "publishing", "version": None,
                                              "models": 0, "versions": 0, "finalized": False, "notify": 0}
    assert rig.notice_count(job_id) == 0
    gate.release.set()
    done = rig.wait_job(job_id)
    rig.wait_rpc("finish_model_job", job_id)
    assert committed_snapshot(rig, job_id) == {"status": "succeeded", "stage": "ready", "version": done["version_id"],
                                              "models": 1, "versions": 1, "finalized": True, "notify": 1}
    assert done["attempts"] == 1 and rig.notice_count(job_id) == 0
    model, _ = assert_real_outputs(rig, done)
    assert model["owner_id"] == owner and model["source_files"] == reservation["sources"]
    for stored, original in zip(reservation["sources"], originals(), strict=True):
        assert rig.http.files[stored["path"]][0] == original["data"]
    phases = [item["stage"] for item in rig.http.observations("advance_background_job", job_id)]
    assert phases == ["validating", "validating", "converting", "thumbnail", "publishing", "publishing"]
    assert rig.dispatch() == 1  # Separate, second outbox dispatch delivers the committed notification.
    rig.wait_rpc("deliver_job_notification", job_id, 2)
    assert rig.notice_count(job_id) == 1
    response = rig.request("GET", "/notifications", auth)
    assert response["unread"] == 1 and len(response["notifications"]) == 1
    notification = response["notifications"][0]
    assert notification["job_id"] == job_id and notification["message"] == "Your model is ready to view."
    assert rig.request("GET", "/notifications", other_auth) == {"notifications": [], "unread": 0}
    rig.request("POST", "/notifications/" + notification["id"] + "/read", other_auth, expected=404)
    rig.request("POST", "/notifications/" + notification["id"] + "/read", auth)
    read_at = rig.request("GET", "/notifications", auth)["notifications"][0]["read_at"]
    rig.request("POST", "/notifications/" + notification["id"] + "/read", auth)
    assert rig.request("GET", "/notifications", auth)["unread"] == 0
    rig.publish(job_id, event_id=execute["id"])
    rig.publish(job_id, event="notify", event_id=rig.event(job_id, "notify")["id"])
    rig.wait_rpc("claim_background_job", job_id, 2)
    rig.wait_rpc("deliver_job_notification", job_id, 3)
    assert rig.db.row(job_id)["attempts"] == 1
    assert rig.db.scalar("select count(*) from public.model_versions where model_id=%s", (done["model_id"],)) == 1
    assert rig.notice_count(job_id) == 1
    assert rig.request("GET", "/notifications", auth)["notifications"][0]["read_at"] == read_at
    assert_safe_job(rig.request("GET", "/jobs/" + job_id, auth)["job"])


def test_immutable_revision_glb_and_original_zip_revoke_signing(rig):
    _, owner_auth = rig.http.add_user()
    _, requester_auth = rig.http.add_user()
    first, reservation, _ = rig.enqueue_model(owner_auth)
    assert rig.dispatch() == 1
    rig.start_worker("model")
    first = rig.wait_job(first["id"])
    model, original_glb = assert_real_outputs(rig, first)
    glb_job = rig.enqueue_download(requester_auth, model["id"], first["version_id"], "glb")
    zip_job = rig.enqueue_download(requester_auth, model["id"], first["version_id"], "original")
    revised, _, _ = rig.enqueue_model(owner_auth, originals()[:1], revisionOf=model["id"], revisionLabel="One-block revision")
    assert rig.dispatch() >= 4  # Initial notice, two exports, revision; no export consumer yet.
    revised = rig.wait_job(revised["id"])
    assert revised["model_id"] == model["id"] and revised["version_id"] != first["version_id"]
    assert_real_outputs(rig, revised, parts=1, bbox=(10, 20, 30))
    assert rig.db.scalar("select version_number from public.models where id=%s", (model["id"],)) == 2
    assert rig.queue_status("download") == (2, 0)
    raw = rig.raw_messages("download", 2)
    for message in raw:
        identity = message["payload"][0][0]
        assert identity in {glb_job["id"], zip_job["id"]}
        assert_wire(rig, message, identity, rig.event(identity)["id"], "download")
    rig.start_worker("download")
    glb_ready, zip_ready = rig.wait_job(glb_job["id"]), rig.wait_job(zip_job["id"])
    assert glb_ready["version_id"] == zip_ready["version_id"] == first["version_id"]
    assert glb_ready["result"]["path"] == model["glb_path"] and glb_ready["result"]["archive"] is False
    assert zip_ready["result"]["archive"] is True
    links = [rig.request("GET", "/jobs/" + glb_job["id"] + "/download", requester_auth) for _ in range(2)]
    assert links[0]["url"] != links[1]["url"]  # Fresh capabilities, not persisted signed URLs.
    assert all(urlsplit(link["url"]).netloc == urlsplit(rig.http.url).netloc for link in links)
    fetched = rig.assets.get(links[1]["url"])
    assert fetched.status_code == 200 and fetched.content == original_glb
    archive_link = rig.request("GET", "/jobs/" + zip_job["id"] + "/download", requester_auth)
    archive = rig.assets.get(archive_link["url"])
    assert archive.status_code == 200 and archive.content[:4] == b"PK\x03\x04"
    with zipfile.ZipFile(io.BytesIO(archive.content)) as bundle:
        assert bundle.testzip() is None
        assert set(bundle.namelist()) == {"01-Block.step", "02-Placed.stp", "assembly-manifest.json"}
        manifest = json.loads(bundle.read("assembly-manifest.json"))
        assert manifest["version"] == 1 and manifest["units"] == "mm" and manifest["rotationUnits"] == "degrees"
        assert manifest["coordinatePolicy"] == "Source coordinates preserved; XYZ rotation then translation; shared recenter for display only"
        for index, source in enumerate(originals()):
            name = f"{index + 1:02d}-{source['name']}"
            assert bundle.read(name) == source["data"]
            assert bundle.getinfo(name).compress_type == zipfile.ZIP_STORED
            expected = {key: value for key, value in reservation["sources"][index].items() if key != "path"}
            assert manifest["sources"][index] == {**expected, "archiveName": name}
    assert rig.db.scalar("select (metadata->>'size')::int from storage.objects where name=%s", (zip_ready["result"]["path"],)) == len(archive.content)
    assert rig.request("PATCH", "/models/" + model["id"], owner_auth, json={"visibility": "private"}) == {"updated": True}
    sign_count = rig.http.sign_count
    for job in (glb_job, zip_job):
        rig.request("GET", "/jobs/" + job["id"] + "/download", requester_auth, expected=404)
        assert rig.request("GET", "/jobs/" + job["id"], requester_auth)["job"]["status"] == "succeeded"
    assert rig.http.sign_count == sign_count  # Current visibility checked BEFORE privileged output lookup/signing.
    rig.request("POST", "/jobs", requester_auth, expected=404, json={"kind": "download", "requestKey": str(uuid4()),
                "modelId": model["id"], "versionId": first["version_id"], "format": "original"})
    assert rig.http.sign_count == sign_count


def test_publish_confirm_before_sql_ack_republishes_same_event(rig):
    _, auth = rig.http.add_user()
    job, _, _ = rig.enqueue_model(auth, originals()[:1])
    rig.http.disconnect_once("acknowledge_job_event")
    with pytest.raises(ProviderError) as error:
        rig.dispatch()  # publish_event really confirms; only the subsequent SQL connection is killed.
    assert error.value.status == 503
    event = rig.event(job["id"])
    assert event["published_at"] is None and event["attempts"] == 1 and event["lease_token"]
    assert rig.queue_status("model") == (1, 0)
    assert_wire(rig, rig.raw_messages("model")[0], job["id"], event["id"], "model")
    assert rig.dispatch() == 0  # Still-live publisher lease prevents an immediate replay.
    rig.db.execute("update public.job_outbox set lease_expires_at=clock_timestamp()-interval '1 second' where id=%s", (event["id"],))
    assert rig.dispatch() == 1
    assert rig.event(job["id"])["attempts"] == 2 and rig.event(job["id"])["published_at"]
    messages = rig.raw_messages("model", 2)
    assert len(messages) == 2
    for message in messages:
        assert_wire(rig, message, job["id"], event["id"], "model")
    rig.start_worker("model")
    done = rig.wait_job(job["id"])
    rig.wait_rpc("claim_background_job", job["id"], 2)
    assert done["attempts"] == 1 and rig.db.scalar("select count(*) from public.model_versions") == 1
    assert_real_outputs(rig, done, parts=1, bbox=(10, 20, 30))
    assert rig.dispatch() == 1
    rig.start_worker("notify")
    rig.wait_rpc("deliver_job_notification", job["id"])
    assert rig.notice_count(job["id"]) == 1


def test_database_disconnect_is_retryable_and_real_second_attempt_completes(rig):
    _, auth = rig.http.add_user()
    job, _, _ = rig.enqueue_model(auth, originals()[:1])
    rig.http.disconnect_once("advance_background_job")
    assert rig.dispatch() == 1
    rig.start_worker("model")
    retry = rig.wait_job(job["id"], "retrying")
    assert retry["error_code"] == "dependency_unavailable" and retry["attempts"] == 1 and retry["lease_token"] is None
    rig.wait_rpc("fail_background_job", job["id"])
    assert rig.db.scalar("select count(*) from public.models") == 0
    assert rig.notice_count(job["id"]) == 0 and rig.event(job["id"], "notify") is None
    assert rig.event(job["id"], generation=1)["published_at"] is None
    assert rig.dispatch() == 0
    wait_for(lambda: rig.db.scalar("select available_at <= clock_timestamp() from public.background_jobs where id=%s", (job["id"],)),
             "actual SQL ten-second retry backoff", workers=rig.workers)
    assert rig.dispatch() >= 1
    done = rig.wait_job(job["id"])
    assert done["attempts"] == 2 and done["error_code"] is None
    assert rig.db.scalar("select count(*) from public.model_versions") == 1
    assert_real_outputs(rig, done, parts=1, bbox=(10, 20, 30))


@pytest.mark.parametrize("data,phase", [(b"not a STEP model\n", "validating"),
    (b"ISO-10303-21;\nHEADER;\nforged STEP header, not geometry\n", "converting")], ids=["signature", "forged-envelope"])
def test_forged_step_fails_permanently_at_real_phase(rig, data, phase):
    _, auth = rig.http.add_user()
    source = {**originals()[0], "data": data}
    job, _, _ = rig.enqueue_model(auth, [source])
    assert rig.dispatch() == 1
    rig.start_worker("model")
    failed = rig.wait_job(job["id"], "failed")
    assert failed["error_code"] == "invalid_file" and failed["attempts"] == 1 and failed["lease_token"] is None
    phases = [item["stage"] for item in rig.http.observations("advance_background_job", job["id"])]
    assert phases == (["validating"] if phase == "validating" else ["validating", "converting"])
    assert rig.db.scalar("select count(*) from public.models") == 0
    assert rig.db.scalar("select count(*) from public.model_versions") == 0
    assert rig.db.scalar("select count(*) from public.job_artifacts") == 0
    assert rig.event(job["id"], generation=1) is None
    rig.publish(job["id"])
    rig.wait_rpc("claim_background_job", job["id"], 2)
    assert rig.db.row(job["id"])["attempts"] == 1
    assert rig.dispatch() == 1
    rig.start_worker("notify")
    rig.wait_rpc("deliver_job_notification", job["id"])
    notice = rig.request("GET", "/notifications", auth)["notifications"]
    assert len(notice) == 1 and notice[0]["message"] == "Your model could not be processed."


@pytest.mark.parametrize("interruption", ["cancel", "stale-lease"])
def test_cancellation_or_stale_lease_fences_inflight_worker(rig, interruption):
    _, auth = rig.http.add_user()
    job, _, _ = rig.enqueue_model(auth, originals()[:1])
    gate = rig.http.pause_once("finish_model_job")
    assert rig.dispatch() == 1
    rig.start_worker("model")
    wait_for(gate.entered.is_set, "completed bytes before fenced commit", workers=rig.workers)
    stale = rig.db.row(job["id"])
    paths = [row[0] for row in rig.db.execute("select path from public.job_artifacts where job_id=%s", (job["id"],))]
    assert len(paths) == 2 and all(path in rig.http.files for path in paths)
    if interruption == "cancel":
        cancelled = rig.request("POST", "/jobs/" + job["id"] + "/cancel", auth)["job"]
        assert cancelled["status"] == "cancelled"
    else:
        rig.db.execute("update public.background_jobs set lease_expires_at=clock_timestamp()-interval '1 second' where id=%s", (job["id"],))
        assert rig.rpc("recover_background_jobs")["retried"] == 1
    gate.release.set()
    observations = rig.wait_rpc("finish_model_job", job["id"])
    assert observations[0]["outcome"] is None  # SQL, not a fake worker, fences the late commit.
    assert rig.db.scalar("select count(*) from public.models") == 0
    assert rig.db.scalar("select count(*) from public.model_versions") == 0
    assert rig.notice_count(job["id"]) == 0
    if interruption == "stale-lease":
        wait_for(lambda: rig.db.scalar("select available_at <= clock_timestamp() from public.background_jobs where id=%s", (job["id"],)),
                 "stale lease SQL retry backoff", workers=rig.workers)
        assert rig.dispatch() >= 1
        completed = rig.wait_job(job["id"])
        assert completed["attempts"] == 2 and completed["lease_token"] != stale["lease_token"]
        assert rig.db.scalar("select count(*) from public.model_versions") == 1
        assert_real_outputs(rig, completed, parts=1, bbox=(10, 20, 30))
    else:
        assert rig.db.row(job["id"])["status"] == "cancelled"
    # Advance only orphan inventory's local test clock, not a production retention policy.
    rig.db.execute("update public.job_artifacts set expires_at=clock_timestamp()-interval '1 second' where job_id=%s and state='pending'", (job["id"],))
    assert rig.cleanup_artifacts() == 2
    assert all(path not in rig.http.files for path in paths)
    assert rig.db.scalar("select count(*) from public.job_artifacts where job_id=%s and state='deleted'", (job["id"],)) == 2
    rig.dispatch()
    rig.start_worker("notify")
    rig.wait_rpc("deliver_job_notification", job["id"])
    assert rig.notice_count(job["id"]) == 1
    message = rig.request("GET", "/notifications", auth)["notifications"][0]["message"]
    assert message == ("Your job was cancelled." if interruption == "cancel" else "Your model is ready to view.")


def test_prefork_process_can_deliver_real_notification(rig):
    """Keep the native pool regression visible; do not xfail a broken production task."""
    _, auth = rig.http.add_user()
    job, _, _ = rig.enqueue_model(auth, originals()[:1])
    rig.request("POST", "/jobs/" + job["id"] + "/cancel", auth)
    assert rig.dispatch() == 2
    assert_wire(rig, rig.raw_messages("notify")[0], job["id"], rig.event(job["id"], "notify")["id"], "notify")
    rig.start_worker("notify", pool="prefork")
    rig.wait_rpc("deliver_job_notification", job["id"])
    assert rig.notice_count(job["id"]) == 1

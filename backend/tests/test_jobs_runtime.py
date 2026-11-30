"""Offline runtime/orchestration contracts; these fakes do not implement SQL locking or AMQP."""

import asyncio
from copy import deepcopy
import io
import json
import socket
import ssl
from types import SimpleNamespace
from unittest.mock import MagicMock
import zipfile

import httpx
import pytest

from cadmium_api import broker, dispatcher, job_runtime as runtime
from cadmium_api.config import Settings
from cadmium_api.errors import ApiError, ProviderError
from cadmium_api.job_conversion import ConversionError
from test_model_lifecycle import GLB, MODEL, OTHER, OWNER, PNG, REVISION, STEP, UPLOAD

JOB = "66666666-6666-4666-8666-666666666666"
EVENT = "77777777-7777-4777-8777-777777777777"
LEASE = "88888888-8888-4888-8888-888888888888"
NEXT_LEASE = "99999999-9999-4999-8999-999999999999"
RAW = "private-provider-sentinel https://fixture.test/?token=never-log-this"


@pytest.fixture(autouse=True)
def private_root(monkeypatch, tmp_path):
    def forbidden(*_args, **_kwargs):
        pytest.fail("Offline runtime tests cannot resolve hosts or connect sockets")
    async def no_converter(*_args, **_kwargs):
        pytest.fail("Runtime tests must explicitly stub the converter")
    monkeypatch.setattr(socket, "getaddrinfo", forbidden)
    monkeypatch.setattr(socket.socket, "connect", forbidden)
    monkeypatch.setattr(socket.socket, "connect_ex", forbidden)
    monkeypatch.setattr(runtime, "convert_step", no_converter)
    root = tmp_path / "jobs"
    monkeypatch.setenv("CADMIUM_JOB_TMPDIR", str(root))
    return root


def source(index=0, **changes):
    return {"path": f"{OWNER}/{UPLOAD}/sources/{index}.step", "name": f"gear-{index}.step", "format": "STEP", "size": len(STEP),
            "unit": "mm", "translation": [1, 2, 3], "rotation": [0, 90, 0], **changes}


def job(kind="model"):
    return {"id": JOB, "kind": kind, "owner_id": OWNER, "model_id": MODEL, "version_id": REVISION,
            "reservation_id": UPLOAD, "lease_token": LEASE, "status": "queued",
            "input": {"sources": [source()]} if kind == "model" else {"format": "original"}}


class BytesStream(httpx.AsyncByteStream):
    def __init__(self, data):
        self.data = data

    async def __aiter__(self):
        for offset in range(0, len(self.data), 3):
            yield self.data[offset:offset + 3]


class MemoryProvider:
    def __init__(self, kind="model"):
        self.job = job(kind)
        self.present, self.claimable, self.registered = True, True, True
        self.stale_stage, self.asset_error = None, None
        self.inactive, self.blocked = set(), False
        self.model = {"id": MODEL, "owner_id": OTHER, "visibility": "public", "title": "Assembly"}
        self.revision = {"id": REVISION, "model_id": MODEL, "glb_path": f"{OTHER}/{REVISION}/old.glb",
                         "original_path": f"{OTHER}/{REVISION}/old.step", "original_format": "STEP", "source_files": []}
        self.assets = {source()["path"]: STEP}
        self.calls, self.rpcs, self.responses, self.uploads = [], [], [], []

    async def one(self, table, columns="*", *, filters):
        self.calls.append(("one", table, columns, dict(filters)))
        if table == "background_jobs":
            assert columns == "kind" and filters == {"id": f"eq.{JOB}"}
            return {"kind": self.job["kind"]} if self.present else None
        if table == "profiles":
            owner = filters["id"].removeprefix("eq.")
            return {"id": owner, "deletion_requested_at": "deleted" if owner in self.inactive else None}
        if table == "models":
            assert filters == {"id": f"eq.{MODEL}"}
            return deepcopy(self.model)
        assert table == "model_versions" and filters == {"id": f"eq.{REVISION}", "model_id": f"eq.{MODEL}"}
        return deepcopy(self.revision)

    async def rpc(self, name, args):
        self.rpcs.append((name, deepcopy(args)))
        self.calls.append(("rpc", name))
        if name == "claim_background_job":
            assert args == {"p_job": JOB}
            if not self.claimable:
                return None
            self.claimable = False
            self.job["status"] = "running"
            return deepcopy(self.job)
        if name == "users_blocked":
            assert args == {"a": OWNER, "b": OTHER}
            return self.blocked
        assert args["p_job"] == JOB and args["p_lease"] == LEASE
        if name == "advance_background_job":
            return args["p_stage"] != self.stale_stage
        if name == "register_job_artifact":
            return self.registered
        if name in {"finish_model_job", "finish_download_job"}:
            self.job["status"] = "succeeded"
            return True
        assert name == "fail_background_job"
        self.job["status"] = "retrying" if args["p_retryable"] else "failed"
        return True

    async def storage_sign(self, path):
        self.calls.append(("sign", path))
        assert path in self.assets
        return f"https://fixture.test/storage/v1/object/sign/models/{path}?token=offline"

    async def open_asset(self, url):
        path = httpx.URL(url).path.split("/models/", 1)[1]
        self.calls.append(("open", path))
        if self.asset_error:
            raise self.asset_error
        response = httpx.Response(200, stream=BytesStream(self.assets[path]))
        self.responses.append(response)
        return response

    async def storage_info(self, path):
        self.calls.append(("info", path))
        return {"size": 12}

    @staticmethod
    def _object(path):
        return "models/" + path

    async def _request(self, method, path, *, content, headers):
        assert method == "POST" and path.startswith("/storage/v1/object/models/")
        data = b"".join([chunk async for chunk in content])
        key = path.removeprefix("/storage/v1/object/models/")
        assert self.rpcs[-1] == ("register_job_artifact", {"p_job": JOB, "p_lease": LEASE, "p_path": key})
        self.uploads.append((key, data, headers))
        self.calls.append(("upload", key))


def execute(admin, kind=None):
    asyncio.run(runtime.execute_job(SimpleNamespace(admin=admin), JOB, kind or admin.job["kind"]))


def failures(admin):
    return [args for name, args in admin.rpcs if name == "fail_background_job"]


def completions(admin):
    return [args for name, args in admin.rpcs if name.startswith("finish_")]


@pytest.mark.parametrize("job_id,kind", [("invalid", "model"), (JOB, "unknown"), (None, "download")])
def test_invalid_task_identity_returns_without_provider_access(job_id, kind):
    asyncio.run(runtime.execute_job(SimpleNamespace(), job_id, kind))


@pytest.mark.parametrize("missing", [False, True])
def test_wrong_kind_or_missing_job_never_claims(missing, private_root):
    admin = MemoryProvider("download")
    admin.present = not missing
    execute(admin, "model")
    assert admin.rpcs == [] and admin.uploads == [] and not private_root.exists()
    assert admin.calls == [("one", "background_jobs", "kind", {"id": f"eq.{JOB}"})]


@pytest.mark.parametrize("kind", ["model", "download"])
def test_duplicate_delivery_with_rejected_claim_does_no_work(kind, private_root):
    admin = MemoryProvider(kind)
    admin.claimable = False
    execute(admin)
    assert admin.rpcs == [("claim_background_job", {"p_job": JOB})]
    assert len(admin.calls) == 2 and admin.uploads == [] and not private_root.exists()


@pytest.mark.parametrize("kind", ["model", "download"])
def test_false_stage_fence_stops_without_output_or_failure_override(kind, private_root):
    admin = MemoryProvider(kind)
    admin.stale_stage = "validating" if kind == "model" else "packaging"
    admin.revision["source_files"] = [source(), source(1)]
    execute(admin)
    assert admin.uploads == [] and failures(admin) == [] and completions(admin) == []
    assert admin.rpcs[-1] == ("advance_background_job", {"p_job": JOB, "p_lease": LEASE, "p_stage": admin.stale_stage})
    assert not any(call[0] in {"sign", "open", "info"} for call in admin.calls)
    assert list(private_root.iterdir()) == []


def test_model_manifest_generated_files_and_lease_outputs_are_immutable_on_redelivery(monkeypatch, private_root):
    admin, converted = MemoryProvider(), []
    async def convert(work, on_stage):
        manifest = json.loads((work / "manifest.json").read_text())
        assert manifest == {"sources": [{"file": "source-0.step", "name": "gear-0.step", "format": "STEP", "size": len(STEP),
                                         "unit": "mm", "translation": [1, 2, 3], "rotation": [0, 90, 0]}]}
        assert (work / "source-0.step").read_bytes() == STEP
        assert {path.name for path in work.iterdir()} == {"source-0.step", "manifest.json"}
        converted.append(work)
        await on_stage("converting")
        await on_stage("thumbnail")
        (work / "model.glb").write_bytes(GLB)
        (work / "thumbnail.png").write_bytes(PNG)
        return {"tri_count": 12, "part_count": 1, "bbox": [1, 2, 3]}
    monkeypatch.setattr(runtime, "convert_step", convert)
    execute(admin)
    execute(admin)
    prefix = f"{OWNER}/{UPLOAD}/attempts/{LEASE}"
    assert len(converted) == 1 and not converted[0].exists() and list(private_root.iterdir()) == []
    assert [(path, data) for path, data, _headers in admin.uploads] == [(prefix + "/model.glb", GLB), (prefix + "/thumbnail.png", PNG)]
    for path, data, headers in admin.uploads:
        content_type = "model/gltf-binary" if path.endswith(".glb") else "image/png"
        assert headers == {"Content-Type": content_type, "Content-Length": str(len(data)), "x-upsert": "false"}
    assert [name for name, _args in admin.rpcs].count("claim_background_job") == 2
    assert [args["p_path"] for name, args in admin.rpcs if name == "register_job_artifact"] == [path for path, _data, _headers in admin.uploads]
    assert completions(admin) == [{"p_job": JOB, "p_lease": LEASE, "p_payload": {
        "tri_count": 12, "part_count": 1, "bbox": [1, 2, 3], "glb_path": prefix + "/model.glb", "thumbnail_path": prefix + "/thumbnail.png"}}]
    assert failures(admin) == [] and all(response.is_closed for response in admin.responses)


def test_cancellation_after_conversion_stops_before_artifact_registration(monkeypatch, private_root):
    admin = MemoryProvider()
    admin.stale_stage = "publishing"
    async def convert(work, _on_stage):
        (work / "model.glb").write_bytes(GLB)
        (work / "thumbnail.png").write_bytes(PNG)
        return {"tri_count": 1, "part_count": 1, "bbox": [1, 1, 1]}
    monkeypatch.setattr(runtime, "convert_step", convert)
    execute(admin)
    assert not any(name == "register_job_artifact" for name, _args in admin.rpcs)
    assert admin.uploads == [] and failures(admin) == [] and completions(admin) == []
    assert list(private_root.iterdir()) == []


@pytest.mark.parametrize("case", ["empty", "not-list", "too-many", "format", "foreign-path", "wrong-index", "boolean-size", "zero-size", "signature", "short-bytes"])
def test_invalid_input_fails_permanently_with_safe_code(case, private_root, caplog):
    admin = MemoryProvider()
    sources = admin.job["input"]["sources"]
    if case in {"empty", "not-list", "too-many"}:
        admin.job["input"]["sources"] = {"empty": [], "not-list": "invalid", "too-many": [source(index) for index in range(33)]}[case]
    elif case == "format":
        sources[0]["format"] = "STL"
    elif case in {"foreign-path", "wrong-index"}:
        sources[0]["path"] = f"{OTHER if case == 'foreign-path' else OWNER}/{UPLOAD}/sources/9.step"
    elif case in {"boolean-size", "zero-size"}:
        sources[0]["size"] = True if case == "boolean-size" else 0
    else:
        admin.assets[source()["path"]] = b"x" * len(STEP) if case == "signature" else STEP[:-1]
    execute(admin)
    assert failures(admin) == [{"p_job": JOB, "p_lease": LEASE, "p_code": "invalid_file", "p_retryable": False}]
    assert admin.uploads == [] and completions(admin) == [] and admin.job["status"] == "failed"
    assert all(response.is_closed for response in admin.responses) and list(private_root.iterdir()) == []
    assert RAW not in caplog.text


@pytest.mark.parametrize("error,code,retryable", [(httpx.ConnectError(RAW), "dependency_unavailable", True),
    (httpx.ReadTimeout(RAW), "dependency_unavailable", True), (ProviderError(503), "dependency_unavailable", True),
    (ProviderError(404), "invalid_file", False), (RuntimeError(RAW), "internal_error", False)])
def test_worker_failures_record_only_categories_and_retry_policy(error, code, retryable, private_root, caplog):
    admin = MemoryProvider()
    admin.asset_error = error
    execute(admin)
    assert failures(admin) == [{"p_job": JOB, "p_lease": LEASE, "p_code": code, "p_retryable": retryable}]
    assert admin.uploads == [] and completions(admin) == [] and list(private_root.iterdir()) == []
    assert RAW not in caplog.text and RAW not in json.dumps(admin.rpcs)


@pytest.mark.parametrize("error,expected", [(runtime.JobFailure("invalid_file"), ("invalid_file", False)),
    (ConversionError("dependency_unavailable", True), ("dependency_unavailable", True)),
    (ProviderError(400, "P0001", "reservation_unavailable"), ("revision_conflict", False)),
    (ProviderError(400, "P0001", "idempotency_conflict"), ("revision_conflict", False)),
    (ProviderError(400, "P0001", "invalid_request"), ("invalid_file", False)),
    (ProviderError(400, "P0001", "dependency_unavailable"), ("dependency_unavailable", True)),
    (ProviderError(429), ("dependency_unavailable", True)), (ProviderError(403), ("dependency_unavailable", False)),
    (ApiError(400, RAW), ("invalid_file", False)), (TimeoutError(RAW), ("dependency_unavailable", True)),
    (OSError(RAW), ("resource_limit", False)), (MemoryError(RAW), ("resource_limit", False))])
def test_failure_category_is_small_and_does_not_use_exception_text(error, expected):
    assert runtime.failure_category(error) == expected


@pytest.mark.parametrize("data,maximum,expected,code", [(b"abcd", 4, 4, None), (b"abcde", 4, None, "resource_limit"),
    (b"abcde", 10, 4, "resource_limit"), (b"abc", 10, 4, "invalid_file"), (b"", 10, None, "invalid_file")])
def test_stream_copy_bounds_actual_bytes_and_closes_response(data, maximum, expected, code, monkeypatch):
    admin, output = MemoryProvider(), io.BytesIO()
    admin.assets[source()["path"]] = data
    monkeypatch.setattr(runtime, "CHUNK", 2)
    async def copy():
        return await runtime.copy_asset(admin, source()["path"], output, maximum=maximum, expected=expected)
    if code:
        with pytest.raises(runtime.JobFailure) as caught:
            asyncio.run(copy())
        assert caught.value.code == code and caught.value.retryable is False
    else:
        assert asyncio.run(copy()) == len(data) and output.getvalue() == data
    assert len(output.getvalue()) <= maximum and all(response.is_closed for response in admin.responses)
    assert admin.calls == [("sign", source()["path"]), ("open", source()["path"])]


def test_model_cumulative_declared_bytes_are_bounded_before_second_download(monkeypatch, private_root):
    admin = MemoryProvider()
    admin.job["input"]["sources"].append(source(1))
    monkeypatch.setattr(runtime, "MAX_BYTES", len(STEP))
    execute(admin)
    assert failures(admin)[0]["p_code"] == "resource_limit" and failures(admin)[0]["p_retryable"] is False
    assert [call for call in admin.calls if call[0] == "sign"] == [("sign", source()["path"])]
    assert admin.uploads == [] and completions(admin) == [] and list(private_root.iterdir()) == []


@pytest.mark.parametrize("case", ["requester-deleted", "model-missing", "private", "owner-deleted", "blocked", "revision-missing"])
def test_download_rechecks_requester_owner_visibility_block_and_revision(case):
    admin = MemoryProvider("download")
    if case in {"requester-deleted", "owner-deleted"}:
        admin.inactive.add(OWNER if case == "requester-deleted" else OTHER)
    elif case == "model-missing":
        admin.model = None
    elif case == "private":
        admin.model["visibility"] = "private"
    elif case == "blocked":
        admin.blocked = True
    else:
        admin.revision = None
    execute(admin)
    assert failures(admin) == [{"p_job": JOB, "p_lease": LEASE, "p_code": "permission_revoked", "p_retryable": False}]
    assert not any(call[0] in {"sign", "open", "info", "upload"} for call in admin.calls)
    assert completions(admin) == []


@pytest.mark.parametrize("fmt", ["glb", "original"])
def test_single_file_download_uses_exact_pinned_path_without_packaging(fmt):
    admin = MemoryProvider("download")
    admin.job["input"]["format"] = fmt
    execute(admin)
    path = admin.revision["glb_path" if fmt == "glb" else "original_path"]
    assert ("info", path) in admin.calls and admin.uploads == [] and failures(admin) == []
    assert completions(admin) == [{"p_job": JOB, "p_lease": LEASE, "p_result": {
        "path": path, "filename": "Assembly.glb" if fmt == "glb" else "Assembly.step", "archive": False}}]
    assert not any(call[0] in {"sign", "open"} for call in admin.calls)


def archive_provider():
    admin = MemoryProvider("download")
    admin.revision["source_files"] = [source(index, path=f"{OTHER}/{REVISION}/{index}.step", name=name, private=RAW)
        for index, name in enumerate(("../gear\\one\n.step", " . "))]
    admin.assets = {item["path"]: STEP for item in admin.revision["source_files"]}
    return admin


def test_zip_sanitizes_unique_names_keeps_placements_and_excludes_storage_paths(private_root):
    admin = archive_provider()
    execute(admin)
    assert len(admin.uploads) == 1 and failures(admin) == []
    path, data, headers = admin.uploads[0]
    assert path == f"{OWNER}/jobs/{JOB}/{LEASE}/export.zip"
    assert headers == {"Content-Type": "application/zip", "Content-Length": str(len(data)), "x-upsert": "false"}
    with zipfile.ZipFile(io.BytesIO(data)) as bundle:
        assert bundle.namelist() == ["01-_gear_one_.step", "02-model", "assembly-manifest.json"]
        assert bundle.read("01-_gear_one_.step") == bundle.read("02-model") == STEP
        assert all(item.compress_type == zipfile.ZIP_STORED for item in bundle.infolist())
        metadata = json.loads(bundle.read("assembly-manifest.json"))
    assert metadata["version"] == 1 and metadata["units"] == "mm" and metadata["rotationUnits"] == "degrees"
    assert "XYZ rotation then translation" in metadata["coordinatePolicy"]
    expected = [{key: item[key] for key in ("name", "format", "size", "unit", "translation", "rotation")} | {"archiveName": name}
                for item, name in zip(admin.revision["source_files"], ("01-_gear_one_.step", "02-model"), strict=True)]
    assert metadata["sources"] == expected and RAW not in json.dumps(metadata) and OTHER not in json.dumps(metadata)
    assert completions(admin) == [{"p_job": JOB, "p_lease": LEASE, "p_result": {"path": path, "filename": "Assembly-sources.zip", "archive": True}}]
    assert all(response.is_closed for response in admin.responses) and list(private_root.iterdir()) == []
    transfers = [call for call in admin.calls if call[0] in {"sign", "open"}]
    assert transfers == [call for item in admin.revision["source_files"] for call in (("sign", item["path"]), ("open", item["path"]))]


@pytest.mark.parametrize("case", ["total-bytes", "zip-overhead", "foreign-path", "too-many"])
def test_zip_refuses_excess_actual_bytes_total_file_size_or_foreign_keys(case, monkeypatch, private_root):
    admin = archive_provider()
    if case == "too-many":
        admin.revision["source_files"] *= 17
    elif case == "foreign-path":
        admin.revision["source_files"][0]["path"] = f"{OWNER}/{REVISION}/foreign.step"
    else:
        for item in admin.revision["source_files"]:
            admin.assets[item["path"]] = b"123456" if case == "total-bytes" else b"1"
            item["size"] = 1
        monkeypatch.setattr(runtime, "MAX_BYTES", 10)
    execute(admin)
    assert failures(admin) == [{"p_job": JOB, "p_lease": LEASE,
        "p_code": "resource_limit" if case in {"total-bytes", "zip-overhead"} else "invalid_file", "p_retryable": False}]
    assert admin.uploads == [] and completions(admin) == [] and list(private_root.iterdir()) == []
    assert not any(name == "register_job_artifact" for name, _args in admin.rpcs)
    assert all(response.is_closed for response in admin.responses)


@pytest.mark.parametrize("value,expected", [("../../a\\b\n.step", "_.._a_b_.step"), (" . ", "model"),
    ("x" * 200, "x" * 140), ("café:gear.step", "caf__gear.step")])
def test_safe_filename_is_bounded_and_has_no_directory_or_control_characters(value, expected):
    assert runtime.safe_filename(value) == expected


@pytest.mark.parametrize("case", ["empty", "too-large", "symlink", "lost-registration"])
def test_artifact_upload_validates_local_file_and_registration_before_remote_write(case, tmp_path, monkeypatch):
    admin, file = MemoryProvider(), tmp_path / "output.bin"
    file.write_bytes(b"" if case == "empty" else b"123")
    if case == "too-large":
        monkeypatch.setattr(runtime, "MAX_BYTES", 2)
    elif case == "symlink":
        link = tmp_path / "link.bin"
        link.symlink_to(file)
        file = link
    elif case == "lost-registration":
        admin.registered = False
    error = runtime.StaleJob if case == "lost-registration" else runtime.JobFailure
    with pytest.raises(error):
        asyncio.run(runtime.upload_artifact(admin, admin.job, f"{OWNER}/jobs/{JOB}/{LEASE}/export.zip", file, "application/zip"))
    assert admin.uploads == []
    assert len(admin.rpcs) == (1 if case == "lost-registration" else 0)


@pytest.mark.parametrize("settings", [Settings(), Settings(jobs_enabled=True),
    Settings(jobs_enabled=True, supabase_url="https://fixture.test", supabase_anon_key="fixture-anon")])
def test_worker_requires_explicit_configuration_before_http_client(settings, monkeypatch):
    monkeypatch.setattr(runtime.Settings, "from_env", classmethod(lambda _cls: settings))
    def forbidden(*_args, **_kwargs):
        pytest.fail("HTTP client must not be created for disabled or unconfigured jobs")
    monkeypatch.setattr(runtime.httpx, "AsyncClient", forbidden)
    async def enter():
        async with runtime.worker_context():
            pytest.fail("Unconfigured worker context yielded")
    with pytest.raises(RuntimeError, match="Enable jobs and configure"):
        asyncio.run(enter())


@pytest.mark.parametrize("url", ["", "https://fixture.test", "amqp://", "amqp://fixture.test:0/vhost", "amqp://fixture.test:not-a-port/vhost",
    "amqp://fixture.test/vhost?option=1", "amqp://fixture.test/vhost#secret"])
def test_broker_requires_explicit_valid_amqp_url(url):
    with pytest.raises(ValueError, match="CADMIUM_BROKER_URL"):
        broker.create_celery(url, "offline")


@pytest.mark.parametrize("namespace", ["Bad", "../jobs", "with.dot", "x" * 33, "has space", "0bad"])
def test_broker_rejects_unsafe_queue_namespaces(namespace):
    with pytest.raises(ValueError, match="CADMIUM_QUEUE_NAMESPACE"):
        broker.create_celery("amqp://fixture:fixture@fixture.test/offline", namespace)


@pytest.mark.parametrize("scheme", ["amqp", "amqps"])
def test_celery_json_late_ack_timeouts_tls_and_namespaced_quorum_topology(scheme):
    app = broker.create_celery(f"{scheme}://fixture:fixture@fixture.test/offline", "offline_jobs")
    try:
        conf = app.conf
        assert conf.task_serializer == conf.result_serializer == "json" and conf.accept_content == ["json"]
        assert conf.task_ignore_result and not conf.task_store_errors_even_if_ignored and conf.result_backend is None
        assert conf.task_acks_late and conf.task_acks_on_failure_or_timeout and conf.task_reject_on_worker_lost
        assert conf.worker_prefetch_multiplier == conf.worker_concurrency == 1
        assert conf.worker_max_tasks_per_child == 20 and conf.worker_max_memory_per_child == 1_500_000
        assert not conf.worker_enable_remote_control and not conf.task_create_missing_queues and not conf.task_publish_retry
        assert conf.task_soft_time_limit == 660 and conf.task_time_limit == 720 and runtime.WORK_SECONDS < conf.task_soft_time_limit
        assert conf.task_default_delivery_mode == "persistent" and conf.broker_connection_timeout == 5 and conf.broker_heartbeat == 30
        assert conf.broker_transport_options == {"confirm_publish": True, "read_timeout": 10, "write_timeout": 10}
        assert conf.broker_use_ssl == ({"cert_reqs": ssl.CERT_REQUIRED} if scheme == "amqps" else False)
        assert conf.timezone == "UTC" and conf.enable_utc
        assert {queue.name for queue in conf.task_queues} == {"offline_jobs.model-processing", "offline_jobs.exports", "offline_jobs.notifications"}
        for kind, suffix in (("model", "model-processing"), ("download", "exports"), ("notify", "notifications")):
            queue = app.cadmium_queues[kind]
            assert queue.name == "offline_jobs." + suffix and queue.routing_key == suffix and queue.durable
            assert queue.exchange.name == "offline_jobs.tasks" and queue.exchange.type == "direct" and queue.exchange.durable
            assert queue.queue_arguments == {"x-queue-type": "quorum", "x-delivery-limit": 5, "x-dead-letter-exchange": "offline_jobs.dead"}
            assert conf.task_routes[broker.TASKS[kind]] == {"queue": queue.name, "routing_key": suffix}
        dead = app.cadmium_dead_queue
        assert dead.name == "offline_jobs.dead" and dead.durable and dead.exchange.type == "fanout" and dead.exchange.durable
        assert dead.queue_arguments == {"x-queue-type": "quorum", "x-message-ttl": 604800000}
        assert dead.name not in {queue.name for queue in conf.task_queues}
    finally:
        app.close()


@pytest.mark.parametrize("event_kind,job_kind,task,suffix", [("execute", "model", "cadmium.process_model", "model-processing"),
    ("execute", "download", "cadmium.prepare_download", "exports"), ("notify", "model", "cadmium.notify", "notifications")])
def test_publication_sends_only_job_uuid_and_stable_outbox_task_id(event_kind, job_kind, task, suffix):
    app, connection, producer = MagicMock(), MagicMock(), MagicMock()
    app.cadmium_queues = {kind: SimpleNamespace(name="offline." + name, routing_key=name)
                         for kind, name in (("model", "model-processing"), ("download", "exports"), ("notify", "notifications"))}
    app.connection_for_write.return_value.__enter__.return_value = connection
    app.amqp.Producer.return_value.__enter__.return_value = producer
    event = {"id": EVENT, "job_id": JOB, "event": event_kind, "kind": job_kind, "lease_token": LEASE, "input": RAW, "path": RAW}
    broker.publish_event(app, event)
    connection.ensure_connection.assert_called_once_with(max_retries=0)
    app.cadmium_dead_queue.bind.assert_called_once_with(connection)
    app.cadmium_dead_queue.bind.return_value.declare.assert_called_once_with()
    app.send_task.assert_called_once_with(task, args=[JOB], task_id=EVENT, producer=producer, queue="offline." + suffix,
                                         routing_key=suffix, retry=False, ignore_result=True, delivery_mode=2, confirm_timeout=10)
    assert RAW not in repr(app.send_task.call_args) and LEASE not in repr(app.send_task.call_args)


@pytest.mark.parametrize("changes", [{"id": "invalid"}, {"job_id": "invalid"}, {"kind": "unrecognized"}, {"event": "arbitrary"}])
def test_invalid_outbox_message_never_opens_broker_connection(changes):
    app = MagicMock()
    with pytest.raises(ValueError, match="Invalid outbox event"):
        broker.publish_event(app, {"id": EVENT, "job_id": JOB, "event": "execute", "kind": "model", **changes})
    app.connection_for_write.assert_not_called()
    app.send_task.assert_not_called()


class OutboxStore:
    def __init__(self, count=1):
        self.events = [{"id": f"77777777-7777-4777-8777-{index:012d}", "job_id": JOB, "kind": "model", "event": "execute"} for index in range(count)]
        self.claimed, self.done, self.calls = {}, set(), []
        self.lease, self.crash, self.accept_ack = LEASE, False, True

    async def rpc(self, name, args):
        self.calls.append((name, deepcopy(args)))
        if name == "claim_job_events":
            assert args == {"p_limit": 1}
            for event in self.events:
                if event["id"] not in self.done and event["id"] not in self.claimed:
                    self.claimed[event["id"]] = self.lease
                    return [{**event, "lease_token": self.lease}]
            return []
        assert name == "acknowledge_job_event" and self.claimed[args["p_event"]] == args["p_lease"]
        if self.crash:
            self.crash = False
            raise ProviderError(503)
        if self.accept_ack:
            self.done.add(args["p_event"])
        return self.accept_ack

    def expire_leases(self):
        self.claimed.clear()
        self.lease = NEXT_LEASE


def test_outbox_publish_failure_never_acknowledges_database_and_retries_after_lease():
    store, published = OutboxStore(), []
    async def failed_publish(_event):
        raise OSError(RAW)
    with pytest.raises(OSError):
        asyncio.run(dispatcher.dispatch_once(store, failed_publish))
    assert store.calls == [("claim_job_events", {"p_limit": 1})] and store.done == set()
    store.expire_leases()
    async def publish(event):
        published.append(event)
    assert asyncio.run(dispatcher.dispatch_once(store, publish)) == 1
    assert len(published) == 1 and published[0]["lease_token"] == NEXT_LEASE
    assert store.done == {published[0]["id"]}


def test_crash_after_publication_redelivers_same_event_and_worker_claim_prevents_duplicate_work(private_root):
    store, deliveries, admin = OutboxStore(), [], MemoryProvider("download")
    store.crash = True
    store.events[0]["kind"] = "download"
    async def publish(event):
        deliveries.append(deepcopy(event))
        await runtime.execute_job(SimpleNamespace(admin=admin), event["job_id"], event["kind"])
    with pytest.raises(ProviderError):
        asyncio.run(dispatcher.dispatch_once(store, publish))
    assert len(deliveries) == 1 and store.done == set()
    store.expire_leases()
    assert asyncio.run(dispatcher.dispatch_once(store, publish)) == 1
    assert [event["id"] for event in deliveries] == [store.events[0]["id"]] * 2
    assert [event["lease_token"] for event in deliveries] == [LEASE, NEXT_LEASE]
    assert len(completions(admin)) == 1 and failures(admin) == []
    assert [name for name, _args in admin.rpcs].count("claim_background_job") == 2
    assert [call for call in admin.calls if call[0] == "info"] == [("info", admin.revision["original_path"])]
    assert list(private_root.iterdir()) == []
    assert store.calls[-2] == ("acknowledge_job_event", {"p_event": deliveries[-1]["id"], "p_lease": NEXT_LEASE})


@pytest.mark.parametrize("accept_ack,expected", [(True, 20), (False, 0)])
def test_dispatch_cycle_is_bounded_one_at_a_time_and_counts_only_accepted_acks(accept_ack, expected):
    store, published = OutboxStore(25), []
    store.accept_ack = accept_ack
    async def publish(event):
        assert store.calls[-1] == ("claim_job_events", {"p_limit": 1})
        published.append(event["id"])
    assert asyncio.run(dispatcher.dispatch_once(store, publish)) == expected
    assert len(published) == 20 and len(set(published)) == 20 and len(store.calls) == 40
    assert len(store.done) == expected


class CleanupStore:
    def __init__(self, artifacts):
        self.artifacts, self.calls = artifacts, []
        self.error, self.accept_ack = None, True

    async def rpc(self, name, args):
        self.calls.append((name, deepcopy(args)))
        if name == "claim_job_cleanup":
            assert args == {"p_limit": 10}
            return self.artifacts
        assert name == "ack_job_cleanup" and args["p_artifact"] in {artifact["id"] for artifact in self.artifacts}
        return self.accept_ack

    async def storage_remove(self, paths):
        self.calls.append(("delete", paths))
        if self.error:
            raise self.error


@pytest.mark.parametrize("changes", [{"id": "invalid"}, {"owner_id": OTHER}, {"owner_id": ""}, {"path": f"{OWNER}/../foreign"},
    {"path": f"{OWNER}/bad\\path"}, {"path": f"{OWNER}/bad\npath"}, {"path": None}, {"path": "https://fixture.test/private"}])
def test_cleanup_refuses_foreign_or_malformed_keys_before_delete_and_ack(changes):
    store = CleanupStore([{"id": EVENT, "owner_id": OWNER, "path": f"{OWNER}/jobs/{JOB}/{LEASE}/export.zip", **changes}])
    with pytest.raises(runtime.JobFailure) as caught:
        asyncio.run(runtime.clean_artifacts(store))
    assert caught.value.code == "invalid_file"
    assert store.calls == [("claim_job_cleanup", {"p_limit": 10})]


@pytest.mark.parametrize("failure,accept_ack,expected", [(True, True, None), (False, False, 0), (False, True, 1)])
def test_cleanup_only_acknowledges_successful_delete_and_counts_true_ack(failure, accept_ack, expected):
    path = f"{OWNER}/jobs/{JOB}/{LEASE}/export.zip"
    store = CleanupStore([{"id": EVENT, "owner_id": OWNER, "path": path}])
    store.accept_ack = accept_ack
    store.error = ProviderError(503) if failure else None
    if failure:
        with pytest.raises(ProviderError):
            asyncio.run(runtime.clean_artifacts(store))
    else:
        assert asyncio.run(runtime.clean_artifacts(store)) == expected
    assert store.calls == [("claim_job_cleanup", {"p_limit": 10}), ("delete", [path])] + ([] if failure else [("ack_job_cleanup", {"p_artifact": EVENT})])

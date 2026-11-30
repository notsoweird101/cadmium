"""Local-only process/broker/API controls for the real jobs integration tests."""

import asyncio
from collections import deque
from contextlib import ExitStack
import json
import os
from pathlib import Path
import re
import shutil
import signal
import subprocess
import sys
from threading import Event, Thread
import time
from unittest.mock import patch
from urllib.parse import quote, unquote, urlsplit, urlunsplit
from uuid import uuid4

from fastapi.testclient import TestClient
import httpx
from kombu.exceptions import ChannelError

from cadmium_api.broker import create_celery, publish_event
from cadmium_api.config import Settings
from cadmium_api.dispatcher import dispatch_once
from cadmium_api.job_runtime import clean_artifacts
from cadmium_api.provider import Provider
from fixtures.jobs_http_fixture import LocalHTTPFixture, PUBLIC_KEY, SERVICE_KEY

BACKEND = Path(__file__).resolve().parents[2]
CONVERTER = BACKEND / "converter"
LOCAL_PATH = "/usr/local/bin:/opt/homebrew/bin:/usr/bin:/bin"
NODE = Path(shutil.which("node", path=LOCAL_PATH) or "/nonexistent/node").resolve()
STAGE_SECONDS = 30


def local_broker_url(value):
    """Refuse implicit/default/remote brokers and non-fixture users/vhosts before IO."""
    try:
        parsed = urlsplit(value)
        valid = (parsed.scheme == "amqp" and parsed.hostname in {"localhost", "127.0.0.1", "::1"}
                 and parsed.port is not None and 0 < parsed.port <= 65535 and parsed.path == "/cadmium-test"
                 and parsed.username == "cadmium_fixture" and bool(parsed.password)
                 and not (parsed.query or parsed.fragment))
    except ValueError:
        valid = False
    if not valid:
        raise ValueError("Use an explicit loopback AMQP port, cadmium_fixture user and cadmium-test vhost; no URL options")
    host = "[::1]" if parsed.hostname == "::1" else "127.0.0.1"
    authority = f"{quote(unquote(parsed.username), safe='')}:{quote(unquote(parsed.password), safe='')}@{host}:{parsed.port}"
    return urlunsplit(("amqp", authority, "/cadmium-test", "", ""))


def wait_for(probe, description, *, workers=(), seconds=STAGE_SECONDS):
    assert 0 < seconds <= STAGE_SECONDS
    deadline = time.monotonic() + seconds
    while True:
        result = probe()
        if result:
            return result
        for worker in workers:
            assert worker.process.poll() is None, f"Worker exited while {description}; {worker.summary()}"
        remaining = deadline - time.monotonic()
        if remaining <= 0:
            logs = "; ".join(worker.summary() for worker in workers)
            raise AssertionError(f"Timed out after {seconds}s: {description}; {logs}")
        Event().wait(min(0.05, remaining))


def originals():
    """Two real, deterministic STEP byte fixtures; same block, different label/placement."""
    block = (CONVERTER / "fixtures/block.step").read_bytes()
    assert block.count(b"Calibration block") == 3
    placed = block.replace(b"Calibration block", b"Placed calibration block").replace(b"'block.step'", b"'placed.stp'")
    return [
        {"name": "Block.step", "data": block, "unit": "mm", "translation": [0, 0, 0], "rotation": [0, 0, 0]},
        {"name": "Placed.stp", "data": placed, "unit": "mm", "translation": [30, 0, 0], "rotation": [0, 0, 90]},
    ]


class WorkerProcess:
    def __init__(self, env, kinds, queues, pool):
        self.lines = deque(maxlen=80)
        self.process = subprocess.Popen(
            [sys.executable, "-m", "celery", "-A", "cadmium_api.worker:app", "worker", "--pool=" + pool,
             "--concurrency=1", "--loglevel=INFO", "--without-gossip", "--without-mingle", "--without-heartbeat",
             "--soft-time-limit=25", "--time-limit=28", "--hostname=" + env["CADMIUM_QUEUE_NAMESPACE"] + "_" + "_".join(kinds) + "@localhost",
             "--queues=" + ",".join(queues)],
            cwd=BACKEND, env=env, stdin=subprocess.DEVNULL, stdout=subprocess.PIPE, stderr=subprocess.STDOUT,
            start_new_session=True, close_fds=True,
        )
        self.reader = Thread(target=self._read, daemon=True)
        self.reader.start()

    def _read(self):
        # Keep ONLY allowlisted task lifecycle/failure codes, not raw Celery banners,
        # tracebacks, credentials, signed URLs, filenames, hostnames or provider bodies.
        task = re.compile(rb"Task (cadmium\.(?:process_model|prepare_download|notify))\[([a-f0-9-]{36})\] (received|succeeded|raised)")
        failure = re.compile(rb"Background job attempt ended \(code=([a-z_]+), retryable=(True|False)\)")
        exception = re.compile(rb"\b((?:[A-Za-z_]+\.)*(?:[A-Z][A-Za-z_]*(?:Error|Exception)|NotRegistered|TimeLimitExceeded|SoftTimeLimitExceeded))[:(]")
        frame = re.compile(rb'File "[^"\n]*/(broker|job_runtime|config|provider|trace|registry|prefork|asynpool|pool)\.py", line ([0-9]+), in ([A-Za-z_]+)')
        while line := self.process.stdout.readline(4096):
            if b"'NoneType' object is not callable" in line:
                self.lines.append("task tracer is not callable (fixed diagnostic)")
            if match := exception.search(line):
                self.lines.append("exception type " + match[1].decode("ascii"))
            if match := frame.search(line):
                self.lines.append("code frame " + ":".join(part.decode("ascii") for part in match.groups()))
            if match := task.search(line):
                self.lines.append(" ".join(part.decode("ascii") for part in match.groups()))
            elif match := failure.search(line):
                self.lines.append("failure " + " ".join(part.decode("ascii") for part in match.groups()))
            elif b" ready." in line:
                self.lines.append("worker ready")
            elif b"ERROR" in line or b"CRITICAL" in line:
                self.lines.append("worker error (raw text suppressed)")

    def summary(self):
        return " | ".join(tuple(self.lines)[-12:]) or "no sanitized worker events"

    def stop(self):
        if self.process.poll() is None:
            self.process.terminate()  # Warm Celery shutdown lets a bounded converter reap itself.
            try:
                self.process.wait(timeout=25)
            except subprocess.TimeoutExpired:
                os.killpg(self.process.pid, signal.SIGKILL)
                self.process.wait(timeout=5)
                raise AssertionError("Owned worker needed forced termination; " + self.summary()) from None
        self.reader.join(timeout=5)
        self.process.stdout.close()
        assert not self.reader.is_alive(), "Worker log reader did not stop"
        assert self.process.returncode == 0, "Worker exited unsuccessfully; " + self.summary()


class IntegrationRig:
    def __init__(self, db, broker, temporary):
        self.db = db
        self.broker = local_broker_url(broker)
        self.namespace = "test_" + uuid4().hex[:16]
        self.temporary = temporary.resolve()
        self.workers = []
        self.stack = ExitStack()
        self.celery = create_celery(self.broker, self.namespace)

    def __enter__(self):
        try:
            self.http = self.stack.enter_context(LocalHTTPFixture(self.db))
            self.settings = Settings(supabase_url=self.http.url, supabase_anon_key=PUBLIC_KEY,
                                     supabase_service_role_key=SERVICE_KEY, jobs_enabled=True, expose_docs=False)
            # main.py constructs a default singleton on import; deny it inherited configuration.
            # This patches the environment ONLY, never HTTP transport, RPCs, task code or conversion.
            with patch.dict(os.environ, {}, clear=True):
                from cadmium_api.main import create_app
            self.api = self.stack.enter_context(TestClient(create_app(self.settings), base_url="http://cadmium.local.test"))
            self.assets = self.stack.enter_context(httpx.Client(timeout=5, trust_env=False, follow_redirects=False))
            with self.celery.connection_for_write() as connection:
                connection.ensure_connection(max_retries=0)
                for queue in self.queues:
                    queue.bind(connection).declare()
            return self
        except BaseException:
            self.__exit__(*sys.exc_info())
            raise

    @property
    def queues(self):
        return [*self.celery.cadmium_queues.values(), self.celery.cadmium_dead_queue]

    def request(self, method, path, auth, *, expected=200, **kwargs):
        response = self.api.request(method, "/api" + path, headers={"Origin": "http://cadmium.local.test", **auth}, **kwargs)
        # Status only on failure: never print URLs/tokens/provider responses to pytest logs.
        assert response.status_code == expected, f"API {method} {path.split('?')[0]} expected {expected}, got {response.status_code}"
        assert response.headers["Cache-Control"] == "private, no-store"
        return response.json()

    def reserve(self, auth, sources=None, **extra):
        sources = originals() if sources is None else sources
        files = [{key: value for key, value in source.items() if key != "data"} | {"size": len(source["data"])} for source in sources]
        result = self.request("POST", "/uploads", auth, json={"action": "reserve", "processing": "server", "files": files, **extra})
        assert set(result["uploads"]) == {f"source_{index}" for index in range(len(sources))}
        for index, source in enumerate(sources):
            signed = result["uploads"][f"source_{index}"]
            url = self.http.url + "/storage/v1/object/upload/sign/models/" + quote(signed["path"], safe="/")
            response = self.assets.put(url, params={"token": signed["token"]}, content=source["data"],
                                       headers={"Content-Type": "application/octet-stream"})
            assert response.status_code == 200, "Original upload to local signed capability failed"
        return result

    def model_request(self, reservation, *, visibility="public", request_key=None):
        return {"kind": "model", "requestKey": request_key or str(uuid4()), "reservationId": reservation["id"],
                "details": {"title": "Local integration block", "description": "Disposable original geometry", "tags": ["fixture"], "visibility": visibility}}

    def enqueue_model(self, auth, sources=None, **extra):
        reservation = self.reserve(auth, sources, **extra)
        body = self.model_request(reservation)
        job = self.request("POST", "/jobs", auth, expected=202, json=body)["job"]
        return job, reservation, body

    def enqueue_download(self, auth, model, version, fmt):
        body = {"kind": "download", "requestKey": str(uuid4()), "modelId": model, "versionId": version, "format": fmt}
        return self.request("POST", "/jobs", auth, expected=202, json=body)["job"]

    async def _admin_call(self, operation):
        async with httpx.AsyncClient(timeout=5, trust_env=False, follow_redirects=False) as http:
            return await operation(Provider(http, self.http.url, SERVICE_KEY))

    def rpc(self, name, args=None):
        return asyncio.run(self._admin_call(lambda admin: admin.rpc(name, args)))

    def dispatch(self):
        return asyncio.run(self._admin_call(lambda admin: dispatch_once(admin, lambda event: asyncio.to_thread(publish_event, self.celery, event))))

    def cleanup_artifacts(self):
        return asyncio.run(self._admin_call(clean_artifacts))

    def publish(self, job, kind="model", event="execute", event_id=None):
        publish_event(self.celery, {"id": event_id or str(uuid4()), "job_id": job, "kind": kind, "event": event})

    def event(self, job, event="execute", generation=0):
        return self.db.scalar("select to_jsonb(o) from public.job_outbox o where job_id=%s and event=%s and generation=%s", (job, event, generation))

    def queue_status(self, kind):
        queue = self.celery.cadmium_dead_queue if kind == "dead" else self.celery.cadmium_queues[kind]
        with self.celery.connection_for_read() as connection:
            connection.ensure_connection(max_retries=0)
            result = connection.default_channel.queue_declare(queue=queue.name, passive=True)
            return result.message_count, result.consumer_count

    def raw_messages(self, kind, count=1):
        """Inspect real AMQP deliveries together, then requeue ALL for the actual worker."""
        queue = self.celery.cadmium_queues[kind]
        messages, observed = [], []
        with self.celery.connection_for_read() as connection:
            connection.ensure_connection(max_retries=0)
            bound = queue.bind(connection)
            try:
                for _ in range(count):
                    message = bound.get(no_ack=False)
                    assert message is not None, "Expected a real queued AMQP message"
                    messages.append(message)
                    observed.append({"content_type": message.content_type, "content_encoding": message.content_encoding,
                                     "payload": json.loads(message.body), "headers": message.headers,
                                     "properties": message.properties, "delivery": message.delivery_info})
            finally:
                for message in messages:
                    message.reject(requeue=True)
        return observed

    def start_worker(self, *kinds, pool=None):
        # macOS/spawn and prefork are tested separately, never silently equated.
        pool = pool or ("solo" if sys.platform == "darwin" else "prefork")
        assert pool in {"solo", "prefork"}
        assert kinds and len(set(kinds)) == len(kinds) and all(kind in {"model", "download", "notify"} for kind in kinds)
        root = self.temporary / ("worker-" + str(len(self.workers)))
        root.mkdir(mode=0o700)
        home, work = root / "home", root / "jobs"
        home.mkdir(mode=0o700)
        work.mkdir(mode=0o700)
        env = {"PATH": LOCAL_PATH, "HOME": str(home), "TMPDIR": str(root), "LANG": "C", "LC_ALL": "C", "TZ": "UTC",
               "PYTHONNOUSERSITE": "1", "PYTHONDONTWRITEBYTECODE": "1", "NO_COLOR": "1",
               "SUPABASE_URL": self.http.url, "SUPABASE_ANON_KEY": PUBLIC_KEY, "SUPABASE_SERVICE_ROLE_KEY": SERVICE_KEY,
               "CADMIUM_JOBS_ENABLED": "true", "CADMIUM_BROKER_URL": self.broker, "CADMIUM_QUEUE_NAMESPACE": self.namespace,
               "CADMIUM_JOB_TMPDIR": str(work), "CADMIUM_CONVERTER_ROOT": str(CONVERTER.resolve()),
               "CADMIUM_CONVERTER_NODE": str(NODE), "CADMIUM_CONVERTER_TIMEOUT_SECONDS": "20"}
        worker = WorkerProcess(env, kinds, [self.celery.cadmium_queues[kind].name for kind in kinds], pool)
        self.workers.append(worker)
        assert worker.process.pid != os.getpid(), "Integration worker must be another OS process"
        wait_for(lambda: all(self.queue_status(kind)[1] == 1 for kind in kinds), "Celery queue consumers", workers=[worker])
        return worker

    def wait_rpc(self, name, job, count=1):
        return wait_for(lambda: (observed if len(observed := self.http.observations(name, job)) >= count else None),
                        "real worker RPC " + name, workers=self.workers)

    def wait_job(self, job, status="succeeded"):
        def probe():
            row = self.db.row(job)
            if row["status"] in {"failed", "cancelled", "expired"} and row["status"] != status:
                raise AssertionError(f"Job ended as {row['status']} ({row['error_code']}); " + "; ".join(w.summary() for w in self.workers))
            return row if row["status"] == status else None
        return wait_for(probe, "job status " + status, workers=self.workers)

    def notice_count(self, job):
        return self.db.scalar("select count(*) from public.notifications where job_id=%s", (job,))

    def __exit__(self, *exc):
        errors = []
        if hasattr(self, "http"):
            for gate in self.http.all_gates:
                gate.release.set()
        for worker in reversed(self.workers):
            try:
                worker.stop()
            except Exception:
                errors.append("owned worker shutdown failed")
        cleanup_stage = "validate ownership"
        try:
            # Delete only our exact four queues, including dead letters, AFTER consumers stop.
            assert re.fullmatch(r"test_[a-f0-9]{16}", self.namespace)
            assert all(worker.process.poll() is not None for worker in self.workers)
            with self.celery.connection_for_write() as connection:
                connection.ensure_connection(max_retries=0)
                for queue in self.queues:
                    cleanup_stage = "delete " + queue.name
                    assert queue.name.startswith(self.namespace + ".")
                    result = connection.default_channel.queue_declare(queue=queue.name, passive=True)
                    assert result.consumer_count == 0, "Refusing to delete a queue with a live consumer"
                    # RabbitMQ quorum queues reject AMQP's if-unused delete flag. Ownership
                    # and the zero-consumer passive check above are our cleanup guard instead.
                    queue.bind(connection).delete(if_unused=False, if_empty=False)
                for exchange in {queue.exchange.name: queue.exchange for queue in self.queues}.values():
                    cleanup_stage = "delete " + exchange.name
                    exchange.bind(connection).delete(if_unused=True)
                for queue in self.queues:
                    cleanup_stage = "verify absent " + queue.name
                    with connection.channel() as channel:
                        try:
                            channel.queue_declare(queue=queue.name, passive=True)
                        except ChannelError as error:
                            assert error.reply_code == 404
                        else:
                            raise AssertionError("Owned queue survived deletion")
        except Exception as error:
            errors.append("owned queue/exchange cleanup failed at " + cleanup_stage + ": " + type(error).__name__)
        finally:
            self.celery.close()
            try:
                self.stack.close()
            except Exception:
                errors.append("HTTP/API fixture shutdown failed")
        leftovers = list(self.temporary.glob("worker-*/jobs/*"))
        if leftovers:
            errors.append("worker scratch directories were not reaped")
        assert not errors, "; ".join(errors) + " (shared broker was NOT stopped)"

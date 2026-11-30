"""Bounded LOCAL Auth/REST/Storage emulation, NOT hosted Supabase compatibility.

All job state, RLS, grants, auth.uid(), RPC transactions and storage metadata are
real PostgreSQL. Only identity tokens, signed capabilities and file bytes live in
memory. No mock Provider/transport, application configuration, or external HTTP.
"""

from collections import Counter, deque
from dataclasses import dataclass, field
from datetime import date, datetime
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
import json
import re
from threading import BoundedSemaphore, Event, RLock, Thread
import time
from urllib.parse import parse_qs, quote, unquote, urlsplit
from uuid import UUID, uuid4

import psycopg
from psycopg import sql
from psycopg.types.json import Jsonb

PUBLIC_KEY = "sb_publishable_local_fixture_only"
SERVICE_KEY = "sb_secret_local_fixture_only"
MAX_BODY = 4 * 1024 * 1024
MAX_STORED = 32 * 1024 * 1024
IDENTIFIER = re.compile(r"[a-z][a-z0-9_]{0,63}\Z")
TABLES = {"profiles", "models", "model_versions", "upload_reservations", "background_jobs", "notifications"}
RPCS = {
    "reserve_upload": "scalar", "model_storage_usage": "scalar", "get_visible_model": "rows",
    "users_blocked": "scalar", "enqueue_model_job": "scalar", "enqueue_download_job": "scalar",
    "cancel_background_job": "scalar", "read_job_notification": "scalar",
    "claim_background_job": "scalar", "advance_background_job": "scalar",
    "register_job_artifact": "scalar", "finish_model_job": "scalar", "finish_download_job": "scalar",
    "fail_background_job": "scalar", "claim_job_events": "set", "acknowledge_job_event": "scalar",
    "deliver_job_notification": "scalar", "recover_background_jobs": "scalar",
    "claim_job_cleanup": "set", "ack_job_cleanup": "scalar",
}
SAFE_REASONS = {"invalid_request", "invalid_file", "reservation_unavailable", "idempotency_conflict",
                "quota_exceeded", "permission_revoked", "revision_conflict", "dependency_unavailable"}


def identifier(value):
    if not isinstance(value, str) or not IDENTIFIER.fullmatch(value):
        raise FixtureHTTPError(400)
    return sql.Identifier(value)


def json_default(value):
    if isinstance(value, (datetime, date)):
        return value.isoformat()
    if isinstance(value, UUID):
        return str(value)
    raise TypeError("Unsupported fixture JSON type")


class FixtureHTTPError(Exception):
    def __init__(self, status):
        self.status = status


@dataclass
class Gate:
    """A one-shot barrier before an actual RPC; no transaction is held while paused."""
    entered: Event = field(default_factory=Event)
    release: Event = field(default_factory=Event)


class LocalHTTPFixture:
    def __init__(self, db):
        self.db = db
        self.lock = RLock()
        self.users = {}
        self.files = {}
        self.capabilities = {}
        self.calls = deque(maxlen=4000)
        self.issues = deque(maxlen=20)
        self.disconnects = Counter()
        self.gates = {}
        self.all_gates = []
        self.sign_count = 0
        self.server = None
        self.thread = None

    def add_user(self):
        owner = self.db.user()  # The real auth.users trigger creates the profile.
        token = "fixture-" + uuid4().hex
        with self.lock:
            self.users[token] = owner
        return owner, {"Authorization": "Bearer " + token}

    def disconnect_once(self, rpc):
        assert rpc in RPCS
        with self.lock:
            self.disconnects[rpc] += 1

    def pause_once(self, rpc):
        assert rpc in RPCS
        gate = Gate()
        with self.lock:
            assert rpc not in self.gates
            self.gates[rpc] = gate
            self.all_gates.append(gate)
        return gate

    def observations(self, rpc, job_id=None):
        with self.lock:
            return [dict(item) for item in self.calls
                    if item["rpc"] == rpc and (job_id is None or item.get("job") == job_id)]

    def principal(self, headers):
        key, bearer = headers.get("apikey"), headers.get("Authorization", "")
        if key == SERVICE_KEY and not bearer:
            return "service_role", None
        if key != PUBLIC_KEY:
            raise FixtureHTTPError(401)
        if not bearer:
            return "anon", None
        with self.lock:
            owner = self.users.get(bearer.removeprefix("Bearer ")) if bearer.startswith("Bearer ") else None
        if not owner:
            raise FixtureHTTPError(401)
        return "authenticated", owner

    def rpc(self, name, args, role, owner):
        if name not in RPCS or not isinstance(args, dict) or len(args) > 12:
            raise FixtureHTTPError(400)
        named = sql.SQL(",").join(sql.SQL("{} => %s").format(identifier(key)) for key in args)
        call = sql.SQL("public.{}({})").format(identifier(name), named)
        query = (sql.SQL("select to_jsonb(r) from {} as r").format(call) if RPCS[name] == "rows"
                 else sql.SQL("select {}").format(call))
        values = [Jsonb(value) if isinstance(value, (dict, list)) else value for value in args.values()]
        with self.lock:
            gate = self.gates.pop(name, None)
            disconnect = self.disconnects[name] > 0
            if disconnect:
                self.disconnects[name] -= 1
        if gate:
            gate.entered.set()
            if not gate.release.wait(20):
                raise FixtureHTTPError(503)
        observation = {"rpc": name, "role": role, "owner": owner, "job": args.get("p_job"),
                       "stage": args.get("p_stage")}
        try:
            with self.db.connection(role, owner) as connection:
                if disconnect:
                    # Kill exactly this handler's new TCP backend, never the server or another session.
                    assert self.db.scalar("select pg_terminate_backend(%s)", (connection.info.backend_pid,)) is True
                rows = connection.execute(query, values).fetchall()
            result = [row[0] for row in rows] if RPCS[name] != "scalar" else rows[0][0]
            observation["outcome"] = result if isinstance(result, bool) or result is None else "committed"
            observation["status"] = result.get("status") if isinstance(result, dict) else None
            return result
        except psycopg.Error as error:
            observation["sqlstate"] = error.sqlstate or "connection_lost"
            raise
        finally:
            with self.lock:
                self.calls.append(observation)

    @staticmethod
    def where(params):
        clauses, values = [], []
        for key, value in params.items():
            if key in {"select", "limit", "offset", "order"}:
                continue
            column = identifier(key)
            if value.startswith("eq."):
                clauses.append(sql.SQL("{} = %s").format(column))
                values.append(value[3:])
            elif value == "is.null":
                clauses.append(sql.SQL("{} is null").format(column))
            else:
                raise FixtureHTTPError(400)
        return (sql.SQL(" where ") + sql.SQL(" and ").join(clauses) if clauses else sql.SQL("")), values

    def table(self, method, name, params, body, role, owner, returning):
        if name not in TABLES:
            raise FixtureHTTPError(404)
        table = sql.SQL("public.{}").format(identifier(name))
        where, values = self.where(params)
        filtered = any(key not in {"select", "limit", "offset", "order"} for key in params)
        if method in {"GET", "HEAD"}:
            selected = params.get("select", "*")
            columns = sql.SQL("*") if selected == "*" else sql.SQL(",").join(identifier(c) for c in selected.split(","))
            query = sql.SQL("select {} from {}").format(sql.SQL("count(*)") if method == "HEAD" else columns, table) + where
            if method != "HEAD":
                ordering = []
                for item in params.get("order", "").split(","):
                    if not item:
                        continue
                    column, direction = item.split(".")
                    if direction not in {"asc", "desc"}:
                        raise FixtureHTTPError(400)
                    ordering.append(sql.SQL("{} {}").format(identifier(column), sql.SQL(direction)))
                if ordering:
                    query += sql.SQL(" order by ") + sql.SQL(",").join(ordering)
                limit, offset = int(params.get("limit", "100")), int(params.get("offset", "0"))
                if not 0 <= limit <= 100 or not 0 <= offset <= 1000:
                    raise FixtureHTTPError(400)
                query += sql.SQL(" limit %s offset %s")
                values += [limit, offset]
        elif method == "PATCH" and name in {"upload_reservations", "models"} and filtered and isinstance(body, dict) and body:
            assignments = sql.SQL(",").join(sql.SQL("{} = %s").format(identifier(key)) for key in body)
            query = sql.SQL("update {} set {}").format(table, assignments) + where + sql.SQL(" returning *")
            values = [Jsonb(value) if isinstance(value, (dict, list)) else value for value in body.values()] + values
        else:
            raise FixtureHTTPError(405)
        with self.db.connection(role, owner) as connection:
            cursor = connection.execute(query, values)
            rows = cursor.fetchall()
            names = [column.name for column in cursor.description]
        if method == "HEAD":
            return None, {"Content-Range": f"0-0/{rows[0][0]}"}
        return ([dict(zip(names, row, strict=True)) for row in rows] if method == "GET" or returning else None), {}

    @staticmethod
    def object_path(path, prefix):
        value = path.removeprefix(prefix)
        if (not path.startswith(prefix) or not 0 < len(value) <= 512 or "\\" in value
                or any(ord(char) < 32 for char in value) or any(p in {"", ".", ".."} for p in value.split("/"))):
            raise FixtureHTTPError(400)
        return value

    def capability(self, kind, path, seconds=60):
        if not 1 <= seconds <= 60:
            raise FixtureHTTPError(400)
        with self.lock:
            if len(self.capabilities) >= 1000:
                raise FixtureHTTPError(507)
            token = uuid4().hex
            self.capabilities[token] = (kind, path, time.monotonic() + seconds)
            if kind == "download":
                self.sign_count += 1
        return token

    def check_capability(self, token, kind, path):
        with self.lock:
            saved = self.capabilities.get(token)
        if not saved or saved[:2] != (kind, path) or saved[2] <= time.monotonic():
            raise FixtureHTTPError(403)

    def store(self, path, data, content_type):
        with self.lock:
            if path in self.files:
                raise FixtureHTTPError(409)
            if not 0 < len(data) <= MAX_BODY or sum(len(value[0]) for value in self.files.values()) + len(data) > MAX_STORED:
                raise FixtureHTTPError(413)
            self.db.execute("insert into storage.objects(bucket_id,name,metadata) values ('models',%s,%s)",
                            (path, Jsonb({"size": len(data), "mimetype": content_type})), role="service_role")
            self.files[path] = (data, content_type)

    def dispatch(self, method, raw_path, headers, data):
        parsed = urlsplit(raw_path)
        if parsed.scheme or parsed.netloc or parsed.fragment:
            raise FixtureHTTPError(400)
        path = unquote(parsed.path)
        query = parse_qs(parsed.query, keep_blank_values=True, max_num_fields=20)
        if any(len(values) != 1 for values in query.values()):
            raise FixtureHTTPError(400)
        params = {key: values[0] for key, values in query.items()}
        upload = "/storage/v1/object/upload/sign/models/"
        signed = "/storage/v1/object/sign/models/"
        if method in {"PUT", "GET"} and (path.startswith(upload) or path.startswith(signed)):
            kind = "upload" if path.startswith(upload) else "download"
            if method != ("PUT" if kind == "upload" else "GET"):
                raise FixtureHTTPError(405)
            key = self.object_path(path, upload if kind == "upload" else signed)
            self.check_capability(params.get("token"), kind, key)
            if kind == "upload":
                self.store(key, data, headers.get("Content-Type", "application/octet-stream"))
                return 200, {"Key": key}, {}
            if headers.get("Authorization") or headers.get("apikey") or headers.get("Cookie"):
                raise FixtureHTTPError(400)  # Production open_asset must not forward credentials.
            with self.lock:
                stored = self.files.get(key)
            if stored is None:
                raise FixtureHTTPError(404)
            payload, content_type = stored
            response_headers = {"Content-Type": content_type}
            if requested := headers.get("Range"):
                match = re.fullmatch(r"bytes=(\d+)-(\d+)", requested)
                if not match:
                    raise FixtureHTTPError(416)
                start, end = map(int, match.groups())
                end = min(end, len(payload) - 1)
                if not 0 <= start <= end:
                    raise FixtureHTTPError(416)
                response_headers["Content-Range"] = f"bytes {start}-{end}/{len(payload)}"
                return 206, payload[start:end + 1], response_headers
            return 200, payload, response_headers
        role, owner = self.principal(headers)
        if method == "GET" and path == "/auth/v1/user":
            if not owner or not self.db.scalar("select exists(select 1 from auth.users where id=%s)", (owner,)):
                raise FixtureHTTPError(401)
            return 200, {"id": owner, "email": owner + "@local.invalid"}, {}
        body = json.loads(data) if data and headers.get("Content-Type", "").startswith("application/json") else None
        if method == "POST" and path.startswith("/rest/v1/rpc/"):
            return 200, self.rpc(path.removeprefix("/rest/v1/rpc/"), body, role, owner), {}
        if path.startswith("/rest/v1/"):
            result, response_headers = self.table(method, path.removeprefix("/rest/v1/"), params, body, role, owner,
                                                  "return=representation" in headers.get("Prefer", ""))
            return 200, result, response_headers
        if role != "service_role":
            raise FixtureHTTPError(403)
        if method == "POST" and path.startswith(upload):
            key = self.object_path(path, upload)
            token = self.capability("upload", key)
            return 200, {"url": f"/object/upload/sign/models/{quote(key, safe='/')}?token={token}"}, {}
        if method == "POST" and path.startswith(signed):
            key = self.object_path(path, signed)
            with self.lock:
                if key not in self.files:
                    raise FixtureHTTPError(404)
            token = self.capability("download", key, int(body["expiresIn"]))
            return 200, {"signedURL": f"/object/sign/models/{quote(key, safe='/')}?token={token}"}, {}
        info = "/storage/v1/object/info/models/"
        if method == "GET" and path.startswith(info):
            key = self.object_path(path, info)
            with self.lock:
                if key not in self.files:
                    raise FixtureHTTPError(404)
                return 200, {"metadata": {"size": len(self.files[key][0])}}, {}
        if method == "POST" and path.startswith("/storage/v1/object/models/"):
            if headers.get("x-upsert") != "false":
                raise FixtureHTTPError(400)
            key = self.object_path(path, "/storage/v1/object/models/")
            self.store(key, data, headers.get("Content-Type", "application/octet-stream"))
            return 200, {"Key": key}, {}
        if method == "DELETE" and path == "/storage/v1/object/models":
            paths = body.get("prefixes") if isinstance(body, dict) else None
            if not isinstance(paths, list) or len(paths) > 10:
                raise FixtureHTTPError(400)
            with self.lock:
                for key in paths:
                    self.object_path("/" + key, "/")
                    self.db.execute("delete from storage.objects where bucket_id='models' and name=%s", (key,), role="service_role")
                    self.files.pop(key, None)
            return 200, [], {}
        raise FixtureHTTPError(404)

    def __enter__(self):
        fixture = self

        class Handler(BaseHTTPRequestHandler):
            def setup(self):
                super().setup()
                self.connection.settimeout(5)

            def log_message(self, *_):
                pass  # Signed URLs and authorization must never reach request logs.

            def handle_request(self):
                try:
                    length = int(self.headers.get("Content-Length", "0"))
                    if self.headers.get("Transfer-Encoding") or not 0 <= length <= MAX_BODY:
                        raise FixtureHTTPError(413)
                    data = self.rfile.read(length)
                    if len(data) != length:
                        raise FixtureHTTPError(400)
                    status, result, extra = fixture.dispatch(self.command, self.path, self.headers, data)
                except FixtureHTTPError as error:
                    status, result, extra = error.status, {"message": "local fixture request rejected"}, {}
                except psycopg.Error as error:
                    status = 503 if isinstance(error, psycopg.OperationalError) else 403 if error.sqlstate == "42501" else 400
                    reason = error.diag.message_primary
                    result = {"code": error.sqlstate or "08006", "message": reason if reason in SAFE_REASONS else "local database request failed"}
                    extra = {}
                except (ValueError, TypeError, KeyError):
                    status, result, extra = 400, {"message": "unsupported fixture request"}, {}
                except Exception as error:
                    with fixture.lock:
                        fixture.issues.append(type(error).__name__)
                    status, result, extra = 500, {"message": "fixture implementation error"}, {}
                payload = result if isinstance(result, bytes) else json.dumps(result, default=json_default, allow_nan=False).encode()
                self.send_response(status)
                self.send_header("Content-Length", str(len(payload)))
                self.send_header("Content-Type", extra.pop("Content-Type", "application/json"))
                self.send_header("Connection", "close")
                for key, value in extra.items():
                    self.send_header(key, value)
                self.end_headers()
                self.close_connection = True
                if self.command != "HEAD":
                    try:
                        self.wfile.write(payload)
                    except (BrokenPipeError, ConnectionResetError):
                        pass

            do_GET = do_POST = do_PATCH = do_PUT = do_DELETE = do_HEAD = handle_request

        class Server(ThreadingHTTPServer):
            daemon_threads = False
            block_on_close = True
            request_queue_size = 8

            def __init__(self):
                self.slots = BoundedSemaphore(8)
                super().__init__(("127.0.0.1", 0), Handler)

            def process_request(self, request, client_address):
                if not self.slots.acquire(timeout=1):
                    self.shutdown_request(request)
                    return
                try:
                    super().process_request(request, client_address)
                except BaseException:
                    self.slots.release()
                    raise

            def process_request_thread(self, request, client_address):
                try:
                    super().process_request_thread(request, client_address)
                finally:
                    self.slots.release()

            def handle_error(self, *_):
                with fixture.lock:
                    fixture.issues.append("HTTP handler failed")

        self.server = Server()
        self.url = f"http://127.0.0.1:{self.server.server_port}"
        self.thread = Thread(target=self.server.serve_forever, kwargs={"poll_interval": 0.05}, daemon=True)
        self.thread.start()
        return self

    def __exit__(self, *_):
        for gate in self.all_gates:
            gate.release.set()
        self.server.shutdown()
        self.server.server_close()
        self.thread.join(timeout=5)
        assert not self.thread.is_alive(), "Local HTTP fixture failed to stop"
        assert not self.issues, "Local HTTP fixture implementation errors: " + ", ".join(self.issues)

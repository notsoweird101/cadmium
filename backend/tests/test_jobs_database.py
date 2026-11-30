"""Real PostgreSQL job-state tests; opt in only to a disposable loopback database.

CADMIUM_TEST_DATABASE_URL=postgresql://postgres@127.0.0.1:5432/cadmium_jobs_test
pytest -q tests/test_jobs_database.py

The module never imports application Settings, dotenv, or the Supabase provider.
The opted-in database's public/auth/storage schemas are RESET by the fixture.
"""

from concurrent.futures import ThreadPoolExecutor
from contextlib import contextmanager
from copy import deepcopy
from datetime import datetime
import os
from pathlib import Path
import re
from threading import Barrier
from urllib.parse import unquote, urlsplit
from uuid import uuid4

import pytest

psycopg = pytest.importorskip("psycopg", reason="Install the local test dependency psycopg[binary]>=3.2,<4")
from psycopg import sql
from psycopg.types.json import Jsonb

ROOT = Path(__file__).resolve().parents[2]
BOOTSTRAP = Path(__file__).parent / "fixtures" / "jobs_local_bootstrap.sql"
SAFE_COLUMNS = (
    "id,owner_id,kind,status,stage,attempts,max_attempts,available_at,created_at,"
    "updated_at,completed_at,expires_at,model_id,version_id,reservation_id,request_key,error_code"
)
DETAILS = {"title": "Test gear", "description": "Local fixture", "tags": ["test"], "visibility": "private"}


def local_connection_options(url: str) -> dict:
    """Validate BEFORE connecting; forbid libpq query overrides/service/socket DSNs."""
    parsed = urlsplit(url)
    if (parsed.scheme not in {"postgresql", "postgres"}
            or parsed.hostname not in {"localhost", "127.0.0.1", "::1"}
            or parsed.query or parsed.fragment
            or not re.fullmatch(r"/cadmium_jobs_test(?:_[a-z0-9_]+)?", parsed.path)):
        raise ValueError("Use only a loopback URL naming a disposable cadmium_jobs_test database, without query options")
    host = "::1" if parsed.hostname == "::1" else "127.0.0.1"
    return {
        "host": host, "hostaddr": host, "port": parsed.port or 5432,
        "dbname": parsed.path[1:], "user": unquote(parsed.username or "postgres"),
        "password": unquote(parsed.password or "cadmium-local-test-only"), "passfile": os.devnull,
        "connect_timeout": 3, "sslmode": "disable", "application_name": "cadmium-jobs-tests",
        "options": "-c statement_timeout=15000 -c lock_timeout=10000",
    }


class Database:
    def __init__(self, options: dict):
        self.options = options

    @contextmanager
    def connection(self, role: str | None = None, owner: str | None = None):
        with psycopg.connect(**self.options) as conn:
            if role is not None:
                assert role in {"anon", "authenticated", "service_role"}
                conn.execute(sql.SQL("set local role {}").format(sql.Identifier(role)))
                conn.execute("select set_config('request.jwt.claim.role', %s, true)", (role,))
                conn.execute("select set_config('request.jwt.claim.sub', %s, true)", (owner or "",))
            yield conn

    def execute(self, statement, args=(), *, role=None, owner=None):
        with self.connection(role, owner) as conn:
            cursor = conn.execute(statement, args)
            return cursor.fetchall() if cursor.description else []

    def scalar(self, statement, args=(), **context):
        rows = self.execute(statement, args, **context)
        return rows[0][0] if rows else None

    def rpc(self, name: str, *args, role="service_role", owner=None):
        query = sql.SQL("select public.{}({})").format(
            sql.Identifier(name), sql.SQL(",").join(sql.Placeholder() for _ in args),
        )
        adapted = tuple(Jsonb(arg) if isinstance(arg, dict) else arg for arg in args)
        return self.scalar(query, adapted, role=role, owner=owner)

    def claim_list(self, name: str, limit=20):
        query = sql.SQL("select * from public.{}(%s)").format(sql.Identifier(name))
        return [row[0] for row in self.execute(query, (limit,), role="service_role")]

    def user(self):
        owner = str(uuid4())
        self.execute("insert into auth.users(id,email) values (%s,%s)", (owner, owner + "@local.invalid"))
        return owner

    def reservation(self, owner: str, *, revision=None, count=1, fmt="STEP"):
        reservation = str(uuid4())
        sources = [{
            "name": f"part-{index}.{fmt.lower()}", "format": fmt, "size": 100, "unit": "mm",
            "translation": [0, 0, 0], "rotation": [0, 0, 0],
            "path": f"{owner}/{reservation}/sources/{index}.{fmt.lower()}",
        } for index in range(count)]
        manifest = {"kind": "model", "processing": "server", "sources": sources, "revision": revision}
        self.execute("insert into public.upload_reservations(id,user_id,request_payload) values (%s,%s,%s)",
                     (reservation, owner, Jsonb(manifest)))
        return reservation, manifest

    def model_job(self, owner, *, revision=None, count=1):
        reservation, manifest = self.reservation(owner, revision=revision, count=count)
        job = self.rpc("enqueue_model_job", reservation, str(uuid4()), DETAILS, role="authenticated", owner=owner)
        return job, manifest

    def model(self, owner: str, *, visibility="public", count=1):
        model = str(uuid4())
        sources = [{"path": f"{owner}/{model}/sources/{index}.step", "name": f"part-{index}.step"}
                   for index in range(count)]
        self.execute(
            "insert into public.models(id,owner_id,title,visibility,original_path,original_format,source_files,glb_path,file_size) "
            "values (%s,%s,'Existing model',%s,%s,'STEP',%s,%s,100)",
            (model, owner, visibility, sources[0]["path"], Jsonb(sources), f"{owner}/{model}/model.glb"),
        )
        version = self.scalar("select id from public.model_versions where model_id=%s", (model,))
        return model, str(version)

    def download(self, owner, model, version=None, fmt="glb", key=None):
        return self.rpc("enqueue_download_job", model, version, fmt, key or str(uuid4()), role="authenticated", owner=owner)

    def outputs(self, job, *, register=True):
        prefix = f"{job['owner_id']}/{job['reservation_id']}/attempts/{job['lease_token']}"
        payload = {"glb_path": prefix + "/model.glb", "thumbnail_path": prefix + "/thumbnail.png",
                   "tri_count": 12, "part_count": 2, "bbox": [10, 20, 30]}
        if register:
            for field in ("glb_path", "thumbnail_path"):
                assert self.rpc("register_job_artifact", job["id"], job["lease_token"], payload[field]) is True
        return payload

    def row(self, job_id):
        return self.scalar("select to_jsonb(b) from public.background_jobs b where id=%s", (job_id,))


@pytest.fixture(scope="module")
def local_database():
    url = os.environ.get("CADMIUM_TEST_DATABASE_URL")  # The only environment value this harness reads.
    if not url:
        pytest.skip("Opt in with CADMIUM_TEST_DATABASE_URL pointing to a disposable loopback cadmium_jobs_test database")
    options = local_connection_options(url)
    with psycopg.connect(**options, autocommit=True) as controller:
        identity = controller.execute("select current_database(), inet_server_addr()::text, current_setting('server_version_num')").fetchone()
        assert identity[0] == options["dbname"] and identity[1] in {"127.0.0.1/32", "::1/128", "127.0.0.1", "::1"}
        assert int(identity[2]) >= 150000, "Use PostgreSQL 15+ for the local Supabase-compatible fixture"
        assert controller.execute("select pg_try_advisory_lock(739019, 9)").fetchone()[0], "Another job test suite owns this database"
        try:
            controller.execute("set cadmium.jobs_test_disposable = 'yes'")
            controller.execute(BOOTSTRAP.read_text())
            migrations = sorted((ROOT / "supabase" / "migrations").glob("00[1-9]_*.sql"))
            assert len(migrations) == 9
            for migration in migrations:
                controller.execute(migration.read_text())
            yield Database(options)
        finally:
            controller.execute("rollback")  # Do not mask a migration error with an aborted transaction.
            controller.execute("select pg_advisory_unlock(739019, 9)")


@pytest.fixture
def db(local_database):
    # Tests commit real transactions for concurrency; isolate data, not just Python mocks.
    local_database.execute("truncate auth.users, public.job_artifacts, public.maintenance_jobs cascade")
    return local_database


@contextmanager
def machine_error(code: str):
    with pytest.raises(psycopg.Error) as error:
        yield
    assert error.value.sqlstate == "P0001"
    assert error.value.diag.message_primary == code


def parallel_calls(call, count):
    barrier = Barrier(count)

    def run(index):
        barrier.wait(timeout=15)
        return call(index)

    with ThreadPoolExecutor(max_workers=count) as pool:
        return list(pool.map(run, range(count)))


@pytest.mark.parametrize("url", [
    "postgresql://postgres@db.example.com/cadmium_jobs_test",
    "postgresql://postgres@127.0.0.1/postgres",
    "postgresql://postgres@localhost/production",
    "postgresql:///cadmium_jobs_test",
    "host=localhost dbname=cadmium_jobs_test",
    "postgresql://localhost/cadmium_jobs_test?host=remote.example",
    "postgresql://localhost/cadmium_jobs_test?service=production",
    "postgresql://localhost/cadmium_jobs_test#fragment",
    "postgresql://localhost.evil/cadmium_jobs_test",
    "postgresql://localhost/cadmium_jobs_test%2fproduction",
])
def test_refuse_non_disposable_or_ambiguous_connection(url):
    with pytest.raises(ValueError):
        local_connection_options(url)


@pytest.mark.parametrize("host", ["localhost", "127.0.0.1", "[::1]"])
def test_loopback_is_pinned_without_dns_or_libpq_overrides(host):
    options = local_connection_options(f"postgresql://postgres@{host}:55432/cadmium_jobs_test_ci")
    assert options["host"] == options["hostaddr"]
    assert options["host"] in {"127.0.0.1", "::1"}
    assert options["dbname"] == "cadmium_jobs_test_ci" and options["port"] == 55432
    assert options["passfile"] == os.devnull


def test_rls_and_column_acl_are_real_database_boundaries(db):
    owner, other = db.user(), db.user()
    first, _ = db.model_job(owner)
    second, _ = db.model_job(other)
    rows = db.execute(f"select {SAFE_COLUMNS} from public.background_jobs", role="authenticated", owner=owner)
    assert [str(row[0]) for row in rows] == [first["id"]]
    assert db.rpc("cancel_background_job", second["id"], role="authenticated", owner=owner) is None
    for projection in ("*", "input", "result", "lease_token", "lease_expires_at"):
        with pytest.raises(psycopg.errors.InsufficientPrivilege):
            db.execute(f"select {projection} from public.background_jobs", role="authenticated", owner=owner)
    for table in ("background_jobs", "background_job_requests", "job_outbox", "job_artifacts", "notifications"):
        with pytest.raises(psycopg.errors.InsufficientPrivilege):
            db.execute(f"delete from public.{table}", role="authenticated", owner=owner)
    for table in ("background_job_requests", "job_outbox", "job_artifacts"):
        with pytest.raises(psycopg.errors.InsufficientPrivilege):
            db.execute(f"select * from public.{table}", role="authenticated", owner=owner)
    with pytest.raises(psycopg.errors.InsufficientPrivilege):
        db.execute("update public.background_jobs set attempts=0", role="authenticated", owner=owner)
    with pytest.raises(psycopg.errors.InsufficientPrivilege):
        db.execute("insert into public.background_jobs default values", role="authenticated", owner=owner)
    with pytest.raises(psycopg.errors.InsufficientPrivilege):
        db.execute(f"select {SAFE_COLUMNS} from public.background_jobs", role="anon")
    assert db.scalar("select count(*) from public.background_jobs", role="service_role") == 2


def test_every_new_definer_has_fixed_search_path_and_minimal_grants(db):
    migration = (ROOT / "supabase/migrations/009_background_jobs.sql").read_text()
    names = re.findall(r"create function public\.([a-z_]+)\(", migration)
    caller = {"enqueue_model_job", "enqueue_download_job", "cancel_background_job", "read_job_notification"}
    private = {"guard_background_job_reservation", "fail_background_job_locked", "job_artifact_is_referenced"}
    for name in names:
        row = db.execute(
            "select p.prosecdef,p.proconfig,has_function_privilege('anon',p.oid,'execute'),"
            "has_function_privilege('authenticated',p.oid,'execute'),has_function_privilege('service_role',p.oid,'execute') "
            "from pg_proc p join pg_namespace n on n.oid=p.pronamespace where n.nspname='public' and p.proname=%s", (name,),
        )[0]
        assert row == (True, ["search_path=pg_catalog, public, pg_temp"], False, name in caller, name not in caller | private)
    with pytest.raises(psycopg.errors.InsufficientPrivilege):
        db.rpc("claim_background_job", str(uuid4()), role="authenticated", owner=db.user())
    with pytest.raises(psycopg.errors.InsufficientPrivilege):
        db.rpc("enqueue_model_job", str(uuid4()), str(uuid4()), DETAILS, role="anon")


def test_model_idempotency_is_snapshot_based_and_reservation_manifest_freezes(db):
    owner = db.user()
    reservation, manifest = db.reservation(owner)
    key = str(uuid4())
    first = db.rpc("enqueue_model_job", reservation, key, DETAILS, role="authenticated", owner=owner)
    same = db.rpc("enqueue_model_job", reservation, key, dict(reversed(list(DETAILS.items()))), role="authenticated", owner=owner)
    alias_key = str(uuid4())
    alias = db.rpc("enqueue_model_job", reservation, alias_key, DETAILS, role="authenticated", owner=owner)
    assert first == same == alias
    assert first["model_id"] == reservation and first["input"] == {**{k: manifest[k] for k in ("sources", "revision")}, "details": DETAILS}
    assert db.scalar("select count(*) from public.job_outbox") == 1
    with machine_error("idempotency_conflict"):
        db.rpc("enqueue_model_job", reservation, key, {**DETAILS, "title": "Changed"}, role="authenticated", owner=owner)
    with machine_error("idempotency_conflict"):
        db.rpc("enqueue_model_job", reservation, str(uuid4()), {**DETAILS, "visibility": "public"}, role="authenticated", owner=owner)
    replacement, _ = db.reservation(owner)
    with machine_error("idempotency_conflict"):
        db.rpc("enqueue_model_job", replacement, key, DETAILS, role="authenticated", owner=owner)
    with machine_error("idempotency_conflict"):
        db.rpc("enqueue_model_job", replacement, alias_key, DETAILS, role="authenticated", owner=owner)
    with machine_error("idempotency_conflict"):
        db.download(owner, str(uuid4()), key=alias_key)
    changed = deepcopy(manifest)
    changed["sources"][0]["size"] = 200
    with machine_error("idempotency_conflict"):
        db.execute("update public.upload_reservations set request_payload=%s where id=%s", (Jsonb(changed), reservation), role="service_role")
    cancelled = db.rpc("cancel_background_job", first["id"], role="authenticated", owner=owner)
    repeated = db.rpc("enqueue_model_job", reservation, key, DETAILS, role="authenticated", owner=owner)
    assert repeated == cancelled and repeated["attempts"] == 0


@pytest.mark.parametrize("mutation,code", [
    ("foreign_path", "invalid_file"), ("unsupported_format", "invalid_file"), ("wrong_processing", "invalid_file"),
    ("tokens_in_source", "invalid_file"), ("oversize", "invalid_file"), ("bad_translation", "invalid_file"),
    ("missing_source", "invalid_file"), ("expired", "reservation_unavailable"), ("finalized", "reservation_unavailable"),
])
def test_enqueue_rejects_untrusted_or_unavailable_manifests_atomically(db, mutation, code):
    owner = db.user()
    reservation, manifest = db.reservation(owner)
    if mutation == "foreign_path":
        manifest["sources"][0]["path"] = f"{uuid4()}/{reservation}/sources/0.step"
    elif mutation == "unsupported_format":
        manifest["sources"][0]["format"] = "F3D"
    elif mutation == "wrong_processing":
        manifest["processing"] = "client"
    elif mutation == "tokens_in_source":
        manifest["sources"][0]["token"] = "must-not-be-stored"
    elif mutation == "oversize":
        manifest["sources"][0]["size"] = 104857601
    elif mutation == "bad_translation":
        manifest["sources"][0]["translation"] = ["oops", 0, 0]
    elif mutation == "missing_source":
        manifest["sources"] = []
    elif mutation == "expired":
        db.execute("update public.upload_reservations set created_at=now()-interval '25 hours' where id=%s", (reservation,))
    elif mutation == "finalized":
        db.execute("update public.upload_reservations set finalized=true where id=%s", (reservation,))
    db.execute("update public.upload_reservations set request_payload=%s where id=%s", (Jsonb(manifest), reservation))
    with machine_error(code):
        db.rpc("enqueue_model_job", reservation, str(uuid4()), DETAILS, role="authenticated", owner=owner)
    assert db.scalar("select count(*) from public.background_jobs") == 0
    assert db.scalar("select count(*) from public.job_outbox") == 0


def test_owned_active_profile_and_reservation_are_required(db):
    owner, other = db.user(), db.user()
    reservation, _ = db.reservation(owner)
    with machine_error("reservation_unavailable"):
        db.rpc("enqueue_model_job", reservation, str(uuid4()), DETAILS, role="authenticated", owner=other)
    db.execute("update public.profiles set deletion_requested_at=now() where id=%s", (owner,))
    with machine_error("permission_revoked"):
        db.rpc("enqueue_model_job", reservation, str(uuid4()), DETAILS, role="authenticated", owner=owner)


def test_concurrent_enqueue_and_claim_have_single_winners(db):
    owner = db.user()
    reservation, _ = db.reservation(owner)
    key = str(uuid4())
    jobs = parallel_calls(lambda _: db.rpc("enqueue_model_job", reservation, key, DETAILS, role="authenticated", owner=owner), 6)
    assert len({job["id"] for job in jobs}) == 1
    assert db.scalar("select count(*) from public.job_outbox") == 1
    claims = parallel_calls(lambda _: db.rpc("claim_background_job", jobs[0]["id"]), 6)
    winners = [claim for claim in claims if claim is not None]
    assert len(winners) == 1 and winners[0]["attempts"] == 1 and winners[0]["stage"] == "validating"
    assert db.rpc("claim_background_job", jobs[0]["id"]) is None
    lease_seconds = (datetime.fromisoformat(winners[0]["lease_expires_at"]) - datetime.fromisoformat(winners[0]["updated_at"])).total_seconds()
    assert lease_seconds == 900


def test_owner_quota_is_serialized_across_model_and_download_enqueues(db):
    owner = db.user()
    model, _ = db.model(owner)
    reservations = [db.reservation(owner)[0] for _ in range(4)]

    def enqueue(index):
        try:
            if index % 2:
                return db.download(owner, model)
            return db.rpc("enqueue_model_job", reservations[index // 2], str(uuid4()), DETAILS, role="authenticated", owner=owner)
        except psycopg.Error as error:
            assert error.sqlstate == "P0001" and error.diag.message_primary == "quota_exceeded"
            return None

    results = parallel_calls(enqueue, 8)
    assert sum(result is not None for result in results) == 4
    assert db.scalar("select count(*) from public.background_jobs") == 4
    assert db.scalar("select count(*) from public.job_outbox") == 4


def test_hourly_quota_counts_terminal_jobs_but_not_duplicate_requests(db):
    owner = db.user()
    model, _ = db.model(owner)
    first = None
    for _ in range(20):
        job = db.download(owner, model)
        first = first or job
        db.rpc("cancel_background_job", job["id"], role="authenticated", owner=owner)
    assert db.download(owner, model, key=first["request_key"])["id"] == first["id"]
    with machine_error("quota_exceeded"):
        db.download(owner, model)
    db.execute("update public.background_job_requests set created_at=now()-interval '61 minutes'")
    assert db.download(owner, model)["status"] == "queued"


def test_progress_and_cancel_fence_every_old_worker_operation(db):
    owner = db.user()
    job, _ = db.model_job(owner)
    running = db.rpc("claim_background_job", job["id"])
    payload = db.outputs(running)
    lease = running["lease_token"]
    assert not db.rpc("advance_background_job", job["id"], lease, "ready")
    assert not db.rpc("advance_background_job", job["id"], lease, "packaging")
    assert db.rpc("advance_background_job", job["id"], lease, "converting")
    assert db.rpc("advance_background_job", job["id"], lease, "thumbnail")
    assert not db.rpc("advance_background_job", job["id"], lease, "validating")
    cancelled = db.rpc("cancel_background_job", job["id"], role="authenticated", owner=owner)
    assert cancelled["status"] == "cancelled" and cancelled["lease_token"] is None
    assert db.rpc("cancel_background_job", job["id"], role="authenticated", owner=owner) == cancelled
    assert not db.rpc("advance_background_job", job["id"], lease, "publishing")
    assert not db.rpc("register_job_artifact", job["id"], lease, payload["glb_path"])
    assert db.rpc("finish_model_job", job["id"], lease, payload) is None
    assert db.rpc("fail_background_job", job["id"], lease, "conversion_failed", True) is None
    assert db.scalar("select count(*) from public.models") == 0
    assert db.scalar("select count(*) from public.job_outbox where event='notify'") == 1


def test_initial_model_commit_requires_registered_outputs_and_is_idempotent(db):
    owner = db.user()
    job, manifest = db.model_job(owner, count=2)
    running = db.rpc("claim_background_job", job["id"])
    payload = db.outputs(running, register=False)
    lease = running["lease_token"]
    assert not db.rpc("register_job_artifact", job["id"], lease, payload["glb_path"] + "?token=x")
    assert db.rpc("register_job_artifact", job["id"], lease, payload["glb_path"])
    with machine_error("invalid_file"):
        db.rpc("finish_model_job", job["id"], lease, payload)
    assert db.scalar("select count(*) from public.models") == 0
    assert not db.scalar("select finalized from public.upload_reservations where id=%s", (job["reservation_id"],))
    assert db.rpc("register_job_artifact", job["id"], lease, payload["thumbnail_path"])
    with machine_error("invalid_file"):
        db.rpc("finish_model_job", job["id"], lease, {**payload, "original_path": "forged"})
    finished = db.rpc("finish_model_job", job["id"], lease, payload)
    assert finished["status"] == "succeeded" and finished["stage"] == "ready"
    assert finished["result"] == {"modelId": job["reservation_id"], "versionId": finished["version_id"]}
    assert db.rpc("finish_model_job", job["id"], lease, payload) == finished
    assert db.rpc("finish_model_job", job["id"], str(uuid4()), payload) is None
    assert db.rpc("claim_background_job", job["id"]) is None
    saved = db.scalar("select to_jsonb(m) from public.models m where id=%s", (job["model_id"],))
    assert saved["source_files"] == manifest["sources"] and saved["file_size"] == 200
    assert saved["original_path"] == manifest["sources"][0]["path"] and saved["original_format"] == "ASSEMBLY"
    assert saved["title"] == DETAILS["title"] and saved["visibility"] == "private"
    assert db.scalar("select count(*) from public.model_versions") == 1
    assert db.scalar("select count(*) from public.upload_events") == 1
    assert db.scalar("select count(*) from public.job_outbox where event='notify'") == 1
    assert db.scalar("select count(*) from public.job_artifacts where state='retained'") == 2
    assert db.scalar("select finalized from public.upload_reservations where id=%s", (job["reservation_id"],))


def test_notification_outbox_failure_rolls_back_the_entire_model_commit(db):
    owner = db.user()
    job, _ = db.model_job(owner)
    running = db.rpc("claim_background_job", job["id"])
    payload = db.outputs(running)
    db.execute("create function public.fixture_reject_notify() returns trigger language plpgsql as $$ begin "
               "if new.event='notify' then raise exception 'fixture rollback'; end if; return new; end $$")
    db.execute("create trigger fixture_reject_notify before insert on public.job_outbox "
               "for each row execute function public.fixture_reject_notify()")
    try:
        with machine_error("fixture rollback"):
            db.rpc("finish_model_job", job["id"], running["lease_token"], payload)
        assert db.row(job["id"])["status"] == "running"
        assert db.scalar("select count(*) from public.models") == 0
        assert db.scalar("select count(*) from public.model_versions") == 0
        assert db.scalar("select count(*) from public.job_artifacts where state='retained'") == 0
        assert not db.scalar("select finalized from public.upload_reservations where id=%s", (job["reservation_id"],))
    finally:
        db.execute("drop trigger fixture_reject_notify on public.job_outbox; drop function public.fixture_reject_notify()")
    assert db.rpc("finish_model_job", job["id"], running["lease_token"], payload)["status"] == "succeeded"


def test_revision_conflict_cannot_commit_partial_version_or_finalize_reservation(db):
    owner = db.user()
    model, first_version = db.model(owner)
    revision = {"modelId": model, "expected": 1, "label": "New cover", "notes": "Stored snapshot"}
    jobs = [db.model_job(owner, revision=revision)[0] for _ in range(2)]
    running = [db.rpc("claim_background_job", job["id"]) for job in jobs]
    payloads = [db.outputs(job) for job in running]
    winner = db.rpc("finish_model_job", jobs[0]["id"], running[0]["lease_token"], payloads[0])
    assert winner["version_id"] != first_version and winner["model_id"] == model
    with machine_error("revision_conflict"):
        db.rpc("finish_model_job", jobs[1]["id"], running[1]["lease_token"], payloads[1])
    assert db.scalar("select version_number from public.models where id=%s", (model,)) == 2
    assert db.scalar("select count(*) from public.model_versions where model_id=%s", (model,)) == 2
    assert db.scalar("select title from public.models where id=%s", (model,)) == "Existing model"
    assert db.scalar("select label from public.model_versions where id=%s", (winner["version_id"],)) == revision["label"]
    assert not db.scalar("select finalized from public.upload_reservations where id=%s", (jobs[1]["reservation_id"],))
    assert db.row(jobs[1]["id"])["status"] == "running"
    assert db.rpc("finish_model_job", jobs[0]["id"], running[0]["lease_token"], payloads[0]) == winner


def test_download_pins_version_and_never_accepts_arbitrary_direct_paths(db):
    owner = db.user()
    model, version = db.model(owner)
    key = str(uuid4())
    job = db.download(owner, model, key=key)
    assert job["input"] == {"format": "glb"} and job["version_id"] == version
    db.execute("update public.models set version_number=2,glb_path=%s where id=%s", (f"{owner}/{model}/new.glb", model))
    db.execute("insert into public.model_versions(model_id,number,label,original_path,original_format,glb_path,file_size) "
               "select id,2,'V2',original_path,original_format,glb_path,file_size from public.models where id=%s", (model,))
    assert db.download(owner, model, key=key)["version_id"] == version
    new_version = str(db.scalar("select id from public.model_versions where model_id=%s and number=2", (model,)))
    with machine_error("idempotency_conflict"):
        db.download(owner, model, version=new_version, key=key)
    with machine_error("idempotency_conflict"):
        db.download(owner, model, fmt="original", key=key)
    running = db.rpc("claim_background_job", job["id"])
    lease = running["lease_token"]
    result = {"path": f"{owner}/{model}/model.glb", "filename": "gear.glb", "archive": False}
    for changed in ({**result, "path": f"{owner}/{model}/new.glb"}, {**result, "filename": "../gear.glb"},
                    {**result, "archive": True}, {**result, "url": "https://forbidden.invalid"}):
        with machine_error("invalid_file"):
            db.rpc("finish_download_job", job["id"], lease, changed)
    finished = db.rpc("finish_download_job", job["id"], lease, result)
    assert finished["result"] == result and finished["status"] == "succeeded"
    assert db.rpc("finish_download_job", job["id"], lease, result) == finished
    assert (datetime.fromisoformat(finished["expires_at"]) - datetime.fromisoformat(finished["completed_at"])).total_seconds() == 86400
    assert db.scalar("select count(*) from public.job_artifacts") == 0


@pytest.mark.parametrize("revocation", ["private", "blocked_by_owner", "blocked_by_requester", "owner_deleting", "requester_deleting", "version_deleted", "model_deleted"])
def test_download_completion_rechecks_real_job_owner_permissions(db, revocation):
    owner, requester = db.user(), db.user()
    model, version = db.model(owner)
    job = db.download(requester, model, version)
    running = db.rpc("claim_background_job", job["id"])
    if revocation == "private":
        db.execute("update public.models set visibility='private' where id=%s", (model,))
    elif revocation.startswith("blocked"):
        pair = (owner, requester) if revocation == "blocked_by_owner" else (requester, owner)
        db.execute("insert into public.blocks(blocker_id,blocked_id) values (%s,%s)", pair)
    elif revocation.endswith("deleting"):
        who = owner if revocation == "owner_deleting" else requester
        db.execute("update public.profiles set deletion_requested_at=now() where id=%s", (who,))
    elif revocation == "version_deleted":
        db.execute("delete from public.model_versions where id=%s", (version,))
    else:
        db.execute("delete from public.models where id=%s", (model,))
    with machine_error("permission_revoked"):
        db.rpc("finish_download_job", job["id"], running["lease_token"],
               {"path": f"{owner}/{model}/model.glb", "filename": "gear.glb", "archive": False})
    assert db.row(job["id"])["status"] == "running"
    assert db.scalar("select count(*) from public.job_outbox where event='notify'") == 0


def test_account_deletion_blocks_model_commit(db):
    owner = db.user()
    job, _ = db.model_job(owner)
    running = db.rpc("claim_background_job", job["id"])
    payload = db.outputs(running)
    db.execute("update public.profiles set deletion_requested_at=now() where id=%s", (owner,))
    with machine_error("permission_revoked"):
        db.rpc("finish_model_job", job["id"], running["lease_token"], payload)
    assert db.rpc("recover_background_jobs")["failed"] == 1
    assert db.row(job["id"])["error_code"] == "permission_revoked"
    assert not db.rpc("deliver_job_notification", job["id"])
    db.execute("update public.job_outbox set published_at=now()-interval '3 minutes' where event='notify'")
    assert db.rpc("recover_background_jobs")["replayed"] == 0


def test_archive_expiry_is_not_original_deletion(db):
    owner = db.user()
    model, version = db.model(owner, count=2)
    job = db.download(owner, model, version, "original")
    running = db.rpc("claim_background_job", job["id"])
    lease = running["lease_token"]
    with machine_error("invalid_file"):
        db.rpc("finish_download_job", job["id"], lease,
               {"path": f"{owner}/{model}/sources/0.step", "filename": "one.step", "archive": False})
    result = {"path": f"{owner}/jobs/{job['id']}/{lease}/export.zip", "filename": "assembly.zip", "archive": True}
    with machine_error("invalid_file"):
        db.rpc("finish_download_job", job["id"], lease, result)
    assert db.rpc("register_job_artifact", job["id"], lease, result["path"])
    finished = db.rpc("finish_download_job", job["id"], lease, result)
    assert finished["status"] == "succeeded"
    db.execute("update public.background_jobs set expires_at=now()-interval '1 second' where id=%s", (job["id"],))
    db.execute("update public.job_artifacts set expires_at=now()-interval '1 second'")
    assert db.claim_list("claim_job_cleanup") == []  # Recover must first retire the ready job.
    assert db.rpc("recover_background_jobs")["expired"] == 1
    artifacts = db.claim_list("claim_job_cleanup")
    assert [artifact["path"] for artifact in artifacts] == [result["path"]]
    assert db.rpc("ack_job_cleanup", artifacts[0]["id"])
    assert db.rpc("ack_job_cleanup", artifacts[0]["id"])
    assert db.scalar("select count(*) from public.models") == 1
    assert db.scalar("select count(*) from public.model_versions") == 1


def test_outbox_claims_skip_locked_and_lost_ack_is_fenced(db):
    owner = db.user()
    jobs = [db.model_job(owner)[0] for _ in range(2)]
    first_id = db.scalar("select id from public.job_outbox where job_id=%s", (jobs[0]["id"],))
    with db.connection() as held:
        held.execute("select id from public.job_outbox where id=%s for update", (first_id,))
        claimed = db.claim_list("claim_job_events")
        assert len(claimed) == 1 and claimed[0]["job_id"] == jobs[1]["id"]
    first = db.claim_list("claim_job_events")[0]
    assert first["id"] == str(first_id) and first["kind"] == "model" and first["attempts"] == 1
    assert db.claim_list("claim_job_events") == []
    db.execute("update public.job_outbox set lease_expires_at=now()-interval '1 second' where id=%s", (first_id,))
    repeat = db.claim_list("claim_job_events")[0]
    assert repeat["id"] == first["id"] and repeat["lease_token"] != first["lease_token"] and repeat["attempts"] == 2
    assert not db.rpc("acknowledge_job_event", first["id"], first["lease_token"])
    assert db.rpc("acknowledge_job_event", repeat["id"], repeat["lease_token"])
    assert not db.rpc("acknowledge_job_event", repeat["id"], repeat["lease_token"])
    db.execute("update public.job_outbox set published_at=now()-interval '3 minutes' where id=%s", (first_id,))
    assert db.rpc("recover_background_jobs")["replayed"] == 1
    replay = db.claim_list("claim_job_events")[0]
    assert replay["id"] == first["id"] and replay["attempts"] == 3
    assert db.rpc("claim_background_job", jobs[0]["id"])["attempts"] == 1
    assert db.rpc("claim_background_job", jobs[0]["id"]) is None


def test_notification_duplicate_delivery_and_replayed_message_are_independent_of_conversion(db):
    owner, other = db.user(), db.user()
    job, _ = db.model_job(owner)
    assert not db.rpc("deliver_job_notification", job["id"])
    db.rpc("cancel_background_job", job["id"], role="authenticated", owner=owner)
    events = db.claim_list("claim_job_events")
    notification_event = next(event for event in events if event["event"] == "notify")
    assert db.rpc("acknowledge_job_event", notification_event["id"], notification_event["lease_token"])
    db.execute("update public.job_outbox set published_at=now()-interval '3 minutes' where id=%s", (notification_event["id"],))
    assert db.rpc("recover_background_jobs")["replayed"] == 1
    delivered = parallel_calls(lambda _: db.rpc("deliver_job_notification", job["id"]), 5)
    assert delivered.count(True) == 1
    notification = db.scalar("select to_jsonb(n) from public.notifications n", role="authenticated", owner=owner)
    assert notification["message"] == "Your job was cancelled." and notification["read_at"] is None
    assert db.execute("select * from public.notifications", role="authenticated", owner=other) == []
    assert not db.rpc("read_job_notification", notification["id"], role="authenticated", owner=other)
    assert db.rpc("read_job_notification", notification["id"], role="authenticated", owner=owner)
    read_at = db.scalar("select read_at from public.notifications")
    assert db.rpc("read_job_notification", notification["id"], role="authenticated", owner=owner)
    assert db.scalar("select read_at from public.notifications") == read_at
    assert not db.rpc("deliver_job_notification", job["id"])
    assert db.row(job["id"])["attempts"] == 0


def test_retry_backoff_is_bounded_and_duplicate_delivery_never_resets_attempts(db):
    owner = db.user()
    job, _ = db.model_job(owner)
    for attempt in range(1, 4):
        running = db.rpc("claim_background_job", job["id"])
        assert running["attempts"] == attempt
        code = "dependency_unavailable" if attempt < 3 else "unsafe stack trace and token"
        failed = db.rpc("fail_background_job", job["id"], running["lease_token"], code, True)
        assert db.rpc("fail_background_job", job["id"], running["lease_token"], code, True) is None
        assert failed["attempts"] == attempt and failed["lease_token"] is None
        if attempt < 3:
            assert failed["status"] == "retrying"
            delay = (datetime.fromisoformat(failed["available_at"]) - datetime.fromisoformat(failed["updated_at"])).total_seconds()
            assert delay == (10 if attempt == 1 else 60)
            assert db.rpc("claim_background_job", job["id"]) is None
            db.execute("update public.background_jobs set available_at=now()-interval '1 second' where id=%s", (job["id"],))
        else:
            assert failed["status"] == "failed" and failed["error_code"] == "internal_error"
    assert db.rpc("claim_background_job", job["id"]) is None
    assert db.scalar("select array_agg(generation order by generation) from public.job_outbox where event='execute'") == [0, 1, 2]
    assert db.scalar("select count(*) from public.job_outbox where event='notify'") == 1


def test_permanent_failure_and_24_hour_deadline_do_not_retry(db):
    owner = db.user()
    invalid, _ = db.model_job(owner)
    running = db.rpc("claim_background_job", invalid["id"])
    failed = db.rpc("fail_background_job", invalid["id"], running["lease_token"], "invalid_file", False)
    assert failed["status"] == "failed" and failed["attempts"] == 1
    expired, _ = db.model_job(owner)
    db.execute("update public.background_jobs set created_at=now()-interval '25 hours' where id=%s", (expired["id"],))
    assert db.rpc("claim_background_job", expired["id"]) is None
    result = db.rpc("recover_background_jobs")
    assert result["failed"] == 1 and result["retried"] == 0
    assert db.row(expired["id"])["error_code"] == "queue_expired"


def test_recovery_fences_stale_attempts_and_limits_crashed_workers(db):
    owner = db.user()
    job, _ = db.model_job(owner)
    stale = None
    for attempt in range(1, 4):
        running = db.rpc("claim_background_job", job["id"])
        payload = db.outputs(running)
        if stale:
            assert db.rpc("finish_model_job", job["id"], stale["lease_token"], db.outputs(stale, register=False)) is None
        assert running["attempts"] == attempt
        db.execute("update public.background_jobs set lease_expires_at=now()-interval '1 second' where id=%s", (job["id"],))
        assert db.rpc("finish_model_job", job["id"], running["lease_token"], payload) is None
        assert not db.rpc("advance_background_job", job["id"], running["lease_token"], "converting")
        recovered = db.rpc("recover_background_jobs")
        assert recovered["retried"] == int(attempt < 3) and recovered["failed"] == int(attempt == 3)
        assert db.rpc("recover_background_jobs")["retried"] == 0
        db.execute("update public.background_jobs set available_at=now()-interval '1 second' where id=%s", (job["id"],))
        stale = running
    assert db.row(job["id"])["attempts"] == 3 and db.row(job["id"])["status"] == "failed"
    assert db.rpc("claim_background_job", job["id"]) is None


def test_cleanup_retained_active_and_referenced_paths_are_never_claimed(db):
    owner = db.user()
    live, _ = db.model_job(owner)
    live = db.rpc("claim_background_job", live["id"])
    db.outputs(live)
    completed, _ = db.model_job(owner)
    completed = db.rpc("claim_background_job", completed["id"])
    payload = db.outputs(completed)
    db.rpc("finish_model_job", completed["id"], completed["lease_token"], payload)
    model, _ = db.model(owner, count=2)
    historical_source = f"{owner}/{model}/historical-only.step"
    db.execute("update public.model_versions set source_files=source_files || %s::jsonb where model_id=%s",
               (Jsonb([{"path": historical_source}]), model))
    referenced = [f"{owner}/{model}/sources/1.step", historical_source]
    for path in referenced:
        db.execute("insert into public.job_artifacts(owner_id,path,lease_token,expires_at) values (%s,%s,%s,now()-interval '1 hour')",
                   (owner, path, str(uuid4())))
    db.execute("update public.job_artifacts set expires_at=now()-interval '1 hour'")
    assert db.claim_list("claim_job_cleanup") == []
    assert db.scalar("select count(*) from public.job_artifacts where state='retained'") == 2
    assert db.scalar("select count(*) from public.job_artifacts where state='deleting'") == 0


def test_cleanup_reclaims_failed_deletion_without_resurrecting_paths(db):
    owner = db.user()
    job, _ = db.model_job(owner)
    running = db.rpc("claim_background_job", job["id"])
    payload = db.outputs(running)
    db.rpc("fail_background_job", job["id"], running["lease_token"], "dependency_unavailable", True)
    db.execute("update public.background_jobs set available_at=now()-interval '1 second' where id=%s", (job["id"],))
    next_attempt = db.rpc("claim_background_job", job["id"])
    assert next_attempt["lease_token"] != running["lease_token"]
    db.execute("update public.job_artifacts set expires_at=now()-interval '1 hour'")
    first = db.claim_list("claim_job_cleanup", 1)[0]
    assert first["state"] == "deleting" and first["lease_token"] == running["lease_token"]
    assert not db.rpc("register_job_artifact", job["id"], next_attempt["lease_token"], payload["glb_path"])
    assert db.rpc("finish_model_job", job["id"], running["lease_token"], payload) is None
    assert all(artifact["id"] != first["id"] for artifact in db.claim_list("claim_job_cleanup"))
    db.execute("update public.job_artifacts set cleanup_expires_at=now()-interval '1 second' where id=%s", (first["id"],))
    reclaimed = db.claim_list("claim_job_cleanup", 1)[0]
    assert reclaimed["id"] == first["id"]
    assert db.rpc("ack_job_cleanup", first["id"])
    assert db.rpc("ack_job_cleanup", first["id"])
    assert not db.rpc("ack_job_cleanup", str(uuid4()))


def test_cleanup_and_completion_serialize_on_the_same_job_lock(db):
    owner = db.user()
    job, _ = db.model_job(owner)
    running = db.rpc("claim_background_job", job["id"])
    db.outputs(running)
    db.rpc("cancel_background_job", job["id"], role="authenticated", owner=owner)
    db.execute("update public.job_artifacts set expires_at=now()-interval '1 hour'")
    with db.connection() as held:
        held.execute("select id from public.background_jobs where id=%s for update", (job["id"],))
        assert db.claim_list("claim_job_cleanup") == []
    assert len(db.claim_list("claim_job_cleanup")) == 2


def test_account_cascade_keeps_pending_artifact_inventory_for_cleanup(db):
    owner = db.user()
    job, _ = db.model_job(owner)
    running = db.rpc("claim_background_job", job["id"])
    payload = db.outputs(running)
    db.execute("delete from auth.users where id=%s", (owner,))
    assert db.row(job["id"]) is None
    artifacts = db.execute("select job_id,owner_id,path from public.job_artifacts")
    assert len(artifacts) == 2 and all(row[0] is None and str(row[1]) == owner for row in artifacts)
    assert db.claim_list("claim_job_cleanup") == []
    db.execute("update public.job_artifacts set expires_at=now()-interval '1 hour'")
    claimed = db.claim_list("claim_job_cleanup")
    assert {artifact["path"] for artifact in claimed} == {payload["glb_path"], payload["thumbnail_path"]}


def test_deleting_a_model_preserves_job_and_notification_history(db):
    owner = db.user()
    job, _ = db.model_job(owner)
    running = db.rpc("claim_background_job", job["id"])
    finished = db.rpc("finish_model_job", job["id"], running["lease_token"], db.outputs(running))
    assert db.rpc("deliver_job_notification", job["id"])
    db.execute("delete from public.models where id=%s", (finished["model_id"],))
    assert db.row(job["id"])["version_id"] == finished["version_id"]
    assert db.scalar("select count(*) from public.notifications") == 1
    assert db.scalar("select count(*) from public.maintenance_jobs where kind='storage'") == 1
    assert db.claim_list("claim_job_cleanup") == []


def test_alias_request_keys_are_bound_and_rate_limited_without_new_jobs(db):
    owner = db.user()
    job, _ = db.model_job(owner)
    for _ in range(19):
        duplicate = db.rpc("enqueue_model_job", job["reservation_id"], str(uuid4()), DETAILS, role="authenticated", owner=owner)
        assert duplicate["id"] == job["id"] and duplicate["request_key"] == job["request_key"]
    with machine_error("quota_exceeded"):
        db.rpc("enqueue_model_job", job["reservation_id"], str(uuid4()), DETAILS, role="authenticated", owner=owner)
    assert db.rpc("enqueue_model_job", job["reservation_id"], job["request_key"], DETAILS, role="authenticated", owner=owner) == job
    assert db.scalar("select count(*) from public.background_job_requests") == 20
    assert db.scalar("select count(*) from public.background_jobs") == 1
    assert db.scalar("select count(*) from public.job_outbox") == 1


@pytest.mark.parametrize("fmt", ["STEP", "STP"])
def test_supported_format_and_normalized_defaults_are_part_of_request_identity(db, fmt):
    owner = db.user()
    reservation, _ = db.reservation(owner, fmt=fmt)
    key = str(uuid4())
    first = db.rpc("enqueue_model_job", reservation, key, {"title": "  Gear  "}, role="authenticated", owner=owner)
    canonical = {"title": "Gear", "description": "", "tags": [], "visibility": "private"}
    assert first["input"]["details"] == canonical
    assert db.rpc("enqueue_model_job", reservation, key, canonical, role="authenticated", owner=owner) == first


def test_private_unlisted_and_blocked_download_enqueue_rules(db):
    owner, requester = db.user(), db.user()
    model, version = db.model(owner, visibility="private")
    with machine_error("permission_revoked"):
        db.download(requester, model)
    assert db.download(owner, model)["version_id"] == version
    db.execute("update public.models set visibility='unlisted' where id=%s", (model,))
    assert db.download(requester, model)["version_id"] == version
    db.execute("insert into public.blocks(blocker_id,blocked_id) values (%s,%s)", (owner, requester))
    with machine_error("permission_revoked"):
        db.download(requester, model)


def test_concurrent_revision_completion_has_only_one_commit(db):
    owner = db.user()
    model, _ = db.model(owner)
    revision = {"modelId": model, "expected": 1, "label": "V2", "notes": ""}
    running = [db.rpc("claim_background_job", db.model_job(owner, revision=revision)[0]["id"]) for _ in range(2)]
    payloads = [db.outputs(job) for job in running]

    def finish(index):
        try:
            return db.rpc("finish_model_job", running[index]["id"], running[index]["lease_token"], payloads[index])
        except psycopg.Error as error:
            assert error.sqlstate == "P0001" and error.diag.message_primary == "revision_conflict"
            return None

    results = parallel_calls(finish, 2)
    assert sum(result is not None for result in results) == 1
    assert db.scalar("select count(*) from public.model_versions") == 2
    assert db.scalar("select count(*) from public.upload_reservations where finalized") == 1
    assert db.scalar("select count(*) from public.job_outbox where event='notify'") == 1


def test_retry_delay_cannot_cross_absolute_job_deadline(db):
    owner = db.user()
    job, _ = db.model_job(owner)
    running = db.rpc("claim_background_job", job["id"])
    db.execute("update public.background_jobs set created_at=now()-interval '24 hours'+interval '5 seconds' where id=%s", (job["id"],))
    failed = db.rpc("fail_background_job", job["id"], running["lease_token"], "dependency_unavailable", True)
    assert failed["status"] == "failed" and failed["attempts"] == 1
    assert db.scalar("select count(*) from public.job_outbox where event='execute'") == 1


def test_temp_schema_shadowing_cannot_redirect_definer_queries(db):
    owner = db.user()
    reservation, _ = db.reservation(owner)
    with db.connection("authenticated", owner) as conn:
        conn.execute("create temporary table profiles (id uuid, deletion_requested_at timestamptz)")
        conn.execute("create temporary table background_jobs (id uuid)")
        conn.execute("set local search_path = pg_temp")
        job = conn.execute("select public.enqueue_model_job(%s,%s,%s)", (reservation, str(uuid4()), Jsonb(DETAILS))).fetchone()[0]
        assert job["owner_id"] == owner
    assert db.scalar("select count(*) from public.background_jobs") == 1


def test_single_original_download_reuses_only_the_pinned_original(db):
    owner = db.user()
    model, version = db.model(owner)
    job = db.download(owner, model, version, "original")
    running = db.rpc("claim_background_job", job["id"])
    result = {"path": f"{owner}/{model}/sources/0.step", "filename": "gear.step", "archive": False}
    finished = db.rpc("finish_download_job", job["id"], running["lease_token"], result)
    assert finished["result"] == result and finished["version_id"] == version
    assert db.scalar("select count(*) from public.job_artifacts") == 0

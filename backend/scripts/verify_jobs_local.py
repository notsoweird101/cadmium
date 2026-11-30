"""Reproducible local-only runner: a NEW packaged PostgreSQL cluster, never Docker.

Run from backend with locked dev dependency pgserver==0.1.4; see INTEGRATION.md.
The shared RabbitMQ fixture is required and is NEVER started/stopped by this script.
"""

import argparse
import os
from pathlib import Path
import re
import socket
import subprocess
import sys
import tempfile

BACKEND = Path(__file__).resolve().parents[1]
DATABASE = "cadmium_jobs_test_integration"


def local_redis_url(value):
    """Accept only literal loopback Redis, an explicit port and numeric DB; no auth/options."""
    match = re.fullmatch(r"redis://(?:127\.0\.0\.1|\[::1\]):([1-9][0-9]{0,4})/(?:0|[1-9][0-9]*)", value)
    if match is None or int(match[1]) > 65535:
        raise ValueError("Use redis://127.0.0.1:<port>/<db> or redis://[::1]:<port>/<db>; no credentials or URL options")
    return value


def checked(command, env, *, timeout=30):
    result = subprocess.run(command, env=env, cwd=env["HOME"], stdin=subprocess.DEVNULL,
                            capture_output=True, timeout=timeout, close_fds=True)
    if result.returncode:
        raise RuntimeError(Path(command[0]).name + " failed; raw output suppressed")
    return result.stdout.decode("utf-8", errors="replace").strip()


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--temporary-database", action="store_true", required=True,
                        help="Explicit permission to initialize and destroy a new private local PostgreSQL cluster")
    scope = parser.add_mutually_exclusive_group()
    scope.add_argument("--database-tests", action="store_true", help="Also run the unchanged SQL9 database tests")
    scope.add_argument("--all-tests", action="store_true", help="Run the complete Python suite exactly once in the fresh cluster")
    parser.add_argument("--case", help="Optional pytest -k expression, for one reproducible scenario")
    args = parser.parse_args()
    if args.all_tests and args.case is not None:
        parser.error("--all-tests cannot be filtered with --case")
    # Only explicit test service opt-ins are read; never adopt an inherited database URL.
    broker = os.environ.get("CADMIUM_TEST_BROKER_URL")
    redis = os.environ.get("CADMIUM_TEST_REDIS_URL")
    if not broker:
        parser.error("Set CADMIUM_TEST_BROKER_URL to the explicitly approved local RabbitMQ fixture")
    try:
        if redis is not None:
            redis = local_redis_url(redis)
    except ValueError as error:
        parser.error(str(error))
    if os.geteuid() == 0:
        parser.error("Run this temporary native PostgreSQL runner as a non-root user, including in CI")
    sys.path[:0] = [str(BACKEND / "tests"), str(BACKEND)]
    with tempfile.TemporaryDirectory(prefix="cadmium-jobs-pg-", dir="/tmp") as temporary:
        root = Path(temporary).resolve()
        home, scratch, data = root / "home", root / "tmp", root / "pgdata"
        home.mkdir(mode=0o700)
        scratch.mkdir(mode=0o700)
        env = {"PATH": "/usr/local/bin:/opt/homebrew/bin:/usr/bin:/bin", "HOME": str(home), "TMPDIR": str(scratch),
               "LANG": "C", "LC_ALL": "C", "TZ": "UTC", "PYTHONNOUSERSITE": "1", "PYTHONDONTWRITEBYTECODE": "1",
               "PYTEST_DISABLE_PLUGIN_AUTOLOAD": "1", "NO_COLOR": "1"}
        os.environ.clear()  # No inherited application/PG/service/proxy/credential configuration reaches libraries.
        os.environ.update(env)
        import psycopg
        from psycopg import sql
        from pgserver._commands import POSTGRES_BIN_PATH
        from test_jobs_database import local_connection_options
        from fixtures.jobs_integration_support import local_broker_url
        broker = local_broker_url(broker)
        binaries = Path(POSTGRES_BIN_PATH)
        version = checked([str(binaries / "postgres"), "--version"], env)
        assert version.startswith("postgres (PostgreSQL) ")
        print("Local packaged " + version + "; real RabbitMQ/Celery; SQL-backed HTTP EMULATION", flush=True)
        with socket.socket(socket.AF_INET, socket.SOCK_STREAM) as reservation:
            reservation.bind(("127.0.0.1", 0))
            port = reservation.getsockname()[1]
        # There is a normal free-port race: startup fails closed instead of connecting to a different service.
        checked([str(binaries / "initdb"), "-D", str(data), "-U", "postgres", "--auth-host=trust",
                 "--auth-local=trust", "--encoding=UTF8", "--no-instructions"], env)
        started = False
        try:
            checked([str(binaries / "pg_ctl"), "-D", str(data), "-l", str(root / "postgres.log"), "-w", "-t", "20",
                     "-o", f"-h 127.0.0.1 -p {port} -k {root}", "start"], env)
            started = True
            pid_lines = (data / "postmaster.pid").read_text().splitlines()
            assert Path(pid_lines[1]).resolve() == data and int(pid_lines[3]) == port
            url = f"postgresql://postgres@127.0.0.1:{port}/{DATABASE}"
            options = local_connection_options(url)
            # Bootstrap administration is ONLY on the just-created, PID/path/port-checked cluster.
            with psycopg.connect(**{**options, "dbname": "postgres"}, autocommit=True) as controller:
                assert Path(controller.execute("show data_directory").fetchone()[0]).resolve() == data
                assert controller.execute("show listen_addresses").fetchone()[0] == "127.0.0.1"
                assert not controller.execute("select 1 from pg_database where datname=%s", (DATABASE,)).fetchone()
                controller.execute(sql.SQL("create database {}").format(sql.Identifier(DATABASE)))
            child_env = {**env, "CADMIUM_TEST_DATABASE_URL": url, "CADMIUM_TEST_BROKER_URL": broker}
            if redis is not None:
                child_env["CADMIUM_TEST_REDIS_URL"] = redis
            targets = ["tests"] if args.all_tests else (
                (["tests/test_jobs_database.py"] if args.database_tests else []) + ["tests/test_jobs_integration.py"]
            )
            command = [sys.executable, "-m", "pytest", "-q", "-ra", "--tb=short", *targets]
            if args.case:
                command += ["-k", args.case]
            result = subprocess.run(command, cwd=BACKEND, env=child_env, stdin=subprocess.DEVNULL,
                                    timeout=300, close_fds=True)
            code = result.returncode
        finally:
            # Only this fresh data directory. Never call broker stop, wildcard pkill or a global service command.
            if started or (data / "postmaster.pid").exists():
                checked([str(binaries / "pg_ctl"), "-D", str(data), "-w", "-t", "20", "-m", "fast", "stop"], env)
                assert not (data / "postmaster.pid").exists(), "Owned PostgreSQL did not stop"
    print("Cleanup: owned PostgreSQL stopped and temporary cluster removed; shared RabbitMQ untouched.", flush=True)
    return code


if __name__ == "__main__":
    try:
        raise SystemExit(main())
    except (RuntimeError, subprocess.TimeoutExpired) as error:
        raise SystemExit("Local runner failed: " + type(error).__name__ + "; raw configuration/output suppressed") from None

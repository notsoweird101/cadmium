"""Linux namespace/isolation preflight, not a broker, cloud, or geometry health check."""

import asyncio
import json
import os
from pathlib import Path
import re
import stat
import subprocess
import sys
import tempfile
from urllib.parse import unquote, urlsplit

BACKEND = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(BACKEND))
from cadmium_api import job_conversion as conversion

NAMESPACES = ("user", "pid", "net", "ipc", "uts", "cgroup", "mnt")


class PreflightFailure(Exception):
    def __init__(self, code):
        self.code = code
        super().__init__(code)


def require(condition, code):
    if not condition:
        raise PreflightFailure(code)


def version(command):
    # Only trusted executable version probes; no inherited credentials or raw output.
    result = subprocess.run(command, env=conversion.CHILD_ENV, stdin=subprocess.DEVNULL,
                            capture_output=True, timeout=5, close_fds=True, check=False)
    require(result.returncode == 0 and len(result.stdout) <= 256 and not result.stderr, "RUNTIME_VERSION_FAILED")
    return result.stdout.decode("ascii").strip()


def runtime_configuration():
    from cadmium_api.broker import create_celery
    from cadmium_api.config import Settings

    settings = Settings.from_env()
    require(settings.jobs_enabled and settings.configured and settings.supabase_service_role_key, "JOBS_NOT_CONFIGURED")
    require(urlsplit(settings.supabase_url).scheme == "https", "HTTPS_SUPABASE_REQUIRED")
    require(os.geteuid() == 10001 and os.getegid() == 10001, "WORKER_ID_REQUIRED")
    status = dict(line.split(":", 1) for line in Path("/proc/self/status").read_text().splitlines() if ":" in line)
    require(status.get("NoNewPrivs", "").strip() == "1" and int(status.get("CapEff", "1"), 16) == 0, "WORKER_HARDENING_REQUIRED")
    mounts = [line.split() for line in Path("/proc/self/mountinfo").read_text().splitlines()]
    require(any(row[4] == "/" and "ro" in row[5].split(",") for row in mounts), "READ_ONLY_ROOT_REQUIRED")
    broker = urlsplit(os.environ.get("CADMIUM_BROKER_URL", ""))
    require(broker.username and unquote(broker.username) != "guest" and broker.password
            and broker.path.startswith("/") and unquote(broker.path[1:]) not in {"", "/"}, "DEDICATED_BROKER_REQUIRED")
    # The factory validates AMQP(S), namespace and TLS policy, but does not connect.
    app = create_celery()
    app.close()


async def probe():
    require(sys.platform == "linux", "LINUX_REQUIRED")
    require(os.geteuid() != 0, "NON_ROOT_REQUIRED")
    bwrap = conversion._executable(Path("/usr/bin/bwrap"))
    require(not bwrap.stat().st_mode & (stat.S_ISUID | stat.S_ISGID), "NON_SETUID_BWRAP_REQUIRED")
    found = re.fullmatch(r"bubblewrap (\d+)\.(\d+)\.(\d+)", version([str(bwrap), "--version"]))
    require(found is not None and tuple(map(int, found.groups())) >= (0, 8, 0), "BWRAP_0_8_REQUIRED")
    parent_namespaces = {name: os.readlink(f"/proc/self/ns/{name}") for name in NAMESPACES}
    # Scratch is always private and short-lived; no model, secret, or user file is read.
    with tempfile.TemporaryDirectory(prefix="cadmium-sandbox-check-", dir="/tmp") as temporary:
        root = Path(temporary).resolve()
        work = root / "work"
        work.mkdir(mode=0o700)
        outside = root / "outside-sentinel"
        outside.write_text("public sandbox sentinel, not a secret", encoding="utf-8")
        (work / "manifest.json").write_text("{}", encoding="utf-8")
        (work / "source-0.step").write_text("public preflight sentinel; not CAD", encoding="utf-8")
        converter, node, _ = conversion._settings(work)
        require(re.fullmatch(r"v24\.\d+\.\d+", version([str(node), "--version"])), "NODE_24_REQUIRED")
        command = conversion._sandbox_command(converter, node, work, [{"file": "source-0.step"}])
        script_at = command.index(conversion.NODE_FLAGS[0]) + len(conversion.NODE_FLAGS)
        program = r"""
const fs = require('node:fs');
const assert = require('node:assert/strict');
const deny = (operation) => {
  try { operation(); } catch (error) {
    if (['EPERM', 'EACCES', 'ENOENT', 'EROFS'].includes(error.code)) return;
    throw error;
  }
  throw Error('isolation probe allowed a forbidden operation');
};
const hostNamespaces = __NAMESPACES__;
for (const [name, host] of Object.entries(hostNamespaces)) {
  assert.notEqual(fs.readlinkSync('/proc/self/ns/' + name), host);
}
assert.deepEqual(Object.keys(process.env).sort(), __ENV_KEYS__);
assert.equal(process.getuid(), process.geteuid());
assert.equal(fs.readFileSync('/work/source-0.step', 'utf8'), 'public preflight sentinel; not CAD');
deny(() => fs.readFileSync(__OUTSIDE__));
deny(() => fs.writeFileSync(__OUTSIDE_WRITE__, 'forbidden'));
deny(() => fs.readFileSync('/etc/passwd'));
deny(() => fs.readFileSync('/app/cadmium_api/config.py'));
deny(() => fs.openSync('/work/manifest.json', 'r+'));
deny(() => fs.openSync('/work/source-0.step', 'r+'));
deny(() => fs.openSync('/converter/convert.mjs', 'r+'));
deny(() => fs.openSync('/runtime/node', 'r+'));
fs.writeFileSync('/work/private-write', 'allowed');
fs.unlinkSync('/work/private-write');
process.stdout.write('STAGE converting\nSTAGE thumbnail\n');
"""
        replacements = {
            "__NAMESPACES__": json.dumps(parent_namespaces),
            "__ENV_KEYS__": json.dumps(sorted(conversion.CHILD_ENV)),
            "__OUTSIDE__": json.dumps(str(outside)),
            "__OUTSIDE_WRITE__": json.dumps(str(root / "outside-write")),
        }
        for marker, value in replacements.items():
            program = program.replace(marker, value)
        # Reuse the production mount/namespace flags and supervised resource/group cleanup.
        # Replace only the converter CLI with this trusted, deterministic isolation probe.
        command[script_at:] = ["-e", program]
        await conversion._run(command, work, 15, None)
        require(outside.read_text() == "public sandbox sentinel, not a secret"
                and not (root / "outside-write").exists(), "SANDBOX_PROBE_FAILED")


def main():
    args = sys.argv[1:]
    if args == ["--help"]:
        print("Usage: python scripts/check_worker_sandbox.py [--runtime]")
        print("Linux/non-root only. --runtime also requires enabled HTTPS jobs and hardened UID/GID 10001 containers.")
        return
    require(args in ([], ["--runtime"]), "INVALID_ARGUMENTS")
    require(sys.platform == "linux", "LINUX_REQUIRED")
    os.umask(0o077)
    if args:
        runtime_configuration()
    asyncio.run(probe())
    print(json.dumps({"sandbox": "namespace_probe_passed", "cloudChecked": False, "geometryChecked": False}))


if __name__ == "__main__":
    try:
        main()
    except PreflightFailure as error:
        print(json.dumps({"sandbox": "not_ready", "code": error.code}), file=sys.stderr)
        sys.exit(1)
    except Exception:
        # Native/Node/OS diagnostics may contain private paths; never echo them or retry unsandboxed.
        print(json.dumps({"sandbox": "not_ready", "code": "SANDBOX_PREFLIGHT_FAILED"}), file=sys.stderr)
        sys.exit(1)

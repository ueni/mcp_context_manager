#!/usr/bin/env python3
"""External standalone Linux release updater."""
import argparse
from contextlib import contextmanager
import fcntl
import hashlib
import http.client
import json
import os
from pathlib import Path
import re
import signal
import subprocess
import tempfile
import time
import urllib.request
from urllib.parse import urljoin, urlsplit

REPO = "https://github.com/ueni/mcp_context_manager"
IDENTITY = REPO + "/.github/workflows/release.yml@refs/heads/main"
ISSUER = "https://token.actions.githubusercontent.com"
STATUS = "context_update.status.v1.json"
REQUEST = "context_update.request"
MODE = "context_update.mode"
NAME = "mcp-context-manager"
TOOL = "mcp_context_update.py"
VERSION = re.compile(r"(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)")
LIMIT = 256 * 1024 * 1024
HEALTH_TIMEOUT = 180
HOSTS = {"github.com", "release-assets.githubusercontent.com", "objects.githubusercontent.com"}


def version(value):
    if len(value) > 32 or not VERSION.fullmatch(value):
        raise ValueError("invalid version")
    parts = tuple(map(int, value.split(".")))
    if any(part > 2**64 - 1 for part in parts):
        raise ValueError("invalid version")
    return parts


def binary_version(path):
    output = subprocess.check_output([path, "--version"], text=True, timeout=15)
    fields = output.strip().split()
    if len(fields) != 2 or fields[0] != NAME:
        raise ValueError("unexpected version output")
    value = fields[1]
    version(value)
    return value


class NoRedirect(urllib.request.HTTPRedirectHandler):
    def redirect_request(self, req, fp, code, msg, headers, newurl):
        raise ValueError("unexpected health redirect")


class Redirect(urllib.request.HTTPRedirectHandler):
    # Return redirect responses to the bounded loop without reading their bodies.
    def http_error_302(self, req, fp, code, msg, headers):
        return fp

    http_error_301 = http_error_303 = http_error_307 = http_error_308 = http_error_302


def validate_release_url(value):
    url = urlsplit(value)
    if (url.scheme != "https" or url.hostname not in HOSTS or
            url.port not in (None, 443) or url.username or url.password):
        raise ValueError("foreign redirect")


def open_release(url):
    opener = urllib.request.build_opener(Redirect())
    for _ in range(6):
        validate_release_url(url)
        response = opener.open(url, timeout=15)
        if response.status not in (301, 302, 303, 307, 308):
            return response
        with response:
            location = response.headers.get("Location")
            if not location:
                raise ValueError("missing redirect location")
            url = urljoin(url, location)
    raise ValueError("too many release redirects")


@contextmanager
def time_limit(seconds):
    def expired(_signal, _frame):
        raise TimeoutError("release operation timed out")

    previous = signal.signal(signal.SIGALRM, expired)
    signal.setitimer(signal.ITIMER_REAL, seconds)
    try:
        yield
    finally:
        signal.setitimer(signal.ITIMER_REAL, 0)
        signal.signal(signal.SIGALRM, previous)


def latest():
    with time_limit(30), open_release(REPO + "/releases/latest") as response:
        prefix = REPO + "/releases/tag/v"
        if not response.url.startswith(prefix):
            raise ValueError("invalid release redirect")
        value = response.url[len(prefix):]
        version(value)
        return value


def copy_bounded(source, target, limit):
    total = 0
    with source, target.open("wb") as output:
        read = getattr(source, "read1", source.read)
        while chunk := read(65536):
            total += len(chunk)
            if total > limit:
                raise ValueError("release file exceeds limits")
            output.write(chunk)


def fetch(args, release, name, target, limit):
    with time_limit(180):
        source = ((args.release_dir / name).open("rb") if args.release_dir else
                  open_release(f"{REPO}/releases/download/v{release}/{name}"))
        copy_bounded(source, target, limit)


def local_latest(args):
    pattern = re.compile(rf"{NAME}-(.+)-linux-x86_64-{args.flavor}")
    versions = [match[1] for path in args.release_dir.iterdir()
                if (match := pattern.fullmatch(path.name))]
    if len(versions) != 1:
        raise ValueError("expected one local release")
    version(versions[0])
    return versions[0]


def atomic_write(path, data):
    with tempfile.NamedTemporaryFile(dir=path.parent, delete=False) as out:
        temporary = Path(out.name)
        out.write(data)
    try:
        temporary.replace(path)
    finally:
        temporary.unlink(missing_ok=True)


def systemctl(*args):
    subprocess.run(["systemctl", "--user", *args], check=True, timeout=60)


def health(args, expected):
    deadline = time.monotonic() + HEALTH_TIMEOUT
    headers = {}
    if token := os.environ.get("MCP_HTTP_BEARER_TOKEN"):
        headers["Authorization"] = "Bearer " + token
    try:
        with time_limit(HEALTH_TIMEOUT):
            while time.monotonic() < deadline:
                try:
                    request = urllib.request.Request(args.health_url, headers=headers)
                    with urllib.request.build_opener(urllib.request.ProxyHandler({}), NoRedirect()).open(request, timeout=2) as response:
                        data = json.loads(response.read(8192))
                        if isinstance(data, dict) and data.get("version") == expected and data.get("status") == "ok":
                            return True
                except (OSError, ValueError, http.client.HTTPException):
                    pass
                time.sleep(min(1, max(0, deadline - time.monotonic())))
    except TimeoutError:
        pass
    return False


def verify(stage, names):
    subprocess.run(["cosign", "verify-blob", "--bundle", str(stage / "SHA256SUMS.sigstore.json"),
                    "--certificate-identity", IDENTITY, "--certificate-oidc-issuer", ISSUER,
                    str(stage / "SHA256SUMS")], check=True, timeout=60)
    sums = {}
    for line in (stage / "SHA256SUMS").read_text().splitlines():
        digest, name = line.split(maxsplit=1)
        if name in sums:
            raise ValueError("duplicate checksum")
        sums[name] = digest
    for name in names:
        with (stage / name).open("rb") as source:
            if hashlib.file_digest(source, "sha256").hexdigest() != sums.get(name):
                raise ValueError("checksum mismatch")


def run(args):
    installed = release = None
    mode = "auto" if (args.state_dir / MODE).exists() and (
        args.state_dir / MODE).read_text() == "auto" else "manual"

    def report(state, reason):
        atomic_write(args.state_dir / STATUS, json.dumps({
            "installed": installed, "latest": release, "time": int(time.time()),
            "state": state, "mode": mode, "reason": reason,
        }).encode())

    reason = "check_failed"
    try:
        installed = binary_version(args.bin_dir / NAME)
        release = local_latest(args) if args.release_dir else latest()
        if version(release) <= version(installed):
            report("current", "none")
            return
        major = version(release)[0] > version(installed)[0]
        if args.command == "check" or (major and not args.major):
            report("available", "major" if major else "none")
            return
        link_path = args.bin_dir / NAME
        target = args.bin_dir / f"{NAME}-{release}"
        if (not link_path.is_symlink() or link_path.resolve() == target or
                Path(os.path.abspath(args.bin_dir / link_path.readlink())) == target):
            raise ValueError("expected versioned symlink installation")
        report("updating", "none")
        (args.state_dir / REQUEST).unlink(missing_ok=True)
        reason = "verification_failed"
        with tempfile.TemporaryDirectory(dir=args.bin_dir) as folder:
            stage = Path(folder)
            binary = f"{NAME}-{release}-linux-x86_64-{args.flavor}"
            for name, limit in [("SHA256SUMS", 65536), ("SHA256SUMS.sigstore.json", 1048576),
                                (binary, LIMIT), (TOOL, 1048576)]:
                fetch(args, release, name, stage / name, limit)
            verify(stage, [binary, TOOL])
            (stage / binary).chmod(0o755)
            if binary_version(stage / binary) != release:
                raise ValueError("wrong binary version")
            reason = "replacement_failed"
            (stage / binary).replace(target)
            link = stage / NAME
            link.symlink_to(f"{NAME}-{release}")
            link.replace(args.bin_dir / NAME)
            installed = release
            reason = "restart_failed"
            systemctl("restart", args.service)
            reason = "unhealthy"
            if not health(args, release):
                raise RuntimeError("new version did not become healthy")
            reason = "replacement_failed"
            (stage / TOOL).chmod(0o755)
            (stage / TOOL).replace(args.bin_dir / TOOL)
        report("updated", "none")
    except (OSError, ValueError, RuntimeError, http.client.HTTPException, subprocess.SubprocessError) as error:
        report("failed", reason)
        raise RuntimeError(reason) from error
    finally:
        if args.command == "apply":
            (args.state_dir / REQUEST).unlink(missing_ok=True)


def unit_quote(value):
    return '"' + str(value).replace("\\", "\\\\").replace('"', '\\"').replace('%', '%%').replace('$', '$$') + '"'


def configure(args):
    units = Path(os.environ.get("XDG_CONFIG_HOME", Path.home() / ".config")) / "systemd/user"
    prefix = args.service.removesuffix(".service") + "-update"
    timer, path = prefix + ".timer", prefix + ".path"
    apply, check = prefix + ".service", prefix + "-check.service"
    if args.command == "remove":
        systemctl("disable", "--now", timer, path)
        systemctl("stop", apply, check)
        for name in (timer, path, apply, check):
            (units / name).unlink(missing_ok=True)
        (args.state_dir / MODE).unlink(missing_ok=True)
        (args.state_dir / STATUS).unlink(missing_ok=True)
        (args.state_dir / REQUEST).unlink(missing_ok=True)
        systemctl("daemon-reload")
        return
    units.mkdir(parents=True, exist_ok=True)
    command = ["python3", args.bin_dir / TOOL, "--bin-dir", args.bin_dir,
               "--state-dir", args.state_dir, "--service", args.service,
               "--health-url", args.health_url, "--flavor", args.flavor]
    for name, action in [(apply, "apply"), (check, "check")]:
        (units / name).write_text("[Service]\nType=oneshot\nTimeoutStartSec=25min\nExecStart=" +
                                  " ".join(map(unit_quote, [*command, action])) + "\n")
    (units / timer).write_text("[Timer]\nOnCalendar=daily\nRandomizedDelaySec=1h\nPersistent=true\nUnit=" +
                               (apply if args.auto else check) + "\n[Install]\nWantedBy=timers.target\n")
    (units / path).write_text("[Path]\nPathExists=" + str(args.state_dir / REQUEST).replace("%", "%%") +
                              "\nUnit=" + apply + "\n[Install]\nWantedBy=default.target\n")
    systemctl("daemon-reload")
    systemctl("enable", "--now", timer, path)
    systemctl("restart", timer, path)
    atomic_write(args.state_dir / MODE, b"auto" if args.auto else b"manual")
    args.command = "check"
    run(args)


def parser():
    p = argparse.ArgumentParser(description=__doc__)
    p.add_argument("--bin-dir", type=Path, default=Path.home() / ".local/bin")
    p.add_argument("--state-dir", type=Path, default=Path.home() / ".local/state/mcp-context-manager")
    p.add_argument("--service", default=NAME + ".service")
    p.add_argument("--health-url", default="http://127.0.0.1:8000/healthz")
    p.add_argument("--flavor", choices=("glibc", "musl"), default="glibc")
    commands = p.add_subparsers(dest="command", required=True)
    commands.add_parser("check")
    apply = commands.add_parser("apply")
    apply.add_argument("--release-dir", type=Path)
    apply.add_argument("--major", action="store_true")
    commands.add_parser("install").add_argument("--auto", action="store_true")
    commands.add_parser("remove")
    p.set_defaults(release_dir=None, major=False)
    return p


def main():
    args = parser().parse_args()
    args.bin_dir = args.bin_dir.resolve()
    args.state_dir = args.state_dir.resolve()
    if any(ord(char) < 32 or ord(char) == 127
           for value in (str(args.bin_dir), str(args.state_dir), args.health_url)
           for char in value):
        raise SystemExit("invalid control character in option")
    if not re.fullmatch(r"[a-zA-Z0-9_][a-zA-Z0-9_.-]*\.service", args.service):
        raise SystemExit("invalid service name")
    if args.command != "remove":
        args.state_dir.mkdir(parents=True, exist_ok=True)
    if args.command == "remove" and not args.bin_dir.exists():
        configure(args)
        return
    with (args.bin_dir / "context_update.lock").open("a") as lock:
        fcntl.flock(lock, fcntl.LOCK_EX)
        if args.command in ("install", "remove"):
            configure(args)
        else:
            run(args)


if __name__ == "__main__":
    main()

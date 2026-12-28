import hashlib
import http.server
import json
import os
import shlex
import shutil
import subprocess
import time
from pathlib import Path
import sys
import tempfile
import threading
import unittest
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "scripts"))
import mcp_context_update as updater


class UpdateTests(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.addCleanup(self.temp.cleanup)
        self.root = Path(self.temp.name)
        self.bin = self.root / "bin"
        self.state = self.root / "state"
        self.release = self.root / "release"
        for directory in (self.bin, self.state, self.release):
            directory.mkdir()
        self.binary(self.bin / "mcp-context-manager-2.0.0", "2.0.0")
        (self.bin / updater.NAME).symlink_to("mcp-context-manager-2.0.0")
        (self.bin / updater.TOOL).write_text("old tool")
        self.cosign = self.bin / "cosign"
        self.cosign.write_text("#!/bin/sh\nprintf '%s\\n' \"$@\" > \"$COSIGN_LOG\"\nexit ${COSIGN_FAIL:-0}\n")
        self.cosign.chmod(0o755)
        self.env = patch.dict(os.environ, {"PATH": str(self.bin) + ":" + os.environ["PATH"],
                                          "COSIGN_LOG": str(self.root / "cosign.log"),
                                          "XDG_CONFIG_HOME": str(self.root / "config")})
        self.env.start()
        self.addCleanup(self.env.stop)
        self.systemctl = patch.object(updater, "systemctl")
        self.systemctl.start()
        self.addCleanup(self.systemctl.stop)
        self.make_release("2.1.0")
        test = self

        class Handler(http.server.SimpleHTTPRequestHandler):
            def __init__(self, *args, **kwargs):
                super().__init__(*args, directory=test.release, **kwargs)

            def do_GET(self):
                if self.path == "/releases/latest":
                    self.send_response(302)
                    self.send_header("Location", "/releases/tag/v" + test.release_version)
                    if test.oversized_redirect:
                        self.send_header("Content-Length", str(updater.LIMIT + 1))
                    self.end_headers()
                    if test.oversized_redirect:
                        # The peer advertises a huge redirect body and closes
                        # before sending it. Following the redirect must not
                        # attempt to read the body.
                        self.wfile.write(b"x" * 65536)
                elif self.path.startswith("/releases/tag/"):
                    self.send_response(200)
                    self.end_headers()
                elif self.path == "/healthz":
                    test.health_authorization = self.headers.get("Authorization")
                    self.send_response(200)
                    self.end_headers()
                    self.wfile.write(json.dumps({"status": "ok", "version": test.healthy_version}).encode())
                elif self.path.startswith("/releases/download/"):
                    if test.foreign_redirect:
                        self.send_response(302)
                        self.send_header("Location", "https://evil.example/binary")
                        self.end_headers()
                    else:
                        self.path = "/" + self.path.rsplit("/", 1)[-1]
                        super().do_GET()
                elif self.path.startswith("http://"):
                    test.proxy_requests.append(self.headers.get("Authorization"))
                    self.send_error(502)
                else:
                    self.send_error(404)

            def log_message(self, *_):
                pass

        self.foreign_redirect = False
        self.oversized_redirect = False
        self.health_authorization = None
        self.proxy_requests = []
        self.healthy_version = "2.1.0"
        self.server = http.server.ThreadingHTTPServer(("127.0.0.1", 0), Handler)
        self.thread = threading.Thread(target=self.server.serve_forever)
        self.thread.start()
        self.addCleanup(self.server.server_close)
        self.addCleanup(self.thread.join)
        self.addCleanup(self.server.shutdown)
        self.base = f"http://127.0.0.1:{self.server.server_port}"

        validate = updater.validate_release_url

        def validate_release_url(url):
            if not url.startswith(test.base + "/"):
                validate(url)

        for context in (patch.object(updater, "REPO", self.base),
                        patch.object(updater, "validate_release_url", side_effect=validate_release_url),
                        patch.object(updater, "HEALTH_TIMEOUT", 5)):
            context.start()
            self.addCleanup(context.stop)

    def binary(self, path, version):
        path.write_text(f"#!/bin/sh\necho 'mcp-context-manager {version}'\n")
        path.chmod(0o755)

    def make_release(self, version, reported=None):
        self.release_version = version
        self.healthy_version = version
        for path in self.release.iterdir():
            path.unlink()
        self.asset = f"mcp-context-manager-{version}-linux-x86_64-glibc"
        self.binary(self.release / self.asset, reported or version)
        (self.release / updater.TOOL).write_text("new tool")
        (self.release / "SHA256SUMS.sigstore.json").write_text("{}")
        (self.release / "SHA256SUMS").write_text("".join(
            hashlib.sha256((self.release / name).read_bytes()).hexdigest() + "  " + name + "\n"
            for name in (self.asset, updater.TOOL)))

    def args(self, command="apply", *extra):
        return updater.parser().parse_args(["--bin-dir", str(self.bin), "--state-dir",
                                            str(self.state), "--health-url", self.base + "/healthz", command, *extra])

    def apply(self, *extra):
        updater.run(self.args("apply", *extra))

    def status(self):
        return json.loads((self.state / updater.STATUS).read_text())

    def unchanged(self):
        self.assertEqual((self.bin / updater.NAME).readlink().name, "mcp-context-manager-2.0.0")
        self.assertEqual((self.bin / updater.TOOL).read_text(), "old tool")

    def test_local_success_and_identity(self):
        (self.state / updater.REQUEST).touch()
        self.apply("--release-dir", str(self.release))
        self.assertEqual(self.status()["state"], "updated")
        self.assertEqual((self.bin / updater.NAME).readlink().name, "mcp-context-manager-2.1.0")
        self.assertTrue((self.bin / "mcp-context-manager-2.0.0").exists())
        self.assertEqual((self.bin / updater.TOOL).read_text(), "new tool")
        self.assertFalse((self.state / updater.REQUEST).exists())
        arguments = (self.root / "cosign.log").read_text().splitlines()
        self.assertEqual(arguments[arguments.index("--certificate-identity") + 1], updater.IDENTITY)
        self.assertEqual(arguments[arguments.index("--certificate-oidc-issuer") + 1], updater.ISSUER)
        self.assertEqual(updater.IDENTITY, "https://github.com/ueni/mcp_context_manager/.github/workflows/release.yml@refs/heads/main")
        self.assertEqual(updater.ISSUER, "https://token.actions.githubusercontent.com")
        self.apply()
        self.assertEqual(self.status()["state"], "current")
        updater.systemctl.assert_called_once_with("restart", "mcp-context-manager.service")

    def test_http_success(self):
        self.apply()
        self.assertEqual(self.status()["state"], "updated")
        arguments = (self.root / "cosign.log").read_text().splitlines()
        self.assertIn(updater.IDENTITY, arguments)
        self.assertIn(updater.ISSUER, arguments)

    def test_major(self):
        self.make_release("3.0.0")
        self.apply()
        self.assertEqual(self.status()["reason"], "major")
        self.unchanged()
        self.apply("--major")
        self.assertEqual(self.status()["state"], "updated")

    def test_older(self):
        self.make_release("1.0.0")
        self.apply()
        self.assertEqual(self.status()["state"], "current")
        self.unchanged()

    def test_wrong_checksum(self):
        (self.release / self.asset).write_text("wrong")
        with self.assertRaises(RuntimeError):
            self.apply()
        self.unchanged()

    def test_wrong_tool_checksum(self):
        (self.release / updater.TOOL).write_text("wrong")
        with self.assertRaises(RuntimeError):
            self.apply()
        self.unchanged()

    def test_signature_failure(self):
        with patch.dict(os.environ, {"COSIGN_FAIL": "1"}), self.assertRaises(RuntimeError):
            self.apply()
        self.unchanged()

    def test_missing_cosign(self):
        with patch.dict(os.environ, {"PATH": str(self.root)}), self.assertRaises(RuntimeError):
            self.apply()
        self.unchanged()

    def test_foreign_redirect(self):
        self.foreign_redirect = True
        with self.assertRaises(RuntimeError):
            self.apply()
        self.unchanged()

    def test_oversized_redirect_body_is_not_read(self):
        self.oversized_redirect = True
        self.apply()
        self.assertEqual(self.status()["state"], "updated")

    def test_health_bypasses_proxy_with_bearer_token(self):
        with patch.dict(os.environ, {"http_proxy": self.base, "HTTP_PROXY": self.base,
                                     "no_proxy": "", "NO_PROXY": "",
                                     "MCP_HTTP_BEARER_TOKEN": "test-token"}):
            self.assertTrue(updater.health(self.args(), "2.1.0"))
        self.assertEqual(self.health_authorization, "Bearer test-token")
        self.assertEqual(self.proxy_requests, [])

    def test_oversized(self):
        with patch.object(updater, "LIMIT", 1), self.assertRaises(RuntimeError):
            self.apply()
        self.unchanged()

    def test_wrong_version(self):
        self.make_release("2.1.0", "2.2.0")
        with self.assertRaises(RuntimeError):
            self.apply()
        self.unchanged()

    def test_unhealthy(self):
        self.healthy_version = "2.0.0"
        with patch.object(updater, "HEALTH_TIMEOUT", 0.1), self.assertRaises(RuntimeError):
            self.apply()
        self.assertEqual(self.status()["reason"], "unhealthy")
        self.assertEqual((self.bin / updater.NAME).readlink().name, "mcp-context-manager-2.1.0")
        self.assertEqual((self.bin / updater.TOOL).read_text(), "old tool")

    def test_shared_binary_directory_serializes_different_state_directories(self):
        older = self.root / "older"
        shutil.copytree(self.release, older)
        self.make_release("2.2.0")
        second_state = self.root / "second-state"
        alias = self.root / "bin-alias"
        alias.symlink_to(self.bin, target_is_directory=True)
        driver = r"""
import sys
import time
from pathlib import Path
sys.path.insert(0, sys.argv.pop(1))
import mcp_context_update as updater
role = sys.argv.pop(1)
root = Path(sys.argv.pop(1))
updater.HEALTH_TIMEOUT = 5

def systemctl(*args):
    with (root / "restarts").open("a") as log:
        log.write(role + "\n")

updater.systemctl = systemctl
verify = updater.verify
if role == "first":
    def gated_verify(*args):
        verify(*args)
        (root / "verified").touch()
        deadline = time.monotonic() + 30
        while not (root / "proceed").exists():
            if time.monotonic() >= deadline:
                raise RuntimeError("test gate timed out")
            time.sleep(0.01)
    updater.verify = gated_verify
else:
    flock = updater.fcntl.flock
    def observed_flock(fd, operation):
        try:
            flock(fd, operation | updater.fcntl.LOCK_NB)
        except BlockingIOError:
            (root / "contended").touch()
            flock(fd, operation)
        else:
            (root / "uncontended").touch()
    updater.fcntl.flock = observed_flock
updater.main()
"""
        processes = []

        def start(role, bin_dir, state_dir, release):
            process = subprocess.Popen(
                [sys.executable, "-c", driver, str(Path(updater.__file__).parent),
                 role, str(self.root), "--bin-dir", str(bin_dir), "--state-dir",
                 str(state_dir), "--health-url", self.base + "/healthz",
                 "apply", "--release-dir", str(release)],
                stdout=subprocess.PIPE, stderr=subprocess.PIPE, text=True,
            )
            processes.append(process)
            return process

        def wait_for(process, *markers):
            deadline = time.monotonic() + 15
            while not any((self.root / marker).exists() for marker in markers):
                if process.poll() is not None:
                    self.fail(f"updater exited early: {process.communicate()}")
                self.assertLess(time.monotonic(), deadline, "updater did not reach test gate")
                time.sleep(0.01)

        try:
            first = start("first", self.bin, self.state, self.release)
            wait_for(first, "verified")
            second = start("second", alias, second_state, older)
            wait_for(second, "contended", "uncontended")
            self.assertTrue((self.root / "contended").exists(),
                            "another state directory acquired the installation lock")
            self.assertFalse((second_state / updater.STATUS).exists())
            (self.root / "proceed").touch()
            for process in processes:
                stdout, stderr = process.communicate(timeout=20)
                self.assertEqual(process.returncode, 0, stdout + stderr)
            self.assertEqual((self.bin / updater.NAME).readlink().name, "mcp-context-manager-2.2.0")
            self.assertEqual((self.root / "restarts").read_text().splitlines(), ["first"])
            second_status = json.loads((second_state / updater.STATUS).read_text())
            self.assertEqual(second_status["installed"], "2.2.0")
            self.assertEqual(second_status["state"], "current")
        finally:
            (self.root / "proceed").touch()
            for process in processes:
                if process.poll() is None:
                    process.kill()
                    process.communicate()

    def test_remove_with_or_without_program_directory(self):
        units = self.root / "config/systemd/user"
        for missing, nested in ((False, False), (True, False), (True, True)):
            with self.subTest(missing=missing, nested=nested):
                self.bin = self.root / f"bin-{missing}-{nested}"
                self.state = (self.bin if nested else self.root) / f"state-{missing}-{nested}"
                self.bin.mkdir()
                self.state.mkdir()
                with patch.object(updater, "run"):
                    updater.configure(self.args("install"))
                (self.state / updater.STATUS).touch()
                (self.state / updater.REQUEST).touch()
                if missing:
                    shutil.rmtree(self.bin)
                updater.systemctl.reset_mock()
                with patch.object(sys, "argv", [updater.TOOL, "--bin-dir", str(self.bin),
                                               "--state-dir", str(self.state), "remove"]), \
                        patch.object(updater.fcntl, "flock", wraps=updater.fcntl.flock) as lock:
                    updater.main()
                self.assertEqual(lock.call_count, 0 if missing else 1)
                self.assertEqual(self.bin.exists(), not missing)
                self.assertEqual(self.state.exists(), not (missing and nested))
                self.assertFalse(list(units.iterdir()))
                for name in (updater.MODE, updater.STATUS, updater.REQUEST):
                    self.assertFalse((self.state / name).exists())
                updater.systemctl.assert_any_call("disable", "--now", "mcp-context-manager-update.timer",
                                                  "mcp-context-manager-update.path")
                updater.systemctl.assert_any_call("stop", "mcp-context-manager-update.service",
                                                  "mcp-context-manager-update-check.service")
                updater.systemctl.assert_called_with("daemon-reload")

    def test_units_manual_auto_and_remove(self):
        units = self.root / "config/systemd/user"
        for auto in (False, True):
            with self.subTest(auto=auto):
                if auto:
                    self.make_release("2.2.0")
                updater.configure(self.args("install", *(["--auto"] if auto else [])))
                timer = (units / "mcp-context-manager-update.timer").read_text()
                expected = "mcp-context-manager-update.service" if auto else "mcp-context-manager-update-check.service"
                self.assertIn("Unit=" + expected + "\n", timer)
                self.assertIn("OnCalendar=daily", timer)
                self.assertIn("RandomizedDelaySec=", timer)
                self.assertEqual(self.status()["mode"], "auto" if auto else "manual")
                # Resolve the selected oneshot and parse its actual command, just as
                # systemd would activate it when the watched request appears.
                path_unit = (units / "mcp-context-manager-update.path").read_text()
                watched = Path(next(line.split("=", 1)[1] for line in path_unit.splitlines()
                                    if line.startswith("PathExists=")))
                self.assertEqual(watched, self.state / updater.REQUEST)
                service = next(line.split("=", 1)[1] for line in path_unit.splitlines()
                               if line.startswith("Unit="))
                exec_start = next(line.split("=", 1)[1] for line in (units / service).read_text().splitlines()
                                  if line.startswith("ExecStart="))
                command = shlex.split(exec_start)
                self.assertEqual(command[:2], ["python3", str(self.bin / updater.TOOL)])
                for fail in (True, False):
                    with self.subTest(fail=fail), patch.dict(os.environ, {"COSIGN_FAIL": str(int(fail))}):
                        watched.touch()
                        activations = 0
                        with patch.object(sys, "argv", command[1:]), \
                                patch.object(updater, "run", wraps=updater.run) as dispatched:
                            while watched.exists() and activations < 2:
                                activations += 1
                                if fail:
                                    with self.assertRaises(RuntimeError):
                                        updater.main()
                                else:
                                    updater.main()
                            self.assertEqual(activations, 1)
                            self.assertEqual([call.args[0].command for call in dispatched.call_args_list],
                                             ["apply"])
                        self.assertFalse(watched.exists())
                        self.assertEqual(self.status()["state"], "failed" if fail else "updated")
        updater.configure(self.args("remove"))
        self.assertFalse(list(units.iterdir()))
        self.assertFalse((self.state / updater.STATUS).exists())


if __name__ == "__main__":
    unittest.main()

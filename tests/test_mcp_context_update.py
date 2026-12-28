import hashlib
import http.server
import json
import os
from pathlib import Path
import sys
import tempfile
import threading
import unittest
from unittest.mock import patch
import urllib.request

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
                    self.end_headers()
                elif self.path.startswith("/releases/tag/"):
                    self.send_response(200)
                    self.end_headers()
                elif self.path == "/healthz":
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
                else:
                    self.send_error(404)

            def log_message(self, *_):
                pass

        self.foreign_redirect = False
        self.healthy_version = "2.1.0"
        self.server = http.server.ThreadingHTTPServer(("127.0.0.1", 0), Handler)
        self.thread = threading.Thread(target=self.server.serve_forever)
        self.thread.start()
        self.addCleanup(self.server.server_close)
        self.addCleanup(self.thread.join)
        self.addCleanup(self.server.shutdown)
        self.base = f"http://127.0.0.1:{self.server.server_port}"

        class TestRedirect(updater.Redirect):
            def redirect_request(self, req, fp, code, msg, headers, newurl):
                if newurl.startswith(test.base + "/"):
                    return urllib.request.HTTPRedirectHandler.redirect_request(
                        self, req, fp, code, msg, headers, newurl)
                return super().redirect_request(req, fp, code, msg, headers, newurl)

        def open_release(url):
            return urllib.request.build_opener(TestRedirect()).open(url, timeout=2)

        for context in (patch.object(updater, "REPO", self.base),
                        patch.object(updater, "open_release", side_effect=open_release),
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

    def test_units_manual_auto_and_remove(self):
        units = self.root / "config/systemd/user"
        updater.configure(self.args("install"))
        self.assertIn("Unit=mcp-context-manager-update-check.service", (units / "mcp-context-manager-update.timer").read_text())
        self.assertEqual(self.status()["mode"], "manual")
        updater.configure(self.args("install", "--auto"))
        self.assertIn("Unit=mcp-context-manager-update.service", (units / "mcp-context-manager-update.timer").read_text())
        self.assertEqual(self.status()["mode"], "auto")
        self.assertIn(str(self.state / updater.REQUEST), (units / "mcp-context-manager-update.path").read_text())
        self.assertIn('"apply"', (units / "mcp-context-manager-update.service").read_text())
        # PathExists is level-triggered: the oneshot must consume the request
        # before returning, otherwise systemd starts it again.
        path_unit = (units / "mcp-context-manager-update.path").read_text()
        watched = Path(next(line.split("=", 1)[1] for line in path_unit.splitlines()
                            if line.startswith("PathExists=")))
        watched.touch()
        runs = 0
        while watched.exists() and runs < 2:
            self.apply()
            runs += 1
        self.assertEqual(runs, 1)
        self.assertFalse(watched.exists())
        updater.configure(self.args("remove"))
        self.assertFalse(list(units.iterdir()))
        self.assertFalse((self.state / updater.STATUS).exists())


if __name__ == "__main__":
    unittest.main()

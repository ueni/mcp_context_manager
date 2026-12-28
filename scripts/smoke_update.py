#!/usr/bin/env python3
"""Exercise the actual signed standalone update in a temporary user service."""
import argparse
import json
import os
from pathlib import Path
import shutil
import socket
import subprocess
import tempfile
import time
import urllib.request
import uuid

from mcp_context_update import NAME, TOOL, binary_version, systemctl, unit_quote


def get(port, endpoint):
    with urllib.request.urlopen(f"http://127.0.0.1:{port}/{endpoint}", timeout=2) as response:
        return json.load(response)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--from", dest="old", type=Path, required=True)
    source = parser.add_mutually_exclusive_group(required=True)
    source.add_argument("--release-dir", type=Path)
    source.add_argument("--github", action="store_true")
    parser.add_argument("--flavor", choices=("glibc", "musl"), default="glibc")
    args = parser.parse_args()
    service = f"context-update-smoke-{uuid.uuid4().hex}.service"
    units = Path(os.environ.get("XDG_CONFIG_HOME", Path.home() / ".config")) / "systemd/user"
    units.mkdir(parents=True, exist_ok=True)
    unit = units / service
    with tempfile.TemporaryDirectory() as folder:
        root = Path(folder)
        bin_dir = root / "bin"
        state = root / "state"
        repo = root / "repo"
        for directory in (bin_dir, state, repo):
            directory.mkdir()
        old = binary_version(args.old.resolve())
        target = bin_dir / f"{NAME}-{old}"
        shutil.copy2(args.old, target)
        target.chmod(0o755)
        (bin_dir / NAME).symlink_to(target.name)
        shutil.copy2(Path(__file__).with_name(TOOL), bin_dir / TOOL)
        with socket.socket() as sock:
            sock.bind(("127.0.0.1", 0))
            port = sock.getsockname()[1]
        env = {
            "HOST": "127.0.0.1", "PORT": str(port),
            "MCP_TRANSPORT": "streamable-http", "MCP_HTTP_WEB_UI": "1",
            "REPO_PATH": repo, "MCP_CONTEXT_ALLOWED_ROOTS": repo,
            "MCP_CONTEXT_STATE_DIR": state,
        }
        try:
            unit.write_text("[Service]\nType=exec\nExecStart=" + unit_quote(bin_dir / NAME) +
                            "\nUnsetEnvironment=MCP_HTTP_BEARER_TOKEN MCP_HTTP_AUTHORIZATION_SERVERS\n" +
                            "".join("Environment=" + unit_quote(f"{key}={value}") + "\n"
                                    for key, value in env.items()))
            systemctl("daemon-reload")
            systemctl("start", service)
            deadline = time.monotonic() + 120
            while True:
                systemctl("is-active", "--quiet", service)
                try:
                    if get(port, "healthz")["version"] == old:
                        break
                except (OSError, ValueError):
                    pass
                if time.monotonic() >= deadline:
                    raise RuntimeError("old server not healthy")
                time.sleep(1)
            command = ["python3", bin_dir / TOOL, "--bin-dir", bin_dir, "--state-dir", state,
                       "--service", service, "--health-url", f"http://127.0.0.1:{port}/healthz",
                       "--flavor", args.flavor, "apply", "--major"]
            if args.release_dir:
                command.extend(["--release-dir", args.release_dir.resolve()])
            subprocess.run(command, check=True, timeout=1500)
            status = json.loads((state / "context_update.status.v1.json").read_text())
            assert status["state"] == "updated"
            expected = status["latest"]
            assert expected != old
            assert get(port, "healthz")["version"] == expected
            assert get(port, "v1/diagnostics")["version"] == expected
        finally:
            try:
                systemctl("stop", service)
            finally:
                unit.unlink(missing_ok=True)
                systemctl("daemon-reload")


if __name__ == "__main__":
    main()

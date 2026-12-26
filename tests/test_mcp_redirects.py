"""MCP clients must never contact redirect destinations."""

import http.server
import importlib.util
import os
from pathlib import Path
import sys
import threading
import unittest
from unittest.mock import patch


def load_module(name, path):
    spec = importlib.util.spec_from_file_location(name, Path(__file__).parents[1] / path)
    module = importlib.util.module_from_spec(spec)
    sys.modules[name] = module
    spec.loader.exec_module(module)
    return module


worker = load_module("redirect_test_worker", "scripts/wiki_ingest_worker.py")
monitor = load_module("redirect_test_monitor", "monitor.py")


class McpRedirectTests(unittest.TestCase):
    def setUp(self):
        environment = patch.dict(
            os.environ, {"no_proxy": "127.0.0.1", "MCP_SESSION_ID": ""}
        )
        environment.start()
        self.addCleanup(environment.stop)
        self.requests = []
        requests = self.requests

        class Handler(http.server.BaseHTTPRequestHandler):
            def do_POST(self):
                requests.append(self.path)
                self.rfile.read(int(self.headers["Content-Length"]))
                self.send_response(302)
                self.send_header("Location", "/target")
                self.end_headers()

            def do_GET(self):
                requests.append(self.path)
                self.send_response(200)
                self.end_headers()
                self.wfile.write(b'{"jsonrpc":"2.0","result":{}}')

            def log_message(self, *args):
                pass

        server = http.server.ThreadingHTTPServer(("127.0.0.1", 0), Handler)
        thread = threading.Thread(target=server.serve_forever, daemon=True)
        thread.start()
        self.addCleanup(server.server_close)
        self.addCleanup(thread.join)
        self.addCleanup(server.shutdown)
        self.url = f"http://127.0.0.1:{server.server_port}/mcp"

    def test_worker_refuses_redirect(self):
        with self.assertRaisesRegex(ValueError, "MCP endpoint redirect refused"):
            worker.MCPClient(self.url)
        self.assertEqual(self.requests, ["/mcp"])

    def test_monitor_refuses_redirect(self):
        with self.assertRaisesRegex(RuntimeError, "MCP endpoint redirect refused"):
            monitor.McpHttpClient(self.url).initialize()
        self.assertEqual(self.requests, ["/mcp"])


if __name__ == "__main__":
    unittest.main()

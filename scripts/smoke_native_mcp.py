#!/usr/bin/env python3
"""Black-box native MCP initialization, lookup, and pack smoke test."""

from __future__ import annotations

import argparse
import http.client
import json
import os
import socket
import subprocess
import tempfile
import time
import uuid
from pathlib import Path
from typing import Any, Callable

PROTOCOL_VERSION = "2025-03-26"
SESSIONLESS_VERSION = "2026-07-28"
LEGACY_VERSIONS = ("2025-03-26", "2025-06-18", "2025-11-25")
SUPPORTED_VERSIONS = {"2024-11-05", *LEGACY_VERSIONS, SESSIONLESS_VERSION}
COLD_MCP_RESPONSE_TIMEOUT_SECONDS = float(
    os.environ.get("MCP_SMOKE_COLD_RESPONSE_TIMEOUT_SECONDS", "30")
)


def request(
    request_id: int, method: str, params: dict[str, Any] | None = None
) -> dict[str, Any]:
    message: dict[str, Any] = {
        "jsonrpc": "2.0",
        "id": request_id,
        "method": method,
    }
    if params is not None:
        message["params"] = params
    return message


def initialize_message(protocol_version: str = PROTOCOL_VERSION) -> dict[str, Any]:
    return request(
        1,
        "initialize",
        {
            "protocolVersion": protocol_version,
            "capabilities": {},
            "clientInfo": {"name": "native-milestone-zero", "version": "1.0"},
        },
    )


def sessionless_message(message: dict[str, Any]) -> dict[str, Any]:
    message.setdefault("params", {})["_meta"] = {
        "io.modelcontextprotocol/protocolVersion": SESSIONLESS_VERSION,
        "io.modelcontextprotocol/clientInfo": {"name": "native-smoke", "version": "1.0"},
        "io.modelcontextprotocol/clientCapabilities": {},
    }
    return message


def assert_cache_hints(response: dict[str, Any], *, private: bool = False) -> None:
    result = response["result"]
    assert isinstance(result["ttlMs"], int) and result["ttlMs"] >= 0
    assert result["cacheScope"] in {"public", "private"}
    if private:
        assert result["cacheScope"] == "private"


def tool_schemas(response: dict[str, Any]) -> dict[str, Any]:
    return {tool["name"]: tool["inputSchema"] for tool in response["result"]["tools"]}


def exercise_sessionless(
    exchange: Callable[[dict[str, Any], int], dict[str, Any]],
    legacy_schemas: dict[str, Any],
) -> None:
    def call(message: dict[str, Any], status: int = 200) -> dict[str, Any]:
        response = exchange(sessionless_message(message), status)
        assert response["id"] == message["id"]
        return response

    discovery = call(request(1, "server/discover"))
    assert set(discovery["result"]["supportedVersions"]) == SUPPORTED_VERSIONS
    assert {"tools", "resources"} <= discovery["result"]["capabilities"].keys()
    assert_cache_hints(discovery)

    tools = call(request(2, "tools/list"))
    assert_native_tools(tools)
    assert tool_schemas(tools) == legacy_schemas
    assert_cache_hints(tools)

    pack = pack_message(3)
    pack["params"]["arguments"]["root_uri"] = Path(
        os.environ.get("REPO_PATH", os.getcwd())
    ).resolve().as_uri()
    assert_pack(call(pack))
    rejected = pack_message(4)
    rejected["params"]["arguments"]["project_id"] = "nonexistent-smoke-project"
    result = call(rejected)["result"]
    assert result["isError"] and "unknown project_id" in result["content"][0]["text"]

    resources = call(request(5, "resources/list"))
    assert_resources(resources)
    assert_cache_hints(resources)
    templates = call(request(6, "resources/templates/list"))
    assert_cache_hints(templates)
    summary = call(request(7, "resources/read", {"uri": "repo://summary"}))
    assert_summary_resource(summary)
    assert_cache_hints(summary, private=True)

    memory_session = f"smoke-sessionless-{uuid.uuid4().hex}"
    first = tool_json(call(continuation_pack_message(8, memory_session)))
    assert first["reuse"]["source"] == "continuation"
    assert first["reuse"]["status"] == "missing"
    assert first["reuse"]["delta_applied"] is False
    assert first["evidence"]
    second = call(continuation_pack_message(9, memory_session))
    assert_continuation_reused(second)
    assert tool_json(second)["id"] == first["id"]

    def browse_tool(request_id: int, name: str, arguments: dict[str, Any]) -> dict[str, Any]:
        return tool_json(call(request(request_id, "tools/call", {"name": name, "arguments": arguments})))

    stored = browse_tool(40, "context_admin", {"mode": "state_browser", "max_entries": 20})
    assert stored["rows"]
    opened = browse_tool(41, "context_admin", {"mode": "state_browser", "state_key": stored["rows"][0]["key"]})
    assert opened["found"] and "value" in opened
    memory = browse_tool(42, "context_admin", {"mode": "state_browser", "state_source": "memory", "max_entries": 20})
    assert memory["rows"]
    opened = browse_tool(43, "context_admin", {"mode": "state_browser", "state_source": "memory", "state_key": memory["rows"][0]["key"]})
    assert opened["found"] and "value" in opened
    browse_tool(44, "context_admin", {"mode": "wiki", "action": "refresh", "max_files": 1})
    wiki = browse_tool(45, "context_lookup", {"mode": "wiki_search", "query": "", "wiki_scope": "selected_project", "max_results": 20})
    assert wiki["results"]
    row = wiki["results"][0]
    if row["reference"]["kind"] == "wiki_source":
        page = browse_tool(46, "result_reference_resolve", {"reference": row["reference"], "project_id": row["project_id"]})
    else:
        page = browse_tool(46, "context_lookup", {"mode": "wiki_get", "path": row["page_id"], "project_id": row["project_id"]})
    assert page["status"] == "resolved"

    unsupported = sessionless_message(request(10, "tools/list"))
    unsupported["params"]["_meta"]["io.modelcontextprotocol/protocolVersion"] = "2099-01-01"
    error = exchange(unsupported, 400)["error"]
    assert error["code"] == -32022
    assert error["data"]["requested"] == "2099-01-01"
    assert set(error["data"]["supported"]) == SUPPORTED_VERSIONS
    for request_id, key in enumerate(("protocolVersion", "clientCapabilities"), 11):
        missing = sessionless_message(request(request_id, "tools/list"))
        del missing["params"]["_meta"][f"io.modelcontextprotocol/{key}"]
        assert exchange(missing, 400)["error"]["code"] == -32602


def write_stdio(process: subprocess.Popen[str], message: dict[str, Any]) -> None:
    assert process.stdin is not None
    process.stdin.write(json.dumps(message, separators=(",", ":")) + "\n")
    process.stdin.flush()


def read_stdio(process: subprocess.Popen[str]) -> dict[str, Any]:
    assert process.stdout is not None
    line = process.stdout.readline()
    if not line:
        stderr = process.stderr.read() if process.stderr is not None else ""
        raise RuntimeError(f"native stdio server closed unexpectedly: {stderr}")
    return json.loads(line)


def tool_json(response: dict[str, Any]) -> dict[str, Any]:
    content = response["result"]["content"]
    assert len(content) == 1 and content[0]["type"] == "text"
    return json.loads(content[0]["text"])


def assert_native_tools(tools: dict[str, Any]) -> None:
    names = {tool["name"] for tool in tools["result"]["tools"]}
    assert names == {
        "context_lookup",
        "context_admin",
        "context_memory",
        "context_pack",
        "health",
        "result_reference_resolve",
    }


def lookup_message(request_id: int) -> dict[str, Any]:
    return request(
        request_id,
        "tools/call",
        {
            "name": "context_lookup",
            "arguments": {
                "mode": "search",
                "query": "ProjectEngine context_pack_generate retrieval",
                "path": "src/context-core/src/lib.rs",
                "max_results": 4,
            },
        },
    )


def pack_message(request_id: int) -> dict[str, Any]:
    return request(
        request_id,
        "tools/call",
        {
            "name": "context_pack",
            "arguments": {
                "prompt": "Debug native context_pack retrieval latency",
                "focus_paths": ["src/context-core/src/lib.rs"],
                "client_profile": "codex",
            },
        },
    )


def continuation_pack_message(
    request_id: int, memory_session: str = "smoke-iterative-v1"
) -> dict[str, Any]:
    message = pack_message(request_id)
    message["params"]["arguments"]["memory_session"] = memory_session
    return message


def assert_lookup(response: dict[str, Any]) -> None:
    lookup = tool_json(response)
    assert lookup["schema"] == "context_search.v1"
    assert lookup["count"] > 0
    assert any(
        result["path"] == "src/context-core/src/lib.rs" for result in lookup["results"]
    )


def assert_pack(response: dict[str, Any]) -> None:
    pack = tool_json(response)
    assert pack["v"] == 2
    assert pack["id"].startswith("pk_")
    assert pack["paths"] == ["src/context-core/src/lib.rs"]
    assert len(pack["evidence"]) == 1
    assert pack["more"].startswith("ctxref-")
    assert pack["reuse"]["status"] == "disabled"


def assert_continuation_reused(response: dict[str, Any]) -> None:
    pack = tool_json(response)
    assert pack["reuse"]["source"] == "continuation"
    assert pack["reuse"]["status"] == "reused"
    assert pack["reuse"]["delta_applied"] is True
    assert pack["reuse"]["wire_tokens_avoided_est"] > 0


def assert_resources(resources: dict[str, Any]) -> None:
    uris = {resource["uri"] for resource in resources["result"]["resources"]}
    assert "repo://summary" in uris
    assert "repo://instructions/context-pack" in uris


def assert_summary_resource(response: dict[str, Any]) -> None:
    contents = response["result"]["contents"]
    assert len(contents) == 1
    summary = json.loads(contents[0]["text"])
    assert summary["schema"] == "workspace_facts.v1"
    assert summary["file_count"] > 0


def smoke_stdio(binary: Path, protocol_version: str = PROTOCOL_VERSION) -> dict[str, Any]:
    environment = os.environ.copy()
    environment["MCP_CONTEXT_STATE_DIR"] = "/tmp/mcp-context-native-smoke-stdio"
    process = subprocess.Popen(
        [str(binary), "--transport", "stdio"],
        stdin=subprocess.PIPE,
        stdout=subprocess.PIPE,
        stderr=subprocess.PIPE,
        env=environment,
        text=True,
    )
    try:
        write_stdio(process, initialize_message(protocol_version))
        initialized = read_stdio(process)
        assert initialized["id"] == 1
        assert initialized["result"]["protocolVersion"] == protocol_version
        assert initialized["result"]["serverInfo"]["name"] == "mcp-context-manager"

        write_stdio(process, {"jsonrpc": "2.0", "method": "notifications/initialized"})
        write_stdio(process, request(2, "tools/list"))
        tools = read_stdio(process)
        assert tools["id"] == 2
        assert_native_tools(tools)

        write_stdio(process, lookup_message(3))
        assert_lookup(read_stdio(process))
        write_stdio(process, pack_message(4))
        assert_pack(read_stdio(process))
        write_stdio(process, continuation_pack_message(5))
        read_stdio(process)
        write_stdio(process, continuation_pack_message(6))
        assert_continuation_reused(read_stdio(process))
        write_stdio(process, request(7, "resources/list"))
        assert_resources(read_stdio(process))
        write_stdio(
            process,
            request(8, "resources/read", {"uri": "repo://summary"}),
        )
        assert_summary_resource(read_stdio(process))
        return tool_schemas(tools)
    finally:
        process.terminate()
        process.wait(timeout=5)


def smoke_wiki_ingestion(binary: Path) -> None:
    with tempfile.TemporaryDirectory() as directory:
        fixture = Path(directory)
        repo = fixture / "repo"
        linked = fixture / "linked"
        repo.mkdir()

        def git(*args: str) -> None:
            subprocess.run(["git", "-C", str(repo), *args], check=True)

        git("init", "-q")
        git(
            "-c", "user.name=Smoke", "-c", "user.email=smoke@example.invalid",
            "-c", "commit.gpgsign=false", "commit", "--allow-empty", "-qm", "initial",
        )
        git("worktree", "add", "-qb", "linked", str(linked))
        environment = os.environ.copy()
        environment.update(
            {
                "REPO_PATH": str(repo),
                "MCP_CONTEXT_STATE_DIR": str(fixture / "state"),
            }
        )
        process = subprocess.Popen(
            [str(binary), "--transport", "stdio"],
            stdin=subprocess.PIPE,
            stdout=subprocess.PIPE,
            stderr=subprocess.PIPE,
            env=environment,
            text=True,
        )
        try:
            def call(
                request_id: int, root: Path, action: str, wiki: dict[str, Any]
            ) -> dict[str, Any]:
                message = request(
                    request_id,
                    "tools/call",
                    {
                        "name": "context_admin",
                        "arguments": {
                            "mode": "wiki",
                            "action": action,
                            "root_uri": root.as_uri(),
                            "wiki": wiki,
                        },
                    },
                )
                write_stdio(process, sessionless_message(message))
                response = read_stdio(process)
                assert not response["result"].get("isError"), response
                return tool_json(response)

            job = call(
                1, repo, "ingest_submit",
                {
                    "url": "https://publisher.example/device.pdf",
                    "publisher": "Example",
                    "title": "Smoke device",
                    "version": "1",
                    "license": "Local use permitted",
                    "rights_status": "permitted",
                    "rights_evidence": "https://publisher.example/rights",
                },
            )
            assert job["status"] == "queued", job
            claim = call(2, linked, "ingest_claim", {})
            assert claim["status"] == "claimed", claim
            assert claim["job_id"] == job["job_id"]
            assert call(3, repo, "ingest_claim", {})["status"] == "empty"
            assert call(4, linked, "ingest_claim", {})["status"] == "empty"
            assert call(5, repo, "ingest_status", {"job_id": job["job_id"]}) == claim
        finally:
            process.terminate()
            process.wait(timeout=5)


def smoke_sessionless_stdio(binary: Path, legacy_schemas: dict[str, Any]) -> None:
    environment = os.environ.copy()
    environment["MCP_CONTEXT_STATE_DIR"] = "/tmp/mcp-context-native-smoke-stdio"
    process = subprocess.Popen(
        [str(binary), "--transport", "stdio"],
        stdin=subprocess.PIPE,
        stdout=subprocess.PIPE,
        stderr=subprocess.PIPE,
        env=environment,
        text=True,
    )
    try:
        def exchange(message: dict[str, Any], _status: int) -> dict[str, Any]:
            write_stdio(process, message)
            return read_stdio(process)

        exercise_sessionless(exchange, legacy_schemas)
    finally:
        process.terminate()
        process.wait(timeout=5)


def unused_port() -> int:
    with socket.socket() as listener:
        listener.bind(("127.0.0.1", 0))
        return int(listener.getsockname()[1])


def http_json(
    port: int,
    message: dict[str, Any],
    *,
    session_id: str | None = None,
    protocol_version: str = PROTOCOL_VERSION,
    host: str = "127.0.0.1",
    host_header: str | None = None,
    accept: str = "application/json, text/event-stream",
    content_type: str = "application/json",
    extra_headers: dict[str, str] | None = None,
) -> tuple[int, dict[str, str], dict[str, Any] | None]:
    headers = {
        "Accept": accept,
        "Content-Type": content_type,
    }
    if session_id:
        headers["Mcp-Session-Id"] = session_id
        headers["MCP-Protocol-Version"] = protocol_version
    headers.update(extra_headers or {})
    if host_header is not None:
        headers["Host"] = host_header
    connection = http.client.HTTPConnection(
        host, port, timeout=COLD_MCP_RESPONSE_TIMEOUT_SECONDS
    )
    connection.request(
        "POST",
        "/mcp",
        body=json.dumps(message, separators=(",", ":")),
        headers=headers,
    )
    response = connection.getresponse()
    body = response.read()
    response_headers = {key.lower(): value for key, value in response.getheaders()}
    connection.close()
    content_type = response_headers.get("content-type", "")
    if not body:
        parsed = None
    elif "text/event-stream" in content_type:
        data_lines = [
            line.removeprefix(b"data:").strip()
            for line in body.splitlines()
            if line.startswith(b"data:") and line.removeprefix(b"data:").strip()
        ]
        if not data_lines:
            raise RuntimeError(f"HTTP MCP returned empty SSE data: {body!r}")
        parsed = json.loads(data_lines[-1])
    else:
        try:
            parsed = json.loads(body)
        except json.JSONDecodeError as error:
            raise RuntimeError(
                f"HTTP MCP returned non-JSON: status={response.status} "
                f"headers={response_headers!r} body={body!r}"
            ) from error
    return response.status, response_headers, parsed


def mcp_delete(port: int, session_id: str) -> int:
    connection = http.client.HTTPConnection("127.0.0.1", port, timeout=5)
    connection.request(
        "DELETE",
        "/mcp",
        headers={
            "Mcp-Session-Id": session_id,
            "MCP-Protocol-Version": PROTOCOL_VERSION,
        },
    )
    response = connection.getresponse()
    response.read()
    connection.close()
    return response.status


def raw_rest(
    port: int,
    method: str,
    path: str,
    *,
    headers: dict[str, str] | None = None,
) -> tuple[int, dict[str, str], bytes]:
    connection = http.client.HTTPConnection("127.0.0.1", port, timeout=5)
    connection.request(method, path, headers=headers or {})
    response = connection.getresponse()
    body = response.read()
    response_headers = {key.lower(): value for key, value in response.getheaders()}
    connection.close()
    return response.status, response_headers, body


def rest_json(
    port: int,
    method: str,
    path: str,
    *,
    payload: dict[str, Any] | None = None,
    headers: dict[str, str] | None = None,
    host: str = "127.0.0.1",
    host_header: str | None = None,
) -> tuple[int, dict[str, Any]]:
    request_headers = dict(headers or {})
    body = None
    if payload is not None:
        body = json.dumps(payload, separators=(",", ":"))
        request_headers["Content-Type"] = "application/json"
    if host_header is not None:
        request_headers["Host"] = host_header
    connection = http.client.HTTPConnection(host, port, timeout=5)
    connection.request(method, path, body=body, headers=request_headers)
    response = connection.getresponse()
    response_body = json.loads(response.read())
    connection.close()
    return response.status, response_body


def wait_for_health(
    port: int,
    *,
    headers: dict[str, str] | None = None,
    host: str = "127.0.0.1",
    host_header: str | None = None,
    process: subprocess.Popen | None = None,
) -> dict[str, Any]:
    deadline = time.monotonic() + 120
    last_error: Exception | None = None
    while time.monotonic() < deadline:
        if process is not None and process.poll() is not None:
            raise RuntimeError("native HTTP server exited before readiness")
        try:
            status, body = rest_json(
                port,
                "GET",
                "/healthz",
                headers=headers,
                host=host,
                host_header=host_header,
            )
            if status == 200:
                return body
        except (OSError, TimeoutError, json.JSONDecodeError) as error:
            last_error = error
        time.sleep(0.05)
    raise RuntimeError(f"native HTTP server did not become healthy: {last_error}")


def smoke_http(binary: Path, legacy_schemas: dict[str, Any]) -> None:
    port = unused_port()
    environment = os.environ.copy()
    environment.pop("MCP_HTTP_BEARER_TOKEN", None)
    environment.pop("MCP_HTTP_AUTHORIZATION_SERVERS", None)
    environment.update(
        {
            "HOST": "127.0.0.1",
            "MCP_HTTP_WEB_UI": "1",
            "PORT": str(port),
            "MCP_CONTEXT_STATE_DIR": "/tmp/mcp-context-native-smoke-http",
            "MCP_HTTP_PUBLIC_BASE_URL": "https://context.example",
        }
    )
    process = subprocess.Popen(
        [str(binary), "--transport", "streamable-http"],
        stdout=subprocess.PIPE,
        stderr=subprocess.PIPE,
        env=environment,
        text=True,
    )
    try:
        health = wait_for_health(port, process=process)
        assert health["status"] == "ok"
        assert health["native"] is True

        origin = {"Origin": f"http://127.0.0.1:{port}"}
        for path, content_type in (
            ("/ui/", "text/html"),
            ("/ui/app.js", "text/javascript"),
            ("/ui/theme.js", "text/javascript"),
            ("/ui/index.css", "text/css"),
        ):
            status, headers, body = raw_rest(port, "GET", path, headers=origin)
            assert status == 200 and body
            assert headers["content-type"].startswith(content_type)
        status, diagnostics = rest_json(port, "GET", "/v1/diagnostics", headers=origin)
        assert status == 200 and diagnostics["schema"] == "context_http.diagnostics.v1"
        message = sessionless_message(request(901, "tools/call", {
            "name": "context_admin", "arguments": {"mode": "projects", "max_entries": 1000}
        }))
        message["params"]["_meta"]["io.modelcontextprotocol/clientInfo"] = {
            "name": "operator-ui", "version": "1.0"
        }
        status, headers, response = http_json(port, message, extra_headers={
            **origin, "MCP-Protocol-Version": SESSIONLESS_VERSION,
            "Mcp-Method": "tools/call", "Mcp-Name": "context_admin",
        })
        assert status == 200 and "mcp-session-id" not in headers
        assert response is not None and isinstance(tool_json(response)["projects"], list)

        def exchange(message: dict[str, Any], expected_status: int) -> dict[str, Any]:
            meta = message["params"]["_meta"]
            request_headers = {
                "MCP-Protocol-Version": meta.get(
                    "io.modelcontextprotocol/protocolVersion", SESSIONLESS_VERSION
                ),
                "Mcp-Method": message["method"],
            }
            if message["method"] == "tools/call":
                request_headers["Mcp-Name"] = message["params"]["name"]
            elif message["method"] == "resources/read":
                request_headers["Mcp-Name"] = message["params"]["uri"]
            status, headers, response = http_json(
                port, message, extra_headers=request_headers
            )
            assert status == expected_status, (status, response)
            assert "mcp-session-id" not in headers
            assert response is not None
            return response

        exercise_sessionless(exchange, legacy_schemas)
        sessionless_tools_request = sessionless_message(request(20, "tools/list"))
        sessionless_headers = {
            "Accept": "application/json, text/event-stream",
            "MCP-Protocol-Version": SESSIONLESS_VERSION,
            "Mcp-Method": "tools/list",
        }
        for header, value in (
            ("Host", "attacker.example"),
            ("Origin", "https://attacker.example"),
        ):
            status, rejected = rest_json(
                port,
                "POST",
                "/mcp",
                payload=sessionless_tools_request,
                headers={**sessionless_headers, header: value},
            )
            assert status == 403 and rejected["message"] == f"{header} is not allowed"

        status, headers, initialized = http_json(port, initialize_message())
        assert status == 200
        assert initialized is not None and initialized["id"] == 1
        session_id = headers["mcp-session-id"]

        status, _, body = http_json(
            port,
            {"jsonrpc": "2.0", "method": "notifications/initialized"},
            session_id=session_id,
        )
        assert status == 202 and body is None

        status, _, tools = http_json(
            port,
            request(2, "tools/list"),
            session_id=session_id,
        )
        assert status == 200
        assert tools is not None and tools["id"] == 2
        assert_native_tools(tools)
        assert tool_schemas(tools) == legacy_schemas

        status, _, lookup = http_json(port, lookup_message(3), session_id=session_id)
        assert status == 200 and lookup is not None
        assert_lookup(lookup)
        status, _, pack = http_json(port, pack_message(4), session_id=session_id)
        assert status == 200 and pack is not None
        assert_pack(pack)
        mcp_pack = tool_json(pack)
        status, _, resources = http_json(
            port, request(5, "resources/list"), session_id=session_id
        )
        assert status == 200 and resources is not None
        assert_resources(resources)
        status, _, summary = http_json(
            port,
            request(6, "resources/read", {"uri": "repo://summary"}),
            session_id=session_id,
        )
        assert status == 200 and summary is not None
        assert_summary_resource(summary)

        status, tools_payload = rest_json(port, "GET", "/v1/mcp/tools")
        assert status == 200
        assert tools_payload["schema"] == "context_http.mcp_tools.v1"
        assert tools_payload["tool_count"] == 6
        assert "health" in tools_payload["tools"]
        rest_arguments = pack_message(7)["params"]["arguments"]
        status, rest_pack = rest_json(
            port,
            "POST",
            "/v1/context/pack",
            payload=rest_arguments,
        )
        assert status == 200 and rest_pack == mcp_pack
        status, resolved = rest_json(
            port,
            "GET",
            f"/v1/context/references/{rest_pack['more']}",
        )
        assert status == 200 and resolved["status"] == "resolved"
        status, rejected = rest_json(
            port,
            "POST",
            "/v1/context/pack",
            payload={"prompt": "valid", "unexpected": True},
        )
        assert status == 400 and rejected["error"] == "bad_request"
        status, _ = rest_json(
            port,
            "GET",
            "/healthz",
            headers={"Host": "attacker.example"},
        )
        assert status == 403
        status, _ = rest_json(
            port,
            "GET",
            "/healthz",
            headers={"Origin": "https://attacker.example"},
        )
        assert status == 403
        status, _ = rest_json(
            port,
            "GET",
            "/healthz",
            headers={"Origin": f"http://127.0.0.1:{port}"},
        )
        assert status == 200

        for version in ("2025-06-18", "2025-11-25"):
            status, headers, initialized = http_json(port, initialize_message(version))
            assert status == 200 and initialized is not None
            assert initialized["result"]["protocolVersion"] == version
            legacy_session = headers["mcp-session-id"]
            status, _, body = http_json(
                port,
                {"jsonrpc": "2.0", "method": "notifications/initialized"},
                session_id=legacy_session,
                protocol_version=version,
            )
            assert status == 202 and body is None
            status, _, tools = http_json(
                port,
                request(2, "tools/list"),
                session_id=legacy_session,
                protocol_version=version,
            )
            assert status == 200 and tools is not None
            assert_native_tools(tools)
            assert tool_schemas(tools) == legacy_schemas
            status, _, pack = http_json(
                port, pack_message(3), session_id=legacy_session, protocol_version=version
            )
            assert status == 200 and pack is not None
            assert_pack(pack)

        status, _, case_initialized = http_json(
            port,
            initialize_message(),
            accept="Application/JSON ; q=1, Text/Event-Stream; q=0.5",
            content_type="Application/JSON ; charset=utf-8",
        )
        assert status == 200 and case_initialized is not None
        status, _, rejected = http_json(
            port,
            initialize_message(),
            accept="application/json;q=0, text/event-stream",
        )
        assert status == 406 and rejected is not None

        assert mcp_delete(port, "nonexistent-session") == 404
        assert mcp_delete(port, session_id) == 202
        assert mcp_delete(port, session_id) == 404
        status, _, _ = raw_rest(port, "GET", "/mcp/unexpected")
        assert status == 404
    finally:
        process.terminate()
        process.wait(timeout=5)


def smoke_http_security(binary: Path) -> None:
    port = unused_port()
    token = "native-smoke-bearer-token"
    environment = os.environ.copy()
    environment.update(
        {
            "HOST": "127.0.0.1",
            "PORT": str(port),
            "MCP_CONTEXT_STATE_DIR": "/tmp/mcp-context-native-smoke-auth",
            "MCP_HTTP_BEARER_TOKEN": token,
            "MCP_HTTP_PUBLIC_BASE_URL": f"http://LOCALHOST:{port}",
            "MCP_HTTP_AUTHORIZATION_SERVERS": "https://auth.example.com",
        }
    )
    process = subprocess.Popen(
        [str(binary), "--transport", "streamable-http"],
        stdout=subprocess.PIPE,
        stderr=subprocess.PIPE,
        env=environment,
        text=True,
    )
    authorization = {"Authorization": f"Bearer {token}"}
    try:
        health = wait_for_health(port, headers=authorization, process=process)
        assert health["ok"] is True
        status, response_headers, body = raw_rest(port, "GET", "/healthz")
        assert status == 401
        challenge = response_headers["www-authenticate"]
        metadata_url = (
            f"http://LOCALHOST:{port}/.well-known/oauth-protected-resource/mcp"
        )
        assert challenge == f'Bearer resource_metadata="{metadata_url}"'
        assert json.loads(body)["error"] == "unauthorized"
        status, metadata = rest_json(
            port, "GET", "/.well-known/oauth-protected-resource/mcp"
        )
        assert status == 200
        assert metadata == {
            "resource": f"http://LOCALHOST:{port}/mcp",
            "authorization_servers": ["https://auth.example.com"],
            "bearer_methods_supported": ["header"],
        }
        status, root_metadata = rest_json(
            port, "GET", "/.well-known/oauth-protected-resource"
        )
        assert status == 200 and root_metadata == metadata
        status, _ = rest_json(
            port,
            "GET",
            "/.well-known/oauth-protected-resource/mcp",
            headers={"Host": "attacker.example"},
        )
        assert status == 403
        status, _ = rest_json(
            port,
            "GET",
            "/.well-known/oauth-protected-resource/mcp",
            headers={"Origin": "https://attacker.example"},
        )
        assert status == 403
        status, health = rest_json(port, "GET", "/healthz", headers=authorization)
        assert status == 200 and health["native"] is True
        status, _ = rest_json(
            port,
            "GET",
            "/healthz",
            headers={"Authorization": "Bearer wrong-token"},
        )
        assert status == 401
    finally:
        process.terminate()
        process.wait(timeout=5)


def smoke_http_auth_configuration(binary: Path) -> None:
    port = unused_port()
    environment = os.environ.copy()
    environment.pop("MCP_HTTP_BEARER_TOKEN", None)
    environment.pop("MCP_HTTP_PUBLIC_BASE_URL", None)
    environment.pop("MCP_HTTP_AUTHORIZATION_SERVERS", None)
    environment.update(
        {
            "HOST": "127.0.0.1",
            "PORT": str(port),
            "MCP_HTTP_BEARER_TOKEN": "incomplete-auth-config",
        }
    )
    process = subprocess.run(
        [str(binary), "--transport", "streamable-http"],
        stdout=subprocess.PIPE,
        stderr=subprocess.PIPE,
        env=environment,
        text=True,
        timeout=5,
        check=False,
    )
    assert process.returncode != 0
    assert "MCP_HTTP_PUBLIC_BASE_URL is required" in process.stderr


def main() -> int:
    parser = argparse.ArgumentParser()
    parser.add_argument("binary", type=Path)
    args = parser.parse_args()
    binary = args.binary.resolve()
    if not binary.is_file():
        parser.error(f"binary does not exist: {binary}")

    legacy_schemas = smoke_stdio(binary)
    for version in LEGACY_VERSIONS[1:]:
        assert smoke_stdio(binary, version) == legacy_schemas
    smoke_wiki_ingestion(binary)
    smoke_sessionless_stdio(binary, legacy_schemas)
    smoke_http(binary, legacy_schemas)
    smoke_http_security(binary)
    smoke_http_auth_configuration(binary)
    print(
        json.dumps(
            {
                "binary": str(binary),
                "stdio": "ok",
                "http": "ok",
                "security": "ok",
            }
        )
    )
    return 0


if __name__ == "__main__":
    raise SystemExit(main())

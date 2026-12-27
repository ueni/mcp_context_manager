use std::{
    io::{Read, Write},
    net::{TcpListener, TcpStream},
    process::{Child, Command, Stdio},
    thread,
    time::{Duration, Instant},
};

struct Server(Child);

impl Drop for Server {
    fn drop(&mut self) {
        let _ = self.0.kill();
        let _ = self.0.wait();
    }
}

fn request(port: u16, path: &str, host: &str, headers: &str) -> String {
    let mut stream = TcpStream::connect(("127.0.0.1", port)).unwrap();
    stream
        .set_read_timeout(Some(Duration::from_secs(10)))
        .unwrap();
    write!(
        stream,
        "GET {path} HTTP/1.1\r\nHost: {host}\r\nConnection: close\r\n{headers}\r\n"
    )
    .unwrap();
    let mut response = String::new();
    stream.read_to_string(&mut response).unwrap();
    response
}

#[test]
fn web_ui_http() {
    for (enabled, auth) in [(false, false), (false, true), (true, false), (true, true)] {
        let root = tempfile::tempdir().unwrap();
        let state = tempfile::tempdir().unwrap();
        let missing = root.path().join("missing-root-sensitive");
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let port = listener.local_addr().unwrap().port();
        drop(listener);
        let host = format!("127.0.0.1:{port}");
        let allowed_host = "sensitive-host.example";
        let allowed_origin = "https://sensitive-origin.example";
        let token = "sensitive-bearer-token";
        let mut command = Command::new(env!("CARGO_BIN_EXE_mcp-context-manager"));
        command
            .args(["--transport", "streamable-http"])
            .env("HOST", "0.0.0.0")
            .env("PORT", port.to_string())
            .env("REPO_PATH", root.path())
            .env(
                "MCP_CONTEXT_ALLOWED_ROOTS",
                format!("{},{}", root.path().display(), missing.display()),
            )
            .env("MCP_CONTEXT_STATE_DIR", state.path())
            .env("MCP_CONTEXT_ROOT_MAPPINGS", "")
            .env("MCP_HTTP_ALLOWED_HOSTS", format!("{host},{allowed_host}"))
            .env("MCP_HTTP_ALLOWED_ORIGINS", allowed_origin)
            .env_remove("MCP_HTTP_WEB_UI")
            .env_remove("MCP_HTTP_BEARER_TOKEN")
            .env_remove("MCP_HTTP_AUTHORIZATION_SERVERS")
            .env_remove("MCP_HTTP_PUBLIC_BASE_URL")
            .stdout(Stdio::null());
        if enabled {
            command.env("MCP_HTTP_WEB_UI", "1");
        }
        if auth {
            command
                .env("MCP_HTTP_BEARER_TOKEN", token)
                .env("MCP_HTTP_PUBLIC_BASE_URL", "https://sensitive-host.example")
                .env("MCP_HTTP_AUTHORIZATION_SERVERS", "https://auth.example");
        }
        let mut server = Server(command.spawn().unwrap());
        let deadline = Instant::now() + Duration::from_secs(10);
        while TcpStream::connect(("127.0.0.1", port)).is_err() {
            assert!(server.0.try_wait().unwrap().is_none());
            assert!(Instant::now() < deadline);
            thread::sleep(Duration::from_millis(20));
        }
        let authorization = if auth {
            format!("Authorization: Bearer {token}\r\n")
        } else {
            String::new()
        };
        let get = |path| request(port, path, &host, &authorization);
        assert!(get("/").ends_with("mcp-context-manager"));
        assert!(get("/healthz").starts_with("HTTP/1.1 200"));
        if !enabled {
            for path in ["/ui/", "/ui/app.js", "/ui/style.css", "/v1/diagnostics"] {
                assert!(get(path).starts_with("HTTP/1.1 404"));
                assert!(request(port, path, &host, "").starts_with("HTTP/1.1 404"));
            }
            continue;
        }
        for (path, content_type) in [
            ("/ui/", "text/html"),
            ("/ui/app.js", "text/javascript"),
            ("/ui/style.css", "text/css"),
        ] {
            let response = request(port, path, &host, "");
            assert!(response.starts_with("HTTP/1.1 200"), "{response}");
            let headers = response.split("\r\n\r\n").next().unwrap();
            for header in [
                format!("content-type: {content_type}; charset=utf-8"),
                "content-security-policy: default-src 'none'; script-src 'self'; style-src 'self'; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'".to_owned(),
                "x-content-type-options: nosniff".to_owned(),
                "referrer-policy: no-referrer".to_owned(),
                "cache-control: no-cache".to_owned(),
            ] {
                assert!(headers.contains(&header), "{headers}");
            }
            assert!(request(port, path, "rejected.example", "").starts_with("HTTP/1.1 403"));
            assert!(
                request(port, path, &host, "Origin: https://rejected.example\r\n")
                    .starts_with("HTTP/1.1 403")
            );
        }
        if auth {
            assert!(request(port, "/v1/diagnostics", &host, "").starts_with("HTTP/1.1 401"));
            assert!(request(port, "/mcp", &host, "").starts_with("HTTP/1.1 401"));
        }
        assert!(
            request(port, "/v1/diagnostics", "rejected.example", &authorization)
                .starts_with("HTTP/1.1 403")
        );
        assert!(
            request(
                port,
                "/v1/diagnostics",
                &host,
                &format!("{authorization}Origin: https://rejected.example\r\n")
            )
            .starts_with("HTTP/1.1 403")
        );
        let response = request(
            port,
            "/v1/diagnostics",
            &host,
            &format!("{authorization}Origin: {allowed_origin}\r\n"),
        );
        assert!(response.starts_with("HTTP/1.1 200"), "{response}");
        let (headers, body) = response.split_once("\r\n\r\n").unwrap();
        assert!(headers.contains("content-type: application/json"));
        for secret in [
            root.path().to_str().unwrap(),
            state.path().to_str().unwrap(),
            token,
            allowed_host,
            allowed_origin,
            "0.0.0.0",
        ] {
            assert!(!body.contains(secret), "{body}");
        }
        let value: serde_json::Value = serde_json::from_str(body).unwrap();
        assert_eq!(value["schema"], "context_http.diagnostics.v1");
        assert_eq!(value["allowed_roots"], 2);
        assert_eq!(value["missing_roots"], 1);
        assert_eq!(value["bind_loopback"], false);
        assert_eq!(value["authentication"], auth);
        assert_eq!(value["default_repository_present"], true);
    }
}

#[test]
fn web_ui_javascript() {
    let result = Command::new("node")
        .args(["--test", "tests/web_ui.test.cjs"])
        .current_dir(env!("CARGO_MANIFEST_DIR"))
        .status();
    match result {
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => {
            eprintln!("Skipping web UI JavaScript tests: Node.js is not installed")
        }
        other => assert!(other.unwrap().success()),
    }
}

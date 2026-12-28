use std::{
    io::{Read, Write},
    net::{TcpListener, TcpStream},
    process::{Child, Command, Stdio},
    thread,
    time::{Duration, Instant},
};

use sha2::{Digest, Sha256};

// CSP uses base64-encoded SHA-256 digests. Encode the digest without adding a
// Rust dependency for this test.
fn csp_hash(bytes: &[u8]) -> String {
    const ALPHABET: &[u8] = b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
    let mut encoded = String::new();
    for chunk in Sha256::digest(bytes).chunks(3) {
        let bits = (u32::from(chunk[0]) << 16)
            | (u32::from(*chunk.get(1).unwrap_or(&0)) << 8)
            | u32::from(*chunk.get(2).unwrap_or(&0));
        for (index, shift) in [18, 12, 6, 0].into_iter().enumerate() {
            encoded.push(if index > chunk.len() {
                '='
            } else {
                char::from(ALPHABET[((bits >> shift) & 63) as usize])
            });
        }
    }
    format!("'sha256-{encoded}'")
}

fn assert_interaction_styles(bundle: &str, headers: &str) {
    let policy = headers
        .lines()
        .find_map(|line| line.strip_prefix("content-security-policy: "))
        .unwrap();
    let style_policy = policy
        .split(';')
        .map(str::trim)
        .find_map(|part| part.strip_prefix("style-src "))
        .unwrap();
    let mut hashes = Vec::new();
    // Vite preserves the template literals for the pinned React Aria injected
    // styles. Resolve the one interpolated attribute name from the bundle,
    // and hash the actual trimmed stylesheet text. Fail closed if its shape changes.
    for template in bundle.split(".textContent=`").skip(1) {
        let (stylesheet, _) = template.split_once("`.trim()").unwrap();
        let stylesheet = if let Some((before, expression)) = stylesheet.split_once("${") {
            let (variable, after) = expression.split_once('}').unwrap();
            assert!(bundle.contains(&format!("{variable}=\"data-react-aria-pressable\"")));
            format!("{before}data-react-aria-pressable{after}")
        } else {
            stylesheet.to_owned()
        };
        assert!(!stylesheet.contains("${"));
        assert!(!stylesheet.contains('\\'));
        hashes.push(csp_hash(stylesheet.trim().as_bytes()));
    }
    assert_eq!(hashes.len(), 2, "React Aria interaction styles changed");
    let allowed: Vec<_> = style_policy
        .split_whitespace()
        .filter(|part| part.starts_with("'sha256-"))
        .collect();
    assert_eq!(allowed.len(), hashes.len());
    for hash in hashes {
        assert!(allowed.contains(&hash.as_str()), "missing CSP hash {hash}");
    }
}

struct Server(Child);

impl Drop for Server {
    fn drop(&mut self) {
        let _ = self.0.kill();
        let _ = self.0.wait();
    }
}

fn request_bytes(port: u16, path: &str, host: &str, headers: &str) -> Vec<u8> {
    request_method("GET", port, path, host, headers)
}

fn request_method(method: &str, port: u16, path: &str, host: &str, headers: &str) -> Vec<u8> {
    let mut stream = TcpStream::connect(("127.0.0.1", port)).unwrap();
    stream
        .set_read_timeout(Some(Duration::from_secs(10)))
        .unwrap();
    write!(
        stream,
        "{method} {path} HTTP/1.1\r\nHost: {host}\r\nConnection: close\r\n{headers}\r\n"
    )
    .unwrap();
    let mut response = Vec::new();
    stream.read_to_end(&mut response).unwrap();
    response
}

fn request(port: u16, path: &str, host: &str, headers: &str) -> String {
    String::from_utf8_lossy(&request_bytes(port, path, host, headers)).into_owned()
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
        let deadline = Instant::now() + Duration::from_secs(120);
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
            assert!(
                request_method("POST", port, "/v1/update", &host, &authorization)
                    .starts_with(b"HTTP/1.1 404")
            );
            for path in ["/ui/", "/ui/app.js", "/ui/index.css", "/v1/diagnostics"] {
                assert!(get(path).starts_with("HTTP/1.1 404"));
                assert!(request(port, path, &host, "").starts_with("HTTP/1.1 404"));
            }
            continue;
        }
        let dist = std::path::Path::new(env!("CARGO_MANIFEST_DIR")).join("web/dist");
        let mut files = std::fs::read_dir(&dist)
            .unwrap()
            .map(|file| file.unwrap().path())
            .collect::<Vec<_>>();
        files.push(dist.join("index.html"));
        for (index, file) in files.iter().enumerate() {
            let name = file.file_name().unwrap().to_str().unwrap();
            let path = if index == files.len() - 1 {
                "/ui/".to_owned()
            } else {
                format!("/ui/{name}")
            };
            let path = path.as_str();
            let content_type = match file.extension().unwrap().to_str().unwrap() {
                "html" => "text/html; charset=utf-8",
                "js" => "text/javascript; charset=utf-8",
                "css" => "text/css; charset=utf-8",
                "txt" => "text/plain; charset=utf-8",
                "json" => "application/json",
                "woff2" => "font/woff2",
                other => panic!("unexpected build asset type: {other}"),
            };
            let response = request_bytes(port, path, &host, "");
            let boundary = response
                .windows(4)
                .position(|bytes| bytes == b"\r\n\r\n")
                .unwrap();
            let headers = std::str::from_utf8(&response[..boundary]).unwrap();
            assert!(headers.starts_with("HTTP/1.1 200"), "{headers}");
            assert_eq!(
                &response[boundary + 4..],
                std::fs::read(file).unwrap(),
                "{path}"
            );
            if path == "/ui/" {
                let bundle = std::fs::read_to_string(dist.join("app.js")).unwrap();
                assert_interaction_styles(&bundle, headers);
            }
            for header in [
                format!("content-type: {content_type}"),
                "content-security-policy: default-src 'none'; script-src 'self'; style-src 'self' 'sha256-38RhXrc7EdReTKsOm23ZPOCUgniTUUcjky8QOOrQx6o=' 'sha256-gYiS/BvZvRcK27JIXTuwhZ3hs2+VJ1X+2gUlE+farlg='; font-src 'self'; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'".to_owned(),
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
        for extension in ["txt", "json"] {
            let response = request_bytes(port, &format!("/ui/THIRD-PARTY.{extension}"), &host, "");
            if let Some(path) = option_env!("MCP_NOTICES_FILE") {
                assert!(response.starts_with(b"HTTP/1.1 200"));
                let boundary = response
                    .windows(4)
                    .position(|bytes| bytes == b"\r\n\r\n")
                    .unwrap();
                assert_eq!(
                    &response[boundary + 4..],
                    std::fs::read(if extension == "txt" {
                        std::path::PathBuf::from(path)
                    } else {
                        std::path::Path::new(path).with_extension(extension)
                    })
                    .unwrap()
                );
            } else {
                assert!(response.starts_with(b"HTTP/1.1 404"));
            }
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
        assert!(value["update"].is_null());
        let post = |headers: &str| {
            String::from_utf8_lossy(&request_method("POST", port, "/v1/update", &host, headers))
                .into_owned()
        };
        let status_file = state.path().join("context_update.status.v1.json");
        let status = serde_json::json!({
            "installed": "2.0.0", "latest": "2.1.0", "time": 123,
            "state": "available", "mode": "manual", "reason": "none"
        });
        let diagnostic_update = || {
            let response = get("/v1/diagnostics");
            let (_, body) = response.split_once("\r\n\r\n").unwrap();
            serde_json::from_str::<serde_json::Value>(body).unwrap()["update"].clone()
        };
        assert!(post(&authorization).starts_with("HTTP/1.1 409"));
        for invalid in [
            "{".to_owned(),
            " ".repeat(4097),
            status.to_string().replace("2.1.0", "/secret/path"),
        ] {
            std::fs::write(&status_file, invalid).unwrap();
            assert!(diagnostic_update().is_null());
        }
        std::fs::write(&status_file, status.to_string()).unwrap();
        assert_eq!(diagnostic_update(), status);
        assert!(post(&authorization).starts_with("HTTP/1.1 409"));
        std::fs::write(state.path().join("context_update.mode"), "manual").unwrap();
        if auth {
            assert!(post("").starts_with("HTTP/1.1 401"));
        }
        assert!(
            post(&format!(
                "{authorization}Origin: https://foreign.example\r\n"
            ))
            .starts_with("HTTP/1.1 403")
        );
        assert!(post(&authorization).starts_with("HTTP/1.1 202"));
        assert_eq!(
            std::fs::read(state.path().join("context_update.request")).unwrap(),
            b""
        );
        assert!(post(&authorization).starts_with("HTTP/1.1 409"));
        std::fs::remove_file(state.path().join("context_update.request")).unwrap();
        let mut current = status;
        current["state"] = serde_json::json!("current");
        current["latest"] = current["installed"].clone();
        std::fs::write(status_file, current.to_string()).unwrap();
        assert!(post(&authorization).starts_with("HTTP/1.1 409"));
    }
}

#[test]
fn web_ui_build_files() {
    let dist = std::path::Path::new(env!("CARGO_MANIFEST_DIR")).join("web/dist");
    let html = std::fs::read_to_string(dist.join("index.html")).unwrap();
    assert!(!html.contains("<style"));
    assert!(!html.contains("style="));
    for tag in html.split('<').filter(|tag| tag.starts_with("script")) {
        assert!(tag.contains("src=\"/ui/"));
    }
    let css = std::fs::read_to_string(dist.join("index.css")).unwrap();
    for asset in html
        .split('"')
        .chain(css.split(|ch: char| ch.is_whitespace() || matches!(ch, '(' | ')' | '\'' | '"')))
        .filter_map(|value| value.strip_prefix("/ui/"))
    {
        assert!(dist.join(asset).is_file(), "missing asset: {asset}");
    }
    for file in std::fs::read_dir(&dist).unwrap() {
        let file = file.unwrap();
        let name = file.file_name();
        assert!(!name.to_string_lossy().ends_with(".map"));
    }
}

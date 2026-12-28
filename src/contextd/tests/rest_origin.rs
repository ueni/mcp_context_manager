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

#[test]
fn rest_origin_headers() {
    let root = tempfile::tempdir().unwrap();
    let state = tempfile::tempdir().unwrap();
    let listener = TcpListener::bind("127.0.0.1:0").unwrap();
    let address = listener.local_addr().unwrap();
    drop(listener);
    let allowed = "https://allowed.example";
    let mut server = Server(
        Command::new(env!("CARGO_BIN_EXE_mcp-context-manager"))
            .args(["--transport", "streamable-http"])
            .env("HOST", "127.0.0.1")
            .env("PORT", address.port().to_string())
            .env("REPO_PATH", root.path())
            .env("MCP_CONTEXT_ALLOWED_ROOTS", root.path())
            .env("MCP_CONTEXT_STATE_DIR", state.path())
            .env("MCP_CONTEXT_ROOT_MAPPINGS", "")
            .env("MCP_HTTP_ALLOWED_HOSTS", address.to_string())
            .env("MCP_HTTP_ALLOWED_ORIGINS", allowed)
            .env_remove("MCP_HTTP_BEARER_TOKEN")
            .env_remove("MCP_HTTP_AUTHORIZATION_SERVERS")
            .stdout(Stdio::null())
            .spawn()
            .unwrap(),
    );
    let deadline = Instant::now() + Duration::from_secs(120);
    while TcpStream::connect(address).is_err() {
        assert!(server.0.try_wait().unwrap().is_none(), "server exited");
        assert!(Instant::now() < deadline, "server readiness timed out");
        thread::sleep(Duration::from_millis(20));
    }
    for (origins, expected) in [
        (&b""[..], 200),
        (&b"Origin: https://allowed.example\r\n"[..], 200),
        (&b"Origin: https://disallowed.example\r\n"[..], 403),
        (&b"Origin: \xff\r\n"[..], 403),
        (
            &b"Origin: https://allowed.example\r\nOrigin: https://allowed.example\r\n"[..],
            403,
        ),
    ] {
        let mut connection = TcpStream::connect(address).unwrap();
        connection
            .set_read_timeout(Some(Duration::from_secs(5)))
            .unwrap();
        write!(
            connection,
            "GET /v1/mcp/tools HTTP/1.1\r\nHost: {address}\r\nConnection: close\r\n"
        )
        .unwrap();
        connection.write_all(origins).unwrap();
        connection.write_all(b"\r\n").unwrap();
        let mut response = String::new();
        connection.read_to_string(&mut response).unwrap();
        assert!(
            response.starts_with(&format!("HTTP/1.1 {expected} ")),
            "origins {origins:?}: {response}"
        );
    }
}

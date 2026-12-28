use std::{fs, process::Command};

#[test]
fn licenses_cli_prints_embedded_notices_or_release_message() {
    let output = Command::new(env!("CARGO_BIN_EXE_mcp-context-manager"))
        .arg("--licenses")
        .output()
        .unwrap();
    assert!(output.status.success());
    let expected = match option_env!("MCP_NOTICES_FILE") {
        Some(path) => fs::read(path).unwrap(),
        None => b"Licence notices are only part of release builds.\n".to_vec(),
    };
    assert_eq!(output.stdout, expected);
}

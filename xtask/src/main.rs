use std::{env, fs, path::Path};

use anyhow::{Context, Result, bail, ensure};
mod licences;
use licences::{generate_notices, generate_sbom, license_check};

const WORKSPACE_PACKAGES: &[&str] = &[
    "context-core",
    "context-index",
    "context-store",
    "context-testkit",
    "contextd",
    "xtask",
];

fn main() -> Result<()> {
    let mut arguments = env::args().skip(1);
    match arguments.next().as_deref() {
        Some("release-version") => release_version(arguments.collect()),
        Some("sbom") => generate_sbom(arguments.next().as_deref()),
        Some("notices") => generate_notices(arguments.next().as_deref()),
        Some("license-check") => license_check(),
        Some(command) => bail!("unknown xtask command: {command}"),
        None => {
            println!("mcp-context-manager xtask {}", env!("CARGO_PKG_VERSION"));
            Ok(())
        }
    }
}

fn release_version(arguments: Vec<String>) -> Result<()> {
    let print_only = arguments
        .iter()
        .any(|argument| argument == "--print-canonical");
    let version = arguments
        .iter()
        .find(|argument| !argument.starts_with('-'))
        .context("release-version requires a version")?;
    validate_version(version)?;
    if print_only {
        println!("{version}");
        return Ok(());
    }
    replace_prefixed_line(
        Path::new("Cargo.toml"),
        "version = ",
        &format!("version = \"{version}\""),
    )?;
    update_workspace_lock_versions(Path::new("Cargo.lock"), version)?;
    if Path::new("monitor.py").exists() {
        replace_prefixed_line(
            Path::new("monitor.py"),
            "EXPECTED_SERVER_VERSION = \"",
            &format!("EXPECTED_SERVER_VERSION = \"{version}\""),
        )?;
    }
    println!("updated Rust workspace release version to {version}");
    Ok(())
}

fn validate_version(version: &str) -> Result<()> {
    ensure!(!version.starts_with('v'), "version must not start with v");
    let (core, suffix) = version.split_once('-').unwrap_or((version, ""));
    let parts = core.split('.').collect::<Vec<_>>();
    ensure!(parts.len() == 3, "version must contain major.minor.patch");
    ensure!(
        parts
            .iter()
            .all(|part| !part.is_empty() && part.bytes().all(|byte| byte.is_ascii_digit())),
        "version core must be numeric"
    );
    ensure!(
        suffix
            .bytes()
            .all(|byte| byte.is_ascii_alphanumeric() || byte == b'.' || byte == b'-'),
        "version pre-release contains invalid characters"
    );
    Ok(())
}

fn replace_prefixed_line(path: &Path, prefix: &str, replacement: &str) -> Result<()> {
    let source = fs::read_to_string(path)?;
    let mut matches = 0;
    let mut output = String::with_capacity(source.len());
    for line in source.lines() {
        if line.starts_with(prefix) {
            output.push_str(replacement);
            matches += 1;
        } else {
            output.push_str(line);
        }
        output.push('\n');
    }
    ensure!(
        matches == 1,
        "expected exactly one {prefix:?} line in {}",
        path.display()
    );
    fs::write(path, output)?;
    Ok(())
}

fn update_workspace_lock_versions(path: &Path, version: &str) -> Result<()> {
    let source = fs::read_to_string(path)?;
    let mut output = String::with_capacity(source.len());
    let mut package_name: Option<String> = None;
    let mut updated = 0;
    for line in source.lines() {
        if line == "[[package]]" {
            package_name = None;
        }
        if let Some(name) = line
            .strip_prefix("name = \"")
            .and_then(|value| value.strip_suffix('"'))
        {
            package_name = Some(name.to_owned());
        }
        if line.starts_with("version = \"")
            && package_name
                .as_deref()
                .is_some_and(|name| WORKSPACE_PACKAGES.contains(&name))
        {
            output.push_str(&format!("version = \"{version}\"\n"));
            updated += 1;
        } else {
            output.push_str(line);
            output.push('\n');
        }
    }
    ensure!(
        updated == WORKSPACE_PACKAGES.len(),
        "workspace lock package set is incomplete"
    );
    fs::write(path, output)?;
    Ok(())
}

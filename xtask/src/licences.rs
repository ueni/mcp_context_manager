use std::{
    collections::{BTreeMap, BTreeSet},
    fs,
    path::{Path, PathBuf},
    process::Command,
};

use anyhow::{Context, Result, ensure};
use serde_json::{Value, json};
use sha2::{Digest, Sha256};

const WEB: &str = "src/contextd/web";
const ALLOWED: &[&str] = &[
    "Apache-2.0",
    "MIT",
    "MPL-2.0",
    "BSL-1.0",
    "BSD-3-Clause",
    "CC0-1.0",
    "ISC",
    "Unicode-3.0",
    "Unlicense",
    "Zlib",
    "zlib-acknowledgement",
    "LLVM-exception",
];

#[derive(Debug)]
struct Component {
    id: String,
    name: String,
    version: String,
    licence: String,
    kind: &'static str,
    shipped: bool,
    source: PathBuf,
    files: Vec<PathBuf>,
    attribution: String,
}

impl Component {
    fn bom(&self) -> Result<Value> {
        let mut value = json!({
            "type": if self.kind == "font" { "data" } else { "library" },
            "bom-ref": self.id, "name": self.name, "version": self.version,
            "scope": if self.shipped { "required" } else { "excluded" },
        });
        if self.id.starts_with("pkg:") && self.kind != "vendored" {
            value["purl"] = json!(self.id);
        }
        if self.kind == "vendored" && self.name == "tracing-core spin" && !self.shipped {
            // Retain the vendored licence in the SBOM even when the std feature
            // excludes spin from the release notices.
            let text = fs::read_to_string(self.source.join("LICENSE"))?;
            value["licenses"] =
                json!([{"license": {"id": self.licence, "text": {"content": text}}}]);
        } else if !self.licence.is_empty() {
            value["licenses"] = json!([{"expression": self.licence}]);
        }
        Ok(value)
    }

    fn approved(&self) -> Result<()> {
        let mut tokens = licence_tokens(&self.licence).peekable();
        ensure!(
            tokens.peek().is_some()
                && tokens.all(|token| {
                    ALLOWED.contains(&token)
                        || matches!((self.kind, token), ("npm", "0BSD") | ("font", "OFL-1.1"))
                        || matches!(
                            (self.kind, self.name.as_str(), token),
                            ("vendored", "LMDB", "OLDAP-2.8")
                                | (
                                    "vendored",
                                    "regex-syntax Unicode tables",
                                    "Unicode-DFS-2016"
                                )
                                | ("vendored", "tree-sitter Unicode", "ICU")
                        )
                }),
            "unapproved dependency licence: {} {}: {}",
            self.name,
            self.version,
            self.licence
        );
        Ok(())
    }

    fn npm_metadata(&self) -> Result<Value> {
        let package: Value = serde_json::from_slice(
            &fs::read(self.source.join("package.json"))
                .with_context(|| format!("read npm package {} (run npm ci in {WEB})", self.name))?,
        )?;
        ensure!(
            package["version"] == self.version,
            "npm source version mismatch for {}",
            self.name
        );
        Ok(package)
    }

    fn texts(&self) -> Result<Vec<String>> {
        if matches!(self.kind, "npm" | "font") {
            self.npm_metadata()?;
        }
        let mut files = self.files.clone();
        if matches!(self.kind, "rust" | "npm" | "font") {
            files.extend(licence_files(&self.source, &self.licence)?);
        }
        // An attribution-only file is part of the notices, but does not supply
        // the licence terms needed to redistribute the package.
        let has_licence = if matches!(self.kind, "rust" | "npm" | "font") {
            files.iter().any(|path| !is_attribution_file(path))
        } else {
            !files.is_empty()
        };
        if !has_licence {
            // A dual-licensed package may be redistributed under one offered licence.
            // For a conjunction require the text of each licence instead.
            let standard = |token: &str| Path::new("LICENSES").join(format!("{token}.txt"));
            if self.licence.contains(" AND ") || self.licence.contains(" WITH ") {
                files.extend(licence_tokens(&self.licence).map(standard));
            } else {
                let path = licence_tokens(&self.licence)
                    .map(standard)
                    .find(|p| p.is_file())
                    .with_context(|| {
                        format!(
                            "missing licence text for {} {}: {}",
                            self.name, self.version, self.licence
                        )
                    })?;
                files.push(path);
            }
        }
        files.sort();
        files.dedup();
        let mut texts = Vec::new();
        for path in files {
            let text = fs::read_to_string(&path)
                .with_context(|| format!("licence text for {}: {}", self.name, path.display()))?;
            ensure!(
                !text.trim().is_empty(),
                "empty licence text for {}",
                self.name
            );
            if !texts.contains(&text) {
                texts.push(text);
            }
        }
        Ok(texts)
    }
}

fn licence_tokens(expression: &str) -> impl Iterator<Item = &str> {
    expression
        .split(|c: char| c.is_whitespace() || matches!(c, '(' | ')'))
        .filter(|token| !token.is_empty() && !matches!(*token, "AND" | "OR" | "WITH"))
}

fn is_attribution_file(path: &Path) -> bool {
    let name = path
        .file_name()
        .unwrap_or_default()
        .to_string_lossy()
        .to_ascii_lowercase();
    name.starts_with("notice") || name.starts_with("copyright")
}

fn licence_files(source: &Path, expression: &str) -> Result<Vec<PathBuf>> {
    let mut files = Vec::new();
    for entry in fs::read_dir(source)
        .with_context(|| format!("read package sources {}", source.display()))?
    {
        let entry = entry?;
        let name = entry.file_name().to_string_lossy().to_ascii_lowercase();
        // Match the complete approved identifier, including dots in Apache-2.0.
        // A trailing script extension such as LICENSE.MIT.js must not match.
        let named_licence = name.split_once(['.', '-', '_']).is_some_and(|(stem, id)| {
            matches!(stem, "license" | "licence" | "copying")
                && licence_tokens(expression).any(|token| id.eq_ignore_ascii_case(token))
        });
        let document = Path::new(&name).extension().is_none_or(|extension| {
            matches!(
                extension.to_str(),
                Some("txt" | "text" | "md" | "markdown" | "rst")
            )
        }) || named_licence
            || matches!(
                name.as_str(),
                "license-apache-2.0_with_llvm-exception" | "license.httprouter"
            );
        // Crates such as fastdivide name the full texts MIT-LICENSE.txt and
        // ZLIB-LICENSE.txt alongside a short LICENSE.txt summary.
        if entry.path().is_file()
            && document
            && (is_attribution_file(&entry.path())
                || ["license", "licence", "copying"]
                    .iter()
                    .any(|prefix| name.starts_with(prefix))
                || name
                    .split(['-', '_', '.'])
                    .any(|part| matches!(part, "license" | "licence" | "copying")))
        {
            files.push(entry.path());
        }
    }
    Ok(files)
}

fn cargo_metadata() -> Result<Value> {
    let output = Command::new("cargo")
        .args(["metadata", "--locked", "--format-version", "1"])
        .output()
        .context("run cargo metadata")?;
    ensure!(
        output.status.success(),
        "cargo metadata failed: {}",
        String::from_utf8_lossy(&output.stderr)
    );
    Ok(serde_json::from_slice(&output.stdout)?)
}

fn string(value: &Value, key: &str) -> String {
    value[key].as_str().unwrap_or_default().to_owned()
}

fn shipped_rust(target: &str) -> Result<BTreeSet<(String, String, bool)>> {
    // Cargo metadata resolves workspace and dev features together. Cargo tree
    // selects the actual binary's normal dependencies for each release target.
    let output = Command::new("cargo")
        .args([
            "tree",
            "--locked",
            "-p",
            "contextd",
            "--target",
            target,
            "--edges",
            "normal,no-proc-macro",
            "--prefix",
            "none",
            "--format",
            "{p}|{f}",
        ])
        .output()
        .context("run cargo tree")?;
    ensure!(
        output.status.success(),
        "cargo tree failed: {}",
        String::from_utf8_lossy(&output.stderr)
    );
    String::from_utf8(output.stdout)?
        .lines()
        .map(|line| {
            let (package, features) = line
                .split_once('|')
                .context("cargo tree package features")?;
            let mut words = package.split_whitespace();
            let name = words.next().context("cargo tree package name")?;
            let version = words
                .next()
                .and_then(|word| word.strip_prefix('v'))
                .context("cargo tree package version")?;
            let features = features.strip_suffix(" (*)").unwrap_or(features);
            let std = features.split(',').any(|feature| feature == "std");
            Ok((name.to_owned(), version.to_owned(), std))
        })
        .collect()
}

fn rust_components() -> Result<(Vec<Component>, Vec<Value>)> {
    let metadata = cargo_metadata()?;
    let packages = metadata["packages"]
        .as_array()
        .context("cargo packages")?
        .iter()
        .map(|package| (string(package, "id"), package))
        .collect::<BTreeMap<_, _>>();
    let mut shipped = shipped_rust("x86_64-unknown-linux-gnu")?;
    shipped.extend(shipped_rust("x86_64-unknown-linux-musl")?);
    let mut edges = BTreeMap::<String, BTreeSet<String>>::new();
    for node in metadata["resolve"]["nodes"]
        .as_array()
        .context("cargo resolve nodes")?
    {
        edges.entry(string(node, "id")).or_default().extend(
            node["dependencies"]
                .as_array()
                .context("cargo dependencies")?
                .iter()
                .filter_map(Value::as_str)
                .map(str::to_owned),
        );
    }
    let ids = packages
        .iter()
        .map(|(id, p)| {
            (
                id.clone(),
                format!(
                    "pkg:cargo/{}@{}",
                    p["name"].as_str().unwrap_or_default(),
                    p["version"].as_str().unwrap_or_default()
                ),
            )
        })
        .collect::<BTreeMap<_, _>>();
    let dependencies = edges.iter().map(|(id, deps)| json!({"ref": ids[id], "dependsOn": deps.iter().map(|dep| &ids[dep]).collect::<BTreeSet<_>>() })).collect();
    let mut components = Vec::new();
    for (id, p) in packages {
        let source = Path::new(p["manifest_path"].as_str().context("manifest path")?)
            .parent()
            .context("package directory")?
            .to_path_buf();
        let name = string(p, "name");
        let mut files = Vec::new();
        if let Some(file) = p["license_file"].as_str() {
            files.push(source.join(file));
        }
        // Workspace and Tantivy subcrates inherit the repository-root licence.
        if p["source"].is_null() && Path::new("LICENSE").is_file() {
            files.push(PathBuf::from("LICENSE"));
            if p["license"] == "Apache-2.0" {
                files.push(PathBuf::from("LICENSES/Apache-2.0.txt"));
            }
        } else if string(p, "source").starts_with("git+")
            && (name.starts_with("tantivy-") || name == "ownedbytes")
        {
            let inherited = source.parent().context("git workspace")?.join("LICENSE");
            if inherited.is_file() {
                files.push(inherited);
            }
        }
        let attribution = format!(
            "Authors: {}; Repository: {}",
            p["authors"]
                .as_array()
                .into_iter()
                .flatten()
                .filter_map(Value::as_str)
                .collect::<Vec<_>>()
                .join(", "),
            string(p, "repository")
        );
        let component = Component {
            id: ids[&id].clone(),
            shipped: shipped.iter().any(|(package, version, _)| {
                package == &name && Some(version.as_str()) == p["version"].as_str()
            }),
            name,
            version: string(p, "version"),
            licence: string(p, "license").replace('/', " OR "),
            kind: "rust",
            source,
            files,
            attribution,
        };
        if component.shipped {
            let spin_shipped =
                shipped.contains(&(component.name.clone(), component.version.clone(), false));
            components.extend(vendored_components(&component, spin_shipped)?);
        }
        components.push(component);
    }
    Ok((components, dependencies))
}

fn vendored_components(parent: &Component, spin_shipped: bool) -> Result<Vec<Component>> {
    // These sources are compiled into the parent crate when their features apply. rust-stemmers/test_data
    // is GPL-3.0 test data and is never compiled into the program.
    let (name, licence, directory, version, files): (&str, &str, &str, String, Vec<&str>) =
        match parent.name.as_str() {
            "lmdb-master-sys" => {
                let header =
                    fs::read_to_string(parent.source.join("lmdb/libraries/liblmdb/lmdb.h"))?;
                let version = ["MAJOR", "MINOR", "PATCH"]
                    .iter()
                    .map(|part| {
                        let prefix = format!("#define MDB_VERSION_{part}");
                        header
                            .lines()
                            .find_map(|line| line.strip_prefix(&prefix).map(str::trim))
                            .context("LMDB version")
                    })
                    .collect::<Result<Vec<_>>>()?
                    .join(".");
                (
                    "LMDB",
                    "OLDAP-2.8",
                    "lmdb/libraries/liblmdb",
                    version,
                    vec!["LICENSE", "COPYRIGHT"],
                )
            }
            "regex-syntax" => {
                let tables =
                    fs::read_to_string(parent.source.join("src/unicode_tables/property_names.rs"))?;
                let version = tables
                    .lines()
                    .find_map(|line| line.strip_prefix("// Unicode version: "))
                    .context("regex-syntax Unicode version")?
                    .trim_end_matches('.')
                    .to_owned();
                (
                    "regex-syntax Unicode tables",
                    "Unicode-DFS-2016",
                    "src/unicode_tables",
                    version,
                    vec!["LICENSE-UNICODE"],
                )
            }
            "tree-sitter" => (
                "tree-sitter Unicode",
                "ICU",
                "src/unicode",
                parent.version.clone(),
                vec!["LICENSE"],
            ),
            "zstd-sys" => (
                "zstd",
                "BSD-3-Clause",
                "zstd",
                parent
                    .version
                    .split_once("+zstd.")
                    .context("zstd version")?
                    .1
                    .to_owned(),
                vec!["LICENSE"],
            ),
            "tracing-core" => {
                let lib = fs::read_to_string(parent.source.join("src/lib.rs"))?;
                let version = lib
                    .lines()
                    .find_map(|line| line.strip_prefix("// Trimmed-down vendored version of spin "))
                    .and_then(|line| line.split_whitespace().next())
                    .context("vendored spin version")?
                    .to_owned();
                (
                    "tracing-core spin",
                    "MIT",
                    "src/spin",
                    version,
                    vec!["LICENSE"],
                )
            }
            "rust-stemmers" => (
                "rust-stemmers algorithms",
                "BSD-3-Clause",
                "algorithms",
                parent.version.clone(),
                vec!["LICENSE"],
            ),
            _ => return Ok(Vec::new()),
        };
    let source = parent.source.join(directory);
    Ok(vec![Component {
        id: format!("{}#{directory}", parent.id),
        name: name.into(),
        version,
        licence: licence.into(),
        kind: "vendored",
        shipped: parent.name != "tracing-core" || spin_shipped,
        files: files.into_iter().map(|file| source.join(file)).collect(),
        source,
        attribution: parent.attribution.clone(),
    }])
}

fn npm_components() -> Result<Vec<Component>> {
    let root = Path::new(WEB);
    let lock_bytes = fs::read(root.join("package-lock.json"))?;
    let lock: Value = serde_json::from_slice(&lock_bytes)?;
    let bundle: Value =
        serde_json::from_slice(&fs::read(root.join("dist/bundled-packages.json"))?)?;
    ensure!(
        bundle["lockSha256"] == format!("{:x}", Sha256::digest(&lock_bytes)),
        "web bundle inventory does not match package-lock.json; rebuild the web app"
    );
    let paths = lock["packages"]
        .as_object()
        .context("npm lockfile packages")?;
    let bundled = |key| -> Result<BTreeSet<&str>> {
        Ok(bundle[key]
            .as_array()
            .context("web bundle inventory")?
            .iter()
            .filter_map(Value::as_str)
            .collect())
    };
    let code = bundled("packages")?;
    let fonts = bundled("fonts")?;
    for path in code.union(&fonts) {
        ensure!(
            paths.contains_key(*path),
            "bundled npm package missing from lockfile: {path}"
        );
    }
    paths
        .iter()
        .filter(|(path, _)| !path.is_empty())
        .map(|(path, p)| {
            let name = path
                .rsplit_once("node_modules/")
                .context("npm package path")?
                .1
                .to_owned();
            let version = string(p, "version");
            let font = fonts.contains(path.as_str());
            let shipped = font || code.contains(path.as_str());
            let source = root.join(path);
            Ok(Component {
                id: format!("pkg:npm/{}@{version}", name.replace('@', "%40")),
                name,
                version,
                licence: string(p, "license"),
                kind: if font { "font" } else { "npm" },
                shipped,
                source,
                files: Vec::new(),
                attribution: String::new(),
            })
        })
        .collect()
}

fn toolchain_components() -> Result<Vec<Component>> {
    let output = Command::new("rustc")
        .args(["--print", "sysroot"])
        .output()?;
    ensure!(output.status.success(), "rustc sysroot unavailable");
    let root = PathBuf::from(String::from_utf8(output.stdout)?.trim()).join("share/doc/rust");
    let output = Command::new("rustc").arg("--version").output()?;
    let version = String::from_utf8(output.stdout)?
        .split_whitespace()
        .nth(1)
        .context("rustc version")?
        .to_owned();
    let mut files = vec![root.join("COPYRIGHT-library.html")];
    for licence in [
        "MIT",
        "Apache-2.0",
        "Unicode-3.0",
        "BSD-2-Clause",
        "ISC",
        "LLVM-exception",
    ] {
        files.push(root.join("licenses").join(format!("{licence}.txt")));
    }
    Ok(vec![
        Component {
            id: format!("rust-std@{version}"),
            name: "Rust standard library".into(),
            version,
            licence: "MIT OR Apache-2.0".into(),
            kind: "toolchain",
            shipped: true,
            source: root,
            files,
            attribution: "The Rust Project Developers (https://thanks.rust-lang.org)".into(),
        },
        // The pinned Rust 1.97.1 musl target contains musl 1.2.5.
        Component {
            id: "musl@1.2.5".into(),
            name: "musl".into(),
            version: "1.2.5".into(),
            licence: "MIT".into(),
            kind: "toolchain",
            shipped: true,
            source: PathBuf::from("LICENSES"),
            files: vec![PathBuf::from("LICENSES/musl-1.2.5.txt")],
            attribution: "https://musl.libc.org/".into(),
        },
    ])
}

fn inventory() -> Result<(Vec<Component>, Vec<Value>)> {
    let (mut components, dependencies) = rust_components()?;
    components.extend(npm_components()?);
    components.extend(toolchain_components()?);
    components.sort_by(|a, b| a.id.cmp(&b.id));
    // A package can occur in multiple npm lockfile locations at the same version.
    // It is shipped if any copy contributes to the bundle.
    components.dedup_by(|a, b| {
        if a.id != b.id {
            return false;
        }
        if a.shipped && !b.shipped {
            std::mem::swap(a, b);
        }
        true
    });
    Ok((components, dependencies))
}

fn write(path: &Path, bytes: &[u8]) -> Result<()> {
    if let Some(parent) = path.parent().filter(|p| !p.as_os_str().is_empty()) {
        fs::create_dir_all(parent)?;
    }
    fs::write(path, bytes)?;
    println!("wrote {}", path.display());
    Ok(())
}

pub(super) fn generate_sbom(output: Option<&str>) -> Result<()> {
    let (components, dependencies) = inventory()?;
    let components = components
        .iter()
        .map(Component::bom)
        .collect::<Result<Vec<_>>>()?;
    let mut serial = Sha256::digest(serde_json::to_vec(&(&components, &dependencies))?);
    serial[6] = (serial[6] & 0x0f) | 0x80; // UUID version 8, deterministic custom hash.
    serial[8] = (serial[8] & 0x3f) | 0x80;
    let hex = serial[..16]
        .iter()
        .map(|byte| format!("{byte:02x}"))
        .collect::<String>();
    let serial = format!(
        "urn:uuid:{}-{}-{}-{}-{}",
        &hex[..8],
        &hex[8..12],
        &hex[12..16],
        &hex[16..20],
        &hex[20..32]
    );
    let sbom = json!({
        "$schema": "https://cyclonedx.org/schema/bom-1.6.schema.json", "bomFormat": "CycloneDX", "specVersion": "1.6", "version": 1,
        "serialNumber": serial, "metadata": {"component": {"type": "application", "name": "mcp-context-manager", "version": env!("CARGO_PKG_VERSION")}},
        "components": components, "dependencies": dependencies,
    });
    write(
        Path::new(output.unwrap_or("dist/mcp-context-manager.cdx.json")),
        &serde_json::to_vec_pretty(&sbom)?,
    )
}

fn prepare_npm_sources() -> Result<()> {
    // Release jobs may run the licence check before the web build. On a clean
    // checkout install the locked package sources without running package scripts.
    let root = Path::new(WEB);
    if !root.join("node_modules").is_dir() {
        let status = Command::new("npm")
            .args(["ci", "--ignore-scripts", "--no-audit", "--no-fund"])
            .current_dir(root)
            .status()
            .context("install locked npm package sources for licence notices")?;
        ensure!(
            status.success(),
            "npm ci failed while preparing licence sources"
        );
    }
    Ok(())
}

fn copyright_lines(text: &str) -> impl Iterator<Item = String> + '_ {
    text.lines().filter_map(|line| {
        let line = line.trim().trim_start_matches(['*', '/']).trim();
        if let Some(holder) = line
            .strip_prefix("<p><b>Copyright:</b> ")
            .and_then(|line| line.strip_suffix("</p>"))
        {
            return Some(format!("Copyright: {holder}"));
        }
        let lower = line.to_ascii_lowercase();
        let holder = lower
            .strip_prefix("copyright ")
            .or_else(|| lower.strip_prefix("copyright: "))?;
        // Exclude template placeholders and references to copyright in licence
        // conditions, while accepting holder names without dates or symbols.
        if [
            "<copyright holders>",
            "[yyyy]",
            "{yyyy}",
            "[year]",
            "{year}",
            "<year>",
            "[name of copyright owner]",
            "{name of copyright owner}",
            "[fullname]",
        ]
        .iter()
        .any(|placeholder| holder.contains(placeholder))
            || [
                "notice",
                "holder",
                "holders",
                "license",
                "assignment",
                "protection",
                "and",
                "in",
                "of",
                "law",
                "statement",
                "is",
                "to",
                "owner",
            ]
            .iter()
            .any(|word| holder.split(|c: char| !c.is_ascii_alphabetic()).next() == Some(*word))
        {
            return None;
        }
        Some(line.to_owned())
    })
}

fn notices(components: &[Component]) -> Result<(String, Value)> {
    let mut texts = Vec::<String>::new();
    let mut entries = Vec::new();
    let mut report = String::from("Third-party licence notices\n\n");
    let denied = components
        .iter()
        .filter(|c| c.shipped)
        .filter_map(|c| c.approved().err().map(|error| error.to_string()))
        .collect::<Vec<_>>();
    ensure!(denied.is_empty(), "{}", denied.join("\n"));
    for component in components.iter().filter(|c| c.shipped) {
        let mut references = Vec::new();
        let mut copyright = BTreeSet::new();
        for text in component
            .texts()
            .with_context(|| format!("licence text for {}", component.name))?
        {
            copyright.extend(copyright_lines(&text));
            let index = texts
                .iter()
                .position(|existing| existing == &text)
                .unwrap_or_else(|| {
                    texts.push(text);
                    texts.len() - 1
                });
            references.push(index);
        }
        // sync_wrapper's explicit copyright appears in its library source header.
        if component.kind == "rust" && component.name == "sync_wrapper" {
            let source = fs::read_to_string(component.source.join("src/lib.rs"))?;
            if let Some((header, _)) = source.split_once("*/") {
                copyright.extend(copyright_lines(header));
            }
        }
        let copyright = if copyright.is_empty() {
            let attribution = if matches!(component.kind, "npm" | "font") {
                let package = component.npm_metadata()?;
                format!(
                    "Authors: {}; Repository: {}",
                    package["author"], package["repository"]
                )
            } else {
                component.attribution.clone()
            };
            format!("No copyright notice supplied. {attribution}")
        } else {
            copyright.into_iter().collect::<Vec<_>>().join("\n")
        };
        report.push_str(&format!(
            "{} {} ({})\n{}\nLicence texts: {}\n\n",
            component.name,
            component.version,
            component.licence,
            copyright,
            references
                .iter()
                .map(|i| (i + 1).to_string())
                .collect::<Vec<_>>()
                .join(", ")
        ));
        entries.push(json!({"id": component.id, "name": component.name, "version": component.version, "license": component.licence, "copyright": copyright, "texts": references}));
    }
    for (index, text) in texts.iter().enumerate() {
        report.push_str(&format!(
            "\n===== Licence text {} =====\n\n{text}\n",
            index + 1
        ));
    }
    Ok((report, json!({"components": entries, "texts": texts})))
}

pub(super) fn generate_notices(output: Option<&str>) -> Result<()> {
    let path = Path::new(output.context("notices requires an output text file")?);
    ensure!(
        path != path.with_extension("json"),
        "text and JSON notices must have distinct output paths"
    );
    let (components, _) = inventory()?;
    prepare_npm_sources()?;
    let (text, json) = notices(&components)?;
    write(path, text.as_bytes())?;
    write(
        &path.with_extension("json"),
        &serde_json::to_vec_pretty(&json)?,
    )
}

pub(super) fn license_check() -> Result<()> {
    let (components, _) = inventory()?;
    prepare_npm_sources()?;
    notices(&components)?;
    println!("all shipped dependency licence expressions and texts are approved");
    Ok(())
}

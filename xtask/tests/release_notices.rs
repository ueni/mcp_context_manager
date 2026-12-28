use std::{
    collections::BTreeSet,
    fs,
    path::{Path, PathBuf},
    process::{Command, Output},
    time::{SystemTime, UNIX_EPOCH},
};

use serde_json::{Value, json};
use sha2::{Digest, Sha256};

struct Fixture(PathBuf);

impl Fixture {
    fn new() -> Self {
        let unique = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap()
            .as_nanos();
        let root =
            std::env::temp_dir().join(format!("xtask-notices-{}-{unique}", std::process::id()));
        fs::create_dir_all(&root).unwrap();
        Self(root)
    }

    fn write(&self, path: &str, content: impl AsRef<[u8]>) {
        let path = self.0.join(path);
        fs::create_dir_all(path.parent().unwrap()).unwrap();
        fs::write(path, content).unwrap();
    }

    fn json(&self, path: &str) -> Value {
        serde_json::from_slice(&fs::read(self.0.join(path)).unwrap()).unwrap()
    }

    fn run(&self, args: &[&str]) -> Output {
        Command::new(env!("CARGO_BIN_EXE_xtask"))
            .current_dir(&self.0)
            .args(args)
            .output()
            .unwrap()
    }

    fn populate(&self, licence: &str, text: Option<&str>) {
        self.write("Cargo.toml", "[package]\nname = 'contextd'\nversion = '1.0.0'\nedition = '2024'\nlicense = 'MIT'\n[dev-dependencies]\nfixture-test = { path = 'test-crate' }\n");
        self.write("src/main.rs", "fn main() {}\n");
        self.write("test-crate/Cargo.toml", "[package]\nname = 'fixture-test'\nversion = '1.0.0'\nedition = '2024'\nlicense = 'GPL-3.0-only'\n");
        self.write("test-crate/src/lib.rs", "");
        self.write(
            "LICENSE",
            "Copyright (c) 2026 Fixture\nFixture licence text\n",
        );
        self.write("LICENSES/musl-1.2.5.txt", "Fixture musl licence text\n");
        let lock = json!({"packages": {
            "": {"name": "fixture", "version": "1.0.0"},
            "node_modules/react": {"version": "1.0.0", "license": licence},
            "node_modules/@fontsource/ibm-plex-mono": {"version": "1.0.0", "license": "OFL-1.1"},
            "node_modules/unused": {"version": "1.0.0", "license": "GPL-3.0-only"}
        }})
        .to_string();
        self.write("src/contextd/web/package-lock.json", &lock);
        self.write(
            "src/contextd/web/dist/bundled-packages.json",
            json!({
                "lockSha256": format!("{:x}", Sha256::digest(lock.as_bytes())),
                "packages": ["node_modules/react"],
                "fonts": ["node_modules/@fontsource/ibm-plex-mono"]
            })
            .to_string(),
        );
        self.write(
            "src/contextd/web/node_modules/react/package.json",
            json!({"name": "react", "version": "1.0.0"}).to_string(),
        );
        if let Some(text) = text {
            self.write("src/contextd/web/node_modules/react/LICENSE", text);
        }
        self.write(
            "src/contextd/web/node_modules/@fontsource/ibm-plex-mono/package.json",
            json!({"name": "@fontsource/ibm-plex-mono", "version": "1.0.0"}).to_string(),
        );
        self.write(
            "src/contextd/web/node_modules/@fontsource/ibm-plex-mono/LICENSE",
            "Copyright (c) 2017 IBM\nFont licence text\n",
        );
        let output = Command::new("cargo")
            .args(["generate-lockfile", "--offline"])
            .current_dir(&self.0)
            .output()
            .unwrap();
        success(output);
    }
}

impl Drop for Fixture {
    fn drop(&mut self) {
        fs::remove_dir_all(&self.0).unwrap();
    }
}

fn success(output: Output) {
    assert!(
        output.status.success(),
        "{}",
        String::from_utf8_lossy(&output.stderr)
    );
}

fn component<'a>(sbom: &'a Value, name: &str) -> &'a Value {
    sbom["components"]
        .as_array()
        .unwrap()
        .iter()
        .find(|c| c["name"] == name)
        .unwrap_or_else(|| panic!("missing {name}"))
}

#[test]
fn sbom_contains_real_release_components_and_is_deterministic() {
    let temp = Fixture::new();
    let root = Path::new(env!("CARGO_MANIFEST_DIR")).parent().unwrap();
    for name in ["first.json", "second.json"] {
        success(
            Command::new(env!("CARGO_BIN_EXE_xtask"))
                .current_dir(root)
                .arg("sbom")
                .arg(temp.0.join(name))
                .output()
                .unwrap(),
        );
    }
    assert_eq!(
        fs::read(temp.0.join("first.json")).unwrap(),
        fs::read(temp.0.join("second.json")).unwrap()
    );
    let sbom = temp.json("first.json");
    for name in [
        "serde",
        "react",
        "tailwindcss",
        "vite",
        "@fontsource/ibm-plex-mono",
        "LMDB",
        "Rust standard library",
        "musl",
    ] {
        assert_eq!(component(&sbom, name)["scope"], "required", "{name}");
    }
    for name in [
        "xtask",
        "serde_derive",
        "vitest",
        "client-only",
        "embedded-io",
    ] {
        assert_eq!(component(&sbom, name)["scope"], "excluded", "{name}");
    }
    let spin = component(&sbom, "tracing-core spin");
    assert_eq!(spin["version"], "0.5.2");
    assert_eq!(spin["scope"], "excluded");
    let spin_licence = &spin["licenses"][0]["license"];
    assert_eq!(spin_licence["id"], "MIT");
    assert!(
        spin_licence["text"]["content"]
            .as_str()
            .unwrap()
            .contains("Permission is hereby granted")
    );
    let serial = sbom["serialNumber"]
        .as_str()
        .unwrap()
        .strip_prefix("urn:uuid:")
        .unwrap();
    let groups = serial.split('-').collect::<Vec<_>>();
    assert_eq!(
        groups.iter().map(|g| g.len()).collect::<Vec<_>>(),
        [8, 4, 4, 4, 12]
    );
    assert!(
        groups
            .iter()
            .all(|g| g.bytes().all(|c| c.is_ascii_hexdigit()))
    );
    assert!(matches!(groups[3].as_bytes()[0], b'8' | b'9' | b'a' | b'b'));
}

#[test]
fn notices_cover_shipped_components_and_deduplicate_text() {
    let fixture = Fixture::new();
    let shared = "Copyright (c) 2026 Fixture\nFixture licence text\n";
    fixture.populate("MIT", Some(shared));
    success(fixture.run(&["sbom", "bom.json"]));
    success(fixture.run(&["notices", "THIRD-PARTY.txt"]));
    success(fixture.run(&["license-check"]));
    let sbom = fixture.json("bom.json");
    let notices = fixture.json("THIRD-PARTY.json");
    let shipped = sbom["components"]
        .as_array()
        .unwrap()
        .iter()
        .filter(|c| c["scope"] != "excluded")
        .map(|c| c["bom-ref"].as_str().unwrap())
        .collect::<BTreeSet<_>>();
    let entries = notices["components"].as_array().unwrap();
    assert_eq!(
        shipped,
        entries.iter().map(|c| c["id"].as_str().unwrap()).collect()
    );
    let texts = notices["texts"].as_array().unwrap();
    assert_eq!(texts.iter().filter(|text| **text == shared).count(), 1);
    for entry in entries {
        assert!(!entry["copyright"].as_str().unwrap().is_empty());
        for reference in entry["texts"].as_array().unwrap() {
            assert!(
                !texts[reference.as_u64().unwrap() as usize]
                    .as_str()
                    .unwrap()
                    .is_empty()
            );
        }
    }
    assert_eq!(
        fs::read_to_string(fixture.0.join("THIRD-PARTY.txt"))
            .unwrap()
            .matches(shared)
            .count(),
        1
    );
    assert_eq!(component(&sbom, "fixture-test")["scope"], "excluded");
    assert_eq!(component(&sbom, "unused")["scope"], "excluded");
}

#[test]
fn licence_check_names_unapproved_and_missing_text_components() {
    for (licence, text, expected) in [
        ("GPL-3.0-only", Some("fixture"), "unapproved"),
        ("ISC", None, "missing licence text"),
    ] {
        let fixture = Fixture::new();
        fixture.populate(licence, text);
        let output = fixture.run(&["license-check"]);
        assert!(!output.status.success());
        let stderr = String::from_utf8_lossy(&output.stderr);
        assert!(
            stderr.contains("react") && stderr.contains(expected),
            "{stderr}"
        );
    }
}

#[test]
fn notices_use_standard_text_when_source_omits_it() {
    let fixture = Fixture::new();
    fixture.populate("MIT OR Apache-2.0", None);
    let standard = "Copyright [yyyy] [name of copyright owner]\nCopyright {yyyy} {name of copyright owner}\nStandard MIT text\n";
    fixture.write("LICENSES/MIT.txt", standard);
    success(fixture.run(&["notices", "notices.txt"]));
    let report = fixture.json("notices.json");
    let entry = component(&report, "react");
    assert!(
        entry["copyright"]
            .as_str()
            .unwrap()
            .contains("No copyright notice supplied")
    );
    let index = entry["texts"][0].as_u64().unwrap() as usize;
    assert_eq!(report["texts"][index], standard);
}

#[test]
fn attribution_only_files_require_and_preserve_standard_licence_text() {
    for filename in ["COPYRIGHT", "NOTICE"] {
        let fixture = Fixture::new();
        fixture.populate("ISC", None);
        let attribution = "Copyright 2026 Example\n";
        fixture.write(
            &format!("src/contextd/web/node_modules/react/{filename}"),
            attribution,
        );
        let output = fixture.run(&["license-check"]);
        assert!(!output.status.success());
        let stderr = String::from_utf8_lossy(&output.stderr);
        assert!(
            stderr.contains("react") && stderr.contains("missing licence text"),
            "{stderr}"
        );
        let standard = "ISC licence terms fixture\n";
        fixture.write("LICENSES/ISC.txt", standard);
        success(fixture.run(&["license-check"]));
        success(fixture.run(&["notices", "notices.txt"]));
        let report = fixture.json("notices.json");
        let entry = component(&report, "react");
        assert_eq!(entry["copyright"], attribution.trim());
        let texts = entry["texts"]
            .as_array()
            .unwrap()
            .iter()
            .map(|index| {
                report["texts"][index.as_u64().unwrap() as usize]
                    .as_str()
                    .unwrap()
            })
            .collect::<BTreeSet<_>>();
        assert_eq!(texts, BTreeSet::from([attribution, standard]));
    }
}

#[test]
fn notices_preserve_real_licence_terms_and_copyright_holders() {
    let fixture = Fixture::new();
    fixture.populate("MIT", Some("Fixture MIT licence text\n"));
    // Use the actual pinned package sources while keeping the npm fixture offline.
    let manifest = fs::read_to_string(fixture.0.join("Cargo.toml")).unwrap();
    fixture.write("Cargo.toml", format!("{manifest}\n[dependencies]\nfastdivide = '=0.4.2'\nsketches-ddsketch = '=0.4.0'\nutf8_iter = '=1.0.4'\nsync_wrapper = '=1.0.2'\ntracing-core = {{ version = '=0.1.36', default-features = false }}\n"));
    success(
        Command::new("cargo")
            .args(["generate-lockfile", "--offline"])
            .current_dir(&fixture.0)
            .output()
            .unwrap(),
    );
    success(fixture.run(&["notices", "notices.txt"]));
    success(fixture.run(&["sbom", "bom.json"]));
    let report = fixture.json("notices.json");
    let fastdivide = component(&report, "fastdivide");
    let terms = fastdivide["texts"]
        .as_array()
        .unwrap()
        .iter()
        .map(|index| {
            report["texts"][index.as_u64().unwrap() as usize]
                .as_str()
                .unwrap()
        })
        .collect::<Vec<_>>();
    for snippet in [
        "Source code in this directory is available under the",
        "Permission is hereby granted, free of charge",
        "Permission is granted to anyone to use this software for any purpose",
    ] {
        assert!(
            terms.iter().any(|text| text.contains(snippet)),
            "missing fastdivide text: {snippet}"
        );
    }
    assert_eq!(
        component(&report, "sketches-ddsketch")["copyright"],
        "Copyright [2019] [Mike Heffner]"
    );
    assert_eq!(
        component(&report, "utf8_iter")["copyright"],
        "Copyright Mozilla Foundation"
    );
    assert_eq!(
        component(&report, "sync_wrapper")["copyright"],
        "Copyright 2020 Actyx AG"
    );
    let sbom = fixture.json("bom.json");
    let spin = component(&sbom, "tracing-core spin");
    assert_eq!(spin["scope"], "required");
    assert_eq!(spin["version"], "0.5.2");
    assert_eq!(component(&report, "tracing-core spin")["version"], "0.5.2");
}

#[test]
fn dotted_licence_files_preserve_package_terms_and_attribution() {
    for licence in ["ISC", "MIT", "Apache-2.0", "0BSD"] {
        let fixture = Fixture::new();
        fixture.populate(licence, None);
        fixture.write("LICENSES/MIT.txt", "Generic MIT template\n");
        let holder = "Copyright 2026 Example";
        let source = format!("{holder}\nPackage-specific {licence} terms\n");
        fixture.write(
            &format!("src/contextd/web/node_modules/react/LICENSE.{licence}"),
            &source,
        );
        success(fixture.run(&["license-check"]));
        success(fixture.run(&["notices", "notices.txt"]));
        let report = fixture.json("notices.json");
        let entry = component(&report, "react");
        assert_eq!(entry["copyright"], holder, "{licence}");
        let references = entry["texts"].as_array().unwrap();
        assert_eq!(references.len(), 1);
        let index = references[0].as_u64().unwrap() as usize;
        assert_eq!(report["texts"][index], source);
        assert!(
            fs::read_to_string(fixture.0.join("notices.txt"))
                .unwrap()
                .contains(&source)
        );
    }
}

#[test]
fn licence_named_source_files_are_not_licence_documents() {
    for filename in [
        "check-license.js",
        "license-check.js",
        "LICENSE.ISC.js",
        "copyright.py",
    ] {
        let fixture = Fixture::new();
        fixture.populate("ISC", None);
        let source = "// Executable package script\n";
        fixture.write(
            &format!("src/contextd/web/node_modules/react/{filename}"),
            source,
        );
        let output = fixture.run(&["license-check"]);
        assert!(!output.status.success(), "accepted {filename}");
        let stderr = String::from_utf8_lossy(&output.stderr);
        assert!(
            stderr.contains("react") && stderr.contains("missing licence text"),
            "{stderr}"
        );
        let standard = "ISC licence terms fixture\n";
        fixture.write("LICENSES/ISC.txt", standard);
        success(fixture.run(&["notices", "notices.txt"]));
        let report = fixture.json("notices.json");
        let entry = component(&report, "react");
        let references = entry["texts"].as_array().unwrap();
        assert_eq!(references.len(), 1);
        assert_eq!(
            report["texts"][references[0].as_u64().unwrap() as usize],
            standard
        );
    }
}

use std::{env, fs, path::PathBuf};

fn main() {
    println!("cargo:rerun-if-env-changed=MCP_NOTICES_FILE");
    let out = PathBuf::from(env::var_os("OUT_DIR").expect("Cargo output directory"));
    let source = env::var_os("MCP_NOTICES_FILE").map(PathBuf::from);
    for extension in ["txt", "json"] {
        let destination = out.join(format!("THIRD-PARTY.{extension}"));
        if let Some(source) = &source {
            let source = if extension == "txt" {
                source.clone()
            } else {
                source.with_extension(extension)
            };
            println!("cargo:rerun-if-changed={}", source.display());
            fs::copy(&source, &destination).expect("copy generated release licence notices");
        } else {
            fs::write(destination, []).expect("write empty licence notices");
        }
    }
}

use std::{env, fs, path::PathBuf};

fn main() {
    let manifest_dir = PathBuf::from(env::var("CARGO_MANIFEST_DIR").expect("manifest dir"));
    let dir = manifest_dir.join("../../manifests/herdr");
    println!("cargo:rerun-if-changed={}", dir.display());
    let mut files: Vec<String> = fs::read_dir(&dir)
        .expect("manifests/herdr directory")
        .filter_map(|entry| entry.ok())
        .filter(|entry| {
            entry
                .file_type()
                .map(|kind| kind.is_file())
                .unwrap_or(false)
        })
        .filter_map(|entry| entry.file_name().into_string().ok())
        .filter(|name| {
            let lower = name.to_ascii_lowercase();
            lower.ends_with(".toml") && lower != "index.toml"
        })
        .collect();
    files.sort();
    let mut generated = String::from("pub(crate) const BUNDLED_MANIFESTS: &[(&str, &str)] = &[\n");
    for name in files {
        let path = dir.join(&name);
        generated.push_str(&format!(
            "    ({:?}, include_str!({:?})),\n",
            name,
            path.to_string_lossy()
        ));
    }
    generated.push_str("];\n");
    let out = PathBuf::from(env::var("OUT_DIR").expect("out dir")).join("bundled_manifests.rs");
    fs::write(out, generated).expect("write bundled manifests");
}

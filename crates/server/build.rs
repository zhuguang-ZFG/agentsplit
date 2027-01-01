use std::{
    env, fs,
    path::{Path, PathBuf},
};

fn generate_mcp_instructions(manifest_dir: &Path) -> String {
    let path = manifest_dir
        .parent()
        .expect("crates directory")
        .parent()
        .expect("repository root")
        .join("src")
        .join("mcp-instructions.js");
    println!("cargo:rerun-if-changed={}", path.display());
    let source = fs::read_to_string(&path).expect("src/mcp-instructions.js");
    let marker = "export const SERVER_INSTRUCTIONS = [";
    let start = source.find(marker).expect("SERVER_INSTRUCTIONS array") + marker.len();
    let rest = &source[start..];
    let end = rest
        .find("].join('\\n');")
        .expect("SERVER_INSTRUCTIONS join");
    let mut lines = Vec::new();
    let mut chars = rest[..end].chars().peekable();
    while let Some(ch) = chars.next() {
        if ch.is_whitespace() || ch == ',' {
            continue;
        }
        assert_eq!(ch, '\'', "unexpected MCP instruction token: {ch:?}");
        let mut value = String::new();
        let mut closed = false;
        while let Some(ch) = chars.next() {
            if ch == '\\' {
                let escaped = chars.next().expect("escaped MCP instruction character");
                match escaped {
                    'n' => value.push('\n'),
                    'r' => value.push('\r'),
                    't' => value.push('\t'),
                    other => value.push(other),
                }
            } else if ch == '\'' {
                closed = true;
                break;
            } else {
                value.push(ch);
            }
        }
        assert!(closed, "unterminated MCP instruction literal");
        lines.push(value);
    }
    lines.join("\n")
}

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
    let out_dir = PathBuf::from(env::var("OUT_DIR").expect("out dir"));
    fs::write(out_dir.join("bundled_manifests.rs"), generated).expect("write bundled manifests");
    fs::write(
        out_dir.join("mcp-instructions.txt"),
        generate_mcp_instructions(&manifest_dir),
    )
    .expect("write MCP instructions");
}

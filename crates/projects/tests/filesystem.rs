use agentsplit_projects::{files, scripts, search};
use serde_json::json;
use std::{
    fs,
    sync::{Arc, Barrier},
};

#[test]
fn file_round_trip_preserves_bom_permissions_and_rejects_stale_writes() {
    let temporary = tempfile::tempdir().unwrap();
    let root = temporary.path();
    let file = root.join("中文.txt");
    fs::write(&file, "\u{feff}原文\r\n").unwrap();
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        fs::set_permissions(&file, fs::Permissions::from_mode(0o640)).unwrap();
    }
    let initial = files::read(root, "中文.txt", usize::MAX).unwrap();
    assert_eq!(initial["content"], "\u{feff}原文\r\n");
    assert_eq!(initial["encoding"], "utf-8-bom");
    assert_eq!(initial["editable"], true);
    let saved = files::write(
        root,
        "中文.txt",
        "更新\r\n",
        initial["hash"].as_str().unwrap(),
        false,
    )
    .unwrap();
    assert_eq!(fs::read(&file).unwrap(), "\u{feff}更新\r\n".as_bytes());
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        assert_eq!(
            fs::metadata(&file).unwrap().permissions().mode() & 0o777,
            0o640
        );
    }
    assert_eq!(
        files::write(
            root,
            "中文.txt",
            "覆盖",
            initial["hash"].as_str().unwrap(),
            false
        )
        .unwrap_err()
        .code,
        "FILE_CHANGED"
    );
    assert_eq!(
        files::read(root, "中文.txt", 1024).unwrap()["hash"],
        saved["hash"]
    );
    assert!(!fs::read_dir(root).unwrap().any(|entry| {
        entry
            .unwrap()
            .file_name()
            .to_string_lossy()
            .ends_with(".tmp")
    }));
}

#[test]
fn read_limits_binary_and_non_utf8_files_stay_read_only() {
    let temporary = tempfile::tempdir().unwrap();
    let root = temporary.path();
    fs::write(root.join("binary"), [0, 1, 2]).unwrap();
    assert_eq!(files::read(root, "binary", 100).unwrap()["binary"], true);
    assert_eq!(
        files::write(root, "binary", "text", "", false)
            .unwrap_err()
            .code,
        "BINARY_FILE"
    );
    fs::write(root.join("legacy"), [0x82, 0xa0]).unwrap();
    let legacy = files::read(root, "legacy", 100).unwrap();
    assert_eq!(legacy["encoding"], "unknown");
    assert_eq!(legacy["editable"], false);
    assert_eq!(
        files::write(root, "legacy", "text", "", true)
            .unwrap_err()
            .code,
        "UNSUPPORTED_ENCODING"
    );
    fs::write(root.join("unicode"), "你好").unwrap();
    let preview = files::read(root, "unicode", 4).unwrap();
    assert_eq!(preview["encoding"], "utf-8");
    assert_eq!(preview["editable"], false);
    assert!(preview["hash"].is_null());
}

#[test]
fn traversal_absolute_and_missing_paths_never_escape_project() {
    let temporary = tempfile::tempdir().unwrap();
    let root = temporary.path().join("project");
    fs::create_dir(&root).unwrap();
    fs::write(temporary.path().join("outside"), "private").unwrap();
    for path in [
        "../outside",
        "..\\outside",
        "/outside",
        "C:outside",
        "C:\\outside",
        "\\\\server\\share",
        "x\0y",
    ] {
        assert!(files::read(&root, path, 1024).is_err(), "{path}");
        assert!(
            files::write(&root, path, "overwrite", "", true).is_err(),
            "{path}"
        );
    }
    assert_eq!(
        files::read(&root, "missing", 1024).unwrap_err().code,
        "FILE_NOT_FOUND"
    );
    assert_eq!(
        fs::read_to_string(temporary.path().join("outside")).unwrap(),
        "private"
    );
}

#[cfg(unix)]
#[test]
fn symlink_files_and_ancestors_cannot_escape_project() {
    use std::os::unix::fs::symlink;
    let temporary = tempfile::tempdir().unwrap();
    let root = temporary.path().join("project");
    fs::create_dir(&root).unwrap();
    fs::write(temporary.path().join("outside"), "private").unwrap();
    symlink(temporary.path().join("outside"), root.join("link")).unwrap();
    symlink(temporary.path(), root.join("parent")).unwrap();
    for path in ["link", "parent/outside"] {
        assert!(files::read(&root, path, 1024).is_err());
        assert!(files::write(&root, path, "overwrite", "", true).is_err());
    }
    assert_eq!(
        fs::read_to_string(temporary.path().join("outside")).unwrap(),
        "private"
    );
}

#[test]
fn concurrent_saves_with_same_hash_allow_exactly_one_writer() {
    let temporary = tempfile::tempdir().unwrap();
    fs::write(temporary.path().join("shared.txt"), "original").unwrap();
    let expected = files::read(temporary.path(), "shared.txt", 1024).unwrap()["hash"]
        .as_str()
        .unwrap()
        .to_string();
    let barrier = Arc::new(Barrier::new(8));
    let handles: Vec<_> = (0..8)
        .map(|i| {
            let barrier = barrier.clone();
            let expected = expected.clone();
            let root = temporary.path().to_path_buf();
            std::thread::spawn(move || {
                barrier.wait();
                files::write(
                    &root,
                    "shared.txt",
                    &format!("writer-{i}"),
                    &expected,
                    false,
                )
            })
        })
        .collect();
    let results: Vec<_> = handles
        .into_iter()
        .map(|handle| handle.join().unwrap())
        .collect();
    assert_eq!(results.iter().filter(|result| result.is_ok()).count(), 1);
    assert!(
        results
            .iter()
            .filter_map(|result| result.as_ref().err())
            .all(|error| error.code == "FILE_CHANGED")
    );
}

#[test]
fn tree_and_search_obey_ignores_filters_and_advancing_pagination() {
    let temporary = tempfile::tempdir().unwrap();
    let root = temporary.path();
    fs::create_dir(root.join("src")).unwrap();
    fs::create_dir(root.join("node_modules")).unwrap();
    fs::create_dir(root.join(".git")).unwrap();
    fs::write(root.join(".gitignore"), "ignored.txt\n").unwrap();
    fs::write(root.join("ignored.txt"), "needle").unwrap();
    fs::write(root.join("node_modules/hidden.txt"), "needle").unwrap();
    fs::write(root.join("src/one.txt"), "needle one\nneedle two\n").unwrap();
    fs::write(root.join("src/two.rs"), "needle other\n").unwrap();
    let tree = files::tree(root, "", 200).unwrap();
    assert!(
        tree["entries"]
            .as_array()
            .unwrap()
            .iter()
            .all(|item| item["name"] != "node_modules" && item["name"] != ".git")
    );
    let mut options = search::Options {
        include: "src/**".into(),
        file_type: ".txt".into(),
        limit: 1,
        ..Default::default()
    };
    let first = search::search(root, "NEEDLE", &options).unwrap();
    assert_eq!(first["results"][0]["path"], "src/one.txt");
    assert_eq!(first["results"][0]["line"], 1);
    assert_eq!(first["hasMore"], true);
    options.offset = first["nextOffset"].as_u64().unwrap() as usize;
    let second = search::search(root, "NEEDLE", &options).unwrap();
    assert_eq!(second["results"][0]["line"], 2);
    assert_eq!(second["hasMore"], false);
    options.regex = true;
    assert_eq!(
        search::search(root, "[", &options).unwrap_err().code,
        "INVALID_REGEX"
    );
}

#[test]
fn script_catalog_merges_runners_and_only_resolves_valid_existing_names() {
    let temporary = tempfile::tempdir().unwrap();
    let root = temporary.path();
    fs::write(root.join("package.json"),json!({"name":"native","packageManager":"pnpm@10","scripts":{"test":"node test.js","bad;touch":"unsafe"}}).to_string()).unwrap();
    fs::write(
        root.join("deno.jsonc"),
        "{ // tasks\n\"tasks\":{\"test\":\"deno test --allow-net=http://localhost\",},}",
    )
    .unwrap();
    fs::write(
        root.join("Makefile"),
        ".PHONY: test\ntest:\n\techo test\nother:: dep\nvariable:=bad\n",
    )
    .unwrap();
    fs::write(
        root.join("justfile"),
        "test:\n    echo test\nvalue := 'bad'\n",
    )
    .unwrap();
    let info = scripts::read(root).unwrap();
    assert_eq!(info["sources"].as_array().unwrap().len(), 4);
    assert_eq!(info["scripts"].as_array().unwrap().len(), 5);
    assert_eq!(info["skipped"], 1);
    assert_eq!(
        scripts::resolve(root, "test").unwrap()["command"],
        "pnpm run test"
    );
    assert_eq!(
        scripts::resolve(root, "make:test").unwrap()["command"],
        "make test"
    );
    assert_eq!(
        scripts::resolve(root, "deno:test").unwrap()["command"],
        "deno task test"
    );
    assert_eq!(
        scripts::resolve(root, "test;rm").unwrap_err().code,
        "INVALID_SCRIPT_NAME"
    );
    assert_eq!(
        scripts::resolve(root, "missing").unwrap_err().code,
        "SCRIPT_NOT_FOUND"
    );
}

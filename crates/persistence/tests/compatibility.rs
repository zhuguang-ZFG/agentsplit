use agentsplit_persistence::{JsonStore, StoreError, StoreSpec};
use serde_json::{Value, json};
use std::{fs, path::Path, sync::Arc, thread};

fn store(file: &Path) -> JsonStore {
    JsonStore::new(StoreSpec::new(file, json!({"count":0}))).unwrap()
}

#[test]
fn old_data_fixtures_survive_round_trip_without_losing_unknown_fields() {
    let fixtures =
        Path::new(env!("CARGO_MANIFEST_DIR")).join("../../docs/rewrite/r0/fixtures/v0.1.35");
    let temporary = tempfile::tempdir().unwrap();
    let mut checked = 0;
    for entry in fs::read_dir(fixtures).unwrap() {
        let file = entry.unwrap().path();
        if file.extension().and_then(|value| value.to_str()) != Some("json") {
            continue;
        }
        let expected: Value = serde_json::from_slice(&fs::read(&file).unwrap()).unwrap();
        let destination = temporary.path().join(file.file_name().unwrap());
        fs::copy(file, &destination).unwrap();
        let data = store(&destination);
        assert_eq!(data.read().unwrap(), expected);
        data.write(expected.clone()).unwrap();
        assert_eq!(data.read().unwrap(), expected);
        checked += 1;
    }
    assert_eq!(checked, 10, "Every frozen JSON fixture must be exercised");
}

#[test]
fn independent_handles_serialize_read_modify_write_operations() {
    let temporary = tempfile::tempdir().unwrap();
    let file = temporary.path().join("shared.json");
    let handles: Vec<_> = (0..8)
        .map(|_| {
            let store = store(&file);
            thread::spawn(move || {
                for _ in 0..20 {
                    store
                        .update(|mut value| {
                            value["count"] = (value["count"].as_u64().unwrap() + 1).into();
                            Ok(value)
                        })
                        .unwrap();
                }
            })
        })
        .collect();
    for handle in handles {
        handle.join().unwrap();
    }
    assert_eq!(store(&file).read().unwrap()["count"], 160);
}

#[test]
fn migration_creates_exact_backup_and_rollback_restores_original_bytes() {
    let temporary = tempfile::tempdir().unwrap();
    let file = temporary.path().join("tasks.json");
    let original = "{\n  \"version\": 1, \"tasks\": [], \"futureField\": \"保留\"\n}\n";
    fs::write(&file, original).unwrap();
    let mut spec = StoreSpec::new(&file, json!({"tasks":[]}));
    spec.version = Some(3);
    spec.migrations.insert(
        1,
        Arc::new(|mut value| {
            value["activity"] = json!([]);
            Ok(value)
        }),
    );
    spec.migrations.insert(
        2,
        Arc::new(|mut value| {
            value["review"] = json!({});
            Ok(value)
        }),
    );
    let data = JsonStore::new(spec).unwrap();
    let migrated = data.read().unwrap();
    assert_eq!(migrated["version"], 3);
    assert_eq!(migrated["futureField"], "保留");
    assert_eq!(
        data.read().unwrap(),
        migrated,
        "Migration must be idempotent"
    );
    assert_eq!(
        fs::read_to_string(file.with_extension("json.bak-v1")).unwrap(),
        original
    );
    data.rollback(1).unwrap();
    assert_eq!(fs::read_to_string(&file).unwrap(), original);
}

#[test]
fn failed_migration_and_validation_leave_original_untouched() {
    for missing in [true, false] {
        let temporary = tempfile::tempdir().unwrap();
        let file = temporary.path().join("data.json");
        let original = br#"{"version":1,"data":"old"}"#;
        fs::write(&file, original).unwrap();
        let mut spec = StoreSpec::new(&file, json!({}));
        spec.version = Some(2);
        if !missing {
            spec.migrations.insert(
                1,
                Arc::new(|_| Err(StoreError::new("VALIDATION", 400, "rejected"))),
            );
        }
        let error = JsonStore::new(spec).unwrap().read().unwrap_err();
        assert_eq!(
            error.code,
            if missing {
                "STORE_MIGRATION_MISSING"
            } else {
                "VALIDATION"
            }
        );
        assert_eq!(fs::read(&file).unwrap(), original);
    }
}

#[test]
fn conflicting_or_incomplete_backup_prevents_migration() {
    let temporary = tempfile::tempdir().unwrap();
    let file = temporary.path().join("data.json");
    let original = br#"{"version":1,"data":"old"}"#;
    fs::write(&file, original).unwrap();
    fs::write(file.with_extension("json.bak-v1"), b"{partial").unwrap();
    let mut spec = StoreSpec::new(&file, json!({}));
    spec.version = Some(2);
    spec.migrations.insert(1, Arc::new(Ok));
    let data = JsonStore::new(spec).unwrap();
    assert_eq!(data.read().unwrap_err().code, "STORE_BACKUP_CONFLICT");
    assert_eq!(fs::read(&file).unwrap(), original);
    fs::write(file.with_extension("json.bak-v1"), original).unwrap();
    assert_eq!(data.read().unwrap()["version"], 2);
    data.rollback(1).unwrap();
    assert_eq!(fs::read(&file).unwrap(), original);
}

#[test]
fn future_or_invalid_versions_are_rejected_without_quarantine() {
    for version in [json!(99), json!(0), json!(-1), json!(1.5), json!("2")] {
        let temporary = tempfile::tempdir().unwrap();
        let file = temporary.path().join("data.json");
        let original = serde_json::to_vec(&json!({"version":version})).unwrap();
        fs::write(&file, &original).unwrap();
        let mut spec = StoreSpec::new(&file, json!({}));
        spec.version = Some(2);
        let error = JsonStore::new(spec).unwrap().read().unwrap_err();
        assert_eq!(error.status, 409);
        assert_eq!(fs::read(&file).unwrap(), original);
    }
}

#[test]
fn corrupt_data_is_preserved_in_quarantine() {
    for corrupt in ["{invalid", "[]", "null"] {
        let temporary = tempfile::tempdir().unwrap();
        let file = temporary.path().join("data.json");
        fs::write(&file, corrupt).unwrap();
        let data = store(&file);
        assert_eq!(data.read().unwrap(), json!({"count":0}));
        assert!(!file.exists());
        let quarantine: Vec<_> = fs::read_dir(temporary.path())
            .unwrap()
            .filter_map(|entry| {
                let file = entry.unwrap().path();
                file.file_name()
                    .unwrap()
                    .to_string_lossy()
                    .contains(".corrupt-")
                    .then_some(file)
            })
            .collect();
        assert_eq!(quarantine.len(), 1);
        assert_eq!(fs::read_to_string(&quarantine[0]).unwrap(), corrupt);
    }
}

#[test]
fn quarantine_can_be_disabled() {
    let temporary = tempfile::tempdir().unwrap();
    let file = temporary.path().join("data.json");
    fs::write(&file, "invalid").unwrap();
    let mut spec = StoreSpec::new(&file, json!({}));
    spec.quarantine = false;
    assert_eq!(
        JsonStore::new(spec).unwrap().read().unwrap_err().code,
        "STORE_CORRUPT"
    );
    assert_eq!(fs::read_to_string(file).unwrap(), "invalid");
}

#[test]
fn write_limits_and_validator_failure_preserve_last_good_file() {
    let temporary = tempfile::tempdir().unwrap();
    let file = temporary.path().join("data.json");
    let mut spec = StoreSpec::new(&file, json!({}));
    spec.max_bytes = 64;
    spec.validate = Some(Arc::new(|value| {
        if value["deny"] == true {
            return Err(StoreError::new("VALIDATION", 400, "rejected"));
        }
        Ok(value)
    }));
    let data = JsonStore::new(spec).unwrap();
    data.write(json!({"value":"good"})).unwrap();
    let original = fs::read(&file).unwrap();
    assert_eq!(
        data.write(json!({"deny":true})).unwrap_err().code,
        "VALIDATION"
    );
    assert_eq!(
        data.write(json!({"value":"x".repeat(100)}))
            .unwrap_err()
            .code,
        "STORE_TOO_LARGE"
    );
    assert_eq!(fs::read(&file).unwrap(), original);
    assert!(!fs::read_dir(temporary.path()).unwrap().any(|entry| {
        entry
            .unwrap()
            .path()
            .extension()
            .is_some_and(|extension| extension == "tmp")
    }));
}

#[test]
fn version_is_restamped_when_validator_returns_fresh_object() {
    let temporary = tempfile::tempdir().unwrap();
    let file = temporary.path().join("data.json");
    let mut spec = StoreSpec::new(&file, json!({}));
    spec.version = Some(2);
    spec.validate = Some(Arc::new(|_| Ok(json!({"validated":true}))));
    let data = JsonStore::new(spec).unwrap();
    assert_eq!(data.reset().unwrap(), json!({"validated":true,"version":2}));
    assert_eq!(data.read().unwrap()["version"], 2);
}

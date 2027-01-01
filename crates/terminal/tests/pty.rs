use agentsplit_terminal::{PaneManager, SpawnOptions};
use std::time::{Duration, Instant};

#[test]
fn real_pty_output_replay_screen_and_exit_are_consistent() {
    let temporary = tempfile::tempdir().unwrap();
    let manager = PaneManager::new(2);
    let mut options = SpawnOptions::shell(temporary.path().into());
    #[cfg(windows)]
    {
        options.args = vec![
            "-NoLogo".into(),
            "-NoProfile".into(),
            "-NonInteractive".into(),
            "-Command".into(),
            "[Console]::WriteLine('native_pty_你好'); exit 7".into(),
        ];
    }
    #[cfg(not(windows))]
    {
        options.program = "/bin/sh".into();
        options.args = vec!["-c".into(), "printf 'native_pty_你好\n'; exit 7".into()];
    }
    let pane = manager.spawn(options).unwrap();
    let id = pane["id"].as_str().unwrap();
    let deadline = Instant::now() + Duration::from_secs(15);
    loop {
        let replay = manager.replay(id, None).unwrap();
        let pane = manager.get(id).unwrap();
        if replay.data.contains("native_pty_你好") && pane["running"] == false {
            break;
        }
        assert!(
            Instant::now() < deadline,
            "PTY never produced expected output: {}",
            replay.data
        );
        std::thread::sleep(Duration::from_millis(20));
    }
    let pane = manager.get(id).unwrap();
    assert_eq!(pane["exitCode"], 7);
    assert!(
        manager.screen(id, 120).unwrap()["text"]
            .as_str()
            .unwrap()
            .contains("native_pty_你好")
    );
    let replay = manager.replay(id, None).unwrap();
    assert!(replay.reset);
    assert!(
        manager
            .replay(id, Some(replay.seq))
            .unwrap()
            .data
            .is_empty()
    );
    manager.remove(id).unwrap();
    assert!(manager.list().is_empty());
}

#[test]
fn osc7_output_updates_real_pty_cwd_metadata() {
    let temporary = tempfile::tempdir().unwrap();
    let child = temporary.path().join("child");
    std::fs::create_dir_all(&child).unwrap();
    let manager = PaneManager::new(2);
    let mut options = SpawnOptions::shell(temporary.path().into());
    #[cfg(windows)]
    {
        let uri = child
            .to_string_lossy()
            .replace('\\', "/")
            .replace('\'', "''");
        options.program = "powershell.exe".into();
        options.args = vec![
            "-NoLogo".into(),
            "-NoProfile".into(),
            "-NonInteractive".into(),
            "-Command".into(),
            format!(
                "[Console]::Write([char]27 + ']7;file:///{uri}' + [char]7); [Console]::WriteLine('OSC7_READY_hidden_title'); Start-Sleep -Milliseconds 3000"
            ),
        ];
    }
    #[cfg(not(windows))]
    {
        let uri = child.to_string_lossy().replace('\'', "'\\''");
        options.program = "/bin/sh".into();
        options.args = vec![
            "-c".into(),
            format!(
                "printf '\\033]7;file://{uri}\\007'; printf 'OSC7_READY_hidden_title\\n'; sleep 3"
            ),
        ];
    }
    let pane = manager.spawn(options).unwrap();
    let id = pane["id"].as_str().unwrap().to_string();
    let expected = std::fs::canonicalize(&child)
        .unwrap()
        .to_string_lossy()
        .trim_start_matches("\\\\?\\")
        .to_string();
    let deadline = Instant::now() + Duration::from_secs(15);
    loop {
        let pane = manager.get(&id).unwrap();
        if pane["cwd"] == expected {
            break;
        }
        assert!(Instant::now() < deadline, "OSC 7 never updated cwd: {pane}");
        std::thread::sleep(Duration::from_millis(20));
    }
    manager.close_all();
}

#[test]
fn resize_ownership_follows_latest_input_client_and_releases_on_disconnect() {
    let temporary = tempfile::tempdir().unwrap();
    let manager = PaneManager::new(2);
    let pane = manager
        .spawn(SpawnOptions::shell(temporary.path().into()))
        .unwrap();
    let id = pane["id"].as_str().unwrap().to_string();
    manager
        .resize_with_client(&id, 120, 40, Some("client-a"))
        .unwrap();
    assert_eq!(manager.get(&id).unwrap()["cols"], 120);
    manager
        .write_with_client(&id, "\r", None, Some("client-a"))
        .unwrap();
    manager
        .resize_with_client(&id, 80, 24, Some("client-b"))
        .unwrap();
    let pane = manager.get(&id).unwrap();
    assert_eq!(pane["cols"], 120);
    assert_eq!(pane["rows"], 40);
    manager
        .resize_with_client(&id, 90, 25, Some("client-a"))
        .unwrap();
    assert_eq!(manager.get(&id).unwrap()["cols"], 90);
    manager.release_client_ownership("client-a");
    manager
        .resize_with_client(&id, 80, 24, Some("client-b"))
        .unwrap();
    let pane = manager.get(&id).unwrap();
    assert_eq!(pane["cols"], 80);
    assert_eq!(pane["rows"], 24);
    manager.close_all();
}

#[test]
fn pane_limit_input_locks_and_generation_checks_apply_to_real_sessions() {
    let temporary = tempfile::tempdir().unwrap();
    let manager = PaneManager::new(1);
    let pane = manager
        .spawn(SpawnOptions::shell(temporary.path().into()))
        .unwrap();
    let id = pane["id"].as_str().unwrap();
    assert!(
        manager
            .patch(
                id,
                &serde_json::json!({"title":"changed","inputLocked":"invalid"})
            )
            .is_err()
    );
    assert_eq!(manager.get(id).unwrap()["title"], pane["title"]);
    assert_eq!(
        manager
            .spawn(SpawnOptions::shell(temporary.path().into()))
            .unwrap_err()
            .code,
        "MAX_PANES"
    );
    assert_eq!(
        manager
            .write(id, "echo test\r", Some(999))
            .unwrap_err()
            .code,
        "STALE_GENERATION"
    );
    manager
        .patch(id, &serde_json::json!({"inputLocked":true}))
        .unwrap();
    assert_eq!(
        manager.write(id, "echo test\r", None).unwrap_err().code,
        "INPUT_LOCKED"
    );
    manager.resize(id, 120, 40).unwrap();
    assert_eq!(manager.get(id).unwrap()["cols"], 120);
    manager.close_all();
    assert!(manager.list().is_empty());
}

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

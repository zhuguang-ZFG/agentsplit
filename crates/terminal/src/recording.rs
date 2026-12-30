//! Bounded Asciinema v2 cast recorder (newline-delimited JSON).
//!
//! Legacy reference: `src/asciinema.js` (`createAsciinemaRecorder`).
use serde_json::{Value, json};
use std::{
    collections::VecDeque,
    time::{SystemTime, UNIX_EPOCH},
};

const DEFAULT_MAX_BYTES: usize = 4 * 1024 * 1024;
const DEFAULT_MAX_FRAMES: usize = 200_000;

fn now_ms() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|duration| duration.as_millis() as u64)
        .unwrap_or(0)
}

fn normalize_dims(cols: u16, rows: u16, fallback_cols: u16, fallback_rows: u16) -> (u16, u16) {
    let clamp = |value: u16, fallback: u16, min: u16, max: u16| -> u16 {
        if value == 0 {
            fallback
        } else {
            value.clamp(min, max)
        }
    };
    (
        clamp(cols, fallback_cols, 2, 1000),
        clamp(rows, fallback_rows, 2, 500),
    )
}

fn safe_string(value: &str, max_len: usize) -> String {
    let cleaned: String = value
        .chars()
        .filter(|ch| {
            let code = *ch as u32;
            !(code <= 0x08
                || code == 0x0b
                || code == 0x0c
                || (0x0e..=0x1f).contains(&code)
                || code == 0x7f)
        })
        .collect();
    cleaned.chars().take(max_len).collect()
}

struct Frame {
    t: f64,
    data: String,
    bytes: usize,
}

pub struct CastRecorder {
    started_at_ms: u64,
    width: u16,
    height: u16,
    command: String,
    title: String,
    frames: VecDeque<Frame>,
    bytes: usize,
    truncated: bool,
    closed: bool,
    max_bytes: usize,
    max_frames: usize,
}

impl CastRecorder {
    pub fn new(cols: u16, rows: u16, command: &str, title: &str) -> Self {
        let (width, height) = normalize_dims(cols, rows, 80, 24);
        Self {
            started_at_ms: now_ms(),
            width,
            height,
            command: safe_string(command, 1024),
            title: safe_string(title, 1024),
            frames: VecDeque::new(),
            bytes: 0,
            truncated: false,
            closed: false,
            max_bytes: DEFAULT_MAX_BYTES,
            max_frames: DEFAULT_MAX_FRAMES,
        }
    }

    #[cfg(test)]
    fn with_limits(max_bytes: usize, max_frames: usize) -> Self {
        let mut recorder = Self::new(80, 24, "", "");
        recorder.max_bytes = max_bytes;
        recorder.max_frames = max_frames;
        recorder
    }

    fn frame_bytes(data: &str) -> usize {
        data.len() + 32
    }

    fn trim_to_bounds(&mut self) {
        while !self.frames.is_empty()
            && (self.frames.len() > self.max_frames || self.bytes > self.max_bytes)
        {
            if let Some(dropped) = self.frames.pop_front() {
                self.bytes = self.bytes.saturating_sub(dropped.bytes);
                self.truncated = true;
            }
        }
    }

    pub fn record_output(&mut self, data: &str) {
        if self.closed || data.is_empty() {
            return;
        }
        let elapsed_ms = now_ms().saturating_sub(self.started_at_ms);
        let t = elapsed_ms as f64 / 1000.0;
        let bytes = Self::frame_bytes(data);
        if bytes > self.max_bytes {
            self.truncated = true;
            self.frames.clear();
            self.bytes = 0;
            return;
        }
        self.frames.push_back(Frame {
            t,
            data: data.to_string(),
            bytes,
        });
        self.bytes += bytes;
        self.trim_to_bounds();
    }

    pub fn resize(&mut self, cols: u16, rows: u16) {
        if self.closed {
            return;
        }
        let (width, height) = normalize_dims(cols, rows, self.width, self.height);
        self.width = width;
        self.height = height;
    }

    pub fn set_meta(&mut self, command: Option<&str>, title: Option<&str>) {
        if self.closed {
            return;
        }
        if let Some(command) = command.filter(|value| !value.trim().is_empty()) {
            self.command = safe_string(command, 1024);
        }
        if let Some(title) = title.filter(|value| !value.trim().is_empty()) {
            self.title = safe_string(title, 1024);
        }
    }

    #[allow(dead_code)]
    pub fn close(&mut self) {
        self.closed = true;
    }

    pub fn snapshot(&self) -> Value {
        let frames: Vec<Value> = self
            .frames
            .iter()
            .map(|frame| {
                let time = if frame.t.is_finite() && frame.t >= 0.0 {
                    recording_number(frame.t)
                } else {
                    json!(0)
                };
                json!({"t": time, "data": frame.data})
            })
            .collect();
        json!({
            "startedAtMs": self.started_at_ms,
            "width": self.width,
            "height": self.height,
            "command": self.command,
            "title": self.title,
            "frames": frames,
            "bytes": self.bytes,
            "truncated": self.truncated,
            "closed": self.closed,
        })
    }
}

fn recording_number(value: f64) -> Value {
    if value.fract() == 0.0 && value.abs() <= 9_007_199_254_740_991.0 {
        json!(value as i64)
    } else {
        json!(value)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn records_frames_trims_to_limits_and_clamps_dims() {
        let mut recorder = CastRecorder::with_limits(200, 3);
        recorder.resize(0, 0);
        assert_eq!(recorder.width, 80);
        assert_eq!(recorder.height, 24);
        recorder.resize(1, 999);
        assert_eq!(recorder.width, 2);
        assert_eq!(recorder.height, 500);
        recorder.resize(120, 40);
        assert_eq!(recorder.width, 120);
        assert_eq!(recorder.height, 40);
        recorder.resize(0, 0);
        assert_eq!(recorder.width, 120);
        assert_eq!(recorder.height, 40);

        recorder.record_output("first");
        recorder.record_output("");
        assert_eq!(recorder.frames.len(), 1);
        recorder.record_output("second");
        recorder.record_output("third");
        assert_eq!(recorder.frames.len(), 3);
        assert!(!recorder.truncated);
        recorder.record_output("fourth");
        assert_eq!(recorder.frames.len(), 3);
        assert_eq!(
            recorder.frames.front().map(|frame| frame.data.as_str()),
            Some("second")
        );
        assert!(recorder.truncated);
        recorder.record_output("x".repeat(300).as_str());
        assert_eq!(recorder.frames.len(), 0);
        assert_eq!(recorder.bytes, 0);
        assert!(recorder.truncated);

        let mut recorder = CastRecorder::new(90, 30, "command\there", "title\u{0007}x");
        recorder.set_meta(Some("  cmd  "), Some("  "));
        assert_eq!(recorder.command, "  cmd  ");
        assert_eq!(recorder.title, "titlex");
        recorder.set_meta(Some(""), Some("Next"));
        assert_eq!(recorder.command, "  cmd  ");
        assert_eq!(recorder.title, "Next");
        recorder.record_output("hello");
        let snapshot = recorder.snapshot();
        assert_eq!(snapshot["width"], 90);
        assert_eq!(snapshot["height"], 30);
        assert_eq!(snapshot["command"], "  cmd  ");
        assert_eq!(snapshot["title"], "Next");
        assert_eq!(snapshot["frames"][0]["data"], "hello");
        assert_eq!(snapshot["truncated"], false);
        assert_eq!(snapshot["closed"], false);
        recorder.close();
        recorder.record_output("ignored");
        assert_eq!(recorder.frames.len(), 1);
        assert_eq!(recorder.snapshot()["closed"], true);
    }
}

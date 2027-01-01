//! OSC 133 / 633 shell-integration command marks and replay metadata.
//!
//! Legacy reference: `src/command-marks.js` and `PaneManager` command-mark handling
//! in `src/pane-manager.js`.
use serde_json::{Value, json};
use std::collections::VecDeque;

const MAX_PENDING_CHARS: usize = 4096;
const PREFIXES: [&str; 2] = ["133;", "633;"];
const HISTORY_LIMIT: usize = 100;

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct CommandMark {
    pub kind: char,
    pub exit_code: Option<i64>,
}

impl CommandMark {
    pub fn to_json(&self) -> Value {
        let mut value = json!({ "kind": self.kind.to_string() });
        if self.kind == 'D' {
            value["exitCode"] = json!(self.exit_code);
        }
        value
    }
}

pub fn parse_command_mark_payload(payload: &str) -> Option<CommandMark> {
    let semi = payload.find(';')?;
    let ident = &payload[..semi];
    if ident != "133" && ident != "633" {
        return None;
    }
    let rest = &payload[semi + 1..];
    let mut parts = rest.split(';');
    let kind_text = parts.next().unwrap_or("").trim().to_ascii_uppercase();
    if !matches!(kind_text.as_str(), "A" | "B" | "C" | "D") {
        return None;
    }
    let kind = kind_text.chars().next()?;
    if kind == 'D' {
        let code_text = parts.next().unwrap_or("").trim();
        return Some(CommandMark {
            kind,
            exit_code: parse_exit_code(code_text),
        });
    }
    Some(CommandMark {
        kind,
        exit_code: None,
    })
}

fn parse_exit_code(text: &str) -> Option<i64> {
    let digits = text.strip_prefix('-').unwrap_or(text);
    if digits.is_empty() || digits.len() > 10 || !digits.bytes().all(|byte| byte.is_ascii_digit()) {
        return None;
    }
    let value: i64 = text.parse().ok()?;
    (-2_147_483_648..=2_147_483_647)
        .contains(&value)
        .then_some(value)
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub enum CommandMarkOp {
    Write(String),
    Mark(CommandMark),
}

/// Streaming splitter for OSC 133 / 633 command marks, preserving ordered
/// write and mark operations across PTY chunks.
#[derive(Default, Clone, Debug)]
pub struct CommandMarkScanner {
    pending: String,
}

impl CommandMarkScanner {
    pub(crate) fn is_pending(&self) -> bool {
        !self.pending.is_empty()
    }

    pub fn reset(&mut self) {
        self.pending.clear();
    }

    pub fn flush(&mut self) -> Vec<CommandMarkOp> {
        if self.pending.is_empty() {
            Vec::new()
        } else {
            vec![CommandMarkOp::Write(std::mem::take(&mut self.pending))]
        }
    }

    pub fn push(&mut self, chunk: &str) -> Vec<CommandMarkOp> {
        let mut ops = Vec::new();
        if chunk.is_empty() {
            return ops;
        }
        if self.pending.is_empty() && !chunk.contains("\x1b]") {
            if let Some(stripped) = chunk.strip_suffix('\x1b') {
                if !stripped.is_empty() {
                    ops.push(CommandMarkOp::Write(stripped.to_string()));
                }
                self.pending.push('\x1b');
            } else {
                ops.push(CommandMarkOp::Write(chunk.to_string()));
            }
            return ops;
        }
        let mut buf = std::mem::take(&mut self.pending);
        buf.push_str(chunk);
        let mut text_start = 0usize;
        let mut cursor = 0usize;
        while cursor < buf.len() {
            let Some(relative) = buf[cursor..].find("\x1b]") else {
                break;
            };
            let start = cursor + relative;
            let after = start + 2;
            let available = &buf.as_bytes()[after..buf.len().min(after + 4)];
            if !PREFIXES
                .iter()
                .any(|prefix| prefix.as_bytes().starts_with(available))
            {
                cursor = after;
                continue;
            }
            let bytes = buf.as_bytes();
            let mut end = None;
            let mut term_len = 0usize;
            let mut index = after + 4;
            while index < bytes.len() {
                if bytes[index] == 0x07 {
                    end = Some(index);
                    term_len = 1;
                    break;
                }
                if bytes[index] == 0x1b && bytes.get(index + 1) == Some(&b'\\') {
                    end = Some(index);
                    term_len = 2;
                    break;
                }
                index += 1;
            }
            let Some(end) = end else {
                if start > text_start {
                    ops.push(CommandMarkOp::Write(buf[text_start..start].to_string()));
                }
                let rest = &buf[start..];
                if rest.chars().count() > MAX_PENDING_CHARS {
                    ops.push(CommandMarkOp::Write(rest.to_string()));
                } else {
                    self.pending.push_str(rest);
                }
                return ops;
            };
            if start > text_start {
                ops.push(CommandMarkOp::Write(buf[text_start..start].to_string()));
            }
            if let Some(mark) = parse_command_mark_payload(&buf[after..end]) {
                ops.push(CommandMarkOp::Mark(mark));
            }
            text_start = end + term_len;
            cursor = text_start;
        }
        if text_start < buf.len() {
            if buf.ends_with('\x1b') && text_start < buf.len() - 1 {
                ops.push(CommandMarkOp::Write(
                    buf[text_start..buf.len() - 1].to_string(),
                ));
                self.pending.push('\x1b');
            } else if buf.ends_with('\x1b') && text_start == buf.len() - 1 {
                self.pending.push('\x1b');
            } else {
                ops.push(CommandMarkOp::Write(buf[text_start..].to_string()));
            }
        }
        ops
    }
}

#[derive(Clone, Debug)]
struct CommandMarkEntry {
    id: u64,
    command: String,
    prompt_line: Option<i64>,
    command_line: Option<i64>,
    end_line: Option<i64>,
    prompt_columns: usize,
    prompt_at: u64,
    started_at: u64,
    ended_at: u64,
    duration_ms: Option<u64>,
    exit_code: Option<i64>,
    running: bool,
    done: bool,
}

/// Tracks OSC 133 / 633 A/B/C/D command marks for one pane.
#[derive(Default, Clone, Debug)]
pub struct CommandMarkTracker {
    next_id: u64,
    pending: Option<CommandMarkEntry>,
    active: Option<CommandMarkEntry>,
    history: VecDeque<CommandMarkEntry>,
    origin: i64,
}

impl CommandMarkTracker {
    pub fn with_next_id(next_id: u64) -> Self {
        Self {
            next_id,
            ..Self::default()
        }
    }

    pub fn next_id(&self) -> u64 {
        self.next_id
    }

    fn create(&mut self, prompt_at: u64, prompt_line: Option<i64>) -> CommandMarkEntry {
        self.next_id += 1;
        CommandMarkEntry {
            id: self.next_id,
            command: String::new(),
            prompt_line,
            command_line: None,
            end_line: None,
            prompt_columns: 0,
            prompt_at,
            started_at: 0,
            ended_at: 0,
            duration_ms: None,
            exit_code: None,
            running: false,
            done: false,
        }
    }

    fn push_history(&mut self, entry: CommandMarkEntry) {
        self.history.push_back(entry);
        while self.history.len() > HISTORY_LIMIT {
            self.history.pop_front();
        }
    }

    fn retire_active(&mut self, now: u64) {
        let Some(mut active) = self.active.take() else {
            return;
        };
        if self
            .pending
            .as_ref()
            .is_some_and(|pending| pending.id == active.id)
        {
            self.pending = None;
        }
        if !active.running {
            return;
        }
        active.running = false;
        active.ended_at = now;
        active.duration_ms = (active.started_at > 0).then(|| now.saturating_sub(active.started_at));
        self.push_history(active);
    }

    pub(crate) fn status(&self) -> (bool, Value) {
        if self.active.is_some() {
            return (true, Value::Null);
        }
        let failure = self
            .history
            .back()
            .filter(|entry| entry.started_at != 0 && entry.exit_code.is_some_and(|code| code != 0));
        (
            false,
            failure.map_or(
                Value::Null,
                |entry| json!({"exitCode":entry.exit_code,"endedAt":entry.ended_at}),
            ),
        )
    }

    // A nonzero viewport offset advances with each scroll, even when the
    // underlying ring is full. Count evictions without interpreting ANSI twice.
    pub(crate) fn write<C: vt100::Callbacks>(
        &mut self,
        parser: &mut vt100::Parser<C>,
        data: &[u8],
    ) {
        if self.history.is_empty() && self.pending.is_none() {
            parser.process(data);
            return;
        }
        for part in data.chunks(512) {
            let before = scrollback_len(parser.screen_mut());
            if before > 0 {
                parser.screen_mut().set_scrollback(1);
            }
            parser.process(part);
            let scrolled = parser.screen().scrollback().saturating_sub(1);
            let after = scrollback_len(parser.screen_mut());
            if !parser.screen().alternate_screen() && scrolled > 0 {
                self.origin += (before + scrolled).saturating_sub(after) as i64;
            }
        }
    }

    fn cursor_line(&self, screen: &mut vt100::Screen) -> i64 {
        let (row, _) = screen.cursor_position();
        self.origin + scrollback_len(screen) as i64 + i64::from(row)
    }

    fn read_command_text_at_c(screen: &mut vt100::Screen, prompt_columns: usize) -> (String, i64) {
        let (cursor_row, _) = screen.cursor_position();
        let (rows, cols) = screen.size();
        for offset in [0i64, -1i64] {
            let y = i64::from(cursor_row) + offset;
            if y < 0 || y >= i64::from(rows) {
                continue;
            }
            let line = y as u16;
            let full_text = row_text(screen, line, 0, cols);
            if full_text.is_empty() {
                continue;
            }
            if prompt_columns > 0 {
                let command_text = row_text(screen, line, prompt_columns.min(cols as usize), cols);
                if !command_text.is_empty() {
                    return (command_text.chars().take(600).collect(), offset);
                }
            }
            return (full_text.chars().take(600).collect(), offset);
        }
        (String::new(), 0)
    }

    pub fn handle(&mut self, mark: &CommandMark, screen: &mut vt100::Screen, now: u64) {
        match mark.kind {
            'A' => {
                self.retire_active(now);
                self.pending = None;
                let line = self.cursor_line(screen);
                let entry = self.create(now, Some(line));
                self.pending = Some(entry);
            }
            'B' => {
                if self.pending.is_none() {
                    let line = self.cursor_line(screen);
                    let entry = self.create(now, Some(line));
                    self.pending = Some(entry);
                }
                let prompt_columns = screen.cursor_position().1 as usize;
                if let Some(pending) = self.pending.as_mut() {
                    pending.prompt_columns = prompt_columns;
                }
            }
            'C' => {
                if self.pending.is_none() {
                    let entry = self.create(0, None);
                    self.pending = Some(entry);
                }
                let same_as_active = self
                    .active
                    .as_ref()
                    .zip(self.pending.as_ref())
                    .is_some_and(|(active, pending)| active.id == pending.id);
                if self.active.is_some() && !same_as_active {
                    self.retire_active(now);
                }
                let line = self.cursor_line(screen);
                let prompt_columns = {
                    let pending = self.pending.as_mut().expect("pending command mark");
                    if pending.prompt_line.is_none() {
                        if pending.prompt_at == 0 {
                            pending.prompt_at = now;
                        }
                        pending.prompt_line = Some(line);
                    }
                    pending.prompt_columns
                };
                let (text, offset) = Self::read_command_text_at_c(screen, prompt_columns);
                if let Some(pending) = self.pending.as_mut() {
                    pending.command = text;
                    pending.started_at = now;
                    pending.running = true;
                    pending.command_line = Some(line + offset);
                    self.active = Some(pending.clone());
                }
            }
            'D' => {
                let Some(mut entry) = self.active.take().or_else(|| self.pending.take()) else {
                    return;
                };
                if self
                    .pending
                    .as_ref()
                    .is_some_and(|pending| pending.id == entry.id)
                {
                    self.pending = None;
                }
                entry.ended_at = now;
                entry.running = false;
                entry.done = true;
                entry.exit_code = mark.exit_code;
                entry.duration_ms =
                    (entry.started_at > 0).then(|| now.saturating_sub(entry.started_at));
                entry.end_line = Some(self.cursor_line(screen));
                self.push_history(entry);
            }
            _ => {}
        }
    }

    pub fn snapshot(&self, start_line: i64, line_count: i64, omitted: bool) -> Vec<Value> {
        let offset = i64::from(omitted);
        let start_line = start_line + self.origin;
        let map_line = |line: Option<i64>| -> Option<i64> {
            line.filter(|line| *line >= start_line && *line < start_line + line_count)
                .map(|line| line - start_line + offset)
        };
        self.history
            .iter()
            .chain(self.active.iter())
            .map(|entry| {
                json!({
                    "id": entry.id,
                    "command": entry.command,
                    "exitCode": entry.exit_code,
                    "durationMs": entry.duration_ms,
                    "startedAt": entry.started_at,
                    "endedAt": entry.ended_at,
                    "promptAt": entry.prompt_at,
                    "running": entry.running,
                    "done": entry.done,
                    "line": map_line(entry.command_line.or(entry.prompt_line)),
                    "endLine": map_line(entry.end_line),
                })
            })
            .collect()
    }
}

pub(crate) fn scrollback_len(screen: &mut vt100::Screen) -> usize {
    screen.set_scrollback(usize::MAX);
    let len = screen.scrollback();
    screen.set_scrollback(0);
    len
}

fn row_text(screen: &vt100::Screen, row: u16, start_col: usize, cols: u16) -> String {
    let start = start_col.min(usize::from(cols)) as u16;
    screen
        .rows(start, cols - start)
        .nth(usize::from(row))
        .unwrap_or_default()
        .trim()
        .to_string()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_command_mark_payloads_and_exit_codes() {
        assert_eq!(
            parse_command_mark_payload("133;D;2"),
            Some(CommandMark {
                kind: 'D',
                exit_code: Some(2)
            })
        );
        assert_eq!(
            parse_command_mark_payload("633;A"),
            Some(CommandMark {
                kind: 'A',
                exit_code: None
            })
        );
        assert_eq!(
            parse_command_mark_payload("133;D;-2147483648"),
            Some(CommandMark {
                kind: 'D',
                exit_code: Some(-2_147_483_648)
            })
        );
        assert_eq!(
            parse_command_mark_payload("133;D;2147483648")
                .unwrap()
                .exit_code,
            None
        );
        assert_eq!(
            parse_command_mark_payload("133;D;999999999999")
                .unwrap()
                .exit_code,
            None
        );
        assert_eq!(
            parse_command_mark_payload("133;D;12x").unwrap().exit_code,
            None
        );
        assert_eq!(parse_command_mark_payload("133;Z"), None);
        assert_eq!(parse_command_mark_payload("133"), None);
    }

    #[test]
    fn scanner_splits_marks_across_chunks_and_preserves_output() {
        let mut scanner = CommandMarkScanner::default();
        let mut ops = Vec::new();
        ops.extend(scanner.push("hello\x1b]133;A\x07PS> "));
        ops.extend(scanner.push("\x1b]133;B\x07npm test\r\n\x1b]133;C\x07out\x1b]133;D;2\x07"));
        ops.extend(scanner.push("\x1b]63"));
        ops.extend(scanner.push("3;D;0\x07tail"));
        let writes: String = ops
            .iter()
            .filter_map(|op| match op {
                CommandMarkOp::Write(data) => Some(data.as_str()),
                CommandMarkOp::Mark(_) => None,
            })
            .collect();
        assert_eq!(writes, "helloPS> npm test\r\nouttail");
        let marks: Vec<CommandMark> = ops
            .into_iter()
            .filter_map(|op| match op {
                CommandMarkOp::Mark(mark) => Some(mark),
                CommandMarkOp::Write(_) => None,
            })
            .collect();
        assert_eq!(
            marks,
            vec![
                CommandMark {
                    kind: 'A',
                    exit_code: None
                },
                CommandMark {
                    kind: 'B',
                    exit_code: None
                },
                CommandMark {
                    kind: 'C',
                    exit_code: None
                },
                CommandMark {
                    kind: 'D',
                    exit_code: Some(2)
                },
                CommandMark {
                    kind: 'D',
                    exit_code: Some(0)
                },
            ]
        );
        assert_eq!(scanner.pending, "");
        assert_eq!(
            scanner.push("\x1b]0;title\x07ok"),
            vec![CommandMarkOp::Write("\x1b]0;title\x07ok".to_string())]
        );
        scanner.pending = "\x1b]133;A".to_string();
        assert_eq!(
            scanner.flush(),
            vec![CommandMarkOp::Write("\x1b]133;A".to_string())]
        );

        let mut split_esc = CommandMarkScanner::default();
        assert_eq!(
            split_esc.push("before\x1b"),
            vec![CommandMarkOp::Write("before".to_string())]
        );
        assert_eq!(split_esc.pending, "\x1b");
        assert_eq!(
            split_esc.push("]133;A\x07after"),
            vec![
                CommandMarkOp::Mark(CommandMark {
                    kind: 'A',
                    exit_code: None
                }),
                CommandMarkOp::Write("after".to_string()),
            ]
        );
        assert_eq!(split_esc.pending, "");
    }

    fn process_output(
        parser: &mut vt100::Parser<()>,
        scanner: &mut CommandMarkScanner,
        tracker: &mut CommandMarkTracker,
        text: &str,
        now: u64,
    ) {
        for op in scanner.push(text) {
            match op {
                CommandMarkOp::Write(data) => parser.process(data.as_bytes()),
                CommandMarkOp::Mark(mark) => tracker.handle(&mark, parser.screen_mut(), now),
            }
        }
    }

    #[test]
    fn tracker_handles_prompts_commands_retirement_and_snapshots() {
        let mut parser = vt100::Parser::new(6, 40, 100);
        let mut scanner = CommandMarkScanner::default();
        let mut tracker = CommandMarkTracker::default();
        let mut feed = |scanner: &mut CommandMarkScanner,
                        tracker: &mut CommandMarkTracker,
                        text: &str,
                        now: u64| {
            process_output(&mut parser, scanner, tracker, text, now);
        };
        feed(&mut scanner, &mut tracker, "PS> \x1b]133;A\x07", 10);
        feed(
            &mut scanner,
            &mut tracker,
            "\x1b]133;B\x07npm test\r\n\x1b]133;C\x07",
            20,
        );
        let active = tracker.active.as_ref().expect("active command mark");
        assert_eq!(active.command, "npm test");
        assert!(active.running);
        assert_eq!(tracker.history.len(), 0);

        feed(&mut scanner, &mut tracker, "ok\r\n\x1b]133;D;2\x07PS> ", 30);
        assert!(tracker.active.is_none());
        assert_eq!(tracker.history.len(), 1);
        let done = &tracker.history[0];
        assert_eq!(done.exit_code, Some(2));
        assert!(done.done);
        assert_eq!(done.duration_ms, Some(10));

        feed(
            &mut scanner,
            &mut tracker,
            "\x1b]133;A\x07PS> \x1b]133;B\x07sleep 100\r\n\x1b]133;C\x07",
            40,
        );
        let first = tracker.active.as_ref().unwrap().clone();
        assert_eq!(first.command, "sleep 100");
        feed(
            &mut scanner,
            &mut tracker,
            "^C\r\n\x1b]133;A\x07PS> \x1b]133;B\x07echo ok\r\n\x1b]133;C\x07",
            50,
        );
        assert_eq!(tracker.history.len(), 2);
        assert!(
            tracker
                .history
                .iter()
                .any(|entry| entry.id == first.id && !entry.running)
        );
        let second = tracker.active.as_ref().unwrap().clone();
        assert_ne!(second.id, first.id);
        assert_eq!(second.command, "echo ok");

        feed(&mut scanner, &mut tracker, "\x1b]133;C\x07", 60);
        assert_eq!(tracker.active.as_ref().unwrap().id, second.id);
        assert_eq!(tracker.history.len(), 2);

        feed(&mut scanner, &mut tracker, "\x1b]133;D;0\x07PS> ", 70);
        assert_eq!(tracker.history.len(), 3);
        assert!(tracker.active.is_none());

        let snapshot = tracker.snapshot(0, 10, false);
        assert_eq!(snapshot.len(), 3);
        assert_eq!(snapshot[0]["command"], "npm test");
        assert_eq!(snapshot[0]["exitCode"], 2);
        assert_eq!(snapshot[0]["line"], 0);
        assert_eq!(snapshot[0]["endLine"], 2);
        assert_eq!(snapshot[1]["command"], "sleep 100");
        assert_eq!(snapshot[1]["line"], 2);
        assert_eq!(snapshot[2]["command"], "echo ok");
        assert_eq!(snapshot[2]["line"], 4);
        assert_eq!(snapshot[2]["endLine"], 5);
        let mapped = tracker.snapshot(5, 10, true);
        assert!(mapped[0]["line"].is_null());
        assert!(mapped[2]["line"].is_null());
        assert_eq!(mapped[2]["endLine"], 1);
    }

    #[test]
    fn tracker_snapshot_maps_visible_lines_with_omitted_offset() {
        let mut parser = vt100::Parser::new(6, 40, 100);
        let mut tracker = CommandMarkTracker::default();
        parser.process(b"\r\nPS> ");
        let mark = parse_command_mark_payload("133;A").unwrap();
        tracker.handle(&mark, parser.screen_mut(), 10);
        let mark = parse_command_mark_payload("133;C").unwrap();
        tracker.handle(&mark, parser.screen_mut(), 20);
        let snapshot = tracker.snapshot(0, 6, false);
        assert_eq!(snapshot.len(), 1);
        assert_eq!(snapshot[0]["line"], 1);
        assert!(snapshot[0]["endLine"].is_null());
        let omitted = tracker.snapshot(1, 6, true);
        assert_eq!(omitted[0]["line"], 1);
    }
}

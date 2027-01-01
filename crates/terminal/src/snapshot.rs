//! Read the active buffer newest page first, without cloning the terminal grid.
use crate::command_marks::scrollback_len;
use vt100::Screen;

pub(crate) struct Snapshot {
    pub data: String,
    pub start: usize,
    pub lines: usize,
}

/// The caller owns the screen mutex. Leave the drawing viewport at the bottom.
fn visit_rows<T>(
    screen: &mut Screen,
    rows: impl Fn(&Screen, u16, usize) -> Vec<T>,
    mut visit: impl FnMut(T) -> bool,
) -> usize {
    let (height, width) = screen.size();
    let height = usize::from(height);
    let total = scrollback_len(screen) + height;
    let mut remaining = total;
    while remaining > 0 {
        let count = remaining.min(height);
        screen.set_scrollback(total - remaining + count - height);
        let page = rows(screen, width, count);
        if !page.into_iter().rev().all(&mut visit) {
            break;
        }
        remaining -= count;
    }
    screen.set_scrollback(0);
    total
}

pub(crate) fn tail(screen: &mut Screen, limit: usize) -> (String, usize, bool) {
    let mut lines = Vec::new();
    let mut examined = 0;
    let total = visit_rows(
        screen,
        |screen, width, count| screen.rows(0, width).take(count).collect(),
        |mut line| {
            examined += 1;
            line.truncate(line.trim_end_matches(' ').len());
            if !line.is_empty() || !lines.is_empty() {
                lines.push(line);
            }
            lines.len() < limit
        },
    );
    lines.reverse();
    (lines.join("\n"), total, examined < total)
}

pub(crate) fn capture(screen: &mut Screen, for_disk: bool) -> Snapshot {
    let (max_lines, max_bytes) = if for_disk {
        (1000, 192 * 1024)
    } else {
        (usize::MAX, 256 * 1024)
    };
    let mut kept = Vec::new();
    let mut bytes = 0;
    let mut skipped = 0;
    let height = usize::from(screen.size().0);
    let cursor_row = usize::from(screen.cursor_position().0);
    let skip_blank = if for_disk || scrollback_len(screen) == 0 {
        height.saturating_sub(cursor_row + 1)
    } else {
        0
    };
    let total = visit_rows(
        screen,
        |screen, width, count| screen.rows_formatted(0, width).take(count).collect(),
        |row| {
            if kept.is_empty() && row.is_empty() && skipped < skip_blank {
                skipped += 1;
                return true;
            }
            let cost = row.len() + 6;
            if !kept.is_empty() && bytes + cost > max_bytes {
                return false;
            }
            bytes += cost;
            kept.push(row);
            kept.len() < max_lines
        },
    );
    let lines = kept.len();
    let start = total - skipped - lines;
    let mut data = Vec::with_capacity(bytes + 128);
    if screen.alternate_screen() && !for_disk {
        data.extend_from_slice(b"\x1b[?1049h\x1b[2J\x1b[H");
    } else {
        data.extend_from_slice(b"\x1b[2J\x1b[3J\x1b[H");
    }
    data.extend_from_slice(b"\x1b[0m");
    if start > 0 {
        data.extend_from_slice("\x1b[2m[AgentSplit] 较早内容已省略\x1b[0m\r\n".as_bytes());
    }
    for (index, row) in kept.into_iter().rev().enumerate() {
        if index > 0 {
            data.extend_from_slice(b"\r\n");
        }
        data.extend_from_slice(&row);
        data.extend_from_slice(b"\x1b[0m");
    }
    if for_disk {
        data.extend_from_slice(
            "\r\n\x1b[0;2m── [AgentSplit] 上次会话输出已恢复 ──\x1b[0m\r\n".as_bytes(),
        );
    } else {
        data.extend(screen.input_mode_formatted());
        data.extend(screen.cursor_state_formatted());
        data.extend(screen.attributes_formatted());
    }
    Snapshot {
        data: String::from_utf8(data).expect("screen rows are UTF-8 with ANSI formatting"),
        start,
        lines,
    }
}

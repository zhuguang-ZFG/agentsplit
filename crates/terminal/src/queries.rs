#[derive(Default)]
pub(crate) struct Callbacks {
    pub replies: Vec<Vec<u8>>,
    pub title: Option<String>,
    pub cwd: Option<String>,
}

fn hex_digit(byte: u8) -> Option<u8> {
    match byte {
        b'0'..=b'9' => Some(byte - b'0'),
        b'a'..=b'f' => Some(byte - b'a' + 10),
        b'A'..=b'F' => Some(byte - b'A' + 10),
        _ => None,
    }
}

fn percent_decode(text: &str) -> String {
    let bytes = text.as_bytes();
    let mut decoded = Vec::with_capacity(bytes.len());
    let mut index = 0usize;
    while index < bytes.len() {
        if bytes[index] == b'%'
            && index + 2 < bytes.len()
            && let (Some(high), Some(low)) =
                (hex_digit(bytes[index + 1]), hex_digit(bytes[index + 2]))
        {
            decoded.push((high << 4) | low);
            index += 3;
            continue;
        }
        decoded.push(bytes[index]);
        index += 1;
    }
    String::from_utf8_lossy(&decoded).into_owned()
}

/// Parse an OSC 7 working-directory payload (file URI or absolute path).
pub(crate) fn parse_osc7_cwd(payload: &[u8]) -> Option<String> {
    let mut text = String::from_utf8_lossy(payload).trim().to_string();
    if text.is_empty() || text.len() > 2048 {
        return None;
    }
    if text.len() >= 7 && text.as_bytes()[..7].eq_ignore_ascii_case(b"file://") {
        let rest = &text[7..];
        let bytes = rest.as_bytes();
        let drive = bytes.len() >= 3
            && bytes[0].is_ascii_alphabetic()
            && bytes[1] == b':'
            && (bytes[2] == b'/' || bytes[2] == b'\\');
        if drive {
            text = rest.to_string();
        } else if let Some(slash) = rest.find('/') {
            text = rest[slash..].to_string();
        } else {
            return None;
        }
    } else {
        let bytes = text.as_bytes();
        let drive = bytes.len() >= 3
            && bytes[0].is_ascii_alphabetic()
            && bytes[1] == b':'
            && (bytes[2] == b'/' || bytes[2] == b'\\');
        if !text.starts_with('/') && !drive {
            return None;
        }
    }
    if text.contains('%') {
        text = percent_decode(&text);
    }
    text.retain(|ch| !(ch <= '\u{1f}' || ch == '\u{7f}'));
    if text.is_empty() {
        return None;
    }
    let bytes = text.as_bytes();
    if bytes.len() >= 3 && bytes[0] == b'/' && bytes[1].is_ascii_alphabetic() && bytes[2] == b':' {
        text.remove(0);
    }
    (text.len() <= 1024).then_some(text)
}
impl vt100::Callbacks for Callbacks {
    fn unhandled_csi(
        &mut self,
        screen: &mut vt100::Screen,
        i1: Option<u8>,
        i2: Option<u8>,
        params: &[&[u16]],
        command: char,
    ) {
        if i1.is_some() || i2.is_some() || command != 'n' {
            return;
        }
        match params.first().and_then(|values| values.first()).copied() {
            Some(6) => {
                let (row, col) = screen.cursor_position();
                self.replies
                    .push(format!("\x1b[{};{}R", row + 1, col + 1).into_bytes());
            }
            Some(5) => self.replies.push(b"\x1b[0n".to_vec()),
            _ => {}
        }
    }
    fn set_window_title(&mut self, _: &mut vt100::Screen, title: &[u8]) {
        self.title = Some(
            String::from_utf8_lossy(title)
                .chars()
                .filter(|value| !value.is_control())
                .take(256)
                .collect(),
        );
    }
    fn unhandled_osc(&mut self, _: &mut vt100::Screen, params: &[&[u8]]) {
        if params.first().copied() != Some(&b"7"[..]) || params.len() < 2 {
            return;
        }
        let mut payload = Vec::new();
        for (index, part) in params.iter().skip(1).enumerate() {
            if index > 0 {
                payload.push(b';');
            }
            payload.extend_from_slice(part);
        }
        if let Some(cwd) = parse_osc7_cwd(&payload) {
            self.cwd = Some(cwd);
        }
    }
}

/// The service answers status queries itself. Do not also send them to attached renderers.
#[derive(Default)]
pub(crate) struct QueryFilter {
    pending: String,
}
impl QueryFilter {
    pub fn finish(&mut self) -> String {
        std::mem::take(&mut self.pending)
    }
    pub fn push(&mut self, text: &str) -> String {
        let mut output = String::new();
        for character in text.chars() {
            if self.pending.is_empty() {
                if character == '\x1b' {
                    self.pending.push(character);
                } else {
                    output.push(character);
                }
                continue;
            }
            self.pending.push(character);
            if self.pending.len() == 2 && character == '[' {
                continue;
            }
            if self.pending.starts_with("\x1b[")
                && !(('@'..='~').contains(&character))
                && self.pending.len() < 4096
            {
                continue;
            }
            if self.pending != "\x1b[6n" && self.pending != "\x1b[5n" {
                output.push_str(&self.pending);
            }
            self.pending.clear();
        }
        output
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn cursor_queries_are_answered_at_the_correct_position() {
        let mut parser = vt100::Parser::new_with_callbacks(24, 80, 100, Callbacks::default());
        parser.process(b"hello\x1b[6n");
        assert_eq!(parser.callbacks().replies, vec![b"\x1b[1;6R".to_vec()]);
    }
    #[test]
    fn query_filter_handles_every_chunk_boundary_and_preserves_color_sequences() {
        let input = "hi\x1b[6n\x1b[31mred\x1b[0m\x1b[5n";
        for split in 0..=input.len() {
            let mut filter = QueryFilter::default();
            assert_eq!(
                filter.push(&input[..split]) + &filter.push(&input[split..]),
                "hi\x1b[31mred\x1b[0m"
            );
        }
    }

    #[test]
    fn parses_osc7_paths_and_percent_escaped_unicode() {
        assert_eq!(
            parse_osc7_cwd(b"file:///D:/review").as_deref(),
            Some("D:/review")
        );
        assert_eq!(
            parse_osc7_cwd(b"file://host/home/user/project").as_deref(),
            Some("/home/user/project")
        );
        assert_eq!(
            parse_osc7_cwd(b"file:///D:/My%20Project/%E4%B8%AD%E6%96%87").as_deref(),
            Some("D:/My Project/中文")
        );
        assert_eq!(parse_osc7_cwd(b"relative/path"), None);
        assert_eq!(parse_osc7_cwd(b"file://host"), None);
        assert!(parse_osc7_cwd(&[b'a'; 4096]).is_none());
    }

    #[test]
    fn osc7_callbacks_collect_cwd_across_every_chunk_boundary() {
        let input = "\x1b]7;file:///D:/review%20space\x07";
        for split in 0..=input.len() {
            let mut parser = vt100::Parser::new_with_callbacks(24, 80, 100, Callbacks::default());
            parser.process(&input.as_bytes()[..split]);
            parser.process(&input.as_bytes()[split..]);
            assert_eq!(
                parser.callbacks().cwd.as_deref(),
                Some("D:/review space"),
                "split at {split}"
            );
        }
    }

    #[test]
    fn incomplete_sequences_are_preserved_at_end_of_stream() {
        let mut filter = QueryFilter::default();
        assert_eq!(filter.push("text\x1b["), "text");
        assert_eq!(filter.finish(), "\x1b[");
        assert_eq!(filter.finish(), "");
    }
}

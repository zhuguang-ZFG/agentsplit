#[derive(Default)]
pub(crate) struct Callbacks {
    pub replies: Vec<Vec<u8>>,
    pub title: Option<String>,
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
    fn incomplete_sequences_are_preserved_at_end_of_stream() {
        let mut filter = QueryFilter::default();
        assert_eq!(filter.push("text\x1b["), "text");
        assert_eq!(filter.finish(), "\x1b[");
        assert_eq!(filter.finish(), "");
    }
}

#[derive(Default)]
pub(crate) struct Utf8Decoder {
    pending: Vec<u8>,
}

impl Utf8Decoder {
    pub fn push(&mut self, bytes: &[u8]) -> String {
        self.pending.extend_from_slice(bytes);
        let mut output = String::new();
        let mut consumed = 0;
        while consumed < self.pending.len() {
            match std::str::from_utf8(&self.pending[consumed..]) {
                Ok(text) => {
                    output.push_str(text);
                    consumed = self.pending.len();
                }
                Err(error) => {
                    let valid_end = consumed + error.valid_up_to();
                    output
                        .push_str(std::str::from_utf8(&self.pending[consumed..valid_end]).unwrap());
                    consumed = valid_end;
                    match error.error_len() {
                        Some(length) => {
                            output.push(char::REPLACEMENT_CHARACTER);
                            consumed += length;
                        }
                        None => break,
                    }
                }
            }
        }
        self.pending.drain(..consumed);
        output
    }

    pub fn finish(&mut self) -> String {
        let output = String::from_utf8_lossy(&self.pending).into_owned();
        self.pending.clear();
        output
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn unicode_survives_every_byte_boundary() {
        let expected = "你好，终端 🦀\r\n";
        for split in 0..=expected.len() {
            let mut decoder = Utf8Decoder::default();
            let actual = decoder.push(&expected.as_bytes()[..split])
                + &decoder.push(&expected.as_bytes()[split..])
                + &decoder.finish();
            assert_eq!(actual, expected);
        }
    }
    #[test]
    fn malformed_and_incomplete_sequences_are_replaced() {
        let mut decoder = Utf8Decoder::default();
        assert_eq!(decoder.push(&[0xff, b'a', 0xe4]), "�a");
        assert_eq!(decoder.finish(), "�");
    }
}

use serde::Serialize;
use serde_json::Value;
use std::collections::VecDeque;

#[derive(Debug, Clone, Serialize)]
pub struct Replay {
    pub data: String,
    pub seq: u64,
    pub reset: bool,
    pub truncated: bool,
    #[serde(skip_serializing_if = "std::ops::Not::not")]
    pub snapshot: bool,
    #[serde(rename = "commandMarks", skip_serializing_if = "Vec::is_empty")]
    pub command_marks: Vec<Value>,
}

struct Chunk {
    seq: u64,
    data: String,
    sliced: bool,
}

pub struct ReplayBuffer {
    chunks: VecDeque<Chunk>,
    bytes: usize,
    byte_limit: usize,
    chunk_limit: usize,
    seq: u64,
    restart_seq: Option<u64>,
}

impl ReplayBuffer {
    pub fn new(byte_limit: usize, chunk_limit: usize) -> Self {
        Self {
            chunks: VecDeque::new(),
            bytes: 0,
            byte_limit: byte_limit.max(4),
            chunk_limit: chunk_limit.max(1),
            seq: 0,
            restart_seq: None,
        }
    }
    pub fn append(&mut self, data: String) -> u64 {
        self.seq += 1;
        self.bytes += data.len();
        self.chunks.push_back(Chunk {
            seq: self.seq,
            data,
            sliced: false,
        });
        while self.chunks.len() > 1
            && (self.bytes > self.byte_limit || self.chunks.len() > self.chunk_limit)
        {
            self.bytes -= self.chunks.pop_front().unwrap().data.len();
        }
        if self.bytes > self.byte_limit {
            let chunk = self.chunks.front_mut().unwrap();
            let mut start = chunk.data.len() - self.byte_limit;
            while !chunk.data.is_char_boundary(start) {
                start += 1;
            }
            chunk.data.drain(..start);
            chunk.sliced = true;
            self.bytes = chunk.data.len();
        }
        self.seq
    }
    pub fn restart(&mut self) {
        self.restart_seq = Some(self.seq);
        self.chunks.clear();
        self.bytes = 0;
    }
    pub fn replay(&self, after: Option<u64>, snapshot: impl FnOnce() -> String) -> Replay {
        self.replay_with_marks(after, || (snapshot(), Vec::new()))
    }
    pub fn replay_with_marks(
        &self,
        after: Option<u64>,
        snapshot: impl FnOnce() -> (String, Vec<Value>),
    ) -> Replay {
        let crossed_restart = after
            .zip(self.restart_seq)
            .is_some_and(|(after, restart)| after <= restart);
        let first = self.chunks.front();
        let baseline = self.restart_seq.unwrap_or(0) + 1;
        let incomplete = first.is_some_and(|first| first.sliced || first.seq > baseline);
        let missing = match after {
            None => incomplete,
            Some(_) if crossed_restart => incomplete,
            Some(after) if after > self.seq => incomplete,
            Some(after) => first.is_some_and(|first| {
                first.sliced && after < first.seq || after.saturating_add(1) < first.seq
            }),
        };
        let reset = after.is_none_or(|after| after > self.seq) || crossed_restart || missing;
        let (snapshot_data, command_marks) = if missing {
            snapshot()
        } else {
            (String::new(), Vec::new())
        };
        let is_snapshot = !snapshot_data.is_empty();
        let data = if is_snapshot {
            snapshot_data
        } else {
            self.chunks
                .iter()
                .filter(|chunk| reset || after.is_none_or(|after| chunk.seq > after))
                .map(|chunk| chunk.data.as_str())
                .collect()
        };
        Replay {
            data,
            seq: self.seq,
            reset,
            truncated: missing,
            snapshot: is_snapshot,
            command_marks: if is_snapshot {
                command_marks
            } else {
                Vec::new()
            },
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn reconnect_receives_only_unseen_chunks() {
        let mut replay = ReplayBuffer::new(100, 10);
        replay.append("a".into());
        replay.append("b".into());
        assert_eq!(replay.replay(Some(1), String::new).data, "b");
        assert!(!replay.replay(Some(2), String::new).reset);
        assert!(replay.replay(Some(99), String::new).reset);
        assert_eq!(replay.replay(None, String::new).data, "ab");
    }
    #[test]
    fn truncated_replay_uses_screen_snapshot() {
        let mut replay = ReplayBuffer::new(4, 2);
        replay.append("hello".into());
        replay.append("你好".into());
        let result = replay.replay(Some(0), || "screen".into());
        assert!(result.reset && result.truncated && result.snapshot);
        assert_eq!(result.data, "screen");
        assert!(replay.replay(None, String::new).data.len() <= 4);
    }
    #[test]
    fn restart_preserves_sequence_and_invalidates_old_screen() {
        let mut replay = ReplayBuffer::new(100, 10);
        replay.append("old".into());
        replay.restart();
        assert!(replay.replay(Some(1), String::new).reset);
        assert_eq!(replay.append("new".into()), 2);
        let result = replay.replay(Some(1), String::new);
        assert_eq!(result.data, "new");
        assert!(result.reset);
    }
    #[test]
    fn snapshot_carries_command_marks_and_serializes_camel_case() {
        let mut replay = ReplayBuffer::new(4, 2);
        replay.append("hello".into());
        replay.append("world".into());
        let result = replay.replay_with_marks(Some(0), || {
            ("screen".into(), vec![serde_json::json!({"line": 0})])
        });
        assert!(result.snapshot);
        assert_eq!(result.command_marks.len(), 1);
        let value = serde_json::to_value(&result).unwrap();
        assert_eq!(value["commandMarks"][0]["line"], 0);
        let incremental = replay.replay_with_marks(Some(2), || ("unused".into(), vec![]));
        assert!(!incremental.snapshot);
        assert!(incremental.command_marks.is_empty());
        let value = serde_json::to_value(&incremental).unwrap();
        assert!(value.get("commandMarks").is_none());
    }
}

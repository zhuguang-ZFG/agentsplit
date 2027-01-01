//! Native PTY lifecycle, bounded replay, and terminal screen mirrors.
mod child_env;
mod command_marks;
mod program_status;
mod queries;
mod recording;
mod replay;
mod session;
mod snapshot;
mod utf8;

pub use command_marks::{CommandMark, CommandMarkScanner, parse_command_mark_payload};
pub use program_status::{
    PROGRAM_STATUS_QUERY_REPLY, PROGRAM_STATUS_STATES, ProgramStatusScanner, parse_program_status,
};
pub use replay::{Replay, ReplayBuffer};
pub use session::{PaneManager, SpawnOptions, TerminalError};

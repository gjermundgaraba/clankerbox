use clankerbox_guest::{refuse, run};
use std::process::ExitCode;

fn main() -> ExitCode {
    run(refuse)
}

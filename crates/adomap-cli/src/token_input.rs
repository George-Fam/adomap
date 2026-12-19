//! Reads the token for `login` from stdin: never from the arguments or the environment.
//!
//! - Piped: the first line.
//! - A terminal: typed without echo, restored afterwards, also on an error. If echo cannot be
//!   turned off, nothing is read.
//!   - Unix: with `stty` (no terminal crate is linked). If the process is stopped at the
//!     prompt (Ctrl-C, a kill), a small `sh` watchdog puts the terminal back.
//!   - Windows: the console mode without `ENABLE_ECHO_INPUT`, put back also on Ctrl-C (a
//!     console control handler).
//!
//! The token is held as a `Secret` and never put in an error message.
use std::io::{BufRead, IsTerminal, Read};

use adomap_app::domain::error::{AppError, ErrorCode};
use adomap_app::domain::secret::Secret;

/// Longest line read. Azure DevOps tokens are well under it.
const MAX_LEN: usize = 1024;

fn invalid(message: &str) -> AppError {
    AppError::new(ErrorCode::InvalidInput, message)
}

/// Reads the token. `prompt` is shown on stderr when stdin is a terminal.
pub fn read_token(prompt: &str) -> Result<Secret, AppError> {
    let stdin = std::io::stdin();
    let line = if stdin.is_terminal() {
        eprint!("{prompt}");
        let line = read_hidden(&stdin);
        eprintln!();
        line?
    } else {
        read_line(&mut stdin.lock())?
    };
    parse(line)
}

/// One line, at most `MAX_LEN` bytes (a longer one is refused without keeping it).
fn read_line(input: &mut impl BufRead) -> Result<String, AppError> {
    let mut buf = Vec::new();
    input
        .take(MAX_LEN as u64 + 3)
        .read_until(b'\n', &mut buf)
        .map_err(|_| invalid("Could not read the token from stdin."))?;
    while buf.last().is_some_and(|b| *b == b'\n' || *b == b'\r') {
        buf.pop();
    }
    if buf.len() > MAX_LEN {
        return Err(invalid("The token on stdin is too long."));
    }
    String::from_utf8(buf).map_err(|_| invalid("The token on stdin is not valid text."))
}

/// The token in `line`: surrounding blanks (and the line end) dropped. Empty, or with a blank
/// or a control character inside, is refused.
fn parse(line: String) -> Result<Secret, AppError> {
    let token = line.trim();
    if token.is_empty() {
        return Err(invalid("No token on stdin."));
    }
    if token.chars().any(|c| c.is_whitespace() || c.is_control()) {
        return Err(invalid(
            "The token holds a blank or a control character: give one token on one line.",
        ));
    }
    Ok(Secret::new(token))
}

#[cfg(unix)]
fn read_hidden(stdin: &std::io::Stdin) -> Result<String, AppError> {
    use std::process::{Command, Stdio};

    let no_echo =
        || invalid("Cannot turn off echo on this terminal: pipe the token on stdin instead.");
    // `stty` acts on its stdin: the same terminal.
    let stty = |args: &[&str]| {
        Command::new("stty")
            .args(args)
            .stdin(Stdio::inherit())
            .stderr(Stdio::null())
            .output()
            .ok()
            .filter(|o| o.status.success())
    };
    let saved = stty(&["-g"])
        .and_then(|o| String::from_utf8(o.stdout).ok())
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty())
        .ok_or_else(no_echo)?;

    // A watchdog that puts the terminal back when this process ends in any way, a Ctrl-C or a
    // kill included (no Drop runs then): it waits for its stdin, a pipe from this process, to
    // close. It ignores the terminal's signals, and `SIGTTOU` so that `stty` works once the
    // shell has taken the terminal back. It restores only while echo is still off, so it does
    // not undo what the shell (e.g. readline) set meanwhile. It gets the saved settings, never
    // the token.
    let watchdog = Command::new("sh")
        .arg("-c")
        .arg(concat!(
            "trap '' INT TERM HUP QUIT TSTP TTOU; read -r _; ",
            "if stty -a </dev/tty 2>/dev/null | tr ' ;' '\\n\\n' | grep -qx -- -echo; ",
            "then stty \"$1\" </dev/tty 2>/dev/null; fi"
        ))
        .arg("sh")
        .arg(&saved)
        .stdin(Stdio::piped())
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .spawn()
        .map_err(|_| no_echo())?;

    /// Restores the terminal when dropped, then lets the watchdog go.
    struct Restore<'a, F: Fn(&[&str]) -> Option<std::process::Output>> {
        stty: &'a F,
        saved: String,
        watchdog: std::process::Child,
    }
    impl<F: Fn(&[&str]) -> Option<std::process::Output>> Drop for Restore<'_, F> {
        fn drop(&mut self) {
            let _ = (self.stty)(&[self.saved.as_str()]);
            // Closing its stdin ends the watchdog (it restores once more, harmlessly).
            drop(self.watchdog.stdin.take());
            let _ = self.watchdog.wait();
        }
    }
    let _restore = Restore {
        stty: &stty,
        saved,
        watchdog,
    };
    stty(&["-echo"]).ok_or_else(no_echo)?;
    read_line(&mut stdin.lock())
}

#[cfg(windows)]
fn read_hidden(stdin: &std::io::Stdin) -> Result<String, AppError> {
    let _no_echo = console::NoEcho::new().ok_or_else(|| {
        invalid("Cannot turn off echo on this console: pipe the token on stdin instead.")
    })?;
    read_line(&mut stdin.lock())
}

/// Console echo off on Windows, while the token is typed.
#[cfg(windows)]
mod console {
    use std::sync::atomic::{AtomicBool, AtomicU32, Ordering};

    use windows::core::BOOL;
    use windows::Win32::System::Console::{
        GetConsoleMode, GetStdHandle, SetConsoleCtrlHandler, SetConsoleMode, CONSOLE_MODE,
        ENABLE_ECHO_INPUT, STD_INPUT_HANDLE,
    };

    /// The console input mode before echo was turned off, and whether it is still to be put
    /// back: shared with the Ctrl-C handler, which runs on its own thread.
    static SAVED: AtomicU32 = AtomicU32::new(0);
    static CHANGED: AtomicBool = AtomicBool::new(false);

    /// Puts the saved mode back, once.
    fn restore() {
        if CHANGED.swap(false, Ordering::SeqCst) {
            // SAFETY: plain Win32 calls on the process's own stdin handle.
            unsafe {
                if let Ok(stdin) = GetStdHandle(STD_INPUT_HANDLE) {
                    let _ = SetConsoleMode(stdin, CONSOLE_MODE(SAVED.load(Ordering::SeqCst)));
                }
            }
        }
    }

    /// Ctrl-C, Ctrl-Break or the console closing: echo back on, then the next handler (the
    /// default one, which ends the process) runs.
    unsafe extern "system" fn on_control(_event: u32) -> BOOL {
        restore();
        BOOL(0)
    }

    /// Echo off from `new` until dropped (or until the process is stopped from the console).
    pub struct NoEcho;

    impl NoEcho {
        /// `None` when stdin is not a console whose mode can be changed.
        pub fn new() -> Option<Self> {
            // SAFETY: plain Win32 calls on the process's own stdin handle; `mode` outlives the
            // call that writes it; `on_control` only touches atomics and the console mode.
            unsafe {
                let stdin = GetStdHandle(STD_INPUT_HANDLE).ok()?;
                let mut mode = CONSOLE_MODE(0);
                GetConsoleMode(stdin, &mut mode).ok()?;
                SAVED.store(mode.0, Ordering::SeqCst);
                CHANGED.store(true, Ordering::SeqCst);
                let _ = SetConsoleCtrlHandler(Some(on_control), true);
                if SetConsoleMode(stdin, CONSOLE_MODE(mode.0 & !ENABLE_ECHO_INPUT.0)).is_err() {
                    drop(NoEcho);
                    return None;
                }
            }
            Some(NoEcho)
        }
    }

    impl Drop for NoEcho {
        fn drop(&mut self) {
            restore();
            // SAFETY: removes the handler `new` added.
            unsafe {
                let _ = SetConsoleCtrlHandler(Some(on_control), false);
            }
        }
    }
}

#[cfg(not(any(unix, windows)))]
fn read_hidden(_stdin: &std::io::Stdin) -> Result<String, AppError> {
    Err(invalid(
        "Typing the token is not supported here: pipe it on stdin.",
    ))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn token(input: &str) -> Result<Secret, AppError> {
        parse(read_line(&mut input.as_bytes())?)
    }

    #[test]
    fn reads_one_token_line() {
        assert_eq!(token("abc123\n").unwrap().expose(), "abc123");
        assert_eq!(
            token("  abc123  \r\nsecond line").unwrap().expose(),
            "abc123"
        );
        assert_eq!(token("abc123").unwrap().expose(), "abc123");
        for bad in ["", "\n", "   \n", "ab c\n", "ab\tc", "a\u{7}b"] {
            let err = token(bad).unwrap_err();
            assert_eq!(err.code, ErrorCode::InvalidInput, "{bad:?}");
            assert!(!err.message.contains("ab"), "{}", err.message);
        }
        let long = "a".repeat(MAX_LEN + 1);
        let err = token(&long).unwrap_err();
        assert!(!err.message.contains("aaaa"));
        assert!(token(&format!("{}\r\n", "a".repeat(MAX_LEN))).is_ok());
    }
}

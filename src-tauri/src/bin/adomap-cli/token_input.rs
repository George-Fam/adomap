//! Reads the token for `login` from stdin: never from the arguments or the environment.
//!
//! - Piped: the first line.
//! - A terminal: typed without echo. On Unix, echo is turned off with `stty` (no terminal
//!   crate is linked) and restored afterwards, also on an error. If echo cannot be turned off,
//!   nothing is read. Elsewhere (Windows) typing is not supported yet: the token is piped.
//!
//! The token is held as a `Secret` and never put in an error message.
use std::io::{BufRead, IsTerminal, Read};

use adomap_lib::domain::error::{AppError, ErrorCode};
use adomap_lib::domain::secret::Secret;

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

    /// Restores the terminal when dropped, whatever happens while reading.
    struct Restore<'a, F: Fn(&[&str]) -> Option<std::process::Output>>(&'a F, String);
    impl<F: Fn(&[&str]) -> Option<std::process::Output>> Drop for Restore<'_, F> {
        fn drop(&mut self) {
            let _ = (self.0)(&[self.1.as_str()]);
        }
    }
    let _restore = Restore(&stty, saved);
    stty(&["-echo"]).ok_or_else(no_echo)?;
    read_line(&mut stdin.lock())
}

#[cfg(not(unix))]
fn read_hidden(_stdin: &std::io::Stdin) -> Result<String, AppError> {
    Err(invalid(
        "Typing the token is not supported here yet: pipe it on stdin, e.g. Get-Clipboard | adomap-cli login",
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

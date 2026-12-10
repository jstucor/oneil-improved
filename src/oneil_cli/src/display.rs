//! `oneil display`: evaluate a model headlessly and show its system tree.

use std::{env, fmt::Write as _, path::Path, process::Command};

use anstream::{eprintln, println};
use oneil_runtime::{CacheWritePolicy, Runtime, output::error::RuntimeErrors};
use oneil_shared::paths::ModelPath;

use crate::{command::DisplayArgs, print_error};

/// Extension id that registers the `vscode://<id>/display` URI handler.
/// Override with `ONEIL_VSCODE_EXTENSION` (e.g. for a fork's extension).
const DEFAULT_EXTENSION_ID: &str = "careweather.oneil";

/// Editor launcher. Override with `ONEIL_VSCODE_COMMAND` (e.g. `code-insiders`
/// or `cursor`).
const DEFAULT_EDITOR_COMMAND: &str = "code";

/// Sets environment variables that keep evaluation free of pop-up windows.
///
/// `MPLBACKEND=Agg` makes matplotlib render off-screen, so `plt.show()` in an
/// imported Python helper does not open a window. An explicit user setting is
/// left alone.
///
/// Must be called before any other thread starts and before Python is
/// initialized.
pub fn set_headless_env() {
    if env::var_os("MPLBACKEND").is_none() {
        // SAFETY: called once at CLI startup before any other threads are spawned.
        unsafe {
            env::set_var("MPLBACKEND", "Agg");
        }
    }
}

/// Handles `oneil display`.
#[expect(
    clippy::exit,
    reason = "scriptable: exit 1 when the model has errors or the editor cannot be opened"
)]
pub fn handle_display_command(args: &DisplayArgs, cache_read: oneil_runtime::CacheReadPolicy) {
    // Never prompt about, or write to, the Python call cache: display is a
    // read-only view of the model.
    let mut runtime = Runtime::new(cache_read, CacheWritePolicy::Never);

    // Absolute paths make node ids usable as "open this file" targets.
    let absolute = std::path::absolute(args.file.as_path())
        .unwrap_or_else(|_| args.file.as_path().to_path_buf());
    let file = ModelPath::try_from(absolute.as_path()).unwrap_or_else(|()| args.file.clone());

    if args.json {
        let (graph, errors) =
            oneil_lsp::system_graph::build_system_graph_with_errors(&mut runtime, &file);
        exit_on_errors(&errors, args.common.dev_show_internal_errors);
        match graph.map(|g| serde_json::to_string_pretty(&g)) {
            Some(Ok(json)) => println!("{json}"),
            Some(Err(error)) => {
                eprintln!("oneil display: {error}");
                std::process::exit(1);
            }
            None => {
                eprintln!("oneil display: evaluation produced no result");
                std::process::exit(1);
            }
        }
        return;
    }

    let (_, errors) = runtime.eval_model(&file);
    exit_on_errors(&errors, args.common.dev_show_internal_errors);

    let extension_id =
        env::var("ONEIL_VSCODE_EXTENSION").unwrap_or_else(|_| DEFAULT_EXTENSION_ID.to_string());
    let editor =
        env::var("ONEIL_VSCODE_COMMAND").unwrap_or_else(|_| DEFAULT_EDITOR_COMMAND.to_string());
    let url = display_url(&extension_id, &absolute);

    match Command::new(&editor).arg("--open-url").arg(&url).status() {
        Ok(status) if status.success() => {
            println!(
                "Opened the system view for {} in VS Code.",
                absolute.display()
            );
        }
        Ok(status) => {
            eprintln!("oneil display: `{editor} --open-url` exited with {status}.");
            print_fallback_hint(&url);
            std::process::exit(1);
        }
        Err(error) => {
            eprintln!("oneil display: could not run `{editor}` ({error}).");
            print_fallback_hint(&url);
            std::process::exit(1);
        }
    }
}

#[expect(clippy::exit, reason = "scriptable: exit 1 when the model has errors")]
fn exit_on_errors(errors: &RuntimeErrors, show_internal_errors: bool) {
    if print_error::print_all(errors.to_vec(), show_internal_errors).saw_error_diagnostic() {
        eprintln!("oneil display: fix the errors above, then run it again.");
        std::process::exit(1);
    }
}

fn print_fallback_hint(url: &str) {
    eprintln!(
        "Make sure VS Code's `code` command is on PATH (or set ONEIL_VSCODE_COMMAND) and the \
         Oneil extension is installed. You can also open this link yourself:\n  {url}\n\
         or print the graph with `oneil display --json`."
    );
}

/// Builds `vscode://<extension>/display?file=<percent-encoded absolute path>`.
fn display_url(extension_id: &str, file: &Path) -> String {
    let path = file.to_string_lossy();
    format!(
        "vscode://{extension_id}/display?file={}",
        percent_encode(&path)
    )
}

/// Percent-encodes everything except RFC 3986 unreserved characters.
fn percent_encode(input: &str) -> String {
    let mut out = String::with_capacity(input.len());
    for byte in input.bytes() {
        if byte.is_ascii_alphanumeric() || matches!(byte, b'-' | b'_' | b'.' | b'~') {
            out.push(char::from(byte));
        } else {
            let _ = write!(out, "%{byte:02X}");
        }
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn percent_encode_escapes_reserved_characters() {
        assert_eq!(percent_encode("/a b/c.on"), "%2Fa%20b%2Fc.on");
        assert_eq!(percent_encode("C:\\x"), "C%3A%5Cx");
        assert_eq!(percent_encode("é"), "%C3%A9");
    }

    #[test]
    fn display_url_uses_extension_id() {
        assert_eq!(
            display_url("careweather.oneil", Path::new("/m/rover.on")),
            "vscode://careweather.oneil/display?file=%2Fm%2Frover.on"
        );
    }
}

//! Cross-platform shell profile discovery, working directory resolution, and environment setup.
use std::collections::HashMap;
#[cfg(any(windows, all(unix, not(feature = "mac-app-store"))))]
use std::collections::HashSet;
use std::path::{Path, PathBuf};

use portable_pty::CommandBuilder;
use serde::Serialize;

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct ShellProfile {
    pub id: String,
    pub label: String,
    pub path: String,
    pub args: Vec<String>,
    pub is_default: bool,
}

#[cfg(any(not(feature = "mac-app-store"), test))]
pub(crate) fn resolve_home_dir() -> PathBuf {
    #[cfg(windows)]
    let home = std::env::var_os("USERPROFILE")
        .or_else(|| std::env::var_os("HOME"))
        .map(PathBuf::from);
    #[cfg(not(windows))]
    let home = std::env::var_os("HOME").map(PathBuf::from);

    home.filter(|path| path.is_dir())
        .or_else(|| std::env::current_dir().ok())
        .unwrap_or_else(|| PathBuf::from("."))
}

pub(crate) fn expand_tilde(raw: &str, home: &Path) -> PathBuf {
    if raw == "~" {
        return home.to_path_buf();
    }
    if let Some(rest) = raw.strip_prefix("~/").or_else(|| raw.strip_prefix("~\\")) {
        return home.join(rest);
    }
    PathBuf::from(raw)
}

#[cfg(any(not(feature = "mac-app-store"), test))]
pub(crate) fn resolve_initial_cwd_with_source(
    requested: Option<&str>,
    relative_path: Option<&str>,
    active_project_root: Option<PathBuf>,
) -> (PathBuf, super::TerminalCwdSource) {
    let home = resolve_home_dir();
    if let Some(trimmed) = requested.map(str::trim).filter(|value| !value.is_empty()) {
        let candidate = expand_tilde(trimmed, &home);
        if candidate.is_dir() {
            let source = if candidate == home {
                super::TerminalCwdSource::Home
            } else {
                super::TerminalCwdSource::Project
            };
            return (candidate, source);
        }
        if candidate.is_file()
            && let Some(parent) = candidate.parent()
            && parent.is_dir()
        {
            return (parent.to_path_buf(), super::TerminalCwdSource::Project);
        }
    }
    if let Some(project_root) = active_project_root.filter(|path| path.is_dir()) {
        if let Some(rel) = relative_path
            .map(str::trim)
            .filter(|value| !value.is_empty())
        {
            let rel_path = Path::new(rel);
            let safe = !rel_path.is_absolute()
                && rel_path
                    .components()
                    .all(|component| matches!(component, std::path::Component::Normal(_)));
            if safe {
                let candidate = project_root.join(rel_path);
                if candidate.is_dir() {
                    return (candidate, super::TerminalCwdSource::Project);
                }
                if candidate.is_file()
                    && let Some(parent) = candidate.parent()
                    && parent.is_dir()
                {
                    return (parent.to_path_buf(), super::TerminalCwdSource::Project);
                }
            }
        }
        return (project_root, super::TerminalCwdSource::Project);
    }
    (home, super::TerminalCwdSource::Home)
}

#[cfg(test)]
pub(crate) fn resolve_initial_cwd(
    requested: Option<&str>,
    relative_path: Option<&str>,
    active_project_root: Option<PathBuf>,
) -> PathBuf {
    resolve_initial_cwd_with_source(requested, relative_path, active_project_root).0
}

pub(crate) fn shell_display_name(program: &str) -> String {
    Path::new(program)
        .file_stem()
        .and_then(|stem| stem.to_str())
        .filter(|name| !name.is_empty())
        .map_or_else(|| program.to_owned(), ToOwned::to_owned)
}

#[cfg(all(unix, not(feature = "mac-app-store")))]
fn is_executable_file(path: &Path) -> bool {
    use std::os::unix::fs::PermissionsExt;
    std::fs::metadata(path)
        .is_ok_and(|meta| meta.is_file() && (meta.permissions().mode() & 0o111) != 0)
}

#[cfg(all(unix, not(feature = "mac-app-store")))]
fn unix_shell_args(path: &str) -> Vec<String> {
    match shell_display_name(path).as_str() {
        "zsh" | "bash" | "fish" => vec!["-l".to_owned()],
        _ => Vec::new(),
    }
}

#[cfg(all(unix, not(feature = "mac-app-store")))]
fn unix_shell_label(path: &str) -> String {
    match shell_display_name(path).as_str() {
        "zsh" => "Zsh".to_owned(),
        "bash" => "Bash".to_owned(),
        "fish" => "Fish".to_owned(),
        "sh" => "sh".to_owned(),
        other => other.to_owned(),
    }
}

#[cfg(all(unix, not(feature = "mac-app-store")))]
pub(crate) fn list_profiles() -> Vec<ShellProfile> {
    let mut profiles = Vec::new();
    let mut seen = HashSet::new();

    let mut push_candidate = |candidate: &str| {
        let path = Path::new(candidate);
        if !is_executable_file(path) {
            return;
        }
        let canonical = std::fs::canonicalize(path).unwrap_or_else(|_| path.to_path_buf());
        if !seen.insert(canonical) {
            return;
        }
        let is_default = profiles.is_empty();
        let name = shell_display_name(candidate);
        profiles.push(ShellProfile {
            id: name,
            label: unix_shell_label(candidate),
            path: candidate.to_owned(),
            args: unix_shell_args(candidate),
            is_default,
        });
    };

    if let Ok(env_shell) = std::env::var("SHELL") {
        let trimmed = env_shell.trim();
        if !trimmed.is_empty() {
            push_candidate(trimmed);
        }
    }

    for fallback in [
        "/bin/zsh",
        "/usr/bin/zsh",
        "/opt/homebrew/bin/zsh",
        "/bin/bash",
        "/usr/bin/bash",
        "/opt/homebrew/bin/bash",
        "/opt/homebrew/bin/fish",
        "/usr/local/bin/fish",
        "/usr/bin/fish",
        "/bin/sh",
    ] {
        push_candidate(fallback);
    }

    if profiles.is_empty() {
        profiles.push(ShellProfile {
            id: "sh".to_owned(),
            label: "sh".to_owned(),
            path: "/bin/sh".to_owned(),
            args: Vec::new(),
            is_default: true,
        });
    }

    profiles
}

#[cfg(all(unix, feature = "mac-app-store"))]
pub(crate) fn list_profiles() -> Vec<ShellProfile> {
    [
        ("zsh", "Zsh", "/bin/zsh", &[][..]),
        ("bash", "Bash", "/bin/bash", &["--noprofile", "--norc"][..]),
        ("sh", "sh", "/bin/sh", &[][..]),
    ]
    .into_iter()
    .enumerate()
    .map(|(index, (id, label, path, args))| ShellProfile {
        id: id.to_owned(),
        label: label.to_owned(),
        path: path.to_owned(),
        args: args.iter().map(|arg| (*arg).to_owned()).collect(),
        is_default: index == 0,
    })
    .collect()
}

#[cfg(unix)]
const ZSH_INTEGRATION: &str = include_str!("shell-integration.zsh");

#[cfg(all(unix, not(feature = "mac-app-store")))]
const BASH_INTEGRATION: &str = include_str!("shell-integration.bash");

#[cfg(all(unix, not(feature = "mac-app-store")))]
const FISH_INTEGRATION: &str = include_str!("shell-integration.fish");

#[cfg(windows)]
const POWERSHELL_INTEGRATION: &str = include_str!("shell-integration.ps1");

#[cfg(all(unix, not(feature = "mac-app-store")))]
const ZSH_STARTUP: &str = r#"
if (( ${+NODAL_ORIGINAL_ZDOTDIR} )); then
  builtin export ZDOTDIR="$NODAL_ORIGINAL_ZDOTDIR"
else
  builtin unset ZDOTDIR
fi
builtin unset NODAL_ORIGINAL_ZDOTDIR
if [[ -f "${ZDOTDIR:-$HOME}/.zshenv" && -r "${ZDOTDIR:-$HOME}/.zshenv" ]]; then
  builtin source -- "${ZDOTDIR:-$HOME}/.zshenv"
fi
"#;

#[cfg(all(unix, not(feature = "mac-app-store")))]
pub(crate) fn install_zsh_integration(
    command: &mut CommandBuilder,
) -> std::io::Result<tempfile::TempDir> {
    let startup = tempfile::Builder::new().prefix("nodal-zsh-").tempdir()?;
    std::fs::write(
        startup.path().join(".zshenv"),
        [ZSH_STARTUP, ZSH_INTEGRATION].concat(),
    )?;
    if let Some(original) = command.get_env("ZDOTDIR").map(std::ffi::OsStr::to_owned) {
        command.env("NODAL_ORIGINAL_ZDOTDIR", original);
    } else {
        command.env_remove("NODAL_ORIGINAL_ZDOTDIR");
    }
    command.env("ZDOTDIR", startup.path().as_os_str());
    Ok(startup)
}

#[cfg(all(unix, not(feature = "mac-app-store")))]
pub(crate) fn install_fish_integration(
    command: &mut CommandBuilder,
) -> std::io::Result<tempfile::TempDir> {
    let startup = tempfile::Builder::new().prefix("nodal-fish-").tempdir()?;
    let vendor_dir = startup.path().join("fish").join("vendor_conf.d");
    std::fs::create_dir_all(&vendor_dir)?;
    std::fs::write(vendor_dir.join("nodalstudio.fish"), FISH_INTEGRATION)?;
    let existing = command
        .get_env("XDG_DATA_DIRS")
        .and_then(|value| value.to_str())
        .map(ToOwned::to_owned)
        .or_else(|| std::env::var("XDG_DATA_DIRS").ok())
        .filter(|value| !value.trim().is_empty())
        .unwrap_or_else(|| "/usr/local/share:/usr/share".to_owned());
    command.env(
        "XDG_DATA_DIRS",
        format!("{}:{existing}", startup.path().display()),
    );
    Ok(startup)
}

#[cfg(all(unix, not(feature = "mac-app-store")))]
pub(crate) fn prepare_bash_integration(
    args: &mut Vec<String>,
    trusted_env: &mut HashMap<String, String>,
) -> std::io::Result<Option<tempfile::TempDir>> {
    let simple_interactive = args
        .iter()
        .all(|arg| matches!(arg.as_str(), "-l" | "--login" | "-i"));
    if !simple_interactive {
        return Ok(None);
    }
    let is_login = args.iter().any(|arg| arg == "-l" || arg == "--login");
    let startup = tempfile::Builder::new().prefix("nodal-bash-").tempdir()?;
    let rc_path = startup.path().join("init.bash");
    std::fs::write(&rc_path, BASH_INTEGRATION)?;
    if is_login {
        trusted_env.insert("NODAL_BASH_LOGIN".to_owned(), "1".to_owned());
    }
    args.clear();
    args.push("--rcfile".to_owned());
    args.push(rc_path.to_string_lossy().into_owned());
    args.push("-i".to_owned());
    Ok(Some(startup))
}

#[cfg(windows)]
pub(crate) fn prepare_powershell_integration(
    args: &mut Vec<String>,
) -> std::io::Result<Option<tempfile::TempDir>> {
    let has_script_arg = args.iter().any(|arg| {
        let lower = arg.to_ascii_lowercase();
        lower == "-command" || lower == "-c" || lower == "-file" || lower == "-f"
    });
    if has_script_arg {
        return Ok(None);
    }
    let startup = tempfile::Builder::new().prefix("nodal-ps-").tempdir()?;
    let script_path = startup.path().join("init.ps1");
    std::fs::write(&script_path, POWERSHELL_INTEGRATION)?;
    let escaped = script_path.to_string_lossy().replace('\'', "''");
    args.push("-NoExit".to_owned());
    args.push("-Command".to_owned());
    args.push(format!(". '{escaped}'"));
    Ok(Some(startup))
}

/// Builds a non-invasive, session-scoped remote SSH bootstrap command that emits
/// OSC 7 (working directory) and OSC 133 (command boundaries & exit codes) for bash/zsh
/// without modifying any remote dotfiles (`~/.bashrc`, `~/.zshrc`, `~/.profile`).
pub(crate) fn remote_ssh_integration_command() -> String {
    r#"case "${SHELL##*/}" in
bash)
  __ns_d=$(mktemp -d 2>/dev/null)
  if [ -n "$__ns_d" ]; then
    cat >"$__ns_d/rc" <<'__NODAL_EOF__'
if [ -r "$HOME/.bash_profile" ]; then . "$HOME/.bash_profile"; elif [ -r "$HOME/.bash_login" ]; then . "$HOME/.bash_login"; elif [ -r "$HOME/.profile" ]; then . "$HOME/.profile"; elif [ -r "$HOME/.bashrc" ]; then . "$HOME/.bashrc"; fi
rm -rf -- "$__NODAL_RC_DIR" 2>/dev/null
unset __NODAL_RC_DIR
__nodal_r=0; __nodal_p=1; __nodal_c=0
__nodal_enc(){ local s="$1"; s="${s//$'\r'/}"; s="${s//$'\033'/}"; s="${s//$'\007'/}"; s="${s//%/%25}"; s="${s// /%20}"; s="${s//;/%3B}"; s="${s//\?/%3F}"; s="${s//#/%23}"; REPLY="$s"; }
__nodal_cwd(){ __nodal_enc "$PWD"; printf '\033]7;file://localhost%s\007' "$REPLY"; }
__nodal_pre(){ [ "$__nodal_p" -eq 1 ] && return; case "$BASH_COMMAND" in __nodal_*) return;; esac; if [ "$__nodal_r" -eq 0 ]; then __nodal_r=1; __nodal_cwd; local raw="${BASH_COMMAND%%$'\n'*}"; __nodal_enc "${raw:0:140}"; printf '\033]133;C;cmd=%s\007' "$REPLY"; fi; }
__nodal_pstart(){ __nodal_c=$?; __nodal_p=1; if [ "$__nodal_r" -eq 1 ]; then printf '\033]133;D;%d\007' "$__nodal_c"; __nodal_r=0; fi; return "$__nodal_c"; }
__nodal_pend(){ __nodal_cwd; printf '\033]133;A\007'; __nodal_p=0; return "$__nodal_c"; }
trap '__nodal_pre' DEBUG
if [ -z "${PROMPT_COMMAND:-}" ]; then PROMPT_COMMAND="__nodal_pstart;__nodal_pend"; elif [[ "$(declare -p PROMPT_COMMAND 2>/dev/null)" == "declare -a"* ]]; then PROMPT_COMMAND=("__nodal_pstart" "${PROMPT_COMMAND[@]}" "__nodal_pend"); else PROMPT_COMMAND="__nodal_pstart;${PROMPT_COMMAND};__nodal_pend"; fi
__NODAL_EOF__
    export __NODAL_RC_DIR="$__ns_d"
    exec "$SHELL" --rcfile "$__ns_d/rc" -i
  fi
  exec "$SHELL" -l
  ;;
zsh)
  __ns_d=$(mktemp -d 2>/dev/null)
  if [ -n "$__ns_d" ]; then
    cat >"$__ns_d/.zshenv" <<'__NODAL_EOF__'
if (( ${+__NODAL_ORIG_ZDOTDIR} )); then builtin export ZDOTDIR="$__NODAL_ORIG_ZDOTDIR"; else builtin unset ZDOTDIR; fi
builtin unset __NODAL_ORIG_ZDOTDIR
rm -rf -- "$__NODAL_RC_DIR" 2>/dev/null; builtin unset __NODAL_RC_DIR
[ -r "${ZDOTDIR:-$HOME}/.zshenv" ] && builtin source "${ZDOTDIR:-$HOME}/.zshenv"
if [[ -o interactive ]]; then
  __nodal_r=0
  __nodal_enc(){ builtin local s="$1"; s="${s//$'\r'/}"; s="${s//$'\033'/}"; s="${s//$'\007'/}"; s="${s//\%/%25}"; s="${s// /%20}"; s="${s//;/%3B}"; s="${s//\?/%3F}"; s="${s//\#/%23}"; REPLY="$s"; }
  __nodal_cwd(){ __nodal_enc "$PWD"; builtin printf '\e]7;file://localhost%s\a' "$REPLY"; }
  __nodal_precmd(){ builtin local -i c=$?; if (( __nodal_r )); then builtin printf '\e]133;D;%d\a' "$c"; __nodal_r=0; fi; __nodal_cwd; builtin printf '\e]133;A\a'; }
  __nodal_preexec(){ __nodal_cwd; __nodal_r=1; builtin local raw="${1%%$'\n'*}"; __nodal_enc "${raw[1,140]}"; builtin printf '\e]133;C;cmd=%s\a' "$REPLY"; }
  autoload -Uz add-zsh-hook && add-zsh-hook precmd __nodal_precmd && add-zsh-hook preexec __nodal_preexec
fi
__NODAL_EOF__
    [ -n "${ZDOTDIR+x}" ] && export __NODAL_ORIG_ZDOTDIR="$ZDOTDIR"
    export __NODAL_RC_DIR="$__ns_d" ZDOTDIR="$__ns_d"
    exec "$SHELL" -l
  fi
  exec "$SHELL" -l
  ;;
*)
  exec "${SHELL:-/bin/sh}" -l
  ;;
esac"#
        .to_owned()
}

#[cfg(feature = "mac-app-store")]
const BUILTIN_ZSHRC_BASE: &str = r#"# Nodal Studio App Store sandbox base zsh configuration (managed automatically).
export CLICOLOR=1
export LSCOLORS=GxFxCxDxBxegedabagaced
PROMPT='%F{cyan}%~%f %# '

alias ll='ls -lah'
alias la='ls -la'
alias l='ls -CF'

HISTFILE="${NODAL_TERMINAL_DATA:-$HOME}/.zsh_history"
HISTSIZE=5000
SAVEHIST=5000
setopt APPEND_HISTORY SHARE_HISTORY HIST_IGNORE_DUPS HIST_IGNORE_SPACE

autoload -Uz compinit
compinit -C -d "${NODAL_TERMINAL_DATA:-$HOME}/.zcompdump" 2>/dev/null || true
"#;

#[cfg(feature = "mac-app-store")]
const BUILTIN_ZSHRC_USER_HOOK: &str = r#"
if [[ -n "$HOME" && "$HOME" != "$NODAL_TERMINAL_DATA" && -r "$HOME/.zshrc" ]]; then
  source "$HOME/.zshrc" || print -P "%F{yellow}[Nodal Sandbox] User ~/.zshrc reported an error. External toolchains (e.g. Homebrew, nvm) may be restricted by App Sandbox; you can switch back to the built-in config in Settings.%f"
fi
"#;

#[cfg(feature = "mac-app-store")]
pub(crate) fn ensure_builtin_zdotdir(
    terminal_home: &Path,
    use_user_shell_config: bool,
) -> Result<PathBuf, String> {
    let dir_name = if use_user_shell_config {
        ".nodal-zdotdir-user"
    } else {
        ".nodal-zdotdir-basic"
    };
    let zdotdir = terminal_home.join(dir_name);
    std::fs::create_dir_all(&zdotdir)
        .map_err(|error| format!("Unable to prepare shell configuration directory: {error}"))?;
    let mut contents = String::from(BUILTIN_ZSHRC_BASE);
    if use_user_shell_config {
        contents.push_str(BUILTIN_ZSHRC_USER_HOOK);
    }
    contents.push_str(ZSH_INTEGRATION);
    let zshrc_path = zdotdir.join(".zshrc");
    let needs_write = std::fs::read_to_string(&zshrc_path).ok().as_deref() != Some(&contents);
    if needs_write {
        use std::io::Write;
        let write_config = || -> std::io::Result<()> {
            let mut config = tempfile::NamedTempFile::new_in(&zdotdir)?;
            config.write_all(contents.as_bytes())?;
            config.persist(&zshrc_path)?;
            Ok(())
        };
        write_config()
            .map_err(|error| format!("Unable to write built-in zsh configuration: {error}"))?;
    }
    Ok(zdotdir)
}

#[cfg(feature = "mac-app-store")]
pub(crate) struct SandboxTerminalContext {
    pub cwd: PathBuf,
    pub cwd_source: super::TerminalCwdSource,
    pub terminal_home: PathBuf,
    pub trusted_env: HashMap<String, String>,
    pub access_guards: Vec<crate::file_access::Access>,
    pub authorized_roots: Vec<PathBuf>,
}

#[cfg(feature = "mac-app-store")]
fn structured_term_error(code: &str, message: impl AsRef<str>) -> String {
    format!("[NODAL_TERM_ERR:{code}] {}", message.as_ref())
}

#[cfg(feature = "mac-app-store")]
fn is_symlink_escape(requested_path: &Path, terminal_home: &Path, normalized: &Path) -> bool {
    let mut cursor = requested_path.parent();
    while let Some(parent) = cursor {
        let parent_norm = crate::file_access::normalize_path(parent);
        let parent_permitted =
            crate::file_access::is_same_or_descendant(&parent_norm, terminal_home)
                || crate::file_access::is_authorized(&parent_norm);
        if parent_permitted {
            return !crate::file_access::is_same_or_descendant(normalized, &parent_norm);
        }
        cursor = parent.parent();
    }
    false
}

#[cfg(feature = "mac-app-store")]
fn sandbox_cwd_denied(raw_requested: &str, terminal_home: &Path, normalized: &Path) -> String {
    let requested_path = Path::new(raw_requested);
    if is_symlink_escape(requested_path, terminal_home, normalized) {
        return structured_term_error(
            "SYMLINK_ESCAPE",
            format!("Access denied: `{raw_requested}` resolves outside your authorized folder."),
        );
    }
    if !requested_path.exists() {
        return structured_term_error(
            "FOLDER_NOT_FOUND",
            format!(
                "Folder `{raw_requested}` was moved, deleted, or is no longer accessible. Re-select it or start in the app container."
            ),
        );
    }
    structured_term_error(
        "FOLDER_PERMISSION_REQUIRED",
        format!(
            "Folder permission is required for `{raw_requested}`. Choose the folder in the system picker or start in the app container."
        ),
    )
}

#[cfg(feature = "mac-app-store")]
pub(crate) fn resolve_sandbox_terminal_context(
    terminal_home_raw: &Path,
    requested_cwd: Option<&str>,
    custom_home_dir: Option<&str>,
    use_user_shell_config: bool,
    fallback_to_container: bool,
    shell_name: &str,
) -> Result<SandboxTerminalContext, String> {
    let terminal_home = sandbox_container_dir(terminal_home_raw)?;

    let mut access_guards = Vec::new();
    let mut authorized_roots = Vec::new();

    // 1. Optional user-authorized home directory (never requested by default).
    let mut shell_home = terminal_home.clone();
    if let Some(raw_home) = custom_home_dir
        .map(str::trim)
        .filter(|value| !value.is_empty() && !fallback_to_container)
    {
        let normalized_home = crate::file_access::normalize_path(Path::new(raw_home));
        if normalized_home != terminal_home {
            match crate::file_access::access(&normalized_home) {
                Ok(guard) if normalized_home.is_dir() => {
                    shell_home.clone_from(&normalized_home);
                    authorized_roots.push(normalized_home);
                    access_guards.push(guard);
                }
                Ok(_) => {
                    return Err(structured_term_error(
                        "FOLDER_NOT_FOUND",
                        "The configured home folder no longer exists. Choose it again or reset to the app container.",
                    ));
                }
                Err(_) => {
                    return Err(structured_term_error(
                        "HOME_PERMISSION_REQUIRED",
                        "Home folder permission is missing or expired. Re-authorize it in Settings or switch back to the app container.",
                    ));
                }
            }
        }
    }

    // 2. Working directory (cwd): container default or security-scoped authorized folder.
    let (cwd, cwd_source) = match requested_cwd
        .map(str::trim)
        .filter(|value| !value.is_empty() && !fallback_to_container)
    {
        None => (
            terminal_home.clone(),
            super::TerminalCwdSource::ContainerFallback,
        ),
        Some(raw_requested) => {
            let requested_path = Path::new(raw_requested);
            let normalized = crate::file_access::normalize_path(requested_path);
            if crate::file_access::is_same_or_descendant(&normalized, &terminal_home)
                && normalized.is_dir()
            {
                (normalized, super::TerminalCwdSource::ContainerFallback)
            } else {
                // Acquire security-scoped bookmark (supports ancestor directory matching and
                // blocks symlink escapes because both Swift and Rust canonicalize real paths).
                let guard = crate::file_access::access(&normalized)
                    .map_err(|_| sandbox_cwd_denied(raw_requested, &terminal_home, &normalized))?;
                if !normalized.is_dir() {
                    return Err(structured_term_error(
                        "FOLDER_NOT_FOUND",
                        format!(
                            "The selected folder no longer exists: {raw_requested}. Choose another folder or start in the app container."
                        ),
                    ));
                }
                authorized_roots.push(normalized.clone());
                access_guards.push(guard);
                (normalized, super::TerminalCwdSource::AuthorizedFolder)
            }
        }
    };

    let mut trusted_env = HashMap::new();
    trusted_env.insert("HOME".to_owned(), shell_home.to_string_lossy().into_owned());
    trusted_env.insert(
        "NODAL_TERMINAL_DATA".to_owned(),
        terminal_home.to_string_lossy().into_owned(),
    );
    if shell_name.eq_ignore_ascii_case("zsh") {
        let zdotdir = ensure_builtin_zdotdir(&terminal_home, use_user_shell_config)?;
        trusted_env.insert("ZDOTDIR".to_owned(), zdotdir.to_string_lossy().into_owned());
    }

    Ok(SandboxTerminalContext {
        cwd,
        cwd_source,
        terminal_home,
        trusted_env,
        access_guards,
        authorized_roots,
    })
}

#[cfg(feature = "mac-app-store")]
pub(crate) fn sandbox_container_dir(home: &Path) -> Result<PathBuf, String> {
    std::fs::create_dir_all(home)
        .map_err(|error| format!("Unable to create the terminal folder: {error}"))?;
    home.canonicalize()
        .map_err(|error| format!("Unable to open the terminal folder: {error}"))
}

#[cfg(windows)]
fn find_in_path(binary: &str) -> Option<String> {
    let path_var = std::env::var_os("PATH")?;
    for dir in std::env::split_paths(&path_var) {
        let candidate = dir.join(binary);
        if candidate.is_file() {
            return Some(candidate.to_string_lossy().into_owned());
        }
    }
    None
}

#[cfg(windows)]
pub(crate) fn list_profiles() -> Vec<ShellProfile> {
    let mut profiles = Vec::new();
    let mut seen = HashSet::new();

    let mut push_profile = |id: &str, label: &str, path: String, args: Vec<String>| {
        let key = path.to_ascii_lowercase();
        if !seen.insert(key) {
            return;
        }
        let is_default = profiles.is_empty();
        profiles.push(ShellProfile {
            id: id.to_owned(),
            label: label.to_owned(),
            path,
            args,
            is_default,
        });
    };

    if let Some(pwsh) = find_in_path("pwsh.exe") {
        push_profile("pwsh", "PowerShell 7", pwsh, vec!["-NoLogo".to_owned()]);
    }
    if let Some(powershell) = find_in_path("powershell.exe") {
        push_profile(
            "powershell",
            "Windows PowerShell",
            powershell,
            vec!["-NoLogo".to_owned()],
        );
    }
    for git_bash in [
        r"C:\Program Files\Git\bin\bash.exe",
        r"C:\Program Files (x86)\Git\bin\bash.exe",
    ] {
        if Path::new(git_bash).is_file() {
            push_profile(
                "git-bash",
                "Git Bash",
                git_bash.to_owned(),
                vec!["--login".to_owned(), "-i".to_owned()],
            );
            break;
        }
    }
    if let Some(wsl) = find_in_path("wsl.exe") {
        push_profile("wsl", "WSL", wsl, Vec::new());
    }
    let comspec = std::env::var("COMSPEC").unwrap_or_else(|_| "cmd.exe".to_owned());
    push_profile("cmd", "Command Prompt", comspec, Vec::new());

    profiles
}

pub(crate) fn resolve_shell(
    requested: Option<&str>,
) -> Result<(String, Vec<String>, String), String> {
    let profiles = list_profiles();
    if let Some(trimmed) = requested.map(str::trim).filter(|value| !value.is_empty()) {
        if let Some(matched) = profiles
            .iter()
            .find(|profile| profile.id.eq_ignore_ascii_case(trimmed) || profile.path == trimmed)
        {
            return Ok((
                matched.path.clone(),
                matched.args.clone(),
                shell_display_name(&matched.path),
            ));
        }

        #[cfg(not(feature = "mac-app-store"))]
        {
            let explicit = Path::new(trimmed);
            #[cfg(unix)]
            let valid = explicit.is_absolute() && is_executable_file(explicit);
            #[cfg(windows)]
            let valid = explicit.is_file() || find_in_path(trimmed).is_some();

            if valid {
                #[cfg(unix)]
                let args = unix_shell_args(trimmed);
                #[cfg(windows)]
                let args = Vec::new();
                return Ok((trimmed.to_owned(), args, shell_display_name(trimmed)));
            }
        }
        return Err(format!("Requested shell is unavailable: {trimmed}"));
    }

    let default_profile = profiles
        .into_iter()
        .find(|profile| profile.is_default)
        .ok_or_else(|| "No interactive shell profile was found on this system.".to_owned())?;

    let display = shell_display_name(&default_profile.path);
    Ok((default_profile.path, default_profile.args, display))
}

pub(crate) fn is_blocked_user_env_key(key: &str) -> bool {
    let upper = key.to_ascii_uppercase();
    upper.starts_with("LD_")
        || upper.starts_with("DYLD_")
        || upper.starts_with("NODAL_SSH_ASKPASS")
        || matches!(
            upper.as_str(),
            "SSH_ASKPASS"
                | "SSH_ASKPASS_REQUIRE"
                | "SSH_AUTH_SOCK"
                | "BASH_ENV"
                | "ENV"
                | "ZDOTDIR"
                | "IFS"
                | "PROMPT_COMMAND"
                | "HOME"
                | "PATH"
                | "DISPLAY"
                | "NODE_OPTIONS"
                | "PYTHONSTARTUP"
                | "PYTHONPATH"
                | "GIT_SSH_COMMAND"
                | "GIT_EXEC_PATH"
        )
}

#[cfg(any(not(feature = "mac-app-store"), test))]
pub(crate) fn is_leaked_launcher_env_key(key: &str) -> bool {
    let lower = key.to_ascii_lowercase();
    lower == "npm_config_prefix"
        || lower == "npm_config_local_prefix"
        || lower == "npm_config_global_prefix"
        || lower == "npm_config_user_agent"
        || lower == "npm_execpath"
        || lower == "npm_node_execpath"
        || lower == "npm_command"
        || lower == "pnpm_script_src_dir"
        || lower == "pnpm_package_name"
        || lower == "berry_bin_folder"
        || lower == "yarn_wrap_output"
        || lower == "init_cwd"
        || lower.starts_with("npm_lifecycle_")
        || lower.starts_with("npm_package_")
}

#[cfg(not(feature = "mac-app-store"))]
pub(crate) fn strip_leaked_launcher_env_std(command: &mut std::process::Command) {
    for (key, _) in std::env::vars_os() {
        if key.to_str().is_some_and(is_leaked_launcher_env_key) {
            command.env_remove(&key);
        }
    }
}

pub(crate) fn build_command(
    program: &str,
    args: &[String],
    cwd: &Path,
    app_version: &str,
    extra_env: Option<&HashMap<String, String>>,
    trusted_env: Option<&HashMap<String, String>>,
) -> CommandBuilder {
    let mut command = CommandBuilder::new(program);
    #[cfg(not(feature = "mac-app-store"))]
    {
        // Strip npm/pnpm script launcher variables (notably `npm_config_prefix`,
        // which breaks `nvm` when the app is launched via `pnpm` or `npm`).
        for (key, _) in std::env::vars_os() {
            if let Some(name) = key.to_str()
                && is_leaked_launcher_env_key(name)
            {
                command.env_remove(&key);
            }
        }
    }
    #[cfg(feature = "mac-app-store")]
    {
        command.env_clear();
        command.env("PATH", "/usr/bin:/bin:/usr/sbin:/sbin");
        command.env("LANG", "en_US.UTF-8");
        command.env("SHELL", program);
        // App Sandbox permits PTY I/O but denies TIOCSCTTY on the slave.
        command.set_controlling_tty(false);
    }
    for arg in args {
        command.arg(arg);
    }
    command.cwd(cwd);
    command.env("TERM", "xterm-256color");
    command.env("COLORTERM", "truecolor");
    command.env("TERM_PROGRAM", "NodalStudio");
    command.env("TERM_PROGRAM_VERSION", app_version);

    #[cfg(all(unix, not(feature = "mac-app-store")))]
    {
        let lang_missing = std::env::var("LANG").map_or(true, |value| {
            value.trim().is_empty() || value.eq_ignore_ascii_case("C")
        });
        if lang_missing {
            command.env("LANG", "en_US.UTF-8");
        }
    }

    if let Some(vars) = extra_env {
        for (key, value) in vars {
            let trimmed = key.trim();
            if !trimmed.is_empty()
                && !trimmed.contains('=')
                && !trimmed.contains('\0')
                && !value.contains('\0')
                && !is_blocked_user_env_key(trimmed)
            {
                command.env(trimmed, value);
            }
        }
    }

    if let Some(vars) = trusted_env {
        for (key, value) in vars {
            let trimmed = key.trim();
            if !trimmed.is_empty()
                && !trimmed.contains('=')
                && !trimmed.contains('\0')
                && !value.contains('\0')
            {
                command.env(trimmed, value);
            }
        }
    }

    command
}

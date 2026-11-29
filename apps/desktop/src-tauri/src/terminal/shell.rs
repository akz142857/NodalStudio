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

#[cfg(any(not(feature = "mac-app-store"), test))]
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
pub(crate) fn resolve_initial_cwd(
    requested: Option<&str>,
    relative_path: Option<&str>,
    active_project_root: Option<PathBuf>,
) -> PathBuf {
    let home = resolve_home_dir();
    if let Some(trimmed) = requested.map(str::trim).filter(|value| !value.is_empty()) {
        let candidate = expand_tilde(trimmed, &home);
        if candidate.is_dir() {
            return candidate;
        }
        if candidate.is_file()
            && let Some(parent) = candidate.parent()
            && parent.is_dir()
        {
            return parent.to_path_buf();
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
                    return candidate;
                }
                if candidate.is_file()
                    && let Some(parent) = candidate.parent()
                    && parent.is_dir()
                {
                    return parent.to_path_buf();
                }
            }
        }
        return project_root;
    }
    home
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
        "/opt/homebrew/bin/zsh",
        "/bin/bash",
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
        ("zsh", "Zsh", "/bin/zsh", &["-f"][..]),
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

#[cfg(feature = "mac-app-store")]
pub(crate) fn sandbox_terminal_context(
    home: &Path,
    requested: Option<&str>,
) -> Result<(PathBuf, Option<HashMap<String, String>>), String> {
    std::fs::create_dir_all(home)
        .map_err(|error| format!("Unable to create the terminal folder: {error}"))?;
    let home = home
        .canonicalize()
        .map_err(|error| format!("Unable to open the terminal folder: {error}"))?;
    let cwd = requested
        .and_then(|path| Path::new(path).canonicalize().ok())
        .filter(|path| path.starts_with(&home) && path.is_dir())
        .unwrap_or_else(|| home.clone());
    Ok((
        cwd,
        Some(HashMap::from([(
            "HOME".to_owned(),
            home.to_string_lossy().into_owned(),
        )])),
    ))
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
                | "BASH_ENV"
                | "ENV"
                | "ZDOTDIR"
                | "IFS"
                | "PROMPT_COMMAND"
        )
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

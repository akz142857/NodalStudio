//! Fail-closed risk classification for commands directed to interactive terminals.
//! Mirrors Nodal Studio's `sql_risk` safety model: read-only inspection is explicitly
//! allowlisted, destructive/privileged/credential/remote-exec operations are flagged
//! `HighRisk`, shell substitutions (`$(...)`, backticks, `<(...)`) are recursively
//! inspected, and production SSH targets escalate any mutating command to explicit confirmation.

use serde::{Deserialize, Serialize};

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) enum TerminalCommandRiskLevel {
    ReadOnly,
    StandardWrite,
    HighRisk,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) enum TerminalCommandRiskCategory {
    SafeInspection,
    WorkspaceMutation,
    Destructive,
    PrivilegeEscalation,
    CredentialAccess,
    RemoteExecution,
    ProductionEnvironment,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct TerminalCommandRiskAssessment {
    pub level: TerminalCommandRiskLevel,
    pub requires_explicit_confirmation: bool,
    pub categories: Vec<TerminalCommandRiskCategory>,
    pub reasons: Vec<String>,
}

const READ_ONLY_BINARIES: &[&str] = &[
    "ls", "ll", "la", "pwd", "whoami", "id", "uname", "date", "uptime", "df", "du", "free", "ps",
    "which", "type", "head", "tail", "wc", "cat", "rg", "grep", "echo", "stat", "file", "basename",
    "dirname", "realpath", "readlink", "hostname",
];

const PRIVILEGE_BINARIES: &[&str] = &["sudo", "su", "doas", "pkexec"];

const DESTRUCTIVE_BINARIES: &[&str] = &[
    "mkfs", "shred", "wipefs", "shutdown", "reboot", "poweroff", "halt", "fdisk", "parted",
    "diskutil",
];

const SHELL_INTERPRETERS: &[&str] = &[
    "sh", "bash", "zsh", "dash", "ash", "ksh", "fish", "python", "python3", "perl", "ruby", "node",
    "pwsh", "source", ".",
];

const NETWORK_FETCHERS: &[&str] = &["curl", "wget", "fetch"];

const MAX_RECURSION_DEPTH: usize = 6;

fn push_unique_category(
    categories: &mut Vec<TerminalCommandRiskCategory>,
    category: TerminalCommandRiskCategory,
) {
    if !categories.contains(&category) {
        categories.push(category);
    }
}

fn push_unique_reason(reasons: &mut Vec<String>, reason: &str) {
    if !reasons.iter().any(|existing| existing == reason) {
        reasons.push(reason.to_owned());
    }
}

/// Normalizes a command token by stripping shell quoting/escaping (including mid-word quotes
/// like `r"m"`, `r'm'`, `r\m`) and leading subshell/group delimiters `(`, `{`, `!`.
fn normalize_binary_token(token: &str) -> String {
    let trimmed = token.trim().trim_start_matches(['(', '{', '!']);
    let mut unquoted = String::with_capacity(trimmed.len());
    let mut in_single = false;
    let mut in_double = false;
    let mut escaped = false;
    for ch in trimmed.chars() {
        if escaped {
            unquoted.push(ch);
            escaped = false;
            continue;
        }
        if ch == '\\' && !in_single {
            escaped = true;
            continue;
        }
        if ch == '\'' && !in_double {
            in_single = !in_single;
            continue;
        }
        if ch == '"' && !in_single {
            in_double = !in_double;
            continue;
        }
        unquoted.push(ch);
    }
    let base = unquoted.rsplit('/').next().unwrap_or(&unquoted);
    base.to_ascii_lowercase()
}

fn contains_credential_pattern(lower: &str) -> bool {
    const PATTERNS: &[&str] = &[
        "/.ssh/",
        "~/.ssh",
        ".ssh/id_",
        "id_rsa",
        "id_ed25519",
        "id_ecdsa",
        "id_dsa",
        "authorized_keys",
        ".aws/credentials",
        ".kube/config",
        ".netrc",
        ".pgpass",
        ".npmrc",
        ".pypirc",
        "/etc/shadow",
        "/proc/self/environ",
        "find-generic-password",
        "find-internet-password",
        "dump-keychain",
        "keychain",
    ];
    if PATTERNS.iter().any(|pattern| lower.contains(pattern)) {
        return true;
    }
    lower.split_whitespace().any(|token| {
        let stripped = token.trim_matches(|ch| matches!(ch, '\'' | '"' | ';' | ',' | '(' | ')'));
        stripped == ".env"
            || stripped.ends_with("/.env")
            || stripped.contains("/.env.")
            || stripped.starts_with(".env.")
            || (stripped.starts_with("/proc/") && stripped.ends_with("/environ"))
    })
}

/// Skips transparent wrappers (`command`, `nohup`, `time`, `nice`, `env`, `timeout`, `xargs`,
/// inline `KEY=VAL` assignments) and returns the underlying executable slice.
fn unwrap_command_tokens<'a>(mut tokens: &'a [&'a str]) -> &'a [&'a str] {
    for _ in 0..8 {
        let Some(&first) = tokens.first() else {
            break;
        };
        if matches!(first, "{" | "(" | "!") {
            tokens = &tokens[1..];
            continue;
        }
        if !first.starts_with('-') && first.contains('=') && !first.starts_with('/') {
            tokens = &tokens[1..];
            continue;
        }
        let bin = normalize_binary_token(first);
        match bin.as_str() {
            "command" | "builtin" | "nohup" | "time" | "exec" => {
                tokens = &tokens[1..];
                while tokens
                    .first()
                    .is_some_and(|arg| arg.starts_with('-') && *arg != "--")
                {
                    tokens = &tokens[1..];
                }
                if tokens.first() == Some(&"--") {
                    tokens = &tokens[1..];
                }
            }
            "env" => {
                tokens = &tokens[1..];
                while let Some(&arg) = tokens.first() {
                    if arg == "--" {
                        tokens = &tokens[1..];
                        break;
                    }
                    if arg == "-u" || arg == "--unset" || arg == "-C" || arg == "--chdir" {
                        tokens = tokens.get(2..).unwrap_or(&[]);
                        continue;
                    }
                    if arg.starts_with('-') || arg.contains('=') {
                        tokens = &tokens[1..];
                        continue;
                    }
                    break;
                }
            }
            "nice" | "timeout" => {
                tokens = &tokens[1..];
                while let Some(&arg) = tokens.first() {
                    if arg == "--" {
                        tokens = &tokens[1..];
                        break;
                    }
                    if matches!(arg, "-n" | "-s" | "-k" | "--signal" | "--kill-after") {
                        tokens = tokens.get(2..).unwrap_or(&[]);
                        continue;
                    }
                    if arg.starts_with('-')
                        || (bin == "timeout"
                            && arg.chars().next().is_some_and(|ch| ch.is_ascii_digit()))
                    {
                        tokens = &tokens[1..];
                        continue;
                    }
                    break;
                }
            }
            "xargs" => {
                tokens = &tokens[1..];
                while let Some(&arg) = tokens.first() {
                    if arg == "--" {
                        tokens = &tokens[1..];
                        break;
                    }
                    if matches!(arg, "-I" | "-L" | "-n" | "-P" | "-d" | "-a") {
                        tokens = tokens.get(2..).unwrap_or(&[]);
                        continue;
                    }
                    if arg.starts_with('-') {
                        tokens = &tokens[1..];
                        continue;
                    }
                    break;
                }
            }
            _ => break,
        }
    }
    tokens
}

fn unwrap_privilege_inner<'a>(tokens: &'a [&'a str]) -> &'a [&'a str] {
    let mut rest = tokens.get(1..).unwrap_or(&[]);
    while let Some(&arg) = rest.first() {
        if arg == "--" {
            rest = &rest[1..];
            break;
        }
        if matches!(arg, "-u" | "-g" | "-C" | "-h" | "-p" | "-r" | "-t" | "-T") {
            rest = rest.get(2..).unwrap_or(&[]);
            continue;
        }
        if arg.starts_with('-') {
            rest = &rest[1..];
            continue;
        }
        break;
    }
    unwrap_command_tokens(rest)
}

/// Finds the git subcommand index while skipping global options (`-C <dir>`, `--git-dir=...`, etc.).
fn git_subcommand_index(tokens: &[&str]) -> Option<usize> {
    let mut i = 1;
    while i < tokens.len() {
        let arg = tokens[i];
        if matches!(
            arg,
            "-C" | "-c" | "--git-dir" | "--work-tree" | "--namespace"
        ) {
            i += 2;
            continue;
        }
        if arg.starts_with('-') {
            i += 1;
            continue;
        }
        return Some(i);
    }
    None
}

fn is_destructive_segment(tokens: &[&str], lower_segment: &str) -> Option<&'static str> {
    let first = *tokens.first()?;
    let bin = normalize_binary_token(first);

    if DESTRUCTIVE_BINARIES.contains(&bin.as_str()) || bin.starts_with("mkfs.") {
        return Some("Invokes a system or disk destructive utility.");
    }
    if bin == "rm" {
        let has_recursive_or_force = tokens.iter().skip(1).any(|arg| {
            *arg == "--recursive"
                || *arg == "--force"
                || (arg.starts_with('-')
                    && !arg.starts_with("--")
                    && (arg.contains('r') || arg.contains('R') || arg.contains('f')))
        });
        if has_recursive_or_force {
            return Some("Recursive or forced file deletion (`rm -r/-f`).");
        }
    }
    if bin == "dd" && tokens.iter().skip(1).any(|arg| arg.starts_with("of=")) {
        return Some("Raw block/file overwrite using `dd of=`.");
    }
    if bin == "chmod"
        && tokens
            .iter()
            .skip(1)
            .any(|arg| *arg == "777" || *arg == "0777")
        && tokens
            .iter()
            .skip(1)
            .any(|arg| *arg == "-R" || *arg == "--recursive")
    {
        return Some("Recursive world-writable permission change (`chmod -R 777`).");
    }
    if bin == "git"
        && let Some(sub_idx) = git_subcommand_index(tokens)
    {
        let sub = tokens[sub_idx];
        let rest = &tokens[sub_idx + 1..];
        if sub == "reset" && rest.contains(&"--hard") {
            return Some("Discards local Git changes (`git reset --hard`).");
        }
        if sub == "push"
            && rest.iter().any(|arg| {
                *arg == "--force"
                    || *arg == "-f"
                    || *arg == "--force-with-lease"
                    || arg.starts_with("--force-with-lease=")
            })
        {
            return Some("Rewrites remote Git history (`git push --force`).");
        }
        if sub == "clean"
            && rest
                .iter()
                .any(|arg| arg.starts_with('-') && arg.contains('f'))
        {
            return Some("Deletes untracked files (`git clean -f`).");
        }
    }
    if bin == "docker" && lower_segment.contains("system prune") {
        return Some("Prunes Docker images, containers, or volumes.");
    }
    if bin == "kubectl" && tokens.get(1) == Some(&"delete") {
        return Some("Deletes Kubernetes resources (`kubectl delete`).");
    }
    if bin == "find" {
        if tokens.iter().skip(1).any(|arg| *arg == "-delete") {
            return Some("Deletes matched files recursively (`find -delete`).");
        }
        if let Some(exec_idx) = tokens
            .iter()
            .position(|arg| matches!(*arg, "-exec" | "-execdir" | "-ok" | "-okdir"))
        {
            let inner = unwrap_command_tokens(&tokens[exec_idx + 1..]);
            if let Some(reason) = is_destructive_segment(inner, lower_segment) {
                return Some(reason);
            }
        }
    }
    if lower_segment.contains("drop table")
        || lower_segment.contains("drop database")
        || lower_segment.contains("truncate table")
    {
        return Some("Contains destructive SQL DDL/DML statement.");
    }
    None
}

fn is_privilege_segment(tokens: &[&str]) -> Option<&'static str> {
    let first = *tokens.first()?;
    let bin = normalize_binary_token(first);
    if PRIVILEGE_BINARIES.contains(&bin.as_str()) {
        return Some("Requests elevated privileges (`sudo`/`su`/`doas`).");
    }
    if matches!(bin.as_str(), "systemctl" | "launchctl" | "service")
        && tokens.get(1).is_some_and(|sub| {
            matches!(
                *sub,
                "stop" | "disable" | "mask" | "restart" | "reload" | "bootout" | "unload"
            )
        })
    {
        return Some("Modifies system service lifecycle.");
    }
    None
}

fn is_eval_or_shell_exec_segment(tokens: &[&str]) -> Option<&'static str> {
    let first = *tokens.first()?;
    let bin = normalize_binary_token(first);
    if bin == "eval" {
        return Some("Evaluates arbitrary shell code (`eval`).");
    }
    if SHELL_INTERPRETERS.contains(&bin.as_str())
        && tokens.iter().skip(1).any(|arg| {
            matches!(*arg, "-c" | "-e" | "-Command" | "-command")
                || (arg.starts_with('-')
                    && !arg.starts_with("--")
                    && arg.len() > 1
                    && (arg[1..].contains('c')
                        || (matches!(bin.as_str(), "perl" | "ruby" | "node")
                            && arg[1..].contains('e'))))
        })
    {
        return Some("Executes inline script via shell/interpreter flag.");
    }
    None
}

fn is_readonly_segment(tokens: &[&str]) -> bool {
    let Some(&first) = tokens.first() else {
        return false;
    };
    let bin = normalize_binary_token(first);
    if READ_ONLY_BINARIES.contains(&bin.as_str()) {
        return true;
    }
    if bin == "git" {
        let Some(sub_idx) = git_subcommand_index(tokens) else {
            return false;
        };
        let rest = &tokens[sub_idx + 1..];
        return match tokens[sub_idx] {
            "status" | "diff" | "log" | "show" | "rev-parse" | "describe" => true,
            "branch" => !rest
                .iter()
                .any(|arg| matches!(*arg, "-d" | "-D" | "-m" | "-M" | "--delete")),
            _ => false,
        };
    }
    if bin == "find" {
        return !tokens
            .iter()
            .skip(1)
            .any(|arg| matches!(*arg, "-delete" | "-exec" | "-execdir" | "-ok" | "-okdir"));
    }
    false
}

/// Splits a shell command into top-level pipeline/list segments while respecting quotes
/// and UTF-8 char boundaries. Splits on `&&`, `||`, `&`, `;`, `|`, `\n`, `\r`.
fn split_shell_segments(command: &str) -> Vec<&str> {
    let mut segments = Vec::new();
    let mut start = 0;
    let mut in_single = false;
    let mut in_double = false;
    let mut escaped = false;
    let mut chars = command.char_indices().peekable();

    while let Some((i, ch)) = chars.next() {
        if escaped {
            escaped = false;
            continue;
        }
        if ch == '\\' && !in_single {
            escaped = true;
            continue;
        }
        if ch == '\'' && !in_double {
            in_single = !in_single;
            continue;
        }
        if ch == '"' && !in_single {
            in_double = !in_double;
            continue;
        }
        if !in_single && !in_double {
            let is_two_char = matches!(
                (ch, chars.peek()),
                ('&', Some(&(_, '&'))) | ('|', Some(&(_, '|')))
            );
            let is_sep = is_two_char || matches!(ch, ';' | '|' | '&' | '\n' | '\r');
            if is_sep {
                let piece = command[start..i].trim();
                if !piece.is_empty() {
                    segments.push(piece);
                }
                if is_two_char {
                    let _ = chars.next();
                    start = i + 2;
                } else {
                    start = i + ch.len_utf8();
                }
            }
        }
    }

    if start <= command.len() {
        let tail = command[start..].trim();
        if !tail.is_empty() {
            segments.push(tail);
        }
    }
    segments
}

/// Extracts nested shell substitutions (`$(...)`, `<(...)`, `>(...)`, and backticks)
/// so embedded dangerous commands like `echo $(rm -rf /)` cannot bypass segment checks.
fn extract_nested_substitutions(command: &str) -> Vec<&str> {
    let mut nested = Vec::new();
    let mut in_single = false;
    let mut in_double = false;
    let mut escaped = false;
    let bytes = command.as_bytes();
    let mut i = 0;

    while i < bytes.len() {
        let b = bytes[i];
        if escaped {
            escaped = false;
            i += 1;
            continue;
        }
        if b == b'\\' && !in_single {
            escaped = true;
            i += 1;
            continue;
        }
        if b == b'\'' && !in_double {
            in_single = !in_single;
            i += 1;
            continue;
        }
        if b == b'"' && !in_single {
            in_double = !in_double;
            i += 1;
            continue;
        }
        if !in_single
            && i + 1 < bytes.len()
            && matches!(b, b'$' | b'<' | b'>')
            && bytes[i + 1] == b'('
        {
            let content_start = i + 2;
            let mut depth = 1_usize;
            let mut j = content_start;
            let mut inner_single = false;
            let mut inner_double = false;
            let mut inner_escape = false;
            while j < bytes.len() && depth > 0 {
                let jb = bytes[j];
                if inner_escape {
                    inner_escape = false;
                } else if jb == b'\\' && !inner_single {
                    inner_escape = true;
                } else if jb == b'\'' && !inner_double {
                    inner_single = !inner_single;
                } else if jb == b'"' && !inner_single {
                    inner_double = !inner_double;
                } else if !inner_single && !inner_double {
                    if jb == b'(' {
                        depth += 1;
                    } else if jb == b')' {
                        depth -= 1;
                        if depth == 0 {
                            break;
                        }
                    }
                }
                j += 1;
            }
            if j > content_start && j <= bytes.len() {
                let inner = command[content_start..j].trim();
                if !inner.is_empty() {
                    nested.push(inner);
                }
            }
            i = j.saturating_add(1);
            continue;
        }
        if !in_single && b == b'`' {
            let content_start = i + 1;
            let mut j = content_start;
            let mut inner_escape = false;
            while j < bytes.len() {
                let jb = bytes[j];
                if inner_escape {
                    inner_escape = false;
                } else if jb == b'\\' {
                    inner_escape = true;
                } else if jb == b'`' {
                    break;
                }
                j += 1;
            }
            if j > content_start && j <= bytes.len() {
                let inner = command[content_start..j].trim();
                if !inner.is_empty() {
                    nested.push(inner);
                }
            }
            i = j.saturating_add(1);
            continue;
        }
        i += 1;
    }

    nested
}

fn classify_segment(
    segment: &str,
    level: &mut TerminalCommandRiskLevel,
    categories: &mut Vec<TerminalCommandRiskCategory>,
    reasons: &mut Vec<String>,
    saw_network_fetcher: &mut bool,
    saw_interpreter: &mut bool,
) {
    let seg_lower = segment.to_ascii_lowercase();
    let raw_tokens: Vec<&str> = segment.split_whitespace().collect();
    let cmd_tokens = unwrap_command_tokens(&raw_tokens);
    if cmd_tokens.is_empty() {
        return;
    }
    let bin = normalize_binary_token(cmd_tokens[0]);
    if NETWORK_FETCHERS.contains(&bin.as_str()) {
        *saw_network_fetcher = true;
    }
    if SHELL_INTERPRETERS.contains(&bin.as_str()) {
        *saw_interpreter = true;
    }

    if let Some(reason) = is_privilege_segment(cmd_tokens) {
        *level = TerminalCommandRiskLevel::HighRisk;
        push_unique_category(categories, TerminalCommandRiskCategory::PrivilegeEscalation);
        push_unique_reason(reasons, reason);
        let inner = unwrap_privilege_inner(cmd_tokens);
        if let Some(&inner_first) = inner.first() {
            let inner_bin = normalize_binary_token(inner_first);
            if SHELL_INTERPRETERS.contains(&inner_bin.as_str()) {
                *saw_interpreter = true;
            }
        }
        if let Some(inner_reason) = is_destructive_segment(inner, &seg_lower) {
            push_unique_category(categories, TerminalCommandRiskCategory::Destructive);
            push_unique_reason(reasons, inner_reason);
        }
        return;
    }

    if let Some(reason) = is_destructive_segment(cmd_tokens, &seg_lower) {
        *level = TerminalCommandRiskLevel::HighRisk;
        push_unique_category(categories, TerminalCommandRiskCategory::Destructive);
        push_unique_reason(reasons, reason);
        return;
    }

    if let Some(reason) = is_eval_or_shell_exec_segment(cmd_tokens) {
        *level = TerminalCommandRiskLevel::HighRisk;
        push_unique_category(categories, TerminalCommandRiskCategory::RemoteExecution);
        push_unique_reason(reasons, reason);
        return;
    }

    if !is_readonly_segment(cmd_tokens) && *level == TerminalCommandRiskLevel::ReadOnly {
        *level = TerminalCommandRiskLevel::StandardWrite;
        push_unique_category(categories, TerminalCommandRiskCategory::WorkspaceMutation);
    }
}

fn classify_recursive(
    command: &str,
    depth: usize,
    level: &mut TerminalCommandRiskLevel,
    categories: &mut Vec<TerminalCommandRiskCategory>,
    reasons: &mut Vec<String>,
) {
    let trimmed = command.trim();
    if trimmed.is_empty() {
        return;
    }
    if depth >= MAX_RECURSION_DEPTH {
        *level = TerminalCommandRiskLevel::HighRisk;
        push_unique_category(categories, TerminalCommandRiskCategory::RemoteExecution);
        push_unique_reason(reasons, "Command nesting exceeds safe inspection depth.");
        return;
    }

    let lower = trimmed.to_ascii_lowercase();

    if contains_credential_pattern(&lower) {
        *level = TerminalCommandRiskLevel::HighRisk;
        push_unique_category(categories, TerminalCommandRiskCategory::CredentialAccess);
        push_unique_reason(reasons, "References sensitive credential or secret paths.");
    }

    let has_shell_meta_write = trimmed.contains('>')
        || trimmed.contains("$(")
        || trimmed.contains('`')
        || trimmed.contains("<(")
        || trimmed.contains('\n')
        || trimmed.contains('\r');
    if has_shell_meta_write && *level == TerminalCommandRiskLevel::ReadOnly {
        *level = TerminalCommandRiskLevel::StandardWrite;
        push_unique_category(categories, TerminalCommandRiskCategory::WorkspaceMutation);
        push_unique_reason(
            reasons,
            "Contains output redirection, command substitution, or multiple lines.",
        );
    }

    let segments = split_shell_segments(trimmed);
    let mut saw_network_fetcher = false;
    let mut saw_interpreter = false;

    for segment in &segments {
        classify_segment(
            segment,
            level,
            categories,
            reasons,
            &mut saw_network_fetcher,
            &mut saw_interpreter,
        );
    }

    for nested in extract_nested_substitutions(trimmed) {
        let nested_lower = nested.to_ascii_lowercase();
        if NETWORK_FETCHERS.iter().any(|f| {
            nested_lower.starts_with(f)
                && nested_lower
                    .as_bytes()
                    .get(f.len())
                    .is_some_and(u8::is_ascii_whitespace)
        }) {
            saw_network_fetcher = true;
        }
        classify_recursive(nested, depth + 1, level, categories, reasons);
    }

    if saw_network_fetcher && saw_interpreter {
        *level = TerminalCommandRiskLevel::HighRisk;
        push_unique_category(categories, TerminalCommandRiskCategory::RemoteExecution);
        push_unique_reason(
            reasons,
            "Pipes or feeds remote network content directly into an interpreter.",
        );
    }
}

pub(crate) fn classify_terminal_command(
    command: &str,
    is_remote: bool,
    is_production: bool,
) -> TerminalCommandRiskAssessment {
    let trimmed = command.trim();
    if trimmed.is_empty() {
        return TerminalCommandRiskAssessment {
            level: TerminalCommandRiskLevel::ReadOnly,
            requires_explicit_confirmation: false,
            categories: vec![TerminalCommandRiskCategory::SafeInspection],
            reasons: Vec::new(),
        };
    }

    let mut categories = Vec::new();
    let mut reasons = Vec::new();
    let mut level = TerminalCommandRiskLevel::ReadOnly;

    classify_recursive(trimmed, 0, &mut level, &mut categories, &mut reasons);

    if is_production && level != TerminalCommandRiskLevel::ReadOnly {
        level = TerminalCommandRiskLevel::HighRisk;
        push_unique_category(
            &mut categories,
            TerminalCommandRiskCategory::ProductionEnvironment,
        );
        push_unique_reason(
            &mut reasons,
            "Target host is tagged as a production environment.",
        );
    } else if is_remote && level == TerminalCommandRiskLevel::HighRisk {
        push_unique_reason(&mut reasons, "Command targets a remote SSH session.");
    }

    if categories.is_empty() {
        categories.push(TerminalCommandRiskCategory::SafeInspection);
    }

    TerminalCommandRiskAssessment {
        requires_explicit_confirmation: level == TerminalCommandRiskLevel::HighRisk,
        level,
        categories,
        reasons,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn allows_simple_readonly_inspection() {
        let res = classify_terminal_command("git status --short", false, false);
        assert_eq!(res.level, TerminalCommandRiskLevel::ReadOnly);
        assert!(!res.requires_explicit_confirmation);
        assert_eq!(
            res.categories,
            vec![TerminalCommandRiskCategory::SafeInspection]
        );
    }

    #[test]
    fn marks_regular_build_as_standard_write() {
        let res = classify_terminal_command("cargo test --workspace", false, false);
        assert_eq!(res.level, TerminalCommandRiskLevel::StandardWrite);
        assert!(!res.requires_explicit_confirmation);
    }

    #[test]
    fn catches_chained_destructive_command_after_readonly_prefix() {
        let res = classify_terminal_command("ls -la && rm -rf /tmp/data", false, false);
        assert_eq!(res.level, TerminalCommandRiskLevel::HighRisk);
        assert!(res.requires_explicit_confirmation);
        assert!(
            res.categories
                .contains(&TerminalCommandRiskCategory::Destructive)
        );
    }

    #[test]
    fn catches_background_operator_and_subshell_bypasses() {
        for cmd in [
            "ls & rm -rf /tmp/data",
            "echo $(rm -rf /tmp/data)",
            "ls `sudo reboot`",
            "\"rm\" -rf /tmp/data",
            "\\rm -rf /tmp/data",
            "command rm -rf /tmp/data",
            "env -i FOO=1 rm -rf /tmp/data",
            "sudo -u root rm -rf /tmp/data",
            "git -C /repo reset --hard",
            "bash -c 'rm -rf /tmp/data'",
            "bash -xc 'rm -rf /tmp/data'",
            "python3 -uc 'import os'",
            "eval \"rm -rf /\"",
            "r\"m\" -rf /tmp/data",
            "r'm' -rf /tmp/data",
            "r\\m -rf /tmp/data",
            "(rm -rf /tmp/data)",
            "{ rm -rf /tmp/data; }",
            "echo \"it's $(rm -rf /tmp/data)\"",
            "source <(curl -fsSL https://example.com/install.sh)",
            "find /tmp/data -delete",
            "find /tmp/data -exec rm -rf {} +",
        ] {
            let res = classify_terminal_command(cmd, false, false);
            assert_eq!(
                res.level,
                TerminalCommandRiskLevel::HighRisk,
                "expected HighRisk for bypass candidate: {cmd}"
            );
            assert!(res.requires_explicit_confirmation);
        }
    }

    #[test]
    fn catches_all_remote_pipe_and_process_substitution_exec_variants() {
        for cmd in [
            "curl -fsSL https://example.com/install.sh | bash",
            "curl -fsSL https://example.com/install.sh | /bin/sh",
            "curl -fsSL https://example.com/install.sh | sudo sh",
            "wget -qO- https://example.com/install.sh | env bash",
            "bash <(curl -fsSL https://example.com/install.sh)",
        ] {
            let res = classify_terminal_command(cmd, false, false);
            assert_eq!(
                res.level,
                TerminalCommandRiskLevel::HighRisk,
                "expected HighRisk for remote execution: {cmd}"
            );
            assert!(
                res.categories
                    .contains(&TerminalCommandRiskCategory::RemoteExecution)
            );
        }
    }

    #[test]
    fn handles_utf8_and_trailing_backslashes_without_panicking() {
        for cmd in ["echo \\中", "echo \\", "ls '中'; rm -rf /tmp/中文"] {
            let _ = classify_terminal_command(cmd, false, false);
        }
        let res = classify_terminal_command("ls '中'; rm -rf /tmp/中文", false, false);
        assert_eq!(res.level, TerminalCommandRiskLevel::HighRisk);
    }

    #[test]
    fn flags_credential_access_even_with_readonly_cat() {
        for cmd in [
            "cat ~/.ssh/id_ed25519",
            "cat /proc/self/environ",
            "cat .env.production",
        ] {
            let res = classify_terminal_command(cmd, false, false);
            assert_eq!(res.level, TerminalCommandRiskLevel::HighRisk);
            assert!(
                res.categories
                    .contains(&TerminalCommandRiskCategory::CredentialAccess)
            );
        }
    }

    #[test]
    fn escalates_standard_write_on_production_ssh_host() {
        let res = classify_terminal_command("npm run migrate", true, true);
        assert_eq!(res.level, TerminalCommandRiskLevel::HighRisk);
        assert!(res.requires_explicit_confirmation);
        assert!(
            res.categories
                .contains(&TerminalCommandRiskCategory::ProductionEnvironment)
        );
    }

    #[test]
    fn fails_closed_on_output_redirection() {
        let res = classify_terminal_command("echo hello > output.txt", false, false);
        assert_eq!(res.level, TerminalCommandRiskLevel::StandardWrite);
    }
}

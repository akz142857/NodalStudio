use std::path::{Path, PathBuf};
use std::process::Command;

use serde::Serialize;

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub(super) enum LocalPathKind {
    File,
    Html,
    Directory,
}

fn normalize_canonical_path(path: PathBuf) -> PathBuf {
    #[cfg(target_os = "windows")]
    {
        let raw = path.to_string_lossy();
        if let Some(rest) = raw.strip_prefix(r"\\?\UNC\") {
            return PathBuf::from(format!(r"\\{rest}"));
        }
        if let Some(rest) = raw.strip_prefix(r"\\?\") {
            return PathBuf::from(rest);
        }
    }
    path
}

pub(super) fn resolve_path(raw: &str, cwd: Option<&Path>, home: &Path) -> Option<PathBuf> {
    if raw.is_empty() || raw.len() > 8192 || raw.chars().any(char::is_control) {
        return None;
    }
    let path = if let Ok(url) = reqwest::Url::parse(raw)
        && url.scheme() == "file"
    {
        if url.host_str().is_some() || url.query().is_some() || url.fragment().is_some() {
            return None;
        }
        url.to_file_path().ok()?
    } else {
        super::shell::expand_tilde(raw, home)
    };
    let absolute = if path.is_absolute() {
        path
    } else {
        cwd.filter(|path| path.is_absolute())?.join(path)
    };
    absolute.canonicalize().ok().map(normalize_canonical_path)
}

pub(super) fn path_kind(path: &Path) -> Option<LocalPathKind> {
    let metadata = path.metadata().ok()?;
    if metadata.is_dir() {
        return Some(LocalPathKind::Directory);
    }
    if !metadata.is_file() {
        return None;
    }
    let extension = path
        .extension()
        .and_then(|value| value.to_str())
        .unwrap_or_default()
        .to_ascii_lowercase();
    Some(if matches!(extension.as_str(), "html" | "htm") {
        LocalPathKind::Html
    } else {
        LocalPathKind::File
    })
}

fn should_reveal_extension(extension: &str) -> bool {
    matches!(
        extension,
        "action"
            | "app"
            | "applescript"
            | "bat"
            | "cmd"
            | "com"
            | "command"
            | "cpl"
            | "desktop"
            | "exe"
            | "fileloc"
            | "hta"
            | "inetloc"
            | "jar"
            | "js"
            | "jse"
            | "lnk"
            | "msc"
            | "msi"
            | "pif"
            | "pkg"
            | "ps1"
            | "reg"
            | "scpt"
            | "scr"
            | "terminal"
            | "url"
            | "vbe"
            | "vbs"
            | "webloc"
            | "workflow"
            | "wsf"
            | "wsh"
    )
}

pub(super) fn open_path(path: &Path, kind: LocalPathKind) -> Result<(), String> {
    let normalized = normalize_canonical_path(path.to_path_buf());
    let path = normalized.as_path();
    let extension = path
        .extension()
        .and_then(|value| value.to_str())
        .unwrap_or_default()
        .to_ascii_lowercase();
    let reveal = should_reveal_extension(&extension);
    #[cfg(unix)]
    let reveal = reveal
        || (kind == LocalPathKind::File
            && path.metadata().is_ok_and(|metadata| {
                use std::os::unix::fs::PermissionsExt;
                metadata.permissions().mode() & 0o111 != 0
            }));

    #[cfg(target_os = "macos")]
    let result = {
        let mut command = Command::new("/usr/bin/open");
        if reveal {
            command.arg("-R");
        } else if kind == LocalPathKind::Html {
            use objc2_app_kit::NSWorkspace;
            use objc2_foundation::{NSString, NSURL};
            let web = NSURL::URLWithString(&NSString::from_str("https://localhost"))
                .ok_or("Could not look up the default browser.")?;
            let browser = NSWorkspace::sharedWorkspace()
                .URLForApplicationToOpenURL(&web)
                .and_then(|application| application.path())
                .ok_or("No default browser is available.")?;
            command.arg("-a").arg(browser.to_string());
        } else if kind == LocalPathKind::Directory {
            command.args(["-a", "Finder"]);
        }
        command.arg("--").arg(path).status()
    };

    #[cfg(target_os = "windows")]
    let result = if reveal {
        use std::os::windows::process::CommandExt;
        let display = path.to_string_lossy();
        if display.contains('"') {
            return Err("Invalid local path.".to_owned());
        }
        Command::new("explorer.exe")
            .raw_arg(format!("/select,\"{display}\""))
            .status()
    } else if kind == LocalPathKind::Directory {
        Command::new("explorer.exe").arg(path).status()
    } else {
        let url = reqwest::Url::from_file_path(path).map_err(|()| "Invalid local path.")?;
        Command::new("rundll32.exe")
            .args(["url.dll,FileProtocolHandler", url.as_str()])
            .status()
    };

    #[cfg(all(unix, not(target_os = "macos")))]
    let result = if kind == LocalPathKind::Html {
        let url = reqwest::Url::from_file_path(path).map_err(|()| "Invalid local path.")?;
        Command::new("xdg-open").arg(url.as_str()).status()
    } else {
        let target = if reveal {
            path.parent().unwrap_or(path)
        } else {
            path
        };
        Command::new("xdg-open").arg(target).status()
    };

    match result {
        Ok(status) if status.success() => Ok(()),
        // Explorer can return 1 after delegating to the running file manager.
        #[cfg(target_os = "windows")]
        Ok(status) if (reveal || kind == LocalPathKind::Directory) && status.code() == Some(1) => {
            Ok(())
        }
        Ok(status) => Err(format!("Could not open local path (exit status {status}).")),
        Err(error) => Err(format!("Could not open local path: {error}")),
    }
}

#[cfg(test)]
mod tests {
    use super::{LocalPathKind, path_kind, resolve_path};

    #[test]
    fn resolves_live_command_paths_and_distinguishes_files_from_folders() {
        let home = tempfile::tempdir().unwrap();
        let cwd = home.path().join("project/docs");
        std::fs::create_dir_all(&cwd).unwrap();
        let html = cwd.join("build report.HTML");
        std::fs::write(&html, "<h1>Build report</h1>").unwrap();
        let native = reqwest::Url::from_file_path(&html).unwrap();
        let expected = super::normalize_canonical_path(html.canonicalize().unwrap());
        assert_eq!(
            resolve_path("build report.HTML", Some(&cwd), home.path()),
            Some(expected.clone())
        );
        assert_eq!(
            resolve_path(native.as_str(), None, home.path()),
            Some(expected.clone())
        );
        assert_eq!(
            resolve_path("~/project/docs/build report.HTML", None, home.path()),
            Some(expected.clone())
        );
        assert_eq!(path_kind(&expected), Some(LocalPathKind::Html));
        assert_eq!(path_kind(&cwd), Some(LocalPathKind::Directory));
        assert!(resolve_path("build report.HTML", None, home.path()).is_none());
        assert!(
            resolve_path("file://remote.example/report.html", Some(&cwd), home.path()).is_none()
        );
        assert!(resolve_path("missing.md", Some(&cwd), home.path()).is_none());
        assert!(super::should_reveal_extension("js"));
        assert!(super::should_reveal_extension("vbs"));
        assert!(super::should_reveal_extension("hta"));
        assert!(super::should_reveal_extension("pkg"));
        assert!(super::should_reveal_extension("terminal"));
        assert!(!super::should_reveal_extension("md"));
    }
}

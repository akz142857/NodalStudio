//! Bounded declaration lookup in the selected project. Reads source files only.
use std::{
    collections::HashMap,
    io::Read,
    path::Path,
    sync::LazyLock,
    time::{Duration, Instant},
};

use cap_std::fs::Dir;
use regex::Regex;

use super::{
    definition::{
        DefinitionOrigin, DefinitionPosition, DefinitionResult, DefinitionTarget, SourcePosition,
        normalize_source,
    },
    files::{MAX_FILE_BYTES, read_nested, review_relative_path},
    review::Project,
    search::open_search_file,
};

const MAX_FILES: usize = 2_000;
const MAX_BYTES: u64 = 32 * 1024 * 1024;
const MAX_TIME: Duration = Duration::from_secs(2);
const MAX_TARGETS: usize = 16;

static IDENTIFIER: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"[$_\p{XID_Start}][$_\p{XID_Continue}]*").unwrap());
static DASHED_IDENTIFIER: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"-?[$_\p{XID_Start}][$_\p{XID_Continue}-]*").unwrap());
static CODE_TRIVIA: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r#"(?s)/\*.*?(?:\*/|\z)|<!--.*?(?:-->|\z)|""".*?(?:"""|\z)|'''.*?(?:'''|\z)|//[^\n]*|"(?:\\.|[^"\\\n])*"|'(?:\\.|[^'\\\n])*'|`[^`]*`"#).unwrap()
});
static MARKUP_COMMENTS: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"(?s)<!--.*?(?:-->|\z)|/\*.*?(?:\*/|\z)").unwrap());

fn extension(path: &str) -> String {
    Path::new(path)
        .extension()
        .and_then(|s| s.to_str())
        .unwrap_or_default()
        .to_ascii_lowercase()
}

fn language_family(path: &str) -> String {
    let ext = extension(path);
    match ext.as_str() {
        "js" | "jsx" | "mjs" | "cjs" | "ts" | "tsx" | "mts" | "cts" => "js-ts".into(),
        "c" | "cc" | "cpp" | "cxx" | "c++" | "h" | "hh" | "hpp" | "hxx" | "ixx" | "cppm" => {
            "c-family".into()
        }
        "java" | "kt" | "kts" | "groovy" | "gradle" => "jvm".into(),
        "py" | "pyi" | "pyw" => "python".into(),
        "php" | "phtml" => "php".into(),
        "rb" | "erb" | "gemspec" => "ruby".into(),
        "sh" | "bash" | "zsh" | "fish" => "shell".into(),
        "ps1" | "psm1" | "psd1" => "powershell".into(),
        "yaml" | "yml" => "yaml".into(),
        "html" | "htm" | "xhtml" | "xml" | "svg" => "markup".into(),
        "css" | "scss" | "sass" | "less" => "styles".into(),
        "md" | "markdown" | "mdx" => "markdown".into(),
        "swift" | "swiftinterface" => "swift".into(),
        "mk" | "mak" => "make".into(),
        "dockerfile" | "containerfile" => "docker".into(),
        "" => {
            let name = path.rsplit('/').next().unwrap_or(path).to_ascii_lowercase();
            if name.starts_with("dockerfile") || name.starts_with("containerfile") {
                "docker".into()
            } else if name.ends_with("makefile") {
                "make".into()
            } else if name == "gemfile" || name == "rakefile" {
                "ruby".into()
            } else {
                name
            }
        }
        _ => ext,
    }
}

fn text_symbols(family: &str) -> bool {
    matches!(
        family,
        "markup"
            | "styles"
            | "markdown"
            | "make"
            | "docker"
            | "yaml"
            | "toml"
            | "ini"
            | "properties"
            | "json"
            | "tf"
            | "tfvars"
    )
}

fn symbol_at<'a>(text: &'a str, point: DefinitionPosition, family: &str) -> Option<&'a str> {
    let line = text.lines().nth(point.line as usize)?;
    let pattern = if text_symbols(family) || matches!(family, "shell" | "powershell") {
        &*DASHED_IDENTIFIER
    } else {
        &*IDENTIFIER
    };
    pattern
        .find_iter(line)
        .find(|hit| {
            let start = line[..hit.start()].encode_utf16().count();
            let end = start + hit.as_str().encode_utf16().count();
            (start..end).contains(&(point.character as usize))
        })
        .map(|hit| hit.as_str())
        .filter(|symbol| symbol.len() <= 160)
}

fn masked_text(text: &str, markup: bool) -> String {
    let trivia = if markup {
        &*MARKUP_COMMENTS
    } else {
        &*CODE_TRIVIA
    };
    let mut bytes = text.as_bytes().to_vec();
    for range in trivia.find_iter(text) {
        for byte in &mut bytes[range.start()..range.end()] {
            if *byte != b'\n' {
                *byte = b' ';
            }
        }
    }
    String::from_utf8(bytes).expect("masking whole UTF-8 spans preserves UTF-8")
}

fn declaration_patterns(symbol: &str, family: &str) -> Vec<Regex> {
    let name = format!(r"(?P<name>{})", regex::escape(symbol));
    let edge = r"(?:[^\p{XID_Continue}$-]|$)";
    let case = if matches!(family, "sql" | "powershell") {
        "(?i)"
    } else {
        ""
    };
    let declaration = format!(
        r"{case}\b(?:class|interface|struct|enum|record|trait|object|namespace|module|protocol|union|type|def|fn|fun|func|function|sub|procedure|macro|macro_rules!)\s+(?:\([^\n)]*\)\s+|(?:self|[\w$]+)[.:])?\*?{name}{edge}"
    );
    let syntax = match family {
        "markup" => format!(r#"\b(?:id|name)\s*=\s*["']{name}["']"#),
        "styles" => format!(r"^\s*(?:[.#@]|\$|--){name}\s*(?:[^\n{{;]*\{{|:)"),
        "markdown" => format!(r"^\s{{0,3}}#{{1,6}}\s+{name}{edge}"),
        "docker" => format!(r"(?i)^\s*(?:(?:ARG|ENV)\s+|FROM\s+\S+\s+AS\s+){name}{edge}"),
        "sql" => format!(
            r#"(?i)^\s*create\s+(?:or\s+replace\s+)?(?:table|view|function|procedure|type|trigger)\s+(?:\w+\.)?["`\[]?{name}{edge}"#
        ),
        "tf" | "tfvars" => {
            format!(r#"^\s*(?:resource\s+"[^"]+"\s+|(?:variable|output|module|data)\s+)"{name}""#)
        }
        "make" => format!(r"^\s*(?:export\s+)?{name}\s*(?:[?:+]?=|:)"),
        "shell" => format!(r"^\s*{name}\s*\(\s*\)\s*\{{"),
        "c-family" => format!(r"^\s*#\s*define\s+{name}{edge}"),
        "yaml" | "toml" | "ini" | "properties" | "json" => {
            format!(r#"^\s*["']?{name}["']?\s*[:=]"#)
        }
        _ => String::new(),
    };
    let callable = format!(
        r"^\s*(?:[\p{{XID_Start}}_$][\p{{XID_Continue}}_$<>,.?\[\]*&]*\s+)+{name}\s*\([^;{{}}]*\)\s*(?:throws\s+[\w., ]+)?(?:\{{|;|$)"
    );
    let binding = format!(
        r"^\s*(?:(?:export|public|protected|private|static|final|readonly|declare|let|var|val|const|mut|global|local)\s+)*\$?{name}\s*(?::=|=(?:[^=>]|$)|:\s*[^:])"
    );
    [declaration, syntax, callable, binding]
        .into_iter()
        .map(|pattern| {
            Regex::new(if pattern.is_empty() {
                r"\A\z\n"
            } else {
                &pattern
            })
            .unwrap()
        })
        .collect()
}

fn definitions_in(
    path: &str,
    text: &str,
    symbol: &str,
    family: &str,
    patterns: &[Regex],
) -> Vec<(usize, DefinitionTarget)> {
    if !text.contains(symbol) && !matches!(family, "sql" | "powershell") {
        return Vec::new();
    }
    let masked = masked_text(text, text_symbols(family) || family == "sql");
    let mut targets = Vec::new();
    for (line, (raw, clean)) in text.lines().zip(masked.lines()).enumerate() {
        let trimmed = clean.trim_start();
        if trimmed.starts_with("//")
            || trimmed.starts_with("--")
            || trimmed.starts_with(';')
            || (trimmed.starts_with('#') && !matches!(family, "markdown" | "c-family"))
        {
            continue;
        }
        for (priority, pattern) in patterns.iter().enumerate() {
            if priority == 2
                && (text_symbols(family)
                    || trimmed.split_whitespace().next().is_some_and(|first| {
                        matches!(
                            first,
                            "return"
                                | "throw"
                                | "yield"
                                | "await"
                                | "new"
                                | "case"
                                | "import"
                                | "package"
                        )
                    }))
            {
                continue;
            }
            if let Some(hit) = pattern
                .captures(clean)
                .and_then(|groups| groups.name("name"))
            {
                let (Ok(line), Ok(character)) = (
                    u32::try_from(line),
                    u32::try_from(raw[..hit.start()].encode_utf16().count()),
                ) else {
                    break;
                };
                targets.push((
                    priority,
                    DefinitionTarget {
                        path: path.to_owned(),
                        source_id: None,
                        position: DefinitionPosition { line, character },
                    },
                ));
                break;
            }
        }
        if targets.len() == MAX_TARGETS {
            break;
        }
    }
    targets
}

fn read_candidate(
    root: &Dir,
    cache: &mut HashMap<String, Option<Dir>>,
    path: &str,
    bytes: &mut u64,
) -> Option<String> {
    let (file, len) = open_search_file(root, cache, path, MAX_FILE_BYTES).ok()?;
    if len > *bytes {
        return None;
    }
    *bytes -= len;
    let mut text = String::new();
    file.take(len).read_to_string(&mut text).ok()?;
    (!text.contains('\0')).then(|| normalize_source(&text))
}

pub(super) fn lookup(
    project: &Project,
    input: &SourcePosition,
) -> Result<DefinitionResult, String> {
    let directory = project.directory()?;
    lookup_in(&directory.dir, input, || {
        project.file_index.snapshot().paths
    })
}

fn lookup_in(
    root: &Dir,
    input: &SourcePosition,
    paths: impl FnOnce() -> Vec<String>,
) -> Result<DefinitionResult, String> {
    let DefinitionOrigin::Workspace { path } = &input.origin else {
        return Ok(DefinitionResult::NotFound);
    };
    let relative = review_relative_path(path, false).map_err(|_| super::review::UNAVAILABLE)?;
    let Ok(original) = read_nested(root, &relative, MAX_FILE_BYTES) else {
        return Ok(DefinitionResult::Stale);
    };
    if normalize_source(&original) != input.text {
        return Ok(DefinitionResult::Stale);
    }
    let family = language_family(path);
    let Some(symbol) = symbol_at(&input.text, input.position, &family) else {
        return Ok(DefinitionResult::NotFound);
    };
    let patterns = declaration_patterns(symbol, &family);
    let mut targets = definitions_in(path, &input.text, symbol, &family, &patterns);
    let parent = relative.parent();
    let mut files = paths();
    files.retain(|candidate| candidate != path && language_family(candidate) == family);
    files.sort_by_cached_key(|candidate| {
        let file = Path::new(candidate);
        (
            file.file_stem().and_then(|s| s.to_str()) != Some(symbol),
            file.parent() != parent,
        )
    });
    let mut cache = HashMap::new();
    let mut bytes = MAX_BYTES;
    let started = Instant::now();
    let mut found_named_declaration = false;
    for candidate in files.iter().take(MAX_FILES) {
        let matches_filename =
            Path::new(candidate).file_stem().and_then(|s| s.to_str()) == Some(symbol);
        if started.elapsed() >= MAX_TIME
            || bytes == 0
            || (found_named_declaration && !matches_filename)
        {
            break;
        }
        let Some(text) = read_candidate(root, &mut cache, candidate, &mut bytes) else {
            continue;
        };
        let found = definitions_in(candidate, &text, symbol, &family, &patterns);
        found_named_declaration |= matches_filename && found.iter().any(|(rank, _)| *rank == 0);
        targets.extend(found);
        if let Some(priority) = targets.iter().map(|(rank, _)| *rank).min() {
            targets.retain(|(rank, _)| *rank == priority);
            targets.truncate(MAX_TARGETS);
        }
    }
    if targets.is_empty() {
        return Ok(DefinitionResult::NotFound);
    }
    targets.sort_by_key(|(rank, target)| {
        (
            *rank,
            target.path != *path,
            target.path.clone(),
            target.position.line,
        )
    });
    let priority = targets[0].0;
    Ok(DefinitionResult::Resolved {
        targets: targets
            .into_iter()
            .take_while(|(rank, _)| *rank == priority)
            .map(|(_, target)| target)
            .collect(),
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use cap_std::ambient_authority;

    #[test]
    fn resolves_java_types_from_project_source_and_skips_comment_hits() {
        let project = tempfile::tempdir().unwrap();
        let root = Dir::open_ambient_dir(project.path(), ambient_authority()).unwrap();
        let text = "class App { UserService service; }";
        root.write("App.java", text).unwrap();
        root.write(
            "UserService.java",
            "/* class UserService {} */\npublic class UserService {}",
        )
        .unwrap();
        root.write(
            "Another.java",
            "class Another { String s = \"class UserService\"; }",
        )
        .unwrap();
        let mut input = SourcePosition {
            origin: DefinitionOrigin::Workspace {
                path: "App.java".into(),
            },
            text: text.into(),
            position: DefinitionPosition {
                line: 0,
                character: 12,
            },
        };
        let paths = || {
            ["App.java", "Another.java", "UserService.java"]
                .map(str::to_owned)
                .to_vec()
        };
        let DefinitionResult::Resolved { targets } = lookup_in(&root, &input, paths).unwrap()
        else {
            panic!("Java declaration should resolve from the project");
        };
        assert_eq!(targets.len(), 1);
        assert_eq!(targets[0].path, "UserService.java");
        assert_eq!(
            targets[0].position,
            DefinitionPosition {
                line: 1,
                character: 13
            }
        );

        input.text.push(' ');
        assert!(matches!(
            lookup_in(&root, &input, paths).unwrap(),
            DefinitionResult::Stale
        ));
    }

    #[test]
    fn finds_declarations_in_syntax_only_languages() {
        for (name, symbol, line) in [
            ("Service.kt", "build", "  fun build() = Unit"),
            ("config.toml", "timeout", "timeout = 30"),
            ("Theme.css", "button", ".button { color: red; }"),
            ("Main.java", "build", "  public void build() {"),
            ("index.html", "panel", "<div id=\"panel\">"),
            ("pipeline.ps1", "Get-Build", "function Get-Build {"),
            ("app.rb", "charge", "def charge(amount)"),
        ] {
            let family = language_family(name);
            let patterns = declaration_patterns(symbol, &family);
            let found = definitions_in(name, line, symbol, &family, &patterns);
            assert_eq!(found.len(), 1, "{name}: {line}");
            assert_eq!(
                found[0].1.position.character,
                u32::try_from(line.find(symbol).unwrap()).unwrap()
            );
        }
    }

    #[cfg(unix)]
    #[test]
    fn rejects_linked_sources_and_candidates() {
        let project = tempfile::tempdir().unwrap();
        let outside = tempfile::tempdir().unwrap();
        std::fs::write(outside.path().join("Secret.java"), "class Secret {}").unwrap();
        std::os::unix::fs::symlink(
            outside.path().join("Secret.java"),
            project.path().join("Secret.java"),
        )
        .unwrap();
        let root = Dir::open_ambient_dir(project.path(), ambient_authority()).unwrap();
        let text = "class App { Secret secret; }";
        root.write("App.java", text).unwrap();
        let input = SourcePosition {
            origin: DefinitionOrigin::Workspace {
                path: "App.java".into(),
            },
            text: text.into(),
            position: DefinitionPosition {
                line: 0,
                character: 12,
            },
        };
        assert!(matches!(
            lookup_in(&root, &input, || vec!["Secret.java".into()]).unwrap(),
            DefinitionResult::NotFound
        ));
    }
}

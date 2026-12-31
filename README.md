<img src="apps/desktop/src-tauri/icons/icon.png" alt="Nodal Studio logo" width="72" height="72">

# Nodal Studio

## Why Nodal Studio exists

An AI agent can edit application code, write a migration, and change the
database schema in one task. Nodal Studio is a local-first desktop workspace
for seeing what changed and deciding what needs a closer look.

Review Git diffs in **Code**, compare schema snapshots in **Model**, and check
the data in **Database**. Use **Terminal** to run commands and tests or manage
servers over SSH.

In **Agents**, a lead agent plans and delegates work to tools such as Codex and
Claude Code. Nodal Studio runs their installed CLIs in the selected Git worktree,
where you can review the changes they make.

## Getting started

Download the Community edition from
[GitHub Releases](https://github.com/akz142857/NodalStudio/releases/latest).
The macOS `.dmg` is notarized and supports Apple Silicon and Intel. The Windows
`.exe` installer is unsigned and supports x64.

In **Code**, choose **Open Folder…** to add a local project. Open **Database**
or **Model** to connect to PostgreSQL or MySQL, or open a local SQLite file.

![The Code workspace reviewing a Git diff](docs/resource/Code.png)

## Workspaces

### Code

Browse, search, and edit project files. Switch Git worktrees to review local
changes or compare a branch with the default branch. Leave inline review
comments and stage files from the same view.

### Agents

A lead agent can plan a task and delegate implementation, review, or verification
to other agents. Nodal Studio runs installed tools such as Codex and Claude Code
through their own CLIs in the selected Git worktree. You can follow the plan and
approve write steps according to the approval level you choose.

For a coding task in the Community desktop app, open **Agents → New Task** and
enable **Assign models for implementation and review**. Choose two installed
engines or two explicit models from one engine. With Codex and Google
Antigravity installed, the suggested pairing uses Antigravity for implementation
and Codex for review. Codex or Claude Code can lead or review. The Lead plans
the work in read-only mode. The implementer makes ordered changes and an
independent read-only reviewer checks the result. Project tests and automatic corrections follow the project
policy. Leave the option off for automatic assignment or read-only tasks.

Both tools receive task and workspace context. The app can pass a short
implementation summary or review finding between them. **Context sources**
shows which steps contributed. Check the actual diff and test results before
accepting a change. An engine default uses that CLI's configured model.

Use **Choose models** on an existing draft or change assignments when
replanning a failed task. This creates a new revision. The previous run keeps
its original model and evidence. Filter the board by **Multi-model** or search
for a model, then open a task and select a role to inspect its current step.
See [multi-model acceptance checks](docs/AGENT_COLLABORATION_ACCEPTANCE.md) for
local verification and the optional live CLI test.

### Terminal

Run CLI tools, tests, or scripts in a local shell opened from your project. For
server work, connect to saved SSH hosts and manage port forwards from Terminal.

On macOS, copy a screenshot and press **⌘V** in a saved SSH host’s terminal to
insert its remote path into a prompt such as Claude Code. On Linux use
**Ctrl+Shift+V**. PNG and JPEG images up to 16 MiB are uploaded over the open
SSH connection to a private directory under the host’s `/tmp`. The file stays
there until you or the host’s temporary-file policy removes it. Consecutive
pastes are queued in order. If you edit the prompt during an upload, use
**Insert path** to add the finished upload when ready. Switching to offline
mode stops the current upload and cancels its pending pastes. A nested SSH
login or container may have a different filesystem. Open the intended host
directly from the host list when pasting sensitive images.

### Database

Keep table data and SQL tabs open per connection. Save queries and export the
rows a query returned. In PostgreSQL and MySQL, the editor detects writes and
asks you to review them before execution. In SQLite, review one supported DDL
statement at a time and use the table editor for row changes. Check pending
SQLite edits before clicking **Save**, which commits the batch directly.

Global and connection read-only locks block writes. While a SQL write is
running, switch tabs and keep its tab open. Use **Recent writes** to check
local records for the current connection. If the outcome is unclear or the
record is missing, verify the database before retrying.

### Model

Capture schema metadata and explore table relationships in an ER diagram. Compare
snapshots taken before and after a schema change. Use **Review changes** to see
which saved descriptions and logical relationships need another look.

Models and snapshots are available locally. To share a model, export an
[offline HTML viewer](docs/OFFLINE_VIEWER.md) or commit descriptions and logical
relationships using the [Git workspace format](docs/GIT_WORKSPACE.md). The
[capability matrix](docs/CAPABILITIES.md) lists PostgreSQL, MySQL and SQLite feature
support in the desktop app and Web Viewer.

### Docs

Open a local folder with **Docs** (⌘6 on macOS or Ctrl+6 on Windows). Write a
PRD in Markdown, search notes, follow relative and wiki links, or preview PDFs
and images. Files stay in the folder you chose. Keep private material outside
Git worktrees. To share a document, save a reviewed copy in a repository and
open **Code** to inspect changes before staging.

While editing a Markdown file in **Docs**, paste a screenshot with ⌘V, Ctrl+V
or **Paste** in the editor’s context menu. Docs saves the image in an
`assets` folder beside the document and inserts a relative link at the cursor
or in place of the selection. PNG and JPEG images up to 25 MiB are supported.
Undo removes the link and keeps the image for redo. When sharing a document,
include the referenced images and keep their relative paths.

Optionally select text or files and review the exact request before sending
it to a configured model API. Review the proposed draft or diff before saving.
You can also save one Agent reply directly without making a model request.

## Working across workspaces

Send Code review comments or selected Terminal output to Agents as a draft
prompt. Use **Review in Code** to inspect changes from the agent's worktree. When
an agent returns SQL, **Open in Query** opens it as an editable Database tab so
you can check the statement and connection before running it.

## Build from source

This repository is a pnpm and Cargo monorepo.

Install Node.js 24, pnpm 10, Rust 1.95, and the
[Tauri system dependencies](https://v2.tauri.app/start/prerequisites/) for your platform.

```sh
git clone https://github.com/akz142857/NodalStudio.git
cd NodalStudio
pnpm install --frozen-lockfile
pnpm dev:desktop
```

Use `pnpm dev` to work on the React UI in a browser. Use the desktop build to test
database connections and other native features.

- [`apps/frontend`](apps/frontend) contains the React UI shared by the desktop app and Web Viewer.
- [`apps/desktop/src-tauri`](apps/desktop/src-tauri) contains the Tauri application and native commands.
- [`crates`](crates) contains the Rust database adapters, schema model and diff, snapshot storage, and query engine.
- [`apps/cloud-api`](apps/cloud-api) is the optional service for sharing schema metadata.

## Contributing

Use [GitHub Issues](https://github.com/akz142857/NodalStudio/issues) for bug reports
and proposed changes. For a database issue, include the app version, operating
system, database engine and version, and steps to reproduce it.

Run the checks relevant to your change before opening a pull request.

```sh
pnpm typecheck
pnpm lint
pnpm test
cargo test --workspace
```

See [CI](.github/workflows/ci.yml) for the integration tests and
[desktop releases and updates](docs/UPDATES.txt) for packaging.

## License

Nodal Studio is licensed under the [MIT License](LICENSE).

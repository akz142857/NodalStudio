<img src="apps/desktop/src-tauri/icons/icon.png" alt="Nodal Studio logo" width="72" height="72">

# Nodal Studio

Nodal Studio is a local-first desktop workspace for Git projects and databases.
Open a project folder to edit files, review worktree changes, run a shell, or
start a coding agent. Add a database connection to browse data, run SQL, and
track changes to the schema.

## Getting started

Download the Community edition from
[GitHub Releases](https://github.com/akz142857/NodalStudio/releases/latest).
The macOS `.dmg` is notarized and supports Apple Silicon and Intel. The Windows
`.exe` installer is unsigned and supports x64.

In **Code**, choose **Open Folder…** to add a local project. In **Model**, choose
**Add** to connect to PostgreSQL or MySQL, or to open a local SQLite file.

![The Code workspace reviewing a Git diff](docs/resource/Code.png)

## Workspaces

### Code

Browse, search, and edit project files. Switch Git worktrees to review local
changes or compare a branch with the default branch. Leave inline review
comments and stage files from the same view.

### Agents

Run installed tools such as Codex or Claude Code in the selected Git worktree.
Choose which tables to attach as schema context and follow the session in chat
or the embedded terminal.

### Terminal

Open a shell from a project folder in Code. Run commands in tabs or split panes,
connect to saved SSH hosts, and manage port forwards.

### Database

Keep table data and SQL tabs open for each connection. Save queries, export
results, and review database writes before execution where supported.

### Model

Capture schema metadata and explore table relationships in an ER diagram. Compare
snapshots to see what changed, and use **Review changes** to revisit descriptions
and logical relationships affected by those changes.

Models and snapshots are available locally. To share a model, export an
[offline HTML viewer](docs/OFFLINE_VIEWER.md) or commit descriptions and logical
relationships using the [Git workspace format](docs/GIT_WORKSPACE.md). The
[capability matrix](docs/CAPABILITIES.md) lists PostgreSQL and MySQL feature
support in the desktop app and Web Viewer.

## Working across workspaces

Send Code review comments or selected Terminal output to Agents as a draft
prompt. Use **Review in Code** to inspect changes from the agent's worktree. When
an agent returns SQL, **Open in Query** opens it as an editable Database tab so
you can check the statement and connection before running it.

## Build from source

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

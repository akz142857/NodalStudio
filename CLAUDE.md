# CLAUDE.md

This file provides guidance to Claude Code (claude.ai/code) when working with code in this repository.

## What this is

Nodal Studio is a local-first "living blueprint" and Safe-Write database workbench: it introspects PostgreSQL/MySQL/SQLite (read-only, metadata only), renders an ER model, tracks structural change history, layers user-authored semantics (domains, annotations, logical relationships) on top of the physical model, runs bounded read-only queries by default, and offers AI-assisted explanations. The schema-understanding layer (introspection, history, semantics, AI context, cloud/Git export) never reads application row data. Separately, the desktop app has explicit, user-initiated Safe-Write and data tools — table browsing and row counts, native-file data export, staged SQLite and PostgreSQL/MySQL row editing (requiring a primary key or non-null unique key, deterministic SQL preview confirmation, and single-transaction optimistic locking), opt-in controlled Write SQL (fail-closed AST risk classification and confirmation), MySQL Event DDL management, and creating a database from a server connection — all gated by backend write guards (`readOnlyLock` and connection fingerprint verification) and recorded only in a local-only sanitized audit log (`write_audit_log`, where table row saves store structural summaries only and never plaintext row values). These tools never run implicitly and never feed row data into AI, cloud, Git, or audit SQL previews. It ships as a Tauri 2 desktop app, with an optional cloud sync / read-only-share stack (Axum API + Postgres + a web viewer served from the same frontend bundle).

The product/engineering scope is [DEVELOPMENT_PLAN.md](./DEVELOPMENT_PLAN.md); implementation evidence is tracked in [docs/IMPLEMENTATION_STATUS.md](./docs/IMPLEMENTATION_STATUS.md); the Git-collaboration file format is [docs/GIT_WORKSPACE.md](./docs/GIT_WORKSPACE.md).

## Repository layout

Combined pnpm + Cargo workspace:

- `apps/frontend` — React 19 + Vite + TypeScript UI (runs standalone in a browser as the cloud web viewer, or embedded in Tauri).
- `apps/desktop/src-tauri` — Tauri shell. `src/lib.rs` (~2.9k lines) holds `AppState`, connection/snapshot plumbing, the remaining core commands and the single `generate_handler!` call in `run()`. Domain command groups live in `src/commands/` (`query`, `settings`, `cloud`, `semantics`, `relationships`, `ai`, `git_workspace`, `git_merge`, `backup`, `storage`, `credentials`); each starts with `use crate::*;` and is glob-imported back into the crate root, so commands and helpers resolve by bare name. Feature modules alongside (`connection_sync`, `database_export`, `table_ddl`, …) contribute further commands — ~134 `#[tauri::command]` functions in total. Unit tests live in the `mod tests` block at the end of `lib.rs` and in the `*_tests.rs` modules.
- `apps/cloud-api` — Axum service for metadata-only schema sync and read-only share links (Postgres, sqlx migrations in `apps/cloud-api/migrations`).
- `crates/*` — pure-Rust domain crates shared by the desktop app and the cloud API.
- `infrastructure/` — docker-compose for the cloud stack, the MySQL fixture, and the Postgres integration-test fixture.
- `fixtures/` — Postgres/MySQL fixture SQL used by adapter integration tests.
- `Scripts/`, `config/` — macOS release/signing/notarization (Developer ID DMG and Mac App Store `.pkg`) and their example env files. Never commit the filled-in `config/*.env`.

## Common commands

Node/frontend (from repo root; root scripts just `pnpm --filter` into `apps/frontend` or `apps/desktop`):

```bash
pnpm install
pnpm dev                 # vite dev server (port 1420) for the web frontend alone
pnpm dev:desktop         # tauri dev — full desktop app
pnpm typecheck           # tsc -b --pretty false
pnpm lint                # eslint . --max-warnings 0 && stylelint (design-token rules)
pnpm test                # vitest run
pnpm build:web           # tsc -b && vite build
```

Single frontend test file or pattern:

```bash
pnpm --filter @nodalstudio/frontend exec vitest run src/components/ConnectionPanel.test.tsx
pnpm --filter @nodalstudio/frontend exec vitest run -t "name fragment"
```

Rust (toolchain pinned to 1.95 by `rust-toolchain.toml`; CI requires exactly 1.95.0):

```bash
cargo fmt --check
cargo clippy --workspace --all-targets -- -D warnings
# CI also lints the mutually exclusive desktop feature sets separately:
cargo clippy -p nodalstudio-desktop --all-targets --features updater-smoke-test -- -D warnings
cargo clippy -p nodalstudio-desktop --all-targets --features mac-app-store -- -D warnings
cargo test --workspace                    # unit tests across every crate
cargo test -p schema-diff                 # single crate
cargo test -p schema-diff some_test_name  # single test
```

The workspace sets `unsafe_code = "forbid"` and enables clippy `pedantic` — new code must pass `-D warnings` under pedantic, not just default lints.

Integration tests need live fixtures and are skipped by a plain `cargo test --workspace` unless the DB env var is set (CI runs them as separate jobs):

```bash
# Postgres introspection
docker compose -f infrastructure/docker-compose.test.yml up -d --wait
TEST_DATABASE_URL=postgres://nodalstudio:nodalstudio@127.0.0.1:55432/nodalstudio_test \
  cargo test -p postgres-adapter --test introspection
docker compose -f infrastructure/docker-compose.test.yml down

# MySQL introspection
docker compose -f infrastructure/docker-compose.mysql.yml up -d --wait
TEST_MYSQL_DATABASE_URL=mysql://nodalstudio:nodalstudio@127.0.0.1:53306/nodalstudio_test \
  cargo test -p mysql-adapter --test introspection
docker compose -f infrastructure/docker-compose.mysql.yml down

# Cloud API concurrency/sharing workflows (needs a Postgres instance)
TEST_CLOUD_DATABASE_URL=postgres://nodalstudio:nodalstudio@127.0.0.1:55433/nodalstudio_cloud_test \
  cargo test -p nodalstudio-cloud-api --test cloud_workflows
```

Desktop bundle and local cloud stack:

```bash
pnpm --filter @nodalstudio/desktop tauri build --bundles app
docker compose -f infrastructure/docker-compose.cloud.yml up --build
# open http://localhost:8088/?share=<viewer-token>
```

macOS signed release / App Store package — see README.md; entry points are `pnpm release:macos`, `pnpm release:macos:appstore`, and `./Scripts/build_macos_release.sh --check` / `./Scripts/build_macos_appstore.sh --check` for dry-run validation.

## Architecture

### Rust domain crates (`crates/*`)

Each crate is a single `src/lib.rs` (except `query-engine` and `git-workspace`) opening with a one-line `//!` doc comment stating its purpose — read that line first when orienting. `Cargo.toml` `[workspace] members` is the authoritative crate list. Dependency flow is roughly bottom-up:

- **`schema-model`** — foundational database-independent schema types (tables, columns, FKs, indexes, enums, snapshots) and their canonical fingerprinting. Nearly everything depends on this.
- **`postgres-adapter`** / **`mysql-adapter`** — read-only introspection over `information_schema`/system catalogs producing a `DatabaseSnapshot`. Never issue DDL, never read row data, never persist passwords.
- **`schema-diff`** — structural diffing between two canonical snapshots into a `SchemaChangeSet`.
- **`semantic-model`** — user-authored meaning (domain groups, annotations, saved views) layered over immutable physical snapshots; never mutates the physical model.
- **`extension-model`** — database-independent provenance, drift comparison, and code-lineage types, built on `schema-diff`/`schema-model`.
- **`ai-context`** — privacy-bounded context selection (`ContextPolicy` decides what schema context is safe to send) plus provider-independent `Explanation` generation, including a deterministic `OfflineSchemaProvider`.
- **`query-engine`** — safe, bounded query execution. `guard.rs` validates read-only queries (`SELECT`/`WITH`/read-only `SHOW`/`DESCRIBE`/`EXPLAIN`) before running them and enforces `DEFAULT_ROW_LIMIT` (100) / `MAX_ROW_LIMIT` (5000); `sql_risk.rs`, `write_sql.rs`, `mysql_event_ddl.rs`, and `table_mutations.rs` implement fail-closed AST risk classification, controlled write SQL, structured MySQL Event DDL, and parameterized transactional network table row mutations with null-safe optimistic locking.
- **`settings-model`** — versioned (`SETTINGS_SCHEMA_VERSION`) non-sensitive settings shared by desktop persistence and policy evaluation. Mirrored on the frontend by `platform/settings-types.ts` + `settings-migration.ts`; changing one side requires updating the other.
- **`snapshot-store`** — local SQLite persistence for immutable snapshots and change sets; the largest crate (~2.6k lines) and owner of the desktop's local schema/migrations. Bump `LOCAL_SCHEMA_VERSION` and add the migration step when its tables change.
- **`git-workspace`** — reads/writes/previews/renders the deterministic split-file `.nodalstudio/` Git format (see `docs/GIT_WORKSPACE.md`). Also ships the `src/bin/nodalstudio-semantic-merge.rs` binary — the field-aware three-way JSON merge driver Git invokes.

When changing a shared type, walk the downstream crates via `Cargo.toml` `[dependencies]` rather than assuming the change is local.

### Two runtimes share the domain crates

- `apps/desktop/src-tauri` wires every crate into Tauri commands in the one `lib.rs`. This is where privacy-boundary enforcement is glued together at the call site ("never send credentials to AI context", "recursively reject row data before cloud publish"), along with keychain access, connection pooling, and cancellation (`Semaphore` + `CancellationToken`).
- `apps/cloud-api` is a much smaller Axum service handling only metadata sync and share-link serving; it depends on a subset of the crates (`schema-model`, `schema-diff`, `semantic-model`, `settings-model`) and owns its own Postgres migrations.

### Frontend (`apps/frontend/src`)

- **`platform/`** — the key abstraction. `NodalStudioPlatform` (`types.ts`, ~500 lines in) is implemented by both `tauri-platform.ts` (invokes Tauri commands) and `web-platform.ts` (talks to the cloud API / plain browser). `getPlatform()` in `index.ts` picks at runtime via `isTauri()`. **New features needing backend data must extend the interface and both implementations** — do not call `invoke()` directly from a component.
- **`components/`** — one file per panel (`SchemaCanvas.tsx`, `HistoryPanel.tsx`, `ProvenancePanel.tsx`, `GitWorkspacePanel.tsx`, `CloudSyncPanel.tsx`, `AiAssistant.tsx`, `ConnectionPanel.tsx`, `SettingsPage.tsx`, …), with feature subfolders `query/` (CodeMirror SQL editor, result grid, history) and `relationships/`. Most files have a co-located `*.test.tsx`.
- **`graph/`** — ER/system-map graph construction and layout decoupled from React: `schema-graph.ts`, `schema-search.ts`, `relationship-interaction.ts`, `layout-components.ts`, and `elk-layout.ts` (ELK.js) run inside `layout.worker.ts` (a Web Worker, since layout is CPU-heavy).
- State: TanStack Query for backend data; `App.tsx` still owns most workspace state in `useState`. High-frequency UI state belongs in per-App Zustand stores (see `components/schema-search-store.ts`: created with `createStore` in `App`, subscribed with selectors by the components that render it) so keystrokes don't re-render the whole workspace. Graph rendering: `@xyflow/react`; SQL editing: CodeMirror 6.
- Styles: `src/styles.css` is only an ordered `@import` list of `src/styles/*.css` sections (order is cascade order; `late-overrides.css` must stay last). Use the `--ds-*` tokens from `design-system/tokens.css` for font sizes, radii, shadows and colors — stylelint rejects literal values. Canvas node text uses the px-based `--ds-canvas-text-*` tokens because it scales with canvas zoom.

## Privacy/architecture invariants worth preserving

Load-bearing product guarantees, not incidental behavior:

- Introspection is metadata-only: no application table rows are ever read via introspection, and introspection/refresh never executes DDL.
- Safe-Write by Default: anything that writes to a database (opt-in controlled Write SQL, MySQL Event DDL, staged SQLite or PostgreSQL/MySQL row edits, manual DDL, `CREATE DATABASE` from a server connection) happens only from an explicit user-confirmed action in a clearly marked write mode, passes the authoritative Rust backend write guard (`readOnlyLock` + connection target fingerprint verification), and never runs implicitly or in the background.
- Local-only sanitized write audit: write operations are logged only in local SQLite (`write_audit_log`), never synced via Cloud, Git, or AI context. Network table row saves persist only structural counts (`schema.table`, `+N / ~M / -K`, `rows_affected`, duration, status) and never plaintext row values in SQL previews.
- Database credentials are never stored in SQLite; they go through the OS keychain (`keyring` crate).
- Cloud publishing is opt-in and recursively strips credential/row-data fields before anything leaves the desktop app.
- The `.nodalstudio/` Git export excludes snapshot bodies, canvas layouts, credentials, cloud tokens, local IDs, and row data — it is reviewable team knowledge, not an alternative source of truth for the schema.
- `query-engine` must enforce strict read-only validation (`guard.rs`) on the default read-only path, fail-closed AST risk classification (`sql_risk.rs`) on opt-in Write SQL, and honor the row-limit ceiling.

# Release checks and cache boundaries

The release still requires successful CI, Windows lifecycle and upgrade evidence, a signed and notarized Universal app and DMG, independent updater signature checks, and native update validation. A green feature push is insufficient to merge or ship.

## Which checks run

- A branch push outside main runs formatting, diff, Python, Node, version and packaging guards. Windows-specific branches still trigger their native workflow. PRs, merge groups and manual CI runs require full validation. A newer PR revision cancels the previous revision's checks. Main pushes and manual builds have independent concurrency groups, so they cannot replace one another in the pending queue. The production web build includes the TypeScript project build.
- On macOS, `rust-checks` runs formatting and all Clippy configurations in parallel with `rust-tests` running the feature and workspace tests. Both must pass for the existing `rust` check. This uses one additional macOS runner at peak and may increase total runner minutes. If a runner is unavailable, retry the failed jobs on the same commit. The other successful lane can be retained.
- Main can reuse a successful same-repository PR run from the preceding 24 hours. CI and Windows independently check the workflow, merge tree, ordered parents and complete set of successful jobs. Workflow or scope-policy changes, squash/rebase, missing commits, API failures and untrusted evidence require full validation. Each summary links to its own source run. The merge introducing these changes itself requires full validation.
- A stable tag can reuse the exact main SHA's successful CI within 24 hours, including an explicit verified PR result. The tag still downloads and verifies the seven published files, checksums, version, notes and signed updater feed. Publish the prepared draft together with its tag. An early standalone tag fails the public asset check until the release exists. Re-run the tag workflow after publication in that case.

## After merging the release PR

1. Start the local signed Universal build from clean, synchronized main while the Windows package builds. Retain the owner-only dependency cache between releases when disk space permits.
2. Check the main push of `windows-test.yml`. Only frontend and Rust checks can reuse PR evidence. The installer is always rebuilt and tested on main, in parallel with the evidence lookup. The `windows` check requires successful scope and packaging jobs plus either both validation jobs passing or both explicitly skipped on verified main reuse. No PR artifact is promoted.
3. Look for [Windows release acceptance](../../.github/workflows/windows-release-acceptance.yml) after the package workflow succeeds. A same-repository main push at the current SHA starts upgrade testing when the checkout version is newer than GitHub Latest. The baseline must contain the unsigned Windows installer and its checksum. The Windows runner rechecks the live main SHA and the triggering build attempt before downloading. Ordinary pushes can have a skipped upgrade job. Require the **upgrade job itself** to pass, and verify the build SHA, both lifecycle receipts and both installer hashes. A green workflow with a skipped job is insufficient.
4. If automation is unavailable, dispatch `windows-release-acceptance.yml` on main with `build_run`, `source_commit`, `version` and `baseline_version`. Use the successful main push run ID, its full SHA, the checkout version and the previous published Windows version without a v prefix. For a new release, use Latest when it has a complete Windows package. For a historical recheck or a Latest release without Windows, select an older published stable tag with both files. If main moves, use its new build. The workflow has read-only repository permissions and never publishes a release.
5. The installer, checksum file and clean-install receipt are checked before upgrade. Both receipts must identify the same installer, build and installed executable. Failed jobs retain diagnostic artifacts with a `-diagnostic-<attempt>` suffix. Only the standard artifact from a successful run qualifies.
6. Follow the [stable publication checks](../UPDATES.txt) including independent draft and public verification.

## Timing baseline

Elapsed time from first job start to last completion, including queue gaps and retries between attempts. PR workflows overlap. These historical runs predate Windows proof collection.

| Release | PR CI | PR Windows | Main Windows | Main installer job alone |
| --- | ---: | ---: | ---: | ---: |
| 1.9.14 | [71m 33s](https://github.com/akz142857/NodalStudio/actions/runs/52280367336) | [18m 22s](https://github.com/akz142857/NodalStudio/actions/runs/52280367416) | [29m 56s](https://github.com/akz142857/NodalStudio/actions/runs/52291851721) | 12m 10s |
| 1.9.15 | [51m 27s](https://github.com/akz142857/NodalStudio/actions/runs/52517211933) | [41m 51s](https://github.com/akz142857/NodalStudio/actions/runs/52517211814) | [46m 05s](https://github.com/akz142857/NodalStudio/actions/runs/52525987169) | 14m 49s |

For each new run, use `gh api --paginate "repos/{owner}/{repo}/actions/runs/$RUN_ID/jobs?filter=all&per_page=100" --jq '.jobs[] | [.name, .run_attempt, .started_at, .completed_at, .conclusion] | @tsv'`. Compare the same boundaries, keeping runner queue delays, cache hits, verified skips and retries separate. Record elapsed time to public verification independently. The installer duration alone excludes final checks and cannot predict total release time.

## Compiler caches

The pinned Cargo toolchain writes build intermediates separately from the target directory. Locked dependencies, compiler, architecture, SDK or Windows image and compiler flags determine the cache key. Local package version bumps alone need not invalidate dependencies. Cargo still checks features and build inputs. Workspace outputs are removed before retaining intermediates. The frontend, application, installer, updater and signatures are generated by each package build.

- macOS Universal GitHub builds use an owner-only directory under ~/Library/Caches/com.claycosmos.nodalstudio.release-v1, serialized by an advisory lock. Keep this directory local to the trusted release account. Do not import caches from other machines or jobs. Set NODAL_RELEASE_CACHE=0 to build without this cache in a fresh worktree. Old keys can be removed while no build is active. App Store packaging is separate.
- Windows caches only target/release-deps after a successful package lifecycle test. For a cold comparison, use an empty cache scope or a new cache key, then rerun packaging on the same SHA and image. Inspect the restore log and compiler counts as well as elapsed time.
- Measure macOS with the same checkout, toolchain, flags and fresh target directories for baseline, cold and warm. Compare unsigned builds separately from signing, notary service and network times. Record the first job start and last job completion per workflow, with skips listed separately.

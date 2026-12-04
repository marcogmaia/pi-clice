# Pi Clice

Use Clice's saved C/C++ index, run workspace lint, and check individual saved files with Clice's editor diagnostics in [Pi](https://pi.dev), without starting an editor. The index and lint tools never start a language server; `clice_diagnostic` starts one short-lived server per call. The package does not bundle Clice or create indexes at startup.

## Install

```powershell
# From this checkout: Pi does not install dependencies for local paths.
npm install --ignore-scripts --no-audit --no-fund --no-package-lock --legacy-peer-deps
pi install .
```

Install the Clice CLI or its editor extension separately. The package looks for `CLICE_BIN`, then `clice` on `PATH`, then Clice in common editor extension directories. In the C++ project's root, prepare its compilation database/config and index it with `clice index --workspace .` using the same binary.

Start Pi from the project, or run `/reload` in an open session. The tools are active by default in workspaces with a Clice config or a compilation database in the current or an ancestor directory. `/clice` is also available outside those workspaces; it shows the resolved binary, workspace, and index diagnostics. If migrating from a project-local copy, remove that copy to avoid duplicate tool names.

## Tools

- `clice_query`: find symbols, definitions, references, callers and callees, implementations, type hierarchies, source bodies, file outlines, and source/header counterparts.
- `clice_impact`: see direct and indirect dependents, traverse includes and includers, and list indexed project files.
- `clice_lint`: run the configured clang-tidy checks and compiler diagnostics over C/C++ files on disk, and report errors, warnings, and attached notes. Findings outside the workspace are shown by default.
- `clice_diagnostic`: check explicitly named saved C/C++ files with Clice's editor diagnostics. It starts one short-lived `clice serve --mode pipe` per call, requests a full diagnostic report for each file, and never fixes files or falls back to `clice lint`.
- `clice_modularize`: survey module boundaries, compare hypothetical partitions, and identify obstacles to a mechanical rewrite.

Examples of arguments you can ask Pi to use:

```json
{"question":"definition","target":"app::Controller::Start","fresh":"off"}
```

```json
{"kind":"file-deps","target":"src/controller.h","direction":"includers","depth":1,"fresh":"off"}
```

Reuse bracketed locators from results to select exact overloads. `includeExternal: true` is available on `clice_query` when you need SDK or vendored hits. Impact results always omit external paths from the displayed lists.

For `clice_query` and `clice_impact`, the default `fresh: "auto"` retries once only for an empty or negative result with stale-file evidence. Use `fresh: "off"` for read-only reviews and `fresh: "always"` to request a refresh. An empty result can miss newly added code even without a stale warning; check the source directly. Bulk or initial indexing is better done with the separate CLI, outside the tool timeout.

## Survey and test a module structure

Start with `clice_modularize` and `{ "view": "overview" }`. Read the crossings and cycles alongside both rebuild costs: today versus grouped by folder. If the second cost is higher, don't propose that grouping on the strength of its directory layout alone. Measure a hypothesis before editing:

```json
{"view":"overview","scope":["src/**"],"partition":{"modules":[{"name":"core","files":["src/core/**"]}]}}
```

`partition` accepts a JSON file path or an inline object. `moves`, `merges`, and `entityMoves` are hypothetical and are not applied. Inline partition and annotation inputs use temporary JSON files outside the workspace, removed after the call.

- Use `module` with a module name, `file` with a workspace-relative file path, or `edge` with `target` (the module making the references) and `to` (the module referenced). File affinity measures what the file uses, not who uses it.
- Use `interface` to inspect wrapper requirements, `impact` to find rebuild regressions, and `obstacles` and `macros` to see which changes need manual work. `interface` takes an optional module name; the last three don't take a target.
- `annotations` and `churnSince` are accepted only by `overview`, `file`, and `impact`. External paths in lists are counted by default; use `includeExternal: true` to show them. Overview keeps the full dependency chain in order.

Module analysis defaults to `fresh: "off"`; `"auto"` behaves the same. After source edits, `fresh: "always"` runs a separate `clice query project-files --fresh` before analysis. If that refresh fails, the analysis still runs and reports the failure. Use a Clice build that supports `analyze modules` (probed with editor extension build `1.1.2026112310`).

This tool does not generate modules, rewrite sources, or delete headers. `clice modularize` is a separate, destructive CLI command for a person to run after reviewing the obstacles.

## Diagnostics

`clice_diagnostic` gives per-file feedback without a batch lint scan. Pass one or more explicit paths to saved C/C++ sources, headers, or module files; up to 20 per call. Paths may be workspace-relative or absolute, and duplicates collapse. Directories, globs, and files outside the workspace are rejected rather than widened.

```json
{"paths":["src/controller.cpp"]}
```

- The current on-disk contents are read on every call. There are no unsaved buffers and nothing is cached between calls.
- One fresh `clice serve --mode pipe` process opens the files and requests `textDocument/diagnostic` for each one. It needs a Clice build that advertises LSP pull diagnostics (verified with 1.0.0). The server may scan dependencies and update its index. If another Clice session owns the index, close that editor workspace or stop that session before retrying. Pi never stops the other session on your behalf.
- Results are bounded and reported per file with source, code, location, message, and notes. Completed files are preserved when the rest of a call is partial.
- The header says how many files are complete. A timeout, cancellation or server failure is never reported as clean. Only a full diagnostic response with no findings produces `clean (0 diagnostics)`; unsolicited pushes are ignored.
- These are editor diagnostics, not the batch lint check set. The server follows editor settings, including `slow_clang_tidy_checks` and diagnostic suppressions; use `clice_lint` when you want the full workspace lint. This tool never falls back to `clice lint`.

## Lint

`clice_lint` requires a Clice binary with `lint --json` and a compilation database, but not a saved index. It honors `.clang-tidy` and Clice's lint exclusions. It does not apply quick fixes, change the scan scope, or request an index rebuild.

`path`, `severity`, and `includeExternal` are display filters: they change the rendered list, not the run. A new scan always covers the whole workspace.

- Start with `{}`. The header counts errors and warnings across the whole report and says how many translation units were checked. Zero checked units, failed units, an interruption, or a non-clean exit mark the scan incomplete, and its counts are then a lower bound.
- `{"includeExternal":false}` hides findings outside the workspace root and under `.clice/`, `.venv/`, `out/`, or `vcpkg_installed/`, and reports how many it hid. Those are the only path segments involved, so findings under other build or dependency directories still appear. Notes attached to a project finding and unlocated diagnostics are never hidden. Clice's `[diagnostics].suppress` is editor-only and does not apply to CLI lint.
- Filter by `path` (workspace-relative or absolute primary diagnostic location; a leading `@` is ignored) and `severity`. Reuse the scan's `scanId` to change filters or page the same report with `offset`; only the three most recently created scans stay in memory for the session, and replaying one shows its original findings even after you edit files. Omit `scanId` to check current files again.
- List pages are previews: messages are cut at 320 characters and only the first two notes appear. Pass the same `scanId` and filters with `finding` set to the displayed `#number` for the untruncated diagnostic, and follow the returned offset if that diagnostic spans pages. `#number` counts the findings matching the current filters.
- Scans time out after 10 minutes, and a report beyond 8,388,608 captured characters is stopped and reported as too large for this tool. For a workspace that large, run `clice lint --workspace <root> --json > lint.json` and inspect the file.

## Subagents and development

A subagent with a strict tool allowlist must include the Clice tools it needs (`clice_query`, `clice_impact`, `clice_lint`, `clice_diagnostic`, or `clice_modularize`) and load this provider. Add `clice_diagnostic` for per-file after-edit feedback and `clice_lint` only for agents expected to run a workspace scan. Pi background subagents that inherit ambient extensions can use the user-installed package; a runner that disables those extensions needs its own explicit provider configuration. Keep document-only or narrower evidence reviews on their existing profiles.

Run `npm test` from this repository. First install the runtime dependency once: `npm install --ignore-scripts --no-audit --no-fund --no-package-lock --legacy-peer-deps`. The tests load the installed Pi SDK's jiti and TypeBox, then stub registration and CLI processes. `test/clice-diagnostic.test.cjs` drives `src/diagnostic.ts` against an in-process fake LSP server from `test/fixtures/clice-lsp.cjs`. Set `PI_INSTALL_ROOT` if Pi uses a release directory other than `~/.pi/agent/install`.

Two tests run against a real binary and are off by default: set `PI_CLICE_LIVE=1` to enable them locally. They resolve clice the same way the tools do (`CLICE_BIN`, then `PATH`, then an editor extension). One writes a temporary workspace with one translation unit and a `.clang-tidy` check, and asserts the `lint --json` contract, including the finding it must produce. The other checks a temporary file with a known compiler error and a clean file through `clice_diagnostic`, asserting the reported finding, the explicit clean result, and the absence of a lint fallback. GitHub Actions sets `GITHUB_ACTIONS`, so `.github/workflows/test.yml` runs both on Ubuntu and Windows against Clice `1.0.0`; while enabled, a missing or unusable binary fails rather than skips.

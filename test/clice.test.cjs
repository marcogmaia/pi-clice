const assert = require("node:assert/strict");
const childProcess = require("node:child_process");
const { EventEmitter } = require("node:events");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { PassThrough } = require("node:stream");
const { test } = require("node:test");

// Use the installed Pi loader dependency, but stub Pi registration and clice.
const install = process.env.PI_INSTALL_ROOT || path.join(os.homedir(), ".pi/agent/install");
const version = fs.readFileSync(path.join(install, "current-version"), "utf8").trim();
const modules = path.resolve(install, "releases", version, "node_modules");
const { createJiti } = require(path.join(modules, "jiti"));

function register(t) {
  const outside = fs.mkdtempSync(path.join(os.tmpdir(), "pi-clice-test-"));
  const root = path.join(outside, "project");
  fs.mkdirSync(root);
  fs.writeFileSync(path.join(root, "clice.toml"), "");
  t.after(() => fs.rmSync(outside, { recursive: true, force: true }));
  const replies = [];
  const calls = [];
  const tools = new Map();
  const commands = new Map();
  const events = new Map();
  let active = ["read", "clice_query", "clice_impact", "clice_lint"];
  const originalBin = process.env.CLICE_BIN;
  process.env.CLICE_BIN = process.execPath;
  t.after(() => {
    if (originalBin === undefined) delete process.env.CLICE_BIN;
    else process.env.CLICE_BIN = originalBin;
  });
  t.mock.method(childProcess, "spawn", (bin, args, options) => {
    calls.push({ bin, args, options });
    const reply = replies.shift();
    assert.ok(reply, `unexpected spawn: ${args.join(" ")}`);
    const child = new EventEmitter();
    child.stdout = new PassThrough();
    child.stderr = new PassThrough();
    queueMicrotask(() => {
      child.stdout.end(typeof reply.body === "string" ? reply.body : JSON.stringify(reply.body));
      child.stderr.end(reply.stderr);
      child.killed = reply.timedOut ?? false;
      child.emit("close", reply.code, reply.timedOut ? "SIGTERM" : null);
    });
    return child;
  });
  const jiti = createJiti(__filename, {
    alias: { typebox: path.join(modules, "typebox", "build", "index.mjs") },
    moduleCache: false,
    fsCache: false,
  });
  jiti("../src/extension.ts").default({
    registerTool(tool) { tools.set(tool.name, tool); },
    registerCommand(name, command) { commands.set(name, command); },
    on(name, handler) { events.set(name, handler); },
    getActiveTools() { return active; },
    setActiveTools(names) { active = names; },
  });
  return {
    replies, calls, commands, root, outside,
    start(cwd) {
      events.get("session_start")({}, { cwd });
      return active;
    },
    call(name, params, signal) {
      return tools.get(name).execute("test", params, signal, undefined, { cwd: root });
    },
  };
}

function text(result) {
  return result.content[0].text;
}

const outline = { question: "document-symbols", target: "src/file with spaces.cpp" };
const impact = { kind: "file-deps", target: "src/file with spaces.cpp", direction: "includes", depth: 0 };
const stale = ["src/file with spaces.cpp"];

test("active tools are kept in Clice workspaces and hidden elsewhere", (t) => {
  const api = register(t);
  assert.deepEqual(api.start(path.join(api.root, "src")), ["read", "clice_query", "clice_impact", "clice_lint"]);
  assert.deepEqual(api.start(api.outside), ["read"]);
  assert.equal(api.commands.has("clice"), true);
  assert.equal(api.calls.length, 0);
});

test("both tools retry an empty stale answer once and preserve argv boundaries", async (t) => {
  const api = register(t);
  api.replies.push(
    { code: 0, body: { result: { symbols: [] }, stale } },
    { code: 0, body: { result: { symbols: [] }, stale: [] } },
    { code: 0, body: { result: { includes: [] }, stale } },
    { code: 0, body: { result: { includes: [{ path: "src/header.h", depth: 1 }] } } },
  );
  const query = await api.call("clice_query", outline);
  const deps = await api.call("clice_impact", impact);
  assert.match(text(query), /index refreshed/);
  assert.match(text(deps), /src\/header\.h/);
  assert.equal(deps.details.refreshed, true);
  const { root } = api;
  assert.deepEqual(api.calls.map(({ args }) => args), [
    ["query", "document-symbols", outline.target, "--workspace", root],
    ["query", "document-symbols", outline.target, "--workspace", root, "--fresh"],
    ["query", "file-deps", impact.target, "--direction", "includes", "--depth", "0", "--workspace", root],
    ["query", "file-deps", impact.target, "--direction", "includes", "--depth", "0", "--workspace", root, "--fresh"],
  ]);
});

test("negative answers and empty results without stale evidence give a hint, not a retry", async (t) => {
  const api = register(t);
  api.replies.push(
    { code: 1, body: { error: "symbol not found", stale: [] } },
    { code: 0, body: { result: { includes: [] } } },
    { code: 0, body: { result: { includes: [] }, stale } },
  );
  const query = await api.call("clice_query", { question: "definition", target: "[some symbol]" });
  const deps = await api.call("clice_impact", impact);
  const disabled = await api.call("clice_impact", { ...impact, fresh: "off" });
  assert.equal(query.isError, false);
  assert.match(text(query), /New or renamed code/);
  assert.match(text(deps), /Check the source with rg/);
  assert.match(text(disabled), /records were withheld/);
  assert.equal(api.calls[0].args[2], "some symbol");
  assert.equal(api.calls.length, 3);
});

test("failed retry keeps the original stale answer; malformed and forced failures are errors", async (t) => {
  const api = register(t);
  api.replies.push(
    { code: 0, body: { result: { symbols: [] }, stale } },
    { code: 2, body: { error: "bad index" } },
    { code: 1, body: {} },
    { code: 2, body: { error: "no index" } },
  );
  const retry = await api.call("clice_query", outline);
  const malformed = await api.call("clice_impact", impact);
  const forced = await api.call("clice_impact", { ...impact, fresh: "always" });
  assert.equal(retry.isError, false);
  assert.equal(retry.details.refreshed, false);
  assert.match(text(retry), /index refresh failed \(bad index\)/);
  assert.match(text(retry), /records were withheld/);
  assert.equal(malformed.isError, true);
  assert.equal(forced.isError, true);
  assert.doesNotMatch(text(forced), /index refreshed|answer is stale/);
});

test("a module-only impact result is not empty even if files are stale", async (t) => {
  const api = register(t);
  api.replies.push({
    code: 0,
    body: { result: { directDependents: [], transitiveDependents: [], affectedModules: ["example"] }, stale },
  });
  const result = await api.call("clice_impact", { kind: "impact-analysis", target: impact.target });
  assert.match(text(result), /affected modules: example/);
  assert.match(text(result), /records were withheld/);
  assert.equal(api.calls.length, 1);
});

test("timeout and cancellation do not look like negative answers", async (t) => {
  const api = register(t);
  api.replies.push({ code: null, body: "partial stdout", timedOut: true });
  const timedOut = await api.call("clice_query", outline);
  const cancelled = await api.call("clice_impact", impact, AbortSignal.abort());
  assert.equal(timedOut.isError, true);
  assert.match(text(timedOut), /timed out after 120 seconds/);
  assert.equal(cancelled.isError, true);
  assert.equal(text(cancelled), "Cancelled");
  assert.equal(api.calls.length, 1);
});

test("impact counts external paths without suggesting an unsupported flag", async (t) => {
  const api = register(t);
  api.replies.push({ code: 0, body: { result: { files: [{ path: "out/header.h" }] } } });
  const result = await api.call("clice_impact", { kind: "project-files" });
  assert.match(text(result), /1 outside the project/);
  assert.doesNotMatch(text(result), /out\/header\.h|includeExternal/);
});

function lintReport(findings, extra = {}) {
  return { completed: true, interrupted: false, checkedTus: 3, failedTus: 0, findings, ...extra };
}

function finding(file, extra = {}) {
  return { file, line: 7, column: 9, error: false, message: "use a const declaration", check: "misc-const-correctness", notes: [], ...extra };
}

test("lint renders compiler errors, warnings and notes without refreshing the index", async (t) => {
  const api = register(t);
  api.replies.push({ code: 1, body: lintReport([
    finding(path.join(api.root, "src/file with spaces.cpp")),
    finding("src/b.cpp", {
      error: true, message: "redefinition", check: "clang-diagnostic-error",
      notes: [{ file: "src/b.h", line: 2, column: 1, message: "previous definition is here" }],
      entry: { file: "src/unit.cpp", index: 2 },
    }),
  ]) });
  const result = await api.call("clice_lint", {});
  assert.equal(result.isError, false);
  assert.match(text(result), /1 error\(s\), 1 warning\(s\)/);
  assert.match(text(result), /src\/file with spaces\.cpp:7:9: warning: .*\[misc-const-correctness\]/);
  assert.match(text(result), /src\/b\.cpp:7:9: error: redefinition \[clang-diagnostic-error\] \(entry 2 of src\/unit\.cpp\)/);
  assert.match(text(result), /src\/b\.h:2:1: note: previous definition is here/);
  assert.deepEqual(api.calls.map(({ args }) => args), [["lint", "--workspace", api.root, "--json"]]);
});

test("lint filters by directory boundary and severity, and pages matching findings", async (t) => {
  const api = register(t);
  const body = lintReport([
    ...Array.from({ length: 41 }, (_, i) => finding(`src/internal/finding-${i}.cpp`)),
    finding("src/internal/error.cpp", { error: true }),
    finding("src/internal-other/file.cpp"),
  ]);
  api.replies.push({ code: 1, body });
  const filters = { path: "@src/internal/", severity: "warning" };
  const first = await api.call("clice_lint", filters);
  assert.equal(first.details.matched, 41);
  assert.equal(first.details.next.offset, 40);
  assert.doesNotMatch(text(first), /finding-40\.cpp|internal-other|error\.cpp/);
  const next = await api.call("clice_lint", first.details.next);
  assert.match(text(next), /Showing 41-41 of 41 matching findings/);
  assert.match(text(next), /finding-40\.cpp/);
  assert.equal(next.details.next, undefined);
  const file = await api.call("clice_lint", {
    scanId: first.details.scanId, path: path.join(api.root, "src/internal/error.cpp"), severity: "error",
  });
  assert.equal(file.details.matched, 1);
  assert.equal(api.calls.length, 1);
});

test("lint retains only the last three scans and rejects an offset without a scan ID", async (t) => {
  const api = register(t);
  const scans = [];
  for (let index = 0; index < 4; index += 1) {
    api.replies.push({ code: 1, body: lintReport([finding(`src/scan${index}.cpp`)]) });
    scans.push((await api.call("clice_lint", {})).details.scanId);
  }
  assert.match(text(await api.call("clice_lint", { scanId: scans[0] })), /scan is not available/);
  assert.match(text(await api.call("clice_lint", { scanId: scans[1] })), /scan1\.cpp/);
  assert.match(text(await api.call("clice_lint", { offset: 40 })), /requires a scanId/);
  assert.equal(api.calls.length, 4);
});

test("lint can hide system and build locations without hiding local findings or scan failures", async (t) => {
  const api = register(t);
  const systemHeader = path.resolve(api.outside, "msvc/include/vector");
  api.replies.push({ code: 2, body: lintReport([
    finding(systemHeader, { error: true }),
    finding("out/vcpkg_installed/include/library.h", { error: true }),
    finding("src/local.cpp", { error: true, notes: [{ file: systemHeader, line: 2, column: 1, message: "header context" }] }),
    finding(""),
  ], { failedTus: 1 }) });
  const local = await api.call("clice_lint", { includeExternal: false });
  assert.equal(local.isError, true);
  assert.equal(local.details.matched, 2);
  assert.equal(local.details.hiddenExternal, 2);
  assert.match(text(local), /2 external finding\(s\) hidden/);
  assert.match(text(local), /translation unit\(s\) failed/);
  assert.match(text(local), /src\/local\.cpp.*error/);
  assert.match(text(local), /<no location>/);
  assert.match(text(local), /include\/vector.*note: header context/);
  assert.doesNotMatch(text(local), /library\.h|include\/vector:7:9: error/);
  const all = await api.call("clice_lint", { scanId: local.details.scanId });
  assert.equal(all.details.matched, 4);
  assert.match(text(all), /include\/vector:7:9: error/);
  assert.equal(api.calls.length, 1);
});

test("lint previews verbose findings and pages their full diagnostic without rescanning", async (t) => {
  const api = register(t);
  const notes = Array.from({ length: 60 }, (_, index) => ({
    file: "src/note.h", line: index + 1, column: 1, message: `${"note ".repeat(100)}tail-${index}`,
  }));
  api.replies.push({ code: 1, body: lintReport([
    finding("src/verbose.cpp", { notes }), finding("src/other.cpp"),
  ]) });
  const preview = await api.call("clice_lint", {});
  assert.match(text(preview), /58 more note\(s\)/);
  assert.match(text(preview), /#2 src\/other\.cpp/);
  assert.doesNotMatch(text(preview), /tail-59/);
  const detail = await api.call("clice_lint", { scanId: preview.details.scanId, finding: 1 });
  assert.match(text(detail), /tail-0/);
  assert.ok(detail.details.next.offset > 0);
  const last = await api.call("clice_lint", detail.details.next);
  assert.match(text(last), /tail-59/);
  assert.equal(last.details.next, undefined);
  assert.equal(api.calls.length, 1);
});

test("lint identifies stdout overflow without blaming CLI compatibility", async (t) => {
  const api = register(t);
  api.replies.push({ code: 1, body: "x".repeat(8 * 1024 * 1024 + 1) });
  const result = await api.call("clice_lint", { includeExternal: false });
  assert.equal(result.isError, true);
  assert.match(text(result), /exceeded the 8,388,608-character capture limit/);
  assert.doesNotMatch(text(result), /Check that the selected Clice binary/);
});

test("lint distinguishes clean reports, partial reports, and unusable CLI output", async (t) => {
  const api = register(t);
  api.replies.push(
    { code: 0, body: lintReport([]) },
    { code: 2, body: lintReport([finding("src/a.cpp")], { failedTus: 1 }), stderr: "worker failed" },
    { code: 130, body: lintReport([], { completed: false, interrupted: true }) },
    { code: 2, body: "", stderr: "unknown subcommand lint" },
    { code: 0, body: lintReport([null]) },
    { code: null, body: "", timedOut: true },
  );
  const clean = await api.call("clice_lint", {});
  assert.equal(clean.isError, false);
  assert.match(text(clean), /0 error\(s\), 0 warning\(s\)/);
  const partial = await api.call("clice_lint", {});
  assert.equal(partial.isError, true);
  assert.match(text(partial), /Partial report: worker failed/);
  assert.match(text(partial), /src\/a\.cpp/);
  const interrupted = await api.call("clice_lint", {});
  assert.equal(interrupted.isError, true);
  assert.match(text(interrupted), /Partial report: interrupted/);
  const unsupported = await api.call("clice_lint", {});
  assert.equal(unsupported.isError, true);
  assert.match(text(unsupported), /unknown subcommand lint.*supports `lint --json`/);
  const malformed = await api.call("clice_lint", {});
  assert.equal(malformed.isError, true);
  assert.match(text(malformed), /did not return a usable report/);
  const timeout = await api.call("clice_lint", {});
  assert.equal(timeout.isError, true);
  assert.match(text(timeout), /timed out after 600 seconds/);
  assert.equal(text(await api.call("clice_lint", {}, AbortSignal.abort())), "Cancelled");
  assert.equal(api.calls.length, 6);
});

test("/clice reports cache schema and shows diagnostics for unrecognized stats", async (t) => {
  const api = register(t);
  const notices = [];
  const ctx = { cwd: api.root, ui: { notify: (message) => notices.push(message) } };
  api.replies.push(
    { code: 0, body: "clice 1.0\n" },
    { code: 0, body: "Index cache: d:/project/.clice/cache/v15/index/default\r\nTranslation units: 2\r\nGlobal symbols: 12\r\n" },
    { code: 0, body: "clice 1.0\n" },
    { code: 0, body: "New stats format\n" },
  );
  await api.commands.get("clice").handler("", ctx);
  await api.commands.get("clice").handler("", ctx);
  assert.match(notices[0], /2 TUs \/ 12 symbols.*cache\/v15\/index\/default/);
  assert.match(notices[1], /index stats format unrecognized: New stats format/);
});

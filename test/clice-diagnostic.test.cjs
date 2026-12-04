"use strict";

// Focused tests for clice_diagnostic: path scoping, the short-lived
// `clice serve --mode pipe` session, full diagnostic reports, explicit
// clean results, partial/stale/dead-server handling, abort and shutdown.
// The fake server in test/fixtures/clice-lsp.cjs speaks real LSP framing over
// the mocked child's stdio, so no Clice binary is needed here.

const assert = require("node:assert/strict");
const childProcess = require("node:child_process");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { pathToFileURL } = require("node:url");
const { test } = require("node:test");

const { spawnServer } = require("./fixtures/clice-lsp.cjs");

const install = process.env.PI_INSTALL_ROOT || path.join(os.homedir(), ".pi/agent/install");
const version = fs.readFileSync(path.join(install, "current-version"), "utf8").trim();
const modules = path.resolve(install, "releases", version, "node_modules");
const { createJiti } = require(path.join(modules, "jiti"));

function loader() {
  return createJiti(__filename, {
    alias: { typebox: path.join(modules, "typebox", "build", "index.mjs") },
    moduleCache: false,
    fsCache: false,
  });
}

function loadDiagnostic() {
  return loader()("../src/diagnostic.ts");
}

function loadExtension() {
  return loader()("../src/extension.ts");
}

/**
 * A temporary workspace whose cleanup only unlinks the files and removes the
 * empty directories this helper created. It never deletes recursively.
 */
function workspace(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "pi-clice-diagnostic-"));
  const files = [];
  const dirs = [];
  const addParent = (parent) => {
    if (parent !== root && !dirs.includes(parent)) {
      fs.mkdirSync(parent, { recursive: true });
      dirs.push(parent);
    }
  };
  const api = {
    root,
    file(name, content) {
      const target = path.join(root, name);
      addParent(path.dirname(target));
      fs.writeFileSync(target, content);
      files.push(target);
      return target;
    },
    linkDir(name, destination) {
      const target = path.join(root, name);
      fs.symlinkSync(destination, target, process.platform === "win32" ? "junction" : "dir");
      files.push(target);
      return target;
    },
    dir(name) {
      const target = path.join(root, name);
      fs.mkdirSync(target);
      dirs.push(target);
      return target;
    },
  };
  api.file("clice.toml", "");
  t.after(() => {
    for (const file of files.reverse()) {
      try {
        fs.unlinkSync(file);
      } catch {
        // Already removed by the test.
      }
    }
    for (const dir of dirs.reverse()) {
      try {
        fs.rmdirSync(dir);
      } catch {
        // Not empty or already removed.
      }
    }
    try {
      fs.rmdirSync(root);
    } catch {
      // Temp root already removed.
    }
  });
  return api;
}

/** Queue fake children for the next child_process.spawn calls. */
function mockSpawn(t) {
  const children = [];
  const calls = [];
  t.mock.method(childProcess, "spawn", (bin, args, options) => {
    const next = children.shift();
    assert.ok(next, `unexpected spawn: ${bin} ${args.join(" ")}`);
    calls.push({ bin, args, options, child: next.child });
    if (next.onSpawn) queueMicrotask(() => next.onSpawn(next.child));
    return next.child;
  });
  return {
    calls,
    expect(child, onSpawn) {
      children.push({ child, onSpawn });
      return child;
    },
  };
}

/** Register the real extension with a stubbed Pi API and CLICE_BIN set. */
function registerExtension(t, root) {
  const tools = new Map();
  const originalBin = process.env.CLICE_BIN;
  process.env.CLICE_BIN = process.execPath;
  t.after(() => {
    if (originalBin === undefined) delete process.env.CLICE_BIN;
    else process.env.CLICE_BIN = originalBin;
  });
  loadExtension().default({
    registerTool(tool) {
      tools.set(tool.name, tool);
    },
    registerCommand() {},
    on() {},
    getActiveTools() {
      return [];
    },
    setActiveTools() {},
  });
  return {
    tools,
    call(name, params, signal) {
      return tools.get(name).execute("test", params, signal, undefined, { cwd: root });
    },
  };
}

function diagnostic(overrides = {}) {
  return {
    range: { start: { line: 0, character: 0 }, end: { line: 0, character: 1 } },
    severity: 1,
    message: "test diagnostic",
    ...overrides,
  };
}

function delay(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

test("requested paths are normalized, deduplicated and scoped to the workspace", (t) => {
  const ws = workspace(t);
  ws.file("src/a.cpp", "\uFEFFint a;\n");
  ws.file("naïve file.cpp", "int b;\n");
  const { resolveDiagnosticPaths } = loadDiagnostic();

  const files = resolveDiagnosticPaths(ws.root, [
    "src/a.cpp",
    "./src/../src/a.cpp",
    path.join(ws.root, "src", "a.cpp"),
    "naïve file.cpp",
  ]);
  assert.equal(files.length, 2, "duplicate spellings of the same file must collapse");
  const cpp = files.find((file) => file.display === "src/a.cpp");
  const unicode = files.find((file) => file.display === "naïve file.cpp");
  assert.ok(cpp, files.map((file) => file.display).join(", "));
  assert.ok(unicode, files.map((file) => file.display).join(", "));
  assert.equal(cpp.text, "int a;\n", "an encoding BOM is not part of the document text");
  assert.equal(cpp.uri, pathToFileURL(cpp.path).href);
  assert.match(unicode.uri, /na%C3%AFve%20file\.cpp$/, "spaces and non-ASCII must be percent-encoded");

  assert.throws(() => resolveDiagnosticPaths(ws.root, []), /at least one saved/);
  assert.throws(() => resolveDiagnosticPaths(ws.root, ["src/*.cpp"]), /looks like a glob/);
  assert.throws(() => resolveDiagnosticPaths(ws.root, ["src/a.txt"]), /not a C\/C\+\+ source/);
  assert.throws(
    () => resolveDiagnosticPaths(ws.root, [path.join(ws.root, "..", `outside-${process.pid}.cpp`)]),
    /outside the workspace/,
  );
  assert.throws(() => resolveDiagnosticPaths(ws.root, ["missing.cpp"]), /does not exist/);
  ws.dir("directory.cpp");
  assert.throws(() => resolveDiagnosticPaths(ws.root, ["directory.cpp"]), /not a regular file/);
  assert.throws(
    () => resolveDiagnosticPaths(ws.root, Array.from({ length: 21 }, (_, index) => `f${index}.cpp`)),
    /at most 20 paths/,
  );
});

test("absolute paths through a workspace alias resolve without admitting outside targets", (t) => {
  const ws = workspace(t);
  const aliases = workspace(t);
  const file = ws.file("inside.cpp", "int inside;\n");
  aliases.file("outside.cpp", "int outside;\n");
  const alias = aliases.linkDir("workspace", ws.root);
  ws.linkDir("escape", aliases.root);
  const { resolveDiagnosticPaths } = loadDiagnostic();

  const results = resolveDiagnosticPaths(ws.root, [path.join(alias, "inside.cpp"), "inside.cpp"]);
  assert.deepEqual(results.map(({ path }) => path), [fs.realpathSync(file)]);
  assert.throws(() => resolveDiagnosticPaths(ws.root, [path.join(alias, "escape", "outside.cpp")]),
    /resolves outside the workspace/);
});

test("distinct case-sensitive paths are not deduplicated", (t) => {
  const ws = workspace(t);
  ws.file("example.cpp", "int a;\n");
  if (process.platform === "win32" || fs.existsSync(path.join(ws.root, "Example.cpp"))) {
    return t.skip("requires a case-sensitive non-Windows filesystem");
  }
  ws.file("Example.cpp", "int b;\n");
  const { resolveDiagnosticPaths } = loadDiagnostic();
  assert.deepEqual(resolveDiagnosticPaths(ws.root, ["example.cpp", "Example.cpp"]).map(({ text }) => text),
    ["int a;\n", "int b;\n"]);
});

const full = (...items) => ({ kind: "full", items });

test("registered clice_diagnostic waits for a full reply despite an early empty push", async (t) => {
  const ws = workspace(t);
  ws.file("broken.cpp", 'int broken = "text";\n');
  ws.file("naïve file.cpp", "int unused_value = 0;\n");
  ws.file("clean.cpp", "int main() { return 0; }\n");
  const spawn = mockSpawn(t);
  const child = spawn.expect(spawnServer({
    progress: true,
    onOpen({ textDocument }, server) {
      if (textDocument.uri.endsWith("/broken.cpp")) server.publish(textDocument.uri, [], 1);
    },
    async onDiagnostic(uri) {
      if (uri.endsWith("/broken.cpp")) {
        await delay(150);
        return full(diagnostic({
          range: { start: { line: 0, character: 4 }, end: { line: 0, character: 10 } },
          severity: 1,
          message: "cannot initialize a variable of type 'int' with an lvalue of type 'const char[5]'",
          code: "err_init_conversion_failed",
          source: "clang",
        }));
      }
      if (uri.endsWith("na%C3%AFve%20file.cpp")) {
        return full(diagnostic({
          range: { start: { line: 0, character: 4 }, end: { line: 0, character: 16 } },
          severity: 2,
          message: "‘unused_value’ is never used – naïve check",
          code: "unused-but-set-variable",
          source: "clang",
          relatedInformation: [
            {
              location: {
                uri: pathToFileURL(path.join(ws.root, "broken.h")).href,
                range: { start: { line: 1, character: 2 }, end: { line: 1, character: 3 } },
              },
              message: "declared here",
            },
            { message: "second note" },
            { message: "third note" },
          ],
        }));
      }
      return full();
    },
  }));
  const api = registerExtension(t, ws.root);
  const tool = api.tools.get("clice_diagnostic");
  assert.ok(tool, "clice_diagnostic must be registered");
  assert.deepEqual(Object.keys(tool.parameters.properties), ["paths"]);
  assert.equal(tool.parameters.additionalProperties, false);
  assert.equal(tool.parameters.properties.paths.maxItems, 20);

  const empty = await api.call("clice_diagnostic", { paths: [] });
  assert.equal(empty.isError, true);
  assert.match(empty.content[0].text, /at least one saved C\/C\+\+ file path/);
  assert.equal(spawn.calls.length, 0, "an invalid request must not start a server");

  const result = await api.call("clice_diagnostic", {
    paths: ["broken.cpp", "naïve file.cpp", "clean.cpp"],
  });
  const body = result.content[0].text;
  assert.equal(result.isError, false, body);
  assert.match(body, /3 file\(s\) checked; 1 error\(s\), 1 warning\(s\)/);
  assert.match(body, /broken\.cpp: 1 diagnostic\(s\) \(1 error\(s\), 0 warning\(s\)\)/);
  assert.match(body, /broken\.cpp:1:5: error: cannot initialize a variable of type 'int' with an lvalue of type 'const char\[5\]' \[clang\] \(code err_init_conversion_failed\)/);
  assert.match(body, /naïve file\.cpp:1:5: warning: ‘unused_value’ is never used – naïve check \[clang\]/);
  assert.match(body, /note broken\.h:2:3: declared here/);
  assert.match(body, /\.\.\. 1 more note\(s\)/, "notes are bounded per diagnostic");
  assert.match(body, /clean\.cpp: clean \(0 diagnostics\)/, "an explicit empty report is reported as clean");
  assert.doesNotMatch(body, /missing result/);

  assert.equal(result.details.complete, true);
  assert.equal(result.details.trigger, "textDocument/diagnostic");
  assert.deepEqual(result.details.server, { name: "fake-clice", version: "1.0.0-test" });
  assert.deepEqual(
    result.details.files.map((file) => [file.path, file.status, file.diagnostics, file.errors, file.warnings]),
    [
      ["broken.cpp", "complete", 1, 1, 0],
      ["naïve file.cpp", "complete", 1, 0, 1],
      ["clean.cpp", "complete", 0, 0, 0],
    ],
  );

  assert.equal(spawn.calls.length, 1, "one server per call, never a clice lint fallback");
  assert.deepEqual(spawn.calls[0].args, ["serve", "--mode", "pipe"]);
  assert.equal(spawn.calls[0].options.cwd, fs.realpathSync(ws.root));

  const records = child.records;
  assert.equal(records.opens.length, 3);
  const opened = records.opens.find((document) => document.uri.endsWith("na%C3%AFve%20file.cpp"));
  assert.ok(opened, records.opens.map((document) => document.uri).join(", "));
  assert.equal(opened.languageId, "cpp");
  assert.equal(opened.version, 1);
  assert.equal(opened.text, "int unused_value = 0;\n", "the saved contents are sent to the server");
  assert.deepEqual(records.diagnostics, records.opens.map(({ uri }) => uri));
  assert.ok(records.initialize.capabilities.textDocument.diagnostic);
  assert.equal(records.closes.length, 3);
  assert.equal(records.shutdowns, 1);
  assert.equal(records.exits, 1);
  await delay(100);
  assert.deepEqual(records.progressResponses, [null], "window/workDoneProgress/create must be answered");
});

test("unsolicited pushes cannot complete a missing response or overwrite a full report", async (t) => {
  const ws = workspace(t);
  ws.file("a.cpp", "int a;\n");
  ws.file("b.cpp", "int b;\n");
  mockSpawn(t).expect(spawnServer({
    onDiagnostic(uri, server) {
      if (uri.endsWith("/b.cpp")) {
        setTimeout(() => server.publish(uri, [diagnostic({ message: "late push" })], 1), 150);
        return full();
      }
      server.publish("file:///elsewhere/other.cpp", [diagnostic({ message: "unrelated file" })], 1);
      server.publish(uri, [], 1);
      return new Promise(() => {});
    },
  }));
  const { runDiagnostics, formatDiagnosticReport } = loadDiagnostic();
  const run = await runDiagnostics({
    bin: process.execPath,
    root: ws.root,
    paths: ["a.cpp", "b.cpp"],
    diagnosticTimeoutMs: 300,
    shutdownTimeoutMs: 200,
    exitTimeoutMs: 500,
  });
  assert.deepEqual(run.files.map((file) => file.status), ["timeout", "complete"]);
  assert.equal(run.files[0].diagnostics.length, 0, "a skipped push is not a finding");
  const report = formatDiagnosticReport(run);
  assert.equal(report.isError, true);
  assert.match(report.text, /1 of 2 file\(s\) complete; 0 error\(s\), 0 warning\(s\)/);
  assert.match(report.text, /a\.cpp: no diagnostics within 0\.3s; the file was not checked/);
  assert.match(report.text, /b\.cpp: clean \(0 diagnostics\)/);
  assert.match(report.text, /Some files did not return diagnostics; a missing result is not a clean result/);
  assert.doesNotMatch(report.text, /late push/);
  assert.equal(report.details.complete, false);
});

test("invalid reports and a dead server fail the file instead of looking clean", async (t) => {
  const ws = workspace(t);
  ws.file("a.cpp", "int a;\n");
  const spawn = mockSpawn(t);
  const { runDiagnostics, formatDiagnosticReport } = loadDiagnostic();
  const options = {
    bin: process.execPath,
    root: ws.root,
    paths: ["a.cpp"],
    diagnosticTimeoutMs: 2_000,
    shutdownTimeoutMs: 200,
    exitTimeoutMs: 500,
  };

  spawn.expect(spawnServer({
    onDiagnostic() {
      return { kind: "unchanged", resultId: "not-requested" };
    },
  }));
  const malformed = await runDiagnostics(options);
  assert.equal(malformed.files[0].status, "failed");
  assert.match(malformed.files[0].message, /expected a full diagnostic report/);
  assert.equal(malformed.malformedMessages, 1);
  const malformedReport = formatDiagnosticReport(malformed);
  assert.equal(malformedReport.isError, true);
  assert.match(malformedReport.text, /a\.cpp: not checked \(expected a full diagnostic report/);

  spawn.expect(spawnServer({
    onOpen(_params, server) {
      queueMicrotask(() => server.emitClose(3, null));
    },
  }));
  const dead = await runDiagnostics(options);
  assert.equal(dead.files[0].status, "failed");
  assert.match(dead.files[0].message, /exited with code 3 before returning diagnostics/);
  const deadReport = formatDiagnosticReport(dead);
  assert.equal(deadReport.isError, true);
  assert.match(deadReport.text, /a\.cpp: not checked \(clice serve exited with code 3 before returning diagnostics/);
});

test("an editor holding the index is reported without waiting for diagnostics", async (t) => {
  const ws = workspace(t);
  ws.file("a.cpp", "int a;\n");
  const spawn = mockSpawn(t);
  const server = spawn.expect(spawnServer({
    onDiagnostic(_uri, child) {
      child.stderr.write("[warning] Another clice process (pid 42) ");
      child.stderr.write("keeps the index in .clice: nothing is served\n");
      return new Promise(() => {});
    },
  }));
  const { runDiagnostics, formatDiagnosticReport } = loadDiagnostic();
  const run = await runDiagnostics({ bin: process.execPath, root: ws.root, paths: ["a.cpp"] });
  assert.equal(run.files[0].status, "failed");
  assert.match(formatDiagnosticReport(run).text, /PID 42.*owns the workspace index/);
  assert.equal(server.records.exits, 1);
});

test("startup failures are reported before any file is opened", async (t) => {
  const ws = workspace(t);
  ws.file("a.cpp", "int a;\n");
  const spawn = mockSpawn(t);
  const { runDiagnostics } = loadDiagnostic();
  const options = {
    bin: process.execPath,
    root: ws.root,
    paths: ["a.cpp"],
    diagnosticTimeoutMs: 2_000,
    shutdownTimeoutMs: 200,
    exitTimeoutMs: 500,
  };

  spawn.expect(spawnServer({ failInitialize: true }));
  await assert.rejects(runDiagnostics(options), /initialize failed for test/);

  spawn.expect(spawnServer({ capabilities: {} }));
  await assert.rejects(runDiagnostics(options), /does not support textDocument\/diagnostic/);

  spawn.expect(spawnServer({ hangInitialize: true }));
  await assert.rejects(
    runDiagnostics({ ...options, startupTimeoutMs: 100 }),
    /clice serve initialize timed out after 0\.1s/,
  );

  spawn.expect(spawnServer({}), (child) => child.emit("error", new Error("spawn clice ENOENT")));
  await assert.rejects(runDiagnostics(options), /could not start clice serve: spawn clice ENOENT/);

  for (const call of spawn.calls) {
    assert.equal(call.child.records.opens.length, 0, "a failed startup must not open documents");
  }
});

test("abort during shutdown preserves completed diagnostics", async (t) => {
  const ws = workspace(t);
  ws.file("a.cpp", "int a;\n");
  const controller = new AbortController();
  const child = mockSpawn(t).expect(spawnServer({
    onDiagnostic: () => full(),
    onShutdown: () => controller.abort(),
  }));
  const { runDiagnostics, formatDiagnosticReport } = loadDiagnostic();
  const run = await runDiagnostics({ bin: process.execPath, root: ws.root, paths: ["a.cpp"], signal: controller.signal });

  assert.equal(child.records.shutdowns, 1);
  assert.equal(controller.signal.aborted, true);
  assert.equal(run.files[0].status, "complete");
  assert.equal(run.cancelled, false);
  const report = formatDiagnosticReport(run);
  assert.equal(report.isError, false);
  assert.equal(report.details.complete, true);
  assert.match(report.text, /a\.cpp: clean \(0 diagnostics\)/);
});

test("abort settles pending files as cancelled and a hung server is killed", async (t) => {
  const ws = workspace(t);
  ws.file("a.cpp", "int a;\n");
  const spawn = mockSpawn(t);
  const { runDiagnostics, formatDiagnosticReport } = loadDiagnostic();

  const controller = new AbortController();
  const child = spawn.expect(spawnServer({}));
  const pending = runDiagnostics({
    bin: process.execPath,
    root: ws.root,
    paths: ["a.cpp"],
    signal: controller.signal,
    diagnosticTimeoutMs: 30_000,
    shutdownTimeoutMs: 200,
    exitTimeoutMs: 1_000,
  });
  await child.opened;
  controller.abort();
  const run = await pending;
  assert.equal(run.cancelled, true);
  assert.equal(run.files[0].status, "cancelled");
  assert.match(formatDiagnosticReport(run).text, /a\.cpp: cancelled; not checked/);
  assert.equal(child.records.closes.length, 0, "abort skips the didClose/shutdown handshake");
  assert.equal(child.records.shutdowns, 0);
  assert.equal(child.records.exits, 1);

  const spawnsBefore = spawn.calls.length;
  const alreadyAborted = await runDiagnostics({
    bin: process.execPath,
    root: ws.root,
    paths: ["a.cpp"],
    signal: AbortSignal.abort(),
  });
  assert.equal(alreadyAborted.cancelled, true);
  assert.equal(alreadyAborted.files[0].status, "cancelled");
  assert.equal(spawn.calls.length, spawnsBefore, "a pre-aborted call must not start a server");

  const hung = spawn.expect(spawnServer({
    onDiagnostic() { return full(); },
    onExit() {
      return false;
    },
  }));
  const killed = await runDiagnostics({
    bin: process.execPath,
    root: ws.root,
    paths: ["a.cpp"],
    diagnosticTimeoutMs: 2_000,
    shutdownTimeoutMs: 200,
    exitTimeoutMs: 100,
  });
  assert.equal(killed.files[0].status, "complete");
  assert.equal(hung.records.exits, 1);
  assert.equal(hung.killCalls, 1, "a server that ignores exit must be killed");
  assert.equal(hung.killed, true);
});

test("reports keep completed files on partial responses and bound long output", () => {
  const { formatDiagnosticReport } = loadDiagnostic();
  const root = path.resolve(os.tmpdir(), "pi-clice-report");
  const run = {
    root,
    files: [
      {
        display: "a.cpp",
        path: path.join(root, "a.cpp"),
        status: "complete",
        diagnostics: [{
          line: 1,
          column: 1,
          endLine: 1,
          endColumn: 2,
          severity: "error",
          message: "x".repeat(600),
          notes: [{ file: path.join(root, "h.h"), line: 2, column: 3, message: "declared here" }, { message: "hidden note" }],
          hiddenNotes: 1,
        }],
      },
      {
        display: "b.cpp",
        path: path.join(root, "b.cpp"),
        status: "timeout",
        diagnostics: [],
        message: "no diagnostics within 60s; the file was not checked",
      },
    ],
    elapsedMs: 5,
    diagnosticTimeoutMs: 60_000,
    cancelled: false,
    incomplete: true,
    malformedMessages: 0,
  };
  const report = formatDiagnosticReport(run);
  assert.equal(report.isError, true);
  assert.match(report.text, /1 of 2 file\(s\) complete; 1 error\(s\), 0 warning\(s\)/);
  assert.match(report.text, /a\.cpp:1:1: error: x{500} \(\+\d+ characters hidden\)/);
  assert.match(report.text, /note h\.h:2:3: declared here/);
  assert.match(report.text, /\.\.\. 1 more note\(s\)/);
  assert.match(report.text, /b\.cpp: no diagnostics within 60s; the file was not checked/);
  assert.deepEqual(report.details.files[0], {
    path: "a.cpp",
    status: "complete",
    diagnostics: 1,
    errors: 1,
    warnings: 0,
  });
});

// Live check against a real clice binary. Opt in with PI_CLICE_LIVE=1; GitHub
// Actions runs it unconditionally. Everything above stubs spawn.
const liveClice = Boolean(process.env.GITHUB_ACTIONS) || process.env.PI_CLICE_LIVE === "1";

test("live clice: a known compiler error is reported and a clean file stays clean", async (t) => {
  if (!liveClice) {
    t.skip("live test: set PI_CLICE_LIVE=1 locally (GitHub Actions runs it automatically)");
    return;
  }
  const bin = loadExtension().resolveBinary();
  assert.ok(bin, "no clice binary: set CLICE_BIN or put clice on PATH");
  t.diagnostic(`clice: ${bin}`);
  const ws = workspace(t);
  ws.file("broken.cpp", 'int broken = "text";\n');
  ws.file("naïve.cpp", "int main() { return 0; }\n");
  ws.file(".clang-tidy", "Checks: '-*,modernize-use-nullptr'\n");
  const cl = process.platform === "win32";
  ws.file("compile_commands.json", JSON.stringify(["broken.cpp", "naïve.cpp"].map((file) => ({
    directory: ws.root,
    file,
    command: cl ? `cl /nologo /c /EHsc /std:c++20 ${file}` : `clang++ -c -std=c++20 ${file}`,
  }))));
  const { runDiagnostics, formatDiagnosticReport } = loadDiagnostic();
  const run = await runDiagnostics({ bin, root: ws.root, paths: ["broken.cpp", "naïve.cpp"] });
  const report = formatDiagnosticReport(run);
  assert.equal(report.details.complete, true, report.text);
  assert.equal(run.trigger, "textDocument/diagnostic");
  const broken = run.files.find((file) => file.display === "broken.cpp");
  assert.equal(broken.status, "complete");
  const error = broken.diagnostics.find((item) => item.severity === "error");
  assert.ok(error, report.text);
  assert.equal(error.code, "err_init_conversion_failed");
  assert.equal(error.line, 1);
  const clean = run.files.find((file) => file.display === "naïve.cpp");
  assert.equal(clean.status, "complete", report.text);
  assert.equal(clean.diagnostics.length, 0, report.text);
  assert.match(report.text, /naïve\.cpp: clean \(0 diagnostics\)/);
  assert.match(report.text, /broken\.cpp:1:\d+: error:/);
  assert.doesNotMatch(report.text, /clice lint/);

  ws.file("broken.cpp", "int* pointer = 0;\n");
  const edited = await runDiagnostics({ bin, root: ws.root, paths: ["broken.cpp"] });
  assert.equal(edited.files[0].status, "complete", formatDiagnosticReport(edited).text);
  assert.equal(edited.files[0].diagnostics.some((item) => item.severity === "error"), false);
  assert.ok(edited.files[0].diagnostics.some((item) =>
    item.source === "clang-tidy" && item.code === "modernize-use-nullptr"), formatDiagnosticReport(edited).text);
});

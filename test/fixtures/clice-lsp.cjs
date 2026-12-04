"use strict";

/**
 * In-process stand-in for `clice serve --mode pipe`.
 *
 * `src/diagnostic.ts` speaks the real Language Server Protocol over the
 * child's stdio pipes. This fixture connects a server-side protocol
 * connection to the same pipes a mocked `child_process.spawn` hands back, so
 * the tests exercise framing, request/response pairs, notifications and
 * document versions without needing a Clice binary.
 *
 * `spawnServer(options)` returns an EventEmitter shaped like a child process:
 * `stdin`, `stdout`, `stderr`, `kill()`, plus `records` (everything the
 * server saw), `publish()` (push diagnostics on demand) and `opened` (a
 * promise resolved by the first didOpen).
 */

const { EventEmitter } = require("node:events");
const { PassThrough } = require("node:stream");
const {
  createProtocolConnection,
  DidCloseTextDocumentNotification,
  DidOpenTextDocumentNotification,
  ExitNotification,
  InitializeRequest,
  InitializedNotification,
  PublishDiagnosticsNotification,
  ShutdownRequest,
  StreamMessageReader,
  StreamMessageWriter,
} = require("vscode-languageserver-protocol/node");

const silentLogger = { error() {}, warn() {}, info() {}, log() {} };

function spawnServer(options = {}) {
  const child = new EventEmitter();
  child.stdin = new PassThrough();
  child.stdout = new PassThrough();
  child.stderr = new PassThrough();
  child.killed = false;
  child.killCalls = 0;

  const records = (child.records = {
    initialize: null,
    initialized: 0,
    opens: [],
    closes: [],
    diagnostics: [],
    shutdowns: 0,
    exits: 0,
    progressRequests: [],
    progressResponses: [],
    showMessages: 0,
    handlerErrors: [],
  });

  let closed = false;
  const close = (code, signal) => {
    if (closed) return;
    closed = true;
    child.emit("close", code, signal);
  };
  child.emitClose = close;

  child.kill = () => {
    child.killed = true;
    child.killCalls += 1;
    queueMicrotask(() => close(null, "SIGTERM"));
  };

  let openedResolve;
  child.opened = new Promise((resolve) => {
    openedResolve = resolve;
  });
  let sawOpen = false;

  const server = createProtocolConnection(
    new StreamMessageReader(child.stdin),
    new StreamMessageWriter(child.stdout),
    silentLogger,
  );
  child.server = server;

  server.onError((args) => {
    const error = args[0];
    records.handlerErrors.push(error && error.message ? error.message : String(error));
  });

  server.onRequest(InitializeRequest.type, (params) => {
    records.initialize = params;
    if (options.hangInitialize) return new Promise(() => {});
    if (options.failInitialize) throw new Error("initialize failed for test");
    return {
      capabilities: options.capabilities ?? { diagnosticProvider: { interFileDependencies: false, workspaceDiagnostics: false } },
      serverInfo: options.serverInfo ?? { name: "fake-clice", version: "1.0.0-test" },
    };
  });

  server.onNotification(InitializedNotification.type, () => {
    records.initialized += 1;
    if (options.progress) {
      records.progressRequests.push("window/workDoneProgress/create");
      server
        .sendRequest("window/workDoneProgress/create", { token: "fake-progress" })
        .then(
          (value) => records.progressResponses.push(value),
          (error) => records.progressResponses.push({ error: String(error && error.message ? error.message : error) }),
        );
      records.showMessages += 1;
      server
        .sendNotification("window/showMessage", { type: 3, message: "skipping slow clang-tidy checks" })
        .catch(() => {});
    }
    if (options.afterInitialized) options.afterInitialized(child);
  });

  server.onNotification(DidOpenTextDocumentNotification.type, (params) => {
    records.opens.push(params.textDocument);
    if (!sawOpen) {
      sawOpen = true;
      openedResolve();
    }
    if (options.onOpen) options.onOpen(params, child);
  });

  server.onNotification(DidCloseTextDocumentNotification.type, (params) => {
    records.closes.push(params.textDocument.uri);
  });

  server.onRequest("textDocument/diagnostic", (params) => {
    const uri = params.textDocument.uri;
    records.diagnostics.push(uri);
    return options.onDiagnostic ? options.onDiagnostic(uri, child, params) : new Promise(() => {});
  });

  server.onRequest(ShutdownRequest.type, () => {
    records.shutdowns += 1;
    if (options.onShutdown) options.onShutdown(child);
    return null;
  });

  server.onNotification(ExitNotification.type, () => {
    records.exits += 1;
    const keepAlive = options.onExit ? options.onExit(child) : undefined;
    if (keepAlive === false) return;
    queueMicrotask(() => {
      try {
        server.dispose();
      } catch {
        // The client may already have disposed its side.
      }
      close(0, null);
    });
  });

  child.publish = (uri, diagnostics, versionValue) => {
    const params = { uri, diagnostics };
    if (versionValue !== undefined) params.version = versionValue;
    server.sendNotification(PublishDiagnosticsNotification.type, params).catch(() => {});
  };

  child.notify = (method, params) => {
    server.sendNotification(method, params).catch(() => {});
  };

  child.request = (method, params) => server.sendRequest(method, params);

  server.listen();
  return child;
}

module.exports = { spawnServer };

/**
 * Per-file editor diagnostics from a short-lived Clice language server.
 *
 * `clice_diagnostic` opens the saved files named by the caller in one
 * `clice serve --mode pipe` process. Each `textDocument/diagnostic` reply
 * supplies a full report for its requested file. Every call reads disk again.
 *
 * This is deliberately separate from `clice_lint`: lint is a whole-workspace
 * batch with its own check set, while these are the editor diagnostics a
 * person sees while a file is open.
 */

import { spawn } from "node:child_process";
import type { ChildProcessWithoutNullStreams } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
type Protocol = typeof import("vscode-languageserver-protocol/node");

async function loadProtocol(): Promise<Protocol> {
  try {
    return await import("vscode-languageserver-protocol/node");
  } catch (error) {
    throw new DiagnosticError(`Could not load the Clice LSP dependency. Run npm install in the pi-clice checkout. ${errorText(error)}`);
  }
}

// ---------------------------------------------------------------- constants

/** One call may name at most this many files. */
export const kDiagnosticMaxPaths = 20;
const kMaxPathChars = 4_096;
const kMaxFileBytes = 4 * 1024 * 1024;
const kMaxTotalBytes = 16 * 1024 * 1024;
const kDefaultStartupMs = 15_000;
const kDefaultDiagnosticMs = 60_000;
const kDefaultShutdownMs = 3_000;
const kDefaultExitMs = 2_000;
const kDefaultKillMs = 2_000;
const kIndexLock = /Another clice process \(pid (\d+)\) keeps the index/i;
const kMaxStderrBytes = 64 * 1024;
const kMaxReportChars = 24_000;
const kMaxDiagnosticsPerFile = 40;
const kMaxNotesPerDiagnostic = 2;
const kMaxMessageChars = 500;
const kMaxNoteChars = 240;
const kMaxProtocolNotes = 20;
const kMaxDisplayChars = 300;

/** Extensions Clice's C/C++ front end serves; anything else is rejected. */
const kDiagnosticExtensions = new Set([
  ".c", ".cc", ".cpp", ".cxx", ".c++", ".cp",
  ".h", ".hh", ".hpp", ".hxx", ".h++", ".hp",
  ".inl", ".ipp", ".tpp", ".txx",
  ".ixx", ".cppm", ".ccm", ".cxxm", ".mpp", ".mxx",
]);

// -------------------------------------------------------------------- types

export class DiagnosticError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "DiagnosticError";
  }
}

class DiagnosticCancelled extends Error {
  constructor() {
    super("Cancelled");
    this.name = "DiagnosticCancelled";
  }
}

export interface DiagnosticOptions {
  bin: string;
  root: string;
  paths: string[];
  signal?: AbortSignal;
  startupTimeoutMs?: number;
  diagnosticTimeoutMs?: number;
  shutdownTimeoutMs?: number;
  exitTimeoutMs?: number;
}

export interface DiagnosticRelatedNote {
  file?: string;
  line?: number;
  column?: number;
  message: string;
}

export interface DiagnosticItem {
  /** One-based, ready for display. */
  line: number;
  column: number;
  endLine: number;
  endColumn: number;
  severity: "error" | "warning" | "information" | "hint";
  message: string;
  code?: string;
  source?: string;
  notes: DiagnosticRelatedNote[];
  hiddenNotes: number;
}

export type DiagnosticStatus = "complete" | "timeout" | "cancelled" | "failed";

export interface DiagnosticFileResult {
  /** Workspace-relative path with forward slashes. */
  display: string;
  path: string;
  status: DiagnosticStatus;
  diagnostics: DiagnosticItem[];
  /** Why a file was not checked, or a note about the result. */
  message?: string;
}

export interface DiagnosticRun {
  root: string;
  files: DiagnosticFileResult[];
  server?: { name?: string; version?: string };
  trigger?: string;
  readyMs?: number;
  elapsedMs: number;
  diagnosticTimeoutMs: number;
  cancelled: boolean;
  incomplete: boolean;
  cleanupWarning?: string;
  malformedMessages: number;
}

export interface DiagnosticReport {
  text: string;
  isError: boolean;
  details: {
    root: string;
    server?: { name?: string; version?: string };
    trigger?: string;
    readyMs?: number;
    elapsedMs: number;
    complete: boolean;
    cancelled: boolean;
    cleanupWarning?: string;
    files: {
      path: string;
      status: DiagnosticStatus;
      diagnostics: number;
      errors: number;
      warnings: number;
      message?: string;
    }[];
    malformedMessages: number;
  };
}

interface DiagnosticRequestFile {
  path: string;
  uri: string;
  display: string;
  text: string;
}

interface FileState extends DiagnosticRequestFile {
  version: number;
  status: DiagnosticStatus | "pending";
  opened: boolean;
  diagnostics: DiagnosticItem[];
  message?: string;
  done: Promise<void>;
  resolveDone: () => void;
}

// -------------------------------------------------------------- path checks

function folded(value: string): string {
  return process.platform === "win32" ? value.toLowerCase() : value;
}

function isContained(root: string, target: string): boolean {
  const relative = path.relative(folded(root), folded(target));
  return relative !== "" && relative !== ".." && !relative.startsWith(`..${path.sep}`) &&
    !path.isAbsolute(relative);
}

function displayPath(root: string, target: string): string {
  const relative = path.relative(root, target).replace(/\\/g, "/");
  return relative && relative !== ".." && !relative.startsWith("../") && !path.isAbsolute(relative)
    ? relative
    : target.replace(/\\/g, "/");
}

function displayLabel(value: string): string {
  return value.length <= kMaxDisplayChars
    ? value
    : `${value.slice(0, kMaxDisplayChars - 3)}...`;
}

function canonicalRoot(root: string): string {
  const resolved = path.resolve(root);
  try {
    return fs.realpathSync(resolved);
  } catch {
    return resolved;
  }
}

function isDiagnosticPath(value: unknown): value is string {
  return typeof value === "string" && value.length > 0 && value.length <= kMaxPathChars &&
    !value.includes("\0");
}

function pathIssue(raw: string): string | null {
  if (!raw.trim()) return "a path may not be empty.";
  if (/[*?{}]/.test(raw) || raw.startsWith("!")) {
    return `"${raw}" looks like a glob; pass explicit saved files instead.`;
  }
  if (!kDiagnosticExtensions.has(path.extname(raw).toLowerCase())) {
    return `"${raw}" is not a C/C++ source, header or module file.`;
  }
  return null;
}

/**
 * Resolve and validate the paths a call named. The returned files are
 * canonical, deduplicated and proven to be inside the workspace after
 * resolving symlinks, including aliases of the workspace root.
 */
export function resolveDiagnosticPaths(root: string, rawPaths: string[]): DiagnosticRequestFile[] {
  const workspace = canonicalRoot(root);
  if (!Array.isArray(rawPaths) || rawPaths.length === 0) {
    throw new DiagnosticError("clice_diagnostic needs at least one saved C/C++ file path.");
  }
  if (rawPaths.length > kDiagnosticMaxPaths) {
    throw new DiagnosticError(
      `clice_diagnostic accepts at most ${kDiagnosticMaxPaths} paths in one call; split the files into smaller calls.`,
    );
  }
  const byRealPath = new Map<string, DiagnosticRequestFile>();
  let totalBytes = 0;
  for (const raw of rawPaths) {
    if (!isDiagnosticPath(raw)) {
      throw new DiagnosticError(
        `Each path must be a non-empty string of at most ${kMaxPathChars} characters without NUL bytes.`,
      );
    }
    const issue = pathIssue(raw);
    if (issue) throw new DiagnosticError(issue);
    const lexical = path.resolve(workspace, raw);
    let real: string;
    try {
      real = fs.realpathSync(lexical);
    } catch {
      if (!isContained(workspace, lexical)) {
        throw new DiagnosticError(`"${raw}" is outside the workspace ${workspace.replace(/\\/g, "/")} or could not be resolved.`);
      }
      throw new DiagnosticError(`"${raw}" does not exist or cannot be read.`);
    }
    if (!isContained(workspace, real)) {
      throw new DiagnosticError(`"${raw}" resolves outside the workspace; symlinked files outside it are not accepted.`);
    }
    const key = folded(real);
    if (byRealPath.has(key)) continue;
    let fileStats: fs.Stats;
    try {
      fileStats = fs.statSync(real);
    } catch {
      throw new DiagnosticError(`"${raw}" cannot be read.`);
    }
    if (!fileStats.isFile()) {
      throw new DiagnosticError(`"${raw}" is not a regular file; directories and globs are not accepted.`);
    }
    if (fileStats.size > kMaxFileBytes) {
      throw new DiagnosticError(
        `"${raw}" is larger than ${kMaxFileBytes.toLocaleString("en-US")} bytes; open a smaller file.`,
      );
    }
    totalBytes += fileStats.size;
    if (totalBytes > kMaxTotalBytes) {
      throw new DiagnosticError(
        `The requested files exceed ${kMaxTotalBytes.toLocaleString("en-US")} bytes in one call; split them into smaller calls.`,
      );
    }
    let text: string;
    try {
      text = fs.readFileSync(real, "utf8");
    } catch {
      throw new DiagnosticError(`"${raw}" could not be read from disk.`);
    }
    // LSP clients leave an encoding BOM out of the document text; Clice warns
    // and places positions on the first line one off when it receives one.
    if (text.charCodeAt(0) === 0xfeff) text = text.slice(1);
    byRealPath.set(key, {
      path: real,
      uri: pathToFileURL(real).href,
      display: displayPath(workspace, real),
      text,
    });
  }
  return [...byRealPath.values()];
}

// --------------------------------------------------------------- protocol

function seconds(ms: number): string {
  return `${(ms / 1000).toFixed(ms % 1000 === 0 ? 0 : 1)}s`;
}

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function stderrTail(stderr: string, max = 800): string {
  const text = stderr.trim();
  if (!text) return "";
  return text.length <= max ? `: ${text}` : `: ...${text.slice(-max)}`;
}

function languageId(file: string): string {
  return path.extname(file).toLowerCase() === ".c" ? "c" : "cpp";
}

function position(value: unknown): { line: number; column: number } | null {
  if (!value || typeof value !== "object") return null;
  const line = (value as { line?: unknown }).line;
  const character = (value as { character?: unknown }).character;
  if (!Number.isSafeInteger(line) || (line as number) < 0) return null;
  if (!Number.isSafeInteger(character) || (character as number) < 0) return null;
  return { line: (line as number) + 1, column: (character as number) + 1 };
}

function relatedNote(raw: unknown): DiagnosticRelatedNote | null {
  if (!raw || typeof raw !== "object") return null;
  const message = (raw as { message?: unknown }).message;
  if (typeof message !== "string") return null;
  const location = (raw as { location?: unknown }).location;
  if (!location || typeof location !== "object") return { message };
  const uri = (location as { uri?: unknown }).uri;
  const start = position((location as { range?: { start?: unknown } }).range?.start);
  let file: string | undefined;
  if (typeof uri === "string") {
    try {
      file = fileURLToPath(uri);
    } catch {
      file = undefined;
    }
  }
  return {
    ...(file ? { file } : {}),
    ...(start ? { line: start.line, column: start.column } : {}),
    message,
  };
}

function parseDiagnostic(raw: unknown): DiagnosticItem | null {
  if (!raw || typeof raw !== "object") return null;
  const value = raw as {
    range?: { start?: unknown; end?: unknown };
    severity?: unknown;
    message?: unknown;
    code?: unknown;
    source?: unknown;
    relatedInformation?: unknown;
  };
  if (typeof value.message !== "string") return null;
  const start = position(value.range?.start);
  if (!start) return null;
  const end = position(value.range?.end) ?? start;
  const severity = value.severity === 1 ? "error"
    : value.severity === 2 ? "warning"
    : value.severity === 3 ? "information"
    : value.severity === 4 ? "hint"
    : "information";
  const code = typeof value.code === "string" || typeof value.code === "number"
    ? String(value.code)
    : undefined;
  const source = typeof value.source === "string" ? value.source : undefined;
  const rawNotes = Array.isArray(value.relatedInformation) ? value.relatedInformation : [];
  const notes: DiagnosticRelatedNote[] = [];
  for (const item of rawNotes.slice(0, kMaxNotesPerDiagnostic)) {
    const note = relatedNote(item);
    if (note) notes.push(note);
  }
  return {
    line: start.line,
    column: start.column,
    endLine: end.line,
    endColumn: end.column,
    severity,
    message: value.message,
    ...(code ? { code } : {}),
    ...(source ? { source } : {}),
    notes,
    hiddenNotes: Math.max(0, rawNotes.length - notes.length),
  };
}

function compareDiagnostics(left: DiagnosticItem, right: DiagnosticItem): number {
  if (left.line !== right.line) return left.line - right.line;
  if (left.column !== right.column) return left.column - right.column;
  const rank = { error: 0, warning: 1, information: 2, hint: 3 };
  if (rank[left.severity] !== rank[right.severity]) return rank[left.severity] - rank[right.severity];
  return left.message.localeCompare(right.message);
}

function makeState(file: DiagnosticRequestFile): FileState {
  let resolveDone: () => void = () => {};
  const done = new Promise<void>((resolve) => {
    resolveDone = resolve;
  });
  return {
    ...file,
    version: 1,
    status: "pending",
    opened: false,
    diagnostics: [],
    done,
    resolveDone,
  };
}

function settle(state: FileState, status: DiagnosticStatus, message?: string): void {
  if (state.status !== "pending") return;
  state.status = status;
  state.message = message;
  state.resolveDone();
}

function withDeadline<T>(
  promise: Promise<T>,
  ms: number,
  signal: AbortSignal | undefined,
  label: string,
): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    let settled = false;
    const finish = (apply: () => void) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      signal?.removeEventListener("abort", onAbort);
      apply();
    };
    const timer = setTimeout(() => {
      finish(() => reject(new DiagnosticError(`${label} timed out after ${seconds(ms)}`)));
    }, ms);
    const onAbort = () => finish(() => reject(new DiagnosticCancelled()));
    if (signal?.aborted) {
      onAbort();
      return;
    }
    signal?.addEventListener("abort", onAbort, { once: true });
    promise.then(
      (value) => finish(() => resolve(value)),
      (error) => finish(() => reject(error)),
    );
  });
}

function waitForClose(closed: Promise<void>, ms: number): Promise<boolean> {
  return new Promise<boolean>((resolve) => {
    let settled = false;
    const finish = (value: boolean) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(value);
    };
    const timer = setTimeout(() => finish(false), ms);
    closed.then(() => finish(true));
  });
}

async function waitForRequest(promise: Promise<unknown>, ms: number): Promise<void> {
  let timer: NodeJS.Timeout | undefined;
  try {
    await Promise.race([
      promise.then(() => undefined, () => undefined),
      new Promise<void>((resolve) => {
        timer = setTimeout(resolve, ms);
      }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

// --------------------------------------------------------------------- run

export async function runDiagnostics(options: DiagnosticOptions): Promise<DiagnosticRun> {
  const started = Date.now();
  const root = canonicalRoot(options.root);
  const requested = resolveDiagnosticPaths(root, options.paths);
  const startupTimeoutMs = options.startupTimeoutMs ?? kDefaultStartupMs;
  const diagnosticTimeoutMs = options.diagnosticTimeoutMs ?? kDefaultDiagnosticMs;
  const shutdownTimeoutMs = options.shutdownTimeoutMs ?? kDefaultShutdownMs;
  const exitTimeoutMs = options.exitTimeoutMs ?? kDefaultExitMs;
  const signal = options.signal;
  const states = requested.map(makeState);
  const serverInfo: { name?: string; version?: string } = {};
  let supportsDiagnostics = false;
  let readyMs: number | undefined;
  let malformedMessages = 0;
  let stderr = "";
  let stderrTruncated = false;
  const protocolNotes: string[] = [];
  let child: ChildProcessWithoutNullStreams | undefined;
  let connection: ReturnType<Protocol["createProtocolConnection"]> | undefined;
  let aborted = false;
  let cleanupStarted = false;
  let cleanupWarning: string | undefined;
  let initialized = false;
  let exited = false;
  let closeResolve: (() => void) | undefined;
  const closed = new Promise<void>((resolve) => {
    closeResolve = resolve;
  });
  let failSetup: ((error: Error) => void) | undefined;
  const setupFailure = new Promise<never>((_, reject) => {
    failSetup = reject;
  });
  setupFailure.catch(() => {});
  const tail = () => stderrTail(stderr);

  const markPending = (status: DiagnosticStatus, message: string) => {
    for (const state of states) settle(state, status, message);
  };

  const onAbort = () => {
    aborted = true;
    markPending("cancelled", "cancelled before diagnostics arrived");
  };

  const done = (): DiagnosticRun => {
    const files: DiagnosticFileResult[] = states.map((state) => ({
      display: state.display,
      path: state.path,
      status: state.status === "pending" ? "failed" : state.status,
      diagnostics: state.diagnostics,
      ...(state.message ? { message: state.message } : {}),
    }));
    return {
      root,
      files,
      ...(serverInfo.name || serverInfo.version ? { server: serverInfo } : {}),
      ...(supportsDiagnostics ? { trigger: "textDocument/diagnostic" } : {}),
      ...(readyMs !== undefined ? { readyMs } : {}),
      elapsedMs: Date.now() - started,
      diagnosticTimeoutMs,
      // An abort can shorten teardown without cancelling any file's result.
      cancelled: files.some((file) => file.status === "cancelled"),
      incomplete: files.some((file) => file.status !== "complete"),
      ...(cleanupWarning ? { cleanupWarning } : {}),
      malformedMessages,
    };
  };

  // Notifications are fire-and-forget but their promises reject once the
  // server is gone; a late rejection must not crash the extension host.
  const notify = (type: any, params?: unknown) => {
    if (!connection) throw new Error("the clice connection is not open");
    const sent = params === undefined
      ? connection.sendNotification(type)
      : connection.sendNotification(type, params as any);
    return sent.catch(() => {});
  };

  if (signal?.aborted) {
    onAbort();
    return done();
  }

  const {
    createProtocolConnection, DidCloseTextDocumentNotification, DidOpenTextDocumentNotification,
    DocumentDiagnosticRequest, ExitNotification, InitializeRequest, InitializedNotification,
    ShutdownRequest, StreamMessageReader, StreamMessageWriter,
  } = await loadProtocol();

  const terminate = async (server: ChildProcessWithoutNullStreams) => {
    try {
      server.kill();
    } catch {
      // Still check whether the process closed.
    }
    if (await waitForClose(closed, kDefaultKillMs)) return;
    if (process.platform !== "win32") {
      try {
        server.kill("SIGKILL");
      } catch {
        // The server may already be gone.
      }
      if (await waitForClose(closed, kDefaultKillMs)) return;
    }
    cleanupWarning = "Clice did not exit after termination was requested; it may still hold the workspace index.";
  };

  let failure: Error | undefined;
  try {
    child = spawn(options.bin, ["serve", "--mode", "pipe"], {
      cwd: root,
      stdio: ["pipe", "pipe", "pipe"],
      windowsHide: true,
      shell: false,
    }) as ChildProcessWithoutNullStreams;
    child.once("error", (error: Error) => {
      if (!initialized) {
        failSetup?.(new DiagnosticError(`could not start clice serve: ${errorText(error)}`));
      }
      closeResolve?.();
      if (!cleanupStarted) markPending("failed", `clice serve failed: ${errorText(error)}`);
    });
    child.once("close", (code: number | null, exitSignal: NodeJS.Signals | null) => {
      exited = true;
      closeResolve?.();
      if (!cleanupStarted) {
        const reason = code === null
          ? `clice serve closed its connection (${exitSignal ?? "unknown signal"})`
          : `clice serve exited with code ${code}`;
        const message = `${reason} before returning diagnostics${tail()}`;
        if (!initialized) failSetup?.(new DiagnosticError(message));
        markPending("failed", message);
      }
    });
    child.stdin.on("error", () => {
      // The close handler reports the real reason; writing to a dead server
      // must not surface as an unhandled stream error.
    });
    child.stderr.setEncoding("utf8");
    child.stderr.on("data", (chunk: string) => {
      if (stderrTruncated) return;
      const room = kMaxStderrBytes - stderr.length;
      if (room <= 0) {
        stderrTruncated = true;
        return;
      }
      stderr += chunk.slice(0, room);
      if (chunk.length > room) stderrTruncated = true;
      const lockedBy = stderr.match(kIndexLock)?.[1];
      if (lockedBy && !cleanupStarted) {
        markPending("failed", `Another Clice process (PID ${lockedBy}) owns the workspace index. ` +
          "Close the editor workspace or stop that Clice session, then retry.");
      }
    });

    const reader = new StreamMessageReader(child.stdout);
    const writer = new StreamMessageWriter(child.stdin);
    connection = createProtocolConnection(reader, writer, {
      error: (message: string) => {
        if (protocolNotes.length < kMaxProtocolNotes) protocolNotes.push(message);
      },
      warn: () => {},
      info: () => {},
      log: () => {},
    });

    // A push, including a clear, is not a response to a diagnostic request.
    connection.onNotification("textDocument/publishDiagnostics", () => {});

    connection.onRequest((method: string, params: unknown) => {
      if (method === "window/workDoneProgress/create" || method === "workspace/diagnostic/refresh") return null;
      if (method === "workspace/configuration") {
        const items = (params as { items?: unknown })?.items;
        return Array.isArray(items) ? items.map(() => null) : [];
      }
      if (method === "client/registerCapability" || method === "client/unregisterCapability") {
        return null;
      }
      if (method === "window/showMessageRequest") return null;
      if (method === "workspace/applyEdit") return { applied: false };
      if (method === "workspace/workspaceFolders") {
        return [{ uri: pathToFileURL(root).href, name: path.basename(root) }];
      }
      if (protocolNotes.length < kMaxProtocolNotes) protocolNotes.push(`unsupported server request ${method}`);
      return null;
    });

    connection.onUnhandledNotification((notification: { method?: unknown }) => {
      if (protocolNotes.length < kMaxProtocolNotes) {
        protocolNotes.push(`unhandled server notification ${String(notification?.method ?? "?")}`);
      }
    });

    connection.onError((args: [Error, unknown, number | undefined]) => {
      const error = args[0];
      if (protocolNotes.length < kMaxProtocolNotes) protocolNotes.push(errorText(error));
      if (!initialized) failSetup?.(new DiagnosticError(`clice serve protocol error: ${errorText(error)}`));
    });

    connection.onClose(() => {
      if (!cleanupStarted) {
        if (!initialized) {
          failSetup?.(new DiagnosticError(`clice serve closed the connection before the initialize handshake${tail()}`));
        }
        markPending("failed", `clice serve closed the connection before returning diagnostics${tail()}`);
      }
    });

    connection.listen();
    signal?.addEventListener("abort", onAbort, { once: true });
    if (signal?.aborted) onAbort();

    const initialize = connection.sendRequest(InitializeRequest.type, {
      processId: process.pid,
      clientInfo: { name: "pi-clice", version: "0.1.0" },
      rootUri: pathToFileURL(root).href,
      rootPath: root,
      workspaceFolders: [{ uri: pathToFileURL(root).href, name: path.basename(root) }],
      capabilities: {
        textDocument: {
          diagnostic: { dynamicRegistration: false, relatedDocumentSupport: false },
          synchronization: {
            dynamicRegistration: false,
            willSave: false,
            willSaveWaitUntil: false,
            didSave: false,
          },
        },
        workspace: { workspaceFolders: true, configuration: true },
        window: { workDoneProgress: false },
        general: { positionEncodings: ["utf-16"] },
      },
      initializationOptions: {},
      trace: "off",
    });
    initialize.catch(() => {});

    const result = await withDeadline(
      Promise.race([initialize, setupFailure]),
      startupTimeoutMs,
      signal,
      "clice serve initialize",
    ) as { capabilities?: Record<string, unknown>; serverInfo?: { name?: unknown; version?: unknown } } | null;
    readyMs = Date.now() - started;
    initialized = true;
    if (!result || typeof result !== "object" || !result.capabilities ||
        typeof result.capabilities !== "object") {
      throw new DiagnosticError("clice serve returned an initialize result without capabilities.");
    }
    if (typeof result.serverInfo?.name === "string") serverInfo.name = result.serverInfo.name;
    if (typeof result.serverInfo?.version === "string") serverInfo.version = result.serverInfo.version;
    supportsDiagnostics = Boolean(result.capabilities.diagnosticProvider);
    if (!supportsDiagnostics) {
      throw new DiagnosticError("This Clice server does not support textDocument/diagnostic. " +
        "Use a Clice build with LSP pull diagnostics (verified with Clice 1.0.0).");
    }

    notify(InitializedNotification.type, {});
    for (const state of states) {
      try {
        notify(DidOpenTextDocumentNotification.type, {
          textDocument: {
            uri: state.uri,
            languageId: languageId(state.path),
            version: state.version,
            text: state.text,
          },
        });
        state.opened = true;
      } catch (error) {
        settle(state, "failed", `could not open the document in clice serve: ${errorText(error)}`);
      }
    }

    for (const state of states) {
      if (!state.opened || state.status !== "pending") continue;
      let request: Promise<unknown>;
      try {
        request = connection.sendRequest(DocumentDiagnosticRequest.type, { textDocument: { uri: state.uri } });
      } catch (error) {
        settle(state, "failed", `textDocument/diagnostic failed: ${errorText(error)}`);
        continue;
      }
      request.then((response) => {
        if (state.status !== "pending") return;
        const report = response as { kind?: unknown; items?: unknown } | null;
        if (report?.kind !== "full" || !Array.isArray(report.items)) {
          malformedMessages += 1;
          settle(state, "failed", "expected a full diagnostic report with an items array");
          return;
        }
        const items: DiagnosticItem[] = [];
        for (const item of report.items) {
          const diagnostic = parseDiagnostic(item);
          if (!diagnostic) {
            malformedMessages += 1;
            settle(state, "failed", "malformed diagnostic report (invalid diagnostic entry)");
            return;
          }
          items.push(diagnostic);
        }
        state.diagnostics = items.sort(compareDiagnostics);
        settle(state, "complete");
      }, (error) => settle(state, "failed", `textDocument/diagnostic failed: ${errorText(error)}${tail()}`));
    }

    let timer: NodeJS.Timeout | undefined;
    if (states.some((state) => state.status === "pending")) {
      timer = setTimeout(() => {
        const protocol = protocolNotes.find((note) => !note.startsWith("unhandled server notification "));
        const evidence = tail() || (protocol ? ` (${oneLine(protocol, 300)})` : "");
        for (const state of states) {
          settle(state, "timeout",
            `no diagnostics within ${seconds(diagnosticTimeoutMs)}; the file was not checked${evidence}`);
        }
      }, diagnosticTimeoutMs);
    }
    try {
      await Promise.all(states.map((state) => state.done));
    } finally {
      if (timer) clearTimeout(timer);
    }
  } catch (error) {
    failure = error instanceof Error ? error : new DiagnosticError(errorText(error));
    if (failure instanceof DiagnosticCancelled) {
      aborted = true;
      markPending("cancelled", "cancelled before diagnostics arrived");
    } else {
      markPending("failed", errorText(failure));
    }
  }

  cleanupStarted = true;
  if (connection && child) {
    if (!aborted) {
      for (const state of states) {
        if (!state.opened) continue;
        try {
          notify(DidCloseTextDocumentNotification.type, { textDocument: { uri: state.uri } });
        } catch {
          // The process may already be gone.
        }
      }
      try {
        const shutdown = connection.sendRequest(ShutdownRequest.type);
        shutdown.catch(() => {});
        await waitForRequest(shutdown, shutdownTimeoutMs);
      } catch {
        // A killed or old server need not answer shutdown.
      }
    }
    try {
      const exit = notify(ExitNotification.type);
      // vscode-jsonrpc 10 queues writes, so give the exit notification a
      // moment to reach the server before closing its stdin.
      await waitForRequest(exit, 200);
    } catch {
      // The connection may already be closed.
    }
    try {
      child.stdin.end();
    } catch {
      // The stdin stream may already be destroyed.
    }
    const waited = await waitForClose(closed, aborted ? 1_000 : exitTimeoutMs);
    if (!waited && !exited) await terminate(child);
    try {
      connection.dispose();
    } catch {
      // Already disposed by a closed transport.
    }
  } else if (child && !exited) {
    await terminate(child);
  }
  signal?.removeEventListener("abort", onAbort);

  if (stderrTruncated) stderr += "\n(stderr truncated)";
  if (failure) {
    if (failure instanceof DiagnosticCancelled) return done();
    if (!states.some((state) => state.status === "complete")) {
      if (cleanupWarning) throw new DiagnosticError(`${failure.message} ${cleanupWarning}`);
      throw failure;
    }
  }
  return done();
}

// ---------------------------------------------------------------- render

function oneLine(value: string, max: number): string {
  const text = value.trim().replace(/\s+/g, " ");
  return text.length <= max ? text : `${text.slice(0, max)} (+${text.length - max} characters hidden)`;
}

function noteLocation(root: string, note: DiagnosticRelatedNote): string {
  if (!note.file) return "";
  const where = displayLabel(
    isContained(root, note.file) ? displayPath(root, note.file) : note.file.replace(/\\/g, "/"),
  );
  return note.line !== undefined && note.column !== undefined
    ? `${where}:${note.line}:${note.column}: `
    : `${where}: `;
}

function statusLine(file: DiagnosticFileResult): string {
  const display = displayLabel(file.display);
  if (file.status === "complete") {
    if (file.diagnostics.length === 0) return `${display}: clean (0 diagnostics)`;
    const errors = file.diagnostics.filter((item) => item.severity === "error").length;
    const warnings = file.diagnostics.filter((item) => item.severity === "warning").length;
    return `${display}: ${file.diagnostics.length} diagnostic(s) (${errors} error(s), ${warnings} warning(s))`;
  }
  if (file.status === "timeout") {
    return `${display}: ${file.message ?? "no diagnostics received; not checked"}`;
  }
  if (file.status === "cancelled") {
    return `${display}: cancelled; not checked`;
  }
  return `${display}: not checked (${file.message ?? "the server did not return a result"})`;
}

export function formatDiagnosticReport(run: DiagnosticRun): DiagnosticReport {
  const complete = run.files.filter((file) => file.status === "complete");
  const items = complete.flatMap((file) => file.diagnostics);
  const errors = items.filter((item) => item.severity === "error").length;
  const warnings = items.filter((item) => item.severity === "warning").length;
  const checked = run.incomplete
    ? `${complete.length} of ${run.files.length} file(s) complete`
    : `${run.files.length} file(s) checked`;
  const lines = [
    `Clice editor diagnostics (saved files; compiler and clang-tidy): ${checked}; ` +
      `${errors} error(s), ${warnings} warning(s).`,
  ];
  if (run.cancelled) lines.push("Cancelled; completed files are shown, unfinished files were not checked.");
  else if (run.incomplete) lines.push("Some files did not return diagnostics; a missing result is not a clean result.");
  if (run.cleanupWarning) lines.push(run.cleanupWarning);
  if (run.server?.version) lines.push(`Server: ${run.server.name ?? "clice"} ${run.server.version}.`);

  for (const file of run.files) lines.push(statusLine(file));

  const start = lines.join("\n").length + 1;
  let used = start;
  let truncated = false;
  for (const file of run.files) {
    if (file.status !== "complete" || file.diagnostics.length === 0) continue;
    const shown = file.diagnostics.slice(0, kMaxDiagnosticsPerFile);
    const display = displayLabel(file.display);
    for (const item of shown) {
      const source = item.source ? ` [${item.source}]` : "";
      const code = item.code ? ` (code ${item.code})` : "";
      const line = `  ${display}:${item.line}:${item.column}: ${item.severity}: ` +
        `${oneLine(item.message, kMaxMessageChars)}${source}${code}`;
      if (used + line.length + 1 > kMaxReportChars) {
        truncated = true;
        break;
      }
      lines.push(line);
      used += line.length + 1;
      for (const note of item.notes) {
        const where = noteLocation(run.root, note);
        const noteLine = `    note ${where}${oneLine(note.message, kMaxNoteChars)}`;
        if (used + noteLine.length + 1 > kMaxReportChars) {
          truncated = true;
          break;
        }
        lines.push(noteLine);
        used += noteLine.length + 1;
      }
      if (truncated) break;
      if (item.hiddenNotes > 0) {
        const more = `    ... ${item.hiddenNotes} more note(s)`;
        if (used + more.length + 1 > kMaxReportChars) {
          truncated = true;
          break;
        }
        lines.push(more);
        used += more.length + 1;
      }
    }
    if (truncated) break;
    if (file.diagnostics.length > shown.length) {
      const more = `  ... ${file.diagnostics.length - shown.length} more diagnostic(s) in this file`;
      if (used + more.length + 1 > kMaxReportChars) {
        truncated = true;
        break;
      }
      lines.push(more);
      used += more.length + 1;
    }
  }
  if (truncated) lines.push(`... (report truncated to ${kMaxReportChars.toLocaleString("en-US")} characters)`);

  return {
    text: lines.join("\n"),
    isError: run.incomplete || run.cancelled || Boolean(run.cleanupWarning),
    details: {
      root: run.root,
      ...(run.server ? { server: run.server } : {}),
      ...(run.trigger ? { trigger: run.trigger } : {}),
      ...(run.readyMs !== undefined ? { readyMs: run.readyMs } : {}),
      elapsedMs: run.elapsedMs,
      complete: !run.incomplete && !run.cancelled && !run.cleanupWarning,
      cancelled: run.cancelled,
      ...(run.cleanupWarning ? { cleanupWarning: run.cleanupWarning } : {}),
      files: run.files.map((file) => ({
        path: file.display,
        status: file.status,
        diagnostics: file.diagnostics.length,
        errors: file.diagnostics.filter((item) => item.severity === "error").length,
        warnings: file.diagnostics.filter((item) => item.severity === "warning").length,
        ...(file.message ? { message: file.message } : {}),
      })),
      malformedMessages: run.malformedMessages,
    },
  };
}

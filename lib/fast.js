// src/host/subprocess.ts
import { spawn as spawnChild } from "node:child_process";
var DEFAULT_MAX_BYTES = 8 * 1024 * 1024;
var DEFAULT_GRACE_MS = 2e3;
function resolveHostSubprocess(ctx) {
  if (ctx === void 0) return void 0;
  try {
    const candidate = ctx.get?.("subprocess");
    if (candidate !== null && typeof candidate === "object" && typeof candidate.spawn === "function") {
      return candidate;
    }
  } catch {
  }
  return void 0;
}
function createProcessRunner(ctx) {
  return {
    run(spec) {
      const service = resolveHostSubprocess(ctx);
      if (service !== void 0) return runViaService(service, spec);
      return runViaChildProcess(spec);
    },
    spawnDetached(spec) {
      const service = resolveHostSubprocess(ctx);
      if (service === void 0) {
        throw new Error("\u6CA1\u6709\u5BBF\u4E3B ctx.subprocess\uFF0C\u65E0\u6CD5\u62C9\u8D77\u5E38\u9A7B\u540E\u7AEF\u8FDB\u7A0B");
      }
      const handle = service.spawn({
        argv: spec.argv,
        cwd: spec.cwd,
        stdio: { stdin: "ignore", stdout: "inherit", stderr: "inherit" },
        graceMs: spec.graceMs ?? 1e4
      });
      return { stop: () => handle.terminate() };
    }
  };
}
function isProcessRunner(value) {
  return value !== null && typeof value === "object" && typeof value.run === "function";
}
function runProcess(runnerOrCtx, spec) {
  if (isProcessRunner(runnerOrCtx)) return runnerOrCtx.run(spec);
  return createProcessRunner(runnerOrCtx).run(spec);
}
function isAborted(signal) {
  return signal?.aborted === true;
}
async function runViaService(service, spec) {
  if (isAborted(spec.signal)) {
    return {
      code: null,
      stdout: "",
      stderr: "",
      stdoutLossy: false,
      timedOut: false,
      aborted: true
    };
  }
  const maxBytes = spec.maxBytes ?? DEFAULT_MAX_BYTES;
  const controller = new AbortController();
  const abortOuter = () => controller.abort();
  spec.signal?.addEventListener("abort", abortOuter, { once: true });
  let timedOut = false;
  const timer = spec.timeoutMs === void 0 ? void 0 : setTimeout(() => {
    timedOut = true;
    controller.abort();
  }, spec.timeoutMs);
  try {
    let handle;
    try {
      handle = service.spawn({
        argv: spec.argv,
        cwd: spec.cwd,
        stdio: { stdin: "ignore", stdout: { maxBytes }, stderr: { maxBytes } },
        graceMs: spec.graceMs ?? DEFAULT_GRACE_MS,
        signal: controller.signal
      });
    } catch (error) {
      if (isAborted(spec.signal) && error instanceof Error && error.name === "AbortError") {
        return {
          code: null,
          stdout: "",
          stderr: "",
          stdoutLossy: false,
          timedOut: false,
          aborted: true
        };
      }
      throw error;
    }
    let code = null;
    try {
      code = (await handle.done).exitCode;
    } catch (error) {
      throw error instanceof Error ? error : new Error(String(error));
    }
    await handle.waitForExit().catch(() => false);
    const outRead = handle.collected.stdout?.readFrom(0);
    const errRead = handle.collected.stderr?.readFrom(0);
    return {
      code,
      stdout: outRead?.text ?? "",
      stderr: errRead?.text ?? "",
      stdoutLossy: outRead?.lossy === true,
      timedOut,
      aborted: isAborted(spec.signal)
    };
  } finally {
    if (timer !== void 0) clearTimeout(timer);
    spec.signal?.removeEventListener("abort", abortOuter);
  }
}
function runViaChildProcess(spec) {
  if (spec.signal?.aborted === true) {
    return Promise.resolve({
      code: null,
      stdout: "",
      stderr: "",
      stdoutLossy: false,
      timedOut: false,
      aborted: true
    });
  }
  return new Promise((resolve) => {
    const child = spawnChild(spec.argv[0], spec.argv.slice(1), {
      cwd: spec.cwd,
      stdio: ["ignore", "pipe", "pipe"],
      windowsHide: true
    });
    const maxBytes = spec.maxBytes ?? DEFAULT_MAX_BYTES;
    let stdout = "";
    let stderr = "";
    let stdoutBytes = 0;
    let stderrBytes = 0;
    let stdoutLossy = false;
    let timedOut = false;
    const append = (target, chunk) => {
      const used = target === "stdout" ? stdoutBytes : stderrBytes;
      if (used >= maxBytes) {
        if (target === "stdout") stdoutLossy = true;
        return;
      }
      const remaining = maxBytes - used;
      const slice = chunk.length > remaining ? chunk.subarray(0, remaining) : chunk;
      if (target === "stdout" && chunk.length > remaining) stdoutLossy = true;
      const text = slice.toString("utf8");
      if (target === "stdout") {
        stdout += text;
        stdoutBytes += slice.length;
      } else {
        stderr += text;
        stderrBytes += slice.length;
      }
    };
    const appendStdout = (chunk) => append("stdout", chunk);
    const appendStderr = (chunk) => append("stderr", chunk);
    child.stdout?.on("data", appendStdout);
    child.stderr?.on("data", appendStderr);
    const kill = () => {
      if (process.platform === "win32") spawnChild("taskkill", ["/PID", String(child.pid), "/T", "/F"], { windowsHide: true });
      else child.kill("SIGKILL");
    };
    const timer = spec.timeoutMs === void 0 ? void 0 : setTimeout(() => {
      timedOut = true;
      kill();
    }, spec.timeoutMs);
    const abortOuter = () => {
      kill();
    };
    if (spec.signal?.aborted === true) abortOuter();
    else spec.signal?.addEventListener("abort", abortOuter, { once: true });
    child.on("error", (error) => {
      if (timer !== void 0) clearTimeout(timer);
      spec.signal?.removeEventListener("abort", abortOuter);
      resolve({ code: null, stdout, stderr: `${stderr}
${error.message}`.trim(), stdoutLossy, timedOut, aborted: spec.signal?.aborted === true });
    });
    child.on("close", (code) => {
      if (timer !== void 0) clearTimeout(timer);
      spec.signal?.removeEventListener("abort", abortOuter);
      resolve({ code, stdout, stderr, stdoutLossy, timedOut, aborted: spec.signal?.aborted === true });
    });
  });
}

// src/probe/java.ts
function parseJavaVersion(text) {
  const match = /version\s+"(\d+)(?:\.(\d+))?/i.exec(text) ?? /"?(\d+)\.(\d+)\./i.exec(text);
  if (match === null) return null;
  const major = Number.parseInt(match[1], 10);
  if (!Number.isFinite(major)) return null;
  if (major === 1) {
    const minor = Number.parseInt(match[2] ?? "", 10);
    return Number.isFinite(minor) ? minor : null;
  }
  return major;
}
async function detectJava(runner, binary = "java", signal) {
  const result = await runProcess(runner, {
    argv: [binary, "-version"],
    cwd: process.cwd(),
    timeoutMs: 1e4,
    ...signal === void 0 ? {} : { signal }
  });
  const raw = `${result.stdout}${result.stderr}`.trim();
  if (result.aborted) return { ok: false, binary, raw, reason: "\u63A2\u6D4B\u88AB\u53D6\u6D88" };
  if (result.timedOut) return { ok: false, binary, raw, reason: "java -version \u8D85\u65F6\uFF0810s\uFF09" };
  if (result.code === null) return { ok: false, binary, raw, reason: `\u627E\u4E0D\u5230\u53EF\u6267\u884C\u6587\u4EF6 "${binary}"` };
  if (result.code !== 0) return { ok: false, binary, raw, reason: `java -version \u9000\u51FA\u7801 ${result.code}` };
  const version = parseJavaVersion(raw);
  if (version === null) return { ok: false, binary, raw, reason: "\u65E0\u6CD5\u4ECE\u8F93\u51FA\u89E3\u6790 Java \u7248\u672C" };
  if (version < 17) return { ok: false, binary, version, raw, reason: `\u9700\u8981 Java 17+\uFF0C\u5F53\u524D ${version}` };
  return { ok: true, binary, version, raw };
}

// src/host/logger.ts
function resolveLogger(ctx, scope) {
  if (ctx === void 0) return void 0;
  const direct = ctx.logger;
  if (typeof direct === "function") {
    try {
      const scoped = direct(scope);
      if (isLoggerLike(scoped)) return scoped;
    } catch {
    }
  }
  if (isLoggerLike(direct)) return direct;
  try {
    const viaGet = ctx.get?.("logger");
    if (isLoggerLike(viaGet)) return viaGet;
  } catch {
  }
  return void 0;
}
function isLoggerLike(value) {
  return value !== null && typeof value === "object" && typeof value.info === "function" && typeof value.warn === "function" && typeof value.error === "function";
}

// src/host/lifecycle.ts
function onHostDispose(ctx, label, cleanup) {
  if (typeof ctx?.effect === "function") {
    ctx.effect(() => cleanup, label);
  }
}

// src/host/shared.ts
var HOST_ROOT_SYMBOL = /* @__PURE__ */ Symbol.for("cordis.root");
var rootRegistry = /* @__PURE__ */ new WeakMap();
var rootFallbackWarned = false;
function resolveHostRoot(ctx, warn) {
  const candidate = ctx;
  try {
    const viaSymbol = candidate[HOST_ROOT_SYMBOL];
    if (viaSymbol !== void 0 && viaSymbol !== null && typeof viaSymbol === "object") return viaSymbol;
  } catch {
  }
  try {
    const viaProperty = candidate.root;
    if (viaProperty !== void 0 && viaProperty !== null && typeof viaProperty === "object") return viaProperty;
  } catch {
  }
  if (!rootFallbackWarned && (typeof ctx.provide === "function" || typeof ctx.get === "function")) {
    rootFallbackWarned = true;
    const message = "[pdf-reader] \u53D6\u4E0D\u5230 cordis \u6839\u4E0A\u4E0B\u6587\uFF08symbol \u4E0E ctx.root \u5747\u4E0D\u53EF\u7528\uFF09\uFF0C\u8DE8\u7EC4\u4EF6\u5171\u4EAB\u5C06\u4F9D\u8D56 ctx.provide/get";
    if (warn !== void 0) warn(message);
  }
  return ctx;
}
function getShared(ctx, key, guard) {
  try {
    const viaGet = ctx.get?.(key);
    if (viaGet !== void 0 && viaGet !== null && (guard === void 0 || guard(viaGet))) {
      return viaGet;
    }
  } catch {
  }
  const root = resolveHostRoot(ctx);
  const viaRoot = rootRegistry.get(root)?.get(key);
  if (viaRoot !== void 0 && viaRoot !== null && (guard === void 0 || guard(viaRoot))) {
    return viaRoot;
  }
  return void 0;
}
function attachShared(ctx, key, guard, bind, options = {}) {
  const label = options.label ?? `pdf-reader: attach ${key}`;
  const pollIntervalMs = options.pollIntervalMs ?? 100;
  const maxAttempts = options.maxAttempts ?? 20;
  let disposeBound = null;
  let timer = null;
  const applyBind = (service) => {
    const result = bind(service);
    disposeBound = typeof result === "function" ? result : null;
  };
  const immediate = getShared(ctx, key, guard);
  if (immediate !== void 0) {
    applyBind(immediate);
    onHostDispose(ctx, label, () => {
      disposeBound?.();
      disposeBound = null;
    });
    return;
  }
  let attempts = 0;
  timer = setInterval(() => {
    attempts += 1;
    const late = getShared(ctx, key, guard);
    if (late !== void 0) {
      if (timer !== null) clearInterval(timer);
      timer = null;
      applyBind(late);
      return;
    }
    if (attempts >= maxAttempts) {
      if (timer !== null) clearInterval(timer);
      timer = null;
      if (options.missingWarning !== void 0) {
        const logger = resolveLogger(ctx, options.scope ?? "pdf-reader");
        logger?.warn(options.missingWarning);
      }
    }
  }, pollIntervalMs);
  timer.unref?.();
  onHostDispose(ctx, label, () => {
    if (timer !== null) clearInterval(timer);
    timer = null;
    disposeBound?.();
    disposeBound = null;
  });
}

// src/upstream.ts
import { existsSync } from "node:fs";
import { dirname, join } from "node:path";
import { createRequire } from "node:module";
import { buildArgs } from "@opendataloader/pdf";

// src/pages.ts
var PAGE_SEPARATOR = "<!-- PAGE %page-number% -->";
function parsePageRange(range, total) {
  const pages = /* @__PURE__ */ new Set();
  for (const part of range.split(",")) {
    const piece = part.trim();
    if (piece === "") continue;
    const match = /^(\d+)(?:\s*-\s*(\d+))?$/.exec(piece);
    if (match === null) continue;
    const start = Math.max(1, Number.parseInt(match[1], 10));
    const end = Math.min(total, match[2] === void 0 ? start : Number.parseInt(match[2], 10));
    for (let page = start; page <= end; page += 1) pages.add(page);
  }
  return pages;
}

// src/upstream.ts
var UPSTREAM_VERSION = "2.5.20";
var JAR_NAME = "opendataloader-pdf-cli.jar";
function resolveJarPath() {
  try {
    const require2 = createRequire(import.meta.url);
    const entry = require2.resolve("@opendataloader/pdf");
    const jar = join(dirname(entry), "..", "lib", JAR_NAME);
    return existsSync(jar) ? jar : null;
  } catch {
    return null;
  }
}
function buildConvertArgv(javaBinary, jarPath, request) {
  const upstream = buildArgs({
    format: "markdown",
    markdownPageSeparator: PAGE_SEPARATOR,
    imageOutput: "off",
    toStdout: true,
    ...request.pages === void 0 ? {} : { pages: request.pages },
    ...request.password === void 0 ? {} : { password: request.password },
    ...request.extra ?? {}
  });
  return [
    javaBinary,
    "-Dfile.encoding=UTF-8",
    "-Djava.awt.headless=true",
    "-jar",
    jarPath,
    request.input,
    ...upstream
  ];
}
var STDERR_TAIL = 2048;
function classifyFailure(result) {
  const text = result.stderr;
  const tail = result.stderr.trim().slice(-STDERR_TAIL);
  if (/File or folder .* not found|No such file/i.test(text)) return { kind: "missing-file", message: `\u8DEF\u5F84\u4E0D\u5B58\u5728\uFF1A${tail}` };
  if (/is not a PDF file/i.test(text)) return { kind: "not-pdf", message: `\u4E0D\u662F PDF \u6587\u4EF6\uFF1A${tail}` };
  if (/not a valid PDF file|corrupted or truncated/i.test(text)) return { kind: "corrupted", message: `PDF \u635F\u574F\u6216\u622A\u65AD\uFF1A${tail}` };
  if (/password|encrypted/i.test(text)) return { kind: "encrypted", message: `PDF \u5DF2\u52A0\u5BC6\uFF0C\u9700\u8981\u5BC6\u7801\uFF1A${tail}` };
  return { kind: "engine-error", message: `\u4E0A\u6E38 CLI \u9000\u51FA\u7801 ${result.code ?? "null"}\uFF1A${tail}` };
}

// src/engines.ts
var ENGINE_PRIORITY = {
  hybrid: 10,
  fast: 20,
  fallback: 90
};
var EngineError = class extends Error {
  kind;
  constructor(kind, message) {
    super(message);
    this.name = "EngineError";
    this.kind = kind;
  }
};

// src/engines/attach.ts
function isEngineRegistry(candidate) {
  return candidate !== null && typeof candidate === "object" && typeof candidate.register === "function";
}
function attachEngine(ctx, make) {
  attachShared(
    ctx,
    "pdfEngines",
    isEngineRegistry,
    (registry) => registry.register(make()),
    {
      label: "pdf-reader: attach engine",
      scope: "pdf-reader",
      missingWarning: "\u672A\u627E\u5230 pdfEngines \u6CE8\u518C\u8868\uFF1A\u5DE5\u5177\u5C42\u7EC4\u4EF6\u6CA1\u6709\u88C5\u8F7D\uFF0C\u672C\u5F15\u64CE\u4E0D\u751F\u6548"
    }
  );
}

// src/engines/java-cli.ts
import { dirname as dirname2, isAbsolute, resolve as resolvePath } from "node:path";
async function javaCliConvert(options) {
  if (options.jarPath === null) {
    throw new EngineError("unavailable", `\u672A\u5B89\u88C5 @opendataloader/pdf@${UPSTREAM_VERSION}`);
  }
  const input = isAbsolute(options.request.absPath) ? options.request.absPath : resolvePath(options.request.absPath);
  const argv = buildConvertArgv(options.javaBinary, options.jarPath, {
    input,
    ...options.request.pages === void 0 ? {} : { pages: options.request.pages },
    ...options.request.password === void 0 ? {} : { password: options.request.password },
    ...options.extraArgs === void 0 ? {} : { extra: options.extraArgs }
  });
  const result = await options.run({
    argv,
    cwd: dirname2(input),
    timeoutMs: options.timeoutMs,
    signal: options.request.signal,
    graceMs: options.graceMs
  });
  if (result.aborted) throw new EngineError("aborted", "\u8F6C\u6362\u88AB\u53D6\u6D88");
  if (result.timedOut) throw new EngineError("timeout", `${options.engine} \u5F15\u64CE\u8F6C\u6362\u8D85\u65F6\uFF08${options.timeoutMs}ms\uFF09`);
  if (result.code !== 0) {
    const failure = classifyFailure(result);
    throw new EngineError(failure.kind, failure.message);
  }
  if (result.stdoutLossy === true) {
    throw new EngineError("engine-error", `${options.engine} \u5F15\u64CE\u8F93\u51FA\u8D85\u8FC7\u91C7\u96C6\u4E0A\u9650\uFF0C\u5F00\u5934\u5DF2\u4E22\u5931\uFF1B\u8BF7\u7528 pages \u5206\u6BB5\u63D0\u53D6`);
  }
  if (result.stdout.trim() === "") {
    throw new EngineError("engine-error", "\u8F6C\u6362\u6210\u529F\u4F46\u6CA1\u6709\u4EFB\u4F55\u8F93\u51FA\uFF08\u7591\u4F3C\u626B\u63CF\u4EF6\u6216\u7A7A\u6587\u6863\uFF09");
  }
  return {
    markdown: result.stdout,
    engine: options.engine,
    engineVersion: UPSTREAM_VERSION,
    degraded: false
  };
}

// src/engines/fast.ts
var name = "dsh-plugin-pdf-reader/fast";
function resolveFastConfig(raw) {
  const input = raw !== null && typeof raw === "object" ? raw : {};
  const javaBinary = typeof input.javaBinary === "string" && input.javaBinary.trim() !== "" ? input.javaBinary : "java";
  const timeoutMs = typeof input.timeoutMs === "number" && Number.isFinite(input.timeoutMs) && input.timeoutMs > 0 ? input.timeoutMs : 12e4;
  return { enabled: input.enabled !== false, javaBinary, timeoutMs };
}
function createFastEngine(runner, cfg, deps = {}) {
  const jarOf = deps.jarOf ?? resolveJarPath;
  const activeRunner = runner ?? createProcessRunner();
  const run = deps.run ?? ((spec) => activeRunner.run(spec));
  return {
    name: "fast",
    priority: ENGINE_PRIORITY.fast,
    version: UPSTREAM_VERSION,
    async available(signal) {
      if (!cfg.enabled) return { ok: false, reason: "\u7EC4\u4EF6\u5DF2\u5173\u95ED\uFF08enabled: false\uFF09" };
      if (jarOf() === null) return { ok: false, reason: `\u672A\u5B89\u88C5 @opendataloader/pdf@${UPSTREAM_VERSION}` };
      const java = await detectJava(activeRunner, cfg.javaBinary, signal);
      if (!java.ok) return { ok: false, reason: java.reason ?? "Java \u4E0D\u53EF\u7528" };
      return { ok: true };
    },
    convert(request) {
      return javaCliConvert({
        engine: "fast",
        javaBinary: cfg.javaBinary,
        jarPath: jarOf(),
        timeoutMs: cfg.timeoutMs,
        graceMs: 5e3,
        request,
        run
      });
    }
  };
}
function apply(ctx, config) {
  const cfg = resolveFastConfig(config);
  const runner = createProcessRunner(ctx);
  attachEngine(ctx, () => createFastEngine(runner, cfg));
}
export {
  PAGE_SEPARATOR,
  UPSTREAM_VERSION,
  apply,
  buildConvertArgv,
  classifyFailure,
  createFastEngine,
  name,
  parsePageRange,
  resolveFastConfig,
  resolveJarPath
};

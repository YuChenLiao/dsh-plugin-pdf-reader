// src/engines/fallback.ts
import { readFile } from "node:fs/promises";
import { createRequire } from "node:module";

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

// src/pages.ts
var PAGE_SEPARATOR = "<!-- PAGE %page-number% -->";
function pageMarker(page) {
  return PAGE_SEPARATOR.replace("%page-number%", String(page));
}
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

// src/host/subprocess.ts
import { spawn as spawnChild } from "node:child_process";
var DEFAULT_MAX_BYTES = 8 * 1024 * 1024;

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

// src/engines/fallback.ts
var name = "dsh-plugin-pdf-reader/fallback";
function resolvePdfiumVersion() {
  try {
    const require2 = createRequire(import.meta.url);
    const pkg = require2("@hyzyla/pdfium/package.json");
    return typeof pkg.version === "string" ? pkg.version : "unknown";
  } catch {
    return null;
  }
}
function resolveFallbackConfig(raw) {
  const input = raw !== null && typeof raw === "object" ? raw : {};
  const timeoutMs = typeof input.timeoutMs === "number" && Number.isFinite(input.timeoutMs) && input.timeoutMs > 0 ? input.timeoutMs : 6e4;
  return { enabled: input.enabled !== false, timeoutMs };
}
var cachedLibrary = null;
async function defaultLibrary() {
  cachedLibrary ??= (async () => {
    const module = await import("@hyzyla/pdfium");
    const lib = await module.PDFiumLibrary.init();
    return lib;
  })();
  try {
    return await cachedLibrary;
  } catch (error) {
    cachedLibrary = null;
    throw error;
  }
}
function createFallbackEngine(cfg, deps = {}) {
  const versionOf = deps.versionOf ?? resolvePdfiumVersion;
  const libOf = deps.libOf ?? defaultLibrary;
  return {
    name: "fallback",
    priority: ENGINE_PRIORITY.fallback,
    get version() {
      return versionOf() ?? "unknown";
    },
    async available() {
      if (!cfg.enabled) return { ok: false, reason: "\u7EC4\u4EF6\u5DF2\u5173\u95ED\uFF08enabled: false\uFF09" };
      if (versionOf() === null) return { ok: false, reason: "\u672A\u5B89\u88C5 @hyzyla/pdfium" };
      return { ok: true };
    },
    async convert(request) {
      if (!cfg.enabled) throw new EngineError("unavailable", "\u7EC4\u4EF6\u5DF2\u5173\u95ED\uFF08enabled: false\uFF09");
      const version = versionOf();
      if (version === null) throw new EngineError("unavailable", "\u672A\u5B89\u88C5 @hyzyla/pdfium");
      const deadline = AbortSignal.timeout(cfg.timeoutMs);
      const data = await readFile(request.absPath).catch((error) => {
        throw new EngineError("missing-file", `\u8BFB\u53D6\u5931\u8D25\uFF1A${error instanceof Error ? error.message : String(error)}`);
      });
      let library;
      try {
        library = await libOf();
      } catch (error) {
        throw new EngineError("engine-error", `pdfium \u521D\u59CB\u5316\u5931\u8D25\uFF1A${error instanceof Error ? error.message : String(error)}`);
      }
      let document;
      try {
        document = await library.loadDocument(data, request.password);
      } catch (error) {
        const msg = error instanceof Error ? error.message : String(error);
        if (/password|encrypted/i.test(msg)) {
          throw new EngineError("encrypted", `PDF \u5DF2\u52A0\u5BC6\u6216\u5BC6\u7801\u4E0D\u6B63\u786E\uFF1A${msg}`);
        }
        throw new EngineError("not-pdf", `\u65E0\u6CD5\u89E3\u6790\u4E3A PDF\uFF1A${msg}`);
      }
      try {
        const total = document.getPageCount();
        if (total === 0) throw new EngineError("engine-error", "PDF \u91CC\u6CA1\u6709\u4EFB\u4F55\u9875\u9762");
        const wanted = request.pages === void 0 ? null : parsePageRange(request.pages, total);
        const blocks = [];
        for (let page = 1; page <= total; page += 1) {
          if (request.signal.aborted) throw new EngineError("aborted", "\u8F6C\u6362\u88AB\u53D6\u6D88");
          if (deadline.aborted) throw new EngineError("timeout", `fallback \u5F15\u64CE\u8F6C\u6362\u8D85\u65F6\uFF08${cfg.timeoutMs}ms\uFF09`);
          if (wanted !== null && !wanted.has(page)) continue;
          const pageHandle = document.getPage(page - 1);
          try {
            const text = await pageHandle.getText();
            blocks.push(`${pageMarker(page)}
${text.trim()}`);
          } finally {
            pageHandle.close?.();
          }
        }
        if (blocks.length === 0) throw new EngineError("engine-error", `\u9875\u8303\u56F4 "${request.pages ?? ""}" \u6CA1\u6709\u547D\u4E2D\u4EFB\u4F55\u9875`);
        return { markdown: blocks.join("\n"), engine: "fallback", engineVersion: version, degraded: true };
      } finally {
        document.destroy();
      }
    }
  };
}
function apply(ctx, config) {
  const cfg = resolveFallbackConfig(config);
  attachEngine(ctx, () => createFallbackEngine(cfg));
}
export {
  PAGE_SEPARATOR,
  apply,
  createFallbackEngine,
  name,
  pageMarker,
  parsePageRange,
  resolveFallbackConfig,
  resolvePdfiumVersion
};

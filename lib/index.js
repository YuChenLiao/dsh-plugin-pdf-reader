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
function createEngineRegistry(availabilityRetryMs = 6e4) {
  const engines = /* @__PURE__ */ new Map();
  const cache = /* @__PURE__ */ new Map();
  const inflight = /* @__PURE__ */ new Map();
  const check = (engine, signal, allowStart = true) => {
    if (!allowStart) return engine.available(signal, false);
    const cached = cache.get(engine.name);
    if (cached !== void 0 && (cached.value.ok || Date.now() - cached.at < availabilityRetryMs)) {
      return Promise.resolve(cached.value);
    }
    const running = inflight.get(engine.name);
    if (running !== void 0) return running;
    const pending = engine.available(signal).then((result) => {
      cache.set(engine.name, { value: result, at: Date.now() });
      return result;
    }).catch((error) => {
      const result = { ok: false, reason: error instanceof Error ? error.message : String(error) };
      cache.set(engine.name, { value: result, at: Date.now() });
      return result;
    }).finally(() => {
      inflight.delete(engine.name);
    });
    inflight.set(engine.name, pending);
    return pending;
  };
  const sorted = () => [...engines.values()].sort((a, b) => a.priority - b.priority);
  return {
    register(engine) {
      const previous = engines.get(engine.name);
      if (previous !== void 0 && previous !== engine) previous.dispose?.();
      engines.set(engine.name, engine);
      cache.delete(engine.name);
      inflight.delete(engine.name);
      return () => {
        if (engines.get(engine.name) !== engine) return;
        engines.delete(engine.name);
        cache.delete(engine.name);
        inflight.delete(engine.name);
        engine.dispose?.();
      };
    },
    list() {
      return sorted();
    },
    async select(signal) {
      const reasons = [];
      for (const engine of sorted()) {
        if (engine.explicitOnly === true) continue;
        const availability = await check(engine, signal);
        if (availability.ok) return engine;
        reasons.push(`${engine.name}: ${availability.reason ?? "\u4E0D\u53EF\u7528"}`);
      }
      throw new EngineError("unavailable", reasons.length === 0 ? "\u81EA\u52A8\u94FE\u91CC\u6CA1\u6709\u53EF\u7528\u5F15\u64CE" : `\u81EA\u52A8\u94FE\u91CC\u6CA1\u6709\u53EF\u7528\u5F15\u64CE\uFF08${reasons.join("\uFF1B")}\uFF09`);
    },
    async selectNamed(name2, signal) {
      const engine = engines.get(name2);
      if (engine === void 0) throw new EngineError("unavailable", `\u5F15\u64CE "${name2}" \u6CA1\u6709\u6CE8\u518C\uFF08\u5BF9\u5E94\u7EC4\u4EF6\u672A\u88C5\u8F7D\uFF09`);
      const availability = await check(engine, signal);
      if (!availability.ok) throw new EngineError("unavailable", `\u5F15\u64CE "${name2}" \u4E0D\u53EF\u7528\uFF1A${availability.reason ?? "\u672A\u77E5\u539F\u56E0"}`);
      return engine;
    },
    async probe(signal, allowStart = false) {
      const out = [];
      for (const engine of sorted()) {
        const availability = await check(engine, signal, allowStart);
        out.push({
          name: engine.name,
          priority: engine.priority,
          version: engine.version,
          ok: availability.ok,
          explicitOnly: engine.explicitOnly === true,
          ...availability.reason === void 0 ? {} : { reason: availability.reason }
        });
      }
      return out;
    }
  };
}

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

// src/cache.ts
import { createHash } from "node:crypto";
import { createReadStream } from "node:fs";
import { mkdir, readFile, readdir, rename, rm, stat, writeFile } from "node:fs/promises";
import { join } from "node:path";

// src/args.ts
import { homedir } from "node:os";
import { isAbsolute, resolve as resolvePath } from "node:path";
function asNumber(value) {
  if (typeof value === "number") return Number.isFinite(value) ? value : void 0;
  if (typeof value === "string" && value.trim() !== "") {
    const parsed = Number(value.trim());
    return Number.isFinite(parsed) ? parsed : void 0;
  }
  return void 0;
}
function expandHome(input) {
  if (!input.startsWith("~")) return resolvePath(input);
  const rest = input.slice(1).replace(/\\/g, "/");
  const dshPrefix = "/.dsh";
  if (rest === dshPrefix || rest.startsWith(`${dshPrefix}/`)) {
    const dshHome = process.env.DSH_HOME;
    const base = dshHome !== void 0 && dshHome.trim() !== "" ? dshHome : resolvePath(homedir(), ".dsh");
    const tail = rest.slice(dshPrefix.length);
    return resolvePath(`${base}${tail}`);
  }
  return resolvePath(`${homedir()}${rest}`);
}
function resolveInputPath(input, cwd) {
  if (input.startsWith("~")) return expandHome(input);
  const base = cwd !== void 0 && cwd.trim() !== "" ? cwd : process.cwd();
  return isAbsolute(input) ? input : resolvePath(base, input);
}

// src/cache.ts
var HANDLE_LENGTH = 12;
var RECENT_LIMIT = 200;
var HANDLE_DIR_PATTERN = /^[0-9a-f]{12}$/;
function paramsSignature(params) {
  return JSON.stringify({ pages: params.pages ?? "", separator: params.separator });
}
function cacheKey(fileSha256, engine, engineVersion, params, engineSignature = "") {
  return createHash("sha256").update(`${fileSha256}:${engine}:${engineVersion}:${engineSignature}:${paramsSignature(params)}`).digest("hex").slice(0, HANDLE_LENGTH);
}
async function sha256File(path) {
  const hash = createHash("sha256");
  await new Promise((resolve, reject) => {
    const stream = createReadStream(path);
    stream.on("data", (chunk) => hash.update(chunk));
    stream.on("error", reject);
    stream.on("end", () => resolve());
  });
  return hash.digest("hex");
}
var indexDir = (cacheDir) => join(cacheDir, "index");
var fileIndexPath = (cacheDir, fileSha256) => join(indexDir(cacheDir), `${fileSha256.slice(0, HANDLE_LENGTH)}.json`);
var recentPath = (cacheDir) => join(indexDir(cacheDir), "_recent.json");
async function readJson(path) {
  try {
    return JSON.parse(await readFile(path, "utf8"));
  } catch {
    return null;
  }
}
var tempCounter = 0;
var writeQueues = /* @__PURE__ */ new Map();
function serialize(key, task) {
  const previous = writeQueues.get(key) ?? Promise.resolve();
  const next = previous.then(task, task);
  writeQueues.set(key, next.catch(() => void 0));
  return next;
}
async function writeJson(path, value) {
  await mkdir(join(path, ".."), { recursive: true });
  const payload = JSON.stringify(value, null, 2);
  for (let attempt = 0; attempt < 3; attempt += 1) {
    tempCounter += 1;
    const tmp = `${path}.${process.pid}.${tempCounter}.tmp`;
    try {
      await writeFile(tmp, payload, "utf8");
      await rename(tmp, path);
      return;
    } catch (error) {
      const code = error.code;
      if (code !== "ENOENT" && code !== "EPERM" && code !== "EBUSY") throw error;
    }
  }
  throw new Error(`\u65E0\u6CD5\u5199\u5165 ${path}\uFF1A\u91CD\u8BD5 3 \u6B21\u4ECD\u5931\u8D25`);
}
async function writeEntry(cacheDir, entry) {
  const dir = join(cacheDir, entry.handle);
  await mkdir(dir, { recursive: true });
  await writeFile(join(dir, "body.md"), entry.body, "utf8");
  await writeJson(join(dir, "meta.json"), entry.meta);
  await writeJson(join(dir, "source.json"), {
    path: entry.meta.sourcePath,
    size: entry.meta.sourceSize,
    mtimeMs: entry.meta.sourceMtimeMs,
    sha256: entry.meta.fileSha256,
    params: entry.meta.params
  });
  const ref = {
    handle: entry.meta.handle,
    engine: entry.meta.engine,
    engineVersion: entry.meta.engineVersion,
    ...entry.meta.engineSignature === void 0 ? {} : { engineSignature: entry.meta.engineSignature },
    params: entry.meta.params,
    pages: entry.meta.pages,
    chars: entry.meta.chars,
    degraded: entry.meta.degraded,
    cachedAt: entry.meta.cachedAt
  };
  const indexPath = fileIndexPath(cacheDir, entry.meta.fileSha256);
  await serialize(indexPath, async () => {
    const index = await readJson(indexPath) ?? { fileSha256: entry.meta.fileSha256, entries: [] };
    index.entries = [...index.entries.filter((item) => item.handle !== ref.handle), ref];
    await writeJson(indexPath, index);
  });
  const recentFile = recentPath(cacheDir);
  await serialize(recentFile, async () => {
    const recent = await readJson(recentFile) ?? [];
    await writeJson(recentFile, [ref, ...recent.filter((item) => item.handle !== ref.handle)].slice(0, RECENT_LIMIT));
  });
}
async function lookupFile(cacheDir, fileSha256, params, engine, engineSignature) {
  const index = await readJson(fileIndexPath(cacheDir, fileSha256));
  if (index === null) return null;
  const signature = paramsSignature(params);
  const matches = index.entries.filter((entry) => paramsSignature(entry.params) === signature && (engine === void 0 || entry.engine === engine) && (engineSignature === void 0 || (entry.engineSignature ?? "") === engineSignature));
  if (matches.length === 0) return null;
  matches.sort((a, b) => a.cachedAt < b.cachedAt ? 1 : a.cachedAt > b.cachedAt ? -1 : 0);
  for (const candidate of matches) {
    const entry = await readEntry(cacheDir, candidate.handle);
    if (entry !== null) return entry;
  }
  return null;
}
async function readEntry(cacheDir, handle) {
  const dir = join(cacheDir, handle);
  const meta = await readJson(join(dir, "meta.json"));
  if (meta === null) return null;
  const body = await readFile(join(dir, "body.md"), "utf8").catch(() => null);
  if (body === null) return null;
  return { dir, body, meta };
}
async function recentHandles(cacheDir, limit = 5) {
  const recent = await readJson(recentPath(cacheDir)) ?? [];
  return recent.slice(0, limit).map((entry) => entry.handle);
}
async function dirSizeBytes(dir) {
  let total = 0;
  const entries = await readdir(dir, { withFileTypes: true }).catch(() => []);
  for (const entry of entries) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) {
      total += await dirSizeBytes(full);
    } else {
      const info = await stat(full).catch(() => null);
      total += info?.size ?? 0;
    }
  }
  return total;
}
async function cacheSize(cacheDir) {
  const dirs = await readdir(cacheDir, { withFileTypes: true }).catch(() => []);
  let entries = 0;
  let bytes = 0;
  for (const dir of dirs) {
    if (!dir.isDirectory() || dir.name === "index") continue;
    if (!HANDLE_DIR_PATTERN.test(dir.name) && dir.name !== "renders") continue;
    const full = join(cacheDir, dir.name);
    if (dir.name === "renders") {
      bytes += await dirSizeBytes(full);
      continue;
    }
    const meta = await readJson(join(full, "meta.json"));
    if (meta === null) continue;
    entries += 1;
    bytes += await dirSizeBytes(full);
  }
  return { entries, bytes };
}
async function pruneCache(cacheDir, options) {
  const maxBytes = options.maxCacheMB !== void 0 && options.maxCacheMB > 0 ? options.maxCacheMB * 1024 * 1024 : 0;
  const ttlMs = options.cacheTtlDays !== void 0 && options.cacheTtlDays > 0 ? options.cacheTtlDays * 24 * 60 * 60 * 1e3 : 0;
  if (maxBytes === 0 && ttlMs === 0) return { removedHandles: [], reclaimedBytes: 0 };
  const now = options.nowMs ?? Date.now();
  const dirs = await readdir(cacheDir, { withFileTypes: true }).catch(() => []);
  const items = [];
  for (const dir of dirs) {
    if (!dir.isDirectory() || !HANDLE_DIR_PATTERN.test(dir.name)) continue;
    const full = join(cacheDir, dir.name);
    const meta = await readJson(join(full, "meta.json"));
    const dirStat = await stat(full).catch(() => null);
    const parsedTime = meta?.cachedAt !== void 0 ? Date.parse(meta.cachedAt) : Number.NaN;
    const cachedAtMs = Number.isFinite(parsedTime) ? parsedTime : dirStat?.mtimeMs ?? 0;
    const bytes = await dirSizeBytes(full);
    items.push({ handle: dir.name, dir: full, cachedAtMs, bytes });
  }
  items.sort((a, b) => a.cachedAtMs - b.cachedAtMs);
  const removed = /* @__PURE__ */ new Set();
  let reclaimedBytes = 0;
  let totalBytes = items.reduce((sum, item) => sum + item.bytes, 0);
  const removeItem = async (item) => {
    if (item.handle === options.keepHandle || removed.has(item.handle)) return;
    await rm(item.dir, { recursive: true, force: true }).catch(() => void 0);
    removed.add(item.handle);
    reclaimedBytes += item.bytes;
    totalBytes = Math.max(0, totalBytes - item.bytes);
  };
  if (ttlMs > 0) {
    for (const item of items) {
      if (now - item.cachedAtMs > ttlMs) await removeItem(item);
    }
  }
  if (maxBytes > 0 && totalBytes > maxBytes) {
    for (const item of items) {
      if (totalBytes <= maxBytes) break;
      await removeItem(item);
    }
  }
  if (removed.size > 0) {
    const recentFile = recentPath(cacheDir);
    await serialize(recentFile, async () => {
      const recent = await readJson(recentFile);
      if (recent === null) return;
      const filtered = recent.filter((entry) => !removed.has(entry.handle));
      if (filtered.length !== recent.length) await writeJson(recentFile, filtered);
    });
  }
  return { removedHandles: [...removed], reclaimedBytes };
}

// src/host/lifecycle.ts
function onHostDispose(ctx, label, cleanup) {
  if (typeof ctx?.effect === "function") {
    ctx.effect(() => cleanup, label);
  }
}
var DisposerBag = class {
  items = [];
  add(dispose) {
    if (typeof dispose === "function") this.items.push(dispose);
  }
  dispose() {
    while (this.items.length > 0) {
      const fn = this.items.pop();
      try {
        fn?.();
      } catch {
      }
    }
  }
  /** 将整个容器挂载到宿主生命周期上。 */
  bindToHost(ctx, label) {
    onHostDispose(ctx, label, () => this.dispose());
  }
};

// src/host/tools.ts
var HOST_RESULT_CEILING = 8192;
var HOST_RESULT_SAFE_BUDGET = 7600;
function textBlock(text) {
  return [{ type: "text", text }];
}
function sanitizeLosslessJson(value, seen = /* @__PURE__ */ new WeakSet()) {
  if (value === null || typeof value === "boolean" || typeof value === "string") return value;
  if (typeof value === "number") {
    if (!Number.isFinite(value)) return null;
    return Object.is(value, -0) ? 0 : value;
  }
  if (typeof value !== "object") return null;
  if (seen.has(value)) return null;
  seen.add(value);
  try {
    if (Array.isArray(value)) {
      return value.map((item) => item === void 0 ? null : sanitizeLosslessJson(item, seen));
    }
    const out = {};
    for (const [key, item] of Object.entries(value)) {
      if (item === void 0 || typeof item === "function" || typeof item === "symbol") continue;
      out[key] = sanitizeLosslessJson(item, seen);
    }
    return out;
  } finally {
    seen.delete(value);
  }
}
function resolveHostTools(ctx) {
  if (ctx === void 0) return void 0;
  try {
    const viaGet = ctx.get?.("tools");
    if (viaGet !== null && viaGet !== void 0 && typeof viaGet.register === "function") {
      return viaGet;
    }
  } catch {
  }
  const direct = ctx.tools;
  if (direct !== null && direct !== void 0 && typeof direct.register === "function") {
    return direct;
  }
  return void 0;
}
function registerHostTool(ctx, spec, options) {
  const warn = options?.warn ?? ((message) => console.warn(message));
  const tools = resolveHostTools(ctx);
  if (tools === void 0) {
    warn(`[pdf-reader] \u672A\u627E\u5230\u5BBF\u4E3B tools \u670D\u52A1\uFF0C\u5DE5\u5177 ${spec.name} \u672A\u6CE8\u518C`);
    return false;
  }
  try {
    const wrapped = {
      ...spec,
      execute: async (args, exec) => sanitizeLosslessJson(await spec.execute(args, exec))
    };
    const dispose = tools.register(wrapped);
    if (options?.track !== void 0) {
      options.track(dispose);
    } else if (typeof dispose === "function") {
      onHostDispose(ctx, `${options?.label ?? "pdf-reader"}: tool ${spec.name}`, dispose);
    }
    return true;
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    warn(`[pdf-reader] \u5DE5\u5177 ${spec.name} \u6CE8\u518C\u5931\u8D25\uFF1A${message}`);
    return false;
  }
}

// src/tools/ping.ts
function formatBytes(bytes) {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}
function createPingTool(deps) {
  const schema5 = {
    type: "object",
    properties: {
      pong: { type: "boolean" },
      java: {
        type: "object",
        properties: {
          ok: { type: "boolean" },
          binary: { type: "string" },
          version: { type: "number" },
          reason: { type: "string" }
        },
        required: ["ok", "binary"]
      },
      engines: {
        type: "array",
        items: {
          type: "object",
          properties: {
            name: { type: "string" },
            priority: { type: "number" },
            version: { type: "string" },
            ok: { type: "boolean" },
            explicitOnly: { type: "boolean" },
            reason: { type: "string" }
          },
          required: ["name", "priority", "version", "ok"]
        }
      },
      cache: {
        type: "object",
        properties: {
          dir: { type: "string" },
          entries: { type: "number" },
          bytes: { type: "number" },
          maxCacheMB: { type: "number" }
        },
        required: ["dir", "entries", "bytes"]
      }
    },
    required: ["pong", "java", "engines"]
  };
  return {
    name: "pdf_ping",
    description: 'PDF \u63D2\u4EF6\u81EA\u68C0\uFF1A\u8FD4\u56DE\u672C\u673A Java \u63A2\u6D4B\u7ED3\u679C\u3001\u5404\u5F15\u64CE\u53EF\u7528\u6027\u4E0E\u7F13\u5B58\u5360\u7528\u3002\u7528\u4E8E\u6392\u67E5"\u4E3A\u4EC0\u4E48\u6CA1\u8D70\u9884\u671F\u5F15\u64CE"\u3002',
    parameters: { type: "object", properties: {}, required: [] },
    isConcurrencySafe: () => true,
    output: {
      schema: schema5,
      render(_args, raw) {
        const value = raw;
        const java = value.java.ok ? `java=${value.java.version ?? "?"} (${value.java.binary})` : `java=\u4E0D\u53EF\u7528\uFF08${value.java.reason ?? "\u672A\u77E5\u539F\u56E0"}\uFF09`;
        const engines = value.engines.map((engine) => `${engine.name}${engine.explicitOnly === true ? "(\u6309\u9700)" : ""}:${engine.ok ? "ok" : `\u5173\u95ED\uFF08${engine.reason ?? "\u4E0D\u53EF\u7528"}\uFF09`}`).join(" \xB7 ");
        const lines = [`pong \xB7 ${java}`, `\u5F15\u64CE: ${engines || "(\u65E0)"}`];
        if (value.cache !== void 0) {
          const limit = value.cache.maxCacheMB !== void 0 && value.cache.maxCacheMB > 0 ? ` / \u4E0A\u9650 ${value.cache.maxCacheMB} MB` : "";
          lines.push(`\u7F13\u5B58: ${value.cache.entries} \u6761 \xB7 ${formatBytes(value.cache.bytes)}${limit}`);
        }
        return textBlock(lines.join("\n"));
      }
    },
    async execute(_args, exec) {
      const java = await detectJava(deps.runner, deps.javaBinary, exec.signal);
      const engines = await deps.registry.probe(exec.signal);
      const value = {
        pong: true,
        java: {
          ok: java.ok,
          binary: java.binary,
          ...java.version === void 0 ? {} : { version: java.version },
          ...java.reason === void 0 ? {} : { reason: java.reason }
        },
        engines: engines.map((engine) => ({
          name: engine.name,
          priority: engine.priority,
          version: engine.version,
          ok: engine.ok,
          ...engine.explicitOnly ? { explicitOnly: true } : {},
          ...engine.reason === void 0 ? {} : { reason: engine.reason }
        }))
      };
      if (deps.cacheDir !== void 0) {
        const dir = expandHome(deps.cacheDir);
        const stats = await cacheSize(dir);
        value.cache = {
          dir,
          entries: stats.entries,
          bytes: stats.bytes,
          ...deps.maxCacheMB === void 0 ? {} : { maxCacheMB: deps.maxCacheMB }
        };
      }
      return value;
    }
  };
}

// src/tools/extract.ts
import { stat as stat2 } from "node:fs/promises";

// src/pages.ts
var PAGE_SEPARATOR = "<!-- PAGE %page-number% -->";
var PAGE_MARK_PATTERN = /<!--\s*PAGE\s+(\d+)\s*-->/g;
function pageMarker(page) {
  return PAGE_SEPARATOR.replace("%page-number%", String(page));
}
function splitPagesWithNumbers(markdown) {
  const marks = [];
  PAGE_MARK_PATTERN.lastIndex = 0;
  for (let match = PAGE_MARK_PATTERN.exec(markdown); match !== null; match = PAGE_MARK_PATTERN.exec(markdown)) {
    marks.push({
      page: Number.parseInt(match[1], 10),
      start: match.index,
      end: match.index + match[0].length
    });
  }
  if (marks.length === 0) return [{ page: 1, text: markdown }];
  const slices = [];
  for (let index = 0; index < marks.length; index += 1) {
    const mark = marks[index];
    const next = marks[index + 1];
    slices.push({ page: mark.page, text: markdown.slice(mark.end, next === void 0 ? markdown.length : next.start) });
  }
  return slices;
}
function splitPages(markdown) {
  return splitPagesWithNumbers(markdown).map((slice) => slice.text);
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

// src/metrics.ts
var CJK_ALL = /[\u3400-\u4DBF\u4E00-\u9FFF\uF900-\uFAFF\u3040-\u30FF\uAC00-\uD7AF]/g;
function ratio(part, whole) {
  return whole === 0 ? 0 : part / whole;
}
function median(values) {
  if (values.length === 0) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 0 ? (sorted[mid - 1] + sorted[mid]) / 2 : sorted[mid];
}
function countCjk(text) {
  return (text.match(CJK_ALL) ?? []).length;
}
function extractOutline(markdown, maxItems = 40) {
  const items = [];
  const slices = splitPagesWithNumbers(markdown);
  for (const slice of slices) {
    for (const line of slice.text.split(/\r?\n/)) {
      const match = /^\s*(#{1,6})\s+(.+?)\s*$/.exec(line);
      if (match === null) continue;
      const level = match[1].length;
      const title = match[2].replace(/\s+#+\s*$/, "").replace(/\s+/g, " ").trim();
      if (title === "" || title.length > 120) continue;
      items.push({ page: slice.page, level, title });
      if (items.length >= maxItems) return items;
    }
  }
  return items;
}
function formatPageRanges(pages, maxRanges = 8) {
  if (pages.length === 0) return "";
  const sorted = [...new Set(pages)].sort((a, b) => a - b);
  const ranges = [];
  let start = sorted[0];
  let prev = start;
  for (let i = 1; i < sorted.length; i += 1) {
    const current = sorted[i];
    if (current === prev + 1) {
      prev = current;
    } else {
      ranges.push(start === prev ? `${start}` : `${start}-${prev}`);
      start = current;
      prev = current;
    }
  }
  ranges.push(start === prev ? `${start}` : `${start}-${prev}`);
  if (ranges.length <= maxRanges) return ranges.join(",");
  return `${ranges.slice(0, maxRanges).join(",")}\u2026\uFF08\u5171${sorted.length}\u9875\uFF09`;
}
function computeMetrics(markdown) {
  const text = markdown.replace(PAGE_MARK_PATTERN, "");
  const chars = text.length;
  const pageSlices = splitPagesWithNumbers(markdown);
  const pageLengths = pageSlices.map((slice) => slice.text.trim().length);
  const lines = text.split(/\r?\n/).filter((line) => line.trim() !== "");
  const nonSpace = text.replace(/\s/g, "");
  const replacementChars = (text.match(/\uFFFD/g) ?? []).length;
  let controlChars = 0;
  for (const char of text) {
    const code = char.codePointAt(0);
    const isControl = code < 32 && char !== "\n" && char !== "	" && char !== "\r" || code >= 127 && code <= 159;
    if (isControl) controlChars += 1;
  }
  const privateUse = (text.match(/[\uE000-\uF8FF]/g) ?? []).length;
  const questionRun = Math.max(0, ...(text.match(/\?+/g) ?? []).map((run) => run.length));
  const avgCharsPerLine = lines.length === 0 ? 0 : lines.reduce((sum, line) => sum + line.length, 0) / lines.length;
  const singleCharLines = lines.filter((line) => line.trim().length <= 1).length;
  const punctLines = lines.filter((line) => /[。．.！!？?；;:：]$/.test(line.trim())).length;
  const mean = pageLengths.length === 0 ? 0 : pageLengths.reduce((a, b) => a + b, 0) / pageLengths.length;
  const variance = pageLengths.length === 0 ? 0 : pageLengths.reduce((sum, value) => sum + (value - mean) ** 2, 0) / pageLengths.length;
  const cv = mean === 0 ? 0 : Math.sqrt(variance) / mean;
  const emptyPageNumbers = pageSlices.filter((slice) => slice.text.trim().length < 20).map((slice) => slice.page);
  const emptyPages = emptyPageNumbers.length;
  const emptyPageRatio = ratio(emptyPages, pageLengths.length);
  const nonEmptyLengths = pageLengths.filter((length) => length >= 20);
  const pageMedian = median(nonEmptyLengths.length > 0 ? nonEmptyLengths : pageLengths);
  const lastPageRatio = pageMedian === 0 ? 0 : (pageLengths.at(-1) ?? 0) / pageMedian;
  const tableLines = text.split(/\r?\n/).filter((line) => /^\s*\|/.test(line)).length;
  const tables = tableLines > 0 ? text.split(/\r?\n/).reduce((count, line, index, all) => {
    const isRow = /^\s*\|/.test(line);
    const prevRow = index > 0 && /^\s*\|/.test(all[index - 1]);
    return isRow && !prevRow ? count + 1 : count;
  }, 0) : 0;
  const headings = (text.match(/^\s*#{1,6}\s+\S/gm) ?? []).length;
  return {
    chars,
    nonspace_chars: nonSpace.length,
    pages: pageSlices.length,
    head_cjk_ratio: ratio(countCjk(text.slice(0, 2e3).replace(/\s/g, "")), text.slice(0, 2e3).replace(/\s/g, "").length),
    replacement_ratio: ratio(replacementChars, chars),
    control_ratio: ratio(controlChars, chars),
    private_use_ratio: ratio(privateUse, chars),
    cjk_ratio: ratio(countCjk(nonSpace), nonSpace.length),
    question_run_max: questionRun,
    avg_chars_per_line: avgCharsPerLine,
    single_char_line_ratio: ratio(singleCharLines, lines.length),
    line_end_punct_ratio: ratio(punctLines, lines.length),
    page_char_variance: cv,
    empty_pages: emptyPages,
    empty_page_ratio: emptyPageRatio,
    first_empty_page: emptyPageNumbers[0] ?? 0,
    empty_page_numbers: emptyPageNumbers,
    last_page_ratio: lastPageRatio,
    tables,
    headings,
    image_only_hint: emptyPageRatio > 0.2 || pageSlices.length > 0 && chars / pageSlices.length < 100
  };
}
function estimateTokens(text) {
  const cjk = (text.match(CJK_ALL) ?? []).length;
  const rest = Math.max(0, text.length - cjk);
  return Math.round(cjk * 0.6 + rest * 0.25);
}

// src/verdict.ts
var SUSPECT_WEIGHTS = {
  cjk_ratio: 25,
  empty_pages: 30,
  last_page: 15,
  avg_chars_per_line: 20,
  single_char_line: 15
};
var FAST_THRESHOLDS = {
  failed: { replacement_ratio: 5e-3, control_ratio: 0.02 },
  suspect: {
    head_cjk_min: 0.05,
    cjk_ratio_min: 0.25,
    avg_chars_per_line_min: 5,
    single_char_line_ratio_max: 0.3,
    empty_page_ratio_max: 0.2,
    last_page_ratio_min: 0.05,
    last_page_min_chars_per_page: 100
  }
};
var HYBRID_THRESHOLDS = FAST_THRESHOLDS;
var FALLBACK_THRESHOLDS = FAST_THRESHOLDS;
function thresholdsOf(engine) {
  if (engine === "hybrid") return HYBRID_THRESHOLDS;
  if (engine === "fallback") return FALLBACK_THRESHOLDS;
  return FAST_THRESHOLDS;
}
var pct = (value) => (value * 100).toFixed(2).replace(/\.?0+$/, "");
function judge(metrics, engine, judgeEnabled = true, partialRange = false) {
  if (!judgeEnabled) return { verdict: "unknown", score: 0, issues: [] };
  const thresholds = thresholdsOf(engine);
  const issues = [];
  if (metrics.nonspace_chars === 0) {
    return {
      verdict: "suspect",
      score: 10,
      issues: ["\u6CA1\u6709\u4EFB\u4F55\u6587\u672C\uFF08\u53EA\u6709\u7A7A\u767D\uFF09\uFF1A\u7591\u4F3C\u626B\u63CF\u4EF6\u6216\u56FE\u7247\u7248\u6587\u6863\uFF0C\u5F53\u524D\u5F15\u64CE\u6CA1\u6709\u6587\u672C\u5C42"]
    };
  }
  if (metrics.replacement_ratio > thresholds.failed.replacement_ratio) {
    return {
      verdict: "failed",
      score: 0,
      issues: [`replacement_ratio ${pct(metrics.replacement_ratio)}\uFF1A\u63D0\u53D6\u51FA\u5927\u91CF\u66FF\u6362\u5B57\u7B26 U+FFFD\uFF0C\u7F16\u7801\u5DF2\u635F\u574F`]
    };
  }
  if (metrics.control_ratio > thresholds.failed.control_ratio) {
    return {
      verdict: "failed",
      score: 0,
      issues: [`control_ratio ${pct(metrics.control_ratio)}\uFF1A\u63A7\u5236\u5B57\u7B26\u5360\u6BD4\u8FC7\u9AD8\uFF0C\u5185\u5BB9\u4E0D\u53EF\u7528`]
    };
  }
  if (engine === "fallback") return { verdict: "ok", score: 60, issues: [] };
  let score = 100;
  const suspect = thresholds.suspect;
  if (metrics.head_cjk_ratio >= suspect.head_cjk_min && metrics.cjk_ratio < suspect.cjk_ratio_min) {
    score -= SUSPECT_WEIGHTS.cjk_ratio;
    issues.push(`cjk_ratio ${pct(metrics.cjk_ratio)}\uFF1A\u9996\u90E8\u662F\u4E2D\u6587\uFF08${pct(metrics.head_cjk_ratio)}\uFF09\u4F46\u5168\u6587\u4E2D\u6587\u5360\u6BD4\u8FC7\u4F4E\uFF0C\u7591\u4F3C\u7F16\u7801\u9519`);
  }
  if (metrics.avg_chars_per_line < suspect.avg_chars_per_line_min) {
    score -= SUSPECT_WEIGHTS.avg_chars_per_line;
    issues.push(`avg_chars_per_line ${metrics.avg_chars_per_line.toFixed(1)}\uFF1A\u5E73\u5747\u884C\u957F\u8FC7\u77ED\uFF0C\u7591\u4F3C\u7248\u9762\u88AB\u5207\u6210\u788E\u7247`);
  }
  if (metrics.single_char_line_ratio > suspect.single_char_line_ratio_max) {
    score -= SUSPECT_WEIGHTS.single_char_line;
    issues.push(`single_char_line_ratio ${pct(metrics.single_char_line_ratio)}\uFF1A\u5355\u5B57\u7B26\u884C\u8FC7\u591A\uFF0C\u7591\u4F3C\u9010\u5B57\u65AD\u884C`);
  }
  if (!partialRange && metrics.empty_page_ratio > suspect.empty_page_ratio_max) {
    score -= SUSPECT_WEIGHTS.empty_pages;
    issues.push(`empty_pages ${metrics.empty_pages}/${metrics.pages}\uFF1A\u7591\u4F3C\u626B\u63CF\u4EF6\uFF0C\u5F53\u524D\u5F15\u64CE\u6CA1\u6709\u6587\u672C\u5C42`);
  }
  const charsPerPage = metrics.pages === 0 ? 0 : metrics.chars / metrics.pages;
  if (!partialRange && charsPerPage >= suspect.last_page_min_chars_per_page && metrics.last_page_ratio < suspect.last_page_ratio_min) {
    score -= SUSPECT_WEIGHTS.last_page;
    issues.push(`last_page_ratio ${pct(metrics.last_page_ratio)}\uFF1A\u672B\u9875\u51E0\u4E4E\u4E3A\u7A7A\uFF0C\u7591\u4F3C\u622A\u65AD`);
  }
  if (issues.length > 0) return { verdict: "suspect", score: Math.max(0, score), issues };
  return { verdict: "ok", score: 100, issues: [] };
}

// src/tools/extract.ts
var PARAMS_BASE = { separator: PAGE_SEPARATOR };
var INLINE_HARD_CEILING = HOST_RESULT_CEILING;
var RENDER_OUTLINE_MAX_ITEMS = 25;
var RENDER_OUTLINE_MAX_CHARS = 1200;
var schema = {
  type: "object",
  properties: {
    mode: { type: "string" },
    engine: { type: "string" },
    degraded: { type: "boolean" },
    handle: { type: "string" },
    verdict: { type: "string" },
    pages: { type: "number" },
    chars: { type: "number" },
    tokens_est: { type: "number" },
    stats: { type: "object" },
    outline: {
      type: "array",
      items: {
        type: "object",
        properties: {
          page: { type: "number" },
          level: { type: "number" },
          title: { type: "string" }
        },
        required: ["page", "level", "title"]
      }
    },
    empty_pages: { type: "array", items: { type: "number" } },
    issues: { type: "array", items: { type: "string" } },
    suggest: { type: "string" },
    content: { type: "string" }
  },
  required: ["mode", "engine", "degraded", "handle", "verdict", "pages", "chars"]
};
function spillOrInline(bodyChars, inlineLimit) {
  if (inlineLimit === 0) return "spilled";
  return bodyChars <= inlineLimit ? "inline" : "spilled";
}
function formatOutlineLines(outline) {
  const lines = [];
  let chars = 0;
  for (const item of outline.slice(0, RENDER_OUTLINE_MAX_ITEMS)) {
    const indent = "  ".repeat(Math.max(0, Math.min(3, item.level - 1)));
    const line = `${indent}P.${item.page} ${item.title}`;
    if (chars + line.length + 1 > RENDER_OUTLINE_MAX_CHARS) {
      lines.push(`\u2026\uFF08\u5171 ${outline.length} \u6761\u6807\u9898\uFF0C\u5DF2\u7701\u7565\u5176\u4F59\uFF09`);
      break;
    }
    lines.push(line);
    chars += line.length + 1;
  }
  if (outline.length > RENDER_OUTLINE_MAX_ITEMS && !lines.at(-1)?.startsWith("\u2026")) {
    lines.push(`\u2026\uFF08\u5171 ${outline.length} \u6761\u6807\u9898\uFF0C\u4EC5\u5217\u524D ${RENDER_OUTLINE_MAX_ITEMS} \u6761\uFF09`);
  }
  return lines;
}
function toValue(meta, body, inlineLimit, hybridUsable = false) {
  const mode = spillOrInline(meta.bodyChars ?? meta.chars, inlineLimit);
  const value = {
    mode,
    engine: meta.engine,
    degraded: meta.degraded,
    handle: meta.handle,
    verdict: meta.verdict ?? "unknown",
    pages: meta.pages,
    chars: meta.chars
  };
  if (mode === "spilled") {
    value.tokens_est = estimateTokens(body);
    const outline = meta.outline ?? extractOutline(body);
    if (outline.length > 0) value.outline = outline;
  }
  if (meta.stats !== void 0) value.stats = meta.stats;
  if (meta.emptyPageNumbers !== void 0 && meta.emptyPageNumbers.length > 0) {
    value.empty_pages = meta.emptyPageNumbers;
  }
  if (meta.issues !== void 0 && meta.issues.length > 0) value.issues = meta.issues;
  if (value.verdict === "suspect") {
    const noText = (meta.stats?.nonspace_chars ?? 0) === 0;
    const emptyPages = meta.emptyPageNumbers ?? [];
    if (noText && hybridUsable === true) {
      value.suggest = `pdf_extract(path='${meta.sourcePath}', engine='hybrid')  # \u626B\u63CF\u4EF6\uFF1Ahybrid + OCR \u7EA6 25s/\u9875\uFF1B\u4E5F\u53EF\u7528 pdf_render \u6309\u9875\u8F6C\u56FE\u76F4\u63A5\u770B`;
    } else if (noText) {
      value.suggest = `pdf_render(path='${meta.sourcePath}', pages='1-3')  # \u7EAF\u626B\u63CF\u4EF6\uFF1A\u6309\u9875\u8F6C\u56FE\u67E5\u770B`;
    } else if (emptyPages.length > 0 && emptyPages.length < meta.pages) {
      const range = formatPageRanges(emptyPages);
      value.suggest = hybridUsable ? `\u4EC5\u5BF9\u7A7A\u9875\u5B9A\u5411 OCR\uFF1Apdf_extract(path='${meta.sourcePath}', pages='${range}', engine='hybrid')\uFF0C\u6216 pdf_render(path='${meta.sourcePath}', pages='${range}')` : `\u7B2C ${range} \u9875\u65E0\u6587\u672C\u5C42\uFF0C\u53EF\u7528 pdf_render(path='${meta.sourcePath}', pages='${range}') \u6309\u9875\u8F6C\u56FE\uFF0C\u5176\u4F59\u9875\u7528 pdf_read(handle='${meta.handle}')`;
    } else {
      const page = (meta.stats?.first_empty_page ?? 0) > 0 ? meta.stats.first_empty_page : 1;
      value.suggest = `pdf_read(handle='${meta.handle}', page=${page})`;
    }
  }
  if (mode === "inline" && (meta.stats?.nonspace_chars ?? 1) > 0) value.content = body;
  return value;
}
function createExtractTool(deps) {
  return {
    name: "pdf_extract",
    description: "\u8BFB\u53D6 PDF \u5E76\u8FD4\u56DE\u6B63\u6587\u4E0E\u8D28\u91CF\u5224\u5B9A\u3002\u8F6C\u6362\u540E \u2264 inlineLimit\uFF08\u9ED8\u8BA4 6000 \u5B57\u7B26\uFF09\u7684\u6587\u4EF6\u76F4\u63A5\u8FD4\u56DE\u5168\u6587\uFF1B\u66F4\u5927\u7684\u6587\u4EF6\u8FD4\u56DE\u6458\u8981\u3001\u76EE\u5F55\u5927\u7EB2\u4E0E handle\uFF0C\u6B63\u6587\u7528 pdf_search \u68C0\u7D22\u5B9A\u4F4D\u6216 pdf_read \u6309\u9875\u8BFB\u53D6\u3002",
    parameters: {
      type: "object",
      properties: {
        path: { type: "string", description: "PDF \u7EDD\u5BF9\u8DEF\u5F84\u6216\u5DE5\u4F5C\u533A\u76F8\u5BF9\u8DEF\u5F84" },
        pages: { type: "string", description: "\u9875\u8303\u56F4\uFF0C\u5982 1-10\uFF1B\u7701\u7565\u4E3A\u5168\u90E8\u3002\u9875\u7801\u662F\u539F\u6587\u9875\u7801" },
        password: { type: "string", description: "\u52A0\u5BC6 PDF \u7684\u6253\u5F00\u5BC6\u7801\uFF08\u4EC5\u5185\u5B58\u900F\u4F20\u7ED9\u8F6C\u6362\u5F15\u64CE\uFF0C\u7EDD\u4E0D\u843D\u76D8\u6216\u8BB0\u5165\u65E5\u5FD7\uFF09" },
        engine: {
          type: "string",
          enum: ["auto", "fast", "fallback", "hybrid"],
          description: "\u6307\u5B9A\u5F15\u64CE\u3002auto\uFF08\u9ED8\u8BA4\uFF09\u6309 fast \u2192 fallback \u987A\u5E8F\u81EA\u52A8\u9009\uFF1Bhybrid \u6162\uFF088\u201310s/\u9875\uFF0C\u626B\u63CF\u4EF6 + OCR \u7EA6 25s/\u9875\uFF09\u4F46\u80FD\u8BFB\u590D\u6742\u8868\u683C\u4E0E\u626B\u63CF\u4EF6\uFF0C\u9700\u663E\u5F0F\u6307\u5B9A"
        },
        inlineLimit: { type: "number", description: `\u5165\u4E0A\u4E0B\u6587\u5B57\u7B26\u4E0A\u9650\uFF0C\u9ED8\u8BA4\u7528\u914D\u7F6E\u503C\uFF086000\uFF09\uFF0C0 \u8868\u793A\u603B\u662F\u843D\u76D8\uFF1B\u786C\u9876 ${INLINE_HARD_CEILING}` },
        force: { type: "boolean", description: "\u5FFD\u7565\u7F13\u5B58\u91CD\u65B0\u8F6C\u6362", default: false }
      },
      required: ["path"]
    },
    output: {
      schema,
      render(_args, raw) {
        const value = raw;
        const head = [
          `pdf ${value.verdict}`,
          `${value.pages}\u9875`,
          `${value.chars}\u5B57\u7B26`,
          value.tokens_est === void 0 ? null : `~${value.tokens_est} tokens`,
          value.stats === void 0 ? null : `${value.stats.tables ?? 0}\u8868\u683C`,
          value.stats === void 0 ? null : `${value.stats.headings ?? 0}\u6807\u9898`,
          `engine=${value.engine}${value.degraded ? "(\u964D\u7EA7)" : ""}`
        ].filter((part) => part !== null).join(" \xB7 ");
        const lines = [head, `handle=${value.handle}`];
        for (const issue of value.issues ?? []) lines.push(`- ${issue}`);
        if (value.suggest !== void 0) lines.push(`\u4E0B\u4E00\u6B65\uFF1A${value.suggest}`);
        if (value.outline !== void 0 && value.outline.length > 0 && value.content === void 0) {
          lines.push("\u76EE\u5F55\u5927\u7EB2\uFF1A");
          for (const line of formatOutlineLines(value.outline)) lines.push(`  ${line}`);
        }
        if (value.content !== void 0) lines.push("", value.content);
        else if (value.verdict === "suspect" || value.verdict === "failed") {
          if ((value.stats?.nonspace_chars ?? 0) === 0) {
            lines.push("\u672C\u5F15\u64CE\u6CA1\u6709\u63D0\u53D6\u5230\u6587\u672C\uFF0Cpdf_read \u4E5F\u8BFB\u4E0D\u5230\u5185\u5BB9");
          } else {
            lines.push("\u6B63\u6587\u672A\u8FDB\u4E0A\u4E0B\u6587\uFF1A\u7528 pdf_search \u68C0\u7D22\u5B9A\u4F4D\uFF0C\u6216 pdf_read \u6309\u9875\u8BFB\u53D6");
          }
        } else {
          lines.push("\u6B63\u6587\u672A\u8FDB\u4E0A\u4E0B\u6587\uFF1A\u7528 pdf_search \u68C0\u7D22\u5B9A\u4F4D\uFF0C\u6216 pdf_read \u6309\u9875\u8BFB\u53D6");
        }
        return textBlock(lines.join("\n"));
      }
    },
    async execute(rawArgs, exec) {
      const args = rawArgs;
      if (typeof args.path !== "string" || args.path.trim() === "") throw new Error("path \u5FC5\u586B");
      const absPath = resolveInputPath(args.path, deps.resolveWorkingDir?.(exec.agent));
      const info = await stat2(absPath).catch(() => null);
      if (info === null || !info.isFile()) throw new Error(`\u6587\u4EF6\u4E0D\u5B58\u5728\u6216\u4E0D\u662F\u666E\u901A\u6587\u4EF6\uFF1A${absPath}`);
      const params = {
        ...PARAMS_BASE,
        ...typeof args.pages === "string" && args.pages.trim() !== "" ? { pages: args.pages.trim() } : {}
      };
      const password = typeof args.password === "string" && args.password !== "" ? args.password : void 0;
      const requestedInline = asNumber(args.inlineLimit);
      if (requestedInline !== void 0 && requestedInline > INLINE_HARD_CEILING) {
        throw new Error(`inlineLimit \u4E0A\u9650\u662F ${INLINE_HARD_CEILING} \u5B57\u7B26\uFF1A\u8D85\u8FC7\u5B83\u4F1A\u88AB dsh \u7684 tool-result-pruner \u622A\u6210"\u5934+\u5C3E"\u5E76\u4E22\u6B63\u6587`);
      }
      const inlineLimit = requestedInline !== void 0 && requestedInline >= 0 ? requestedInline : deps.config.inlineLimit;
      const cacheDir = expandHome(deps.config.cacheDir);
      const requested = typeof args.engine === "string" ? args.engine.trim() : "auto";
      const explicitEngine = requested === "" || requested === "auto" ? void 0 : requested;
      const expectedSignature = explicitEngine === void 0 ? void 0 : deps.registry.list().find((item) => item.name === explicitEngine)?.cacheSignature;
      const hybridUsable = async () => {
        const probes = await deps.registry.probe(exec.signal);
        return probes.some((probe) => probe.name === "hybrid" && probe.ok);
      };
      const fileSha256 = await sha256File(absPath);
      if (args.force !== true) {
        const hit = await lookupFile(cacheDir, fileSha256, params, explicitEngine, expectedSignature);
        if (hit !== null) return toValue(hit.meta, hit.body, inlineLimit, hit.meta.verdict === "suspect" ? await hybridUsable() : false);
      }
      const engine = explicitEngine === void 0 ? await deps.registry.select(exec.signal) : await deps.registry.selectNamed(explicitEngine, exec.signal);
      const converted = await engine.convert({
        absPath,
        ...params.pages === void 0 ? {} : { pages: params.pages },
        ...password === void 0 ? {} : { password },
        signal: exec.signal
      });
      const metrics = computeMetrics(converted.markdown);
      const judgment = judge(metrics, converted.engine, deps.config.judgeEnabled, params.pages !== void 0);
      const pageNumbers = splitPagesWithNumbers(converted.markdown).map((slice) => slice.page);
      const outline = extractOutline(converted.markdown);
      const engineSignature = engine.cacheSignature ?? "";
      const handle = cacheKey(fileSha256, converted.engine, converted.engineVersion, params, engineSignature);
      const meta = {
        handle,
        engine: converted.engine,
        engineVersion: converted.engineVersion,
        ...engineSignature === "" ? {} : { engineSignature },
        degraded: converted.degraded,
        params,
        pages: metrics.pages,
        chars: metrics.chars,
        pageNumbers,
        bodyChars: converted.markdown.length,
        ...outline.length > 0 ? { outline } : {},
        ...metrics.empty_page_numbers.length > 0 ? { emptyPageNumbers: metrics.empty_page_numbers } : {},
        cachedAt: (/* @__PURE__ */ new Date()).toISOString(),
        fileSha256,
        sourcePath: absPath,
        sourceSize: info.size,
        sourceMtimeMs: info.mtimeMs,
        stats: {
          replacement_ratio: round(metrics.replacement_ratio),
          control_ratio: round(metrics.control_ratio),
          private_use_ratio: round(metrics.private_use_ratio),
          cjk_ratio: round(metrics.cjk_ratio),
          question_run_max: metrics.question_run_max,
          avg_chars_per_line: round(metrics.avg_chars_per_line),
          single_char_line_ratio: round(metrics.single_char_line_ratio),
          line_end_punct_ratio: round(metrics.line_end_punct_ratio),
          page_char_variance: round(metrics.page_char_variance),
          empty_pages: metrics.empty_pages,
          empty_page_ratio: round(metrics.empty_page_ratio),
          head_cjk_ratio: round(metrics.head_cjk_ratio),
          nonspace_chars: metrics.nonspace_chars,
          first_empty_page: metrics.first_empty_page,
          image_only_hint: metrics.image_only_hint ? 1 : 0,
          last_page_ratio: round(metrics.last_page_ratio),
          tables: metrics.tables,
          headings: metrics.headings
        },
        verdict: judgment.verdict,
        ...judgment.issues.length > 0 ? { issues: judgment.issues } : {},
        ...judgment.verdict === "suspect" ? { score: judgment.score } : {}
      };
      await writeEntry(cacheDir, { handle, body: converted.markdown, meta });
      await pruneCache(cacheDir, {
        maxCacheMB: deps.config.maxCacheMB,
        cacheTtlDays: deps.config.cacheTtlDays,
        keepHandle: handle
      }).catch(() => void 0);
      const usable = meta.verdict === "suspect" ? await hybridUsable() : false;
      return toValue(meta, converted.markdown, inlineLimit, usable);
    }
  };
}
function round(value) {
  if (!Number.isFinite(value)) return 0;
  const rounded = Math.round(value * 1e4) / 1e4;
  return Object.is(rounded, -0) ? 0 : rounded;
}

// src/tools/read.ts
var HANDLE_PATTERN = /^[0-9a-f]{12}$/;
var schema2 = {
  type: "object",
  properties: {
    handle: { type: "string" },
    from_page: { type: "number" },
    to_page: { type: "number" },
    pages: { type: "number" },
    chars: { type: "number" },
    truncated: { type: "boolean" },
    next_offset: { type: "number" },
    remaining_from: { type: "number" },
    remaining_to: { type: "number" },
    content: { type: "string" }
  },
  required: ["handle", "from_page", "to_page", "pages", "chars", "truncated", "content"]
};
function sliceAtLineBoundary(text, offset, maxChars) {
  if (offset >= text.length) return { slice: "", truncated: false };
  const hardEnd = Math.min(text.length, offset + maxChars);
  if (hardEnd >= text.length) return { slice: text.slice(offset), truncated: false };
  const raw = text.slice(offset, hardEnd);
  const minCut = Math.max(1, Math.floor(raw.length * 0.5));
  const lastNewline = raw.lastIndexOf("\n");
  const cutLen = lastNewline >= minCut ? lastNewline + 1 : raw.length;
  const slice = raw.slice(0, cutLen);
  return {
    slice,
    truncated: true,
    nextOffset: offset + slice.length
  };
}
function selectPages(slices, request) {
  const available = slices.map((slice) => slice.page);
  const lowest = available[0] ?? 1;
  const highest = available.at(-1) ?? 0;
  const want = (value, label) => {
    const page = Math.trunc(value);
    if (!available.includes(page)) {
      throw new Error(`${label} ${page} \u4E0D\u5728\u5DF2\u63D0\u53D6\u7684\u9875\u8303\u56F4\u5185\uFF08\u53EF\u7528 ${lowest}\u2013${highest}\uFF0C\u5171 ${slices.length} \u9875\uFF09\uFF1B\u7528 pdf_extract \u91CD\u65B0\u63D0\u53D6\u8BE5\u9875`);
    }
    return page;
  };
  let from;
  let to;
  if (request.page !== void 0) {
    from = want(request.page, "page");
    to = from;
  } else {
    from = request.pageStart === void 0 ? lowest : want(request.pageStart, "pageStart");
    to = request.pageEnd === void 0 ? highest : want(request.pageEnd, "pageEnd");
    if (to < from) [from, to] = [to, from];
  }
  const picked = slices.filter((slice) => slice.page >= from && slice.page <= to);
  return { picked, from, to, available };
}
function createReadTool(deps) {
  return {
    name: "pdf_read",
    description: "\u6309 handle \u8BFB\u53D6 pdf_extract \u5DF2\u8F6C\u6362\u6B63\u6587\u7684\u6307\u5B9A\u9875\u6216\u9875\u533A\u95F4\uFF08\u9875\u7801\u662F\u539F\u6587\u9875\u7801\uFF09\u3002\u4E0D\u91CD\u65B0\u8F6C\u6362\uFF1B\u8D85\u51FA maxChars \u65F6\u6309\u884C\u8FB9\u754C\u622A\u65AD\u5E76\u7ED9\u51FA\u7EED\u8BFB offset\u3002",
    isConcurrencySafe: () => true,
    parameters: {
      type: "object",
      properties: {
        handle: { type: "string", description: "pdf_extract \u8FD4\u56DE\u7684 handle" },
        page: { type: "number", description: "\u5355\u9875\u9875\u7801\uFF08\u539F\u6587\u9875\u7801\uFF09" },
        pageStart: { type: "number", description: "\u533A\u95F4\u8D77\u59CB\u9875\uFF08\u539F\u6587\u9875\u7801\uFF09\uFF0C\u914D\u5408 pageEnd \u4F7F\u7528" },
        pageEnd: { type: "number", description: "\u533A\u95F4\u7ED3\u675F\u9875\uFF08\u542B\uFF0C\u539F\u6587\u9875\u7801\uFF09" },
        maxChars: { type: "number", description: `\u8FD4\u56DE\u5B57\u7B26\u4E0A\u9650\uFF0C\u9ED8\u8BA4 ${HOST_RESULT_SAFE_BUDGET}\uFF1B\u786C\u9876 ${HOST_RESULT_CEILING}\uFF08\u8D85\u8FC7\u4F1A\u88AB dsh \u7684 pruner \u88C1\u526A\uFF09` },
        offset: { type: "number", description: "\u4ECE\u6240\u9009\u8303\u56F4\u7684\u7B2C\u51E0\u4E2A\u5B57\u7B26\u5F00\u59CB\u8FD4\u56DE\uFF0C\u9ED8\u8BA4 0\uFF1B\u622A\u65AD\u540E\u7528 next_offset \u7EED\u8BFB" }
      },
      required: ["handle"]
    },
    output: {
      schema: schema2,
      render(_args, raw) {
        const value = raw;
        const range = value.from_page === value.to_page ? `\u7B2C ${value.from_page} \u9875` : `\u7B2C ${value.from_page}\u2013${value.to_page} \u9875`;
        const head = `${value.handle} \xB7 ${range}\uFF08\u5171 ${value.pages} \u9875\uFF0C${value.chars} \u5B57\u7B26\uFF09`;
        let tail = "";
        if (value.truncated) {
          tail = value.next_offset !== void 0 ? `
[\u5DF2\u622A\u65AD\uFF1A\u672C\u9875\u8FD8\u6709\u5185\u5BB9\uFF0C\u7528 offset=${value.next_offset} \u7EED\u8BFB]` : `
[\u5DF2\u622A\u65AD\uFF1A\u53EA\u8FD4\u56DE\u4E86\u533A\u95F4\u5F00\u5934\uFF0C\u7528 offset=${value.chars} \u7EED\u8BFB\u540C\u4E00\u533A\u95F4]`;
        }
        return textBlock(`${head}

${value.content}${tail}`);
      }
    },
    async execute(rawArgs) {
      const args = rawArgs;
      const handle = typeof args.handle === "string" ? args.handle.trim() : "";
      if (handle === "") throw new Error("handle \u5FC5\u586B");
      if (!HANDLE_PATTERN.test(handle)) throw new Error(`handle "${handle}" \u683C\u5F0F\u4E0D\u5BF9\uFF1A\u5E94\u4E3A 12 \u4F4D\u5341\u516D\u8FDB\u5236\uFF08pdf_extract \u8FD4\u56DE\u7684\u503C\uFF09`);
      const requestedMax = asNumber(args.maxChars);
      if (requestedMax !== void 0 && requestedMax > HOST_RESULT_CEILING) {
        throw new Error(`maxChars \u4E0A\u9650\u662F ${HOST_RESULT_CEILING} \u5B57\u7B26\uFF1A\u8D85\u8FC7\u5B83\u4F1A\u88AB dsh \u7684 tool-result-pruner \u622A\u6210"\u5934+\u5C3E"\u5E76\u9759\u9ED8\u8DF3\u8FC7\u4E2D\u6BB5`);
      }
      const cacheDir = expandHome(deps.config.cacheDir);
      const entry = await readEntry(cacheDir, handle);
      if (entry === null) {
        const recent = await recentHandles(cacheDir, 5);
        const hint = recent.length > 0 ? `\u6700\u8FD1\u53EF\u7528\u7684 handle\uFF1A${recent.join(", ")}` : "\u7F13\u5B58\u76EE\u5F55\u91CC\u8FD8\u6CA1\u6709\u4EFB\u4F55\u8F6C\u6362\u7ED3\u679C\uFF0C\u5148\u8C03\u7528 pdf_extract";
        throw new Error(`handle "${handle}" \u4E0D\u5B58\u5728\u3002${hint}`);
      }
      const slices = splitPagesWithNumbers(entry.body);
      const known = entry.meta.pageNumbers;
      const numbered = known !== void 0 && known.length === slices.length ? slices.map((slice2, index) => ({ page: known[index], text: slice2.text })) : slices;
      const maxChars = requestedMax !== void 0 && requestedMax > 0 ? Math.trunc(requestedMax) : Math.min(deps.config.inlineLimit > 0 ? deps.config.inlineLimit : HOST_RESULT_SAFE_BUDGET, HOST_RESULT_SAFE_BUDGET);
      const selection = selectPages(numbered, {
        ...asNumber(args.page) === void 0 ? {} : { page: asNumber(args.page) },
        ...asNumber(args.pageStart) === void 0 ? {} : { pageStart: asNumber(args.pageStart) },
        ...asNumber(args.pageEnd) === void 0 ? {} : { pageEnd: asNumber(args.pageEnd) }
      });
      const joined = selection.picked.map((slice2) => `<!-- PAGE ${slice2.page} -->
${slice2.text.trim()}`).join("\n");
      const offset = Math.max(0, Math.trunc(asNumber(args.offset) ?? 0));
      const { slice, truncated, nextOffset } = sliceAtLineBoundary(joined, offset, maxChars);
      const value = {
        handle,
        from_page: selection.from,
        to_page: selection.to,
        pages: numbered.length,
        chars: slice.length,
        truncated,
        content: slice
      };
      if (truncated && nextOffset !== void 0) {
        value.next_offset = nextOffset;
      }
      return value;
    }
  };
}

// src/tools/search.ts
var HANDLE_PATTERN2 = /^[0-9a-f]{12}$/;
var DEFAULT_MAX_MATCHES = 20;
var MAX_MATCHES_CAP = 50;
var DEFAULT_CONTEXT_CHARS = 80;
var MAX_CONTEXT_CHARS = 200;
var schema3 = {
  type: "object",
  properties: {
    handle: { type: "string" },
    query: { type: "string" },
    regex: { type: "boolean" },
    caseSensitive: { type: "boolean" },
    total_matches: { type: "number" },
    matched_pages: { type: "array", items: { type: "number" } },
    truncated: { type: "boolean" },
    matches: {
      type: "array",
      items: {
        type: "object",
        properties: {
          page: { type: "number" },
          match: { type: "string" },
          snippet: { type: "string" }
        },
        required: ["page", "match", "snippet"]
      }
    }
  },
  required: ["handle", "query", "regex", "caseSensitive", "total_matches", "matched_pages", "truncated", "matches"]
};
function escapeRegExp(literal) {
  return literal.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}
function buildPattern(query, regex, caseSensitive) {
  const source = regex ? query : escapeRegExp(query);
  const flags = caseSensitive ? "g" : "gi";
  try {
    return new RegExp(source, flags);
  } catch (error) {
    throw new Error(`\u6B63\u5219\u8868\u8FBE\u5F0F\u65E0\u6548 "${query}"\uFF1A${error instanceof Error ? error.message : String(error)}`);
  }
}
function cleanSnippet(raw) {
  return raw.replace(/\s+/g, " ").trim();
}
function createSearchTool(deps) {
  return {
    name: "pdf_search",
    description: "\u5728 pdf_extract \u5DF2\u7F13\u5B58\u7684\u6B63\u6587\u4E2D\u68C0\u7D22\u5173\u952E\u8BCD\u6216\u6B63\u5219\u8868\u8FBE\u5F0F\uFF0C\u8FD4\u56DE\u547D\u4E2D\u9875\u7801\u4E0E\u4E0A\u4E0B\u6587\u7247\u6BB5\uFF08\u4E0D\u91CD\u65B0\u8F6C\u6362\u3001\u6BEB\u79D2\u7EA7\uFF09\u3002\u5927\u6587\u4EF6\u5148\u68C0\u7D22\u5B9A\u4F4D\u9875\u7801\uFF0C\u518D\u7528 pdf_read \u7CBE\u8BFB\u3002",
    isConcurrencySafe: () => true,
    parameters: {
      type: "object",
      properties: {
        handle: { type: "string", description: "pdf_extract \u8FD4\u56DE\u7684 12 \u4F4D handle" },
        query: { type: "string", description: "\u68C0\u7D22\u5173\u952E\u8BCD\u6216\u6B63\u5219\u8868\u8FBE\u5F0F" },
        regex: { type: "boolean", description: "\u662F\u5426\u5C06 query \u4F5C\u4E3A\u6B63\u5219\u8868\u8FBE\u5F0F\u89E3\u6790\uFF0C\u9ED8\u8BA4 false" },
        caseSensitive: { type: "boolean", description: "\u662F\u5426\u533A\u5206\u5927\u5C0F\u5199\uFF0C\u9ED8\u8BA4 false" },
        maxMatches: { type: "number", description: `\u6700\u591A\u8FD4\u56DE\u51E0\u6761\u547D\u4E2D\uFF0C\u9ED8\u8BA4 ${DEFAULT_MAX_MATCHES}\uFF0C\u4E0A\u9650 ${MAX_MATCHES_CAP}` },
        contextChars: { type: "number", description: `\u547D\u4E2D\u524D\u540E\u5404\u4FDD\u7559\u591A\u5C11\u5B57\u7B26\u4E0A\u4E0B\u6587\uFF0C\u9ED8\u8BA4 ${DEFAULT_CONTEXT_CHARS}\uFF0C\u4E0A\u9650 ${MAX_CONTEXT_CHARS}` }
      },
      required: ["handle", "query"]
    },
    output: {
      schema: schema3,
      render(_args, raw) {
        const value = raw;
        if (value.total_matches === 0) {
          return textBlock(`${value.handle} \xB7 \u672A\u627E\u5230\u5339\u914D "${value.query}" \u7684\u5185\u5BB9`);
        }
        const pageList = value.matched_pages.map((p) => `P.${p}`).join(", ");
        const lines = [
          `${value.handle} \xB7 \u68C0\u7D22 "${value.query}" \u547D\u4E2D ${value.total_matches} \u5904\uFF08\u9875\u7801\uFF1A${pageList}\uFF09`
        ];
        for (const item of value.matches) {
          lines.push(`- [P.${item.page}] ${item.snippet}`);
        }
        if (value.truncated) {
          lines.push(`[\u7ED3\u679C\u5DF2\u622A\u65AD\uFF1A\u4EC5\u5C55\u793A\u524D ${value.matches.length}/${value.total_matches} \u6761\uFF0C\u53EF\u7528\u66F4\u7CBE\u786E\u7684 query \u6216 pdf_read \u6309\u9875\u67E5\u770B]`);
        }
        return textBlock(lines.join("\n"));
      }
    },
    async execute(rawArgs) {
      const args = rawArgs;
      const handle = typeof args.handle === "string" ? args.handle.trim() : "";
      if (handle === "") throw new Error("handle \u5FC5\u586B");
      if (!HANDLE_PATTERN2.test(handle)) throw new Error(`handle "${handle}" \u683C\u5F0F\u4E0D\u5BF9\uFF1A\u5E94\u4E3A 12 \u4F4D\u5341\u516D\u8FDB\u5236\uFF08pdf_extract \u8FD4\u56DE\u7684\u503C\uFF09`);
      const query = typeof args.query === "string" ? args.query : "";
      if (query.trim() === "") throw new Error("query \u5FC5\u586B\u4E14\u4E0D\u80FD\u4E3A\u7A7A\u767D");
      const regex = args.regex === true;
      const caseSensitive = args.caseSensitive === true;
      const reqMax = asNumber(args.maxMatches);
      const maxMatches = reqMax !== void 0 && reqMax > 0 ? Math.min(MAX_MATCHES_CAP, Math.trunc(reqMax)) : DEFAULT_MAX_MATCHES;
      const reqCtx = asNumber(args.contextChars);
      const contextChars = reqCtx !== void 0 && reqCtx >= 0 ? Math.min(MAX_CONTEXT_CHARS, Math.trunc(reqCtx)) : DEFAULT_CONTEXT_CHARS;
      const pattern = buildPattern(query, regex, caseSensitive);
      const cacheDir = expandHome(deps.config.cacheDir);
      const entry = await readEntry(cacheDir, handle);
      if (entry === null) {
        const recent = await recentHandles(cacheDir, 5);
        const hint = recent.length > 0 ? `\u6700\u8FD1\u53EF\u7528\u7684 handle\uFF1A${recent.join(", ")}` : "\u7F13\u5B58\u76EE\u5F55\u91CC\u8FD8\u6CA1\u6709\u4EFB\u4F55\u8F6C\u6362\u7ED3\u679C\uFF0C\u5148\u8C03\u7528 pdf_extract";
        throw new Error(`handle "${handle}" \u4E0D\u5B58\u5728\u3002${hint}`);
      }
      const slices = splitPagesWithNumbers(entry.body);
      const known = entry.meta.pageNumbers;
      const numbered = known !== void 0 && known.length === slices.length ? slices.map((slice, index) => ({ page: known[index], text: slice.text })) : slices;
      const matches = [];
      const matchedPages = /* @__PURE__ */ new Set();
      let totalMatches = 0;
      let budgetUsed = 200;
      let truncated = false;
      for (const slice of numbered) {
        const text = slice.text;
        pattern.lastIndex = 0;
        for (let hit = pattern.exec(text); hit !== null; hit = pattern.exec(text)) {
          totalMatches += 1;
          matchedPages.add(slice.page);
          if (matches.length < maxMatches && !truncated) {
            const start = Math.max(0, hit.index - contextChars);
            const end = Math.min(text.length, hit.index + hit[0].length + contextChars);
            const prefix = start > 0 ? "\u2026" : "";
            const suffix = end < text.length ? "\u2026" : "";
            const snippet = `${prefix}${cleanSnippet(text.slice(start, end))}${suffix}`;
            const lineCost = snippet.length + 16;
            if (budgetUsed + lineCost > HOST_RESULT_SAFE_BUDGET) {
              truncated = true;
            } else {
              matches.push({ page: slice.page, match: hit[0], snippet });
              budgetUsed += lineCost;
            }
          } else {
            truncated = true;
          }
          if (hit[0].length === 0) pattern.lastIndex += 1;
        }
      }
      return {
        handle,
        query,
        regex,
        caseSensitive,
        total_matches: totalMatches,
        matched_pages: [...matchedPages].sort((a, b) => a - b),
        truncated,
        matches
      };
    }
  };
}

// src/tools/render.ts
import { mkdir as mkdir2, readFile as readFile2, stat as stat3, writeFile as writeFile2 } from "node:fs/promises";
import { join as join2 } from "node:path";

// src/png.ts
import { deflateSync } from "node:zlib";
var PNG_SIGNATURE = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);
var CRC_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let i = 0; i < 256; i += 1) {
    let c = i;
    for (let k = 0; k < 8; k += 1) {
      c = (c & 1) !== 0 ? 3988292384 ^ c >>> 1 : c >>> 1;
    }
    table[i] = c >>> 0;
  }
  return table;
})();
function crc32(bytes) {
  let c = 4294967295;
  for (let i = 0; i < bytes.length; i += 1) {
    c = CRC_TABLE[(c ^ bytes[i]) & 255] ^ c >>> 8;
  }
  return (c ^ 4294967295) >>> 0;
}
function makeChunk(type, data) {
  const typeBytes = Buffer.from(type, "ascii");
  const length = Buffer.alloc(4);
  length.writeUInt32BE(data.length, 0);
  const payload = Buffer.concat([typeBytes, data]);
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(payload), 0);
  return Buffer.concat([length, payload, crc]);
}
function encodeRgbaToPng(width, height, rgba) {
  if (!Number.isInteger(width) || width <= 0 || !Number.isInteger(height) || height <= 0) {
    throw new Error(`\u65E0\u6548\u7684\u56FE\u50CF\u5C3A\u5BF8\uFF1A${width}x${height}`);
  }
  const stride = width * 4;
  const expected = stride * height;
  if (rgba.length < expected) {
    throw new Error(`RGBA \u6570\u636E\u957F\u5EA6\u4E0D\u8DB3\uFF1A\u9700\u8981 ${expected} \u5B57\u8282\uFF0C\u5B9E\u9645 ${rgba.length}`);
  }
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8;
  ihdr[9] = 6;
  ihdr[10] = 0;
  ihdr[11] = 0;
  ihdr[12] = 0;
  const raw = Buffer.alloc((stride + 1) * height);
  for (let y = 0; y < height; y += 1) {
    const rowStart = y * (stride + 1);
    raw[rowStart] = 0;
    raw.set(rgba.subarray(y * stride, (y + 1) * stride), rowStart + 1);
  }
  const compressed = deflateSync(raw, { level: 6 });
  return Buffer.concat([
    PNG_SIGNATURE,
    makeChunk("IHDR", ihdr),
    makeChunk("IDAT", compressed),
    makeChunk("IEND", Buffer.alloc(0))
  ]);
}

// src/tools/render.ts
var HANDLE_PATTERN3 = /^[0-9a-f]{12}$/;
var DEFAULT_SCALE = 1.5;
var MIN_SCALE = 0.5;
var MAX_SCALE = 3;
var MAX_RENDER_PAGES = 5;
var cachedRenderLib = null;
async function defaultRenderLibrary() {
  cachedRenderLib ??= (async () => {
    const module = await import("@hyzyla/pdfium");
    const lib = await module.PDFiumLibrary.init();
    return lib;
  })();
  try {
    return await cachedRenderLib;
  } catch (error) {
    cachedRenderLib = null;
    throw error;
  }
}
var schema4 = {
  type: "object",
  properties: {
    sourcePath: { type: "string" },
    totalPages: { type: "number" },
    scale: { type: "number" },
    rendered: {
      type: "array",
      items: {
        type: "object",
        properties: {
          page: { type: "number" },
          width: { type: "number" },
          height: { type: "number" },
          bytes: { type: "number" },
          path: { type: "string" },
          cached: { type: "boolean" }
        },
        required: ["page", "width", "height", "bytes", "path", "cached"]
      }
    }
  },
  required: ["sourcePath", "totalPages", "scale", "rendered"]
};
function createRenderTool(deps) {
  const libOf = deps.libOf ?? defaultRenderLibrary;
  return {
    name: "pdf_render",
    description: `\u5C06 PDF \u6307\u5B9A\u9875\u6E32\u67D3\u4E3A PNG \u56FE\u7247\u843D\u76D8\u5E76\u8FD4\u56DE\u6587\u4EF6\u8DEF\u5F84\uFF08\u57FA\u4E8E pdfium WASM\uFF0C\u65E0\u9700 docling/OCR\uFF09\u3002\u9002\u5408\u67E5\u770B\u626B\u63CF\u4EF6\u3001\u56FE\u8868\u3001\u516C\u5F0F\u6216\u590D\u6742\u6392\u7248\uFF1B\u5355\u6B21\u6700\u591A ${MAX_RENDER_PAGES} \u9875\u3002`,
    parameters: {
      type: "object",
      properties: {
        handle: { type: "string", description: "pdf_extract \u8FD4\u56DE\u7684 12 \u4F4D handle\uFF08\u4E0E path \u4E8C\u9009\u4E00\uFF09" },
        path: { type: "string", description: "PDF \u7EDD\u5BF9\u8DEF\u5F84\u6216\u5DE5\u4F5C\u533A\u76F8\u5BF9\u8DEF\u5F84\uFF08\u4E0E handle \u4E8C\u9009\u4E00\uFF09" },
        page: { type: "number", description: "\u5355\u9875\u539F\u6587\u9875\u7801\uFF081 \u8D77\uFF09\uFF1B\u4E0E pages \u5747\u7701\u7565\u65F6\u9ED8\u8BA4\u7B2C 1 \u9875" },
        pages: { type: "string", description: `\u9875\u8303\u56F4\uFF0C\u5982 "1-3" \u6216 "2,5"\uFF1B\u5355\u6B21\u6700\u591A ${MAX_RENDER_PAGES} \u9875` },
        scale: { type: "number", description: `\u6E32\u67D3\u7F29\u653E\u500D\u6570\uFF081.0\u224872dpi\uFF0C\u9ED8\u8BA4 ${DEFAULT_SCALE}\uFF0C\u8303\u56F4 ${MIN_SCALE}\u2013${MAX_SCALE}\uFF09` },
        password: { type: "string", description: "\u52A0\u5BC6 PDF \u7684\u6253\u5F00\u5BC6\u7801\uFF08\u4EC5\u5185\u5B58\u900F\u4F20\uFF0C\u7EDD\u4E0D\u843D\u76D8\u6216\u8BB0\u5165\u65E5\u5FD7\uFF09" }
      },
      required: []
    },
    output: {
      schema: schema4,
      render(_args, raw) {
        const value = raw;
        const lines = [
          `pdf render ok \xB7 \u5171 ${value.totalPages} \u9875 \xB7 \u5DF2\u8F93\u51FA ${value.rendered.length} \u9875\uFF08scale=${value.scale}\uFF09`
        ];
        for (const item of value.rendered) {
          const kb = (item.bytes / 1024).toFixed(1);
          lines.push(`- P.${item.page} (${item.width}x${item.height}, ${kb} KB${item.cached ? ", \u7F13\u5B58" : ""}): ${item.path}`);
        }
        return textBlock(lines.join("\n"));
      }
    },
    async execute(rawArgs, exec) {
      const args = rawArgs;
      const cacheDir = expandHome(deps.config.cacheDir);
      const handleInput = typeof args.handle === "string" ? args.handle.trim() : "";
      const pathInput = typeof args.path === "string" ? args.path.trim() : "";
      if (handleInput === "" && pathInput === "") {
        throw new Error("handle \u4E0E path \u5FC5\u987B\u81F3\u5C11\u63D0\u4F9B\u4E00\u4E2A");
      }
      let sourcePath;
      let outputDir;
      if (handleInput !== "") {
        if (!HANDLE_PATTERN3.test(handleInput)) {
          throw new Error(`handle "${handleInput}" \u683C\u5F0F\u4E0D\u5BF9\uFF1A\u5E94\u4E3A 12 \u4F4D\u5341\u516D\u8FDB\u5236`);
        }
        const entry = await readEntry(cacheDir, handleInput);
        if (entry === null) {
          const recent = await recentHandles(cacheDir, 5);
          const hint = recent.length > 0 ? `\u6700\u8FD1\u53EF\u7528\u7684 handle\uFF1A${recent.join(", ")}` : "\u7F13\u5B58\u91CC\u6CA1\u6709\u53EF\u7528\u6761\u76EE\uFF0C\u8BF7\u76F4\u63A5\u4F20 path";
          throw new Error(`handle "${handleInput}" \u4E0D\u5B58\u5728\u3002${hint}`);
        }
        sourcePath = entry.meta.sourcePath;
        outputDir = join2(cacheDir, handleInput, "pages");
      } else {
        sourcePath = resolveInputPath(pathInput, deps.resolveWorkingDir?.(exec.agent));
        const info = await stat3(sourcePath).catch(() => null);
        if (info === null || !info.isFile()) {
          throw new Error(`\u6587\u4EF6\u4E0D\u5B58\u5728\u6216\u4E0D\u662F\u666E\u901A\u6587\u4EF6\uFF1A${sourcePath}`);
        }
        const sha = await sha256File(sourcePath);
        outputDir = join2(cacheDir, "renders", sha.slice(0, HANDLE_LENGTH));
      }
      const rawScale = asNumber(args.scale);
      const scale = rawScale === void 0 ? DEFAULT_SCALE : Math.round(Math.min(MAX_SCALE, Math.max(MIN_SCALE, rawScale)) * 100) / 100;
      const password = typeof args.password === "string" && args.password !== "" ? args.password : void 0;
      const data = await readFile2(sourcePath).catch((error) => {
        throw new Error(`\u8BFB\u53D6 PDF \u5931\u8D25\uFF1A${error instanceof Error ? error.message : String(error)}`);
      });
      const library = await libOf();
      let document;
      try {
        document = await library.loadDocument(data, password);
      } catch (error) {
        const msg = error instanceof Error ? error.message : String(error);
        if (/password|encrypted/i.test(msg)) {
          throw new Error(`PDF \u5DF2\u52A0\u5BC6\u6216\u5BC6\u7801\u4E0D\u6B63\u786E\uFF0C\u8BF7\u4F20\u5165 password \u53C2\u6570\uFF1A${msg}`);
        }
        throw new Error(`\u65E0\u6CD5\u89E3\u6790\u4E3A PDF\uFF1A${msg}`);
      }
      try {
        const totalPages = document.getPageCount();
        if (totalPages === 0) throw new Error("PDF \u91CC\u6CA1\u6709\u4EFB\u4F55\u9875\u9762");
        let targetPages;
        const singlePage = asNumber(args.page);
        const pagesStr = typeof args.pages === "string" ? args.pages.trim() : "";
        if (singlePage !== void 0) {
          const p = Math.trunc(singlePage);
          if (p < 1 || p > totalPages) {
            throw new Error(`page ${p} \u8D85\u51FA\u8303\u56F4\uFF08\u672C\u6587\u6863\u5171 ${totalPages} \u9875\uFF09`);
          }
          targetPages = [p];
        } else if (pagesStr !== "") {
          targetPages = [...parsePageRange(pagesStr, totalPages)].sort((a, b) => a - b);
          if (targetPages.length === 0) {
            throw new Error(`\u9875\u8303\u56F4 "${pagesStr}" \u6CA1\u6709\u547D\u4E2D\u4EFB\u4F55\u9875\uFF08\u672C\u6587\u6863\u5171 ${totalPages} \u9875\uFF09`);
          }
        } else {
          targetPages = [1];
        }
        if (targetPages.length > MAX_RENDER_PAGES) {
          throw new Error(`\u5355\u6B21\u6700\u591A\u6E32\u67D3 ${MAX_RENDER_PAGES} \u9875\uFF08\u5F53\u524D\u8BF7\u6C42 ${targetPages.length} \u9875\uFF09\uFF1B\u8BF7\u5206\u6279\u6307\u5B9A pages`);
        }
        await mkdir2(outputDir, { recursive: true });
        const scaleTag = String(scale).replace(".", "_");
        const rendered = [];
        for (const pageNo of targetPages) {
          if (exec.signal.aborted) throw new Error("\u6E32\u67D3\u88AB\u53D6\u6D88");
          const outPath = join2(outputDir, `page-${pageNo}-s${scaleTag}.png`);
          const existing = await stat3(outPath).catch(() => null);
          if (existing !== null && existing.isFile() && existing.size > 24) {
            const header = await readFile2(outPath).then((buf) => buf.subarray(0, 24)).catch(() => null);
            const width = header !== null && header.length >= 24 ? header.readUInt32BE(16) : 0;
            const height = header !== null && header.length >= 24 ? header.readUInt32BE(20) : 0;
            rendered.push({ page: pageNo, width, height, bytes: existing.size, path: outPath, cached: true });
            continue;
          }
          const pageHandle = document.getPage(pageNo - 1);
          try {
            const bitmap = await pageHandle.render({ scale, colorSpace: "RGBA" });
            const png = encodeRgbaToPng(bitmap.width, bitmap.height, bitmap.data);
            await writeFile2(outPath, png);
            rendered.push({
              page: pageNo,
              width: bitmap.width,
              height: bitmap.height,
              bytes: png.length,
              path: outPath,
              cached: false
            });
          } finally {
            pageHandle.close?.();
          }
        }
        return {
          sourcePath,
          totalPages,
          scale,
          rendered
        };
      } finally {
        document.destroy();
      }
    }
  };
}

// src/config.ts
var CONFIG_DEFAULTS = {
  enabled: true,
  inlineLimit: 6e3,
  cacheDir: "~/.dsh/pdf-cache",
  judgeEnabled: true,
  javaBinary: "java",
  maxCacheMB: 200,
  cacheTtlDays: 30
};
var ConfigError = class extends Error {
  constructor(message) {
    super(message);
    this.name = "ConfigError";
  }
};
function asBoolean(value, key, fallback) {
  if (value === void 0) return fallback;
  if (typeof value !== "boolean") throw new ConfigError(`config.${key} \u5FC5\u987B\u662F\u5E03\u5C14\u503C`);
  return value;
}
function asString(value, key, fallback) {
  if (value === void 0) return fallback;
  if (typeof value !== "string" || value.trim() === "") throw new ConfigError(`config.${key} \u5FC5\u987B\u662F\u975E\u7A7A\u5B57\u7B26\u4E32`);
  return value;
}
function asNonNegativeNumber(value, key, fallback) {
  if (value === void 0) return fallback;
  if (typeof value !== "number" || !Number.isFinite(value) || value < 0) {
    throw new ConfigError(`config.${key} \u5FC5\u987B\u662F\u975E\u8D1F\u6570\u5B57`);
  }
  return value;
}
function resolveConfig(raw, warn = (msg) => console.warn(msg)) {
  if (raw === void 0 || raw === null) return { ...CONFIG_DEFAULTS };
  if (typeof raw !== "object" || Array.isArray(raw)) throw new ConfigError("config \u5FC5\u987B\u662F\u5BF9\u8C61");
  const input = raw;
  const inlineLimit = asNonNegativeNumber(input.inlineLimit, "inlineLimit", CONFIG_DEFAULTS.inlineLimit);
  if (inlineLimit > HOST_RESULT_CEILING) {
    throw new ConfigError(`config.inlineLimit \u4E0A\u9650\u662F ${HOST_RESULT_CEILING} \u5B57\u7B26\uFF1A\u8D85\u8FC7\u5B83\u4F1A\u88AB dsh \u7684 tool-result-pruner \u622A\u6210"\u5934+\u5C3E"\u5E76\u9759\u9ED8\u4E22\u6B63\u6587`);
  }
  const known = ["enabled", "inlineLimit", "cacheDir", "judgeEnabled", "javaBinary", "maxCacheMB", "cacheTtlDays"];
  const unknown = Object.keys(input).filter((key) => !known.includes(key));
  if (unknown.length > 0) {
    warn(`[pdf-reader] \u5FFD\u7565\u672A\u77E5\u914D\u7F6E\u9879\uFF1A${unknown.join(", ")}\uFF08\u53EF\u7528\uFF1A${known.join(", ")}\uFF09`);
  }
  return {
    enabled: asBoolean(input.enabled, "enabled", CONFIG_DEFAULTS.enabled),
    inlineLimit,
    cacheDir: asString(input.cacheDir, "cacheDir", CONFIG_DEFAULTS.cacheDir),
    judgeEnabled: asBoolean(input.judgeEnabled, "judgeEnabled", CONFIG_DEFAULTS.judgeEnabled),
    javaBinary: asString(input.javaBinary, "javaBinary", CONFIG_DEFAULTS.javaBinary),
    maxCacheMB: asNonNegativeNumber(input.maxCacheMB, "maxCacheMB", CONFIG_DEFAULTS.maxCacheMB),
    cacheTtlDays: asNonNegativeNumber(input.cacheTtlDays, "cacheTtlDays", CONFIG_DEFAULTS.cacheTtlDays)
  };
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

// src/host/working-directory.ts
function createWorkingDirectoryResolver(ctx) {
  return (agent) => {
    if (ctx === void 0 || agent === null || agent === void 0 || typeof agent !== "object") return void 0;
    const session = agent.session;
    if (session === null || session === void 0 || typeof session !== "object") return void 0;
    try {
      const wd = ctx.get?.("workingDirectory");
      if (wd === null || wd === void 0 || typeof wd.get !== "function") return void 0;
      const dir = wd.get(session);
      return typeof dir === "string" && dir.trim() !== "" ? dir : void 0;
    } catch {
      return void 0;
    }
  };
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
function resetRootFallbackWarning() {
  rootFallbackWarned = false;
}
function getRootSlot(root) {
  let slot = rootRegistry.get(root);
  if (slot === void 0) {
    slot = /* @__PURE__ */ new Map();
    rootRegistry.set(root, slot);
  }
  return slot;
}
function provideShared(ctx, key, value) {
  let disposeProvide;
  if (typeof ctx.provide === "function") {
    const result = ctx.provide(key, value);
    if (typeof result === "function") disposeProvide = result;
  }
  const root = resolveHostRoot(ctx);
  const slot = getRootSlot(root);
  slot.set(key, value);
  return () => {
    if (slot.get(key) === value) slot.delete(key);
    try {
      disposeProvide?.();
    } catch {
    }
  };
}

// src/plugin.ts
var name = "dsh-plugin-pdf-reader";
var inject = ["tools"];
function apply(ctx, config) {
  const logger = resolveLogger(ctx, "pdf-reader");
  const warn = (message) => {
    if (logger !== void 0) logger.warn(message);
    else console.warn(message);
  };
  const cfg = resolveConfig(config, warn);
  if (!cfg.enabled) return;
  const registry = createEngineRegistry();
  const runner = createProcessRunner(ctx);
  const resolveWorkingDir = createWorkingDirectoryResolver(ctx);
  const bag = new DisposerBag();
  bag.add(provideShared(ctx, "pdfEngines", registry));
  const tools = [
    createPingTool({
      runner,
      registry,
      javaBinary: cfg.javaBinary,
      cacheDir: cfg.cacheDir,
      maxCacheMB: cfg.maxCacheMB
    }),
    createExtractTool({ registry, config: cfg, resolveWorkingDir }),
    createReadTool({ config: cfg }),
    createSearchTool({ config: cfg }),
    createRenderTool({ config: cfg, resolveWorkingDir })
  ];
  for (const tool of tools) {
    registerHostTool(ctx, tool, {
      label: "pdf-reader",
      track: (dispose) => bag.add(dispose),
      warn
    });
  }
  bag.bindToHost(ctx, "pdf-reader: runtime");
  logger?.info(`\u5DE5\u5177\u5C42\u5DF2\u88C5\u8F7D\uFF085 \u5DE5\u5177\uFF1BinlineLimit=${cfg.inlineLimit}, maxCacheMB=${cfg.maxCacheMB}, cacheTtlDays=${cfg.cacheTtlDays}\uFF09`);
}
export {
  CONFIG_DEFAULTS,
  ENGINE_PRIORITY,
  EngineError,
  FALLBACK_THRESHOLDS,
  FAST_THRESHOLDS,
  HOST_RESULT_CEILING,
  HOST_RESULT_SAFE_BUDGET,
  HOST_ROOT_SYMBOL,
  HYBRID_THRESHOLDS,
  INLINE_HARD_CEILING,
  MAX_RENDER_PAGES,
  SUSPECT_WEIGHTS,
  apply,
  cacheKey,
  cacheSize,
  computeMetrics,
  createEngineRegistry,
  createExtractTool,
  createPingTool,
  createProcessRunner,
  createReadTool,
  createRenderTool,
  createSearchTool,
  createWorkingDirectoryResolver,
  detectJava,
  encodeRgbaToPng,
  estimateTokens,
  expandHome,
  extractOutline,
  formatPageRanges,
  inject,
  judge,
  lookupFile,
  name,
  onHostDispose,
  pageMarker,
  paramsSignature,
  parseJavaVersion,
  parsePageRange,
  provideShared,
  pruneCache,
  readEntry,
  recentHandles,
  registerHostTool,
  resetRootFallbackWarning,
  resolveConfig,
  resolveHostRoot,
  resolveHostTools,
  resolveLogger,
  runProcess,
  sanitizeLosslessJson,
  sha256File,
  sliceAtLineBoundary,
  splitPages,
  splitPagesWithNumbers,
  thresholdsOf,
  writeEntry
};

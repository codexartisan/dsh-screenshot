#!/usr/bin/env node
import http from "node:http";
import { spawn } from "node:child_process";
import { readFileSync, unlinkSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = dirname(fileURLToPath(import.meta.url));
const SELECTOR = join(__dirname, "selector.ps1");
// Must match codexpp.json: before.mjs refuses to reuse a helper with a
// different version, so on-disk updates always replace stale processes.
const HOST_VERSION = JSON.parse(readFileSync(join(__dirname, "..", "codexpp.json"), "utf8")).version;
const HOST = "127.0.0.1";
const PORT = Number(process.env.CODEXPP_SCREENSHOT_PORT || 39876);
// 原生选区可能被用户晾着不管（selector.ps1 的看门狗只覆盖 hide 模式）。给每个排队
// 任务一个上限：比那个 120 s 看门狗稍长，超时即放弃本次请求并重置 worker，否则
// DSH 客户端的 busy 状态会永久挂着，插件之后每次都只会提示“截图进行中”。
const CAPTURE_TIMEOUT_MS = 125000;

let worker = null;
let workerReady = false;
let workerStarting = null;
let workerStdout = "";
let seq = 0;
let active = false;
const pending = new Map();
const queue = [];

function log(...args) {
  console.log("[codexpp-screenshot-host]", ...args);
}

function startWorker() {
  if (worker && workerReady) return Promise.resolve();
  if (workerStarting) return workerStarting;
  workerStarting = new Promise((resolve, reject) => {
    const ps = spawn("powershell.exe", [
      "-NoProfile", "-ExecutionPolicy", "Bypass", "-STA", "-File", SELECTOR
    ], { windowsHide: true });
    worker = ps;
    workerStdout = "";
    let ready = false;
    const timer = setTimeout(() => {
      if (ready) return;
      ready = true;
      workerReady = false;
      workerStarting = null;
      try { ps.kill(); } catch {}
      reject(new Error("selector worker startup timeout"));
    }, 15000);
    ps.stdout.setEncoding("utf8");
    ps.stdout.on("data", (chunk) => {
      workerStdout += chunk;
      let nl;
      while ((nl = workerStdout.indexOf("\n")) >= 0) {
        const line = workerStdout.slice(0, nl).replace(/\r$/, "");
        workerStdout = workerStdout.slice(nl + 1);
        if (line === "READY") {
          if (!ready) {
            ready = true;
            clearTimeout(timer);
            workerReady = true;
            workerStarting = null;
            log("selector worker ready");
            resolve();
          }
          continue;
        }
        if (line.startsWith("RESULT\t")) {
          const parts = line.split("\t");
          if (parts.length < 3) continue;
          const entry = pending.get(parts[1]);
          if (!entry) continue;
          pending.delete(parts[1]);
          if (entry.timer) clearTimeout(entry.timer);
          active = false;
          try {
            entry.resolve(JSON.parse(parts.slice(2).join("\t")));
          } catch (e) {
            entry.reject(e);
          }
          runNext();
        }
      }
    });
    ps.stderr.on("data", (chunk) => {
      const text = String(chunk).trim();
      if (text) console.error("[codexpp-screenshot-host] worker:", text);
    });
    ps.on("error", (err) => {
      if (worker !== ps) return;
      clearTimeout(timer);
      worker = null;
      workerReady = false;
      workerStarting = null;
      if (!ready) reject(err);
      rejectPending(err);
    });
    ps.on("close", (code) => {
      if (worker !== ps) return;
      clearTimeout(timer);
      const wasReady = ready;
      worker = null;
      workerReady = false;
      workerStarting = null;
      const err = new Error(`selector worker exited ${code}`);
      if (!wasReady) reject(err);
      rejectPending(err);
      if (queue.length) {
        setTimeout(() => runNext(), 150);
      } else {
        // worker 意外退出后马上重新预热。否则下一次截图要先付 ~2 s 的 PowerShell +
        // Add-Type 启动时间：那段时间屏幕上还没有遮罩，用户的第一次按下会直接落到
        // Harness 窗口上（把它激活/高亮），框选完全开始不了。
        setTimeout(() => { startWorker().catch(() => {}); }, 150);
      }
    });
  });
  return workerStarting;
}

function rejectPending(err) {
  for (const entry of pending.values()) {
    if (entry.timer) clearTimeout(entry.timer);
    entry.reject(err);
  }
  pending.clear();
  active = false;
}

// 放弃一次超时/异常的截屏时重置 worker：ps1 可能仍停在遮罩上 busy=$true，
// 留着它下一个请求也会被 Start-Capture 直接 return，整条链就死在这里。
function restartWorker() {
  const ps = worker;
  worker = null;
  workerReady = false;
  workerStarting = null;
  workerStdout = "";
  if (!ps) return;
  try { ps.stdin.write("quit\n"); } catch {}
  try { ps.kill(); } catch {}
  // 重置后立刻预热，下一次截图不再付冷启动时间
  setTimeout(() => { startWorker().catch(() => {}); }, 150);
}

function runNext() {
  if (active || !queue.length) return;
  if (!worker || !workerReady) {
    startWorker().then(runNext).catch((err) => {
      const job = queue.shift();
      if (job) job.reject(err);
    });
    return;
  }
  active = true;
  const job = queue.shift();
  const id = `capture-${Date.now()}-${++seq}`;
  pending.set(id, job);
  job.timer = setTimeout(() => {
    if (!pending.has(id)) return;
    pending.delete(id);
    active = false;
    log(`capture ${id} timed out; resetting selector worker`);
    restartWorker();
    job.reject(new Error("截屏超时：原生选区未被确认，截图服务已重置"));
    runNext();
  }, CAPTURE_TIMEOUT_MS);
  try {
    worker.stdin.write(`capture ${id}${job.hide ? " hide" : ""}\n`);
  } catch (e) {
    pending.delete(id);
    if (job.timer) clearTimeout(job.timer);
    active = false;
    job.reject(e);
    runNext();
  }
}

function capture(hide) {
  return new Promise((resolve, reject) => {
    queue.push({ resolve, reject, hide: hide === true, timer: null });
    runNext();
  });
}

function readPngSize(buf) {
  if (buf.length >= 24 && buf.toString("ascii", 1, 4) === "PNG") {
    return { width: buf.readUInt32BE(16), height: buf.readUInt32BE(20) };
  }
  return {};
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks = [];
    req.on("data", (chunk) => {
      size += chunk.length;
      if (size > 2 * 1024 * 1024) {
        reject(new Error("request body too large"));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")));
    req.on("error", reject);
  });
}

const server = http.createServer(async (req, res) => {
  res.setHeader("Access-Control-Allow-Origin", "*");
  res.setHeader("Access-Control-Allow-Headers", "Content-Type");
  res.setHeader("Access-Control-Allow-Methods", "GET, POST, OPTIONS");
  if (req.method === "OPTIONS") {
    res.statusCode = 204;
    res.end();
    return;
  }
  if (req.method === "GET" && req.url === "/health") {
    res.setHeader("Content-Type", "application/json");
    res.end(JSON.stringify({ ok: true, version: HOST_VERSION, workerReady, port: PORT, pid: process.pid }));
    return;
  }
  if (req.method !== "POST" || req.url !== "/capture") {
    res.statusCode = 404;
    res.end("not found");
    return;
  }
  try {
    const body = await readBody(req);
    let hide = false;
    try {
      hide = JSON.parse(body || "{}").hide === true;
    } catch {}
    const result = await capture(hide);
    if (!result || result.action === "cancel" || !result.path) {
      res.setHeader("Content-Type", "application/json");
      res.end(JSON.stringify({ ok: false, cancelled: true }));
      return;
    }
    const buf = readFileSync(result.path);
    try { unlinkSync(result.path); } catch {}
    const size = readPngSize(buf);
    res.setHeader("Content-Type", "application/json");
    res.end(JSON.stringify({
      ok: true,
      mimeType: "image/png",
      base64: buf.toString("base64"),
      width: size.width || 0,
      height: size.height || 0
    }));
  } catch (e) {
    res.statusCode = 500;
    res.setHeader("Content-Type", "application/json");
    res.end(JSON.stringify({ ok: false, error: String(e?.message || e) }));
  }
});

server.on("error", (err) => {
  console.error("[codexpp-screenshot-host]", err);
  process.exitCode = 1;
});

process.on("exit", () => {
  if (worker) {
    try { worker.stdin.write("quit\n"); } catch {}
    try { worker.kill(); } catch {}
  }
});

server.listen(PORT, HOST, () => {
  log(`listening on http://${HOST}:${PORT}`);
  startWorker().catch((err) => log("warmup failed:", err.message));
});

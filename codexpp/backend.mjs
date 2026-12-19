// Codex++ 常驻后台（dsh-screenshot）。
//
// 页面拿不到本机进程，所以由这里拉起 helper/selector.ps1（与 DSH 版同一个原生
// 选区实现），沿用它的既有协议：
//   stdout: "READY"            —— worker 就绪
//           "RESULT\t<id>\t{…}" —— { action: "confirm"|"cancel", path?: "<%TEMP% 下的 PNG>" }
//   stdin:  "capture <id> [hide]" / "quit"
//
// 裁切图仍由 selector.ps1 写在 %TEMP%（wb-shot-crop-*.png）：本模块读成 base64
// 后立刻删除，既不进插件目录，也不长期留在磁盘上。

import { spawn } from "node:child_process";
import { readFile, unlink } from "node:fs/promises";
import { randomUUID } from "node:crypto";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const SELECTOR = fileURLToPath(new URL("../helper/selector.ps1", import.meta.url));
const CHUNK = 384 * 1024;          // 单次 backend 调用的载荷上限
const MAX_CHUNKS = 24;             // 与页面侧校验保持一致
const MAX_ENCODED = CHUNK * MAX_CHUNKS;
const IDLE_MS = 600_000;           // 空转这么久才放掉 worker；默认全程常驻，避免每次点击都冷启动
const READY_TIMEOUT_MS = 20_000;   // 冷启动（PowerShell + Add-Type）留足余量
const GUARD_MS = 120_000;          // 遮罩晾太久：与 selector.ps1 的看门狗同量级

function powershellPath() {
  return join(process.env.SystemRoot || "C:\\Windows", "System32", "WindowsPowerShell", "v1.0", "powershell.exe");
}

export default () => {
  let child = null;
  let readyPromise = null;
  let stdoutBuffer = "";
  let idleTimer = null;
  let current = null;

  function clearIdle() {
    if (idleTimer) {
      clearTimeout(idleTimer);
      idleTimer = null;
    }
  }

  function scheduleIdle() {
    clearIdle();
    if (!child) return;
    idleTimer = setTimeout(() => {
      if (current && current.state === "pending") return;
      stopWorker();
    }, IDLE_MS);
    idleTimer.unref?.();
  }

  function stopWorker() {
    clearIdle();
    const worker = child;
    child = null;
    readyPromise = null;
    stdoutBuffer = "";
    if (!worker) return;
    try { worker.stdin.write("quit\n"); } catch { /* 已经关掉 */ }
    try { worker.kill(); } catch { /* 已经退出 */ }
  }

  function settle(job) {
    if (job.timer) {
      clearTimeout(job.timer);
      job.timer = null;
    }
    job.expires = Date.now() + GUARD_MS;
    scheduleIdle();
  }

  async function finish(job, message) {
    const action = String(message?.action || "");
    if (job.released || action === "cancel") {
      job.state = "cancelled";
      settle(job);
      return;
    }
    const path = typeof message?.path === "string" ? message.path : "";
    if (action !== "confirm" || !path) {
      job.state = "error";
      job.error = "helper";
      settle(job);
      return;
    }
    try {
      const buffer = await readFile(path);
      // 读后即删：%TEMP% 里不留下这次截图的任何副本。
      await unlink(path).catch(() => {});
      const data = buffer.toString("base64");
      if (!data || data.length > MAX_ENCODED) {
        job.state = "error";
        job.error = "desktop";
      } else {
        job.state = "ready";
        job.data = data;
        job.mime = "image/png";
      }
    } catch {
      job.state = "error";
      job.error = "helper";
    }
    settle(job);
  }

  function handleLine(line) {
    if (line === "READY") {
      const settleReady = readyPromise;
      readyPromise = null;
      if (settleReady) settleReady.resolve();
      scheduleIdle();
      return;
    }
    if (!line.startsWith("RESULT\t")) return;
    const parts = line.split("\t");
    if (parts.length < 3) return;
    const job = current;
    if (!job || job.token !== parts[1]) return;
    let message;
    try {
      message = JSON.parse(parts.slice(2).join("\t"));
    } catch {
      message = null;
    }
    void finish(job, message);
  }

  function ensureWorker() {
    if (child && readyPromise === null) return Promise.resolve();
    if (readyPromise) return readyPromise.promise;
    const resolveHolder = {};
    const promise = new Promise((resolve, reject) => {
      const worker = spawn(powershellPath(), [
        "-NoProfile", "-ExecutionPolicy", "Bypass", "-STA", "-File", SELECTOR,
      ], { windowsHide: true });
      child = worker;
      stdoutBuffer = "";
      const timer = setTimeout(() => {
        const holder = readyPromise;
        stopWorker();
        reject(new Error("helper"));
        if (holder) holder.reject = null;
      }, READY_TIMEOUT_MS);
      timer.unref?.();
      resolveHolder.resolve = () => {
        clearTimeout(timer);
        resolve();
      };
      resolveHolder.reject = (error) => {
        clearTimeout(timer);
        reject(error);
      };
      worker.stdout.setEncoding("utf8");
      worker.stdout.on("data", (chunk) => {
        stdoutBuffer += chunk;
        let index;
        while ((index = stdoutBuffer.indexOf("\n")) >= 0) {
          const line = stdoutBuffer.slice(0, index).replace(/\r$/, "");
          stdoutBuffer = stdoutBuffer.slice(index + 1);
          handleLine(line);
        }
      });
      // 子进程的 stderr 只丢弃：里面是 PowerShell 的噪声，不往 Codex 页面抛。
      worker.stderr.on("data", () => {});
      worker.on("error", () => {
        const holder = readyPromise;
        stopWorker();
        reject(new Error("helper"));
        if (holder && holder.reject) holder.reject = null;
      });
      worker.on("exit", () => {
        clearTimeout(timer);
        if (child !== worker) return;
        const holder = readyPromise;
        child = null;
        readyPromise = null;
        stdoutBuffer = "";
        // worker 还没就绪就退出：让等待 ensureWorker 的调用方立刻失败，别挂到超时。
        if (holder && typeof holder.reject === "function") holder.reject(new Error("helper"));
        if (current && current.state === "pending") {
          current.state = "error";
          current.error = "helper";
          settle(current);
        }
      });
    });
    readyPromise = { promise, resolve: resolveHolder.resolve, reject: resolveHolder.reject };
    return promise;
  }

  // 后台进程退出时别把遮罩留在屏幕上。
  process.on("exit", stopWorker);

  // 工厂一被调用就把 worker 拉起来：页面在拓展装载 / 打开菜单时会先调 warmup，
  // 用户真正点“截取屏幕”时 worker 早已 READY，遮罩不用再等一次冷启动。
  void ensureWorker().catch(() => {});

  return {
    // 显式预热：已就绪时立即返回，冷启动时最多等 READY_TIMEOUT_MS。
    async warmup() {
      if (process.platform !== "win32") return { error: "unsupported" };
      try {
        await ensureWorker();
      } catch {
        return { error: "helper" };
      }
      return { ok: true };
    },

    async startCapture(params) {
      if (process.platform !== "win32") return { error: "unsupported" };
      if (current && current.state === "pending") return { error: "busy" };
      const job = { token: randomUUID(), state: "pending", error: null, expires: 0 };
      current = job;
      try {
        await ensureWorker();
      } catch {
        current = null;
        return { error: "helper" };
      }
      if (current !== job) return { error: "helper" };
      clearIdle();
      job.timer = setTimeout(() => {
        if (job.state !== "pending") return;
        // 遮罩晾太久：放掉 worker，selector.ps1 随之退出并撤掉遮罩。
        job.state = "error";
        job.error = "expired";
        stopWorker();
        settle(job);
      }, GUARD_MS);
      job.timer.unref?.();
      try {
        child.stdin.write("capture " + job.token + (params?.hide === true ? " hide" : "") + "\n");
      } catch {
        current = null;
        stopWorker();
        return { error: "helper" };
      }
      return { token: job.token };
    },

    captureStatus({ token } = {}) {
      if (!current || current.token !== token || current.released) return { error: "expired" };
      if (current.state === "ready") {
        return {
          state: "ready",
          mime: current.mime,
          chunks: Math.ceil(current.data.length / CHUNK),
        };
      }
      return { state: current.state, error: current.error };
    },

    captureChunk({ token, index } = {}) {
      if (!current || current.token !== token || current.state !== "ready") return { error: "expired" };
      if (!Number.isSafeInteger(index) || index < 0 || index >= MAX_CHUNKS) return { error: "expired" };
      if (index * CHUNK >= current.data.length) return { error: "expired" };
      return { data: current.data.slice(index * CHUNK, (index + 1) * CHUNK) };
    },

    releaseCapture({ token } = {}) {
      if (current && current.token === token) {
        current.data = undefined;
        current.released = true;
        if (current.state !== "pending") current = null;
      }
      scheduleIdle();
      return true;
    },
  };
};

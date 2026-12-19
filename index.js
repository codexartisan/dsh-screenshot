// @local/dsh-screenshot — host side.
// Ported from the Codex++ plugin "screenshot" v1.1.0: the original helper
// (helper/host.mjs + helper/selector.ps1) is kept byte-identical; this file
// replaces the original launch/before.mjs + launch/after.mjs lifecycle and
// exposes the helper through DSH's authenticated webServer instead of the
// Codex++ bridge.

import http from 'node:http';
import { spawn } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

export const inject = ['webServer'];

const HERE = dirname(fileURLToPath(import.meta.url));
const BUNDLE_VERSION = JSON.parse(readFileSync(join(HERE, 'codexpp.json'), 'utf8')).version;
const HELPER_SCRIPT = join(HERE, 'helper', 'host.mjs');
const HOST = '127.0.0.1';
const PORT = Number(process.env.DSH_SCREENSHOT_PORT || process.env.CODEXPP_SCREENSHOT_PORT || 39876);
const READY_TIMEOUT_MS = 15000;
// helper 自己会在 125 s 放弃未被确认的原生选区（helper/host.mjs），这里留 25 s 余量：
// 让 helper 的错误先返回，而不是让浏览器请求一直挂着。
const HELPER_REQUEST_TIMEOUT_MS = 150000;

let spawned = null; // ChildProcess we started ourselves (only this one is ours to kill)
let captureInFlight = false; // 原生截屏一次只服务一个人：连点不再往 helper 队列里堆请求

// ---------------------------------------------------------------- http utils

function helperHealth() {
  return new Promise((resolve) => {
    const req = http.get({ host: HOST, port: PORT, path: '/health', timeout: 800 }, (res) => {
      let body = '';
      res.on('data', (chunk) => { body += chunk; });
      res.on('end', () => {
        try { resolve(JSON.parse(body)); } catch { resolve(null); }
      });
    });
    req.on('timeout', () => { req.destroy(); resolve(null); });
    req.on('error', () => resolve(null));
  });
}

function waitForReady(timeoutMs = READY_TIMEOUT_MS) {
  const started = Date.now();
  return new Promise((resolve) => {
    const tick = async () => {
      const health = await helperHealth();
      // 只有版本一致的健康 helper 才算就绪：刚被 taskkill 的旧 helper 可能还占着端口，
      // 接受它的 health 会把请求转给一个即将消失的进程。
      if (health?.ok && health.version === BUNDLE_VERSION) return resolve(health);
      if (Date.now() - started >= timeoutMs) return resolve(null);
      setTimeout(tick, 250);
    };
    tick();
  });
}

function forward(path, method, body) {
  return new Promise((resolve, reject) => {
    const data = body == null ? null : Buffer.from(body);
    const req = http.request({
      host: HOST,
      port: PORT,
      path,
      method,
      headers: data ? { 'content-type': 'application/json', 'content-length': data.length } : {},
      timeout: HELPER_REQUEST_TIMEOUT_MS,
    }, (res) => {
      const chunks = [];
      res.on('data', (chunk) => chunks.push(chunk));
      res.on('end', () => {
        const text = Buffer.concat(chunks).toString('utf8');
        let json = null;
        try { json = JSON.parse(text); } catch { /* helper error page */ }
        resolve({ status: res.statusCode, json, text });
      });
    });
    req.on('timeout', () => req.destroy(new Error('helper request timeout')));
    req.on('error', reject);
    if (data) req.write(data);
    req.end();
  });
}

// ---------------------------------------------------------- helper lifecycle

function helperAlive() {
  return Boolean(spawned) && spawned.exitCode === null && spawned.signalCode === null && !spawned.killed;
}

function startHelper() {
  if (helperAlive()) return;
  // 我们自己启动的 helper 可能已经退出（端口被占、崩溃）：清掉记录重新拉起，
  // 否则后续每次截图都只会拿到 502，直到插件重载。
  spawned = null;
  const child = spawn(process.execPath, [HELPER_SCRIPT], {
    detached: true,
    windowsHide: true,
    stdio: 'ignore',
    env: { ...process.env, ELECTRON_RUN_AS_NODE: '1', CODEXPP_SCREENSHOT_PORT: String(PORT) },
  });
  child.unref();
  child.once('error', () => { if (spawned === child) spawned = null; });
  child.once('exit', () => { if (spawned === child) spawned = null; });
  spawned = child;
}

function killPid(pid) {
  if (!pid) return;
  try {
    spawn('taskkill', ['/T', '/F', '/PID', String(pid)], { windowsHide: true, stdio: 'ignore' }).unref();
  } catch { /* best effort */ }
}

// Mirrors launch/before.mjs: reuse a healthy helper with the same version;
// replace a stale one (different version); start a new one otherwise.
async function ensureHelper() {
  const health = await helperHealth();
  if (health?.ok) {
    if (health.version === BUNDLE_VERSION) return true;
    if (health.pid) killPid(health.pid); // stale version — replace it
  }
  startHelper();
  const ready = await waitForReady();
  if (ready?.ok) return true;
  // 刚被 taskkill 的旧 helper 可能还占着端口，让新进程 EADDRINUSE 直接退出。
  // 等端口空出来再拉起一次，避免一次正常的版本替换升级表现成 502。
  startHelper();
  return Boolean((await waitForReady(5000))?.ok);
}

// ------------------------------------------------------------------- routes

function sendJson(res, status, obj) {
  res.statusCode = status;
  res.setHeader('content-type', 'application/json');
  res.setHeader('cache-control', 'no-store');
  res.end(JSON.stringify(obj));
}

function readBoundedBody(req, limit) {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks = [];
    req.on('data', (chunk) => {
      size += chunk.length;
      if (size > limit) {
        reject(new Error('request body too large'));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    req.on('error', reject);
  });
}

function pathnameOf(req) {
  return new URL(String(req.url || '/'), 'http://localhost').pathname;
}

async function handleCapture(req, res, peer) {
  if (peer?.principal?.kind !== 'owner') return sendJson(res, 403, { ok: false, error: 'forbidden' });
  if (req.method !== 'POST') return sendJson(res, 405, { ok: false, error: 'method not allowed' });
  const essence = String(req.headers['content-type'] || '').split(';')[0].trim().toLowerCase();
  if (essence !== 'application/json') return sendJson(res, 415, { ok: false, error: 'expected application/json' });

  let hide = false;
  try {
    const body = await readBoundedBody(req, 4096);
    hide = JSON.parse(body || '{}').hide === true;
  } catch { /* default hide=false */ }

  if (captureInFlight) {
    return sendJson(res, 429, { ok: false, error: '已有截图请求在进行中，请先完成或取消当前截图' });
  }
  if (!(await ensureHelper())) {
    return sendJson(res, 502, { ok: false, error: '截图 helper 不可达（端口 ' + PORT + '）' });
  }
  captureInFlight = true;
  try {
    const out = await forward('/capture', 'POST', JSON.stringify({ hide }));
    return sendJson(res, out.status && out.json ? out.status : 502, out.json || { ok: false, error: out.text || 'helper error' });
  } catch (error) {
    return sendJson(res, 502, {
      ok: false,
      error: '转发到截图 helper 失败：' + String(error?.message || error),
    });
  } finally {
    captureInFlight = false;
  }
}

async function handleHealth(req, res, peer) {
  if (peer?.principal?.kind !== 'owner') return sendJson(res, 403, { ok: false, error: 'forbidden' });
  if (req.method !== 'GET') return sendJson(res, 405, { ok: false, error: 'method not allowed' });
  const health = await helperHealth();
  return sendJson(
    res,
    200,
    health?.ok
      ? { ...health, startedByThisHost: helperAlive() }
      : { ok: false, version: BUNDLE_VERSION, startedByThisHost: helperAlive() },
  );
}

// --------------------------------------------------------------------- apply

export function apply(ctx) {
  // Same warm-start semantics as launch/before.mjs: the helper (and its
  // pre-warmed PowerShell worker) is started eagerly and reused by all
  // sessions; nothing here blocks plugin loading.
  ctx.effect(() => {
    ensureHelper().catch(() => { /* capture reports reachability on demand */ });

    const disposeCapture = ctx.webServer.register({
      kind: 'exact',
      auth: 'required',
      path: '/dsh-screenshot/capture',
      handler: handleCapture,
    }, 'dsh-screenshot capture');

    const disposeHealth = ctx.webServer.register({
      kind: 'exact',
      auth: 'required',
      path: '/dsh-screenshot/health',
      handler: handleHealth,
    }, 'dsh-screenshot health');

    return () => {
      try { disposeCapture?.(); } catch { /* ignore */ }
      try { disposeHealth?.(); } catch { /* ignore */ }
      // Same teardown semantics as launch/after.mjs: only a helper we spawned
      // ourselves is terminated; a helper reused from elsewhere is left alone.
      if (spawned) {
        try { killPid(spawned.pid); } catch { /* ignore */ }
        spawned = null;
      }
    };
  }, 'dsh-screenshot helper + routes');
}

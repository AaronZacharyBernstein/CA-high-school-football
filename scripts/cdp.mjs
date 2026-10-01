// Minimal Chrome DevTools Protocol driver for scripts/ui-check.mjs and
// scripts/marks-check.mjs: launches a headless Chrome and talks CDP over
// Node's global WebSocket (Node 22+), so no browser package is needed.
import { spawn } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const CHROME = process.env.CHROME_PATH ?? "C:/Program Files/Google/Chrome/Application/chrome.exe";
// No command may hang a run: each one fails after this long.
const TIMEOUT_MS = 60000;
export const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function withTimeout(promise, ms, what) {
  let t;
  const timer = new Promise((_, rej) => {
    t = setTimeout(() => rej(new Error(`${what} timed out after ${ms} ms`)), ms);
  });
  return Promise.race([promise, timer]).finally(() => clearTimeout(t));
}

// Starts a headless Chrome in a fresh temporary profile. Chrome picks a free
// debugging port (written to the profile's DevToolsActivePort), so a run
// never attaches to another run's browser. close() ends Chrome and deletes
// the profile.
export async function launch() {
  const profile = mkdtempSync(join(tmpdir(), "hs-slate-chrome-"));
  const proc = spawn(
    CHROME,
    [
      "--headless=new",
      "--remote-debugging-port=0",
      `--user-data-dir=${profile}`,
      "--no-first-run",
      "--no-default-browser-check",
      "--hide-scrollbars",
      "--disable-gpu",
      "about:blank",
    ],
    { stdio: "ignore" },
  );
  const exited = new Promise((r) => proc.once("exit", r));
  const cleanUp = async () => {
    proc.kill();
    await withTimeout(exited, 10000, "chrome exit").catch(() => undefined);
    // Windows keeps the profile's files locked until Chrome has exited.
    rmSync(profile, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
  };

  let ws;
  try {
    const portFile = join(profile, "DevToolsActivePort");
    let port;
    let path;
    // The file can appear before Chrome has written both lines.
    for (let i = 0; i < 200 && !(port && path); i++) {
      if (existsSync(portFile)) [port, path] = readFileSync(portFile, "utf8").split(/\r?\n/);
      if (!(port && path)) await sleep(100);
    }
    if (!port || !path) throw new Error("chrome did not open a debugging port");
    ws = new WebSocket(`ws://127.0.0.1:${port}${path}`);
    await withTimeout(
      new Promise((res, rej) => {
        ws.onopen = res;
        ws.onerror = () => rej(new Error("could not connect to chrome"));
      }),
      TIMEOUT_MS,
      "connecting to chrome",
    );
  } catch (err) {
    await cleanUp();
    throw err;
  }

  let id = 0;
  let closed = false;
  const pending = new Map();
  const listeners = new Set();
  ws.onmessage = (ev) => {
    const msg = JSON.parse(ev.data);
    if (msg.id && pending.has(msg.id)) {
      const { res, rej } = pending.get(msg.id);
      pending.delete(msg.id);
      if (msg.error) rej(new Error(`${msg.error.message} ${msg.error.data ?? ""}`));
      else res(msg.result);
    } else if (msg.method) {
      for (const l of listeners) l(msg);
    }
  };
  // Chrome gone (crashed, killed): every command still waiting fails now.
  ws.onclose = () => {
    closed = true;
    for (const { rej } of pending.values()) rej(new Error("chrome connection closed"));
    pending.clear();
  };
  const send = (method, params = {}, sessionId) => {
    if (closed) return Promise.reject(new Error(`chrome connection closed (${method})`));
    const mid = ++id;
    const reply = new Promise((res, rej) => pending.set(mid, { res, rej }));
    ws.send(JSON.stringify({ id: mid, method, params, ...(sessionId ? { sessionId } : {}) }));
    return withTimeout(reply, TIMEOUT_MS, method).finally(() => pending.delete(mid));
  };
  const browser = {
    send,
    listeners,
    async newPage() {
      const { targetId } = await send("Target.createTarget", { url: "about:blank" });
      const { sessionId } = await send("Target.attachToTarget", { targetId, flatten: true });
      return makePage(browser, sessionId);
    },
    async close() {
      await withTimeout(send("Browser.close"), 3000, "Browser.close").catch(() => undefined);
      ws.close();
      await cleanUp();
    },
  };
  return browser;
}

function makePage(browser, sessionId) {
  const s = (m, p) => browser.send(m, p, sessionId);
  const page = {
    // A raw CDP command on this page.
    send: s,
    async init() {
      await s("Page.enable");
      await s("Runtime.enable");
      await s("Emulation.setFocusEmulationEnabled", { enabled: true });
    },
    async eval(expr) {
      const r = await s("Runtime.evaluate", { expression: expr, awaitPromise: true, returnByValue: true, userGesture: true });
      if (r.exceptionDetails) throw new Error(`eval failed: ${JSON.stringify(r.exceptionDetails).slice(0, 500)}`);
      return r.result.value;
    },
    async goto(url) {
      let l;
      const loaded = new Promise((res) => {
        l = (msg) => {
          if (msg.sessionId === sessionId && msg.method === "Page.loadEventFired") res();
        };
        browser.listeners.add(l);
      });
      try {
        await s("Page.navigate", { url });
        await withTimeout(loaded, TIMEOUT_MS, `loading ${url}`);
      } finally {
        browser.listeners.delete(l);
      }
      await sleep(600);
    },
    // A 390 x 844 touch phone: (pointer: coarse) matches.
    async phone() {
      await s("Emulation.setDeviceMetricsOverride", { width: 390, height: 844, deviceScaleFactor: 2, mobile: true });
      await s("Emulation.setTouchEmulationEnabled", { enabled: true, maxTouchPoints: 5 });
    },
    async desktop(width = 1280, height = 900) {
      await s("Emulation.setTouchEmulationEnabled", { enabled: false });
      await s("Emulation.setDeviceMetricsOverride", { width, height, deviceScaleFactor: 1, mobile: false });
    },
    // Replaces a field's text with real key input.
    async type(selector, text) {
      await page.eval(`(() => { const el = document.querySelector(${JSON.stringify(selector)}); el.focus(); el.select?.(); return true; })()`);
      await s("Input.dispatchKeyEvent", { type: "keyDown", key: "Delete", code: "Delete", windowsVirtualKeyCode: 46 });
      await s("Input.dispatchKeyEvent", { type: "keyUp", key: "Delete", code: "Delete", windowsVirtualKeyCode: 46 });
      if (text) await s("Input.insertText", { text });
    },
    // A real mouse click at the element's center (scrolled into view first).
    async click(selector) {
      const box = await page.eval(`(() => { const el = document.querySelector(${JSON.stringify(selector)}); if (!el) return null; el.scrollIntoView({ block: "center" }); const r = el.getBoundingClientRect(); return { x: r.x + r.width / 2, y: r.y + r.height / 2 }; })()`);
      if (!box) throw new Error(`no element ${selector}`);
      await sleep(100);
      for (const type of ["mousePressed", "mouseReleased"]) {
        await s("Input.dispatchMouseEvent", { type, x: box.x, y: box.y, button: "left", clickCount: 1 });
      }
      await sleep(250);
    },
    async shot(path, { full = true } = {}) {
      let params = { format: "png" };
      if (full) {
        await page.eval("window.scrollTo(0, 0)");
        await sleep(150);
        const m = await s("Page.getLayoutMetrics");
        params = {
          ...params,
          captureBeyondViewport: true,
          clip: { x: 0, y: 0, width: m.cssContentSize.width, height: m.cssContentSize.height, scale: 1 },
        };
      }
      const { data } = await s("Page.captureScreenshot", params);
      writeFileSync(path, Buffer.from(data, "base64"));
      return path;
    },
  };
  return page;
}

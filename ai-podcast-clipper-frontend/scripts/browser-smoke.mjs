/**
 * Optional local browser smoke check using an already-installed Chrome.
 *
 * It drives Chrome over the DevTools protocol with Node's built-in WebSocket,
 * so it needs no extra npm dependency. Run against a local dev server only:
 *
 *   node scripts/browser-smoke.mjs http://127.0.0.1:3100 /login /no-such-page
 *
 * It never signs in and never touches a database. Output is JSON. Set
 * CHROME_PATH if Chrome is installed somewhere other than the default Windows
 * locations.
 */
import { spawn } from "node:child_process";
import { existsSync, mkdtempSync, mkdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

const baseUrl = process.argv[2] ?? "http://127.0.0.1:3100";
const paths = process.argv.slice(3);
if (paths.length === 0) paths.push("/login", "/no-such-page");

const candidates = [
  process.env.CHROME_PATH,
  "C:/Program Files/Google/Chrome/Application/chrome.exe",
  "C:/Program Files (x86)/Google/Chrome/Application/chrome.exe",
  "C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe",
].filter(Boolean);
const chromePath = candidates.find((entry) => existsSync(entry));
if (!chromePath) {
  console.error("No Chrome/Edge binary found; set CHROME_PATH.");
  process.exit(2);
}

const port = 9222 + Math.floor(Math.random() * 500);
const profile = mkdtempSync(path.join(tmpdir(), "clipper-browser-smoke-"));
const chrome = spawn(
  chromePath,
  [
    "--headless=new",
    "--disable-gpu",
    "--no-first-run",
    "--no-default-browser-check",
    `--remote-debugging-port=${port}`,
    `--user-data-dir=${profile}`,
    "about:blank",
  ],
  { stdio: "ignore" },
);

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function getTarget() {
  for (let attempt = 0; attempt < 50; attempt += 1) {
    try {
      const response = await fetch(`http://127.0.0.1:${port}/json/list`);
      const targets = await response.json();
      const page = targets.find((target) => target.type === "page");
      if (page) return page;
    } catch {
      // Chrome is still starting.
    }
    await sleep(200);
  }
  throw new Error("Chrome DevTools endpoint did not come up");
}

function connect(wsUrl) {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(wsUrl);
    ws.addEventListener("open", () => resolve(ws));
    ws.addEventListener("error", (event) => reject(event.error ?? new Error("ws error")));
  });
}

let nextId = 0;
const pending = new Map();
const events = [];
let ws;

function send(method, params = {}) {
  const id = ++nextId;
  ws.send(JSON.stringify({ id, method, params }));
  return new Promise((resolve, reject) => {
    pending.set(id, { resolve, reject });
  });
}

const outDir = path.resolve(process.cwd(), ".tmp", "browser-smoke");
mkdirSync(outDir, { recursive: true });

try {
  const target = await getTarget();
  ws = await connect(target.webSocketDebuggerUrl);
  ws.addEventListener("message", (message) => {
    const data = JSON.parse(message.data);
    if (data.id && pending.has(data.id)) {
      const { resolve, reject } = pending.get(data.id);
      pending.delete(data.id);
      if (data.error) reject(new Error(data.error.message));
      else resolve(data.result);
    } else if (data.method) {
      events.push(data);
    }
  });

  await send("Page.enable");
  await send("Runtime.enable");
  await send("Network.enable");
  await send("Emulation.setDeviceMetricsOverride", {
    width: 390,
    height: 844,
    deviceScaleFactor: 1,
    mobile: true,
  });

  const results = [];
  for (const route of paths) {
    events.length = 0;
    const url = new URL(route, baseUrl).toString();
    await send("Page.navigate", { url });
    await sleep(2500);

    const evaluated = await send("Runtime.evaluate", {
      expression: `JSON.stringify({
        title: document.title,
        path: location.pathname,
        text: document.body ? document.body.innerText.slice(0, 700) : "",
        overflowX: document.documentElement.scrollWidth - window.innerWidth,
        interactive: Array.from(document.querySelectorAll('a,button,input,textarea,select')).length,
        unlabeledControls: Array.from(document.querySelectorAll('input,textarea,select')).filter((el) => {
          if (el.getAttribute('aria-label') || el.getAttribute('aria-labelledby')) return false;
          if (el.id && document.querySelector('label[for="' + el.id + '"]')) return false;
          return !el.closest('label');
        }).length
      })`,
      returnByValue: true,
    });
    const snapshot = JSON.parse(evaluated.result.value);
    const consoleErrors = events
      .filter((event) => event.method === "Runtime.exceptionThrown")
      .map((event) => event.params.exceptionDetails?.text ?? "exception");
    const failedRequests = events
      .filter((event) => event.method === "Network.loadingFailed")
      .map((event) => `${event.params.errorText} ${event.params.type ?? ""}`);
    const consoleMessages = events
      .filter((event) => event.method === "Runtime.consoleAPICalled")
      .filter((event) => ["error", "warning"].includes(event.params.type))
      .map((event) =>
        event.params.args.map((arg) => arg.value ?? arg.description ?? "").join(" "),
      );

    const screenshot = await send("Page.captureScreenshot", { format: "png" });
    const safeName = route.replace(/[^a-z0-9]+/gi, "_") || "root";
    const shotPath = path.join(outDir, `${safeName}.png`);
    writeFileSync(shotPath, Buffer.from(screenshot.data, "base64"));

    results.push({
      route,
      snapshot,
      consoleErrors,
      consoleMessages,
      failedRequests,
      screenshot: shotPath,
    });
  }

  console.log(JSON.stringify(results, null, 2));
} finally {
  try {
    ws?.close();
  } catch {
    // ignore
  }
  chrome.kill();
}

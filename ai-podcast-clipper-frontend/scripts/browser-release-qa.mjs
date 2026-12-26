/**
 * Release browser QA against a local, seeded database and local fake storage.
 *
 * The app server must be started with:
 *   S3_ENDPOINT=http://127.0.0.1:9199 S3_BUCKET_NAME=qa-bucket
 *   AWS_ACCESS_KEY_ID=qa AWS_SECRET_ACCESS_KEY=qa AWS_REGION=us-east-1
 *   INNGEST_DEV=1 WORKER_GATEWAY=disabled
 * and DATABASE_URL pointing at the disposable local database.
 *
 * This script runs fake S3 (port 9199) and fake Inngest (port 8288). It never
 * talks to the production bucket or Inngest cloud.
 */
import { spawn } from "node:child_process";
import {
  createReadStream,
  existsSync,
  mkdirSync,
  mkdtempSync,
  writeFileSync,
} from "node:fs";
import http from "node:http";
import { tmpdir } from "node:os";
import path from "node:path";

const baseUrl = process.env.QA_BASE_URL ?? "http://127.0.0.1:3101";
const email = process.env.QA_EMAIL ?? "qa-operator@example.test";
const password = process.env.QA_PASSWORD;
const sourceId = process.env.QA_SOURCE_ID ?? "qa-source-1";
const viewportName = process.env.QA_VIEWPORT ?? "mobile";
if (!password) throw new Error("QA_PASSWORD is required");

const viewport =
  viewportName === "desktop"
    ? { width: 1440, height: 900, mobile: false }
    : { width: 390, height: 844, mobile: true };

/* --------------------------------------------------------- fake services */
let failNextPut = false;
let failHead = false;
let putDelayMs = 0;
let putCount = 0;
const objects = new Map();
const fakeStorage = http.createServer((req, res) => {
  const cors = {
    "access-control-allow-origin": "*",
    "access-control-allow-methods": "PUT,HEAD,GET,OPTIONS",
    "access-control-allow-headers": "*",
    "access-control-expose-headers": "ETag, Content-Length, Content-Type",
  };
  const key = decodeURIComponent(new URL(req.url, "http://localhost").pathname);
  if (req.method === "OPTIONS") {
    res.writeHead(204, cors);
    res.end();
    return;
  }
  if (req.method === "PUT") {
    const chunks = [];
    req.on("data", (chunk) => chunks.push(chunk));
    req.on("end", () => {
      const finish = () => {
        putCount += 1;
        if (failNextPut) {
          failNextPut = false;
          res.writeHead(500, { ...cors, "content-type": "text/plain" });
          res.end("simulated PUT failure");
          return;
        }
        const body = Buffer.concat(chunks);
        objects.set(key, {
          bytes: body.length,
          contentType: req.headers["content-type"] ?? "application/octet-stream",
        });
        res.writeHead(200, { ...cors, etag: '"qa-etag"' });
        res.end();
      };
      if (putDelayMs > 0) setTimeout(finish, putDelayMs);
      else finish();
    });
    return;
  }
  if (req.method === "HEAD") {
    if (failHead) {
      res.writeHead(500, cors);
      res.end();
      return;
    }
    if (key === "/qa-bucket") {
      res.writeHead(200, cors);
      res.end();
      return;
    }
    const object = objects.get(key);
    if (!object) {
      res.writeHead(404, cors);
      res.end();
      return;
    }
    res.writeHead(200, {
      ...cors,
      "content-length": String(object.bytes),
      "content-type": object.contentType,
    });
    res.end();
    return;
  }
  if (req.method === "GET") {
    // A presigned playback URL points at this fake bucket. The seeded DONE
    // render points at `qa/clip.mp4`, which is not in `objects` because it was
    // never PUT in this run; serve a small placeholder so the player can load.
    const object = objects.get(key) ??
      (key.endsWith("/qa/clip.mp4")
        ? { bytes: 64, contentType: "video/mp4" }
        : null);
    if (!object) {
      res.writeHead(404, cors);
      res.end();
      return;
    }
    res.writeHead(200, {
      ...cors,
      "content-length": String(object.bytes),
      "content-type": object.contentType,
    });
    res.end(Buffer.alloc(object.bytes));
    return;
  }
  res.writeHead(405);
  res.end();
});
const fakeInngest = http.createServer((req, res) => {
  req.resume();
  req.on("end", () => {
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ status: 200, ids: ["qa-event"] }));
  });
});
const listen = (server, port) =>
  new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(port, "127.0.0.1", resolve);
  });

/* ------------------------------------------------------------ cdP driver */
const chromePath = [
  process.env.CHROME_PATH,
  "C:/Program Files/Google/Chrome/Application/chrome.exe",
  "C:/Program Files (x86)/Google/Chrome/Application/chrome.exe",
]
  .filter(Boolean)
  .find((entry) => existsSync(entry));
if (!chromePath) throw new Error("Chrome not found");
const debugPort = 9300 + Math.floor(Math.random() * 500);
const profile = mkdtempSync(path.join(tmpdir(), "clipper-release-qa-"));
const chrome = spawn(
  chromePath,
  [
    "--headless=new",
    "--disable-gpu",
    "--no-first-run",
    "--no-default-browser-check",
    `--remote-debugging-port=${debugPort}`,
    `--user-data-dir=${profile}`,
    "about:blank",
  ],
  { stdio: "ignore" },
);
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function getTarget() {
  for (let attempt = 0; attempt < 80; attempt += 1) {
    try {
      const response = await fetch(`http://127.0.0.1:${debugPort}/json/list`);
      const targets = await response.json();
      const page = targets.find((target) => target.type === "page");
      if (page) return page;
    } catch {
      // Chrome is still starting.
    }
    await sleep(200);
  }
  throw new Error("Chrome DevTools endpoint did not start");
}

let nextId = 0;
const pending = new Map();
const events = [];
let ws;

function send(method, params = {}) {
  const id = ++nextId;
  ws.send(JSON.stringify({ id, method, params }));
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      if (pending.has(id)) {
        pending.delete(id);
        reject(new Error(`CDP timeout: ${method}`));
      }
    }, 20000);
    pending.set(id, {
      resolve: (value) => { clearTimeout(timer); resolve(value); },
      reject: (error) => { clearTimeout(timer); reject(error); },
    });
  });
}

async function evalJson(body) {
  const result = await send("Runtime.evaluate", {
    expression: `(async () => JSON.stringify(await (async () => { ${body} })()))()`,
    returnByValue: true,
    awaitPromise: true,
  });
  if (result.exceptionDetails) {
    throw new Error(
      result.exceptionDetails.text +
        " " +
        (result.exceptionDetails.exception?.description ?? ""),
    );
  }
  return JSON.parse(result.result.value);
}

async function waitFor(expression, label, timeoutMs = 30000) {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    const ok = await evalJson(`return !!(${expression});`).catch(() => false);
    if (ok) return;
    await sleep(250);
  }
  const diag = await evalJson(
    `return { href: location.href, text: document.body ? document.body.innerText.slice(0, 1400) : "" };`,
  ).catch(() => ({}));
  throw new Error(`Timeout waiting for ${label}: ${JSON.stringify(diag)}`);
}

const outDir = path.resolve(process.cwd(), ".tmp", "browser-release-qa");
mkdirSync(outDir, { recursive: true });
const results = [];
let snapshot = null;

function record(name) {
  console.error("STEP", name);
  const exceptions = events
    .filter((event) => event.method === "Runtime.exceptionThrown")
    .map((event) => {
      const details = event.params.exceptionDetails;
      return (
        details?.exception?.description ??
        details?.exception?.value ??
        details?.text ??
        "exception"
      );
    });
  const consoleErrors = events
    .filter(
      (event) =>
        event.method === "Runtime.consoleAPICalled" &&
        event.params.type === "error",
    )
    .map((event) =>
      event.params.args
        .map((arg) => arg.value ?? arg.description ?? "")
        .join(" "),
    );
  const failedRequests = events
    .filter((event) => event.method === "Network.loadingFailed")
    .map((event) => `${event.params.errorText} ${event.params.type ?? ""}`);
  const posts = events
    .filter(
      (event) =>
        event.method === "Network.requestWillBeSent" &&
        event.params.request.method === "POST",
    )
    .map((event) => new URL(event.params.request.url).pathname);
  results.push({
    name,
    snapshot,
    exceptions,
    consoleErrors,
    failedRequests,
    posts,
  });
  events.length = 0;
}

async function snapshotPage() {
  return evalJson(`
    const controlName = (el) => {
      if (el.getAttribute('aria-label') || el.getAttribute('aria-labelledby')) return true;
      if (el.id && document.querySelector('label[for="' + el.id + '"]')) return true;
      if (el.closest('label')) return true;
      if (['BUTTON','A'].includes(el.tagName)) {
        return (el.innerText || '').trim().length > 0 || !!el.getAttribute('title');
      }
      return false;
    };
    return {
      title: document.title,
      path: location.pathname,
      text: document.body ? document.body.innerText.slice(0, 5000) : '',
      overflowX: document.documentElement.scrollWidth - window.innerWidth,
      unlabeledInteractive: Array.from(document.querySelectorAll('input,textarea,select,button,a[href]')).filter((el) => !controlName(el)).length
    };
  `);
}

async function shot(name) {
  const screenshot = await send("Page.captureScreenshot", { format: "png" });
  writeFileSync(
    path.join(outDir, `${viewportName}-${name}.png`),
    Buffer.from(screenshot.data, "base64"),
  );
}

/**
 * Wait until React has attached handlers to the server-rendered markup.
 *
 * `waitFor` only proves the DOM exists: the elements arrive with the SSR HTML
 * long before the client bundle hydrates them, and a `click()` dispatched in
 * between is swallowed with no error. The login step already waited for
 * `__reactProps`; every route navigation needs the same guard, or a fast
 * desktop load can click an inert Edit button.
 */
async function waitForHydration(timeoutMs = 30000) {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    const hydrated = await evalJson(
      `const el = document.querySelector("button, a[href], input, h2");
       return !!el && Object.keys(el).some((k) => k.startsWith("__reactProps"));`,
    ).catch(() => false);
    if (hydrated) return;
    await sleep(200);
  }
}

async function navigate(route, waitExpression) {
  events.length = 0;
  await send("Page.navigate", { url: new URL(route, baseUrl).toString() });
  if (waitExpression) await waitFor(waitExpression, `route ${route}`);
  else await sleep(1500);
  await waitForHydration();
}

const clickButton = (text) =>
  evalJson(`
    const buttons = Array.from(document.querySelectorAll('button'));
    const button = buttons.find((b) => (b.innerText || '').trim().includes(${JSON.stringify(text)}));
    if (!button) throw new Error('button not found: ' + ${JSON.stringify(text)});
    if (button.disabled) throw new Error('button disabled: ' + ${JSON.stringify(text)});
    button.click();
    return true;
  `);

function articleExpression(title) {
  return `Array.from(document.querySelectorAll("article")).find((a) => Array.from(a.querySelectorAll("h2")).some((h) => h.textContent.trim() === ${JSON.stringify(title)}))`;
}
const clickInArticle = (title, buttonText) =>
  evalJson(`
    const article = ${articleExpression(title)};
    if (!article) throw new Error('article not found: ' + ${JSON.stringify(title)});
    const button = Array.from(article.querySelectorAll('button')).find((b) => b.textContent.trim() === ${JSON.stringify(buttonText)});
    if (!button) throw new Error('button not found: ' + ${JSON.stringify(buttonText)});
    if (button.disabled) throw new Error('button disabled: ' + ${JSON.stringify(buttonText)});
    button.click();
    return true;
  `);
const setValueInArticle = (title, selector, value) =>
  evalJson(`
    const article = ${articleExpression(title)};
    const el = article && article.querySelector(${JSON.stringify(selector)});
    if (!el) throw new Error('field not found');
    const proto = el.tagName === 'TEXTAREA' ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
    Object.getOwnPropertyDescriptor(proto, 'value').set.call(el, ${JSON.stringify(value)});
    el.dispatchEvent(new Event('input', { bubbles: true }));
    return true;
  `);

async function setFileInput(files) {
  const { root } = await send("DOM.getDocument", { depth: 1 });
  const { nodeId } = await send("DOM.querySelector", {
    nodeId: root.nodeId,
    selector: 'input[type="file"]',
  });
  if (!nodeId) throw new Error("file input not found");
  await send("DOM.setFileInputFiles", { nodeId, files });
}

function makeFile(name, content) {
  const file = path.join(profile, name);
  writeFileSync(file, content);
  return file;
}

/* ------------------------------------------------------------------- main */
let failure = null;
try {
  await listen(fakeStorage, 9199);
  await listen(fakeInngest, 8288);
  const target = await getTarget();
  ws = await new Promise((resolve, reject) => {
    const socket = new WebSocket(target.webSocketDebuggerUrl);
    socket.addEventListener("open", () => resolve(socket));
    socket.addEventListener("error", (event) =>
      reject(event.error ?? new Error("web socket error")),
    );
  });
  ws.addEventListener("message", (message) => {
    const data = JSON.parse(message.data);
    if (data.id && pending.has(data.id)) {
      const { resolve, reject } = pending.get(data.id);
      pending.delete(data.id);
      if (data.error) reject(new Error(data.error.message));
      else resolve(data.result);
    } else if (data.method) events.push(data);
  });
  await send("Page.enable");
  await send("Runtime.enable");
  await send("Network.enable");
  await send("DOM.enable");
  await send("Emulation.setDeviceMetricsOverride", {
    width: viewport.width,
    height: viewport.height,
    deviceScaleFactor: 1,
    mobile: viewport.mobile,
  });

  /* 1. Protected route while signed out. */
  await navigate("/dashboard", `location.pathname === "/login"`);
  snapshot = { redirectedTo: await evalJson(`return location.pathname;`) };
  record("protected-route");

  /* 2. Invalid credentials, then valid login. */
  await waitFor(`document.querySelector('#email')`, "login form");
  await waitFor(`Object.keys(document.querySelector('#email') || {}).some((k) => k.startsWith("__reactProps"))`, "login hydration");
  await sleep(500);
  await evalJson(`
    const set = (id, value) => {
      const el = document.getElementById(id);
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set.call(el, value);
      el.dispatchEvent(new Event('input', { bubbles: true }));
    };
    set('email', ${JSON.stringify(email)});
    set('password', 'WrongPassword!999');
    document.querySelector('form button[type="submit"]').click();
    return true;
  `);
  await waitFor(
    `document.body.innerText.includes("Invalid email or password.")`,
    "invalid login error",
  );
  snapshot = { invalidLoginError: true, path: await evalJson(`return location.pathname;`) };
  record("invalid-login");
  await evalJson(`
    const set = (id, value) => {
      const el = document.getElementById(id);
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set.call(el, value);
      el.dispatchEvent(new Event('input', { bubbles: true }));
    };
    set('password', ${JSON.stringify(password)});
    document.querySelector('form button[type="submit"]').click();
    return true;
  `);
  await waitFor(
    `location.pathname === "/dashboard" && document.body.innerText.includes("QA Seeded Source")`,
    "dashboard after login",
    60000,
  );
  await sleep(600);
  snapshot = await snapshotPage();
  await shot("dashboard");
  record("login-dashboard");

  /* 3. Session persistence. */
  await send("Page.reload", { ignoreCache: true });
  await waitFor(
    `location.pathname === "/dashboard" && document.body.innerText.includes("QA Seeded Source")`,
    "dashboard after reload",
  );
  snapshot = { sessionPersisted: true, path: await evalJson(`return location.pathname;`) };
  record("session-persistence");

  /* 4. Upload control: keyboard, validation, drag drop, retry and duplicate guard. */
  await waitFor(
    `document.querySelector('[role="button"][aria-label="Choose a recording file to upload"]')`,
    "upload dropzone",
  );
  await waitFor(
    `Object.keys(document.querySelector('[role="button"][aria-label="Choose a recording file to upload"]') || {}).some((k) => k.startsWith("__reactProps"))`,
    "dropzone hydration",
  );
  await sleep(500);
  const focusInfo = await evalJson(`
    const root = document.querySelector('[role="button"][aria-label="Choose a recording file to upload"]');
    const input = document.querySelector('input[type="file"]');
    window.__dropClicks = 0;
    input.addEventListener('click', () => { window.__dropClicks += 1; });
    root.focus();
    return {
      focused: document.activeElement === root,
      ariaDescribedBy: root.getAttribute('aria-describedby'),
      hint: document.getElementById('source-upload-hint')?.textContent ?? null,
      inputLabel: input.getAttribute('aria-label'),
    };
  `);
  await send("Input.dispatchKeyEvent", {
    type: "keyDown", key: "Enter", code: "Enter", windowsVirtualKeyCode: 13, nativeVirtualKeyCode: 13,
  });
  await send("Input.dispatchKeyEvent", {
    type: "keyUp", key: "Enter", code: "Enter", windowsVirtualKeyCode: 13, nativeVirtualKeyCode: 13,
  });
  await send("Input.dispatchKeyEvent", {
    type: "keyDown", key: " ", code: "Space", windowsVirtualKeyCode: 32, nativeVirtualKeyCode: 32,
  });
  await send("Input.dispatchKeyEvent", {
    type: "keyUp", key: " ", code: "Space", windowsVirtualKeyCode: 32, nativeVirtualKeyCode: 32,
  });
  await sleep(400);
  const clicksAfterKeys = await evalJson(`return window.__dropClicks;`);
  snapshot = { ...focusInfo, clicksAfterKeys };
  record("upload-keyboard-open");
  if (clicksAfterKeys < 2) {
    throw new Error(`keyboard activation did not open the file dialog: clicks=${clicksAfterKeys}`);
  }

  const invalidFile = makeFile("qa-invalid.txt", "not media");
  await setFileInput([invalidFile]);
  await waitFor(
    `document.body.innerText.includes("Unsupported file type")`,
    "invalid file message",
  );
  snapshot = { invalidFileMessage: true, hasCode: await evalJson(`return document.body.innerText.includes("UNSUPPORTED_TYPE");`) };
  record("upload-invalid-type");

  const emptyFile = makeFile("qa-empty.mp4", "");
  await setFileInput([emptyFile]);
  await waitFor(
    `document.body.innerText.includes("The selected file is empty.")`,
    "empty file message",
  );
  snapshot = { emptyFileMessage: true };
  record("upload-empty-file");

  const validFile = makeFile("qa-upload.mp4", "0123456789");
  await setFileInput([validFile]);
  await waitFor(
    `document.body.innerText.includes("qa-upload.mp4")`,
    "valid file selected",
  );
  const beforeRights = await evalJson(`
    const button = Array.from(document.querySelectorAll('button')).find((b) => b.innerText.includes('Upload source'));
    return { uploadDisabledBeforeRights: button.disabled, uploadLabel: button.innerText.trim() };
  `);
  await evalJson(`document.getElementById('source-rights').click(); return true;`);
  await sleep(200);
  const afterRightsDisabled = await evalJson(`
    const button = Array.from(document.querySelectorAll('button')).find((b) => b.innerText.includes('Upload source'));
    return button.disabled;
  `);
  snapshot = { beforeRights, enabledAfterRights: !afterRightsDisabled };
  record("upload-rights-gate");

  // Failed PUT: loading state, disabled duplicate submit, error and retry.
  failNextPut = true;
  putDelayMs = 1200;
  await clickButton("Upload source");
  await waitFor(
    `document.body.innerText.includes("Uploading to storage")`,
    "uploading state",
  );
  const duringUpload = await evalJson(`
    const button = Array.from(document.querySelectorAll('button')).find((b) => b.innerText.includes('Uploading'));
    return { uploadBusyDisabled: button ? button.disabled : null, rightsDisabled: document.getElementById('source-rights').disabled };
  `);
  await waitFor(
    `document.body.innerText.includes("Storage rejected the upload (HTTP 500). Nothing was saved.")`,
    "upload error feedback",
    30000,
  );
  await shot("upload-error");
  snapshot = { ...duringUpload, errorVisible: true, retryButton: await evalJson(`return document.body.innerText.includes("Retry upload");`) };
  record("upload-failure");
  const putsBeforeRetry = putCount;
  putDelayMs = 0;
  await clickButton("Retry upload");
  await waitFor(`document.body.innerText.includes("was verified by storage.")`, "source ready after retry", 30000);
  snapshot = {
    sourceReady: true,
    putCountBeforeRetry: putsBeforeRetry,
    putCountAfterRetry: putCount,
    readyTextHasFile: await evalJson(`return document.body.innerText.includes("qa-upload.mp4");`),
  };
  await shot("upload-ready");
  record("upload-retry-success");

  // Confirmation failure: Retry verification must not PUT again.
  await clickButton("Upload another");
  await sleep(300);
  await setFileInput([validFile]);
  await waitFor(`document.body.innerText.includes("qa-upload.mp4")`, "file selected again");
  await evalJson(`document.getElementById('source-rights').click(); return true;`);
  await sleep(200);
  failHead = true;
  await clickButton("Upload source");
  await waitFor(
    `document.body.innerText.includes("Retry verification")`,
    "confirm failure feedback",
    30000,
  );
  const putsBeforeConfirmRetry = putCount;
  await shot("upload-confirm-error");
  failHead = false;
  await clickButton("Retry verification");
  await waitFor(`document.body.innerText.includes("was verified by storage.")`, "source ready after confirm retry", 30000);
  snapshot = {
    confirmRetrySucceeded: true,
    putCountBeforeConfirmRetry: putsBeforeConfirmRetry,
    putCountAfterConfirmRetry: putCount,
    noSecondPut: putCount === putsBeforeConfirmRetry,
  };
  record("confirm-retry");

  // Drag and drop selection.
  await clickButton("Upload another");
  await sleep(300);
  const dropped = await evalJson(`
    const root = document.querySelector('[role="button"][aria-label="Choose a recording file to upload"]');
    const data = new DataTransfer();
    data.items.add(new File(['drag-bytes'], 'qa-drop.mp4', { type: 'video/mp4' }));
    root.dispatchEvent(new DragEvent('drop', { bubbles: true, cancelable: true, dataTransfer: data }));
    return true;
  `);
  await sleep(700);
  const dropText = await evalJson(`return document.body.innerText.includes("qa-drop.mp4");`);
  snapshot = { dropped, dropFileVisible: dropText };
  record("upload-drag-drop");
  if (!dropText) throw new Error("drag and drop did not select qa-drop.mp4");

  /* 5. Review page and recovery states. */
  await navigate(
    `/dashboard/sources/${sourceId}`,
    `Array.from(document.querySelectorAll("h2")).some((h) => h.textContent.includes("QA Candidate One"))`,
  );
  await sleep(700);
  snapshot = await snapshotPage();
  await shot("source-review");
  const reviewText = snapshot.text;
  snapshot = {
    attemptsShown:
      reviewText.includes("attempt 1/4") && reviewText.includes("attempt 4/4"),
    exhaustedBadge: reviewText.includes("Retry exhausted"),
    retryGuidance: reviewText.includes(
      "Terminal failure: all automatic retries are used. Use Retry",
    ),
    lastAttempt: reviewText.includes("Last attempt 2026-12-15 10:00 UTC"),
    completionTime: reviewText.includes("Completed 2026-12-15 10:02 UTC"),
    failedRender:
      reviewText.includes("Render failed after 1 attempt") &&
      reviewText.includes("QA simulated render failure"),
    queuedRender: reviewText.includes(
      "Queued. Run the queue to render it; the job survives a restart.",
    ),
    unlabeledInteractive: snapshot.unlabeledInteractive,
  };
  record("review-recovery-states");

  /* 5b. Playback of a finished clip (signed URL against the fake bucket). */
  await clickInArticle("QA Finished Candidate", "Play clip");
  await waitFor(
    `${articleExpression("QA Finished Candidate")}?.querySelector("video")`,
    "rendered clip player",
  );
  const clipVideoSrc = await evalJson(
    `const a=${articleExpression("QA Finished Candidate")}; const v=a.querySelector("video"); return v ? v.getAttribute("src") : null;`,
  );
  snapshot = {
    videoElementPresent: true,
    srcPointsAtClip: typeof clipVideoSrc === "string" && clipVideoSrc.includes("qa/clip.mp4"),
    urlIsSigned: typeof clipVideoSrc === "string" && clipVideoSrc.includes("X-Amz-Signature"),
  };
  await shot("clip-playback");
  record("play-rendered-clip");

  /* 5c. The dashboard Clips tab lists the finished clip and plays it. */
  await navigate("/dashboard", `document.body.innerText.includes("QA Seeded Source")`);
  // Radix Tabs changes value on mousedown, not on a synthetic click: dispatch
  // the pointer event the tab actually listens for. When one is already the
  // active tab, the click alone is enough.
  await evalJson(`
    const tab = Array.from(document.querySelectorAll('[role="tab"]'))
      .find((t) => (t.textContent || "").includes("Clips"));
    if (!tab) throw new Error("Clips tab not found");
    tab.dispatchEvent(new MouseEvent("mousedown", { bubbles: true, cancelable: true, button: 0 }));
    tab.click();
    return true;
  `);
  await waitFor(
    `document.body.innerText.includes("QA Finished Candidate")`,
    "finished clip on the dashboard",
  );
  await sleep(300);
  await evalJson(`
    const button = Array.from(document.querySelectorAll("button")).find((b) => b.textContent.trim() === "Play");
    if (!button) throw new Error("dashboard Play button not found");
    button.click();
    return true;
  `);
  await waitFor(
    `Array.from(document.querySelectorAll("video")).some((v) => (v.getAttribute("src") || "").includes("qa/clip.mp4"))`,
    "dashboard clip player",
  );
  snapshot = {
    dashboardClipListed: true,
    dashboardPlayerLoaded: true,
    downloadButtonPresent: await evalJson(
      `return Array.from(document.querySelectorAll("button")).some((b) => b.textContent.trim() === "Download");`,
    ),
  };
  await shot("dashboard-clips");
  record("dashboard-finished-clips");

  /* 6. Edit invalidation, save/cancel, approve and reject. */
  await navigate(
    `/dashboard/sources/${sourceId}`,
    `Array.from(document.querySelectorAll("h2")).some((h) => h.textContent.includes("QA Candidate One"))`,
  );
  await sleep(400);
  await clickInArticle("QA Candidate Two", "Edit");
  await waitFor(`${articleExpression("QA Candidate Two")}?.querySelector("textarea")`, "edit form");
  await setValueInArticle("QA Candidate Two", 'input[type="text"]', "QA Candidate Two Edited");
  events.length = 0;
  await clickInArticle("QA Candidate Two", "Save");
  await waitFor(
    `document.body.innerText.includes("Saved. The previous approval was reset")`,
    "approval invalidation message",
  );
  await waitFor(
    `Array.from(document.querySelectorAll("h2")).some((h) => h.textContent.trim() === "QA Candidate Two Edited")`,
    "edited title visible",
  );
  await sleep(400);
  snapshot = {
    approvalInvalidatedMessage: true,
    invalidatedStatus: await evalJson(`const a=${articleExpression("QA Candidate Two Edited")}; return a ? a.innerText.includes("Proposed") : false;`),
  };
  await shot("approval-invalidated");
  record("edit-invalidates-approval");

  await clickInArticle("QA Candidate One", "Edit");
  await waitFor(`${articleExpression("QA Candidate One")}?.querySelector("textarea")`, "edit form");
  await setValueInArticle("QA Candidate One", 'input[type="text"]', "QA Should Not Save");
  await clickInArticle("QA Candidate One", "Cancel");
  await waitFor(`!${articleExpression("QA Candidate One")}?.querySelector("textarea")`, "edit cancelled");
  await clickInArticle("QA Candidate One", "Edit");
  await waitFor(`${articleExpression("QA Candidate One")}?.querySelector("textarea")`, "edit reopened");
  snapshot = await evalJson(`
    const a = ${articleExpression("QA Candidate One")};
    const input = a.querySelector('input[type="text"]');
    return { titleAfterCancel: input ? input.value : null };
  `);
  record("edit-cancel");
  await setValueInArticle("QA Candidate One", 'input[type="text"]', "");
  await sleep(200);
  const saveDisabledEmpty = await evalJson(`
    const a = ${articleExpression("QA Candidate One")};
    return Array.from(a.querySelectorAll('button')).find((b) => b.textContent.trim() === 'Save').disabled;
  `);
  await setValueInArticle("QA Candidate One", 'input[type="text"]', "QA Edited Title");
  await clickInArticle("QA Candidate One", "Save");
  await waitFor(
    `Array.from(document.querySelectorAll("h2")).some((h) => h.textContent.trim() === "QA Edited Title")`,
    "edited title visible",
  );
  await sleep(500);
  snapshot = { saveDisabledWhenEmpty: saveDisabledEmpty, savedTitle: true };
  record("edit-save");

  await clickInArticle("QA Edited Title", "Approve");
  await waitFor(
    `document.body.innerText.includes("Approved. Use Render clip to render it locally.")`,
    "approval message",
  );
  await sleep(500);
  snapshot = { approved: true };
  record("approve");

  await waitFor(
    `!Array.from(${articleExpression("QA Candidate Two Edited")}.querySelectorAll("button")).find((b) => b.textContent.trim() === "Reject").disabled`,
    "reject button enabled",
  );
  await clickInArticle("QA Candidate Two Edited", "Reject");
  await waitFor(`${articleExpression("QA Candidate Two Edited")}?.innerText.includes("Confirm reject")`, "reject form");
  await setValueInArticle("QA Candidate Two Edited", 'input[placeholder*="mid-sentence"]', "QA rejection reason");
  await clickInArticle("QA Candidate Two Edited", "Confirm reject");
  await waitFor(`document.body.innerText.includes("Rejected.")`, "rejection message");
  await sleep(500);
  snapshot = { rejected: true };
  record("reject");

  /* 7. Retry failed chunks: success then unavailable. */
  const draftButtonBefore = await evalJson(`return document.body.innerText.includes("Retry drafting");`);
  await waitFor(
    `!Array.from(document.querySelectorAll("button")).find((b) => b.innerText.includes("Retry failed chunks")).disabled`,
    "retry chunks button enabled",
  );
  events.length = 0;
  await clickButton("Retry failed chunks");
  await waitFor(
    `document.body.innerText.includes("Reset and re-queued 2 failed chunks (1 had exhausted attempts).")`,
    "chunk retry message",
  );
  await waitFor(`!document.body.innerText.includes("Retry failed chunks")`, "failed chunks cleared");
  await sleep(500);
  snapshot = {
    draftButtonUnavailable: draftButtonBefore === false,
    retryChunksMessage: true,
    retryButtonGone: await evalJson(`return !document.body.innerText.includes("Retry failed chunks");`),
    exhaustedBadgeGone: await evalJson(`return !document.body.innerText.includes("Retry exhausted");`),
    bodyHasPending: await evalJson(`return document.body.innerText.includes("Pending");`),
  };
  await shot("after-chunk-retry");
  record("retry-failed-chunks");

  /* 8. Usage and health while signed in. */
  await navigate("/dashboard/usage", `document.body.innerText.includes("Dispatch is blocked")`);
  await sleep(500);
  const usageSnap = await snapshotPage();
  await shot("usage");
  const operatorHealth = await evalJson(`
    const response = await fetch('/api/health', { cache: 'no-store' });
    const data = await response.json();
    const text = JSON.stringify(data);
    return {
      httpStatus: response.status,
      status: data.status,
      ready: data.ready,
      blockers: data.blockers ?? null,
      checkNames: Array.isArray(data.checks) ? data.checks.map((c) => c.name + ':' + c.state) : [],
      leaked: /postgres(ql)?:\\/\\/|X-Amz-Signature|Bearer\\s+[A-Za-z0-9]|secret-token|password=/i.test(text),
    };
  `);
  snapshot = {
    usageBlocked: usageSnap.text.includes("Dispatch is blocked"),
    budgetShown: /\\$\\s?24|\\$\\s?22|Budget|cap/i.test(usageSnap.text),
    overflowX: usageSnap.overflowX,
    unlabeledInteractive: usageSnap.unlabeledInteractive,
    health: operatorHealth,
  };
  record("usage-health-operator");

  /* 8b. Billing disabled: no purchase calls, no purchase buttons, webhook off. */
  await navigate(
    "/dashboard",
    `document.body.innerText.includes("QA Seeded Source")`,
  );
  const dashboardHasBuyCredits = await evalJson(
    `return document.body.innerText.includes("Buy credits");`,
  );
  await navigate(
    "/dashboard/billing",
    `document.body.innerText.includes("Billing is disabled")`,
  );
  await sleep(300);
  const billingSnap = await snapshotPage();
  await shot("billing-disabled");
  const webhookDisabled = await evalJson(`
    const response = await fetch('/api/webhooks/stripe', {
      method: 'POST',
      headers: { 'stripe-signature': 'invalid' },
      body: '{}',
    });
    return { status: response.status, body: await response.text() };
  `);
  snapshot = {
    dashboardHasBuyCredits,
    billingDisabledNotice: billingSnap.text.includes("Billing is disabled"),
    billingPurchaseButtonsAbsent: !billingSnap.text.includes("Buy 50 credits") && !billingSnap.text.includes("Buy 150 credits"),
    overflowX: billingSnap.overflowX,
    unlabeledInteractive: billingSnap.unlabeledInteractive,
    webhookStatus: webhookDisabled.status,
  };
  record("billing-disabled");

  /* 9. Logout and public health shape. */
  await evalJson(`
    const button = document.querySelector('[aria-label^="Account menu"]');
    if (!button) throw new Error('account menu missing');
    button.focus();
    return document.activeElement === button;
  `);
  await send("Input.dispatchKeyEvent", {
    type: "keyDown", key: "Enter", code: "Enter", windowsVirtualKeyCode: 13, nativeVirtualKeyCode: 13,
  });
  await send("Input.dispatchKeyEvent", {
    type: "keyUp", key: "Enter", code: "Enter", windowsVirtualKeyCode: 13, nativeVirtualKeyCode: 13,
  });
  await waitFor(`Array.from(document.querySelectorAll('[role="menuitem"]')).some((el) => el.textContent.includes('Sign out'))`, "sign out menu");
  await evalJson(`
    Array.from(document.querySelectorAll('[role="menuitem"]')).find((el) => el.textContent.includes('Sign out')).click();
    return true;
  `);
  await waitFor(`location.pathname === "/login"`, "logout redirect");
  const publicHealth = await evalJson(`
    const response = await fetch('/api/health', { cache: 'no-store' });
    const data = await response.json();
    return { httpStatus: response.status, keys: Object.keys(data).sort(), ready: data.ready, status: data.status };
  `);
  await navigate("/dashboard", `location.pathname === "/login"`);
  snapshot = {
    logoutWorked: true,
    protectedAfterLogout: true,
    publicHealth,
  };
  record("logout");
} catch (error) {
  failure = error instanceof Error ? error.stack ?? error.message : String(error);
  try {
    snapshot = await snapshotPage();
    record("failure-diagnostics");
    await shot("failure");
  } catch {
    // diagnostics are best-effort
  }
} finally {
  console.error("FINALLY start");
  try {
    ws?.close();
  } catch {
    // ignore
  }
  chrome.kill();
  fakeStorage.closeAllConnections?.();
  fakeInngest.closeAllConnections?.();
  await Promise.race([
    new Promise((resolve) => fakeStorage.close(() => resolve())),
    sleep(1000),
  ]);
  await Promise.race([
    new Promise((resolve) => fakeInngest.close(() => resolve())),
    sleep(1000),
  ]);
  console.error("FINALLY done");
}

const output = {
  viewport: { ...viewport, name: viewportName },
  failure,
  results,
};
const outFile = path.join(outDir, `result-${viewportName}.json`);
writeFileSync(outFile, JSON.stringify(output, null, 2));
console.log(JSON.stringify(output, null, 2));
if (failure) process.exit(1);

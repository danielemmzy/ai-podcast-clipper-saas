/**
 * Optional authenticated browser QA using installed Chrome over CDP.
 *
 * It expects a disposable local database seeded with the QA source used below
 * and a local dev server. Credentials come from QA_EMAIL / QA_PASSWORD and are
 * never written to output. Run only against local, seeded data:
 *
 *   QA_EMAIL=... QA_PASSWORD=... QA_BASE_URL=http://127.0.0.1:3101 \
 *     node scripts/browser-auth-qa.mjs
 *
 * Output is JSON on stdout. Screenshots go under .tmp/browser-auth-qa/.
 */
import { spawn } from "node:child_process";
import { existsSync, mkdtempSync, mkdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

const baseUrl = process.env.QA_BASE_URL ?? "http://127.0.0.1:3101";
const email = process.env.QA_EMAIL;
const password = process.env.QA_PASSWORD;
const sourceId = process.env.QA_SOURCE_ID ?? "qa-source-1";
if (!email || !password) {
  throw new Error("QA_EMAIL and QA_PASSWORD are required");
}

const chromePath = [
  process.env.CHROME_PATH,
  "C:/Program Files/Google/Chrome/Application/chrome.exe",
]
  .filter(Boolean)
  .find((entry) => existsSync(entry));
if (!chromePath) throw new Error("Chrome not found");

const port = 9300 + Math.floor(Math.random() * 500);
const profile = mkdtempSync(path.join(tmpdir(), "clipper-auth-qa-"));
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
  for (let attempt = 0; attempt < 60; attempt += 1) {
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
  throw new Error("Chrome DevTools endpoint did not start");
}

let nextId = 0;
const pending = new Map();
const events = [];
let ws;

function send(method, params = {}) {
  const id = ++nextId;
  ws.send(JSON.stringify({ id, method, params }));
  return new Promise((resolve, reject) => pending.set(id, { resolve, reject }));
}

async function evalJson(body) {
  const result = await send("Runtime.evaluate", {
    expression: `JSON.stringify((() => { ${body} })())`,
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
    await sleep(300);
  }
  const diag = await evalJson(
    `return { href: location.href, text: document.body ? document.body.innerText.slice(0, 1200) : "", alert: document.querySelector('[role="alert"]')?.textContent ?? null };`,
  ).catch(() => ({}));
  throw new Error(`Timeout waiting for ${label}: ${JSON.stringify(diag)}`);
}

const outDir = path.resolve(process.cwd(), ".tmp", "browser-auth-qa");
mkdirSync(outDir, { recursive: true });
const results = [];
let snapshot = null;

function record(name, capturedEvents) {
  const exceptions = capturedEvents
    .filter((event) => event.method === "Runtime.exceptionThrown")
    .map(
      (event) => event.params.exceptionDetails?.text ?? "exception",
    );
  const consoleErrors = capturedEvents
    .filter((event) => event.method === "Runtime.consoleAPICalled")
    .filter((event) => event.params.type === "error")
    .map((event) =>
      event.params.args
        .map((arg) => arg.value ?? arg.description ?? "")
        .join(" "),
    );
  const failedRequests = capturedEvents
    .filter((event) => event.method === "Network.loadingFailed")
    .map(
      (event) => `${event.params.errorText} ${event.params.type ?? ""}`,
    );
  const posts = capturedEvents
    .filter(
      (event) =>
        event.method === "Network.requestWillBeSent" &&
        event.params.request.method === "POST",
    )
    .map((event) => event.params.request.url);
  results.push({
    name,
    snapshot,
    exceptions,
    consoleErrors,
    failedRequests,
    posts,
  });
}

async function snapshotPage() {
  return evalJson(`
    return {
      title: document.title,
      path: location.pathname,
      text: document.body ? document.body.innerText.slice(0, 2500) : "",
      overflowX: document.documentElement.scrollWidth - window.innerWidth,
      unlabeledControls: Array.from(document.querySelectorAll('input,textarea,select')).filter((el) => {
        if (el.getAttribute('aria-label') || el.getAttribute('aria-labelledby')) return false;
        if (el.id && document.querySelector('label[for="' + el.id + '"]')) return false;
        return !el.closest('label');
      }).length
    };
  `);
}

async function shot(name) {
  const screenshot = await send("Page.captureScreenshot", { format: "png" });
  writeFileSync(
    path.join(outDir, `${name}.png`),
    Buffer.from(screenshot.data, "base64"),
  );
}

async function navigate(route, waitExpression) {
  events.length = 0;
  await send("Page.navigate", {
    url: new URL(route, baseUrl).toString(),
  });
  if (waitExpression) {
    await waitFor(waitExpression, `route ${route}`);
  } else {
    await sleep(1500);
  }
}

function articleExpression(title) {
  return `Array.from(document.querySelectorAll("article")).find((a) => Array.from(a.querySelectorAll("h4")).some((h) => h.textContent.trim() === ${JSON.stringify(title)}))`;
}

const clickInArticle = (title, buttonText) =>
  evalJson(`
    const article = ${articleExpression(title)};
    if (!article) throw new Error("article not found: " + ${JSON.stringify(title)});
    const button = Array.from(article.querySelectorAll("button")).find((b) => b.textContent.trim() === ${JSON.stringify(buttonText)});
    if (!button) throw new Error("button not found: " + ${JSON.stringify(buttonText)});
    if (button.disabled) throw new Error("button disabled: " + ${JSON.stringify(buttonText)});
    button.click();
    return true;
  `);

const articleText = (title) =>
  evalJson(`
    const article = ${articleExpression(title)};
    return article ? article.innerText : null;
  `);

const setValueInArticle = (title, selector, value) =>
  evalJson(`
    const article = ${articleExpression(title)};
    const el = article.querySelector(${JSON.stringify(selector)});
    if (!el) throw new Error("field not found");
    const proto = el.tagName === "TEXTAREA" ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
    Object.getOwnPropertyDescriptor(proto, "value").set.call(el, ${JSON.stringify(value)});
    el.dispatchEvent(new Event("input", { bubbles: true }));
    return true;
  `);

try {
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

  /* 1. Log in and check the dashboard. */
  await navigate(
    "/login",
    `document.readyState === "complete" && document.querySelector('#email')`,
  );
  // Wait for React hydration before submitting; a form submitted before hydration
  // would use the browser's default form action.
  await sleep(1200);
  events.length = 0;
  await evalJson(`
    const set = (id, value) => {
      const el = document.getElementById(id);
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value").set.call(el, value);
      el.dispatchEvent(new Event("input", { bubbles: true }));
    };
    set("email", ${JSON.stringify(email)});
    set("password", ${JSON.stringify(password)});
    document.querySelector('form button[type="submit"]').click();
    return true;
  `);
  await waitFor(
    `location.pathname === "/dashboard" && document.body.innerText.includes("QA Seeded Source")`,
    "dashboard after login",
    60000,
  );
  await sleep(500);
  snapshot = await snapshotPage();
  await shot("dashboard");
  record("login+dashboard", events);

  /* 2. Source review page. */
  await navigate(
    `/dashboard/sources/${sourceId}`,
    `Array.from(document.querySelectorAll("h4")).some((h) => h.textContent.includes("QA Candidate One"))`,
  );
  await sleep(500);
  snapshot = await snapshotPage();
  await shot("source-review");
  record("source-review", events);

  /* 3. No-op edit closes the form without a server request. */
  await clickInArticle("QA Candidate One", "Edit");
  await waitFor(
    `${articleExpression("QA Candidate One")}?.querySelector("textarea")`,
    "edit form",
  );
  events.length = 0;
  await clickInArticle("QA Candidate One", "Save");
  await waitFor(
    `!${articleExpression("QA Candidate One")}?.querySelector("textarea")`,
    "edit form closed",
  );
  await sleep(500);
  snapshot = {
    noopEditFormClosed: true,
    noopPosts: events.filter(
      (event) =>
        event.method === "Network.requestWillBeSent" &&
        event.params.request.method === "POST",
    ).length,
  };
  record("noop-edit", events);

  /* 4. Cancel restores the original title. */
  await clickInArticle("QA Candidate One", "Edit");
  await waitFor(
    `${articleExpression("QA Candidate One")}?.querySelector("textarea")`,
    "edit form",
  );
  await setValueInArticle(
    "QA Candidate One",
    'input[type="text"]',
    "QA Should Not Save",
  );
  await evalJson(`
    const article = ${articleExpression("QA Candidate One")};
    Array.from(article.querySelectorAll("button")).find((b) => b.textContent.trim() === "Cancel").click();
    return true;
  `);
  await waitFor(
    `!${articleExpression("QA Candidate One")}?.querySelector("textarea")`,
    "edit form cancelled",
  );
  await clickInArticle("QA Candidate One", "Edit");
  await waitFor(
    `${articleExpression("QA Candidate One")}?.querySelector("textarea")`,
    "edit form reopened",
  );
  snapshot = await evalJson(`
    const article = ${articleExpression("QA Candidate One")};
    const input = Array.from(article.querySelectorAll('input[type="text"]')).find((el) => !el.closest('label')?.textContent.includes('Why reject'));
    return { titleAfterCancel: input.value };
  `);
  record("cancel-edit", events);

  /* 5. Empty title disables Save; a real edit is saved. */
  await setValueInArticle("QA Candidate One", 'input[type="text"]', "");
  await sleep(200);
  const saveDisabledWhenEmpty = await evalJson(`
    const article = ${articleExpression("QA Candidate One")};
    return Array.from(article.querySelectorAll("button")).find((b) => b.textContent.trim() === "Save").disabled;
  `);
  await setValueInArticle(
    "QA Candidate One",
    'input[type="text"]',
    "QA Edited Title",
  );
  events.length = 0;
  await clickInArticle("QA Candidate One", "Save");
  await waitFor(
    `Array.from(document.querySelectorAll("h4")).some((h) => h.textContent.trim() === "QA Edited Title")`,
    "edited title reflected",
  );
  await sleep(600);
  snapshot = {
    saveDisabledWhenEmpty,
    editedTitleVisible: true,
    bodyHasSaved: (await snapshotPage()).text.includes("Saved"),
  };
  await shot("after-edit");
  record("save-edit", events);

  /* 6. Approve the edited candidate. */
  events.length = 0;
  await clickInArticle("QA Edited Title", "Approve");
  await waitFor(
    `document.body.innerText.includes("Approved. Use Render clip to render it locally.")`,
    "approval message",
  );
  await sleep(600);
  snapshot = {
    articleText: await articleText("QA Edited Title"),
    pageHasApproved: (await snapshotPage()).text.includes("Approved"),
  };
  await shot("after-approve");
  record("approve", events);

  /* 7. Reject the second candidate with a reason. */
  events.length = 0;
  await waitFor(
    `!Array.from(${articleExpression("QA Candidate Two")}.querySelectorAll("button")).find((b) => b.textContent.trim() === "Reject").disabled`,
    "reject button enabled",
  );
  await clickInArticle("QA Candidate Two", "Reject");
  await waitFor(
    `${articleExpression("QA Candidate Two")}?.innerText.includes("Confirm reject")`,
    "reject form",
  );
  await setValueInArticle(
    "QA Candidate Two",
    'input[placeholder*="mid-sentence"]',
    "QA rejection reason",
  );
  await clickInArticle("QA Candidate Two", "Confirm reject");
  await waitFor(
    `document.body.innerText.includes("Rejected.")`,
    "rejection message",
  );
  await sleep(600);
  snapshot = {
    articleText: await articleText("QA Candidate Two"),
    bodyHasRejected: (await snapshotPage()).text.includes("Rejected"),
  };
  await shot("after-reject");
  record("reject", events);

  /* 8. Usage page. */
  await navigate(
    "/dashboard/usage",
    `document.body.innerText.includes("Dispatch is blocked")`,
  );
  await sleep(500);
  snapshot = await snapshotPage();
  await shot("usage");
  record("usage", events);
} finally {
  try {
    ws?.close();
  } catch {
    // ignore
  }
  chrome.kill();
}

console.log(JSON.stringify(results, null, 2));

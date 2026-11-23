/**
 * Logs in through the real Auth.js credentials flow and fetches /dashboard,
 * then reports what the page renders for the test upload. Prints no secrets.
 */
const BASE = "http://localhost:3000";
const email = process.argv[2];
const password = process.argv[3];
if (!email || !password) throw new Error("usage: dashboard-check.tmp.mjs <email> <password>");

const jar = new Map();

function storeCookies(res) {
  const raw = res.headers.getSetCookie ? res.headers.getSetCookie() : [];
  for (const c of raw) {
    const [pair] = c.split(";");
    const idx = pair.indexOf("=");
    if (idx > 0) jar.set(pair.slice(0, idx).trim(), pair.slice(idx + 1).trim());
  }
}

function cookieHeader() {
  return [...jar.entries()].map(([k, v]) => `${k}=${v}`).join("; ");
}

// 1. CSRF
const csrfRes = await fetch(`${BASE}/api/auth/csrf`, { headers: { cookie: cookieHeader() } });
storeCookies(csrfRes);
const { csrfToken } = await csrfRes.json();

// 2. Credentials sign-in
const body = new URLSearchParams({
  csrfToken,
  email,
  password,
  callbackUrl: `${BASE}/dashboard`,
});
const loginRes = await fetch(`${BASE}/api/auth/callback/credentials`, {
  method: "POST",
  headers: {
    "content-type": "application/x-www-form-urlencoded",
    cookie: cookieHeader(),
    "X-Auth-Return-Redirect": "1",
  },
  body,
  redirect: "manual",
});
storeCookies(loginRes);
console.log(`login: ${loginRes.status}`);

// 3. Dashboard
const dashRes = await fetch(`${BASE}/dashboard`, {
  headers: { cookie: cookieHeader() },
  redirect: "manual",
});
const html = await dashRes.text();
console.log(`dashboard: ${dashRes.status} (${html.length} bytes)`);

const text = html
  .replace(/<script[\s\S]*?<\/script>/gi, " ")
  .replace(/<style[\s\S]*?<\/style>/gi, " ")
  .replace(/<[^>]+>/g, " ")
  .replace(/&nbsp;/g, " ")
  .replace(/\s+/g, " ")
  .trim();

for (const needle of ["Processed", "clips", "STUB", ".mp4", "processed", "processing", "queued"]) {
  if (text.includes(needle)) {
    const at = text.indexOf(needle);
    console.log(`  found "${needle}": ...${text.slice(Math.max(0, at - 90), at + 90)}...`);
  }
}

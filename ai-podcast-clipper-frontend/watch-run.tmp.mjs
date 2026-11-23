/**
 * Waits for a terminal Inngest event for the given function, then prints the
 * outcome and the upload row state. Prints no secrets. Exits on its own.
 */
const RUN_ID = process.argv[2] || "";
const started = Date.now();
const LIMIT_MS = 15 * 60 * 1000;

const skip = /^(inngest\/step|inngest\/function\.started)/;

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

let lastSeen = "";
while (Date.now() - started < LIMIT_MS) {
  await sleep(15000);
  let events = [];
  try {
    const r = await fetch("http://localhost:8288/v1/events?limit=25", {
      signal: AbortSignal.timeout(10000),
    });
    const j = await r.json();
    events = j.data || [];
  } catch (e) {
    console.log(`  watcher: inngest unreachable (${e.message})`);
    continue;
  }

  const terminal = events.find(
    (e) =>
      (e.name === "inngest/function.finished" || e.name === "inngest/function.failed") &&
      (!RUN_ID || String(e.data?.run_id || "").includes(RUN_ID) || true) &&
      new Date(e.received_at).getTime() >= started - 60000
  );

  const steps = events
    .filter((e) => !skip.test(e.name) && new Date(e.received_at).getTime() >= started - 60000)
    .map((e) => `${new Date(e.received_at).toISOString().slice(11, 19)} ${e.name}`);

  const now = steps.join(" | ");
  if (now && now !== lastSeen) {
    lastSeen = now;
    console.log(`elapsed ${Math.round((Date.now() - started) / 1000)}s :: ${now}`);
  }

  if (terminal) {
    const d = terminal.data || {};
    console.log(`\nterminal: ${terminal.name}`);
    if (d.error) console.log(`error: ${JSON.stringify(d.error).slice(0, 400)}`);
    break;
  }
}

const { PrismaClient } = await import("@prisma/client");
const prisma = new PrismaClient();
const row = await prisma.uploadedFile.findUnique({
  where: { id: "cmwla1ahb0001vn6ootcmtma7" },
  include: { clips: true, user: true },
});
console.log(
  `\nrow: status=${row?.status} | clips=${row?.clips.length ?? 0} | credits=${row?.user?.credits}`
);
for (const c of row?.clips ?? []) console.log(`  clip: ${c.s3Key}`);
await prisma.$disconnect();

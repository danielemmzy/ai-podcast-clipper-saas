/**
 * Calls the Modal endpoint directly (no Inngest gateway in the path) so the
 * real wall-clock duration of a full run can be measured. Prints status codes
 * and timings only - never the endpoint token.
 */
const endpoint = process.env.PROCESS_VIDEO_ENDPOINT;
const token = process.env.PROCESS_VIDEO_ENDPOINT_AUTH;
const s3Key = "39f65115-6dc0-4629-a0d5-109599f6dfa2/original.mp4";

if (!endpoint || !token) throw new Error("endpoint/token missing from env");

const started = Date.now();
const tick = setInterval(() => {
  const s = Math.round((Date.now() - started) / 1000);
  console.log(`  ...still waiting ${s}s`);
}, 30000);

try {
  const res = await fetch(endpoint, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      authorization: `Bearer ${token}`,
    },
    body: JSON.stringify({ s3_key: s3Key }),
  });
  const body = await res.text();
  console.log(`status: ${res.status} | elapsed: ${((Date.now() - started) / 1000).toFixed(1)}s`);
  console.log(`body: ${body.slice(0, 300) || "(empty)"}`);
} catch (err) {
  console.log(`FAILED after ${((Date.now() - started) / 1000).toFixed(1)}s: ${err.name}: ${err.message}`);
} finally {
  clearInterval(tick);
}

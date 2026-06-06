// StreamSlush thumbnail grabber
// -----------------------------------------------------------------------------
// Every INTERVAL seconds, for each streamer:
//   1. Fetch https://kick.com/api/v2/channels/<user>  (fresh playback_url each time —
//      the URL carries a short-lived JWT, so we must NOT cache it)
//   2. If live, run ffmpeg to pull ONE frame from the HLS playback URL -> JPEG
//   3. Upload that JPEG to R2 at thumbs/<user>.jpg
//   4. If offline, leave the last image in place (stale-but-present) — the
//      frontend already hides offline cards, so a leftover image is harmless.
//
// Reliability choices:
//   - One streamer failing never aborts the cycle (per-user try/catch).
//   - ffmpeg has a hard timeout so a stalled stream can't wedge the loop.
//   - We re-fetch the channel JSON every cycle; we never reuse a playback URL.
//   - The loop runs forever; an unexpected throw is caught and we wait for the
//     next tick rather than crashing the process.
// -----------------------------------------------------------------------------

import { spawn } from "node:child_process";
import { S3Client, PutObjectCommand } from "@aws-sdk/client-s3";

// ── Config from environment ──────────────────────────────────────────────────
const STREAMERS = (process.env.STREAMERS ||
  "haddzy,trainwreckstv,sweetflips,classybeef,roshtein,thedoctor,auslots,generalqw77,maherco,kyootbot"
).split(",").map(s => s.trim()).filter(Boolean);

const INTERVAL_MS   = (parseInt(process.env.INTERVAL_SECONDS || "60", 10)) * 1000;
const FFMPEG_TIMEOUT_MS = (parseInt(process.env.FFMPEG_TIMEOUT_SECONDS || "20", 10)) * 1000;

const R2_BUCKET      = process.env.R2_BUCKET;
const R2_ENDPOINT    = process.env.R2_ENDPOINT;        // https://<accountid>.r2.cloudflarestorage.com
const R2_ACCESS_KEY  = process.env.R2_ACCESS_KEY_ID;
const R2_SECRET_KEY  = process.env.R2_SECRET_ACCESS_KEY;
const KEY_PREFIX     = process.env.KEY_PREFIX || "thumbs/";

const UA = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0 Safari/537.36";

for (const [k, v] of Object.entries({ R2_BUCKET, R2_ENDPOINT, R2_ACCESS_KEY, R2_SECRET_KEY })) {
  if (!v) { console.error(`Missing required env var: ${k}`); process.exit(1); }
}

const s3 = new S3Client({
  region: "auto",
  endpoint: R2_ENDPOINT,
  credentials: { accessKeyId: R2_ACCESS_KEY, secretAccessKey: R2_SECRET_KEY },
});

// ── Fetch fresh channel JSON, return playback_url if live ────────────────────
async function getPlaybackUrl(user) {
  const res = await fetch(`https://kick.com/api/v2/channels/${encodeURIComponent(user)}`, {
    headers: { "User-Agent": UA, "Accept": "application/json" },
  });
  if (!res.ok) throw new Error(`channel fetch ${res.status}`);
  const data = await res.json();
  if (!data.livestream) return null;          // offline
  if (!data.playback_url) return null;         // live but no stream URL (rare)
  return data.playback_url;
}

// ── Pull a single JPEG frame from the HLS stream via ffmpeg ──────────────────
function grabFrame(playbackUrl) {
  return new Promise((resolve, reject) => {
    // -i <hls>  read the stream
    // -frames:v 1   exactly one video frame
    // -q:v 5    decent JPEG quality (2=best .. 31=worst)
    // -f image2pipe -vcodec mjpeg pipe:1   write the JPEG to stdout
    const args = [
      "-loglevel", "error",
      "-user_agent", UA,
      "-i", playbackUrl,
      "-frames:v", "1",
      "-q:v", "5",
      "-f", "image2pipe",
      "-vcodec", "mjpeg",
      "pipe:1",
    ];
    const ff = spawn("ffmpeg", args, { stdio: ["ignore", "pipe", "pipe"] });

    const chunks = [];
    let stderr = "";
    const timer = setTimeout(() => { ff.kill("SIGKILL"); reject(new Error("ffmpeg timeout")); }, FFMPEG_TIMEOUT_MS);

    ff.stdout.on("data", c => chunks.push(c));
    ff.stderr.on("data", c => { stderr += c.toString(); });
    ff.on("error", err => { clearTimeout(timer); reject(err); });
    ff.on("close", code => {
      clearTimeout(timer);
      const buf = Buffer.concat(chunks);
      if (code === 0 && buf.length > 0) resolve(buf);
      else reject(new Error(`ffmpeg exit ${code}: ${stderr.slice(0, 300)}`));
    });
  });
}

async function uploadThumb(user, jpegBuffer) {
  await s3.send(new PutObjectCommand({
    Bucket: R2_BUCKET,
    Key: `${KEY_PREFIX}${user}.jpg`,
    Body: jpegBuffer,
    ContentType: "image/jpeg",
    CacheControl: "public, max-age=60",
  }));
}

async function processOne(user) {
  try {
    const playbackUrl = await getPlaybackUrl(user);
    if (!playbackUrl) { console.log(`${user}: offline, skipping`); return; }
    const frame = await grabFrame(playbackUrl);
    await uploadThumb(user, frame);
    console.log(`${user}: thumbnail updated (${frame.length} bytes)`);
  } catch (err) {
    console.error(`${user}: ${err.message}`);
  }
}

async function cycle() {
  console.log(`--- cycle start (${new Date().toISOString()}) ---`);
  // Sequential, not parallel: keeps memory/CPU flat and is plenty fast for ~10 streams.
  for (const user of STREAMERS) {
    await processOne(user);
  }
  console.log(`--- cycle done ---`);
}

async function main() {
  console.log(`Grabber starting. ${STREAMERS.length} streamers, every ${INTERVAL_MS / 1000}s.`);
  // Run immediately, then on an interval. Guard so a throw never kills the process.
  const tick = async () => { try { await cycle(); } catch (e) { console.error("cycle error:", e.message); } };
  await tick();
  setInterval(tick, INTERVAL_MS);
}

main();

// Standalone validation of an existing MP4 on the local R2 simulator.
// No remote R2 client or production credentials are used.
const fs = require("node:fs");
const path = require("node:path");
const crypto = require("node:crypto");
const { execFileSync, spawn } = require("node:child_process");
const { performance } = require("node:perf_hooks");

if (process.argv.length !== 4) {
  throw Error("Usage: node verify-faststart.cjs <LinguaScroll repo path> <input MP4>");
}
const repo = path.resolve(process.argv[2]);
const original = path.resolve(process.argv[3]);
const output = path.join(path.dirname(original), "faststart.mp4");
const pnpm = path.join(repo, "node_modules", ".pnpm");
const packageDir = fs.readdirSync(pnpm).find(name => name.startsWith("miniflare@"));
const { Miniflare } = require(path.join(pnpm, packageDir, "node_modules", "miniflare"));
const { chromium } = require(process.env.PLAYWRIGHT_MODULE || path.join(process.env.USERPROFILE, ".cache/codex-runtimes/codex-primary-runtime/dependencies/node/node_modules/playwright"));
const signingSecret = crypto.randomBytes(32).toString("hex");

function command(tool, args) {
  return execFileSync(tool, args, { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], maxBuffer: 16 * 1024 * 1024 });
}

function inspectAtoms(file) {
  const data = fs.readFileSync(file);
  const atoms = [];
  for (let offset = 0; offset + 8 <= data.length;) {
    const type = data.toString("ascii", offset + 4, offset + 8);
    let size = data.readUInt32BE(offset);
    if (size === 1) size = Number(data.readBigUInt64BE(offset + 8));
    if (size === 0) size = data.length - offset;
    if (size < 8 || offset + size > data.length) throw Error("Invalid atom size");
    atoms.push({ type, offset, size });
    offset += size;
  }
  return atoms;
}
function sha(file) {
  return crypto.createHash("sha256").update(fs.readFileSync(file)).digest("hex");
}
function probe(file) {
  return JSON.parse(command("ffprobe", ["-v", "error", "-show_entries",
    "format=duration:stream=codec_name,codec_type,width,height,pix_fmt,r_frame_rate,sample_rate,channels,duration",
    "-of", "json", file]));
}
function streamHash(file) {
  return command("ffmpeg", ["-v", "error", "-i", file, "-map", "0:v:0", "-map", "0:a:0", "-c", "copy", "-f", "streamhash", "-hash", "sha256", "-"]);
}
function signedURL(base, key) {
  const url = new URL(key, base);
  const exp = Math.floor(Date.now() / 1000) + 1200;
  const signature = crypto.createHmac("sha256", signingSecret).update(url.pathname + ":" + exp).digest("base64url");
  url.searchParams.set("exp", exp.toString());
  url.searchParams.set("sig", signature);
  return url.href;
}
function decodeFirstFrame(url) {
  return new Promise((resolve, reject) => {
    const start = performance.now();
    const proc = spawn("ffmpeg", ["-v", "error", "-i", url, "-an", "-frames:v", "1", "-f", "rawvideo", "-pix_fmt", "rgb24", "-"]);
    let first;
    let error = "";
    proc.stdout.on("data", () => { if (first === undefined) first = performance.now() - start; });
    proc.stderr.on("data", bytes => error += bytes);
    proc.on("error", reject);
    proc.on("close", code => code === 0 && first !== undefined ? resolve(first) : reject(Error(error || "Failed decoding first frame")));
  });
}
function seekDecode(url, seconds) {
  return new Promise((resolve, reject) => {
    const proc = spawn("ffmpeg", ["-v", "error", "-xerror", "-ss", seconds.toString(), "-i", url, "-t", "2",
      "-map", "0:v:0", "-map", "0:a:0", "-f", "null", "-"]);
    let error = "";
    proc.stderr.on("data", bytes => error += bytes);
    proc.on("error", reject);
    proc.on("close", code => code === 0 ? resolve() : reject(Error(error || "Seek decode failed")));
  });
}
async function browserTrial(browser, base, url, seekTime) {
  const context = await browser.newContext();
  try {
    const page = await context.newPage();
    const cdp = await context.newCDPSession(page);
    await cdp.send("Network.enable");
    await cdp.send("Network.setCacheDisabled", { cacheDisabled: true });
    // Fixed 10 Mbit/s download and 50ms latency for both files.
    await cdp.send("Network.emulateNetworkConditions", { offline: false, latency: 50, downloadThroughput: 1250000, uploadThroughput: 1250000 });
    await page.goto(base);
    return await page.evaluate(async ({ url, seekTime }) => {
      document.body.replaceChildren();
      const video = document.createElement("video");
      video.muted = true;
      video.playsInline = true;
      video.preload = "auto";
      document.body.append(video);
      let timeout;
      try {
        const started = performance.now();
        const firstFrame = new Promise((resolve, reject) => {
          timeout = setTimeout(() => reject(new Error("First frame timeout")), 45000);
          video.addEventListener("error", () => reject(new Error("Media error " + video.error?.code)), { once: true });
          video.requestVideoFrameCallback(() => resolve(performance.now() - started));
        });
        video.src = url;
        await video.play();
        const firstFrameMs = await firstFrame;
        clearTimeout(timeout);
        const seeked = new Promise((resolve, reject) => {
          timeout = setTimeout(() => reject(new Error("Seek timeout")), 45000);
          video.addEventListener("seeked", () => resolve(video.currentTime), { once: true });
        });
        video.currentTime = seekTime;
        const seekPosition = await seeked;
        return { firstFrameMs, seekPosition, duration: video.duration, width: video.videoWidth, height: video.videoHeight };
      } finally {
        clearTimeout(timeout);
        video.pause();
      }
    }, { url, seekTime });
  } finally {
    await context.close();
  }
}

(async () => {
  if (original === output) throw Error("Input cannot be output");
  command("ffmpeg", ["-y", "-v", "error", "-i", original, "-map", "0", "-c", "copy", "-movflags", "+faststart", output]);
  const before = inspectAtoms(original), after = inspectAtoms(output);
  const originalInfo = probe(original), transformed = probe(output);
  const duration = Number(originalInfo.format.duration);
  if (JSON.stringify(originalInfo) !== JSON.stringify(transformed)) throw Error("Media stream or duration changed");
  if (streamHash(original) !== streamHash(output)) throw Error("Encoded stream payload changed");
  if (after.find(a => a.type === "moov").offset >= after.find(a => a.type === "mdat").offset) throw Error("Fast Start check failed");
  const report = { sourceSha256: sha(original), faststartSha256: sha(output), before, after, metadata: originalInfo,
    streamHash: streamHash(original), stagingObjects: ["staging/original.mp4", "staging/faststart.mp4"], browser: [], decodedFirstFrameMs: [] };
  // Compiled Worker bundle from the repo's existing worker test build.
  // The iOS checkout's compiled worker includes the deployed suffix-range fix.
  const workerScript = process.env.WORKER_SCRIPT || path.join(repo, ".ios-build-work/apps/media-worker/.test-dist/index.js");
  const mf = new Miniflare({ host: "127.0.0.1", workers: [{ config: {
    name: "looplish-staging", type: "worker", compatibilityDate: "2024-09-23",
    manifest: { mainModule: "worker.js", modulesRoot: path.dirname(workerScript),
      modules: { "worker.js": { type: "esm", contents: fs.readFileSync(workerScript, "utf8") } } },
    env: { MEDIA_BUCKET: { type: "r2", name: "looplish-local-staging", dev: { remote: false } },
      MEDIA_URL_SIGNING_SECRET: { type: "text", value: signingSecret } }
  } }] });
  try {
    const base = (await mf.ready).href;
    const bucket = await mf.getR2Bucket("MEDIA_BUCKET");
    const urls = [];
    for (const [index, file] of [original, output].entries()) {
      const key = report.stagingObjects[index];
      await bucket.put(key, fs.readFileSync(file), { httpMetadata: { contentType: "video/mp4" } });
      const stored = await bucket.get(key);
      if (crypto.createHash("sha256").update(Buffer.from(await stored.arrayBuffer())).digest("hex") !== sha(file)) throw Error("Staging object mismatch");
      const url = signedURL(base, key);
      urls.push(url);
      const bytes = await fetch(url, { headers: { Range: "bytes=1000-2023" } });
      if (bytes.status !== 206 || (await bytes.arrayBuffer()).byteLength !== 1024) throw Error("Staging seek range failed");
      // Decode audio and video through the HTTP endpoint after seeking.
      await seekDecode(url, duration / 2);
    }
    report.seekDecode = "PASS (HTTP ranged playback at midpoint, video + audio)";
    for (let i = 0; i < 6; i++) {
      const index = i % 2;
      report.decodedFirstFrameMs.push({ kind: index ? "faststart" : "original", ms: await decodeFirstFrame(urls[index]) });
    }
    const browser = await chromium.launch({ executablePath: process.env.CHROME_PATH || "C:/Program Files/Google/Chrome/Application/chrome.exe", headless: true });
    try {
      for (let i = 0; i < 6; i++) {
        const index = i % 2;
        const trial = await browserTrial(browser, base, urls[index], duration / 2);
        if (Math.abs(trial.seekPosition - duration / 2) > 0.1) throw Error("Browser midpoint seek mismatch");
        report.browser.push({ kind: index ? "faststart" : "original", ...trial });
      }
    } catch(error) {
      report.browserError = String(error);
    } finally { await browser.close(); }
  } finally { await mf.dispose(); }
  fs.writeFileSync(path.join(path.dirname(original), "verification.json"), JSON.stringify(report, null, 2) + "\n");
  console.log(JSON.stringify(report, null, 2));
  if (report.browserError) process.exitCode = 1;
})().catch(error => { console.error(error); process.exitCode=1; });

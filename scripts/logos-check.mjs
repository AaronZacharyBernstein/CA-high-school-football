#!/usr/bin/env node
// Headless Chrome check of the Logos tab (spec 2026-10-01), on a 390 px
// touch phone and a 1280 px desktop. It builds the site twice into temporary
// folders (never web/dist): once from cahsfb-logos/, and once from sample
// logos it generates at run time (a white PNG on transparency, .jpg, .jpeg,
// WebP, an SVG with only a viewBox and one with a size, an SVG without
// xmlns, a name with punctuation, a PNG over 5 MB, case duplicates,
// same-name twins, a WebP named .png, two unsupported files and
// desktop.ini). Each build gets its own static server (the Worker's SPA
// fallback and revalidating cache headers; GET /api/* forwarded read-only to
// the live board, never /admin).
// It checks:
//   - the builds: exactly the expected [logos] warnings for the samples
//     (size, unsupported x2, mismatch, no xmlns, duplicates x2, nothing for
//     desktop.ini), the real build's warnings matching scanLogos, every
//     copy identical to its source with nothing else in dist/logos, and the
//     repo's web/dist untouched
//   - tabs Games, Prompts, Logos; no sideways scrolling and the header on
//     one row with all three tabs at 320, 360 and 390 px on every page
//   - the grid: every manifest logo in manifest order with its link, href
//     and image; the count; every image loading (all but the SVG without
//     xmlns, which must not); the column count; no name cut by the two-line
//     clamp
//   - search: case and punctuation ignored, the empty state and Clear
//     search, Enter opening the one match, the text surviving Games and back
//   - a tile opening the dialog as a new history entry (URL, title, image,
//     info line); Back, Forward, Close (through history), Escape on the
//     desktop and a backdrop click closing it; Back from a logo opened after
//     a visit to Games landing on the grid
//   - a double click on an outer-column tile (two quick taps on the phone,
//     and on the desktop also two quick single clicks) leaving the dialog
//     open, though its second click lands on the backdrop
//   - deep links: exact, case-insensitive and compact names, file-name links
//     for same-name twins, an unknown name's notice; closing a deep-linked
//     logo staying on the site
//   - Download on EVERY logo of both builds: "Preparing..." with no href
//     (aria-disabled) until the dialog has checked the file, then a blob:
//     link with the original file name whose bytes hash (crypto.subtle, in
//     the page) to the source file's SHA-256; the url itself serving those
//     bytes with the manifest's content type
//   - desktop Copy image: a PNG of the natural size on the clipboard (an SVG
//     2048 px on its long side), and what the page hands ClipboardItem
//     (wrapped to record it) a real PNG, a PNG logo's own bytes; no
//     Save/Share
//   - phone Save/Share (navigator.share stubbed to record): Preparing...
//     then Save/Share, no Copy image, exactly one File with the original
//     name, type and bytes, shared inside the tap's click (nothing awaited)
//   - the SVG without xmlns, which the browser cannot draw: its dialog says
//     so and still offers the checked original (Download, and Save/Share on
//     the phone), with no Copy image and no stale or error notice
//   - a dialog whose check of the file gets a 503 (the server fails that one
//     request, once): "Could not load the original file." with Try again,
//     no actions and the image still drawn; Try again brings the actions
//     back with the original bytes
//   - a slow link on the phone: the dialog's check of the PNG over 5 MB
//     sent at about 250 KB/s (the server slows that one request, once), so
//     it takes over 20 s in all while bytes keep coming: "Preparing..."
//     until the file is in, then Download and Save/Share with the original
//     bytes, and never "Could not load the original file."
//   - a logo removed from the server after the page loaded (its url then
//     gets index.html, as on the Worker): the dialog says it changed, with
//     Reload and no Download, Save/Share or Copy image, at 390 and 1280 px
//   - the Light/Dark toggle on the tiles and the dialog stage
//   - Games and Prompts still render; no console errors or exceptions (but
//     the one line each 503 above logs)
// Screenshots land in the output folder.
//
// Usage: node scripts/logos-check.mjs [outDir] [apiOrigin]
// Exits non-zero when a check fails. A check needing a logo the folder no
// longer has is reported as SKIP. LOGOS_CHECK_WEB=<copy>/web builds from the
// web/ folder of a full copy of the repo instead (to show a check fails on a
// planted bug): its vite.config.ts imports ../scripts/logos.mjs, so a copy
// of web/ alone cannot build. The real cahsfb-logos/ is still the one built
// and checked, and the "untouched" check watches this repo's web/dist as
// well as the copy's.
import { spawnSync } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { dirname, extname, isAbsolute, join, normalize, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { crc32, deflateSync } from "node:zlib";
import { launch, sleep } from "./cdp.mjs";
import { LOGOS_DIR, LOGOS_DIR_ENV, scanLogos } from "./logos.mjs";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const WEB = process.env.LOGOS_CHECK_WEB ? resolve(process.env.LOGOS_CHECK_WEB) : join(ROOT, "web");
const WEB_COPY = WEB !== join(ROOT, "web");
const VITE = join(WEB, "node_modules", "vite", "bin", "vite.js");
// Said before anything is built, so a wrong LOGOS_CHECK_WEB is not a page
// of failed build checks.
const stop = (why) => {
  console.error(`logos-check: ${why}`);
  process.exit(1);
};
if (WEB_COPY && !existsSync(join(WEB, "..", "scripts", "logos.mjs"))) {
  stop(`LOGOS_CHECK_WEB=${WEB} has no ../scripts/logos.mjs beside it: it must be the web/ folder of a full copy of the repo`);
}
if (!existsSync(VITE)) stop(`no vite at ${VITE}${WEB_COPY ? " (LOGOS_CHECK_WEB needs web/ with its node_modules)" : ""}`);
const OUT = resolve(process.argv[2] ?? mkdtempSync(join(tmpdir(), "hs-slate-logos-check-out-")));
const API = (process.argv[3] ?? "https://hs-slate.aaronbernstein2005.workers.dev").replace(/\/$/, "");
mkdirSync(OUT, { recursive: true });

// The info line and the title use a middle dot, the info line a times sign.
const DOT = String.fromCodePoint(0xb7);
const TIMES = String.fromCodePoint(0xd7);
const SEP = ` ${DOT} `;
const SVG = "image/svg+xml";
const LABEL = { "image/png": "PNG", "image/jpeg": "JPEG", "image/webp": "WebP", [SVG]: "SVG" };
const EXT_TYPE = { png: "image/png", jpg: "image/jpeg", jpeg: "image/jpeg", webp: "image/webp", svg: SVG };

const results = [];
const check = (name, ok, detail) => {
  results.push({ name, ok: ok === null ? null : !!ok, detail });
  const tag = ok === null ? "SKIP" : ok ? "PASS" : "FAIL";
  console.log(`${tag} ${name}${detail === undefined ? "" : `: ${JSON.stringify(detail)}`}`);
};

// ---------------------------------------------------------------------------
// Oracles written from the spec, independent of scripts/logos.mjs and the UI.

const sha256 = (bytes) => createHash("sha256").update(bytes).digest("hex");
const PNG_SIG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

// An SVG's first 64 KB as text: UTF-16 when its byte order mark says so,
// else UTF-8 (the build reads as far, so a long header still counts).
function svgHead(b) {
  const head = b.subarray(0, 64 * 1024);
  if (head[0] === 0xff && head[1] === 0xfe) return new TextDecoder("utf-16le").decode(head);
  if (head[0] === 0xfe && head[1] === 0xff) return new TextDecoder("utf-16be").decode(head);
  return head.toString("utf8");
}

function sniff(b) {
  if (b.length >= 8 && b.subarray(0, 8).equals(PNG_SIG)) return "image/png";
  if (b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff) return "image/jpeg";
  if (b.toString("latin1", 0, 4) === "RIFF" && b.toString("latin1", 8, 12) === "WEBP") return "image/webp";
  // The root may carry a namespace prefix (<svg:svg>).
  if (/<(?:[\w.-]+:)?svg[\s>/]/i.test(svgHead(b))) return SVG;
  return null;
}

// 1024 based: whole KB under 1 MB, else MB to one decimal.
function fmtBytes(n) {
  const MB = 1024 * 1024;
  if (n >= MB) return `${(n / MB).toFixed(1)} MB`;
  return `${n === 0 ? 0 : Math.max(1, Math.round(n / 1024))} KB`;
}

// The kind ("PNG", "WebP (file named .png)"), the pixel size ("1024 x 1024"
// with a times sign) or "vector" for an SVG, and the file size ("78 KB"),
// joined by middle dots.
function expectedInfo(l, size) {
  const kind = LABEL[l.type] + (EXT_TYPE[l.ext] !== l.type ? ` (file named .${l.ext})` : "");
  const dims = l.type === SVG ? "vector" : `${size[0]} ${TIMES} ${size[1]}`;
  return [kind, dims, fmtBytes(statSync(l.path).size)].join(SEP);
}

// What Copy image must put on the clipboard: the natural size, or for an
// SVG the long side at 2048 px (2048 x 2048 when it reports no size).
function copyDims(l, [w, h]) {
  if (l.type !== SVG) return [w, h];
  if (w > 0 && h > 0) {
    const s = 2048 / Math.max(w, h);
    return [Math.max(1, Math.round(w * s)), Math.max(1, Math.round(h * s))];
  }
  return [2048, 2048];
}

const hrefOf = (l) => "?" + new URLSearchParams({ page: "logos", logo: l.link }).toString();
const titleOf = (l) => `${l.name}${SEP}Logos${SEP}hs-slate`;
const LOGOS_TITLE = `Logos${SEP}hs-slate`;
const compact = (s) =>
  s.normalize("NFKD").replace(/\p{M}+/gu, "").toLowerCase().replace(/['`]/g, "").replace(/[^\p{L}\p{N}]+/gu, "");
const words = (q) =>
  q.normalize("NFKD").replace(/\p{M}+/gu, "").toLowerCase().replace(/['`]/g, "").replace(/[^\p{L}\p{N}]+/gu, " ").trim().split(" ").filter(Boolean);
const matches = (logos, q) => logos.filter((l) => words(q).every((w) => compact(l.name).includes(w))).map((l) => l.name);

const PT = "America/Los_Angeles";
const todayPt = new Intl.DateTimeFormat("en-CA", { timeZone: PT }).format(Date.now());
const addDays = (d, n) => {
  const [y, m, day] = d.split("-").map(Number);
  return new Date(Date.UTC(y, m - 1, day + n)).toISOString().slice(0, 10);
};

// ---------------------------------------------------------------------------
// Sample logos, made fresh on every run.

// A minimal PNG encoder: 8-bit RGB (3 channels) or RGBA (4), no row filters.
function encodePng(width, height, channels, pixels) {
  const chunk = (type, data) => {
    const len = Buffer.alloc(4);
    len.writeUInt32BE(data.length);
    const body = Buffer.concat([Buffer.from(type, "ascii"), data]);
    const crc = Buffer.alloc(4);
    crc.writeUInt32BE(crc32(body));
    return Buffer.concat([len, body, crc]);
  };
  const stride = width * channels;
  const raw = Buffer.alloc((stride + 1) * height);
  for (let y = 0; y < height; y++) pixels.copy(raw, y * (stride + 1) + 1, y * stride, (y + 1) * stride);
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8;
  ihdr[9] = channels === 4 ? 6 : 2;
  return Buffer.concat([PNG_SIG, chunk("IHDR", ihdr), chunk("IDAT", deflateSync(raw)), chunk("IEND", Buffer.alloc(0))]);
}

// A white five-point star on a transparent background (4 samples a pixel,
// so the edges are smooth): invisible on white, the toggle's reason to be.
function whiteStar(size) {
  const pts = [];
  for (let i = 0; i < 10; i++) {
    const r = i % 2 ? size * 0.19 : size * 0.46;
    const a = -Math.PI / 2 + (i * Math.PI) / 5;
    pts.push([size / 2 + r * Math.cos(a), size * 0.53 + r * Math.sin(a)]);
  }
  const inside = (x, y) => {
    let c = false;
    for (let i = 0, j = pts.length - 1; i < pts.length; j = i++) {
      const [xi, yi] = pts[i];
      const [xj, yj] = pts[j];
      if (yi > y !== yj > y && x < ((xj - xi) * (y - yi)) / (yj - yi) + xi) c = !c;
    }
    return c;
  };
  const px = Buffer.alloc(size * size * 4);
  for (let y = 0; y < size; y++) {
    for (let x = 0; x < size; x++) {
      let n = 0;
      for (const [dx, dy] of [[0.25, 0.25], [0.75, 0.25], [0.25, 0.75], [0.75, 0.75]]) if (inside(x + dx, y + dy)) n++;
      if (!n) continue;
      const o = (y * size + x) * 4;
      px[o] = px[o + 1] = px[o + 2] = 255;
      px[o + 3] = Math.round((255 * n) / 4);
    }
  }
  return encodePng(size, size, 4, px);
}

// Drawn in Chrome and encoded by canvas.toBlob: JPEG and WebP need a real
// encoder. Each draw is page code with ctx, W and H in scope.
const TEXT = (color, px, text, x, y) =>
  `ctx.fillStyle = "${color}"; ctx.font = "bold ${px}px Arial, sans-serif"; ctx.textAlign = "center"; ctx.textBaseline = "middle"; ctx.fillText(${JSON.stringify(text)}, ${x}, ${y});`;
const RENDERS = [
  {
    file: "Navy Shield.jpg",
    type: "image/jpeg",
    w: 600,
    h: 720,
    draw: `ctx.fillStyle = "#ffffff"; ctx.fillRect(0, 0, W, H);
      ctx.beginPath(); ctx.moveTo(70, 60); ctx.lineTo(530, 60); ctx.lineTo(530, 380); ctx.quadraticCurveTo(530, 600, 300, 680); ctx.quadraticCurveTo(70, 600, 70, 380); ctx.closePath();
      ctx.fillStyle = "#1e3a8a"; ctx.fill(); ctx.lineWidth = 18; ctx.strokeStyle = "#facc15"; ctx.stroke();
      ${TEXT("#facc15", 190, "NS", 300, 350)}`,
  },
  {
    file: "Green Circle.jpeg",
    type: "image/jpeg",
    w: 500,
    h: 500,
    draw: `ctx.fillStyle = "#f4f4f5"; ctx.fillRect(0, 0, W, H);
      ctx.fillStyle = "#15803d"; ctx.beginPath(); ctx.arc(250, 250, 215, 0, Math.PI * 2); ctx.fill();
      ${TEXT("#ffffff", 150, "GC", 250, 258)}`,
  },
  {
    file: "Purple Diamond.webp",
    type: "image/webp",
    w: 480,
    h: 480,
    draw: `ctx.fillStyle = "#7e22ce"; ctx.beginPath(); ctx.moveTo(240, 16); ctx.lineTo(464, 240); ctx.lineTo(240, 464); ctx.lineTo(16, 240); ctx.closePath(); ctx.fill();
      ${TEXT("#f5d0fe", 120, "PD", 240, 248)}`,
  },
  {
    file: "mater dei.webp",
    type: "image/webp",
    w: 420,
    h: 420,
    draw: `ctx.lineWidth = 36; ctx.strokeStyle = "#b91c1c"; ctx.beginPath(); ctx.arc(210, 210, 180, 0, Math.PI * 2); ctx.stroke();
      ${TEXT("#b91c1c", 150, "md", 210, 220)}`,
  },
  {
    file: "Mislabeled.png",
    type: "image/webp",
    w: 360,
    h: 300,
    draw: `ctx.fillStyle = "#0d9488"; ctx.beginPath(); ctx.moveTo(180, 12); ctx.lineTo(348, 288); ctx.lineTo(12, 288); ctx.closePath(); ctx.fill();
      ${TEXT("#ccfbf1", 120, "?", 180, 200)}`,
  },
  {
    file: "Mater Dei.png",
    type: "image/png",
    w: 400,
    h: 440,
    draw: `ctx.beginPath(); ctx.moveTo(40, 30); ctx.lineTo(360, 30); ctx.lineTo(360, 230); ctx.quadraticCurveTo(360, 380, 200, 420); ctx.quadraticCurveTo(40, 380, 40, 230); ctx.closePath();
      ctx.fillStyle = "#991b1b"; ctx.fill();
      ${TEXT("#fde68a", 140, "MD", 200, 210)}`,
  },
  {
    file: "Twin.png",
    type: "image/png",
    w: 300,
    h: 300,
    draw: `ctx.fillStyle = "#0284c7"; ctx.beginPath(); ctx.roundRect(20, 20, 260, 260, 48); ctx.fill();
      ${TEXT("#e0f2fe", 170, "T", 150, 160)}`,
  },
  {
    file: "St. Mary's Prep.png",
    type: "image/png",
    w: 640,
    h: 400,
    draw: `ctx.fillStyle = "#7f1d1d"; ctx.beginPath(); ctx.roundRect(16, 16, 608, 368, 56); ctx.fill();
      ctx.lineWidth = 14; ctx.strokeStyle = "#fbbf24"; ctx.stroke();
      ${TEXT("#fbbf24", 180, "SMP", 320, 210)}`,
  },
];

// The one sample the browser cannot draw.
const UNDRAWABLE = "No Namespace.svg";

const SVGS = {
  // Only a viewBox: no natural size of its own.
  "Orange Vector.svg":
    '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 300 200"><rect x="8" y="8" width="284" height="184" rx="28" fill="#f97316"/><path d="M70 160 L150 40 L230 160 Z" fill="#fff7ed"/></svg>\n',
  "Sized Vector.svg":
    '<?xml version="1.0" encoding="UTF-8"?>\n<!-- A vector with a width and a height. -->\n<svg xmlns="http://www.w3.org/2000/svg" width="240" height="160" viewBox="0 0 240 160"><rect width="240" height="160" rx="20" fill="#1d4ed8"/><circle cx="120" cy="80" r="52" fill="#fef08a"/></svg>\n',
  "Twin.svg":
    '<svg xmlns="http://www.w3.org/2000/svg" width="200" height="200" viewBox="0 0 200 200"><circle cx="100" cy="100" r="92" fill="#16a34a"/><text x="100" y="128" font-family="Arial, sans-serif" font-size="96" font-weight="700" text-anchor="middle" fill="#f0fdf4">T</text></svg>\n',
  // No xmlns, as when an SVG is copied out of a web page: the build ships it
  // (with a warning), and browsers will not draw it as an image.
  [UNDRAWABLE]:
    '<svg viewBox="0 0 200 100" width="200" height="100"><rect x="6" y="6" width="188" height="88" rx="16" fill="#be123c"/><circle cx="100" cy="50" r="28" fill="#fff1f2"/></svg>\n',
};

// The 14 images the sample build must ship (file -> type of its bytes), in
// manifest order.
const SAMPLE_MANIFEST = [
  ["Big Logo.png", "image/png"],
  ["Green Circle.jpeg", "image/jpeg"],
  ["Mater Dei.png", "image/png"],
  ["mater dei.webp", "image/webp"],
  ["Mislabeled.png", "image/webp"],
  ["Navy Shield.jpg", "image/jpeg"],
  [UNDRAWABLE, SVG],
  ["Orange Vector.svg", SVG],
  ["Purple Diamond.webp", "image/webp"],
  ["Sized Vector.svg", SVG],
  ["St. Mary's Prep.png", "image/png"],
  ["Twin.png", "image/png"],
  ["Twin.svg", SVG],
  ["White Star.png", "image/png"],
];

async function makeSamples(dir) {
  mkdirSync(dir, { recursive: true });
  const browser = await launch();
  try {
    const page = await browser.newPage();
    await page.init();
    for (const r of RENDERS) {
      const out = await page.eval(`(async () => {
        const c = document.createElement("canvas");
        c.width = ${r.w};
        c.height = ${r.h};
        const ctx = c.getContext("2d");
        const W = ${r.w}, H = ${r.h};
        ${r.draw}
        const blob = await new Promise((res) => c.toBlob(res, ${JSON.stringify(r.type)}, 0.92));
        const u8 = new Uint8Array(await blob.arrayBuffer());
        let s = "";
        for (let i = 0; i < u8.length; i += 0x8000) s += String.fromCharCode(...u8.subarray(i, i + 0x8000));
        return { type: blob.type, b64: btoa(s) };
      })()`);
      const bytes = Buffer.from(out.b64, "base64");
      // Chrome falls back to PNG for a type it cannot encode.
      if (out.type !== r.type || sniff(bytes) !== r.type) throw new Error(`${r.file}: Chrome encoded ${out.type}, not ${r.type}`);
      writeFileSync(join(dir, r.file), bytes);
    }
  } finally {
    await browser.close();
  }
  writeFileSync(join(dir, "White Star.png"), whiteStar(512));
  // Random pixels do not compress, so this stays over the 5 MB guideline.
  const big = encodePng(1400, 1400, 3, randomBytes(1400 * 1400 * 3));
  if (big.length <= 5 * 1024 * 1024) throw new Error(`Big Logo.png is only ${big.length} bytes`);
  writeFileSync(join(dir, "Big Logo.png"), big);
  for (const [file, text] of Object.entries(SVGS)) writeFileSync(join(dir, file), text);
  writeFileSync(join(dir, "notes.txt"), "Logo notes: not an image.\n");
  // The classic 1 x 1 GIF: a real image, but not a supported type.
  writeFileSync(join(dir, "anim.gif"), Buffer.from("47494638396101000100800000ffffff00000021f90401000000002c00000000010001000002024401003b", "hex"));
  writeFileSync(join(dir, "desktop.ini"), "[.ShellClassInfo]\r\nIconIndex=0\r\n");
}

// ---------------------------------------------------------------------------
// Builds and servers.

function build(logosDir, outDir) {
  const env = { ...process.env };
  // Test-runner and build variables must not leak into the bundle.
  for (const key of Object.keys(env)) {
    if (key === LOGOS_DIR_ENV || key === "NODE_ENV" || key.startsWith("VITE")) delete env[key];
  }
  if (logosDir) env[LOGOS_DIR_ENV] = logosDir;
  // A repo copy's cahsfb-logos/ may be missing or behind, and the checks
  // read the real one: name it.
  else if (WEB_COPY) env[LOGOS_DIR_ENV] = LOGOS_DIR;
  const r = spawnSync(process.execPath, [VITE, "build", "--outDir", outDir, "--emptyOutDir"], { cwd: WEB, env, encoding: "utf8", timeout: 300000 });
  const output = `${r.stdout ?? ""}\n${r.stderr ?? ""}`.replace(/\x1b\[[0-9;]*m/g, "");
  const lines = output.split(/\r?\n/).filter((l) => l.includes("[logos]"));
  const warnings = lines.map((l) => /\[logos\] WARNING: (.*)$/.exec(l)?.[1]?.trim()).filter(Boolean);
  return { ok: r.status === 0, status: r.status, error: r.error ? String(r.error) : undefined, output, lines, warnings };
}

// Every copy byte for byte equal to its source, and nothing else there.
function compareCopies(logos, outDir) {
  const bad = [];
  const urls = new Set(logos.map((l) => l.url));
  for (const l of logos) {
    let copy;
    try {
      copy = readFileSync(join(outDir, l.url));
    } catch {
      bad.push(`${l.file}: ${l.url} missing`);
      continue;
    }
    if (Buffer.compare(copy, readFileSync(l.path)) !== 0) bad.push(`${l.file}: ${l.url} differs`);
  }
  let files = [];
  try {
    files = readdirSync(join(outDir, "logos"));
  } catch {}
  for (const f of files) if (!urls.has(`/logos/${f}`)) bad.push(`extra file /logos/${f}`);
  return { bad, files: files.length, urls: urls.size };
}

// web/dist as it is now (names, sizes, times), to show the check left it alone.
function snapshot(dir) {
  if (!existsSync(dir)) return "absent";
  const out = [];
  const walk = (d) => {
    for (const e of readdirSync(d, { withFileTypes: true })) {
      const p = join(d, e.name);
      if (e.isDirectory()) walk(p);
      else {
        const s = statSync(p);
        out.push(`${relative(dir, p)}|${s.size}|${s.mtimeMs}`);
      }
    }
  };
  walk(dir);
  return out.sort().join("\n");
}

const MIME = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".webp": "image/webp",
  ".svg": "image/svg+xml",
};
const apiCache = new Map();
async function api(pathAndQuery) {
  if (!apiCache.has(pathAndQuery)) {
    const r = await fetch(API + pathAndQuery);
    apiCache.set(pathAndQuery, { status: r.status, type: r.headers.get("content-type") ?? "application/json", body: Buffer.from(await r.arrayBuffer()) });
  }
  return apiCache.get(pathAndQuery);
}

// One build with the Worker's SPA fallback; /api GETs go to the live board,
// read-only, and /admin goes nowhere. failOnce(path, status): the next
// fetch() of that path from a page (Sec-Fetch-Dest: empty, so never an
// <img>) gets that status instead; hits(path) counts the ones that did.
// slowOnce(path, rate): the next such fetch() gets the whole file at rate
// bytes a second; slowed(path) lists each one sent (size, bytes sent,
// milliseconds from headers to the last byte, cut off by the browser).
async function serve(dist) {
  const faults = new Map();
  const slows = new Map();
  const server = createServer(async (req, res) => {
    try {
      const url = new URL(req.url, "http://local");
      if (url.pathname === "/admin" || url.pathname.startsWith("/admin/")) return res.writeHead(404).end();
      const fault = faults.get(url.pathname);
      if (fault?.left > 0 && req.headers["sec-fetch-dest"] === "empty") {
        fault.left--;
        fault.hits++;
        return res.writeHead(fault.status, { "content-type": "text/plain; charset=utf-8", "cache-control": "no-store" }).end("Service Unavailable\n");
      }
      if (url.pathname.startsWith("/api/")) {
        if (req.method !== "GET") return res.writeHead(405).end();
        const c = await api(url.pathname + url.search);
        res.writeHead(c.status, { "content-type": c.type, "cache-control": "no-store" });
        return res.end(c.body);
      }
      let file = join(dist, normalize(decodeURIComponent(url.pathname)));
      const rel = relative(dist, file);
      if (!rel || rel.startsWith("..") || isAbsolute(rel)) file = join(dist, "index.html");
      let st;
      try {
        st = statSync(file);
        if (st.isDirectory()) throw new Error("a folder");
      } catch {
        file = join(dist, "index.html");
        st = statSync(file);
      }
      // The Worker's assets: revalidated on every use (304 while the ETag
      // matches), so a url that has gone gets index.html, not a cached copy.
      const etag = `"${st.size.toString(16)}-${Math.round(st.mtimeMs).toString(16)}"`;
      const headers = { "content-type": MIME[extname(file).toLowerCase()] ?? "application/octet-stream", "cache-control": "public, max-age=0, must-revalidate", etag };
      // A slowed fetch gets the whole file even when its ETag matches: a
      // 304 would let the browser's cached copy answer it at full speed.
      const slow = slows.get(url.pathname);
      if (slow?.left > 0 && req.headers["sec-fetch-dest"] === "empty") {
        slow.left--;
        const body = readFileSync(file);
        const sent = { size: body.length, sent: 0, ms: null, cut: false };
        slow.sent.push(sent);
        let closed = false;
        res.on("close", () => {
          closed = true;
          if (sent.sent < body.length) sent.cut = true;
        });
        const start = Date.now();
        res.writeHead(200, { ...headers, "content-length": body.length });
        // A tenth of the rate every tenth of a second.
        const step = Math.max(1, Math.round(slow.rate / 10));
        while (!closed && sent.sent < body.length) {
          const end = Math.min(body.length, sent.sent + step);
          res.write(body.subarray(sent.sent, end));
          sent.sent = end;
          if (end < body.length) await sleep(100);
        }
        if (!closed) {
          res.end();
          sent.ms = Date.now() - start;
        }
        return;
      }
      if (req.headers["if-none-match"] === etag) return res.writeHead(304, headers).end();
      res.writeHead(200, headers);
      res.end(readFileSync(file));
    } catch (err) {
      res.writeHead(500).end(String(err));
    }
  });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  return {
    server,
    base: `http://127.0.0.1:${server.address().port}`,
    failOnce: (path, status) => faults.set(path, { status, left: 1, hits: 0 }),
    hits: (path) => faults.get(path)?.hits ?? 0,
    slowOnce: (path, rate) => slows.set(path, { rate, left: 1, sent: [] }),
    slowed: (path) => (slows.get(path)?.sent ?? []).map((s) => ({ ...s })),
  };
}

// ---------------------------------------------------------------------------
// The browser side.

// Phones: navigator.share and canShare record instead of opening a sheet,
// and every state the Save/Share button passes through is noted. inClick:
// whether share() ran inside a click's dispatch. iOS opens the sheet only
// from there, and Chrome's userActivation outlives an await by seconds, so
// "active" alone would pass a share made after a fetch.
const SHARE_STUB = `(() => {
  const calls = (window.__shareCalls = []);
  const seen = (window.__shareSeen = []);
  window.__inClick = false;
  window.addEventListener("click", () => {
    window.__inClick = true;
    setTimeout(() => (window.__inClick = false));
  }, true);
  Object.defineProperty(navigator, "canShare", {
    configurable: true,
    value: (data) => !!data && Array.isArray(data.files) && data.files.length > 0 && data.files.every((f) => f instanceof File),
  });
  Object.defineProperty(navigator, "share", {
    configurable: true,
    value: (data) => {
      calls.push({ data, active: navigator.userActivation ? navigator.userActivation.isActive : null, inClick: window.__inClick, event: window.event?.type ?? null });
      return Promise.resolve();
    },
  });
  const note = () => {
    const b = document.querySelector('[data-logo-dialog] [data-action="share"]');
    const s = b ? (b.disabled ? "disabled:" : "enabled:") + b.textContent.trim() : "none";
    if (seen[seen.length - 1] !== s) seen.push(s);
  };
  new MutationObserver(note).observe(document, { subtree: true, childList: true, characterData: true, attributes: true });
})();`;

// Every page: each state the dialog's Download link passes through, as
// "<text>|<no href, blob or the href>|<aria-disabled or enabled>".
const DOWNLOAD_STUB = `(() => {
  const seen = (window.__dlSeen = []);
  const note = () => {
    const a = document.querySelector('[data-logo-dialog] [data-action="download"]');
    let s = "none";
    if (a) {
      const href = a.getAttribute("href");
      s = [a.textContent.trim(), href === null ? "no href" : href.startsWith("blob:") ? "blob" : href, a.getAttribute("aria-disabled") === "true" ? "aria-disabled" : "enabled"].join("|");
    }
    if (seen[seen.length - 1] !== s) seen.push(s);
  };
  new MutationObserver(note).observe(document, { subtree: true, childList: true, characterData: true, attributes: true });
})();`;
const DL_PREPARING = "Preparing...|no href|aria-disabled";
const DL_READY = "Download|blob|enabled";

// Desktops: ClipboardItem still works, but records the PNG the page hands
// it (type, size, first bytes, SHA-256, decoded size). Chrome re-encodes
// clipboard images on write, so reading the clipboard back cannot tell
// WebP or JPEG bytes labeled image/png, or a redrawn PNG, from the original.
const CLIPBOARD_STUB = `(() => {
  const Real = window.ClipboardItem;
  if (typeof Real !== "function") return;
  const writes = (window.__clipWrites = []);
  const hex = (u8) => [...u8].map((b) => b.toString(16).padStart(2, "0")).join("");
  window.ClipboardItem = new Proxy(Real, {
    construct(target, args) {
      const items = args[0] ?? {};
      if ("image/png" in items) {
        const rec = { done: false };
        writes.push(rec);
        Promise.resolve(items["image/png"]).then(async (blob) => {
          const buf = await blob.arrayBuffer();
          let w = -1, h = -1;
          try {
            const bmp = await createImageBitmap(blob);
            w = bmp.width;
            h = bmp.height;
          } catch {}
          Object.assign(rec, { type: blob.type, size: buf.byteLength, head: hex(new Uint8Array(buf, 0, Math.min(8, buf.byteLength))), sha: hex(new Uint8Array(await crypto.subtle.digest("SHA-256", buf))), w, h, done: true });
        }, (err) => Object.assign(rec, { error: String(err), done: true }));
      }
      return Reflect.construct(target, args);
    },
  });
})();`;

const KEYS = {
  Escape: { code: "Escape", windowsVirtualKeyCode: 27 },
  Enter: { code: "Enter", windowsVirtualKeyCode: 13, text: "\r" },
};
const DIALOG = "[data-logo-dialog]";
// LogosPage's OPEN_GRACE_MS: how long after opening the dialog ignores a
// backdrop click.
const OPEN_GRACE_MS = 400;
const SEARCH = '#logos-page input[type="search"]';
const TILES = "[data-logo-grid] > li > a[data-logo]";
// The toolbar's group comes first in the document; the dialog has its own.
const BAR_BG = '#logos-page [aria-label="Logo background"]';
const DIALOG_BG = `${DIALOG} [aria-label="Logo background"]`;
const cssStr = (s) => s.replace(/[\\"]/g, "\\$&");
const tileSel = (l) => `a[data-logo="${cssStr(l.link)}"]`;

// allow(url, text): excuses the one console error a check provokes on
// purpose (the 503 it asked the server for).
function kit(page, mode, allow) {
  const ev = (js) => page.eval(js);
  const waitFor = async (js, ms = 15000) => {
    const end = Date.now() + ms;
    while (Date.now() < end) {
      try {
        if (await ev(js)) return true;
      } catch {}
      await sleep(100);
    }
    return false;
  };
  const center = (sel) =>
    ev(`(() => { const el = document.querySelector(${JSON.stringify(sel)}); if (!el) return null; el.scrollIntoView({ block: "center" }); const r = el.getBoundingClientRect(); return { x: r.x + r.width / 2, y: r.y + r.height / 2 }; })()`);
  // A finger on the phone, the mouse on the desktop.
  const pressAt = async ({ x, y }) => {
    if (mode === "phone") {
      await page.send("Input.dispatchTouchEvent", { type: "touchStart", touchPoints: [{ x, y }] });
      await page.send("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] });
    } else {
      for (const type of ["mousePressed", "mouseReleased"]) {
        await page.send("Input.dispatchMouseEvent", { type, x, y, button: "left", clickCount: 1 });
      }
    }
    await sleep(250);
  };
  // Measured again until it stops moving: a tap aimed at a button still
  // sliding in (the phone's sheet) lands where it used to be.
  const press = async (sel) => {
    let pt = await center(sel);
    for (let i = 0; pt && i < 20; i++) {
      await sleep(50);
      const again = await center(sel);
      if (again && again.x === pt.x && again.y === pt.y) break;
      pt = again;
    }
    if (!pt) throw new Error(`no element ${sel}`);
    await sleep(50);
    await pressAt(pt);
  };
  const key = async (name) => {
    const k = KEYS[name];
    await page.send("Input.dispatchKeyEvent", { type: "keyDown", key: name, ...k });
    await page.send("Input.dispatchKeyEvent", { type: "keyUp", key: name, code: k.code, windowsVirtualKeyCode: k.windowsVirtualKeyCode });
    await sleep(250);
  };
  const state = () =>
    ev(`(() => {
      const d = document.querySelector(${JSON.stringify(DIALOG)});
      const img = d?.querySelector("[data-logo-image]");
      return {
        open: !!d?.open,
        name: d?.querySelector("#logo-dialog-title")?.textContent ?? null,
        url: location.search,
        href: location.href,
        title: document.title,
        len: history.length,
        img: img ? { src: img.getAttribute("src"), alt: img.getAttribute("alt"), ok: img.complete && img.naturalWidth > 0 } : null,
        info: d?.querySelector("[data-logo-info]")?.textContent ?? null,
      };
    })()`);
  // The dialog done moving too: it slides in for 200 ms, and its controls
  // are only where they are measured once it stops.
  const SETTLED = `document.querySelector(${JSON.stringify(DIALOG)}).getAnimations({ subtree: true }).every((a) => a.playState === "finished")`;
  const settled = () => waitFor(SETTLED, 5000);
  // drawn: false for a file this browser cannot draw, whose image must end
  // up broken (complete with no size) instead.
  const waitOpen = (l, ms = 20000, drawn = true) =>
    waitFor(
      `(() => { const d = document.querySelector(${JSON.stringify(DIALOG)}); const img = d?.querySelector("[data-logo-image]"); return !!d?.open && d.querySelector("#logo-dialog-title")?.textContent === ${JSON.stringify(l.name)} && img?.getAttribute("src") === ${JSON.stringify(l.url)} && img.complete && img.naturalWidth ${drawn ? ">" : "==="} 0 && ${SETTLED}; })()`,
      ms,
    );
  const waitClosed = () => waitFor(`!document.querySelector(${JSON.stringify(DIALOG)})?.open`, 10000);
  const waitInfo = (want) => waitFor(`document.querySelector("${DIALOG} [data-logo-info]")?.textContent === ${JSON.stringify(want)}`, 8000);
  const gridReady = () => waitFor(`document.querySelectorAll(${JSON.stringify(TILES)}).length > 0 || !!document.querySelector("[data-logo-empty]")`);
  const shown = () => ev(`[...document.querySelectorAll(${JSON.stringify(TILES)})].map((a) => a.querySelector("span")?.textContent ?? "")`);
  const count = () => ev(`document.querySelector("[data-logo-count]")?.textContent ?? null`);
  const pageTab = () => ev(`[...document.querySelectorAll('[aria-label="Page"] button')].find((b) => b.getAttribute("aria-pressed") === "true")?.textContent ?? null`);
  const gridBg = () =>
    ev(`(() => { const t = [...document.querySelectorAll("[data-logo-grid] [data-bg]")]; const cs = getComputedStyle(t[0]); const on = [...document.querySelector(${JSON.stringify(BAR_BG)}).querySelectorAll("button")].find((b) => b.getAttribute("aria-pressed") === "true"); return { bgs: [...new Set(t.map((x) => x.dataset.bg))], look: cs.backgroundColor + " | " + cs.backgroundImage, pressed: on?.textContent.trim() ?? null }; })()`);
  const stageBg = () =>
    ev(`(() => { const s = document.querySelector("${DIALOG} [data-bg]"); const cs = getComputedStyle(s); return { bg: s.dataset.bg, look: cs.backgroundColor + " | " + cs.backgroundImage }; })()`);
  // Each url's natural size, from a fresh Image (not the dialog's own).
  const naturalSizes = async (logos) =>
    Object.fromEntries(
      await ev(`Promise.all(${JSON.stringify(logos.map((l) => l.url))}.map((u) => new Promise((res) => { const i = new Image(); i.onload = () => res([u, [i.naturalWidth, i.naturalHeight]]); i.onerror = () => res([u, [-1, -1]]); i.src = u; })))`),
    );
  // Scrolls every tile into view (they load lazily) and waits for each.
  const loadAllTiles = () =>
    ev(`(async () => {
      const imgs = [...document.querySelectorAll("[data-logo-grid] img")];
      const bad = [];
      for (const img of imgs) {
        img.scrollIntoView({ block: "center" });
        const ok = await new Promise((res) => {
          if (img.complete && img.getAttribute("src")) return res(img.naturalWidth > 0);
          const t = setTimeout(() => res(false), 15000);
          img.addEventListener("load", () => { clearTimeout(t); res(img.naturalWidth > 0); }, { once: true });
          img.addEventListener("error", () => { clearTimeout(t); res(false); }, { once: true });
        });
        if (!ok) bad.push(img.getAttribute("src"));
      }
      window.scrollTo(0, 0);
      return { n: imgs.length, bad };
    })()`);
  const goto = (url) => page.goto(url);
  const shot = (file, full = false) => page.shot(join(OUT, file), { full });
  return { page, mode, allow, ev, waitFor, press, pressAt, key, state, settled, waitOpen, waitClosed, waitInfo, gridReady, shown, count, pageTab, gridBg, stageBg, naturalSizes, loadAllTiles, goto, shot };
}

// Opens a logo from its tile with a real tap or click.
async function openTile(k, l, drawn = true) {
  await k.ev(`window.scrollTo(0, 0), true`);
  await k.press(tileSel(l));
  return k.waitOpen(l, 20000, drawn);
}

// Closes whatever is open through the Close button and waits.
async function closeDialog(k) {
  if (!(await k.ev(`!!document.querySelector(${JSON.stringify(DIALOG)})?.open`))) return true;
  await k.press(`${DIALOG} [data-action="close"]`);
  return k.waitClosed();
}

const naturalOf = (sizes, l) => sizes[l.url] ?? [-1, -1];

// The grid against the manifest, its images, columns and names. undrawable:
// the files whose images must fail to draw.
async function gridChecks(k, T, logos, { clampCheck, undrawable = [] }) {
  const n = logos.length;
  const grid = await k.ev(
    `[...document.querySelectorAll(${JSON.stringify(TILES)})].map((a) => ({ link: a.dataset.logo, href: a.getAttribute("href"), name: a.querySelector("span")?.textContent ?? "", src: a.querySelector("img")?.getAttribute("src") ?? null, alt: a.querySelector("img")?.getAttribute("alt") }))`,
  );
  const bad = [];
  logos.forEach((l, i) => {
    const g = grid[i];
    const want = { link: l.link, href: hrefOf(l), name: l.name, src: l.url };
    if (!g || g.link !== want.link || g.href !== want.href || g.name !== want.name || g.src !== want.src) bad.push({ i, want, got: g });
  });
  check(T(`the grid shows all ${n} manifest logos in manifest order (name, link, href, image url)`), grid.length === n && bad.length === 0, bad.length ? bad.slice(0, 4) : { tiles: grid.length });
  const collator = new Intl.Collator("en", { sensitivity: "base", numeric: true });
  const names = grid.map((g) => g.name);
  check(T("names are in alphabetical order"), names.every((x, i) => i === 0 || collator.compare(names[i - 1], x) <= 0));
  const c = await k.count();
  check(T(`the count reads "${n} ${n === 1 ? "logo" : "logos"}"`), c === `${n} ${n === 1 ? "logo" : "logos"}`, c);
  const cols = await k.ev(`(() => { const lis = [...document.querySelectorAll("[data-logo-grid] > li")]; const top = lis[0].getBoundingClientRect().top; return lis.filter((li) => Math.abs(li.getBoundingClientRect().top - top) < 2).length; })()`);
  const wantCols = Math.min(n, k.mode === "phone" ? 3 : 6);
  check(T(`${wantCols} columns at ${k.mode === "phone" ? 390 : 1280} px`), cols === wantCols, cols);
  const loaded = await k.loadAllTiles();
  const wantBad = logos.filter((l) => undrawable.includes(l.file)).map((l) => l.url);
  check(
    T(`every tile image loads (scrolled into view)${wantBad.length ? `, but for ${undrawable.join(", ")}, which this browser cannot draw` : ""}`),
    loaded.n === n && loaded.bad.join() === wantBad.join(),
    loaded.bad.length ? loaded.bad : undefined,
  );
  if (clampCheck) {
    const cut = await k.ev(`[...document.querySelectorAll(${JSON.stringify(TILES)} + " span")].filter((s) => s.scrollHeight > s.clientHeight + 1).map((s) => s.textContent)`);
    check(T("no tile name is cut by the two-line clamp"), cut.length === 0, cut.length ? cut : undefined);
  }
  check(T("no sideways scrolling on Logos"), await k.ev(`document.documentElement.scrollWidth <= window.innerWidth`));
}

// The dialog's Download link and the bytes behind it, for every logo, plus
// its URL, title, image and info line. Download links the bytes the dialog
// fetched and checked (a blob: URL), and has no href before that, also for
// a file the browser cannot draw (undrawable: its image must stay broken).
async function everyLogo(k, T, logos, sizes, base, undrawable = []) {
  const bad = { open: [], download: [], bytes: [], type: [], info: [] };
  // Every open and close must stay in this one document.
  const stamp = () => k.ev(`(window.__doc = Math.random().toString(36).slice(2))`);
  let doc = await stamp();
  for (const l of logos) {
    try {
      await oneLogo(l);
    } catch (err) {
      bad.open.push({ file: l.file, error: String(err).slice(0, 300) });
      await k.goto(`${base}/?page=logos`);
      await k.gridReady();
      doc = await stamp();
    }
  }
  async function oneLogo(l) {
    const now = await k.ev(`window.__doc ?? null`);
    if (now !== doc) {
      bad.open.push({ before: l.file, reloaded: true, url: await k.ev(`location.href`) });
      doc = await stamp();
    }
    await k.ev(`(window.__dlSeen.length = 0, true)`);
    await k.ev(`[...document.querySelectorAll(${JSON.stringify(TILES)})].find((a) => a.dataset.logo === ${JSON.stringify(l.link)}).click(), true`);
    if (!(await k.waitOpen(l, 20000, !undrawable.includes(l.file)))) {
      bad.open.push({ file: l.file, state: await k.state() });
      await k.goto(`${base}/?page=logos`);
      await k.gridReady();
      doc = await stamp();
      return;
    }
    const want = expectedInfo(l, naturalOf(sizes, l));
    await k.waitInfo(want);
    // Big files take a moment to check (Palos Verdes is 8 MB).
    const linked = await k.waitFor(`(() => { const a = document.querySelector('${DIALOG} a[data-action="download"]'); return !!a && (a.getAttribute("href") ?? "").startsWith("blob:") && a.textContent.trim() === "Download"; })()`, 30000);
    const r = await k.ev(`(async () => {
      const d = document.querySelector(${JSON.stringify(DIALOG)});
      const a = d.querySelector('a[data-action="download"]');
      if (!a) return { missing: true, open: d.open, html: d.innerHTML.slice(0, 600), url: location.search };
      const digest = async (buf) => [...new Uint8Array(await crypto.subtle.digest("SHA-256", buf))].map((b) => b.toString(16).padStart(2, "0")).join("");
      const href = a.getAttribute("href");
      const out = { text: a.textContent.trim(), download: a.getAttribute("download"), href: href && href.slice(0, 40), aria: a.getAttribute("aria-disabled"), seen: window.__dlSeen.filter((s) => s !== "none"), info: d.querySelector("[data-logo-info]")?.textContent ?? null, url: location.search, title: document.title };
      // What Download saves: the bytes behind its link (a blob reports its
      // own type).
      if (href) {
        const res = await fetch(a.href);
        const buf = await res.arrayBuffer();
        Object.assign(out, { linkType: res.headers.get("content-type"), linkSha: await digest(buf), linkSize: buf.byteLength });
      }
      // What the url serves.
      const res = await fetch(${JSON.stringify(l.url)}, { cache: "no-store" });
      const buf = await res.arrayBuffer();
      return Object.assign(out, { status: res.status, type: res.headers.get("content-type"), sha: await digest(buf), size: buf.byteLength });
    })()`);
    const source = readFileSync(l.path);
    const sourceSha = sha256(source);
    if (r.missing) {
      bad.download.push({ file: l.file, ...r });
      await k.goto(`${base}/?page=logos`);
      await k.gridReady();
      doc = await stamp();
      return;
    }
    if (r.url !== hrefOf(l) || r.title !== titleOf(l)) bad.open.push({ file: l.file, url: r.url, title: r.title });
    // Never a live link before the check: "Preparing..." first, then only
    // the checked blob.
    const seenOk = r.seen[0] === DL_PREPARING && r.seen[r.seen.length - 1] === DL_READY && r.seen.every((s) => s === DL_PREPARING || s === DL_READY);
    if (!linked || r.text !== "Download" || r.download !== l.file || !r.href?.startsWith("blob:") || r.aria !== null || !seenOk) bad.download.push({ file: l.file, linked, text: r.text, download: r.download, href: r.href, aria: r.aria, seen: r.seen });
    if (r.linkSize !== source.length || r.linkSha !== sourceSha) bad.bytes.push({ file: l.file, what: "Download link", size: r.linkSize, want: source.length });
    if (r.status !== 200 || r.size !== source.length || r.sha !== sourceSha) bad.bytes.push({ file: l.file, what: "url", status: r.status, size: r.size, want: source.length });
    if ((r.type ?? "").split(";")[0].trim() !== l.type || r.linkType !== l.type) bad.type.push({ file: l.file, served: r.type, link: r.linkType, manifest: l.type });
    if (r.info !== want) bad.info.push({ file: l.file, got: r.info, want });
    await k.ev(`history.back(), true`);
    if (!(await k.waitClosed())) bad.open.push({ file: l.file, notClosed: true });
  }
  const n = logos.length;
  check(T(`every logo (${n}) opens from its tile with its URL and title, and closes, in one document`), bad.open.length === 0, bad.open.length ? bad.open.slice(0, 4) : undefined);
  check(T(`every logo's Download link reads "Preparing..." (no href, aria-disabled) until the file is checked, then "Download", download=<original file name>, href=blob:`), bad.download.length === 0, bad.download.length ? bad.download.slice(0, 4) : undefined);
  check(T(`every logo's Download bytes and its url's served bytes hash (crypto.subtle in the page) to the source file's SHA-256`), bad.bytes.length === 0, bad.bytes.length ? bad.bytes.slice(0, 4) : undefined);
  check(T("every logo is served with the manifest's content type, and its Download blob has that type"), bad.type.length === 0, bad.type.length ? bad.type.slice(0, 4) : undefined);
  check(T("every logo's info line (format, pixel size or vector, file size)"), bad.info.length === 0, bad.info.length ? bad.info.slice(0, 4) : undefined);
}

// Desktop: Copy image puts a PNG of the right size on the clipboard.
async function copyCheck(k, T, l, sizes, what) {
  if (!(await openTile(k, l))) {
    check(T(`Copy image: ${l.name} (${what}) opens`), false, await k.state());
    return;
  }
  const has = await k.ev(`(() => { const d = document.querySelector(${JSON.stringify(DIALOG)}); return { share: !!d.querySelector('[data-action="share"]'), copy: !!d.querySelector('[data-action="copy"]'), download: !!d.querySelector('[data-action="download"]') }; })()`);
  await k.ev(`navigator.clipboard.writeText("cleared").then(() => (window.__clipWrites.length = 0, true))`);
  await k.press(`${DIALOG} [data-action="copy"]`);
  await k.waitFor(`/Copied|Copy failed/.test(document.querySelector('${DIALOG} [data-action="copy"]')?.textContent ?? "")`, 15000);
  const label = await k.ev(`document.querySelector('${DIALOG} [data-action="copy"]')?.textContent.trim() ?? null`);
  await k.waitFor(`window.__clipWrites.length > 0 && window.__clipWrites.every((r) => r.done)`, 10000);
  const handed = await k.ev(`window.__clipWrites.slice()`);
  const clip = await k.ev(`(async () => {
    const out = [];
    for (const it of await navigator.clipboard.read()) {
      const r = { types: [...it.types] };
      if (it.types.includes("image/png")) {
        const blob = await it.getType("image/png");
        const bmp = await createImageBitmap(blob);
        Object.assign(r, { w: bmp.width, h: bmp.height, bytes: blob.size });
      }
      out.push(r);
    }
    return out;
  })()`);
  const nat = naturalOf(sizes, l);
  const [w, h] = copyDims(l, nat);
  const png = clip.find((c) => c.types.includes("image/png"));
  const longOk = l.type !== SVG || Math.max(png?.w ?? 0, png?.h ?? 0) === 2048;
  check(
    T(`Copy image: ${l.name} (${what}) puts a ${w} x ${h} PNG on the clipboard; Download and Copy image shown, no Save/Share`),
    label === "Copied" && !!png && png.w === w && png.h === h && longOk && has.copy && has.download && !has.share,
    { label, clip, natural: nat, has },
  );
  // What the page itself wrote: a real PNG (its signature, not WebP or
  // JPEG bytes labeled PNG) of that size, and for a PNG logo the file's
  // own bytes, not a redraw.
  const source = readFileSync(l.path);
  const own = l.type === "image/png";
  const c = handed[0] ?? {};
  check(
    T(`Copy image: ${l.name} (${what}) hands ClipboardItem a real PNG (signature, image/png, ${w} x ${h})${own ? ", the source file's own bytes" : ""}`),
    handed.length === 1 && !c.error && c.type === "image/png" && c.head === PNG_SIG.toString("hex") && c.w === w && c.h === h && (!own || (c.size === source.length && c.sha === sha256(source))),
    { handed: handed.map((x) => ({ ...x, sha: x.sha?.slice(0, 12) })), want: own ? { size: source.length, sha: sha256(source).slice(0, 12) } : undefined },
  );
  await closeDialog(k);
}

// What the stubbed navigator.share was handed, each file with its SHA-256.
const SHARE_CALLS = `Promise.all(window.__shareCalls.map(async (c) => ({
  active: c.active,
  inClick: c.inClick,
  event: c.event,
  keys: Object.keys(c.data ?? {}),
  files: await Promise.all((c.data?.files ?? []).map(async (f) => ({
    isFile: f instanceof File,
    name: f.name,
    type: f.type,
    size: f.size,
    sha: [...new Uint8Array(await crypto.subtle.digest("SHA-256", await f.arrayBuffer()))].map((b) => b.toString(16).padStart(2, "0")).join(""),
  }))),
})))`;

// One share, inside the tap's click, of exactly one File: the source file's
// name, type and bytes.
function sharedOriginal(calls, l, source) {
  const f = calls[0]?.files?.[0];
  return calls.length === 1 && calls[0].files.length === 1 && f.isFile && f.name === l.file && f.type === l.type && f.size === source.length && f.sha === sha256(source) && calls[0].active === true && calls[0].inClick === true;
}
const callsForShow = (calls) => calls.map((c) => ({ ...c, files: c.files.map((x) => ({ ...x, sha: x.sha.slice(0, 12) })) }));

// Phone: Save/Share hands navigator.share exactly the original file.
async function shareCheck(k, T, l, what, drawn = true) {
  await k.ev(`(window.__shareCalls.length = 0, window.__shareSeen.length = 0, true)`);
  if (!(await openTile(k, l, drawn))) {
    check(T(`Save/Share: ${l.name} (${what}) opens`), false, await k.state());
    return;
  }
  const ready = await k.waitFor(`(() => { const b = document.querySelector('${DIALOG} [data-action="share"]'); return !!b && !b.disabled && b.textContent.trim() === "Save/Share"; })()`, 30000);
  const seen = await k.ev(`window.__shareSeen.slice()`);
  const has = await k.ev(`(() => { const d = document.querySelector(${JSON.stringify(DIALOG)}); return { copy: !!d.querySelector('[data-action="copy"]'), download: !!d.querySelector('[data-action="download"]') }; })()`);
  const prep = seen.indexOf("disabled:Preparing...");
  check(
    T(`Save/Share: ${l.name} (${what}) shows Preparing... then Save/Share, with Download and no Copy image`),
    ready && prep >= 0 && prep < seen.indexOf("enabled:Save/Share") && has.download && !has.copy,
    { seen, has },
  );
  if (!ready) {
    await closeDialog(k);
    return;
  }
  await k.press(`${DIALOG} [data-action="share"]`);
  await k.waitFor(`window.__shareCalls.length > 0`, 5000);
  await sleep(300);
  const calls = await k.ev(SHARE_CALLS);
  const source = readFileSync(l.path);
  check(
    T(`Save/Share: ${l.name} (${what}) shares exactly one File: "${l.file}", ${l.type}, the source bytes, inside the tap's click (nothing awaited before share)`),
    sharedOriginal(calls, l, source),
    { calls: callsForShow(calls), want: { size: source.length, sha: sha256(source).slice(0, 12) } },
  );
  await closeDialog(k);
}

// A logo replaced or removed by a deploy while the page is open: the
// bundle still names its old url, which now gets the app's index.html (200,
// text/html) as on the Worker. The dialog must say so and offer nothing
// that would hand out that page as the logo.
async function staleCheck(k, T, l, site) {
  const { base, outDir } = site;
  await k.goto(`${base}/?page=logos`);
  await k.gridReady();
  // Its tile loads first, so the dialog can still draw the old image from
  // memory: only the dialog's own check of the url can tell.
  await k.loadAllTiles();
  const served = join(outDir, l.url);
  rmSync(served);
  const stale = () =>
    k.ev(`(() => {
      const d = document.querySelector(${JSON.stringify(DIALOG)});
      const s = d?.querySelector("[data-logo-stale]");
      const img = d?.querySelector("[data-logo-image]");
      return {
        open: !!d?.open,
        name: d?.querySelector("#logo-dialog-title")?.textContent ?? null,
        url: location.search,
        text: s?.querySelector("p")?.textContent.trim() ?? null,
        role: s?.getAttribute("role") ?? null,
        buttons: s ? [...s.querySelectorAll("button")].map((b) => b.textContent.trim()) : [],
        actions: d ? [...d.querySelectorAll("[data-action]")].map((a) => a.dataset.action) : [],
        others: d ? ["data-logo-error", "data-logo-undrawable"].filter((a) => d.querySelector("[" + a + "]")) : [],
        imageDrawn: !!img && img.complete && img.naturalWidth > 0,
      };
    })()`);
  const NOTICE = "This logo changed since the page loaded.";
  const noticeOk = (s) => s.open && s.name === l.name && s.text === NOTICE && s.role === "status" && s.buttons.join() === "Reload" && s.actions.join() === "close" && s.others.length === 0;
  try {
    // Asked from here, not the page: a fetch there would put index.html in
    // the browser's cache for this url and spoil the image in memory.
    const res = await fetch(base + l.url);
    const gone = { status: res.status, type: res.headers.get("content-type"), html: /^<!doctype html/i.test((await res.text()).trimStart()) };
    await k.ev(`(window.__dlSeen.length = 0, window.__shareCalls && (window.__shareCalls.length = 0), window.__shareSeen && (window.__shareSeen.length = 0), window.__clipWrites && (window.__clipWrites.length = 0), window.scrollTo(0, 0), true)`);
    await k.press(tileSel(l));
    const shown = await k.waitFor(`!!document.querySelector(${JSON.stringify(DIALOG)})?.open && !!document.querySelector("${DIALOG} [data-logo-stale]")`, 15000);
    await k.settled();
    // Time for anything still pending to turn an action on.
    await sleep(500);
    const s = await stale();
    const seen = await k.ev(`({ download: window.__dlSeen.filter((x) => x !== "none"), share: window.__shareSeen ? window.__shareSeen.filter((x) => x !== "none") : [], shares: window.__shareCalls ? window.__shareCalls.length : 0, copies: window.__clipWrites ? window.__clipWrites.length : 0 })`);
    check(
      T(`stale: with ${l.file} gone from the server after load (its url now gets index.html), its dialog says "${NOTICE}" with Reload, and no Download, Save/Share or Copy image`),
      gone.status === 200 && gone.html && shown && noticeOk(s),
      { gone, ...s },
    );
    // The case that matters most: the old image still on screen, so
    // nothing looks wrong. Not up to the page, so a SKIP when Chrome
    // fetched it again instead.
    check(
      T("stale: the dialog still drew the old image from memory, so only its own check of the url could tell"),
      s.imageDrawn ? true : null,
      s.imageDrawn ? undefined : "the dialog image was fetched again this run (it failed), so this case went untested",
    );
    check(
      T("stale: nothing was ever offered (Download never had an href, Save/Share never enabled, nothing shared or copied)"),
      seen.download.every((x) => x.split("|")[1] === "no href") && seen.share.every((x) => !x.startsWith("enabled:")) && seen.shares === 0 && seen.copies === 0,
      seen,
    );
    await k.shot(`${k.mode}-sample-stale.png`);
    // Reload: a new page, at the same deep link; the file is still gone,
    // so the image fails too and the notice stays.
    const RELOAD = T(`stale: Reload reloads the page at ${hrefOf(l)}; the logo is still gone, so the notice stays with no actions`);
    if (s.buttons.includes("Reload")) {
      await k.ev(`(window.__beforeReload = true)`);
      await k.press(`${DIALOG} [data-logo-stale] button`);
      const reloaded = await k.waitFor(`!window.__beforeReload && document.readyState === "complete" && !!document.querySelector("${DIALOG} [data-logo-stale]")`, 20000);
      await k.settled();
      await sleep(500);
      const r = await k.ev(`window.__dlSeen.filter((x) => x !== "none")`);
      const s2 = await stale();
      check(RELOAD, reloaded && s2.url === hrefOf(l) && noticeOk(s2) && r.every((x) => x.split("|")[1] === "no href"), { reloaded, ...s2, download: r });
    } else check(RELOAD, false, "no Reload button to press");
    await closeDialog(k);
  } finally {
    copyFileSync(l.path, served);
  }
}

// What the open dialog shows and offers, and the bytes behind Download.
const DIALOG_NOW = `(async () => {
  const d = document.querySelector(${JSON.stringify(DIALOG)});
  const a = d?.querySelector('a[data-action="download"]');
  const img = d?.querySelector("[data-logo-image]");
  const share = d?.querySelector('[data-action="share"]');
  const box = (attr) => {
    const el = d?.querySelector("[" + attr + "]");
    if (!el) return null;
    const p = el.matches("p") ? el : el.querySelector("p");
    return { text: p?.textContent.trim() ?? null, role: el.getAttribute("role"), buttons: [...el.querySelectorAll("button")].map((b) => b.textContent.trim()) };
  };
  const out = {
    open: !!d?.open,
    name: d?.querySelector("#logo-dialog-title")?.textContent ?? null,
    url: location.search,
    stale: box("data-logo-stale"),
    error: box("data-logo-error"),
    undrawable: box("data-logo-undrawable"),
    actions: d ? [...d.querySelectorAll("[data-action]")].map((x) => x.dataset.action) : [],
    share: share ? (share.disabled ? "disabled:" : "enabled:") + share.textContent.trim() : null,
    pngNote: /converts this/.test(d?.textContent ?? ""),
    drawn: !!img && img.complete && img.naturalWidth > 0,
    broken: !!img && img.complete && img.naturalWidth === 0,
    info: d?.querySelector("[data-logo-info]")?.textContent ?? null,
    download: a?.getAttribute("download") ?? null,
    seen: window.__dlSeen.filter((x) => x !== "none"),
  };
  const href = a?.getAttribute("href") ?? "";
  if (href.startsWith("blob:")) {
    const buf = await (await fetch(href)).arrayBuffer();
    out.size = buf.byteLength;
    out.sha = [...new Uint8Array(await crypto.subtle.digest("SHA-256", buf))].map((b) => b.toString(16).padStart(2, "0")).join("");
  }
  return out;
})()`;
const DOWNLOAD_LINKED = `(document.querySelector('${DIALOG} a[data-action="download"]')?.getAttribute("href") ?? "").startsWith("blob:")`;
const SHARE_ENABLED = `!!document.querySelector('${DIALOG} [data-action="share"]:not(:disabled)')`;
const forShow = (r) => ({ ...r, sha: r.sha?.slice(0, 12) });

// A double click on a tile (two quick taps on the phone): the first opens
// the dialog, and the second lands on its backdrop once it is up, which
// must not close it. Outer columns: there the desktop's card does not cover
// the tile, and on the phone the press goes near the tile's top, above the
// sheet. Every click is logged with whether it hit the backdrop, so a press
// that missed it cannot pass. On the desktop the second tile gets a quick
// second click that counts as a new click (detail 1), as a touch tap may:
// only the time since opening can tell it from a deliberate one.
async function dblChecks(k, T, logos, base) {
  const phone = k.mode === "phone";
  const cols = phone ? 3 : 6;
  const tiles = [...new Set([logos[0], logos[Math.min(cols, logos.length) - 1]])];
  for (const [i, l] of tiles.entries()) {
    const single = !phone && i === 1;
    const how = phone ? "two quick taps" : single ? "two quick single clicks (the second counted as a new click)" : "a double click";
    // Through about:blank: a forward entry left by an earlier close would
    // be replaced by the push, not added to.
    await k.goto("about:blank");
    await k.goto(`${base}/?page=logos`);
    await k.gridReady();
    await k.ev(`window.scrollTo(0, 0), true`);
    await sleep(200);
    const len0 = await k.ev(`history.length`);
    const pt = await k.ev(`(() => {
      window.__clicks = [];
      document.addEventListener("click", (e) => {
        const d = document.querySelector(${JSON.stringify(DIALOG)});
        window.__clicks.push({ backdrop: e.target === d, open: !!d?.open, detail: e.detail });
      }, true);
      const r = document.querySelector(${JSON.stringify(`${tileSel(l)} [data-bg]`)}).getBoundingClientRect();
      const x = r.x + r.width / 2;
      const y = r.y + Math.min(24, r.height / 2);
      return { x, y, hit: document.elementFromPoint(x, y)?.closest("a[data-logo]")?.dataset.logo ?? null };
    })()`);
    if (phone) {
      for (const wait of [0, 150]) {
        await sleep(wait);
        await k.page.send("Input.dispatchTouchEvent", { type: "touchStart", touchPoints: [{ x: pt.x, y: pt.y }] });
        await k.page.send("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] });
      }
    } else {
      // [wait before, click count] for each click.
      for (const [wait, clickCount] of single ? [[0, 1], [150, 1]] : [[0, 1], [90, 2]]) {
        await sleep(wait);
        for (const type of ["mousePressed", "mouseReleased"]) {
          await k.page.send("Input.dispatchMouseEvent", { type, x: pt.x, y: pt.y, button: "left", clickCount });
        }
      }
    }
    // Long enough for a wrong close to have gone through history.
    await sleep(600);
    const s = await k.state();
    const clicks = await k.ev(`window.__clicks.slice()`);
    check(
      T(`${how} on the ${l.name} tile (outer column): the dialog opens at ${hrefOf(l)} and stays open, though the second ${phone ? "tap" : "click"} lands on the backdrop`),
      pt.hit === l.link && clicks.length === 2 && !clicks[0].backdrop && clicks[1].backdrop && clicks[1].open && (!single || clicks[1].detail === 1) && s.open && s.name === l.name && s.url === hrefOf(l) && s.len === len0 + 1,
      { pt, clicks, open: s.open, url: s.url, len: s.len, before: len0 },
    );
    await closeDialog(k);
  }
}

// A file the build ships but this browser cannot draw (an SVG without
// xmlns): its bytes check out, so the dialog says it cannot show it and
// still hands them out. Nothing calls the logo changed or failed.
async function undrawableCheck(k, T, l) {
  const phone = k.mode === "phone";
  await k.ev(`(window.__dlSeen.length = 0, window.__clipWrites && (window.__clipWrites.length = 0), true)`);
  if (!(await openTile(k, l, false))) {
    check(T(`undrawable: ${l.file} opens, its image broken`), false, await k.state());
    return;
  }
  await k.waitFor(DOWNLOAD_LINKED, 30000);
  if (phone) await k.waitFor(SHARE_ENABLED, 10000);
  // Time for anything still pending to change the dialog.
  await sleep(500);
  const r = await k.ev(DIALOG_NOW);
  const copies = await k.ev(`window.__clipWrites ? window.__clipWrites.length : 0`);
  const source = readFileSync(l.path);
  const NOTE = "This browser cannot display this file; Download still gives the original.";
  check(
    T(`undrawable: ${l.file} does not draw, and its dialog says "${NOTE}" (role=status), with no stale or error notice`),
    r.open && r.name === l.name && r.broken && r.undrawable?.text === NOTE && r.undrawable.role === "status" && !r.stale && !r.error && r.info === expectedInfo(l, [0, 0]),
    forShow(r),
  );
  const seenOk = r.seen[0] === DL_PREPARING && r.seen[r.seen.length - 1] === DL_READY && r.seen.every((s) => s === DL_PREPARING || s === DL_READY);
  check(
    T(`undrawable: it still offers the checked original: Download (blob, "${l.file}", the source bytes)${phone ? " and Save/Share" : ", and no Copy image or PNG note"}`),
    r.actions.join() === (phone ? "close,share,download" : "close,download") && (!phone || r.share === "enabled:Save/Share") && !r.pngNote && copies === 0 && r.download === l.file && r.size === source.length && r.sha === sha256(source) && seenOk,
    { actions: r.actions, share: r.share, pngNote: r.pngNote, copies, download: r.download, size: r.size, want: source.length, seen: r.seen },
  );
  await k.shot(`${k.mode}-sample-undrawable.png`);
  await closeDialog(k);
  if (phone) await shareCheck(k, T, l, "an SVG this browser cannot draw", false);
}

// The dialog's check of the file gets an answer that says nothing about
// the logo (a 503 here; offline or a dropped connection alike): it says it
// could not load the original and offers nothing, without calling the logo
// changed, and Try again checks again.
async function errorCheck(k, T, l, site) {
  const { base } = site;
  const phone = k.mode === "phone";
  await k.goto(`${base}/?page=logos`);
  await k.gridReady();
  k.allow(base + l.url, "503");
  site.failOnce(l.url, 503);
  await k.ev(`(window.__dlSeen.length = 0, window.__shareCalls && (window.__shareCalls.length = 0), window.__shareSeen && (window.__shareSeen.length = 0), window.__clipWrites && (window.__clipWrites.length = 0), window.scrollTo(0, 0), true)`);
  await k.press(tileSel(l));
  const shown = await k.waitFor(`!!document.querySelector(${JSON.stringify(DIALOG)})?.open && !!document.querySelector("${DIALOG} [data-logo-error]")`, 30000);
  await k.settled();
  // Time for anything still pending to turn an action on.
  await sleep(500);
  const s = await k.ev(DIALOG_NOW);
  const seen = await k.ev(`({ share: window.__shareSeen ? window.__shareSeen.filter((x) => x !== "none") : [], shares: window.__shareCalls ? window.__shareCalls.length : 0, copies: window.__clipWrites ? window.__clipWrites.length : 0 })`);
  const hits = site.hits(l.url);
  const ERROR = "Could not load the original file.";
  check(
    T(`error: with the dialog's check of ${l.file} answered 503 (once), it says "${ERROR}" (role=status) with Try again, no actions and no stale notice`),
    shown && hits === 1 && s.open && s.name === l.name && s.url === hrefOf(l) && s.error?.text === ERROR && s.error.role === "status" && s.error.buttons.join() === "Try again" && s.actions.join() === "close" && !s.stale && !s.undrawable,
    { hits, ...forShow(s) },
  );
  check(
    T("error: the image stays drawn, and nothing was offered (Download never had an href, Save/Share never enabled, nothing shared or copied)"),
    s.drawn && s.seen.every((x) => x.split("|")[1] === "no href") && seen.share.every((x) => !x.startsWith("enabled:")) && seen.shares === 0 && seen.copies === 0,
    { drawn: s.drawn, download: s.seen, ...seen },
  );
  await k.shot(`${k.mode}-sample-error.png`);
  const AGAIN = T(`error: Try again checks again and brings back Download${phone ? " and Save/Share" : " and Copy image"}, Download giving the source bytes`);
  if (s.error?.buttons.includes("Try again")) {
    await k.press(`${DIALOG} [data-logo-error] button`);
    const back = await k.waitFor(phone ? `${DOWNLOAD_LINKED} && ${SHARE_ENABLED}` : DOWNLOAD_LINKED, 30000);
    await sleep(300);
    const r = await k.ev(DIALOG_NOW);
    const source = readFileSync(l.path);
    check(
      AGAIN,
      back && site.hits(l.url) === 1 && !r.error && !r.stale && !r.undrawable && r.drawn && r.actions.join() === (phone ? "close,share,download" : "close,download,copy") && (!phone || r.share === "enabled:Save/Share") && r.download === l.file && r.size === source.length && r.sha === sha256(source),
      { back, hits: site.hits(l.url), ...forShow(r), want: source.length },
    );
  } else check(AGAIN, false, "no Try again button to press");
  await closeDialog(k);
}

// A slow link on the phone: the dialog's check of a file over 5 MB takes
// longer than 20 s in all, but bytes keep coming, so it must wait for them
// rather than give up: "Preparing..." until the file is in, then Download
// and Save/Share with the original bytes, and never the error notice. Only
// the check is slowed (that one request, once); the tile and the dialog's
// image come at full speed.
const SLOW_RATE = 250 * 1000;
async function slowCheck(k, T, l, site) {
  const { base } = site;
  await k.goto(`${base}/?page=logos`);
  await k.gridReady();
  // Its tile drawn first: a check sent while the image is still loading
  // can be handed the image's own download, which is not slowed.
  await k.loadAllTiles();
  // In ms from here: when the dialog opened, when Download and Save/Share
  // were both ready, and when the error notice first showed.
  await k.ev(`(() => {
    window.__dlSeen.length = 0;
    window.__shareCalls.length = 0;
    window.__shareSeen.length = 0;
    window.scrollTo(0, 0);
    const rec = (window.__slow = { t0: performance.now(), open: null, ready: null, error: null });
    const at = () => Math.round(performance.now() - rec.t0);
    new MutationObserver(() => {
      const d = document.querySelector(${JSON.stringify(DIALOG)});
      if (!d?.open) return;
      rec.open ??= at();
      if (d.querySelector("[data-logo-error]")) rec.error ??= at();
      if (${DOWNLOAD_LINKED} && ${SHARE_ENABLED}) rec.ready ??= at();
    }).observe(document, { subtree: true, childList: true, characterData: true, attributes: true });
    return true;
  })()`);
  site.slowOnce(l.url, SLOW_RATE);
  await k.press(tileSel(l));
  const END = `window.__slow.ready !== null || window.__slow.error !== null`;
  // A picture of the dialog just past 20 s: still "Preparing...".
  await k.waitFor(`${END} || performance.now() - window.__slow.t0 > 21000`, 30000);
  await k.shot(`${k.mode}-sample-slow.png`);
  const done = await k.waitFor(END, 90000);
  // Time for anything still pending to change the dialog.
  await sleep(500);
  const times = await k.ev(`(({ open, ready, error }) => ({ open, ready, error }))(window.__slow)`);
  const r = await k.ev(DIALOG_NOW);
  // Each state from the dialog's first on: a "none" after it is an action
  // taken away (the error notice has none).
  const fromFirst = (seen, first) => seen.slice(Math.max(0, seen.indexOf(first)));
  const download = fromFirst(await k.ev(`window.__dlSeen.slice()`), DL_PREPARING);
  const share = fromFirst(await k.ev(`window.__shareSeen.slice()`), "disabled:Preparing...");
  const only = (seen, first, last) => seen[0] === first && seen[seen.length - 1] === last && seen.every((s) => s === first || s === last);
  const sent = site.slowed(l.url);
  const source = readFileSync(l.path);
  const ERROR = "Could not load the original file.";
  check(
    T(`slow: with the dialog's check of ${l.file} (${fmtBytes(source.length)}) sent at ${SLOW_RATE / 1000} KB/s (that request only, once), over 20 s in all with bytes coming throughout, it shows Preparing... until the file is in, then Download and Save/Share, and never "${ERROR}"`),
    done && sent.length === 1 && sent[0].sent === source.length && !sent[0].cut && sent[0].ms > 20000 && times.error === null && times.open !== null && times.ready !== null && times.ready - times.open > 20000 && !r.error && only(download, DL_PREPARING, DL_READY) && only(share, "disabled:Preparing...", "enabled:Save/Share"),
    { done, sent, ...times, download, share },
  );
  check(
    T(`slow: Download then gives the source bytes (blob, "${l.file}"), beside Save/Share, with the image drawn and no notice`),
    r.open && r.name === l.name && r.drawn && !r.error && !r.stale && !r.undrawable && r.actions.join() === "close,share,download" && r.share === "enabled:Save/Share" && r.download === l.file && r.size === source.length && r.sha === sha256(source),
    { ...forShow(r), want: source.length },
  );
  const SHARED = T(`slow: Save/Share then shares exactly one File: "${l.file}", ${l.type}, the source bytes, inside the tap's click`);
  if (r.share === "enabled:Save/Share") {
    await k.press(`${DIALOG} [data-action="share"]`);
    await k.waitFor(`window.__shareCalls.length > 0`, 5000);
    await sleep(300);
    const calls = await k.ev(SHARE_CALLS);
    check(SHARED, sharedOriginal(calls, l, source), { calls: callsForShow(calls), want: { size: source.length, sha: sha256(source).slice(0, 12) } });
  } else check(SHARED, false, "no Save/Share to press");
  await closeDialog(k);
}

// ---------------------------------------------------------------------------
// The real logos.

async function realChecks(k0, fresh, site) {
  let k = k0;
  const { base, scan } = site;
  const logos = scan.logos;
  const n = logos.length;
  const mode = k.mode;
  const T = (s) => `${mode} real: ${s}`;
  const file = (name) => `${mode}-real-${name}.png`;
  const byName = (name) => logos.find((l) => l.name === name) ?? null;
  const sjb = byName("St. John Bosco");
  const main = sjb ?? logos[0];
  const webpPng = byName("Folsom") ?? logos.find((l) => l.ext === "png" && l.type === "image/webp") ?? null;
  const tapped = webpPng ?? logos[0];
  const pngLogo = sjb ?? logos.find((l) => l.type === "image/png") ?? null;
  const biggest = byName("Palos Verdes") ?? [...logos].sort((a, b) => b.bytes - a.bytes)[0];

  await k.goto(`${base}/?page=logos`);
  await k.gridReady();
  const tabs = await k.ev(`[...document.querySelectorAll('[aria-label="Page"] button')].map((b) => b.textContent.trim())`);
  check(T("tabs read Games, Prompts, Logos, with Logos selected"), tabs.join() === "Games,Prompts,Logos" && (await k.pageTab()) === "Logos", tabs);
  check(T(`the page title is "${LOGOS_TITLE}"`), (await k.ev(`document.title`)) === LOGOS_TITLE);
  if (mode === "phone") {
    check(T("the emulated phone has a coarse pointer"), await k.ev(`matchMedia("(pointer: coarse)").matches`));
    const fs = await k.ev(`parseFloat(getComputedStyle(document.querySelector(${JSON.stringify(SEARCH)})).fontSize)`);
    check(T("the search box uses a 16 px font on touch (no iOS zoom)"), fs >= 16, fs);
  }
  if (n === 0) {
    check(T("cahsfb-logos has logos to check"), null, "the folder is empty");
    return;
  }
  const sizes = await k.naturalSizes(logos);
  await gridChecks(k, T, logos, { clampCheck: true });

  // Light and dark squares on every tile.
  await k.ev(`window.scrollTo(0, 0), true`);
  await sleep(200);
  const light = await k.gridBg();
  await k.shot(file("grid-light"));
  await k.press(`${BAR_BG} button:nth-of-type(2)`);
  const dark = await k.gridBg();
  check(T("the toolbar's Dark puts every tile on dark squares (data-bg and computed background)"), light.bgs.join() === "light" && light.pressed === "Light" && dark.bgs.join() === "dark" && dark.pressed === "Dark" && dark.look !== light.look, { light, dark });
  await k.ev(`window.scrollTo(0, 0), true`);
  await sleep(200);
  await k.shot(file("grid-dark"));
  await k.press(`${BAR_BG} button:nth-of-type(1)`);
  const back = await k.gridBg();
  check(T("the toolbar's Light puts them back"), back.bgs.join() === "light" && back.look === light.look, back);
  await k.ev(`window.scrollTo(0, 0), true`);
  await k.shot(file("grid-full"), true);

  // A tap opens a logo as a new history entry.
  const len0 = await k.ev(`history.length`);
  const opened = await openTile(k, tapped);
  const st = await k.state();
  check(T(`tapping the ${tapped.name} tile opens its dialog as a new history entry at ${hrefOf(tapped)}`), opened && st.url === hrefOf(tapped) && st.len === len0 + 1, { opened, url: st.url, len: st.len, before: len0 });
  check(T(`its title "${titleOf(tapped)}", heading, image (loaded) and alt`), st.title === titleOf(tapped) && st.name === tapped.name && st.img?.ok && st.img.src === tapped.url && st.img.alt === `${tapped.name} logo`, st);
  const want = expectedInfo(tapped, naturalOf(sizes, tapped));
  await k.waitInfo(want);
  check(T(`its info line reads "${want}"`), (await k.state()).info === want, (await k.state()).info);
  await k.ev(`history.back(), true`);
  const closedBack = await k.waitClosed();
  const sb = await k.state();
  check(T("Back closes the dialog; the URL drops logo and the title returns"), closedBack && sb.url === "?page=logos" && sb.title === LOGOS_TITLE, sb);
  await k.ev(`history.forward(), true`);
  const fwd = await k.waitOpen(tapped);
  const sf = await k.state();
  check(T("Forward reopens it"), fwd && sf.url === hrefOf(tapped), fwd ? undefined : sf);
  const lenOpen = await k.ev(`history.length`);
  await k.press(`${DIALOG} [data-action="close"]`);
  const closedBtn = await k.waitClosed();
  const sc = await k.state();
  await k.ev(`history.forward(), true`);
  const fwd2 = await k.waitOpen(tapped);
  check(T("Close closes it through history (URL drops logo; Forward reopens it)"), closedBtn && sc.url === "?page=logos" && sc.len === lenOpen && fwd2, { closedBtn, url: sc.url, len: sc.len, lenOpen, fwd2 });
  if (mode === "desktop") {
    await k.key("Escape");
    const closedEsc = await k.waitClosed();
    const se = await k.state();
    check(T("Escape closes it (URL drops logo)"), closedEsc && se.url === "?page=logos", se.url);
    await k.ev(`history.forward(), true`);
    await k.waitOpen(tapped);
  }
  // A backdrop click this soon after opening is taken for the end of the
  // click that opened it (see dblChecks); a deliberate one comes later.
  await sleep(OPEN_GRACE_MS + 100);
  await k.pressAt(mode === "phone" ? { x: 195, y: 12 } : { x: 8, y: 8 });
  const closedBackdrop = await k.waitClosed();
  check(T("a backdrop click closes it (URL drops logo)"), closedBackdrop && (await k.state()).url === "?page=logos", await k.state());

  // The dialog shares the background choice; detail screenshots.
  if (await openTile(k, main)) {
    await k.waitInfo(expectedInfo(main, naturalOf(sizes, main)));
    await sleep(300);
    if (mode === "phone") {
      // The sheet cannot be dragged, so it shows no drag handle.
      const deco = await k.ev(`[...document.querySelector(${JSON.stringify(DIALOG)}).querySelectorAll(":scope > [aria-hidden], :scope > div > [aria-hidden]:not(svg)")].map((e) => e.outerHTML.slice(0, 120))`);
      check(T("the bottom sheet has no drag handle"), deco.length === 0, deco.length ? deco : undefined);
    }
    const s0 = await k.stageBg();
    await k.shot(file(`detail-${slug(main.name)}`));
    await k.press(`${DIALOG_BG} button:nth-of-type(2)`);
    const s1 = await k.stageBg();
    const g1 = await k.gridBg();
    const stillOpen = (await k.state()).open;
    check(T("the dialog's Dark switches its stage and the grid (one shared choice), dialog stays open"), s0.bg === "light" && s1.bg === "dark" && s1.look !== s0.look && g1.bgs.join() === "dark" && stillOpen, { s0, s1, grid: g1.bgs, stillOpen });
    await k.shot(file(`detail-${slug(main.name)}-dark`));
    await k.press(`${DIALOG_BG} button:nth-of-type(1)`);
    const s2 = await k.stageBg();
    check(T("the dialog's Light switches back"), s2.bg === "light" && s2.look === s0.look && (await k.gridBg()).bgs.join() === "light", s2);
    await closeDialog(k);
  } else check(T(`${main.name} opens for the detail screenshots`), false, await k.state());
  if (await openTile(k, biggest)) {
    await k.waitInfo(expectedInfo(biggest, naturalOf(sizes, biggest)));
    await sleep(300);
    await k.shot(file(`detail-${slug(biggest.name)}`));
    await closeDialog(k);
  } else check(T(`${biggest.name} opens for its screenshot`), false, await k.state());

  // Copy image on the desktop, Save/Share on the phone.
  for (const [l, what] of [[pngLogo, "a real PNG"], [webpPng, "a WebP named .png"]]) {
    if (!l) {
      check(T(`${mode === "phone" ? "Save/Share" : "Copy image"}: ${what}`), null, "no such logo in cahsfb-logos");
      continue;
    }
    if (mode === "desktop") await copyCheck(k, T, l, sizes, what);
    else await shareCheck(k, T, l, what);
  }

  // The second click of a double click on the first row's outer tiles.
  await dblChecks(k, T, logos, base);

  // Download (and the rest of the dialog) on every logo.
  await k.goto(`${base}/?page=logos`);
  await k.gridReady();
  await everyLogo(k, T, logos, sizes, base);

  // Search. Through about:blank: reloading the same URL would keep the
  // loop's forward entry, and a push replacing it does not grow history.
  await k.goto("about:blank");
  await k.goto(`${base}/?page=logos`);
  await k.gridReady();
  if (!sjb) {
    check(T("search finds St. John Bosco"), null, "no St. John Bosco logo");
  } else {
    for (const q of ["st john bosco", "ST. JOHN", "bosco"]) {
      await k.page.type(SEARCH, q);
      await sleep(200);
      const got = await k.shown();
      const want = matches(logos, q);
      const c = await k.count();
      check(T(`search "${q}" shows exactly ${want.join(", ")}`), want.includes("St. John Bosco") && got.join("|") === want.join("|") && c === `${want.length} of ${n} logos`, { got, count: c });
      if (q === "st john bosco" && mode === "phone") await k.shot("phone-real-search.png");
    }
    // Enter with one match opens it.
    await k.page.type(SEARCH, "bosco");
    await sleep(200);
    const lenE = await k.ev(`history.length`);
    await k.key("Enter");
    const openE = await k.waitOpen(sjb);
    const se = await k.state();
    check(T("Enter with one match opens it as a new history entry"), openE && se.url === hrefOf(sjb) && se.len === lenE + 1, { url: se.url, len: se.len, before: lenE });
    await k.ev(`history.back(), true`);
    await k.waitClosed();
    check(T("closing it keeps the search text"), (await k.ev(`document.querySelector(${JSON.stringify(SEARCH)}).value`)) === "bosco");
  }
  await k.page.type(SEARCH, "zzqx");
  await sleep(200);
  const empty = await k.ev(`(() => { const p = document.querySelector("[data-logo-empty]"); return { text: p?.textContent ?? null, button: p?.querySelector("button")?.textContent.trim() ?? null, tiles: document.querySelectorAll(${JSON.stringify(TILES)}).length }; })()`);
  const cz = await k.count();
  check(T(`a query with no match shows the empty state ("No logos match "zzqx".", Clear search, "0 of ${n} logos")`), empty.text?.startsWith(`No logos match "zzqx".`) && empty.button === "Clear search" && empty.tiles === 0 && cz === `0 of ${n} logos`, { ...empty, count: cz });
  await k.press("[data-logo-empty] button");
  await sleep(200);
  const cleared = await k.ev(`({ q: document.querySelector(${JSON.stringify(SEARCH)}).value, tiles: document.querySelectorAll(${JSON.stringify(TILES)}).length, focus: document.activeElement === document.querySelector(${JSON.stringify(SEARCH)}) })`);
  check(T("Clear search restores every logo and focuses the box"), cleared.q === "" && cleared.tiles === n && cleared.focus && (await k.count()) === `${n} logos`, cleared);

  // Search text survives Logos -> Games -> Prompts -> Logos; Games and Prompts render.
  const q = sjb ? "st john bosco" : logos[0].name;
  await k.page.type(SEARCH, q);
  await sleep(200);
  await k.press(`[aria-label="Page"] button:nth-child(1)`);
  const games = await k.waitFor(`(() => { const m = document.querySelector("main.max-w-3xl"); return !!m && !m.hidden && m.innerText.trim().length > 0 && !document.querySelector('[aria-label="Game list"]').hidden; })()`, 20000);
  await sleep(400);
  const gs = await k.ev(`({ tab: [...document.querySelectorAll('[aria-label="Page"] button')].find((b) => b.getAttribute("aria-pressed") === "true")?.textContent, search: location.search, logos: document.getElementById("logos-page")?.hidden, title: document.title })`);
  check(T("the Games tab shows the board, hides Logos, and its URL has no page or logo"), games && gs.tab === "Games" && gs.logos === true && !/(^|[?&])(page|logo)=/.test(gs.search) && gs.title === "hs-slate", gs);
  await k.press(`[aria-label="Page"] button:nth-child(2)`);
  // One prompt card shows at a time (the selector, spec 2026-11-07): Game
  // Preview, since this page has shown no other.
  const prompts = await k.waitFor(`(() => { const shown = [...document.querySelectorAll('article[id$="-card"]')].filter((el) => el.getClientRects().length > 0).map((el) => el.id); return shown.length === 1 && shown[0] === "game-preview-card"; })()`, 15000);
  check(T("the Prompts tab shows the selected prompt's card (Game Preview), and only that one"), prompts && (await k.pageTab()) === "Prompts");
  await k.press(`[aria-label="Page"] button:nth-child(3)`);
  await sleep(400);
  const kept = await k.ev(`({ q: document.querySelector(${JSON.stringify(SEARCH)}).value, url: location.search, hidden: document.getElementById("logos-page").hidden })`);
  const keptNames = await k.shown();
  check(T("Logos -> Games -> Prompts -> Logos keeps the search text and its results"), kept.q === q && !kept.hidden && kept.url === "?page=logos" && keptNames.join("|") === matches(logos, q).join("|"), { ...kept, shown: keptNames });
  await k.page.type(SEARCH, "");

  // Back from a logo opened after a visit to Games lands on the grid.
  await k.goto(`${base}/`);
  await k.waitFor(`!!document.querySelector("main.max-w-3xl")`);
  await k.press(`[aria-label="Page"] button:nth-child(3)`);
  await k.gridReady();
  await sleep(400);
  await openTile(k, main);
  await k.ev(`history.back(), true`);
  await k.waitClosed();
  await sleep(300);
  const after = await k.ev(`({ tab: [...document.querySelectorAll('[aria-label="Page"] button')].find((b) => b.getAttribute("aria-pressed") === "true")?.textContent, url: location.search, hidden: document.getElementById("logos-page").hidden, tiles: document.querySelectorAll(${JSON.stringify(TILES)}).length })`);
  check(T("Back from a logo opened after visiting Games returns to the grid, not to Games"), after.tab === "Logos" && after.url === "?page=logos" && !after.hidden && after.tiles === n, after);

  // Deep links, each on a page with nothing of ours behind it.
  k = await fresh();
  if (sjb) {
    await k.goto(`${base}/?page=logos&logo=St.+John+Bosco`);
    const dl = await k.waitOpen(sjb);
    const sd = await k.state();
    check(T("deep link ?page=logos&logo=St.+John+Bosco opens it on load"), dl && sd.title === titleOf(sjb) && sd.url === "?page=logos&logo=St.+John+Bosco", sd);
    await k.press(`${DIALOG} [data-action="close"]`);
    await k.waitClosed();
    // A wrong history.back() would leave for about:blank in this time.
    await sleep(800);
    const out = await k.ev(`({ href: location.href, open: !!document.querySelector(${JSON.stringify(DIALOG)})?.open, len: history.length, tiles: document.querySelectorAll(${JSON.stringify(TILES)}).length, title: document.title })`);
    check(T("closing a deep-linked logo stays on the site at ?page=logos (no history entry spent)"), out.href === `${base}/?page=logos` && !out.open && out.len === sd.len && out.tiles === n && out.title === LOGOS_TITLE, out);
    for (const [label, param] of [["case-insensitive name", "st.+john+bosco"], ["compact name", "stjohnbosco"], ["file name", "St.+John+Bosco.png"]]) {
      await k.goto(`${base}/?page=logos&logo=${param}`);
      const ok = await k.waitOpen(sjb);
      check(T(`deep link by ${label} (logo=${param}) opens St. John Bosco`), ok, ok ? undefined : await k.state());
    }
    if (mode === "desktop") {
      await k.goto(`${base}/?page=logos&logo=St.+John+Bosco`);
      await k.waitOpen(sjb);
      await k.key("Escape");
      const closedEsc = await k.waitClosed();
      await sleep(600);
      const se = await k.state();
      check(T("Escape on a deep-linked logo closes it and stays at ?page=logos"), closedEsc && se.href === `${base}/?page=logos`, se.href);
    }
  } else check(T("deep links to St. John Bosco"), null, "no St. John Bosco logo");
  await k.goto(`${base}/?page=logos&logo=Nope`);
  await k.gridReady();
  const miss = await k.ev(`({ text: document.querySelector("[data-logo-missing]")?.textContent ?? null, role: document.querySelector("[data-logo-missing]")?.getAttribute("role"), open: !!document.querySelector(${JSON.stringify(DIALOG)})?.open, tiles: document.querySelectorAll(${JSON.stringify(TILES)}).length, title: document.title })`);
  check(T(`an unknown deep link shows 'No logo named "Nope".' over the full grid`), miss.text === `No logo named "Nope".` && miss.role === "status" && !miss.open && miss.tiles === n && miss.title === LOGOS_TITLE, miss);

  // Three tabs fit the header on narrow phones, on every page.
  if (mode === "phone") {
    k = await fresh();
    const tomorrow = addDays(todayPt, 1);
    for (const w of [320, 360, 390]) {
      await k.page.send("Emulation.setDeviceMetricsOverride", { width: w, height: 844, deviceScaleFactor: 2, mobile: true });
      for (const [label, path] of [["Games", "/"], ["Games on another date (Today shown)", `/?date=${tomorrow}`], ["Prompts", "/?page=prompts"], ["Logos", "/?page=logos"]]) {
        await k.goto(base + path);
        if (label.startsWith("Games")) await k.waitFor(`!!document.querySelector("header .ml-auto")?.innerText.trim()`, 10000);
        await sleep(250);
        const m = await k.ev(`(() => {
          const mid = (el) => { const r = el.getBoundingClientRect(); return r.top + r.height / 2; };
          const h1 = document.querySelector("header h1");
          const tabs = document.querySelector('[aria-label="Page"]');
          const right = document.querySelector("header .ml-auto");
          const rightOk = !right || right.getBoundingClientRect().width === 0 || Math.abs(mid(right) - mid(tabs)) < 6;
          const btns = [...tabs.querySelectorAll("button")].map((b) => b.getBoundingClientRect());
          return { sw: document.documentElement.scrollWidth, iw: innerWidth, oneRow: Math.abs(mid(h1) - mid(tabs)) < 6 && rightOk, tabsIn: btns.length === 3 && btns.every((r) => r.width > 0 && r.left >= 0 && r.right <= innerWidth), right: right?.innerText.replace(/\\s+/g, " ").trim() ?? null };
        })()`);
        check(T(`${w} px ${label}: no sideways scrolling; title, three tabs and right side on one row`), m.sw <= m.iw && m.oneRow && m.tabsIn, m);
        if (label === "Games") await k.shot(`phone-games-header-${w}.png`);
        if (label === "Logos" && w === 320) await k.shot("phone-logos-320.png");
      }
    }
    await k.page.phone();
  }
}

const slug = (s) => s.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "");

// ---------------------------------------------------------------------------
// The sample logos.

async function sampleChecks(k, fresh, site) {
  const { base, scan } = site;
  const logos = scan.logos;
  const mode = k.mode;
  const T = (s) => `${mode} sample: ${s}`;
  const file = (name) => `${mode}-sample-${name}.png`;
  const byFile = (f) => logos.find((l) => l.file === f);

  await k.goto(`${base}/?page=logos`);
  await k.gridReady();
  const sizes = await k.naturalSizes(logos);
  await gridChecks(k, T, logos, { clampCheck: false, undrawable: [UNDRAWABLE] });
  const links = await k.ev(`[...document.querySelectorAll(${JSON.stringify(TILES)})].map((a) => a.dataset.logo)`);
  check(T("same-name twins link by file name (Twin.png, Twin.svg); case duplicates keep their names"), links.includes("Twin.png") && links.includes("Twin.svg") && !links.includes("Twin") && links.includes("Mater Dei") && links.includes("mater dei"), links);
  await k.ev(`window.scrollTo(0, 0), true`);
  await sleep(200);
  await k.shot(file("grid"));
  await k.press(`${BAR_BG} button:nth-of-type(2)`);
  await k.ev(`window.scrollTo(0, 0), true`);
  await sleep(200);
  await k.shot(file("grid-dark"));
  await k.press(`${BAR_BG} button:nth-of-type(1)`);

  for (const [q, target] of [["st marys", "St. Mary's Prep"], ["ST. MARY'S", "St. Mary's Prep"]]) {
    await k.page.type(SEARCH, q);
    await sleep(200);
    const got = await k.shown();
    check(T(`search "${q}" shows exactly ${target}`), got.join("|") === target && (await k.count()) === `1 of ${logos.length} logos`, got);
  }
  await k.page.type(SEARCH, "");
  await sleep(200);

  await everyLogo(k, T, logos, sizes, base, [UNDRAWABLE]);

  // File-name and exact links pick the right one of two alike names.
  for (const [param, f] of [["Twin.svg", "Twin.svg"], ["Twin.png", "Twin.png"], ["mater+dei", "mater dei.webp"], ["Mater+Dei", "Mater Dei.png"], ["St.+Mary%27s+Prep", "St. Mary's Prep.png"]]) {
    const l = byFile(f);
    await k.goto(`${base}/?page=logos&logo=${param}`);
    const ok = await k.waitOpen(l);
    const info = ok ? (await k.state()).info : null;
    check(T(`deep link logo=${param} opens ${f}`), ok && info === expectedInfo(l, naturalOf(sizes, l)), ok ? info : await k.state());
  }
  await k.goto(`${base}/?page=logos`);
  await k.gridReady();

  const vector = byFile("Orange Vector.svg");
  if (await openTile(k, vector)) {
    await k.waitInfo(expectedInfo(vector, naturalOf(sizes, vector)));
    await sleep(300);
    await k.shot(file("detail-orange-vector"));
    await closeDialog(k);
  } else check(T("Orange Vector.svg opens for its screenshot"), false, await k.state());

  if (mode === "desktop") {
    await copyCheck(k, T, byFile("Navy Shield.jpg"), sizes, "a JPEG");
    await copyCheck(k, T, byFile("Green Circle.jpeg"), sizes, "a .jpeg JPEG");
    await copyCheck(k, T, byFile("Mislabeled.png"), sizes, "a WebP named .png");
    await copyCheck(k, T, byFile("White Star.png"), sizes, "a PNG on transparency");
    await copyCheck(k, T, vector, sizes, `an SVG with only a viewBox, natural ${naturalOf(sizes, vector).join(" x ")}`);
    await copyCheck(k, T, byFile("Sized Vector.svg"), sizes, "an SVG with a width and height");
  } else {
    await shareCheck(k, T, byFile("Big Logo.png"), "a PNG over 5 MB");
    await shareCheck(k, T, vector, "an SVG");
  }

  await dblChecks(k, T, logos, base);
  await k.goto(`${base}/?page=logos`);
  await k.gridReady();
  await undrawableCheck(k, T, byFile(UNDRAWABLE));
  await errorCheck(k, T, byFile("Purple Diamond.webp"), site);
  if (mode === "phone") await slowCheck(k, T, byFile("Big Logo.png"), site);

  // Last: it takes a file away from this build (and puts it back).
  await staleCheck(k, T, byFile("Mater Dei.png"), site);
  const back = compareCopies(logos, site.outDir);
  check(T("the stale check put the file back"), back.bad.length === 0, back.bad.length ? back.bad : undefined);
}

// ---------------------------------------------------------------------------

async function run(mode, sites) {
  const browser = await launch();
  const errors = [];
  // A browser log line a check asked for (Chrome logs the 503 it gets),
  // each excused once and only for its own url.
  const excuse = [];
  const excused = [];
  const allow = (url, text) => excuse.push({ url, text });
  browser.listeners.add((msg) => {
    if (msg.method === "Runtime.exceptionThrown") {
      const d = msg.params.exceptionDetails;
      errors.push(`exception: ${d.exception?.description ?? d.text} (${d.url ?? ""})`.slice(0, 400));
    } else if (msg.method === "Runtime.consoleAPICalled" && msg.params.type === "error") {
      errors.push(`console.error: ${msg.params.args.map((a) => a.value ?? a.description ?? "").join(" ")}`.slice(0, 400));
    } else if (msg.method === "Log.entryAdded" && msg.params.entry.level === "error") {
      const e = msg.params.entry;
      const i = excuse.findIndex((x) => x.url === e.url && e.text.includes(x.text));
      if (i >= 0) excused.push(`${e.text} ${excuse.splice(i, 1)[0].url}`.slice(0, 400));
      else errors.push(`log: ${e.text} ${e.url ?? ""}`.slice(0, 400));
    }
  });
  let page = null;
  // A new tab with nothing behind it; the last one goes to about:blank so
  // it stops polling.
  const fresh = async () => {
    if (page) await page.goto("about:blank").catch(() => undefined);
    page = await browser.newPage();
    await page.init();
    await page.send("Log.enable");
    await page.send("Page.addScriptToEvaluateOnNewDocument", { source: DOWNLOAD_STUB });
    if (mode === "phone") {
      await page.phone();
      await page.send("Page.addScriptToEvaluateOnNewDocument", { source: SHARE_STUB });
    } else {
      await page.desktop();
      await page.send("Page.addScriptToEvaluateOnNewDocument", { source: CLIPBOARD_STUB });
    }
    return kit(page, mode, allow);
  };
  try {
    for (const s of sites) {
      await browser.send("Browser.grantPermissions", { origin: s.base, permissions: ["clipboardReadWrite", "clipboardSanitizedWrite"] });
    }
    for (const site of sites) {
      try {
        await (site.kind === "real" ? realChecks : sampleChecks)(await fresh(), fresh, site);
      } catch (err) {
        check(`${mode} ${site.kind}: ran to the end`, false, String(err?.stack ?? err).slice(0, 800));
      }
    }
    await sleep(300);
    check(
      `${mode}: no console errors or uncaught exceptions${excused.length ? ` (but the ${excused.length} the checks provoked)` : ""}`,
      errors.length === 0,
      errors.length ? errors.slice(0, 12) : excused.length ? { excused } : undefined,
    );
  } finally {
    await browser.close();
  }
}

const TMP = mkdtempSync(join(tmpdir(), "hs-slate-logos-check-"));
const servers = [];
try {
  // This repo's web/dist, and with LOGOS_CHECK_WEB the copy's too: the
  // builds go to temp folders and must leave both alone.
  const DISTS = [...new Set([join(ROOT, "web", "dist"), join(WEB, "dist")])];
  const distBefore = DISTS.map(snapshot);
  const SAMPLE_DIR = join(TMP, "sample-logos");
  await makeSamples(SAMPLE_DIR);
  console.log(`samples in ${SAMPLE_DIR}; /api from ${API}; screenshots to ${OUT}`);

  const sites = [];
  for (const [kind, dir] of [["real", LOGOS_DIR], ["sample", SAMPLE_DIR]]) {
    const outDir = join(TMP, `${kind}-dist`);
    const scan = scanLogos(dir);
    const b = build(kind === "real" ? null : dir, outDir);
    const T = (s) => `${kind} build: ${s}`;
    check(T("vite build --outDir <temp> succeeds"), b.ok, b.ok ? undefined : { status: b.status, error: b.error, tail: b.output.slice(-1500) });
    if (!b.ok) continue;
    const n = scan.logos.length;
    check(T(`logs "[logos] ${n} logos from ${dir}" and "copied ${new Set(scan.logos.map((l) => l.url)).size} files byte for byte"`), b.lines.some((l) => l.includes(`[logos] ${n} logos from ${dir}`)) && b.lines.some((l) => l.includes(`[logos] copied ${new Set(scan.logos.map((l) => l.url)).size} files byte for byte to`)), b.lines);
    const copies = compareCopies(scan.logos, outDir);
    check(T(`every copy in dist/logos equals its source byte for byte, nothing else there (${copies.files} files)`), copies.bad.length === 0 && copies.files === copies.urls, copies.bad.length ? copies.bad : undefined);
    const typeBad = scan.logos.filter((l) => sniff(readFileSync(l.path)) !== l.type).map((l) => l.file);
    check(T("each manifest type is the type of the file's bytes"), typeBad.length === 0, typeBad.length ? typeBad : undefined);
    if (kind === "real") {
      check(T("its [logos] warnings are exactly scanLogos(cahsfb-logos)'s"), JSON.stringify(b.warnings) === JSON.stringify(scan.warnings), b.warnings);
    } else {
      const big = statSync(join(dir, "Big Logo.png")).size;
      const want = [
        `"anim.gif" is not a supported type (png, jpg, jpeg, webp, svg); skipped`,
        `"Big Logo.png" is ${fmtBytes(big)}, over the 5 MB guideline`,
        `"Mislabeled.png" contains a WebP image, not PNG; deployed unchanged as image/webp`,
        `"${UNDRAWABLE}" is an SVG without xmlns="http://www.w3.org/2000/svg"; browsers will not display it (Download still gives the file)`,
        `"notes.txt" is not a supported type (png, jpg, jpeg, webp, svg); skipped`,
        `Duplicate names (differ only by case, punctuation or extension): "Mater Dei.png", "mater dei.webp"`,
        `Duplicate names (differ only by case, punctuation or extension): "Twin.png", "Twin.svg"`,
      ];
      check(T("exactly the expected [logos] warnings: size, unsupported x2, mismatch, no xmlns, duplicates x2"), JSON.stringify(b.warnings) === JSON.stringify(want), { got: b.warnings, want });
      check(T("nothing about desktop.ini in the output or the manifest"), !/desktop\.ini/i.test(b.output) && !scan.logos.some((l) => /desktop\.ini/i.test(l.file)));
      const got = scan.logos.map((l) => [l.file, l.type]);
      check(T(`the manifest is exactly the ${SAMPLE_MANIFEST.length} sample images, in order, with the type of their bytes`), JSON.stringify(got) === JSON.stringify(SAMPLE_MANIFEST), got);
    }
    const s = await serve(outDir);
    servers.push(s.server);
    sites.push({ kind, base: s.base, scan, outDir, failOnce: s.failOnce, hits: s.hits, slowOnce: s.slowOnce, slowed: s.slowed });
  }
  check("web/dist untouched by the check's builds", DISTS.every((d, i) => snapshot(d) === distBefore[i]), { watched: DISTS });

  for (const mode of ["phone", "desktop"]) {
    try {
      await run(mode, sites);
    } catch (err) {
      check(`${mode}: ran to the end`, false, String(err?.stack ?? err).slice(0, 800));
    }
  }
} catch (err) {
  check("ran to the end", false, String(err?.stack ?? err).slice(0, 800));
} finally {
  for (const s of servers) {
    s.closeAllConnections?.();
    s.close();
  }
  rmSync(TMP, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
}
const failed = results.filter((r) => r.ok === false);
const skipped = results.filter((r) => r.ok === null);
writeFileSync(join(OUT, "results.json"), JSON.stringify(results, null, 2));
console.log(`\n${results.length - failed.length - skipped.length} passed, ${failed.length} failed, ${skipped.length} skipped; screenshots in ${OUT}`);
process.exit(failed.length ? 1 : 0);

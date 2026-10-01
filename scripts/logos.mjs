// The build-time half of the Logos tab (spec 2026-10-01). Every image in
// cahsfb-logos/ ships UNCHANGED, byte for byte: the logos feed ChatGPT
// prompts that need the exact originals, so nothing here compresses,
// resizes or converts. The Vite plugin turns the folder into the
// virtual:logos manifest and copies the files into web/dist/logos after the
// bundle is written; deploy:logos and the tests reuse the scan and verify
// helpers.
import { createHash } from "node:crypto";
import { copyFileSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync } from "node:fs";
import { basename, dirname, isAbsolute, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { compactKey, searchKey } from "../web/src/logoSearch.js";

export const LOGOS_DIR = resolve(dirname(fileURLToPath(import.meta.url)), "..", "cahsfb-logos");
// Points the build at another folder (the headless check's sample logos).
export const LOGOS_DIR_ENV = "HS_SLATE_LOGOS_DIR";
export const URL_PREFIX = "/logos/";
export const WARN_BYTES = 5 * 1024 * 1024;
// Cloudflare's per-file static asset limit: a bigger file would fail the
// deploy, so it fails the build instead.
export const MAX_BYTES = 25 * 1024 * 1024;
export const TYPES = Object.freeze({
  png: "image/png",
  jpg: "image/jpeg",
  jpeg: "image/jpeg",
  webp: "image/webp",
  svg: "image/svg+xml",
});

const LABELS = { "image/png": "PNG", "image/jpeg": "JPEG", "image/webp": "WebP", "image/svg+xml": "SVG" };
// The deployed copy's extension follows the bytes, so the asset server's
// content-type is right even for a WebP someone saved as .png.
const OUT_EXT = { "image/png": "png", "image/jpeg": "jpg", "image/webp": "webp", "image/svg+xml": "svg" };
// Folder clutter from Windows Explorer; dotfiles (.DS_Store) are skipped too.
const IGNORED = new Set(["desktop.ini", "thumbs.db"]);
// An SVG may open with any number of processing instructions (<?xml ...?>,
// <?xml-stylesheet ...?>), comments and a DOCTYPE whose internal subset
// (Illustrator's ENTITY declarations) holds ">", and its root may carry a
// namespace prefix (<svg:svg>). Each piece ends at its own first
// terminator and no two of its parts can take the same character, so it
// matches exactly one way and a file that is not SVG fails in linear time.
// A part that could share characters with its neighbor (a run of blanks
// split between "[^>[]*" and "\s*") backtracks through every split, and
// through every combination of them across repeated pieces.
const PI = String.raw`<\?(?:[^?]|\?(?!>))*\?>`;
const COMMENT = String.raw`<!--(?:[^-]|-(?!->))*-->`;
// Quoted values and comments inside the subset may hold "]".
const SUBSET = String.raw`\[(?:[^\]"'<]|<(?!!--)|${COMMENT}|"[^"]*"|'[^']*')*\]`;
// The blanks before ">" belong to "[^>[]*" unless a subset ends there.
const doctype = (subset) => String.raw`<!DOCTYPE[^>\[]*(?:${subset}\s*)?>`;
// Group 1 is the root's namespace prefix, if any.
const SVG_START = new RegExp(String.raw`^\s*(?:(?:${PI}|${COMMENT}|${doctype(SUBSET)})\s*)*<(?:([\w.-]+):)?svg[\s>/]`, "i");
// One piece of what comes before the root, read in place (sticky); group 1
// is a DOCTYPE's internal subset. Unlike the sniffer it minds case: Chrome
// draws nothing after a "<!doctype", so its entities never count.
const PROLOG_PIECE = new RegExp(String.raw`\s+|${PI}|${COMMENT}|${doctype(`(${SUBSET})`)}`, "y");
const SVG_NS = "http://www.w3.org/2000/svg";
// One attribute of the root's start tag, read in place (sticky) so a long
// tag is never rescanned from every position.
const ROOT_ATTR = /\s+([^\s=/>"']+)\s*=\s*(?:"([^"]*)"|'([^']*)')/y;
// An entity's name: letters, digits, ".", "-" and "_", not starting with a
// digit, "." or "-"; any character past ASCII but a blank counts as a
// letter. Chrome refuses a ":" in it. It never takes a blank, so it cannot
// trade characters with the "\s+" around it.
const NAME = String.raw`(?![-.\d])[^\x00-\x2c/:-@\[-\^\x60{-\x7f\s]+`;
// In a DOCTYPE's internal subset: an internal general entity's declaration
// (group 1 its name, 2 or 3 its value), or a comment or quoted value read
// whole, so a declaration inside one does not count. A parameter entity
// ("<!ENTITY % name") or an external one ("SYSTEM") does not match.
const ENTITY_DECL = new RegExp(String.raw`<!ENTITY\s+(${NAME})\s+(?:"([^"]*)"|'([^']*)')\s*>|${COMMENT}|"[^"]*"|'[^']*'`, "g");
// A character reference: group 1 decimal, 2 hex (a lowercase x only).
const CHAR_REF = String.raw`&#(\d+);|&#x([\da-fA-F]+);`;
const CHAR_REFS = new RegExp(CHAR_REF, "g");
// One piece of an attribute value: text, a character reference, an entity
// reference (group 3 its name), or an "&" that starts neither. Browsers
// reject that "&"; kept as text, it cannot match the namespace.
const VALUE_PIECE = new RegExp(String.raw`[^&]+|${CHAR_REF}|&(${NAME});|&`, "g");
// The five entities every XML parser knows; a declaration cannot change them.
const PREDEFINED = new Map(Object.entries({ lt: "<", gt: ">", amp: "&", apos: "'", quot: '"' }));
// How deep Chrome (154) expands entity references inside entity values: a
// reference 39 entities deep draws, 40 does not.
const MAX_NESTING = 39;
// Room for a long generator comment or entity list before the root.
const SVG_HEAD_BYTES = 64 * 1024;
const PNG_SIGNATURE = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];

const collator = new Intl.Collator("en", { sensitivity: "base", numeric: true });
const byText = (a, b) => (a < b ? -1 : a > b ? 1 : 0);
const sha256Of = (bytes) => createHash("sha256").update(bytes).digest("hex");
const ascii = (bytes, start, end) => String.fromCharCode(...bytes.subarray(start, end));

// The decoded head of an SVG and where its root's name ends, or null when
// the bytes do not open as SVG.
function svgRoot(bytes) {
  // A UTF-16 byte order mark picks that encoding; TextDecoder drops any
  // byte order mark, UTF-8 or UTF-16, by default.
  const raw = bytes.subarray(0, SVG_HEAD_BYTES);
  const encoding = raw[0] === 0xff && raw[1] === 0xfe ? "utf-16le" : raw[0] === 0xfe && raw[1] === 0xff ? "utf-16be" : "utf-8";
  const text = new TextDecoder(encoding).decode(raw);
  const m = SVG_START.exec(text);
  return m && { text, prefix: m[1], end: m.index + m[0].length - 1 };
}

// What the bytes are, whatever the file is called.
export function sniffType(bytes) {
  if (bytes.length >= 8 && PNG_SIGNATURE.every((b, i) => bytes[i] === b)) return "image/png";
  if (bytes.length >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) return "image/jpeg";
  if (bytes.length >= 12 && ascii(bytes, 0, 4) === "RIFF" && ascii(bytes, 8, 12) === "WEBP") return "image/webp";
  return svgRoot(bytes) ? "image/svg+xml" : null;
}

// A character reference's character; one past Unicode, which no browser
// accepts, becomes U+FFFD, which no namespace holds. Takes replace's
// arguments.
function charOf(_, dec, hex) {
  const code = dec !== undefined ? Number(dec) : parseInt(hex, 16);
  return String.fromCodePoint(code <= 0x10ffff ? code : 0xfffd);
}

// The internal general entities the DOCTYPE before the root declares, name
// to value. When a name is declared twice the first counts, as in XML.
function declaredEntities(text) {
  const entities = new Map();
  PROLOG_PIECE.lastIndex = 0;
  for (let m; (m = PROLOG_PIECE.exec(text)); ) {
    for (const [, name, double, single] of (m[1] ?? "").matchAll(ENTITY_DECL)) {
      if (name && !entities.has(name)) entities.set(name, double ?? single);
    }
  }
  return entities;
}

// An attribute value (or an entity's value, `depth` entities deep) with
// its references expanded the way Chrome expands them, plus how many
// entities deep its own references went; null when an entity cannot be
// expanded (undeclared, circular or too deep). Past the namespace's
// length the value cannot be it, so expansion stops there: with each
// entity expanded once, a file built to blow up costs its length.
function expand(value, entities, done, depth) {
  let text = "";
  let height = 0;
  for (const [piece, dec, hex, name] of value.matchAll(VALUE_PIECE)) {
    if (dec ?? hex) text += charOf(piece, dec, hex);
    else if (PREDEFINED.has(name)) text += PREDEFINED.get(name);
    else if (name) {
      const found = expandEntity(name, entities, done, depth + 1);
      if (!found) return null;
      text += found.text;
      height = Math.max(height, found.height);
    } else text += piece;
    if (text.length > SVG_NS.length) break;
  }
  return { text, height };
}

// Entity `name` expanded where it sits `depth` entities deep, or null. Its
// character references are replaced when it is declared, so "&#38;#115;"
// is read again as "&#115;". The result is kept in `done` with how deep
// the entity's own references go, so a later use deeper down still meets
// the limit.
function expandEntity(name, entities, done, depth) {
  if (!done.has(name)) {
    const value = entities.get(name);
    // Null while it expands, so a reference back to it fails at once
    // instead of rescanning the value at every level down to the limit.
    done.set(name, null);
    const sub = value === undefined || depth > MAX_NESTING ? null : expand(value.replace(CHAR_REFS, charOf), entities, done, depth);
    done.set(name, sub && { text: sub.text, height: sub.height + 1 });
  }
  const found = done.get(name);
  return found && depth - 1 + found.height <= MAX_NESTING ? found : null;
}

// The namespace attribute an SVG's root needs before a browser will draw
// it (an <svg> copied out of a web page often has none), or null when the
// root's start tag declares it. A prefixed root (<svg:svg>) needs its
// xmlns:prefix; only the root's own attributes count. The value counts
// once its references are expanded: Illustrator 10 to CS2 write
// xmlns="&ns_svg;" and declare ns_svg in the DOCTYPE.
function missingNamespace(bytes) {
  const root = svgRoot(bytes);
  if (!root) return null;
  const want = root.prefix ? `xmlns:${root.prefix}` : "xmlns";
  let entities;
  // Shared by every attribute, so a repeated one is not expanded again.
  const done = new Map();
  ROOT_ATTR.lastIndex = root.end;
  for (let m; (m = ROOT_ATTR.exec(root.text)); ) {
    if (m[1] !== want) continue;
    entities ??= declaredEntities(root.text);
    if (expand(m[2] ?? m[3], entities, done, 0)?.text === SVG_NS) return null;
  }
  return want;
}

export function formatBytes(n) {
  const MB = 1024 * 1024;
  if (n < MB) return `${n > 0 ? Math.max(1, Math.round(n / 1024)) : 0} KB`;
  return `${(n / MB).toFixed(1)} MB`;
}

function slugOf(name) {
  const slug = searchKey(name)
    .replace(/ /g, "-")
    .replace(/[^a-z0-9-]/g, "")
    .replace(/-+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 60)
    .replace(/^-+|-+$/g, "");
  return slug || "logo";
}

const unsupported = (file) => `"${file}" is not a supported type (png, jpg, jpeg, webp, svg); skipped`;

// Reads the folder into manifest entries. Content problems never throw:
// they come back as warnings (the file is skipped or shipped as is) or
// errors (the build must stop), so the plugin and deploy:logos report
// every problem at once.
export function scanLogos(dir) {
  const root = resolve(dir);
  const logos = [];
  const warnings = [];
  const errors = [];

  let entries;
  try {
    entries = readdirSync(root, { withFileTypes: true });
  } catch (e) {
    if (e.code === "ENOENT" || e.code === "ENOTDIR") {
      warnings.push(`${basename(root)}/ not found; no logos`);
    } else {
      errors.push(`${basename(root)}/ could not be read: ${e.message}`);
    }
    return { logos, warnings, errors };
  }
  entries.sort((a, b) => collator.compare(a.name, b.name) || byText(a.name, b.name));

  for (const entry of entries) {
    const file = entry.name;
    if (file.startsWith(".") || IGNORED.has(file.toLowerCase())) continue;
    if (entry.isDirectory()) {
      warnings.push(`"${file}" is a folder; subfolders are ignored`);
      continue;
    }
    const dot = file.lastIndexOf(".");
    const ext = dot > 0 ? file.slice(dot + 1).toLowerCase() : "";
    if (!entry.isFile() || !Object.hasOwn(TYPES, ext)) {
      warnings.push(unsupported(file));
      continue;
    }
    const name = file.slice(0, dot);
    const path = join(root, file);

    // Size first, so an oversized file is never read into memory.
    let bytes;
    try {
      const size = statSync(path).size;
      if (size > MAX_BYTES) {
        errors.push(`"${file}" is ${formatBytes(size)}, over Cloudflare's 25 MB per-file limit`);
        continue;
      }
      bytes = readFileSync(path);
    } catch (e) {
      errors.push(`"${file}" could not be read: ${e.message}`);
      continue;
    }
    // The file may have grown between the stat and the read.
    if (bytes.length > MAX_BYTES) {
      errors.push(`"${file}" is ${formatBytes(bytes.length)}, over Cloudflare's 25 MB per-file limit`);
      continue;
    }

    const type = sniffType(bytes);
    if (!type) {
      warnings.push(`"${file}" is not a PNG, JPEG, WebP or SVG image; skipped`);
      continue;
    }
    if (type !== TYPES[ext]) {
      warnings.push(`"${file}" contains a ${LABELS[type]} image, not ${LABELS[TYPES[ext]]}; deployed unchanged as ${type}`);
    }
    const needs = type === "image/svg+xml" ? missingNamespace(bytes) : null;
    if (needs) {
      warnings.push(`"${file}" is an SVG without ${needs}="${SVG_NS}"; browsers will not display it (Download still gives the file)`);
    }
    if (bytes.length > WARN_BYTES) {
      warnings.push(`"${file}" is ${formatBytes(bytes.length)}, over the 5 MB guideline`);
    }

    const sha256 = sha256Of(bytes);
    const url = `${URL_PREFIX}${slugOf(name)}.${sha256.slice(0, 12)}.${OUT_EXT[type]}`;
    logos.push({ name, file, ext, type, bytes: bytes.length, url, link: name, path, sha256 });
  }

  logos.sort((a, b) => collator.compare(a.name, b.name) || byText(a.file, b.file));

  // Two files with exactly the same name ("Clovis.png" and "Clovis.svg")
  // are linked by file name so each stays reachable.
  const named = new Map();
  for (const logo of logos) named.set(logo.name, (named.get(logo.name) ?? 0) + 1);
  for (const logo of logos) if (named.get(logo.name) > 1) logo.link = logo.file;

  // Names the search box cannot tell apart are almost always the same
  // school saved twice.
  const groups = new Map();
  for (const logo of logos) {
    const key = compactKey(logo.name);
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(logo.file);
  }
  for (const files of groups.values()) {
    if (files.length > 1) {
      warnings.push(`Duplicate names (differ only by case, punctuation or extension): ${files.map((f) => `"${f}"`).join(", ")}`);
    }
  }

  return { logos, warnings, errors };
}

// What the page gets: no local paths or hashes.
export function clientManifest(logos) {
  return logos.map(({ name, file, ext, type, bytes, url, link }) => ({ name, file, ext, type, bytes, url, link }));
}

// Copies each source file into outDir/logos as is, then re-reads every copy
// and throws unless it hashes to what the scan saw. A copy that does not
// match is deleted first, so a failed build never leaves bytes under a url
// whose hash they do not have.
export function copyLogos(logos, outDir) {
  const done = new Set();
  for (const logo of logos) {
    if (done.has(logo.url)) continue;
    mkdirSync(join(outDir, "logos"), { recursive: true });
    const dest = join(outDir, logo.url);
    copyFileSync(logo.path, dest);
    const copied = sha256Of(readFileSync(dest));
    if (copied !== logo.sha256) {
      rmSync(dest, { force: true });
      throw new Error(`"${logo.file}": the copy at ${dest} does not match the scanned file (it changed during the build?); removed it`);
    }
    done.add(logo.url);
  }
  return done.size;
}

// Checks a finished build against the source folder as it is NOW: every
// copy present and identical, and nothing else in outDir/logos.
export function verifyLogos(logos, outDir) {
  const problems = [];
  const urls = new Set();
  for (const logo of logos) {
    let source = null;
    try {
      source = sha256Of(readFileSync(logo.path));
    } catch (e) {
      problems.push(`"${logo.file}" could not be read: ${e.message}`);
    }
    if (source !== null && source !== logo.sha256) {
      problems.push(`"${logo.file}" changed after the scan; build again`);
    }
    if (urls.has(logo.url)) continue;
    urls.add(logo.url);
    let copy;
    try {
      copy = sha256Of(readFileSync(join(outDir, logo.url)));
    } catch {
      problems.push(`"${logo.file}": ${logo.url} is missing from the build`);
      continue;
    }
    if (copy !== (source ?? logo.sha256)) {
      problems.push(`"${logo.file}": ${logo.url} in the build does not match the source byte for byte`);
    }
  }

  let extra = [];
  try {
    extra = readdirSync(join(outDir, "logos")).filter((f) => !urls.has(URL_PREFIX + f));
  } catch (e) {
    if (e.code !== "ENOENT") problems.push(`${join(outDir, "logos")} could not be read: ${e.message}`);
  }
  for (const f of extra.sort(byText)) problems.push(`${URL_PREFIX}${f} is in the build but not in the logo folder`);

  return { ok: problems.length === 0, problems };
}

const VIRTUAL_ID = "virtual:logos";
const RESOLVED_ID = "\0virtual:logos";

export function logosPlugin({ dir } = {}) {
  // An empty variable counts as unset rather than pointing at the cwd.
  const source = resolve(dir ?? (process.env[LOGOS_DIR_ENV] || LOGOS_DIR));
  let scan = { logos: [], warnings: [], errors: [] };
  let logger = console;
  let outDir = "";

  const rescan = () => {
    scan = scanLogos(source);
    logger.info(`[logos] ${scan.logos.length} logos from ${source}`);
    for (const w of scan.warnings) logger.warn(`[logos] WARNING: ${w}`);
    return scan;
  };

  return {
    name: "hs-slate-logos",

    configResolved(config) {
      logger = config.logger;
      outDir = resolve(config.root, config.build.outDir);
    },

    buildStart() {
      rescan();
      if (scan.errors.length) this.error("[logos] " + scan.errors.join("; "));
    },

    resolveId(id) {
      return id === VIRTUAL_ID ? RESOLVED_ID : null;
    },

    load(id) {
      return id === RESOLVED_ID ? `export default ${JSON.stringify(clientManifest(scan.logos))};` : null;
    },

    // After Vite has emptied outDir and written the bundle, so the copies
    // are the last word on what web/dist/logos holds.
    writeBundle() {
      const n = copyLogos(scan.logos, outDir);
      logger.info(`[logos] copied ${n} files byte for byte to ${join(outDir, "logos")}`);
    },

    // Dev only: serve the originals straight from the folder, and reload
    // the page when a logo is added, changed or removed.
    configureServer(server) {
      server.middlewares.use((req, res, next) => {
        const path = (req.url ?? "").split("?")[0];
        const logo = path.startsWith(URL_PREFIX) ? scan.logos.find((l) => l.url === path) : undefined;
        if (!logo || (req.method !== "GET" && req.method !== "HEAD")) return next();
        let body;
        try {
          body = readFileSync(logo.path);
        } catch {
          return next();
        }
        res.statusCode = 200;
        res.setHeader("content-type", logo.type);
        res.setHeader("cache-control", "no-store");
        res.setHeader("content-length", body.length);
        res.end(req.method === "HEAD" ? undefined : body);
      });

      server.watcher.add(source);
      const onChange = (file) => {
        const rel = relative(source, resolve(file));
        if (rel.startsWith("..") || isAbsolute(rel)) return;
        rescan();
        for (const e of scan.errors) logger.error(`[logos] ERROR: ${e}`);
        const graph = server.environments?.client?.moduleGraph ?? server.moduleGraph;
        const mod = graph.getModuleById(RESOLVED_ID);
        if (mod) graph.invalidateModule(mod);
        server.ws.send({ type: "full-reload" });
      };
      for (const event of ["add", "change", "unlink", "addDir", "unlinkDir"]) server.watcher.on(event, onChange);
    },
  };
}

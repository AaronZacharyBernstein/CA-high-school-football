import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, truncateSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, describe, expect, it } from "vitest";
import {
  LOGOS_DIR,
  LOGOS_DIR_ENV,
  MAX_BYTES,
  TYPES,
  URL_PREFIX,
  WARN_BYTES,
  clientManifest,
  copyLogos,
  formatBytes,
  logosPlugin,
  scanLogos,
  sniffType,
  verifyLogos,
} from "../scripts/logos.mjs";

// The build-time half of the Logos tab (scripts/logos.mjs): the folder scan
// and its warnings, the manifest, and the byte-for-byte copy into the build.
// The logos feed ChatGPT prompts that need the exact originals, so the copy
// tests compare whole files, and the last block checks the real folder
// through a real production build.

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const WEB = join(ROOT, "web");

// Just enough of each format for the sniffer. The tag keeps every file's
// bytes, and so its hash and url, distinct.
const PNG_SIG = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];
const BOM = Buffer.from([0xef, 0xbb, 0xbf]);
const png = (tag = "") => Buffer.concat([Buffer.from(PNG_SIG), Buffer.from(`IHDR${tag}`)]);
const jpeg = (tag = "") => Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), Buffer.from(`JFIF${tag}`)]);
const webp = (tag = "") => Buffer.concat([Buffer.from("RIFF"), Buffer.from([0x24, 0, 0, 0]), Buffer.from(`WEBPVP8 ${tag}`)]);
const svg = (tag = "") => Buffer.from(`<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 10 10"><title>${tag}</title></svg>`);

// UTF-16 text behind its byte order mark: FF FE little endian, FE FF big endian.
const utf16le = (text: string) => Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from(text, "utf16le")]);
const utf16be = (text: string) => Buffer.concat([Buffer.from([0xfe, 0xff]), Buffer.from(text, "utf16le").swap16()]);

// Adobe Illustrator's "Save As SVG 1.1" header, common in school logos:
// the DOCTYPE's internal subset holds entity declarations, each with its
// own ">".
const ILLUSTRATOR = [
  '<?xml version="1.0" encoding="utf-8"?>',
  "<!-- Generator: Adobe Illustrator 16.0.0, SVG Export Plug-In . SVG Version: 6.00 Build 0)  -->",
  '<!DOCTYPE svg PUBLIC "-//W3C//DTD SVG 1.1//EN" "http://www.w3.org/Graphics/SVG/1.1/DTD/svg11.dtd" [',
  '\t<!ENTITY ns_extend "http://ns.adobe.com/Extensibility/1.0/">',
  '\t<!ENTITY ns_ai "http://ns.adobe.com/AdobeIllustrator/10.0/">',
  '\t<!ENTITY ns_graphs "http://ns.adobe.com/Graphs/1.0/">',
  '\t<!ENTITY ns_vars "http://ns.adobe.com/Variables/1.0/">',
  '\t<!ENTITY ns_imrep "http://ns.adobe.com/ImageReplacement/1.0/">',
  '\t<!ENTITY ns_sfw "http://ns.adobe.com/SaveForWeb/1.0/">',
  '\t<!ENTITY ns_custom "http://ns.adobe.com/GenericCustomNamespace/1.0/">',
  '\t<!ENTITY ns_adobe_xpath "http://ns.adobe.com/XPath/1.0/">',
  "]>",
  '<svg version="1.1" id="Layer_1" xmlns:x="&ns_extend;" xmlns:i="&ns_ai;" xmlns:graph="&ns_graphs;"',
  '\t xmlns="http://www.w3.org/2000/svg" xmlns:xlink="http://www.w3.org/1999/xlink" x="0px" y="0px" viewBox="0 0 100 100">',
  "</svg>",
].join("\r\n");

// Illustrator 10 to CS2 ("SVG Version: 6.00 Build 51448") declare the SVG
// namespace itself as an entity, which browsers expand.
const ILLUSTRATOR_CS2 = [
  '<?xml version="1.0" encoding="utf-8"?>',
  "<!-- Generator: Adobe Illustrator 12.0.0, SVG Export Plug-In . SVG Version: 6.00 Build 51448)  -->",
  '<!DOCTYPE svg PUBLIC "-//W3C//DTD SVG 1.1//EN" "http://www.w3.org/Graphics/SVG/1.1/DTD/svg11.dtd" [',
  '\t<!ENTITY ns_extend "http://ns.adobe.com/Extensibility/1.0/">',
  '\t<!ENTITY ns_ai "http://ns.adobe.com/AdobeIllustrator/10.0/">',
  '\t<!ENTITY ns_graphs "http://ns.adobe.com/Graphs/1.0/">',
  '\t<!ENTITY ns_svg "http://www.w3.org/2000/svg">',
  '\t<!ENTITY ns_xlink "http://www.w3.org/1999/xlink">',
  "]>",
  '<svg  xmlns:x="&ns_extend;" xmlns:i="&ns_ai;" xmlns:graph="&ns_graphs;" i:viewOrigin="0 100" i:rulerOrigin="0 0" i:pageBounds="0 100 100 0"',
  '\t xmlns="&ns_svg;" xmlns:xlink="&ns_xlink;" width="100" height="100" viewBox="0 0 100 100" overflow="visible" enable-background="new 0 0 100 100" xml:space="preserve">',
  "</svg>",
].join("\r\n");

// Non-ASCII names, built from code points so the source stays plain ASCII.
const N_TILDE = String.fromCodePoint(0xf1);
const JAPAN = String.fromCodePoint(0x65e5, 0x672c);
const TOKYO = String.fromCodePoint(0x6771, 0x4eac);
const MOSCOW = String.fromCodePoint(0x41c, 0x43e, 0x441, 0x43a, 0x432, 0x430);
const IDEOGRAPHIC_SPACE = String.fromCodePoint(0x3000);

const temps: string[] = [];
afterAll(() => {
  for (const dir of temps) rmSync(dir, { recursive: true, force: true });
});
function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "hs-slate-logos-"));
  temps.push(dir);
  return dir;
}

// A cahsfb-logos folder holding exactly these files (null makes a subfolder).
function folder(files: Record<string, Buffer | string | null>): string {
  const dir = join(tempDir(), "cahsfb-logos");
  mkdirSync(dir);
  for (const [name, body] of Object.entries(files)) {
    if (body === null) mkdirSync(join(dir, name));
    else writeFileSync(join(dir, name), body);
  }
  return dir;
}

const sha = (bytes: Buffer) => createHash("sha256").update(bytes).digest("hex");
// Whole files, byte for byte: what buf.equals does, but the root tsconfig's
// types leave equals off the Buffer that readFileSync returns.
const sameBytes = (a: Uint8Array, b: Uint8Array) => Buffer.compare(a, b) === 0;
const slugOf = (url: string) => url.slice(URL_PREFIX.length).split(".")[0];
const DUPES = "Duplicate names (differ only by case, punctuation or extension): ";

// Windows and macOS file systems cannot hold "Foo.png" next to "foo.png".
const caseInsensitiveFs = (() => {
  const dir = tempDir();
  writeFileSync(join(dir, "a"), "");
  return existsSync(join(dir, "A"));
})();

describe("constants", () => {
  it("match the spec", () => {
    expect(LOGOS_DIR).toBe(join(ROOT, "cahsfb-logos"));
    expect(LOGOS_DIR_ENV).toBe("HS_SLATE_LOGOS_DIR");
    expect(URL_PREFIX).toBe("/logos/");
    expect(WARN_BYTES).toBe(5 * 1024 * 1024);
    expect(MAX_BYTES).toBe(25 * 1024 * 1024);
    expect(TYPES).toEqual({ png: "image/png", jpg: "image/jpeg", jpeg: "image/jpeg", webp: "image/webp", svg: "image/svg+xml" });
  });
});

describe("sniffType", () => {
  it("reads PNG, JPEG and WebP from their signatures", () => {
    expect(sniffType(png())).toBe("image/png");
    expect(sniffType(jpeg())).toBe("image/jpeg");
    expect(sniffType(webp())).toBe("image/webp");
    expect(sniffType(new Uint8Array(png()))).toBe("image/png");
  });

  it("reads SVG after an XML declaration, comments, a doctype or a byte order mark", () => {
    const texts = [
      "<svg>",
      "<svg/>",
      '<svg\nxmlns="http://www.w3.org/2000/svg">',
      "<SVG viewBox='0 0 1 1'></SVG>",
      '<?xml version="1.0" encoding="UTF-8"?>\n<svg xmlns="http://www.w3.org/2000/svg"></svg>',
      "<!-- Generator: Adobe Illustrator 27.0.0 -->\r\n<svg></svg>",
      '<!DOCTYPE svg PUBLIC "-//W3C//DTD SVG 1.1//EN" "http://www.w3.org/Graphics/SVG/1.1/DTD/svg11.dtd">\n<svg></svg>',
      ' \r\n<?xml version="1.0"?>\r\n<!-- one -->\r\n<!DOCTYPE svg>\r\n<!-- two\nlines -->\r\n<svg></svg>',
    ];
    for (const text of texts) expect(sniffType(Buffer.from(text)), text).toBe("image/svg+xml");
    expect(sniffType(Buffer.concat([BOM, Buffer.from("<svg></svg>")]))).toBe("image/svg+xml");
    expect(sniffType(Buffer.concat([BOM, Buffer.from('<?xml version="1.0"?><svg></svg>')]))).toBe("image/svg+xml");
  });

  it("reads the headers real SVG exporters write", () => {
    const cases: [string, Buffer][] = [
      ["Illustrator, a DOCTYPE with ENTITY declarations", Buffer.from(ILLUSTRATOR)],
      ["Illustrator in UTF-16 little endian", utf16le(ILLUSTRATOR)],
      ["Illustrator in UTF-16 big endian", utf16be(ILLUSTRATOR)],
      ["Illustrator after a UTF-8 byte order mark", Buffer.concat([BOM, Buffer.from(ILLUSTRATOR)])],
      ["a stylesheet instruction", Buffer.from('<?xml version="1.0"?>\n<?xml-stylesheet type="text/css" href="logo.css"?>\n<svg></svg>')],
      ["a namespace prefix on the root", Buffer.from('<svg:svg xmlns:svg="http://www.w3.org/2000/svg"></svg:svg>')],
      ["a comment over 4 KB", Buffer.from(`<!-- ${"x".repeat(5000)} -->\n<svg></svg>`)],
      ["a comment holding >", Buffer.from("<!-- a > b -->\n<svg></svg>")],
      ["a subset whose comment and quoted value hold ] and >", Buffer.from('<!DOCTYPE svg [\n<!-- the ] and > -->\n<!ENTITY b "]>">\n]>\n<svg></svg>')],
      ["SVG after 60 KB of blank", Buffer.from(`${" ".repeat(60 * 1024)}<svg></svg>`)],
    ];
    for (const [label, bytes] of cases) expect(sniffType(bytes), label).toBe("image/svg+xml");
  });

  it("is null for anything else", () => {
    const cases: [string, Buffer][] = [
      ["empty", Buffer.alloc(0)],
      ["text", Buffer.from("hello")],
      ["HTML with an SVG inside", Buffer.from("<!doctype html><html><body><svg></svg></body></html>")],
      ["UTF-16 HTML with an SVG inside", utf16le("<!doctype html><html><body><svg></svg></body></html>")],
      ["XHTML after a stylesheet instruction", Buffer.from('<?xml version="1.0"?><?xml-stylesheet href="a.xsl"?><html xmlns="http://www.w3.org/1999/xhtml"><svg/></html>')],
      ["XML that is not SVG", Buffer.from('<?xml version="1.0"?><svgfoo/>')],
      ["XML with a DOCTYPE subset that is not SVG", Buffer.from('<?xml version="1.0"?><!DOCTYPE note [ <!ENTITY a "b"> ]><note/>')],
      ["an element named svgx", Buffer.from("<svgx></svgx>")],
      ["a prefixed element named svgx", Buffer.from("<svg:svgx/>")],
      ["SVG inside a comment that never closes", Buffer.from("<!-- <svg></svg>")],
      ["SVG after 64 KB of blank", Buffer.from(`${" ".repeat(64 * 1024)}<svg></svg>`)],
      // A lazy pattern backtracks through every way to split these and never
      // returns; each piece here ends at its first terminator.
      ["60 KB of comments and instructions before HTML", Buffer.from(`${"<?pi?><!--c-->".repeat(4400)}<html/>`)],
      ["GIF", Buffer.from("GIF89a\x01\x00\x01\x00")],
      ["PDF", Buffer.from("%PDF-1.7")],
      ["WAV (RIFF, not WebP)", Buffer.concat([Buffer.from("RIFF"), Buffer.from([0x24, 0, 0, 0]), Buffer.from("WAVEfmt ")])],
      ["a cut PNG signature", Buffer.from(PNG_SIG.slice(0, 7))],
      ["two JPEG bytes", Buffer.from([0xff, 0xd8])],
      ["RIFF alone", Buffer.from("RIFF")],
    ];
    for (const [label, bytes] of cases) expect(sniffType(bytes), label).toBeNull();
  });

  it("answers null fast on files built to make the pattern backtrack", () => {
    // Every piece of the pattern matches exactly one way. A DOCTYPE whose
    // blanks before ">" could split two ways took 3 seconds on each of the
    // first two inputs and hours on the third, so the bounded ones come
    // first: a regression fails there instead of hanging the run.
    const blank = " ".repeat(65000);
    const cases: [string, string][] = [
      ["a DOCTYPE with 65,000 blanks and no >", `<!DOCTYPE${blank}`],
      ["24 empty DOCTYPEs before HTML", `${"<!DOCTYPE >".repeat(24)}<x/>`],
      ["40 empty DOCTYPEs before HTML", `${"<!DOCTYPE >".repeat(40)}<x/>`],
      ["DOCTYPEs with a subset and blanks before HTML", `${"<!DOCTYPE x [ ]  >".repeat(400)}<x/>`],
      ["a subset with 65,000 blanks after it and no >", `<!DOCTYPE [ ]${blank}`],
      ["65,000 [ in a DOCTYPE", `<!DOCTYPE ${"[".repeat(65000)}`],
      ["a subset of 65,000 blanks that never closes", `<!DOCTYPE [${blank}`],
      ["a subset of 65,000 <", `<!DOCTYPE [${"<".repeat(65000)}`],
      ["a subset of comments that never closes", `<!DOCTYPE [${"<!-- -->".repeat(8000)}`],
      ["a subset of quoted ] that never closes", `<!DOCTYPE [${'"]"'.repeat(20000)}`],
      ["a quoted value in a subset that never closes", `<!DOCTYPE ["${"x".repeat(65000)}`],
      ["a comment of dashes in a subset that never closes", `<!DOCTYPE [<!--${"-".repeat(65000)}`],
      ["an instruction of 65,000 ? and no >", `<?${"?".repeat(65000)}`],
      ["an instruction of 65,000 blanks", `<?${blank}`],
      ["4,000 instructions before HTML", `${"<?pi ?>".repeat(4000)}<x/>`],
      ["a comment of 65,000 dashes", `<!--${"-".repeat(65000)}`],
      ["a comment of 30,000 ->", `<!--${"->".repeat(30000)}`],
      ["4,000 comments before HTML", `${"<!-- -->".repeat(4000)}<x/>`],
      ["65,000 blanks between an instruction and HTML", `<?pi?>${blank}<x/>`],
      ["every piece, 1,900 times, before HTML", `${"<?pi?> <!--c--> <!DOCTYPE x [ ]> ".repeat(1900)}<x/>`],
      ["a root name of 65,000 letters", `<${"a".repeat(65000)}`],
      ["20,000 prefixes", "<a:".repeat(20000)],
    ];
    for (const [label, text] of cases) {
      const start = performance.now();
      expect(sniffType(Buffer.from(text)), label).toBeNull();
      expect(performance.now() - start, label).toBeLessThan(200);
    }
  });
});

describe("formatBytes", () => {
  it("shows whole KB under 1 MB and one decimal MB above", () => {
    expect(formatBytes(0)).toBe("0 KB");
    expect(formatBytes(1)).toBe("1 KB");
    expect(formatBytes(1536)).toBe("2 KB");
    expect(formatBytes(78100)).toBe("76 KB");
    expect(formatBytes(1024 * 1024)).toBe("1.0 MB");
    expect(formatBytes(8340341)).toBe("8.0 MB");
    expect(formatBytes(WARN_BYTES + 1)).toBe("5.0 MB");
    expect(formatBytes(MAX_BYTES + 1)).toBe("25.0 MB");
  });
});

describe("scanLogos: the manifest", () => {
  it("names each logo after its file without the extension, sorted by name", () => {
    const files: Record<string, Buffer> = {
      "St. John Bosco.png": png("bosco"),
      "Mater Dei.jpg": jpeg("mater"),
      "SICP.webp": webp("sicp"),
      "De La Salle.svg": svg("dls"),
      "apple.jpeg": jpeg("apple"),
      "Grant H.S..png": png("grant"),
      "Team 10.png": png("t10"),
      "Team 9.png": png("t9"),
      "Zed.PNG": png("zed"),
    };
    const dir = folder(files);
    const { logos, warnings, errors } = scanLogos(dir);
    expect(warnings).toEqual([]);
    expect(errors).toEqual([]);
    // Case-insensitive, numbers in numeric order, only the last dot ends the name.
    expect(logos.map((l) => [l.name, l.file, l.ext, l.type])).toEqual([
      ["apple", "apple.jpeg", "jpeg", "image/jpeg"],
      ["De La Salle", "De La Salle.svg", "svg", "image/svg+xml"],
      ["Grant H.S.", "Grant H.S..png", "png", "image/png"],
      ["Mater Dei", "Mater Dei.jpg", "jpg", "image/jpeg"],
      ["SICP", "SICP.webp", "webp", "image/webp"],
      ["St. John Bosco", "St. John Bosco.png", "png", "image/png"],
      ["Team 9", "Team 9.png", "png", "image/png"],
      ["Team 10", "Team 10.png", "png", "image/png"],
      ["Zed", "Zed.PNG", "png", "image/png"],
    ]);
    for (const l of logos) {
      const bytes = files[l.file];
      expect(l.bytes).toBe(bytes.length);
      expect(l.sha256).toBe(sha(bytes));
      expect(l.path).toBe(join(dir, l.file));
      expect(l.link).toBe(l.name);
      expect(l.url).toMatch(/^\/logos\/[a-z0-9-]+\.[0-9a-f]{12}\.(png|jpg|webp|svg)$/);
      expect(l.url.split(".")[1]).toBe(l.sha256.slice(0, 12));
    }
    const urlOf = (name: string) => logos.find((l) => l.name === name)!.url;
    expect(urlOf("St. John Bosco")).toBe(`/logos/st-john-bosco.${sha(files["St. John Bosco.png"]).slice(0, 12)}.png`);
    expect(urlOf("apple")).toBe(`/logos/apple.${sha(files["apple.jpeg"]).slice(0, 12)}.jpg`);
    expect(urlOf("Grant H.S.")).toMatch(/^\/logos\/grant-h-s\.[0-9a-f]{12}\.png$/);
    expect(urlOf("De La Salle")).toMatch(/^\/logos\/de-la-salle\.[0-9a-f]{12}\.svg$/);
  });

  it("builds the url slug from ASCII letters, digits and single dashes", () => {
    const long = `${"x".repeat(59)} yz`;
    const files = {
      "St. Mary's Prep.png": png("1"),
      [`Ca${N_TILDE}ada College.png`]: png("2"),
      "Bishop Amat (JV) #2.png": png("3"),
      "---.png": png("4"),
      [`${JAPAN}.png`]: png("5"),
      [`${long}.png`]: png("6"),
      [`${"a".repeat(70)}.png`]: png("7"),
      "-Dash-.png": png("8"),
    };
    const { logos } = scanLogos(folder(files));
    const slug = (name: string) => slugOf(logos.find((l) => l.name === name)!.url);
    expect(slug("St. Mary's Prep")).toBe("st-marys-prep");
    expect(slug(`Ca${N_TILDE}ada College`)).toBe("canada-college");
    expect(slug("Bishop Amat (JV) #2")).toBe("bishop-amat-jv-2");
    expect(slug("---")).toBe("logo");
    expect(slug(JAPAN)).toBe("logo");
    // Cut to 60 characters, then the dash the cut left at the end dropped.
    expect(slug(long)).toBe("x".repeat(59));
    expect(slug("a".repeat(70))).toBe("a".repeat(60));
    expect(slug("-Dash-")).toBe("dash");
  });

  it("links logos that share an exact name by their file names", () => {
    const { logos, warnings } = scanLogos(folder({ "Clovis.png": png("c1"), "Clovis.svg": svg("c2"), "Grant.png": png("g") }));
    expect(logos.map((l) => [l.name, l.file, l.link])).toEqual([
      ["Clovis", "Clovis.png", "Clovis.png"],
      ["Clovis", "Clovis.svg", "Clovis.svg"],
      ["Grant", "Grant.png", "Grant"],
    ]);
    expect(warnings).toEqual([`${DUPES}"Clovis.png", "Clovis.svg"`]);
  });

  it("gives the page only name, file, ext, type, bytes, url and link", () => {
    const dir = folder({ "Mater Dei.png": png("m"), "Folsom.png": webp("f") });
    const { logos } = scanLogos(dir);
    const manifest = clientManifest(logos);
    expect(manifest.map((l) => Object.keys(l))).toEqual([
      ["name", "file", "ext", "type", "bytes", "url", "link"],
      ["name", "file", "ext", "type", "bytes", "url", "link"],
    ]);
    expect(manifest[0]).toEqual({ name: "Folsom", file: "Folsom.png", ext: "png", type: "image/webp", bytes: webp("f").length, url: logos[0].url, link: "Folsom" });
    expect(JSON.stringify(manifest)).not.toContain(logos[0].sha256);
    expect(JSON.stringify(manifest)).not.toContain("cahsfb-logos");
  });
});

describe("scanLogos: warnings and errors", () => {
  const big = (n: number, tag: string) => {
    const b = Buffer.alloc(n);
    Buffer.from(PNG_SIG).copy(b);
    b.write(tag, 8);
    return b;
  };

  it("warns over 5 MB (strictly) and still ships the file", () => {
    const { logos, warnings, errors } = scanLogos(folder({ "At Limit.png": big(WARN_BYTES, "a"), "Over Limit.png": big(WARN_BYTES + 1, "b") }));
    expect(logos.map((l) => [l.file, l.bytes])).toEqual([
      ["At Limit.png", WARN_BYTES],
      ["Over Limit.png", WARN_BYTES + 1],
    ]);
    expect(warnings).toEqual(['"Over Limit.png" is 5.0 MB, over the 5 MB guideline']);
    expect(errors).toEqual([]);
  });

  it("stops at Cloudflare's 25 MB per-file limit with an error, not a throw", () => {
    const dir = folder({ "Huge.png": png("h"), "Max.png": png("m"), "Fine.png": png("f") });
    // Grown in place (zero filled) so the test writes no 25 MB buffers.
    truncateSync(join(dir, "Huge.png"), MAX_BYTES + 1);
    truncateSync(join(dir, "Max.png"), MAX_BYTES);
    const { logos, warnings, errors } = scanLogos(dir);
    expect(errors).toEqual([`"Huge.png" is 25.0 MB, over Cloudflare's 25 MB per-file limit`]);
    expect(logos.map((l) => l.file)).toEqual(["Fine.png", "Max.png"]);
    expect(warnings).toEqual(['"Max.png" is 25.0 MB, over the 5 MB guideline']);
  });

  it("skips unsupported types, whatever the bytes", () => {
    const { logos, warnings } = scanLogos(
      folder({ "notes.txt": "hi", "Logo.gif": png("gif"), README: "x", "archive.tar.gz": "x", "Old.bmp": "BM", "Bosco.png": png("b") }),
    );
    expect(logos.map((l) => l.file)).toEqual(["Bosco.png"]);
    expect(warnings).toEqual(
      ["archive.tar.gz", "Logo.gif", "notes.txt", "Old.bmp", "README"].map((f) => `"${f}" is not a supported type (png, jpg, jpeg, webp, svg); skipped`),
    );
  });

  it("skips files whose bytes are not an image", () => {
    const { logos, warnings } = scanLogos(
      folder({ "Empty.png": "", "Text.png": "hello", "Page.svg": "<html><svg></svg></html>", "Fake.jpg": "GIF89a", "Real.svg": svg("r") }),
    );
    expect(logos.map((l) => l.file)).toEqual(["Real.svg"]);
    expect(warnings).toEqual(["Empty.png", "Fake.jpg", "Page.svg", "Text.png"].map((f) => `"${f}" is not a PNG, JPEG, WebP or SVG image; skipped`));
  });

  it("ships a file whose bytes do not match its extension as is, typed by its bytes", () => {
    const { logos, warnings } = scanLogos(
      folder({ "Folsom.png": webp("f"), "Photo.jpg": png("p"), "Shot.svg": png("s"), "Vector.png": svg("v"), "Wide.webp": jpeg("w") }),
    );
    expect(warnings).toEqual([
      '"Folsom.png" contains a WebP image, not PNG; deployed unchanged as image/webp',
      '"Photo.jpg" contains a PNG image, not JPEG; deployed unchanged as image/png',
      '"Shot.svg" contains a PNG image, not SVG; deployed unchanged as image/png',
      '"Vector.png" contains a SVG image, not PNG; deployed unchanged as image/svg+xml',
      '"Wide.webp" contains a JPEG image, not WebP; deployed unchanged as image/jpeg',
    ]);
    expect(logos.map((l) => [l.file, l.ext, l.type, l.url.split(".").pop()])).toEqual([
      ["Folsom.png", "png", "image/webp", "webp"],
      ["Photo.jpg", "jpg", "image/png", "png"],
      ["Shot.svg", "svg", "image/png", "png"],
      ["Vector.png", "png", "image/svg+xml", "svg"],
      ["Wide.webp", "webp", "image/jpeg", "jpg"],
    ]);
  });

  it("warns about an SVG whose root lacks the SVG namespace, and still ships it", () => {
    const NS = "http://www.w3.org/2000/svg";
    const files = {
      "Present.svg": `<svg xmlns="${NS}" viewBox="0 0 1 1"/>`,
      "Single Quotes.svg": `<svg viewBox='0 0 1 1' xmlns='${NS}'></svg>`,
      "Spaced.svg": `<svg\r\n\txmlns = "${NS}"\n></svg>`,
      "Illustrator.svg": ILLUSTRATOR,
      "Illustrator UTF-16.svg": utf16le(ILLUSTRATOR),
      "Illustrator CS2.svg": ILLUSTRATOR_CS2,
      "Character References.svg": '<svg xmlns="http://www.w3.org/2000/&#115;v&#x67;"/>',
      "Prefixed.svg": `<svg:svg xmlns:svg="${NS}"></svg:svg>`,
      // A web page's inline <svg> copied out as is.
      "Missing.svg": '<svg viewBox="0 0 1 1"><title>Texas</title></svg>',
      "Bare.svg": "<svg/>",
      "Child Only.svg": `<svg viewBox="0 0 1 1"><g xmlns="${NS}"/></svg>`,
      "In A Value.svg": `<svg data-x='xmlns="${NS}"'></svg>`,
      "Other Namespace.svg": '<svg xmlns="http://www.w3.org/1999/xhtml"></svg>',
      "Prefix Undeclared.svg": `<svg:svg xmlns="${NS}"></svg:svg>`,
      "Prefix Only.svg": `<svg xmlns:svg="${NS}"></svg>`,
      "Vector.png": '<?xml version="1.0"?><svg width="1"></svg>',
    };
    const { logos, warnings, errors } = scanLogos(folder(files));
    expect(errors).toEqual([]);
    expect(logos.map((l) => l.file).sort()).toEqual(Object.keys(files).sort());
    const without = (file: string, attr = "xmlns") =>
      `"${file}" is an SVG without ${attr}="${NS}"; browsers will not display it (Download still gives the file)`;
    expect(warnings).toEqual([
      without("Bare.svg"),
      without("Child Only.svg"),
      without("In A Value.svg"),
      without("Missing.svg"),
      without("Other Namespace.svg"),
      without("Prefix Only.svg"),
      without("Prefix Undeclared.svg", "xmlns:svg"),
      '"Vector.png" contains a SVG image, not PNG; deployed unchanged as image/svg+xml',
      without("Vector.png"),
    ]);
  });

  it("expands character and entity references in the root's namespace as Chrome does", () => {
    const NS = "http://www.w3.org/2000/svg";
    // Entities e1 to en, each a reference to the next, the last holding `last`.
    const chain = (n: number, last: string) =>
      Array.from({ length: n }, (_, i) => `<!ENTITY e${i + 1} "${i + 1 < n ? `&e${i + 2};` : last}">`).join("");
    const doc = (subset: string, xmlns: string) => `<!DOCTYPE svg [${subset}]><svg xmlns="${xmlns}"/>`;
    // q's first reference reaches two entities below q, its last only one.
    const reused = '<!ENTITY z ""><!ENTITY y "&z;"><!ENTITY q "&y;&z;">';
    // Headless Chrome 154 draws each of these files...
    const drawn = {
      "Illustrator CS2 UTF-16.svg": utf16le(ILLUSTRATOR_CS2),
      "Single Quoted.svg": doc(`<!ENTITY ns_svg '${NS}'>`, "&ns_svg;"),
      // Read where it is used, so it may name an entity declared after it.
      "Nested.svg": doc('<!ENTITY ns "http://www.w3.org/&year;/svg"><!ENTITY year "2000">', "&ns;"),
      // &#38; is replaced when ns is declared, so &#115; is read after it.
      "Double Escaped.svg": doc('<!ENTITY ns "http://www.w3.org/2000/&#38;#115;vg">', "&ns;"),
      "Twice, Right First.svg": doc(`<!ENTITY ns "${NS}"><!ENTITY ns "x">`, "&ns;"),
      "39 Deep.svg": doc(chain(39, NS), "&e1;"),
      // q is expanded once, then used again 37 deep, so z sits 39 deep.
      "Reused 39 Deep.svg": doc(`${reused}${chain(36, "&q;")}`, `&q;${NS}&e1;`),
    };
    // ...and none of these.
    const refused = {
      "Undeclared.svg": '<svg xmlns="&ns_svg;"/>',
      "Other Namespace.svg": doc('<!ENTITY ns_svg "http://www.w3.org/1999/xhtml">', "&ns_svg;"),
      "In A Comment.svg": doc(`<!-- <!ENTITY ns_svg "${NS}"> -->`, "&ns_svg;"),
      "Lowercase Doctype.svg": doc(`<!ENTITY ns_svg "${NS}">`, "&ns_svg;").replace("DOCTYPE", "doctype"),
      // An external entity's system id, quoted.
      "In A Quoted Id.svg": doc(`<!ENTITY ext SYSTEM "<!ENTITY ns_svg '${NS}'>">`, "&ns_svg;"),
      "Parameter Entity.svg": doc(`<!ENTITY % ns_svg "${NS}">`, "&ns_svg;"),
      "Colon In The Name.svg": doc(`<!ENTITY ns:svg "${NS}">`, "&ns:svg;"),
      "Digit First.svg": doc(`<!ENTITY 1ns "${NS}">`, "&1ns;"),
      "Twice, Right Last.svg": doc(`<!ENTITY ns "x"><!ENTITY ns "${NS}">`, "&ns;"),
      "Predefined Redeclared.svg": doc(`<!ENTITY lt "${NS}">`, "&lt;"),
      "Escaped Ampersand.svg": doc('<!ENTITY ns "http://www.w3.org/2000/&amp;#115;vg">', "&ns;"),
      "Bare Ampersand.svg": '<svg xmlns="http://www.w3.org/2000/s&vg"/>',
      "Uppercase Hex.svg": '<svg xmlns="http://www.w3.org/2000/&#X73;vg"/>',
      "Circular.svg": doc('<!ENTITY a "&b;"><!ENTITY b "&a;">', "&a;"),
      "40 Deep.svg": doc(chain(40, NS), "&e1;"),
      "Reused 40 Deep.svg": doc(`${reused}${chain(37, "&q;")}`, `&q;${NS}&e1;`),
    };
    const { logos, warnings, errors } = scanLogos(folder({ ...drawn, ...refused }));
    expect(errors).toEqual([]);
    expect(logos).toHaveLength(Object.keys(drawn).length + Object.keys(refused).length);
    const without = (file: string) =>
      `"${file}" is an SVG without xmlns="${NS}"; browsers will not display it (Download still gives the file)`;
    expect([...warnings].sort()).toEqual(Object.keys(refused).map(without).sort());
  });

  it("expands entity references fast, whatever the file", () => {
    // Entity a0 holds `leaf`, and each of a1 to an names the one before it
    // `refs` times. Expanding an entity at every use instead of once takes
    // over a second on the first case and never ends on the third; going
    // on past the namespace's length builds a string too long for
    // JavaScript on the second and fourth. A circle stopped only by the
    // nesting limit reads its 21,000 references 40 times, and a chain
    // followed past the limit overflows the stack.
    const blowUp = (n: number, refs: number, leaf: string) => {
      const levels = Array.from({ length: n }, (_, i) => `<!ENTITY a${i + 1} "${`&a${i};`.repeat(refs)}">`);
      return `<!DOCTYPE svg [<!ENTITY a0 "${leaf}">${levels.join("")}]><svg xmlns="&a${n};"/>`;
    };
    const chain = Array.from({ length: 2000 }, (_, i) => `<!ENTITY e${i} "&e${i + 1};">`).join("");
    const cases: [string, string][] = [
      ["20 levels of 2 empty references", blowUp(20, 2, "")],
      ["12 levels of 10 references", blowUp(12, 10, "x")],
      ["39 levels of 100 empty references", blowUp(39, 100, "")],
      ["39 levels of 100 references", blowUp(39, 100, "x")],
      ["a chain of 2,000 entities", `<!DOCTYPE svg [${chain}]><svg xmlns="&e0;"/>`],
      ["20,000 references to an empty entity", `<!DOCTYPE svg [<!ENTITY e "">]><svg xmlns="${"&e;".repeat(20000)}"/>`],
      ["a circle after 21,000 references", `<!DOCTYPE svg [<!ENTITY e ""><!ENTITY a "${"&e;".repeat(21000)}&a;">]><svg xmlns="&a;"/>`],
      ["3,000 namespaces naming 5,000 references", `<!DOCTYPE svg [<!ENTITY e ""><!ENTITY w "${"&e;".repeat(5000)}">]><svg${' xmlns="&w;"'.repeat(3000)}/>`],
      ["a character reference of 60,000 digits", `<svg xmlns="&#${"1".repeat(60000)};"/>`],
      // A name that took Unicode blanks would split them every way with
      // the "\s+" after it.
      ["a declaration with 20,000 ideographic spaces", `<!DOCTYPE svg [<!ENTITY a${IDEOGRAPHIC_SPACE.repeat(20000)}]><svg xmlns="&a;"/>`],
    ];
    for (const [label, text] of cases) {
      const dir = folder({ "Logo.svg": text });
      const start = performance.now();
      const { logos, warnings } = scanLogos(dir);
      expect(performance.now() - start, label).toBeLessThan(50);
      expect(logos, label).toHaveLength(1);
      expect(warnings, label).toHaveLength(1);
    }
  });

  it("reads a long root start tag fast", () => {
    const cases = {
      "Names.svg": `<svg${" a".repeat(30000)}>`,
      "Open Value.svg": `<svg a="${"x".repeat(65000)}`,
      "Many.svg": `<svg${' a="b"'.repeat(9000)}>`,
    };
    const dir = folder(cases);
    const start = performance.now();
    const { logos, warnings } = scanLogos(dir);
    expect(performance.now() - start).toBeLessThan(200);
    expect(logos).toHaveLength(3);
    expect(warnings).toHaveLength(3);
  });

  it("treats .jpg and .jpeg as the same type", () => {
    const { logos, warnings } = scanLogos(folder({ "A.jpg": jpeg("a"), "B.jpeg": jpeg("b"), "C.JPEG": jpeg("c") }));
    expect(warnings).toEqual([]);
    expect(logos.map((l) => [l.ext, l.type, l.url.split(".").pop()])).toEqual([
      ["jpg", "image/jpeg", "jpg"],
      ["jpeg", "image/jpeg", "jpg"],
      ["jpeg", "image/jpeg", "jpg"],
    ]);
  });

  it("warns once per group of names that differ only by case, punctuation or extension", () => {
    const { logos, warnings } = scanLogos(
      folder({
        "Mater Dei.png": png("m1"),
        "mater dei.jpg": jpeg("m2"),
        "Clovis.png": png("c1"),
        "Clovis.svg": svg("c2"),
        "St. John Bosco.png": png("b1"),
        "St John Bosco.png": png("b2"),
        "ST-JOHN-BOSCO.webp": webp("b3"),
        "Grant.png": png("g"),
      }),
    );
    // Duplicates are only warnings: every file still ships.
    expect(logos).toHaveLength(8);
    const bosco = logos.filter((l) => l.name.toLowerCase().replace(/[^a-z]/g, "") === "stjohnbosco").map((l) => `"${l.file}"`);
    expect(bosco).toHaveLength(3);
    expect(warnings).toEqual([
      `${DUPES}"Clovis.png", "Clovis.svg"`,
      `${DUPES}"Mater Dei.png", "mater dei.jpg"`,
      `${DUPES}${bosco.join(", ")}`,
    ]);
    // Names that differ only by case are not the same name, so links stay names.
    expect(logos.filter((l) => l.name.toLowerCase() === "mater dei").map((l) => l.link)).toEqual(["Mater Dei", "mater dei"]);
  });

  it("keeps non-Latin letters apart, so different names are not duplicates", () => {
    // Each of these names has no a-z letters, so a key that kept only those
    // would be empty for all three and warn that they are one school.
    const { logos, warnings } = scanLogos(folder({ [`${JAPAN}.png`]: png("j"), [`${TOKYO}.png`]: png("t"), [`${MOSCOW}.png`]: png("m") }));
    expect(logos).toHaveLength(3);
    expect(warnings).toEqual([]);
  });

  it.skipIf(caseInsensitiveFs)("warns about names that differ only by case with the same extension", () => {
    const { warnings } = scanLogos(folder({ "Foo.png": png("1"), "foo.png": png("2") }));
    expect(warnings).toEqual([`${DUPES}"Foo.png", "foo.png"`]);
  });

  it("ignores subfolders with a warning", () => {
    const dir = folder({ old: null, "Grant.png": png("g") });
    writeFileSync(join(dir, "old", "Inner.png"), png("i"));
    const { logos, warnings } = scanLogos(dir);
    expect(logos.map((l) => l.file)).toEqual(["Grant.png"]);
    expect(warnings).toEqual(['"old" is a folder; subfolders are ignored']);
  });

  it("treats a link as an unsupported file", () => {
    const dir = folder({ target: null, "Grant.png": png("g") });
    // A junction needs no special rights on Windows (a plain symlink does).
    symlinkSync(join(dir, "target"), join(dir, "Linked.png"), "junction");
    const { logos, warnings } = scanLogos(dir);
    expect(logos.map((l) => l.file)).toEqual(["Grant.png"]);
    expect(warnings).toEqual([
      '"Linked.png" is not a supported type (png, jpg, jpeg, webp, svg); skipped',
      '"target" is a folder; subfolders are ignored',
    ]);
  });

  it("silently ignores desktop.ini, Thumbs.db and dotfiles", () => {
    const { logos, warnings, errors } = scanLogos(
      folder({ "DESKTOP.INI": "[.ShellClassInfo]", "Thumbs.db": "x", ".DS_Store": "x", ".hidden.png": png("h"), "Grant.png": png("g") }),
    );
    expect(logos.map((l) => l.file)).toEqual(["Grant.png"]);
    expect(warnings).toEqual([]);
    expect(errors).toEqual([]);
  });

  it("reports a missing folder as a warning with no logos", () => {
    const base = tempDir();
    expect(scanLogos(join(base, "cahsfb-logos"))).toEqual({ logos: [], warnings: ["cahsfb-logos/ not found; no logos"], errors: [] });
    expect(scanLogos(join(base, "samples")).warnings).toEqual(["samples/ not found; no logos"]);
  });

  it("lists per-file warnings by file name, then duplicates", () => {
    const { warnings } = scanLogos(
      folder({ "b.txt": "x", "A Folder": null, "C.png": webp("c"), "Empty.svg": "", "Dupe.png": png("d1"), "dupe.jpg": jpeg("d2") }),
    );
    expect(warnings).toEqual([
      '"A Folder" is a folder; subfolders are ignored',
      '"b.txt" is not a supported type (png, jpg, jpeg, webp, svg); skipped',
      '"C.png" contains a WebP image, not PNG; deployed unchanged as image/webp',
      '"Empty.svg" is not a PNG, JPEG, WebP or SVG image; skipped',
      `${DUPES}"Dupe.png", "dupe.jpg"`,
    ]);
  });
});

describe("copyLogos", () => {
  it("copies every logo byte for byte under its url, whatever its type or line endings", () => {
    const files: Record<string, Buffer> = {
      "St. John Bosco.png": png("bosco"),
      "Mater Dei.jpg": jpeg("mater"),
      "Folsom.png": webp("folsom"),
      "De La Salle.svg": Buffer.concat([BOM, Buffer.from('<?xml version="1.0"?>\r\n<svg>\r\n<path d="M0 0"/>\n</svg>\r\n')]),
      "SICP.webp": webp("sicp"),
    };
    const { logos } = scanLogos(folder(files));
    const out = tempDir();
    expect(copyLogos(logos, out)).toBe(5);
    for (const l of logos) expect(sameBytes(readFileSync(join(out, l.url)), files[l.file]), l.file).toBe(true);
    expect(readdirSync(join(out, "logos")).sort()).toEqual(logos.map((l) => l.url.slice(URL_PREFIX.length)).sort());
    expect(verifyLogos(logos, out)).toEqual({ ok: true, problems: [] });
  });

  it("writes a url two logos share once", () => {
    const same = png("bosco");
    const { logos } = scanLogos(folder({ "St. John Bosco.png": same, "St John Bosco.png": same }));
    expect(logos).toHaveLength(2);
    expect(logos[0].url).toBe(logos[1].url);
    const out = tempDir();
    expect(copyLogos(logos, out)).toBe(1);
    expect(readdirSync(join(out, "logos"))).toHaveLength(1);
    expect(verifyLogos(logos, out).ok).toBe(true);
  });

  it("re-reads each copy and throws when it differs from the scan, leaving no copy behind", () => {
    const dir = folder({ "Grant.png": png("g") });
    const { logos } = scanLogos(dir);
    writeFileSync(join(dir, "Grant.png"), png("edited"));
    const out = tempDir();
    expect(() => copyLogos(logos, out)).toThrow(/"Grant.png": the copy at .* does not match the scanned file .*; removed it$/);
    // The edited bytes never sit under the url named for the scanned hash.
    expect(existsSync(join(out, logos[0].url))).toBe(false);
    expect(readdirSync(join(out, "logos"))).toEqual([]);
  });

  it("writes nothing when there are no logos", () => {
    const out = tempDir();
    expect(copyLogos([], out)).toBe(0);
    expect(existsSync(join(out, "logos"))).toBe(false);
    expect(verifyLogos([], out)).toEqual({ ok: true, problems: [] });
  });
});

describe("verifyLogos", () => {
  function built() {
    const dir = folder({ "Grant.png": png("g"), "Mater Dei.svg": svg("m") });
    const { logos } = scanLogos(dir);
    const out = tempDir();
    copyLogos(logos, out);
    return { logos, out, grant: logos[0] };
  }

  it("catches a modified copy", () => {
    const { logos, out, grant } = built();
    const copy = join(out, grant.url);
    const bytes = readFileSync(copy);
    bytes[bytes.length - 1] ^= 1;
    writeFileSync(copy, bytes);
    expect(verifyLogos(logos, out)).toEqual({ ok: false, problems: [`"Grant.png": ${grant.url} in the build does not match the source byte for byte`] });
  });

  it("catches a missing copy", () => {
    const { logos, out, grant } = built();
    rmSync(join(out, grant.url));
    expect(verifyLogos(logos, out)).toEqual({ ok: false, problems: [`"Grant.png": ${grant.url} is missing from the build`] });
  });

  it("catches an extra file in the build", () => {
    const { logos, out } = built();
    writeFileSync(join(out, "logos", "stray.png"), png("stray"));
    expect(verifyLogos(logos, out)).toEqual({ ok: false, problems: ["/logos/stray.png is in the build but not in the logo folder"] });
  });

  it("catches a source edited after the scan", () => {
    const { logos, out, grant } = built();
    writeFileSync(grant.path, png("edited"));
    expect(verifyLogos(logos, out)).toEqual({
      ok: false,
      problems: ['"Grant.png" changed after the scan; build again', `"Grant.png": ${grant.url} in the build does not match the source byte for byte`],
    });
  });

  it("catches a source removed after the scan", () => {
    const { logos, out, grant } = built();
    rmSync(grant.path);
    const { ok, problems } = verifyLogos(logos, out);
    expect(ok).toBe(false);
    expect(problems).toHaveLength(1);
    expect(problems[0]).toMatch(/^"Grant.png" could not be read: /);
  });
});

describe("logosPlugin", () => {
  // Vite hooks are a function or { handler }; these tests drive them by hand.
  type Hook = (...args: unknown[]) => unknown;
  const hook = (h: unknown): Hook => (typeof h === "function" ? h : (h as { handler: Hook }).handler) as Hook;
  const RESOLVED = String.fromCharCode(0) + "virtual:logos";
  const ctx = {
    error: (message: string) => {
      throw new Error(message);
    },
  };

  function setup(dir?: string) {
    const logs: string[] = [];
    const logger = {
      info: (m: string) => logs.push(`info ${m}`),
      warn: (m: string) => logs.push(`warn ${m}`),
      error: (m: string) => logs.push(`error ${m}`),
    };
    const plugin = logosPlugin(dir === undefined ? undefined : { dir });
    const root = tempDir();
    hook(plugin.configResolved).call(undefined, { logger, root, build: { outDir: "dist" } });
    return { plugin, logs, out: join(root, "dist") };
  }

  it("serves virtual:logos and copies the files once the bundle is written", () => {
    const dir = folder({ "St. John Bosco.png": png("b"), "Folsom.png": webp("f") });
    const { plugin, logs, out } = setup(dir);
    expect(plugin.name).toBe("hs-slate-logos");
    hook(plugin.buildStart).call(ctx);
    expect(hook(plugin.resolveId).call(ctx, "virtual:logos")).toBe(RESOLVED);
    expect(hook(plugin.resolveId).call(ctx, "./App")).toBeNull();
    const code = String(hook(plugin.load).call(ctx, RESOLVED));
    expect(code.startsWith("export default ")).toBe(true);
    const { logos } = scanLogos(dir);
    expect(JSON.parse(code.slice("export default ".length, -1))).toEqual(clientManifest(logos));
    expect(hook(plugin.load).call(ctx, "/src/App.tsx")).toBeNull();
    hook(plugin.writeBundle).call(ctx);
    expect(verifyLogos(logos, out)).toEqual({ ok: true, problems: [] });
    expect(logs).toEqual([
      `info [logos] 2 logos from ${dir}`,
      'warn [logos] WARNING: "Folsom.png" contains a WebP image, not PNG; deployed unchanged as image/webp',
      `info [logos] copied 2 files byte for byte to ${join(out, "logos")}`,
    ]);
  });

  it("fails the build on an error", () => {
    const dir = folder({ "Huge.png": png("h"), "Grant.png": png("g") });
    truncateSync(join(dir, "Huge.png"), MAX_BYTES + 1);
    const { plugin } = setup(dir);
    expect(() => hook(plugin.buildStart).call(ctx)).toThrow(`[logos] "Huge.png" is 25.0 MB, over Cloudflare's 25 MB per-file limit`);
  });

  it("reads the folder named by HS_SLATE_LOGOS_DIR when given no dir", () => {
    const dir = folder({ "Grant.png": png("g") });
    const before = process.env[LOGOS_DIR_ENV];
    process.env[LOGOS_DIR_ENV] = dir;
    try {
      const { plugin, logs } = setup();
      hook(plugin.buildStart).call(ctx);
      expect(logs).toEqual([`info [logos] 1 logos from ${dir}`]);
    } finally {
      if (before === undefined) delete process.env[LOGOS_DIR_ENV];
      else process.env[LOGOS_DIR_ENV] = before;
    }
  });
});

describe("the real cahsfb-logos folder", () => {
  const real = scanLogos(LOGOS_DIR);

  it("scans without errors and copies every logo byte for byte", () => {
    expect(real.errors).toEqual([]);
    expect(real.logos.length).toBeGreaterThan(0);
    const out = tempDir();
    copyLogos(real.logos, out);
    for (const l of real.logos) expect(sameBytes(readFileSync(join(out, l.url)), readFileSync(join(LOGOS_DIR, l.file))), l.file).toBe(true);
    expect(verifyLogos(real.logos, out)).toEqual({ ok: true, problems: [] });
  });

  it("ships byte for byte in a real production build, with the manifest in the bundle", { timeout: 120_000 }, () => {
    const out = tempDir();
    // The build Aaron deploys: the real folder, a production React, no
    // test-runner variables leaking into import.meta.env.
    const env = { ...process.env };
    for (const key of Object.keys(env)) {
      if (key === LOGOS_DIR_ENV || key === "NODE_ENV" || key.startsWith("VITE")) delete env[key];
    }
    const vite = join(WEB, "node_modules", "vite", "bin", "vite.js");
    const r = spawnSync(process.execPath, [vite, "build", "--outDir", out, "--emptyOutDir"], { cwd: WEB, env, encoding: "utf8", timeout: 115_000 });
    expect(r.status, `${r.stdout}\n${r.stderr}`).toBe(0);
    expect(r.stdout).toContain(`[logos] ${real.logos.length} logos from ${LOGOS_DIR}`);

    for (const l of real.logos) expect(sameBytes(readFileSync(join(out, l.url)), readFileSync(l.path)), l.file).toBe(true);
    const urls = [...new Set(real.logos.map((l) => l.url.slice(URL_PREFIX.length)))].sort();
    expect(readdirSync(join(out, "logos")).sort()).toEqual(urls);

    const js = readdirSync(join(out, "assets"))
      .filter((f) => f.endsWith(".js"))
      .map((f) => readFileSync(join(out, "assets", f), "utf8"))
      .join("\n");
    for (const l of real.logos) expect(js.includes(l.url), `${l.url} in the bundle`).toBe(true);
  });

  it("is binary to git, so core.autocrlf never rewrites a logo", () => {
    const attr = spawnSync("git", ["check-attr", "text", "--", "cahsfb-logos/x.svg", "cahsfb-logos/x.png"], { cwd: ROOT, encoding: "utf8" });
    expect(attr.status).toBe(0);
    expect(attr.stdout.trim().split(/\r?\n/)).toEqual(["cahsfb-logos/x.svg: text: unset", "cahsfb-logos/x.png: text: unset"]);
    // Folder clutter stays out of git; logos do not.
    const ignored = (path: string) => spawnSync("git", ["check-ignore", "-q", "--", path], { cwd: ROOT }).status === 0;
    expect(ignored("cahsfb-logos/desktop.ini")).toBe(true);
    expect(ignored("cahsfb-logos/Thumbs.db")).toBe(true);
    expect(ignored("cahsfb-logos/.DS_Store")).toBe(true);
    expect(ignored("cahsfb-logos/x.svg")).toBe(false);
  });
});

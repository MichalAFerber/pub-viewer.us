// Headless-Chromium harness — serves this viewer with the *real* security
// headers (incl. CSP) from `_headers` and drives index.html, per the dev
// standards (§15). Exit 1 on any failure.
import { chromium } from "playwright";
import http from "node:http";
import { readFileSync, existsSync, statSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { checkFamily } from "./family.mjs";
import { checkPageView } from "./page-view.mjs";

const ROOT = process.cwd();
const PORT = Number(process.env.PORT) || 8099;

// -- #name= fixture. show() writes #name= before PUBCORE.parse() runs, so
// arbitrary bytes would reach the write path too — but they would bail to
// pubNotice("Not a Publisher file") and the load check would then be passing
// for a reason unrelated to the file. PUBCORE.parse() gates on nothing but
// the 8-byte OLE compound-file magic (everything after it is best-effort
// byte scanning), so the honest minimum is exactly that: the magic, plus a
// UTF-16LE run long enough for extractText() to surface.
const FIX = mkdtempSync(join(tmpdir(), "pub-harness-"));
const FIXTURE_PUB = join(FIX, "sample.pub");
writeFileSync(FIXTURE_PUB, Buffer.concat([
  Buffer.from([0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1]),  // CFB magic
  Buffer.alloc(504),                                              // rest of the header sector
  Buffer.from("Hello from the harness fixture.", "utf16le"),      // a run extractText() will find
]));

const H = {};
for (const line of readFileSync(join(ROOT, "_headers"), "utf8").split("\n")) {
  const m = line.match(/^[ \t]+([A-Za-z0-9-]+):[ \t]*(.+?)\s*$/);
  if (m && !line.trim().startsWith("#")) H[m[1]] = m[2];
}
if (!H["Content-Security-Policy"]) {
  console.error("FAIL: no Content-Security-Policy found in _headers");
  process.exit(1);
}

const MIME = {
  ".html": "text/html; charset=utf-8", ".css": "text/css", ".js": "text/javascript",
  ".json": "application/json", ".webmanifest": "application/manifest+json",
  ".svg": "image/svg+xml", ".png": "image/png", ".ico": "image/x-icon",
  ".woff2": "font/woff2", ".xml": "application/xml", ".txt": "text/plain",
};
const mime = (p) => MIME[p.slice(p.lastIndexOf("."))] || "application/octet-stream";

const server = http.createServer((req, res) => {
  let p = decodeURIComponent((req.url || "/").split("?")[0]);
  if (p.endsWith("/")) p += "index.html";
  let fp = join(ROOT, p);
  if (!fp.startsWith(ROOT) || !existsSync(fp)) fp = join(ROOT, "index.html");
  try {
    res.writeHead(200, { ...H, "Content-Type": mime(fp) });
    res.end(readFileSync(fp));
  } catch (e) { res.writeHead(500); res.end(String(e)); }
});
await new Promise((r) => server.listen(PORT, r));

const browser = await chromium.launch(
  process.env.CHROMIUM_PATH ? { executablePath: process.env.CHROMIUM_PATH } : {}
);
const results = [];
const check = (name, ok, detail) => results.push([name, !!ok, detail]);
const errs = [];
const hook = (page) => {
  // the live analytics server is never part of a test; page-view.mjs covers it with a copy
  page.route("https://plausible.tgwab.us/**", (route) => route.abort());
  page.on("console", (m) => { if (m.type() === "error") errs.push(m.text()); });
  page.on("pageerror", (e) => errs.push(String(e)));
};

// -- main context: light system scheme, full toggle round-trip
const ctx = await browser.newContext({ colorScheme: "light", viewport: { width: 1240, height: 800 } });
const page = await ctx.newPage();
hook(page);
await page.goto(`http://localhost:${PORT}/`, { waitUntil: "load", timeout: 30000 });
await page.evaluate(() => document.fonts.ready);
check("font loads under CSP", await page.evaluate(() => [...document.fonts].some((f) => f.family.includes("JetBrains"))));
check("heading uses JetBrains Mono", await page.evaluate(() => {
  const el = document.querySelector(".doc-title") || document.querySelector(".empty-title");
  return el && getComputedStyle(el).fontFamily.includes("JetBrains Mono");
}));
check("light default with light system scheme", await page.evaluate(() => document.getElementById("bgPicker").value) === "#ffffff");
check("toggle present in toolbar", await page.evaluate(() => {
  const t = document.getElementById("themeToggle");
  return !!t && t.hasAttribute("aria-pressed") && !!t.closest("nav.actions");
}));
check("icons in light mode (sun shown, moon hidden)", await page.evaluate(() => {
  const s = document.getElementById("themeIconSun"), m = document.getElementById("themeIconMoon");
  return !s.hasAttribute("hidden") && m.hasAttribute("hidden");
}));
await page.click("#themeToggle");
check("toggle to dark sets picker #0d1117", await page.evaluate(() => document.getElementById("bgPicker").value) === "#0d1117");
check("aria-pressed true in dark", await page.getAttribute("#themeToggle", "aria-pressed") === "true");
check("icons in dark mode (moon shown, sun hidden)", await page.evaluate(() => {
  const s = document.getElementById("themeIconSun"), m = document.getElementById("themeIconMoon");
  const moonVisible = !m.hasAttribute("hidden") && getComputedStyle(m).display !== "none";
  const sunHidden = s.hasAttribute("hidden") || getComputedStyle(s).display === "none";
  return moonVisible && sunHidden;
}));
check("choice persists (mykk-bg)", await page.evaluate(() => { try { return localStorage.getItem("mykk-bg") === "#0d1117"; } catch (e) { return false; } }));
await page.click("#themeToggle");
check("toggle back to light", await page.evaluate(() => document.getElementById("bgPicker").value) === "#ffffff");

// -- #name=: loading a file reflects its name into the URL, Clear removes it
await page.setInputFiles("#fileInput", FIXTURE_PUB);
await page.waitForFunction(() => document.body.classList.contains("viewing"), null, { timeout: 10000 });
check("load: URL reflects #name=sample.pub", await page.evaluate(() =>
  decodeURIComponent(location.hash)) === "#name=sample.pub");
await page.click("#btnClear");
check("clear: #name= removed from the URL", await page.evaluate(() =>
  location.hash) === "");
await ctx.close();

// -- opened from disk, as the README says: every script must load from index.html's
// own folder, not from the site's root
const pDisk = await browser.newContext().then((c) => c.newPage());
hook(pDisk);
await pDisk.goto(pathToFileURL(join(ROOT, "index.html")).href, { waitUntil: "load", timeout: 30000 });
await pDisk.setInputFiles("#fileInput", FIXTURE_PUB);
check("opened from disk: a chosen file is shown", await pDisk.waitForFunction(() => {
  const n = document.querySelector("#dataView .pub-text");
  return document.body.classList.contains("viewing") && n && /Hello from the harness fixture/.test(n.textContent);
}, null, { timeout: 10000 }).then(() => true, () => false));
await pDisk.context().close();

// -- footer year: comes from the visitor's clock, so set that clock to a later year
const pYear = await browser.newContext().then((c) => c.newPage());
hook(pYear);
await pYear.clock.setFixedTime(new Date("2031-06-15T12:00:00Z"));
await pYear.goto(`http://localhost:${PORT}/`, { waitUntil: "load", timeout: 30000 });
const footerYear = await pYear.evaluate(() => document.getElementById("footer-year").textContent);
check("footer shows the current year", footerYear === "2031", footerYear);
await pYear.context().close();

// -- fresh context with dark system scheme: must default dark
const ctx2 = await browser.newContext({ colorScheme: "dark" });
const p2 = await ctx2.newPage();
hook(p2);
await p2.goto(`http://localhost:${PORT}/`, { waitUntil: "load", timeout: 30000 });
check("system-dark default (#0d1117)", await p2.evaluate(() => document.getElementById("bgPicker").value) === "#0d1117");
await ctx2.close();

// -- static assertions
const sz = (p) => (existsSync(join(ROOT, p)) ? statSync(join(ROOT, p)).size : 0);
check("fonts present", sz("fonts/JetBrainsMono-Bold.subset.woff2") > 10000 && sz("fonts/JetBrainsMono-ExtraBold.subset.woff2") > 10000 && sz("fonts/OFL.txt") > 0);
check("favicon.ico present", sz("favicon.ico") > 2000);
check("site.webmanifest valid", (() => { try { return !!JSON.parse(readFileSync(join(ROOT, "site.webmanifest"), "utf8")).name; } catch (e) { return false; } })());
check("llms/ads/security.txt present", sz("llms.txt") > 0 && sz("ads.txt") > 0 && sz(".well-known/security.txt") > 0);
const csp = H["Content-Security-Policy"];
check("CSP allows self fonts + manifest", /font-src[^;]*'self'/.test(csp) && /manifest-src 'self'/.test(csp));
const idx = readFileSync(join(ROOT, "index.html"), "utf8");
check("head links (manifest + favicon.ico)", idx.includes('rel="manifest"') && idx.includes("/favicon.ico"));

// External-resource network noise (analytics offline) is allowed; CSP
// violations always fail. They are matched first, because Chromium prints the
// whole policy in the message, and the policy names the Plausible host.
const CSP = /Content Security Policy/i;
const ALLOW = [/plausible/i, /net::ERR/i, /Failed to load resource/i];
const real = errs.filter((e) => CSP.test(e) || !ALLOW.some((re) => re.test(e)));
check("no unexpected console/CSP errors", real.length === 0, real[0]);

// -- what the analytics server gets: never a file name, a link in a file, or a private referrer
await checkPageView({ browser, check, root: ROOT, port: PORT, sample: "page-view-sample.pub", linked: false });
await checkFamily({ browser, check, root: ROOT, port: PORT, sample: "page-view-sample.pub" });

await browser.close();
server.close();

let failed = 0;
for (const [name, ok, detail] of results) {
  console.log(`${ok ? "PASS" : "FAIL"}  ${name}${!ok && detail ? "  — " + String(detail).slice(0, 160) : ""}`);
  if (!ok) failed++;
}
console.log(`\n${results.length - failed}/${results.length} checks passed`);
process.exit(failed ? 1 : 0);

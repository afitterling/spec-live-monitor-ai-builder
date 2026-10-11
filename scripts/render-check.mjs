// Renders the production build in-process, without a server: GET / must answer
// 200 with the page and its security headers, GET /data.json must answer JSON.
// Used by scripts/security-scan.mjs --fix to verify that dependency changes
// still produce a working page.
//
//   npm run build && node scripts/render-check.mjs
import { createRequestHandler } from "@remix-run/node";

const build = await import(new URL("../build/server/index.js", import.meta.url).href);
const handle = createRequestHandler(build, "production");

const page = await handle(new Request("http://status.local/"));
const html = await page.text();
const csp = page.headers.get("content-security-policy") ?? "";
const nonce = /'nonce-([^']+)'/.exec(csp)?.[1];
// Every inline script must carry the nonce, or the browser drops it.
const inline = [...html.matchAll(/<script\b([^>]*)>/g)].map((m) => m[1]).filter((a) => !/\bsrc=/.test(a));
const checks = {
  "page 200": page.status === 200,
  "page html": /<h1[^>]*>editr/.test(html),
  "csp nonce": Boolean(nonce),
  "inline scripts nonced": inline.length > 0 && inline.every((a) => a.includes(`nonce="${nonce}"`)),
  "frame denied": page.headers.get("x-frame-options") === "DENY",
  "hsts": /max-age=/.test(page.headers.get("strict-transport-security") ?? ""),
};
const data = await handle(new Request("http://status.local/data.json"));
checks["data.json json"] = [200, 404].includes(data.status) && (data.headers.get("content-type") ?? "").includes("json");

const failed = Object.entries(checks).filter(([, ok]) => !ok).map(([k]) => k);
console.log(failed.length ? `render check failed: ${failed.join(", ")}` : `render check ok (${Object.keys(checks).length} checks)`);
process.exit(failed.length ? 1 : 0);

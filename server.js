// Node server for hosts without Cloudflare Pages Functions (e.g. Render).
// Serves the static site and runs the same /api/* handlers as functions/api/,
// so there is one copy of the API code. Needs Node 18+ (global fetch/Request/Response).
import { createServer } from "node:http";
import { readFile, stat } from "node:fs/promises";
import { extname, join, normalize } from "node:path";
import { fileURLToPath } from "node:url";
import { onRequestPost as chat } from "./functions/api/chat.js";
import { onRequestPost as schedule } from "./functions/api/schedule.js";

const API = { "/api/chat": chat, "/api/schedule": schedule };

// Demand Forecast data for /api/schedule. Read once at startup; it is not served publicly.
const DEMAND_CSV = await readFile(new URL("./data/demand_forecast_matches.csv", import.meta.url), "utf8")
  .catch((e) => (console.error("Demand data not loaded:", e.message), ""));
const ENV = { ...process.env, DEMAND_CSV };

const ROOT = fileURLToPath(new URL(".", import.meta.url));
const PORT = Number(process.env.PORT) || 8788;

// Only these files are public. Server code, package files and .dev.vars are never served.
const PUBLIC = new Set(["/index.html", "/favicon.svg"]);
const TYPES = { ".html": "text/html; charset=utf-8", ".svg": "image/svg+xml" };

// Same headers as the Cloudflare _headers file.
const SECURITY = {
  "X-Content-Type-Options": "nosniff",
  "X-Frame-Options": "SAMEORIGIN",
  "Referrer-Policy": "strict-origin-when-cross-origin",
  "Permissions-Policy": "camera=(), microphone=(), geolocation=()",
};
const CACHE = { "/index.html": "public, max-age=0, must-revalidate", "/favicon.svg": "public, max-age=86400" };

const MAX_BODY = 400_000; // the chat handler also checks this

async function readBody(req) {
  const chunks = [];
  let size = 0;
  for await (const chunk of req) {
    size += chunk.length;
    if (size > MAX_BODY) throw Object.assign(new Error("too large"), { status: 413 });
    chunks.push(chunk);
  }
  return Buffer.concat(chunks);
}

async function send(res, response) {
  res.writeHead(response.status, { ...SECURITY, ...Object.fromEntries(response.headers) });
  res.end(Buffer.from(await response.arrayBuffer()));
}

createServer(async (req, res) => {
  try {
    const url = new URL(req.url, "http://localhost");

    const handler = API[url.pathname];
    if (handler) {
      if (req.method !== "POST") return send(res, new Response("Method not allowed", { status: 405 }));
      const body = await readBody(req);
      const request = new Request(url, { method: "POST", headers: { "content-type": "application/json" }, body });
      return send(res, await handler({ request, env: ENV }));
    }

    if (url.pathname === "/healthz") return send(res, new Response("ok"));

    const path = url.pathname === "/" ? "/index.html" : normalize(url.pathname).replace(/\\/g, "/");
    if (req.method !== "GET" && req.method !== "HEAD") return send(res, new Response("Method not allowed", { status: 405 }));
    if (!PUBLIC.has(path)) return send(res, new Response("Not found", { status: 404 }));

    const file = join(ROOT, path);
    await stat(file);
    res.writeHead(200, { ...SECURITY, "Content-Type": TYPES[extname(file)], "Cache-Control": CACHE[path] });
    res.end(req.method === "HEAD" ? undefined : await readFile(file));
  } catch (error) {
    const status = error.status ?? (error.code === "ENOENT" ? 404 : 500);
    if (status === 500) console.error(error);
    if (!res.headersSent) send(res, new Response(status === 413 ? "Request too large" : "Error", { status }));
  }
}).listen(PORT, () => console.log(`Turf Host running on port ${PORT}`));

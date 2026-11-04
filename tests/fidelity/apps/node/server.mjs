// A plain Node.js app (Express-style routing without the dependency): static files, JSON APIs, forms,
// cookies, redirects, gzip, range requests, large binaries, slow streams, SSE and a WebSocket.
import { createHash } from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import zlib from "node:zlib";
import { WebSocketServer } from "ws";

const port = Number(process.env.PORT ?? 5185);
const dir = path.join(import.meta.dirname, "public");

/** Deterministic pseudo-random bytes (not compressible), so integrity is checked on real binary data. */
function binary(size, seed) {
  const out = Buffer.alloc(size);
  let x = seed;
  for (let i = 0; i < size; i++) {
    x = (Math.imul(x, 1103515245) + 12345) >>> 0;
    out[i] = x >>> 24;
  }
  return out;
}
const sha256 = (data) => createHash("sha256").update(data).digest("hex");
const big = binary(8 * 1024 * 1024, 7);
const media = binary(3 * 1024 * 1024, 11);
const bigJs = `window.__bigScript = ${JSON.stringify("x".repeat(400_000))}.length;\n`;
const gzJs = zlib.gzipSync(bigJs);

const types = { ".html": "text/html; charset=utf-8", ".css": "text/css", ".js": "text/javascript", ".png": "image/png", ".woff2": "font/woff2" };

function read(req) {
  return new Promise((resolve) => {
    const chunks = [];
    req.on("data", (c) => chunks.push(c));
    req.on("end", () => resolve(Buffer.concat(chunks)));
  });
}

function json(res, status, body) {
  res.writeHead(status, { "content-type": "application/json" });
  res.end(JSON.stringify(body));
}

function ticker(req, res, contentType, format, last, count, everyMs) {
  res.writeHead(200, { "content-type": contentType, "cache-control": "no-cache" });
  let n = 0;
  const timer = setInterval(() => {
    n++;
    if (n < count) return void res.write(format(n));
    clearInterval(timer);
    res.end(last);
  }, everyMs);
  req.on("close", () => clearInterval(timer));
}

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, "http://local");
  const p = url.pathname;
  if (p === "/api/items") return json(res, 200, { items: ["one", "two", "three"], query: url.searchParams.get("tag") });
  if (p === "/api/echo") {
    const body = await read(req);
    return json(res, req.method === "POST" ? 201 : 405, { hello: JSON.parse(body.toString() || "{}").name, method: req.method });
  }
  if (p === "/api/upload") {
    const body = await read(req);
    return json(res, 200, { bytes: body.length, sha256: sha256(body) });
  }
  if (p === "/login" && req.method === "POST") {
    // Absolute redirect built from the Host header, as many apps and frameworks do.
    res.writeHead(302, { location: `http://${req.headers.host}/dashboard?welcome=1`, "set-cookie": ["sid=abc123; Path=/; HttpOnly; SameSite=Lax"] });
    return res.end();
  }
  if (p === "/dashboard") {
    const signedIn = /(?:^|;\s*)sid=abc123/.test(req.headers.cookie ?? "");
    res.writeHead(signedIn ? 200 : 401, { "content-type": "text/html" });
    return res.end(`<h1 data-testid="dashboard">${signedIn ? "Signed in" : "Signed out"}</h1>`);
  }
  if (p === "/gz.js") {
    const accepts = /\bgzip\b/.test(String(req.headers["accept-encoding"] ?? ""));
    const headers = { "content-type": "text/javascript", vary: "accept-encoding" };
    if (accepts) Object.assign(headers, { "content-encoding": "gzip", "content-length": gzJs.length });
    else headers["content-length"] = Buffer.byteLength(bigJs);
    res.writeHead(200, headers);
    return res.end(accepts ? gzJs : bigJs);
  }
  if (p === "/big.bin") {
    res.writeHead(200, { "content-type": "application/octet-stream", "content-length": big.length, "x-sha256": sha256(big) });
    return res.end(big);
  }
  if (p === "/media.bin") {
    const range = /^bytes=(\d+)-(\d*)$/.exec(String(req.headers.range ?? ""));
    if (range) {
      const start = Number(range[1]);
      const end = range[2] ? Number(range[2]) : media.length - 1;
      res.writeHead(206, { "content-type": "application/octet-stream", "accept-ranges": "bytes", "content-range": `bytes ${start}-${end}/${media.length}`, "content-length": end - start + 1 });
      return res.end(media.subarray(start, end + 1));
    }
    res.writeHead(200, { "content-type": "application/octet-stream", "accept-ranges": "bytes", "content-length": media.length, "x-sha256": sha256(media) });
    return res.end(media);
  }
  if (p === "/slow-stream") return ticker(req, res, "text/plain", (n) => `chunk${n}\n`, "end\n", 6, 500);
  if (p === "/events") return ticker(req, res, "text/event-stream", (n) => `data: tick${n}\n\n`, "event: done\ndata: end\n\n", 4, 300);

  const file = path.join(dir, p === "/" ? "index.html" : path.normalize(p).replace(/^[/\\]+/, ""));
  if (!file.startsWith(dir) || !fs.existsSync(file) || fs.statSync(file).isDirectory()) return json(res, 404, { error: "not found" });
  const data = fs.readFileSync(file);
  const etag = `"${createHash("sha1").update(data).digest("hex")}"`;
  if (req.headers["if-none-match"] === etag) {
    res.writeHead(304, { etag });
    return res.end();
  }
  res.writeHead(200, { "content-type": types[path.extname(file)] ?? "application/octet-stream", "content-length": data.length, etag, "cache-control": "no-cache" });
  res.end(req.method === "HEAD" ? undefined : data);
});

const wss = new WebSocketServer({ server, path: "/ws" });
wss.on("connection", (ws) => {
  ws.send("welcome");
  ws.on("message", (m, isBinary) => ws.send(isBinary ? m : `echo:${m}`, { binary: isBinary }));
});

server.listen(port, "127.0.0.1", () => console.log(`node fixture listening on ${port}`));

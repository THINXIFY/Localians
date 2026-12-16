import http from "node:http";
import https from "node:https";
import net, { type AddressInfo } from "node:net";
import zlib from "node:zlib";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { WebSocket, WebSocketServer } from "ws";
import { rawRequest, shareLocalPort, startFidelityGateway } from "../fidelity/harness";
import { TEST_CERT, TEST_KEY } from "../setup/localhost-cert";

/**
 * What a real app needs from the tunnel to open completely: gateway with production default limits + the CLI agent,
 * against small apps that each reproduce one way previews used to come up incomplete. No database.
 */

type Handler = (req: http.IncomingMessage, res: http.ServerResponse) => void;
const cleanups: (() => unknown)[] = [];
afterEach(async () => {
  for (const c of cleanups.splice(0).reverse()) await c();
});

async function app(handler: Handler, tls = false) {
  const server = tls ? https.createServer({ key: TEST_KEY, cert: TEST_CERT }, handler) : http.createServer({ maxHeaderSize: 128 * 1024 }, handler);
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  cleanups.push(() => {
    server.closeAllConnections();
    server.close();
  });
  return { server, port: (server.address() as AddressInfo).port };
}

let gw: Awaited<ReturnType<typeof startFidelityGateway>>;
beforeAll(async () => {
  gw = await startFidelityGateway();
});
afterAll(() => gw.gateway.close());

async function share(port: number, on = gw) {
  const s = await shareLocalPort(on.port, port);
  cleanups.push(() => s.agent.stop());
  await expect.poll(() => on.gateway.hasTunnel(s.label)).toBe(true);
  return s;
}
const within = <T>(p: Promise<T>, ms: number, what: string) =>
  Promise.race([p, new Promise<T>((_, rej) => setTimeout(() => rej(new Error(`${what} took over ${ms} ms`)), ms))]);

/** Opens a request and never reads its body, like a paused video or a stalled phone. */
function stalled(origin: string, path: string) {
  const url = new URL(origin);
  return new Promise<http.IncomingMessage>((resolve, reject) => {
    const req = http.request({ host: "127.0.0.1", port: url.port, path, headers: { host: url.host }, agent: false }, (res) => resolve(res));
    req.on("error", reject);
    req.end();
    cleanups.push(() => req.destroy());
  });
}

describe("loading everything a page asks for", () => {
  it("one stalled download doesn't freeze the rest of the preview", async () => {
    const big = Buffer.alloc(30 * 1024 * 1024, 1);
    const { port } = await app((req, res) => void res.end(req.url === "/video" ? big : "fine"));
    const s = await share(port);
    for (let i = 0; i < 12; i++) await stalled(s.origin, "/video");
    await new Promise((r) => setTimeout(r, 500));
    const res = await within(rawRequest(s.origin, "/style.css"), 3000, "a stylesheet next to a stalled video");
    expect(res.body.toString()).toBe("fine");
  });

  it("more parallel requests than the stream limit wait their turn instead of failing", async () => {
    const own = await startFidelityGateway({ GATEWAY_MAX_STREAMS_PER_TUNNEL: "20" });
    cleanups.push(() => own.gateway.close());
    const { port } = await app((_req, res) => void setTimeout(() => res.end("module"), 50));
    const s = await share(port, own);
    const all = await Promise.all(Array.from({ length: 150 }, (_, i) => rawRequest(s.origin, `/src/m${i}.js`)));
    expect(all.filter((r) => r.status !== 200).map((r) => r.status)).toEqual([]);
    expect(own.gateway.stats().activeStreams).toBe(0);
  });

  it("downloads aren't limited to 64 KB per round trip on a distant connection", async () => {
    const big = Buffer.alloc(4 * 1024 * 1024, 1);
    const { port } = await app((_req, res) => void res.end(big));
    // 100 ms round trip between the CLI and the gateway. A 64 KB window would need over 6 s for 4 MB.
    const far = net.createServer((a) => {
      const b = net.connect(gw.port, "127.0.0.1");
      for (const [from, to] of [[a, b], [b, a]]) {
        from.on("data", (d) => setTimeout(() => !to.destroyed && to.write(d), 50));
        from.on("close", () => to.destroy());
        from.on("error", () => {});
      }
    });
    await new Promise<void>((r) => far.listen(0, "127.0.0.1", r));
    cleanups.push(() => far.close());
    const s = await shareLocalPort((far.address() as AddressInfo).port, port);
    cleanups.push(() => s.agent.stop());
    await expect.poll(() => gw.gateway.hasTunnel(s.label)).toBe(true);
    const res = await within(rawRequest(`http://${s.label}.preview.test:${gw.port}`, "/"), 3000, "a 4 MB download at 100 ms");
    expect(res.body.length).toBe(big.length);
  });

  it("visitors who leave live streams open the connections for others again", async () => {
    let open = 0;
    const { port } = await app((req, res) => {
      if (req.url !== "/events") return void res.end("fine");
      open++;
      res.on("close", () => open--);
      res.writeHead(200, { "content-type": "text/event-stream" });
      res.write("data: 1\n\n");
    });
    const s = await share(port);
    for (let i = 0; i < 140; i++) (await stalled(s.origin, "/events")).destroy();
    await expect.poll(() => open, { timeout: 5000 }).toBe(0);
    expect((await within(rawRequest(s.origin, "/"), 3000, "a page after 140 closed streams")).status).toBe(200);
  });

  it("large headers (session cookies, CSP, preload links) pass both ways", async () => {
    const { port } = await app((req, res) => {
      res.writeHead(200, { "x-got": String(req.headers.cookie?.length ?? 0), link: "x".repeat(40_000) });
      res.end("ok");
    });
    const s = await share(port);
    const res = await rawRequestBigHeaders(s.origin, { cookie: `s=${"y".repeat(24_000)}` });
    expect(res.status).toBe(200);
    expect(res.headers["x-got"]).toBe("24002");
    expect(String(res.headers.link).length).toBe(40_000);
  });

  it("relays raw UTF-8 in headers without breaking", async () => {
    const name = Buffer.from('attachment; filename="résumé-日本.pdf"', "utf8").toString("latin1");
    const { port } = await app((_req, res) => {
      res.writeHead(200, { "content-disposition": name });
      res.end("ok");
    });
    const s = await share(port);
    const res = await within(rawRequest(s.origin, "/"), 3000, "UTF-8 header");
    expect(res.status).toBe(200);
    expect(res.headers["content-disposition"]).toBe(name);
    expect((await within(rawRequest(s.origin, "/"), 3000, "next request")).status).toBe(200);
  });

  it("a slow upload isn't cut off while it is still making progress", async () => {
    const own = await startFidelityGateway({ GATEWAY_RESPONSE_TIMEOUT_MS: "800" });
    cleanups.push(() => own.gateway.close());
    const { port } = await app((req, res) => {
      let n = 0;
      req.on("data", (c: Buffer) => (n += c.length));
      req.on("end", () => res.end(String(n)));
    });
    const s = await share(port, own);
    const url = new URL(s.origin);
    const got = await new Promise<string>((resolve, reject) => {
      const req = http.request({ host: "127.0.0.1", port: url.port, path: "/upload", method: "POST", headers: { host: url.host, "content-length": "8000" }, agent: false }, (res) => {
        let body = "";
        res.on("data", (c) => (body += c));
        res.on("end", () => resolve(`${res.statusCode} ${body}`));
      });
      req.on("error", reject);
      let sent = 0;
      const timer = setInterval(() => {
        req.write(Buffer.alloc(1000));
        if (++sent === 8) {
          clearInterval(timer);
          req.end();
        }
      }, 200);
    });
    expect(got).toBe("200 8000");
  });
});

describe("interruptions", () => {
  it("a response the app breaks off ends for the visitor too, instead of hanging", async () => {
    const { port } = await app((_req, res) => {
      res.writeHead(200, { "content-length": "1000" });
      res.write("partial");
      setTimeout(() => res.destroy(), 100);
    });
    const s = await share(port);
    const outcome = await within(rawRequest(s.origin, "/").then(() => "complete", () => "broken off"), 3000, "a truncated response");
    expect(outcome).toBe("broken off");
  });

  it("a response in progress when the tunnel drops ends too", async () => {
    const { port } = await app((_req, res) => void res.write("partial"));
    const s = await share(port);
    const res = await stalled(s.origin, "/");
    const ended = new Promise<string>((r) => {
      res.resume();
      res.on("close", () => r("closed"));
      res.on("error", () => {});
    });
    gw.gateway.disconnect(s.label);
    expect(await within(ended, 3000, "closing")).toBe("closed");
  });

  it("requests during a brief reconnect are answered once the tunnel is back, not with an error page", async () => {
    const { port } = await app((_req, res) => void res.end("app"));
    const s = await share(port);
    gw.gateway.disconnect(s.label);
    const all = await Promise.all(Array.from({ length: 10 }, (_, i) => rawRequest(s.origin, `/a${i}.js`)));
    expect(all.map((r) => r.status)).toEqual(Array(10).fill(200));
  });

  it("a stopped share says so immediately", async () => {
    const { port } = await app((_req, res) => void res.end("app"));
    const s = await share(port);
    s.agent.stop();
    await expect.poll(() => gw.gateway.hasTunnel(s.label)).toBe(false);
    expect((await within(rawRequest(s.origin, "/"), 1500, "the not-active page")).status).toBe(404);
  });

  it("requests while the dev server restarts wait for it, request bodies included", async () => {
    const first = await app((_req, res) => void res.end("old"));
    const s = await share(first.port);
    expect((await rawRequest(s.origin, "/")).body.toString()).toBe("old");
    first.server.closeAllConnections();
    await new Promise((r) => first.server.close(r));
    const get = rawRequest(s.origin, "/");
    const post = rawRequest(s.origin, "/", { method: "POST", body: Buffer.from("hello") });
    await new Promise((r) => setTimeout(r, 700));
    const second = http.createServer((req, res) => {
      let b = "";
      req.on("data", (c) => (b += c));
      req.on("end", () => res.end(`new${b}`));
    });
    await new Promise<void>((r) => second.listen(first.port, "127.0.0.1", r));
    cleanups.push(() => (second.closeAllConnections(), second.close()));
    expect((await get).body.toString()).toBe("new");
    expect((await post).body.toString()).toBe("newhello");
  });

  it("retries when the dev server closes an idle keep-alive connection as it is reused", async () => {
    // Answers one request per connection, then resets on the next, without announcing it.
    const server = net.createServer((socket) => {
      let n = 0;
      socket.on("error", () => {});
      socket.on("data", () => {
        if (n++ === 0) socket.write("HTTP/1.1 200 OK\r\nContent-Length: 2\r\n\r\nok");
        else socket.destroy();
      });
    });
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
    cleanups.push(() => server.close());
    const s = await share((server.address() as AddressInfo).port);
    for (let i = 0; i < 4; i++) expect((await rawRequest(s.origin, "/")).status).toBe(200);
  });
});

describe("apps that believe they run on localhost", () => {
  it("see the preview's own requests as same-origin; other sites' origins are passed on untouched", async () => {
    const { port } = await app((req, res) => {
      const { origin, referer, host } = req.headers;
      res.end(JSON.stringify({ origin, referer, host, xfh: req.headers["x-forwarded-host"], proto: req.headers["x-forwarded-proto"] }));
    });
    const s = await share(port);
    const ask = async (headers: Record<string, string>) => JSON.parse((await rawRequest(s.origin, "/", { method: "POST", headers, body: Buffer.from("x") })).body.toString());
    const local = `http://localhost:${port}`;
    expect(await ask({ origin: s.origin, referer: `${s.origin}/form?a=1` })).toEqual({ origin: local, referer: `${local}/form?a=1`, host: `localhost:${port}`, xfh: `localhost:${port}`, proto: "http" });
    const publicHost = new URL(s.origin).host;
    for (const origin of ["https://evil.example", "null", s.origin.replace(/:\d+$/, ":1"), `${s.origin}.evil.example`, s.origin.replace("http:", "https:")]) {
      expect(await ask({ origin })).toMatchObject({ origin, xfh: publicHost });
    }
    expect((await ask({})).xfh).toBe(publicHost); // plain navigations still know the public address
  });

  it("accept the preview's WebSockets, and still refuse other sites'", async () => {
    const { server, port } = await app((_req, res) => void res.end());
    const wss = new WebSocketServer({ server, verifyClient: ({ origin }: { origin: string }) => origin === `http://localhost:${port}` });
    wss.on("connection", (ws) => ws.send("hi"));
    cleanups.push(() => wss.clients.forEach((c) => c.terminate()));
    const s = await share(port);
    const url = new URL(s.origin);
    const open = (origin: string) =>
      new Promise<string>((resolve) => {
        const ws = new WebSocket(`ws://127.0.0.1:${url.port}/`, { headers: { host: url.host, origin } });
        ws.on("message", (m) => (resolve(m.toString()), ws.close()));
        ws.on("error", (e) => resolve(e.message));
      });
    expect(await open(s.origin)).toBe("hi");
    expect(await open("https://evil.example")).toContain("401");
  });

  it("can set cookies for Domain=localhost", async () => {
    const { port } = await app((_req, res) => {
      res.writeHead(200, { "set-cookie": ["sid=1; Domain=localhost; Path=/; HttpOnly", "b=2; path=/; domain=.localhost", "c=3; Domain=example.com"] });
      res.end();
    });
    const s = await share(port);
    expect((await rawRequest(s.origin, "/")).headers["set-cookie"]).toEqual(["sid=1; Path=/; HttpOnly", "b=2; path=/", "c=3; Domain=example.com"]);
  });

  it("can serve HTTPS locally (vite --https, next dev --experimental-https)", async () => {
    const { server, port } = await app((req, res) => void res.end(`secure ${req.headers.origin ?? ""}`), true);
    const wss = new WebSocketServer({ server });
    wss.on("connection", (ws) => ws.send("wss"));
    cleanups.push(() => wss.clients.forEach((c) => c.terminate()));
    const s = await share(port);
    expect((await rawRequest(s.origin, "/")).body.toString()).toBe("secure ");
    expect((await rawRequest(s.origin, "/", { headers: { origin: s.origin } })).body.toString()).toBe(`secure https://localhost:${port}`);
    const url = new URL(s.origin);
    const ws = new WebSocket(`ws://127.0.0.1:${url.port}/`, { headers: { host: url.host } });
    expect(await new Promise((r) => ws.on("message", (m) => r(m.toString())))).toBe("wss");
    ws.close();
  });
});

describe("what stays protected", () => {
  it("dev server endpoints that act on the developer's computer", async () => {
    let reached = 0;
    const { port } = await app((_req, res) => void (reached++, res.end("app")));
    const s = await share(port);
    for (const path of ["/__nextjs_launch-editor?file=a", "/__nextjs_attach-nodejs-inspector", "/docs/__nextjs_restart_dev", "/_next/mcp", "/__open-in-editor?file=x", "/%5F_open-in-editor", "/_next//mcp"]) {
      expect((await rawRequest(s.origin, path)).status, path).toBe(403);
    }
    expect(reached).toBe(0);
    for (const path of ["/_next/static/mcp.js", "/__nextjs_original-stack-frames", "/blog/open-in-editor", "/?next=/_next/mcp"]) expect((await rawRequest(s.origin, path)).status, path).toBe(200);
  });

  it("request rates: queueing doesn't get around the per-visitor limit", async () => {
    const own = await startFidelityGateway({ GATEWAY_MAX_STREAMS_PER_TUNNEL: "5", GATEWAY_BURST_PER_IP: "30", GATEWAY_RPS_PER_IP: "1" });
    cleanups.push(() => own.gateway.close());
    const { port } = await app((_req, res) => void setTimeout(() => res.end(), 20));
    const s = await share(port, own);
    const statuses = (await Promise.all(Array.from({ length: 60 }, () => rawRequest(s.origin, "/")))).map((r) => r.status);
    expect(statuses.filter((x) => x === 200).length).toBeLessThanOrEqual(32);
    expect(statuses.filter((x) => x === 429).length).toBeGreaterThanOrEqual(28);
  });

  it("time limits: an expired preview ends running and waiting requests, and doesn't come back", async () => {
    const own = await startFidelityGateway({ GATEWAY_MAX_STREAMS_PER_TUNNEL: "1" }, { expiresInMs: 1500 });
    cleanups.push(() => own.gateway.close());
    const { port } = await app((_req, res) => void res.write("live"));
    const s = await share(port, own);
    const first = await stalled(s.origin, "/");
    const running = new Promise<string>((r) => {
      first.resume();
      first.on("error", () => {});
      first.on("close", () => r(first.complete ? "complete" : "ended"));
    });
    const waiting = rawRequest(s.origin, "/").then((r) => r.status, () => "ended");
    expect(await within(running, 4000, "the running request")).toBe("ended");
    expect(await within(waiting, 4000, "the waiting request")).not.toBe(200);
    expect((await within(rawRequest(s.origin, "/"), 1000, "the expired page")).status).toBe(410);
  });
});

describe("localhost URLs in browser code", () => {
  it("are reported once per port, also in compressed scripts; mentions of ports nothing listens on aren't", async () => {
    const api = await app((_req, res) => void res.end());
    const self = { port: 0 };
    const { port } = await app((req, res) => {
      const body = `/* http://localhost:9 */ fetch("http://localhost:${api.port}/api"); new WebSocket("ws://127.0.0.1:${api.port}/ws"); fetch("http://localhost:${self.port}/x");`;
      res.setHeader("content-type", req.url === "/" ? "text/html" : "text/javascript");
      if (req.url === "/gz.js") {
        res.setHeader("content-encoding", "gzip");
        return void res.end(zlib.gzipSync(body));
      }
      res.end(body);
    });
    self.port = port;
    const s = await share(port);
    await rawRequest(s.origin, "/");
    await expect.poll(() => s.diagnostics.map((d) => `${d.kind} ${d.path} ${d.targetPort}`)).toEqual([`localhost-url / ${api.port}`]);
    s.diagnostics.length = 0;
    await rawRequest(s.origin, "/gz.js?token=secret");
    await expect.poll(() => s.diagnostics.map((d) => `${d.kind} ${d.path} ${d.targetPort}`).sort()).toEqual([api.port, port].map((p) => `localhost-url /gz.js ${p}`).sort());
  });
});

function rawRequestBigHeaders(origin: string, headers: Record<string, string>) {
  const url = new URL(origin);
  return new Promise<{ status: number; headers: http.IncomingHttpHeaders }>((resolve, reject) => {
    const req = http.request({ host: "127.0.0.1", port: url.port, path: "/", headers: { host: url.host, ...headers }, agent: false, maxHeaderSize: 256 * 1024 }, (res) => {
      res.resume();
      resolve({ status: res.statusCode ?? 0, headers: res.headers });
    });
    req.on("error", reject);
    req.end();
  });
}

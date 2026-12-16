import { expect, test, type Page } from "@playwright/test";
import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import zlib from "node:zlib";
import { previewStatus, rawRequest, shareLocalPort, startFidelityGateway } from "./harness";
import { FIDELITY_PORTS } from "./ports";

/**
 * Opens each realistic app on localhost and through a Localians preview, and compares what the visitor gets:
 * every request's outcome, browser errors, rendered sections, hydration, APIs, forms, streaming, WebSockets/HMR,
 * navigation, cookies, redirects and binary integrity. A 200 on the homepage proves nothing on its own.
 * Reports and screenshots: test-results/fidelity/.
 */

type Report = {
  error?: string;
  failures: string[];
  consoleErrors: string[];
  pageErrors: string[];
  sockets: { path: string; received: number; error: boolean }[];
  checks: Record<string, string>;
  requests: number;
};
type Extra = (page: Page, origin: string) => Promise<Record<string, string>>;

const SECTIONS = {
  nextStock: ["nav", "hero", "features", "counter-section", "items-section", "form-section", "events-section", "time-section", "action-section", "links"],
  next: ["nav", "hero", "features", "counter-section", "items-section", "form-section", "events-section", "time-section", "action-section", "links"],
  vite: ["hero", "features", "counter-section", "items-section", "form-section", "events-section", "time-section"],
  node: ["hero", "items-section", "form-section", "events-section", "ws-section", "time-section", "login-section"],
};
type App = keyof typeof SECTIONS;

const pathOf = (url: string) => {
  const u = new URL(url);
  return `${u.pathname}${u.search}`;
};
/** Masks per-origin details so local and preview reports compare equal. */
const scrub = (text: string, origin: string) => text.split(origin).join("<origin>").replace(/https?:\/\/[a-z0-9.-]+:\d+/g, "<origin>");
const digest = (b: Buffer) => createHash("sha256").update(b).digest("hex");

/** Edits a source file and waits for the dev server to push the change to the open page (HMR or reload). */
async function hotReload(page: Page, file: string) {
  const original = fs.readFileSync(file, "utf8");
  try {
    fs.writeFileSync(file, original.replace("hmr original", "hmr edited"));
    await expect(page.getByTestId("hmr")).toHaveText("hmr edited", { timeout: 30_000 });
  } finally {
    fs.writeFileSync(file, original);
  }
  await expect(page.getByTestId("hmr")).toHaveText("hmr original", { timeout: 30_000 });
  return "ok";
}
const appFile = (...parts: string[]) => path.join(__dirname, "apps", ...parts);

async function visit(page: Page, origin: string, app: App, extra: Extra): Promise<Report> {
  const report: Report = { failures: [], consoleErrors: [], pageErrors: [], sockets: [], checks: {}, requests: 0 };
  page.on("request", () => report.requests++);
  page.on("requestfailed", (r) => {
    const reason = r.failure()?.errorText ?? "failed";
    // Navigations away and finished EventSources abort in-flight requests on both sides alike.
    if (reason === "net::ERR_ABORTED") return;
    report.failures.push(`${r.method()} ${pathOf(r.url())} → ${reason}`);
  });
  page.on("response", (r) => {
    if (r.status() < 400) return;
    const gatewayError = r.headers()["x-localians-gateway-error"];
    report.failures.push(`${r.request().method()} ${pathOf(r.url())} → HTTP ${r.status()}${gatewayError ? ` (gateway: ${gatewayError})` : ""}`);
  });
  page.on("console", (m) => m.type() === "error" && report.consoleErrors.push(scrub(m.text(), origin).slice(0, 400)));
  page.on("pageerror", (e) => report.pageErrors.push(scrub(e.message, origin).slice(0, 400)));
  page.on("websocket", (ws) => {
    const entry = { path: pathOf(ws.url().replace(/^ws/, "http")), received: 0, error: false };
    report.sockets.push(entry);
    ws.on("framereceived", () => entry.received++);
    ws.on("socketerror", () => (entry.error = true));
  });
  try {
    await exercise(page, origin, app, extra, report.checks);
  } catch (error) {
    const text = (error instanceof Error ? error.message : String(error)).replace(/\u001b\[[0-9;]*m/g, "");
    report.error = scrub(text.split("\n").slice(0, 6).join(" | "), origin);
  }
  await page.waitForTimeout(500);
  return report;
}

async function exercise(page: Page, origin: string, app: App, extra: Extra, c: Record<string, string>) {
  await page.goto(origin + "/", { waitUntil: "load" });
  for (const id of SECTIONS[app]) await expect(page.getByTestId(id), `${id} section`).toBeVisible();
  await expect(page.getByTestId("hydrated")).toHaveText("hydrated");
  await expect(page.getByTestId("items")).toContainText("a b");
  await expect(page.getByTestId("events")).toHaveText("tick1,tick2,tick3");

  c.color = await page.locator(".styled-marker").evaluate((el) => getComputedStyle(el).color);
  c.image = String(await page.getByTestId("hero-image").evaluate((img: HTMLImageElement) => img.complete && img.naturalWidth));
  await page.evaluate(() => document.fonts.ready);
  c.font = String(await page.evaluate(() => [...document.fonts].some((f) => f.status === "loaded")));

  await page.getByTestId("echo-submit").click();
  await expect(page.getByTestId("echo-reply")).toHaveText("201 visitor");
  c.echo = "201 visitor";
  if (app !== "node") {
    await page.getByTestId("counter").click();
    await page.getByTestId("counter").click();
    await expect(page.getByTestId("counter")).toHaveText("Clicked 2");
    c.counter = "2";
  }
  Object.assign(c, await extra(page, origin));
}

const nextExtra: Extra = async (page) => {
  const out: Record<string, string> = {};
  await page.getByTestId("product-link").click();
  await expect(page.getByRole("heading", { name: "Product beta" })).toBeVisible();
  out.clientNav = "beta";
  await page.goBack();
  await page.getByRole("button", { name: "Run server action" }).click();
  await expect(page.getByTestId("product-from")).toHaveText("action");
  out.serverAction = new URL(page.url()).pathname;
  await page.goto(new URL("/", page.url()).href);
  out.hmr = await hotReload(page, appFile("next", "app", "hmr.js"));
  return out;
};

const extras: Record<App, Extra> = {
  next: nextExtra,
  nextStock: nextExtra,
  async vite(page) {
    return { hmr: await hotReload(page, appFile("vite", "src", "hmr.js")) };
  },
  async node(page, origin) {
    const out: Record<string, string> = {};
    await expect(page.getByTestId("ws")).toHaveText("welcome,echo:ping");
    out.ws = "welcome,echo:ping";
    const big = await rawRequest(origin, "/big.bin");
    out.big = `${big.status} ${digest(big.body) === big.headers["x-sha256"]} ${big.headers["content-length"]} ${big.body.length}`;
    const range = await rawRequest(origin, "/media.bin", { headers: { range: "bytes=1000-1999" } });
    out.range = `${range.status} ${range.headers["content-range"]} ${digest(range.body)}`;
    const gz = await rawRequest(origin, "/gz.js", { headers: { "accept-encoding": "gzip" } });
    out.gzip = `${gz.status} ${gz.headers["content-encoding"]} ${gz.headers["content-length"]} ${zlib.gunzipSync(gz.body).length}`;
    const up = await rawRequest(origin, "/api/upload", { method: "POST", body: Buffer.alloc(3 * 1024 * 1024, 7), headers: { "content-type": "application/octet-stream" } });
    out.upload = up.body.toString();
    const started = Date.now();
    const slow = await rawRequest(origin, "/slow-stream");
    out.slow = `${slow.status} ${slow.body.toString().trim().split("\n").length} ${Date.now() - started > 2500}`;
    const head = await rawRequest(origin, "/style.css", { method: "HEAD" });
    out.head = `${head.status} ${head.headers["content-length"]} ${head.body.length}`;
    const cached = await rawRequest(origin, "/style.css", { headers: { "if-none-match": String(head.headers.etag) } });
    out.etag = String(cached.status);
    await page.getByTestId("login").click();
    await expect(page.getByTestId("dashboard")).toHaveText("Signed in");
    const landed = new URL(page.url());
    out.login = `${landed.host === new URL(origin).host} ${landed.pathname}${landed.search}`;
    return out;
  },
};

let gateway: Awaited<ReturnType<typeof startFidelityGateway>>;
const reportDir = path.join(__dirname, "..", "..", "test-results", "fidelity");

test.beforeAll(async () => {
  gateway = await startFidelityGateway();
  fs.mkdirSync(reportDir, { recursive: true });
});
test.afterAll(async () => {
  fs.writeFileSync(path.join(reportDir, "gateway.log"), gateway.logs.join("\n"));
  await gateway.gateway.close();
});

for (const app of ["node", "vite", "next", "nextStock"] as const) {
  test(`${app}: the preview behaves exactly like localhost`, async ({ browser }) => {
    const localOrigin = `http://localhost:${FIDELITY_PORTS[app]}`;
    // Warm up (first compiles), as a developer's app already is when they share it: both runs then compare like for like.
    for (const p of ["/", "/products/beta", "/products/tunnel?from=action"]) await rawRequest(localOrigin, p).catch(() => null);
    const share = await shareLocalPort(gateway.port, FIDELITY_PORTS[app]);
    await expect.poll(() => previewStatus(gateway.port, share.origin)).not.toBe(404);

    const reports: Record<string, Report> = {};
    for (const [where, origin] of [
      ["local", localOrigin],
      ["preview", share.origin],
    ] as const) {
      const context = await browser.newContext();
      const page = await context.newPage();
      reports[where] = await visit(page, origin, app, extras[app]);
      await page.screenshot({ path: path.join(reportDir, `${app}-${where}.png`), fullPage: true }).catch(() => {});
      await context.close();
    }
    const cliFailures = share.requests.filter((r) => r.status >= 400).map((r) => `${r.method} ${r.path.split("?")[0]} → ${r.status}`);
    fs.writeFileSync(path.join(reportDir, `${app}.json`), JSON.stringify({ ...reports, cliFailures, diagnostics: share.diagnostics }, null, 2));
    share.agent.stop();
    await share.agent.done;

    const { local, preview } = reports;
    expect(local.error, "the app itself works on localhost").toBeUndefined();
    expect(preview.failures.filter((f) => !local.failures.includes(f)), "requests that fail only through the preview").toEqual([]);
    expect(preview.error, "the same steps through the preview").toBeUndefined();
    expect(preview.pageErrors).toEqual(local.pageErrors);
    expect(preview.consoleErrors.filter((e) => !local.consoleErrors.includes(e)), "console errors only in the preview").toEqual([]);
    expect(preview.checks).toEqual(local.checks);
    const failedSockets = (r: Report) => r.sockets.filter((s) => s.error || s.received === 0).map((s) => s.path);
    expect(failedSockets(preview), "WebSockets that failed only in the preview").toEqual(failedSockets(local));
    expect(share.diagnostics, "nothing for the developer to fix").toEqual([]);
  });
}

test("next with a stock next.config and --host-header preserve: the CLI explains allowedDevOrigins instead of failing silently", async ({ browser }) => {
  const share = await shareLocalPort(gateway.port, FIDELITY_PORTS.nextStock, { hostHeader: "preserve" });
  await expect.poll(() => previewStatus(gateway.port, share.origin)).not.toBe(404);
  const context = await browser.newContext();
  const page = await context.newPage();
  const handshakes: string[] = [];
  page.on("console", (m) => /WebSocket connection .* failed/.test(m.text()) && handshakes.push(m.text().replace(/^.*failed: /, "")));
  await page.goto(share.origin + "/");
  await expect(page.getByTestId("hero")).toBeVisible(); // server-rendered HTML arrives…
  await expect.poll(() => share.diagnostics.map((d) => d.kind)).toContain("next-dev-origin"); // …the CLI says why it stays inert
  await page.waitForTimeout(1000);
  await context.close();
  share.agent.stop();
  await share.agent.done;
  const diagnostic = share.diagnostics.find((d) => d.kind === "next-dev-origin")!;
  expect(diagnostic).toMatchObject({ status: 403, websocket: true });
  expect(diagnostic.path.startsWith("/_next/")).toBe(true);
  expect(diagnostic.path).not.toContain("?"); // no query strings (they can carry tokens) in diagnostics
  // The visitor's browser gets Next.js's real refusal (403), not "the app isn't running" (502).
  expect(handshakes.length).toBeGreaterThan(0);
  expect(handshakes.every((h) => h.includes("403"))).toBe(true);
});

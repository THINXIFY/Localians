import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { classifyResponse, explain, nextConfigMissesDevOrigins } from "@tunnel/cli/diagnose";
import { localizeRedirect } from "@tunnel/cli/localize";
import { loadGatewayConfig } from "@tunnel/gateway/config";
import { RateLimiter } from "@tunnel/gateway/limits";

describe("redirects to the local origin", () => {
  it("become relative, so they resolve against the preview URL", () => {
    expect(localizeRedirect("http://localhost:3000/dashboard?welcome=1#top", 3000)).toBe("/dashboard?welcome=1#top");
    expect(localizeRedirect("https://localhost:3000/", 3000)).toBe("/"); // apps that trust X-Forwarded-Proto
    expect(localizeRedirect("http://127.0.0.1:5173/a", 5173)).toBe("/a");
    expect(localizeRedirect("http://[::1]:8080/b", 8080)).toBe("/b");
    expect(localizeRedirect("http://localhost/c", 80)).toBe("/c");
  });

  it("can't be turned into a redirect to another site", () => {
    for (const path of ["//evil.com/x", "/\\evil.com/x", "///evil.com"]) {
      const relative = localizeRedirect(`http://localhost:3000${path}`, 3000);
      expect(new URL(relative, "https://shop.preview.localians.com/a").host).toBe("shop.preview.localians.com");
    }
  });

  it("are left alone when they go anywhere else", () => {
    for (const value of ["https://example.com/x", "http://localhost:3001/x", "http://localhost/x", "/relative", "relative", "", "mailto:a@b.c", "http://user:pw@localhost:3000/x", "http://localhost:3000.evil.com/x"]) {
      expect(localizeRedirect(value, 3000)).toBe(value);
    }
  });
});

describe("framework refusals", () => {
  const base = { method: "GET", status: 403, hostHeader: "rewrite" as const };

  it("recognises Next.js blocking its dev resources for the preview origin", () => {
    expect(classifyResponse({ ...base, path: "/_next/hmr", websocket: true, body: "" })).toMatchObject({ kind: "next-dev-origin", websocket: true });
    expect(classifyResponse({ ...base, path: "/_next/static/chunks/x.js", body: "Unauthorized" })).toMatchObject({ kind: "next-dev-origin" });
    expect(classifyResponse({ ...base, path: "/__nextjs_original-stack-frames", body: "Unauthorized" })).toMatchObject({ kind: "next-dev-origin" });
  });

  it("recognises Vite's host check", () => {
    expect(classifyResponse({ ...base, hostHeader: "preserve", path: "/", body: 'Blocked request. This host ("a.preview.localians.com") is not allowed.' })).toMatchObject({ kind: "vite-host" });
  });

  it("leaves the app's own 403s and other statuses alone", () => {
    expect(classifyResponse({ ...base, path: "/admin", body: "Forbidden" })).toBeNull();
    expect(classifyResponse({ ...base, path: "/_next/data", body: "<html>custom</html>" })).toBeNull();
    expect(classifyResponse({ ...base, status: 404, path: "/_next/x", body: "Unauthorized" })).toBeNull();
  });

  it("explains each problem with the exact setting to change, and no request contents", () => {
    const next = explain({ kind: "next-dev-origin", method: "GET", path: "/_next/hmr", status: 403, websocket: true }, "shop.preview.localians.com", 3000);
    expect(next.hint).toContain('allowedDevOrigins: ["shop.preview.localians.com"]');
    expect(next.message).toContain("WebSocket GET /_next/hmr");
    const vite = explain({ kind: "vite-host", method: "GET", path: "/", status: 403 }, "shop.preview.localians.com", 5173);
    expect(vite.hint).toContain('allowedHosts: ["shop.preview.localians.com"]');
    const down = explain({ kind: "local-unreachable", method: "POST", path: "/api/save", status: 502, code: "ECONNREFUSED" }, "x", 3000);
    expect(down.message).toContain("localhost:3000");
    expect(down.message).toContain("ECONNREFUSED");
  });
});

describe("Next.js config check", () => {
  const dir = () => fs.mkdtempSync(path.join(os.tmpdir(), "localians-next-"));

  it("flags configs without allowedDevOrigins (or no config at all)", () => {
    const empty = dir();
    expect(nextConfigMissesDevOrigins(empty)).toBe(true);
    fs.writeFileSync(path.join(empty, "next.config.ts"), "export default { reactStrictMode: true };");
    expect(nextConfigMissesDevOrigins(empty)).toBe(true);
  });

  it("accepts configs that set it", () => {
    const configured = dir();
    fs.writeFileSync(path.join(configured, "next.config.mjs"), 'export default { allowedDevOrigins: ["*.preview.localians.com"] };');
    expect(nextConfigMissesDevOrigins(configured)).toBe(false);
  });
});

describe("gateway rate limits fit dev servers", () => {
  const env = { TUNNEL_TOKEN_SECRET: "t".repeat(40), GATEWAY_API_SECRET: "a".repeat(40), TUNNEL_PREVIEW_DOMAIN: "preview.test", GATEWAY_TUNNEL_HOST: "tunnel.test", CONTROL_PLANE_URL: "http://cp" };

  it("lets one visitor load an unbundled Vite app (hundreds of modules at once)", () => {
    const { limits } = loadGatewayConfig(env, () => "");
    const perIp = new RateLimiter(limits.requestsPerSecondPerIp, limits.burstPerIp);
    const perTunnel = new RateLimiter(limits.requestsPerSecondPerTunnel, limits.burstPerTunnel);
    const now = Date.now();
    // 1,500 module requests within the same instant: all admitted.
    for (let i = 0; i < 1500; i++) {
      expect(perIp.take("visitor", now)).toBe(true);
      expect(perTunnel.take("label", now)).toBe(true);
    }
  });

  it("still stops floods, and stays configurable", () => {
    const { limits } = loadGatewayConfig({ ...env, GATEWAY_RPS_PER_IP: "10", GATEWAY_BURST_PER_IP: "20" }, () => "");
    expect(limits.requestsPerSecondPerIp).toBe(10);
    const perIp = new RateLimiter(limits.requestsPerSecondPerIp, limits.burstPerIp);
    const now = Date.now();
    const admitted = Array.from({ length: 100 }, () => perIp.take("flood", now)).filter(Boolean).length;
    expect(admitted).toBe(20);
  });
});

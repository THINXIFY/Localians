import fs from "node:fs";
import path from "node:path";
import type { TunnelErrorCode } from "../shared/protocol";

/**
 * Why a forwarded request didn't work, for the developer's terminal. Never carries request or response contents:
 * only the method, the path without its query string, a status and a system error code.
 */
export type Diagnostic = {
  kind:
    | TunnelErrorCode
    /** Next.js refused a dev resource (HMR socket, /_next/…) for the preview's origin: allowedDevOrigins. */
    | "next-dev-origin"
    /** Vite refused the Host header (server.allowedHosts), with --host-header preserve. */
    | "vite-host"
    /** A page or script calls http://localhost:<port>: for visitors that is their own computer. */
    | "localhost-url";
  method: string;
  path: string;
  status: number;
  websocket?: boolean;
  code?: string;
  /** For localhost-url: the port the app's code calls. */
  targetPort?: number;
};

/** Problems are explained once per share: this identifies "the same problem". */
export const diagnosticKey = (d: Diagnostic) => `${d.kind}:${d.targetPort ?? ""}`;

const isNextDevPath = (p: string) => p.startsWith("/_next/") || p.startsWith("/__nextjs");

/** Recognises framework refusals among 403 responses (from the status, path and the first bytes of the body). */
export function classifyResponse(r: { method: string; path: string; status: number; hostHeader: "rewrite" | "preserve"; websocket?: boolean; body: string }): Diagnostic | null {
  if (r.status !== 403) return null;
  const base = { method: r.method, path: r.path, status: r.status, websocket: r.websocket };
  if (isNextDevPath(r.path) && (r.body === "" || r.body.startsWith("Unauthorized"))) return { kind: "next-dev-origin", ...base };
  if (/Blocked request\. This host .* is not allowed/.test(r.body)) return { kind: "vite-host", ...base };
  return null;
}

/** What to tell the developer, once per kind. `previewHost` is the preview link's hostname. */
export function explain(d: Diagnostic, previewHost: string, port: number): { message: string; hint: string } {
  const what = `${d.websocket ? "WebSocket " : ""}${d.method} ${d.path}`;
  switch (d.kind) {
    case "next-dev-origin":
      return {
        message: `Next.js refused the preview (${what} → 403). Without its dev connection, pages don't become interactive for visitors.`,
        hint: `Add the preview host to next.config and restart \`next dev\`:  allowedDevOrigins: ["${previewHost}"]`,
      };
    case "vite-host":
      return {
        message: `Vite refused the preview's Host header (${what} → 403).`,
        hint: `Share without --host-header preserve, or add it to vite.config:  server: { allowedHosts: ["${previewHost}"] }`,
      };
    case "localhost-url": {
      const url = `http://localhost:${d.targetPort}`;
      const own = d.targetPort === port;
      return {
        message: `${d.path} calls ${url}. In a visitor's browser that is their own computer, so those requests will fail.`,
        hint: own
          ? `Use relative URLs in browser code (/api/… instead of ${url}/api/…).`
          : `Send them through the app you share: proxy /api to ${url} (Vite server.proxy, Next.js rewrites, Angular proxyConfig) and call /api/… from the browser.`,
      };
    }
    case "local-unreachable":
      return {
        message: `Your app on localhost:${port} didn't accept a request (${what}${d.code ? `, ${d.code}` : ""}).`,
        hint: `Check that the dev server is still running on port ${port}. Visitors see "The app isn't running" meanwhile.`,
      };
    case "local-timeout":
      return { message: `Your app on localhost:${port} timed out (${what}).`, hint: "Check the dev server's terminal for a hang or a long compile." };
    default:
      return {
        message: `A request to your app failed before it answered (${what}${d.code ? `, ${d.code}` : ""}).`,
        hint: "Check the dev server's terminal for errors. Run with --verbose to see every request.",
      };
  }
}

/**
 * Next.js projects whose next.config doesn't mention allowedDevOrigins. Only matters with --host-header preserve:
 * Next.js 16 then sees the public origin, blocks its dev connection, and pages never hydrate for preview visitors.
 */
export function nextConfigMissesDevOrigins(root: string) {
  for (const name of ["next.config.js", "next.config.mjs", "next.config.ts", "next.config.cjs", "next.config.mts"]) {
    let text: string;
    try {
      text = fs.readFileSync(path.join(root, name), "utf8");
    } catch {
      continue;
    }
    return !text.includes("allowedDevOrigins");
  }
  return true; // no config file at all: nothing allows the preview origin
}

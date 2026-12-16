import http from "node:http";
import { randomBytes } from "node:crypto";
import { SignJWT } from "jose";
import { loadGatewayConfig } from "../../tunnel/gateway/config";
import { createGateway } from "../../tunnel/gateway/gateway";
import { createLogger } from "../../tunnel/gateway/log";
import { startAgent, type AgentOptions } from "../../tunnel/cli/agent";
import { findLocalAddress } from "../../tunnel/cli/local";
import { CONNECT_TOKEN_AUDIENCE, CONNECT_TOKEN_ISSUER, type GatewayEventsResponse } from "../../tunnel/shared/protocol";

export const PREVIEW_DOMAIN = "preview.test";
const TOKEN_SECRET = "fidelity-token-secret-0123456789abcdefghijkl";
const API_SECRET = "fidelity-gateway-api-secret-0123456789abcdef";

/**
 * The real gateway with the **production default limits** (from loadGatewayConfig, as on the VPS behind Nginx), a
 * stub control plane that confirms every session as public, and the real CLI agent forwarding to a local port.
 * Visitors reach `http://<label>.preview.test:<port>` (the browser maps *.preview.test to 127.0.0.1).
 */
export async function startFidelityGateway(env: Record<string, string> = {}, { expiresInMs }: { expiresInMs?: number } = {}) {
  const expiresAt = expiresInMs ? Date.now() + expiresInMs : undefined;
  const logs: string[] = [];
  const config = loadGatewayConfig(
    {
      TUNNEL_TOKEN_SECRET: TOKEN_SECRET,
      GATEWAY_API_SECRET: API_SECRET,
      TUNNEL_PREVIEW_DOMAIN: PREVIEW_DOMAIN,
      GATEWAY_TUNNEL_HOST: "127.0.0.1",
      CONTROL_PLANE_URL: "http://127.0.0.1:9",
      GATEWAY_HOST: "127.0.0.1",
      TUNNEL_PUBLIC_SCHEME: "http",
      ...env,
    },
    () => "",
  );
  config.port = 0;
  config.adminPort = null;
  const report = async (events: { sessionId: string }[]): Promise<GatewayEventsResponse> => ({
    sessions: Object.fromEntries(events.map((e) => [e.sessionId, { action: "continue" as const, policy: { mode: "public" as const, version: 1, ttlS: 3600, expiresAt } }])),
  });
  const gateway = createGateway(config, {
    log: createLogger((line) => logs.push(line)),
    report,
    checkAccess: async () => null,
    labelState: async () => null,
  });
  const { port } = await gateway.listen();
  return { gateway, port, logs, config };
}

export async function shareLocalPort(gatewayPort: number, localPort: number, options: Partial<AgentOptions> = {}) {
  const label = Array.from(randomBytes(12), (b) => "abcdefghijklmnopqrstuvwxyz234567"[b % 32]).join("");
  const sessionId = `sess_${label}`;
  const secret = new TextEncoder().encode(TOKEN_SECRET);
  const localAddress = (await findLocalAddress(localPort)) ?? "127.0.0.1";
  const requests: Parameters<NonNullable<AgentOptions["onRequest"]>>[0][] = [];
  const diagnostics: Parameters<NonNullable<AgentOptions["onDiagnostic"]>>[0][] = [];
  let connected!: () => void;
  const ready = new Promise<void>((r) => (connected = r));
  const agent = startAgent({
    gatewayUrl: `http://127.0.0.1:${gatewayPort}`,
    localPort,
    localAddress,
    getConnectToken: () =>
      new SignJWT({ sid: sessionId, cid: "cred", label, port: localPort })
        .setProtectedHeader({ alg: "HS256" })
        .setSubject("user")
        .setIssuer(CONNECT_TOKEN_ISSUER)
        .setAudience(CONNECT_TOKEN_AUDIENCE)
        .setJti(randomBytes(8).toString("hex"))
        .setExpirationTime("2m")
        .sign(secret),
    onState: (state) => state === "connected" && connected(),
    onRequest: (entry) => requests.push(entry),
    onDiagnostic: (d) => diagnostics.push(d),
    ...options,
  });
  await ready;
  const origin = `http://${label}.${PREVIEW_DOMAIN}:${gatewayPort}`;
  return { agent, label, origin, requests, diagnostics };
}

/** Status of GET / on a preview host, sent straight to the gateway (fetch can't set Host). */
export function previewStatus(gatewayPort: number, origin: string) {
  return new Promise<number>((resolve) => {
    const req = http.request({ host: "127.0.0.1", port: gatewayPort, path: "/", headers: { host: new URL(origin).host }, agent: false }, (res) => {
      res.resume();
      resolve(res.statusCode ?? 0);
    });
    req.on("error", () => resolve(0));
    req.end();
  });
}

/** A raw HTTP request to an origin; preview hosts are dialled at 127.0.0.1 with their Host header. */
export function rawRequest(origin: string, path: string, init: { method?: string; headers?: Record<string, string>; body?: Buffer } = {}) {
  const url = new URL(origin);
  return new Promise<{ status: number; headers: http.IncomingHttpHeaders; body: Buffer }>((resolve, reject) => {
    const req = http.request(
      {
        host: url.hostname.endsWith(PREVIEW_DOMAIN) ? "127.0.0.1" : url.hostname,
        port: url.port,
        method: init.method ?? "GET",
        path,
        headers: { host: url.host, ...(init.body ? { "content-length": String(init.body.length) } : {}), ...init.headers },
        agent: false,
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on("data", (c: Buffer) => chunks.push(c));
        res.on("end", () => resolve({ status: res.statusCode ?? 0, headers: res.headers, body: Buffer.concat(chunks) }));
        res.on("error", reject);
      },
    );
    req.on("error", reject);
    req.end(init.body);
  });
}

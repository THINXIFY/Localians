import http from "node:http";
import http2 from "node:http2";
import https from "node:https";
import { isIP } from "node:net";
import type { Duplex } from "node:stream";
import tls from "node:tls";
import { backoffDelay } from "../shared/backoff";
import { sanitizeResponseHeaders } from "../shared/headers";
import { CONNECT_PATH, CONNECTION_WINDOW_BYTES, H, MAX_HEADER_BYTES, PROTOCOL_UPGRADE, SESSION_LIMITS, SESSION_SETTINGS, type TunnelErrorCode } from "../shared/protocol";
import { classifyResponse, type Diagnostic } from "./diagnose";
import { LOOPBACK_ADDRESSES, type LoopbackAddress } from "./local";
import { findLocalUrls, localizeCookie, localizeOrigin, localizeRedirect } from "./localize";

export type { Diagnostic } from "./diagnose";

const { NGHTTP2_CANCEL } = http2.constants;

export type AgentState = "connecting" | "connected" | "reconnecting" | "stopped";

/** Why the agent stopped for good (no more reconnect attempts). */
export type StopReason = "user" | "auth" | "ended" | "fatal";

export class ConnectError extends Error {
  constructor(
    message: string,
    readonly status: number | null,
    readonly code: string,
  ) {
    super(message);
  }
}

export type AgentOptions = {
  gatewayUrl: string;
  localPort: number;
  localAddress: LoopbackAddress;
  /** `rewrite` (default) sends Host: localhost:<port>, which dev servers expect; `preserve` sends the public host. */
  hostHeader?: "rewrite" | "preserve";
  /**
   * Returns a fresh single-use connect token. Throw a ConnectError with status
   * 401/403/404/410 to stop reconnecting (revoked credentials / ended session).
   */
  getConnectToken: (attempt: number) => Promise<string>;
  onState?: (state: AgentState, info: { attempt?: number; delayMs?: number; reason?: string; stopReason?: StopReason }) => void;
  onRequest?: (entry: { method: string; path: string; status: number; ms: number; websocket?: boolean }) => void;
  /**
   * A request failed in a way the developer should know about (the dev server refused the preview, isn't running,
   * …). Carries no request or response contents: only the method, the path without its query, and a status.
   */
  onDiagnostic?: (diagnostic: Diagnostic) => void;
  userAgent?: string;
  pingIntervalMs?: number;
};

/** How long a request waits for a dev server that refuses connections (restarting) before the visitor is told. */
const RESTART_GRACE_MS = 5000;

/** Statuses that mean "stop trying" rather than "retry later". */
const FATAL_STATUSES = new Set([401, 403, 404, 410]);

export function startAgent(options: AgentOptions) {
  const port = options.localPort;
  let address: LoopbackAddress = options.localAddress;
  const hostHeader = options.hostHeader ?? "rewrite";
  const localAgent = new http.Agent({ keepAlive: true, maxSockets: 128 });
  const localTlsAgent = new https.Agent({ keepAlive: true, maxSockets: 128 });
  let localTls = false;
  let tlsCheck: Promise<boolean> | null = null;

  let state: AgentState = "connecting";
  let current: http2.ServerHttp2Session | null = null;
  let stopped = false;
  let reconnectTimer: NodeJS.Timeout | null = null;
  let pingTimer: NodeJS.Timeout | null = null;
  let resolveDone!: (reason: StopReason) => void;
  const done = new Promise<StopReason>((r) => (resolveDone = r));

  const setState = (next: AgentState, info: Parameters<NonNullable<AgentOptions["onState"]>>[1] = {}) => {
    state = next;
    options.onState?.(next, info);
  };

  const server = http2.createServer({ ...SESSION_LIMITS, settings: { ...SESSION_SETTINGS, maxConcurrentStreams: 256 } });
  server.on("stream", (stream, headers) => handleStream(stream as http2.ServerHttp2Stream, headers));
  server.on("session", (session) => {
    session.on("error", () => {});
    session.setLocalWindowSize(CONNECTION_WINDOW_BYTES);
  });

  // ------------------------------------------------------------- forwarding

  function classify(error: NodeJS.ErrnoException): TunnelErrorCode {
    if (error.code === "ECONNREFUSED" || error.code === "ECONNRESET" || error.code === "EHOSTUNREACH") return "local-unreachable";
    if (error.code === "ETIMEDOUT") return "local-timeout";
    return "local-error";
  }

  function localHeaders(headers: http2.IncomingHttpHeaders, upgrade: boolean) {
    const out: Record<string, string | string[]> = {};
    for (const [key, value] of Object.entries(headers)) {
      if (value === undefined || key.startsWith(":") || key.startsWith("x-localians-")) continue;
      out[key] = value as string | string[];
    }
    const publicHost = String(headers[H.originalHost] ?? "");
    out.host = hostHeader === "preserve" && publicHost ? publicHost : `localhost:${port}`;
    if (hostHeader === "rewrite") localizeOrigin(out, publicHost, `${localTls ? "https" : "http"}://localhost:${port}`);
    if (upgrade) {
      out.connection = "Upgrade";
      out.upgrade = "websocket";
    }
    return out;
  }

  /** Response headers for the visitor. In `rewrite` mode the app believes it runs on localhost:<port>, so redirects to that origin are made relative (they then resolve against the preview URL). */
  function visitorHeaders(raw: http.IncomingHttpHeaders) {
    const out = sanitizeResponseHeaders(raw);
    if (hostHeader === "rewrite") {
      for (const name of ["location", "content-location"]) {
        const value = out[name];
        if (typeof value === "string") out[name] = localizeRedirect(value, port);
      }
      const cookies = out["set-cookie"];
      if (cookies) out["set-cookie"] = [cookies].flat().map(localizeCookie);
    }
    return out;
  }

  function diagnose(diagnostic: Diagnostic | null) {
    if (diagnostic) options.onDiagnostic?.(diagnostic);
  }

  /** Does the app speak HTTPS on its port (vite --https, next dev --experimental-https)? Asked once per (re)start. */
  function speaksTls(target: LoopbackAddress) {
    tlsCheck ??= new Promise<boolean>((resolve) => {
      const socket = tls.connect({ host: target, port, rejectUnauthorized: false, servername: "localhost" });
      const settle = (secure: boolean) => {
        socket.destroy();
        resolve(secure);
      };
      socket.setTimeout(3000, () => settle(false));
      socket.once("secureConnect", () => settle(true));
      socket.on("error", () => settle(false));
    });
    return tlsCheck;
  }

  function handleStream(stream: http2.ServerHttp2Stream, headers: http2.IncomingHttpHeaders) {
    const started = Date.now();
    const method = String(headers[":method"] ?? "GET");
    const path = String(headers[":path"] ?? "/");
    const pathname = path.split("?")[0];
    const upgrade = headers[H.upgrade] === "websocket";
    // Without a body, a request that failed before any answer can safely be sent again.
    const bodyless = upgrade || (["GET", "HEAD", "OPTIONS"].includes(method) && !Number(headers["content-length"] ?? 0) && !headers["content-type"]);
    let local: http.ClientRequest | null = null;
    let finished = false;
    let retries = 0;
    stream.on("error", () => {});
    // Visitor cancelled (or the tunnel dropped): abort the local request too, or its connection stays occupied.
    stream.on("close", () => {
      if (!finished) local?.destroy();
    });
    if (bodyless && !upgrade) stream.resume();

    /** Answers the visitor. A response HTTP/2 can't carry fails that request only, never the whole share. */
    const respond = (head: http2.OutgoingHttpHeaders) => {
      try {
        stream.respond(head);
        return true;
      } catch {
        if (!stream.destroyed && !stream.headersSent) stream.respond({ ":status": 502, [H.error]: "local-error" satisfies TunnelErrorCode }, { endStream: true });
        return false;
      }
    };

    const send = (target: LoopbackAddress, freshConnection = false) => {
      const secure = localTls;
      // The target is fixed by the developer's command line — never derived from the request.
      const req = (secure ? https : http).request({
        host: target,
        port,
        method,
        path,
        headers: localHeaders(headers, upgrade),
        maxHeaderSize: MAX_HEADER_BYTES,
        // Loopback only, where development certificates are self-signed.
        ...(secure ? { rejectUnauthorized: false, servername: "localhost" } : {}),
        // Bodies can't be sent twice, so they don't risk a kept-alive connection the app is just closing.
        agent: upgrade || !bodyless || freshConnection ? false : secure ? localTlsAgent : localAgent,
      });
      local = req;

      req.on("response", (res) => {
        if (stream.destroyed) return res.destroy();
        address = target;
        const status = res.statusCode ?? 502;
        if (!respond({ ":status": status, ...visitorHeaders(res.headers) })) return res.destroy();
        if (status === 403) {
          // Framework host/origin checks answer 403 with a short text body: look at the first chunk only.
          res.once("data", (chunk: Buffer) => diagnose(classifyResponse({ method, path: pathname, status, hostHeader, websocket: upgrade, body: chunk.subarray(0, 200).toString("latin1") })));
        }
        if (status === 200 && options.onDiagnostic) {
          findLocalUrls(res, pathname, port, (targetPort) => diagnose({ kind: "localhost-url", method, path: pathname, status, targetPort }));
        }
        res.on("end", () => {
          finished = true;
          options.onRequest?.({ method, path, status, ms: Date.now() - started });
        });
        res.on("error", () => stream.close(NGHTTP2_CANCEL));
        res.pipe(stream);
      });

      req.on("upgrade", (res, socket: Duplex, head) => {
        if (stream.destroyed) return socket.destroy();
        address = target;
        finished = true; // from here on the socket's own handlers clean up
        if (!respond({ ":status": 200, [H.upstreamStatus]: "101", ...visitorHeaders(res.headers) })) return socket.destroy();
        if (head.length) stream.write(head);
        socket.pipe(stream);
        stream.pipe(socket);
        const end = () => {
          socket.destroy();
          if (!stream.closed) stream.close();
        };
        socket.on("close", end);
        socket.on("error", end);
        stream.on("close", end);
        options.onRequest?.({ method, path, status: 101, ms: Date.now() - started, websocket: true });
      });

      req.on("error", (error: NodeJS.ErrnoException) => {
        if (stream.destroyed) return;
        if (stream.headersSent) return stream.close(NGHTTP2_CANCEL);
        if (error.code === "ECONNREFUSED" && Date.now() - started < RESTART_GRACE_MS) {
          // Nothing was sent yet. The dev server may have restarted on the other loopback family (IPv4 ⇄ IPv6), or be
          // restarting right now (config change, nodemon): try both for a few seconds before giving up.
          tlsCheck = null;
          const other = LOOPBACK_ADDRESSES.find((a) => a !== target)!;
          setTimeout(() => !stream.destroyed && send(other), retries++ === 0 ? 0 : 200);
          return;
        }
        if (bodyless && req.reusedSocket && error.code === "ECONNRESET") return send(target, true);
        const refusal = upgrade && error.code?.startsWith("HPE_") ? classifyResponse({ method, path: pathname, status: 403, hostHeader, websocket: true, body: "" }) : null;
        const protocolMismatch = secure ? error.code === "EPROTO" : error.code === "ECONNRESET" || error.code?.startsWith("HPE_");
        if (!refusal && protocolMismatch) {
          void speaksTls(target).then((tlsNow) => {
            if (stream.destroyed) return;
            localTls = tlsNow;
            if (bodyless && tlsNow !== secure) return send(target);
            giveUp(error, null);
          });
          return;
        }
        giveUp(error, refusal);
      });

      if (bodyless) return void req.end();
      // Send the body only once connected, so a refused connection can be retried with the body intact.
      req.once("socket", (socket) => socket.once(secure ? "secureConnect" : "connect", () => stream.pipe(req)));
    };

    const giveUp = (error: NodeJS.ErrnoException, refusal: Diagnostic | null) => {
      // Some dev servers refuse a WebSocket by writing a bare "Unauthorized" instead of an HTTP response (Next.js
      // for origins not in allowedDevOrigins). Relay that as the refusal it is, not as "the app isn't running".
      if (refusal) {
        stream.respond({ ":status": 403, "content-type": "text/plain; charset=utf-8" }, { endStream: true });
        options.onRequest?.({ method, path, status: 403, ms: Date.now() - started, websocket: true });
        diagnose(refusal);
        return;
      }
      const code = classify(error);
      stream.respond({ ":status": 502, [H.error]: code }, { endStream: true });
      options.onRequest?.({ method, path, status: 502, ms: Date.now() - started });
      diagnose({ kind: code, method, path: pathname, status: 502, websocket: upgrade, code: error.code });
    };

    send(address);
  }

  // ------------------------------------------------------------- connection

  function connectOnce(token: string) {
    return new Promise<http2.ServerHttp2Session>((resolve, reject) => {
      const url = new URL(CONNECT_PATH, options.gatewayUrl);
      const mod = url.protocol === "https:" ? https : http;
      const req = mod.request({
        hostname: url.hostname,
        port: url.port || (url.protocol === "https:" ? 443 : 80),
        path: url.pathname,
        method: "GET",
        // SNI must be a hostname (RFC 6066), so omit it when dialling an IP address.
        servername: url.protocol === "https:" && !isIP(url.hostname) ? url.hostname : undefined,
        headers: {
          connection: "Upgrade",
          upgrade: PROTOCOL_UPGRADE,
          authorization: `Bearer ${token}`,
          "user-agent": options.userAgent ?? "localians-cli",
        },
        timeout: 15_000,
      });
      req.on("timeout", () => req.destroy(new ConnectError("Timed out connecting to the Localians gateway.", null, "timeout")));
      req.on("error", (error) => reject(error instanceof ConnectError ? error : new ConnectError(error.message, null, (error as NodeJS.ErrnoException).code ?? "network")));
      req.on("response", (res) => {
        let body = "";
        res.setEncoding("utf8");
        res.on("data", (c) => (body = (body + c).slice(0, 2000)));
        res.on("end", () => {
          let code = "rejected";
          try {
            code = (JSON.parse(body) as { error?: string }).error ?? code;
          } catch {}
          reject(new ConnectError(`Gateway refused the tunnel (HTTP ${res.statusCode}, ${code}).`, res.statusCode ?? null, code));
        });
      });
      req.on("upgrade", (_res, socket, head) => {
        // Errors on the raw socket surface as a closed HTTP/2 session (→ reconnect), never a crash.
        socket.on("error", () => socket.destroy());
        if (head.length) socket.unshift(head);
        socket.setNoDelay?.(true);
        socket.setKeepAlive?.(true, 20_000);
        // HTTP/2 was negotiated by the Upgrade handshake rather than TLS ALPN. Node's HTTP/2
        // server treats a TLS socket without ALPN "h2" as an HTTP/1.1 fallback and hangs up,
        // so record the protocol that is actually in use.
        if ("alpnProtocol" in socket) (socket as { alpnProtocol: string | false }).alpnProtocol = "h2";
        server.once("session", (session) => resolve(session));
        server.emit("connection", socket);
      });
      req.end();
    });
  }

  async function run(attempt: number) {
    if (stopped) return;
    let token: string;
    try {
      token = await options.getConnectToken(attempt);
    } catch (error) {
      if (error instanceof ConnectError && error.status && FATAL_STATUSES.has(error.status)) {
        return stop(error.status === 410 ? "ended" : "auth", error.message);
      }
      return scheduleReconnect(attempt, error instanceof Error ? error.message : "could not reach Localians");
    }
    try {
      const session = await connectOnce(token);
      if (stopped) {
        session.destroy();
        return;
      }
      current = session;
      setState("connected", { attempt });
      session.on("close", () => {
        if (current === session) current = null;
        stopPing();
        if (!stopped) scheduleReconnect(0, "connection lost");
      });
      startPing(session);
    } catch (error) {
      const status = error instanceof ConnectError ? error.status : null;
      // The gateway refuses sessions that were stopped (e.g. from the dashboard): don't retry.
      if (status === 410) return stop("ended", "This preview was stopped. Run `localians share` again for a new link.");
      // A rejected connect token gets one fresh token next attempt; repeated 401s from the API stop us above.
      return scheduleReconnect(attempt, error instanceof Error ? error.message : "connection failed", status === 503 ? 5000 : undefined);
    }
  }

  function scheduleReconnect(attempt: number, reason: string, minDelay?: number) {
    if (stopped) return;
    const delayMs = Math.max(minDelay ?? 0, backoffDelay(attempt));
    setState("reconnecting", { attempt: attempt + 1, delayMs, reason });
    reconnectTimer = setTimeout(() => void run(attempt + 1), delayMs);
  }

  function startPing(session: http2.ServerHttp2Session) {
    stopPing();
    pingTimer = setInterval(() => {
      // On a slow uplink the PING can queue behind a large response: data still arriving also proves the tunnel lives.
      let before = session.socket?.bytesRead ?? 0;
      const timeout = setInterval(() => {
        const now = session.destroyed ? 0 : (session.socket?.bytesRead ?? 0);
        if (now > before) return void (before = now);
        clearInterval(timeout);
        session.destroy();
      }, 10_000);
      try {
        session.ping((err) => {
          clearInterval(timeout);
          if (err) session.destroy();
        });
      } catch {
        clearInterval(timeout);
        session.destroy();
      }
    }, options.pingIntervalMs ?? 25_000);
    pingTimer.unref();
  }

  function stopPing() {
    if (pingTimer) clearInterval(pingTimer);
    pingTimer = null;
  }

  function stop(reason: StopReason, message?: string) {
    if (stopped) return;
    stopped = true;
    if (reconnectTimer) clearTimeout(reconnectTimer);
    stopPing();
    if (current && !current.destroyed) {
      current.close();
      setTimeout(() => current?.destroy(), 1500).unref();
    }
    localAgent.destroy();
    localTlsAgent.destroy();
    setState("stopped", { stopReason: reason, reason: message });
    resolveDone(reason);
  }

  setState("connecting");
  void run(0);

  return {
    get state() {
      return state;
    },
    get localAddress() {
      return address;
    },
    /** Resolves when the agent stops for good. */
    done,
    stop: () => stop("user"),
  };
}

import type { IncomingMessage } from "node:http";
import type { Transform } from "node:stream";
import zlib from "node:zlib";
import { listensLocally } from "./local";

/**
 * In the default `rewrite` mode the app believes it runs on localhost:<port>. These helpers keep that belief
 * consistent in both directions, so logins, forms and dev connections work as they do on the developer's machine.
 */

const LOCAL_HOSTS = new Set(["localhost", "127.0.0.1", "[::1]"]);

/**
 * The CLI tells the app it runs on localhost:<port> (Host rewrite), so apps that build absolute redirects from the
 * Host header send visitors to `http://localhost:<port>/…` — the visitor's own machine. Such a redirect is made
 * relative, which browsers resolve against the preview URL. Any other value (other hosts or ports, relative paths,
 * malformed URLs) is returned unchanged.
 */
export function localizeRedirect(value: string, port: number) {
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    return value;
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") return value;
  if (!LOCAL_HOSTS.has(url.hostname) || Number(url.port || (url.protocol === "https:" ? 443 : 80)) !== port) return value;
  if (url.username || url.password) return value;
  // A path starting with "//" would be read as another host ("//evil.com"): "/." keeps it on the preview.
  return `${url.pathname.startsWith("//") ? "/." : ""}${url.pathname}${url.search}${url.hash}`;
}

/**
 * The browser's Origin for the preview's own pages is the public URL, while the app sees Host: localhost:<port>. To
 * the app its own forms, WebSockets and dev connection then look cross-site, and it refuses them (Django, SvelteKit,
 * Astro, Next.js dev, …). When — and only when — the Origin is exactly this preview's, the request is same-origin, so
 * it's presented as such: Origin, Referer and the forwarded host/scheme (which Next.js and Rails compare instead) all
 * name the local origin. Any other Origin reaches the app untouched, so its cross-site protection keeps working.
 */
export function localizeOrigin(headers: Record<string, string | string[]>, publicHost: string, localOrigin: string) {
  const publicOrigin = `${String(headers["x-forwarded-proto"])}://${publicHost}`;
  if (!publicHost || headers.origin !== publicOrigin) return;
  const local = new URL(localOrigin);
  const proto = local.protocol.slice(0, -1);
  headers.origin = localOrigin;
  const referer = headers.referer;
  if (typeof referer === "string" && (referer === publicOrigin || referer.startsWith(`${publicOrigin}/`))) headers.referer = localOrigin + referer.slice(publicOrigin.length);
  headers["x-forwarded-host"] = local.host;
  headers["x-forwarded-proto"] = proto;
  if (typeof headers.forwarded === "string") headers.forwarded = headers.forwarded.replace(/;host=.*$/, `;host="${local.host}";proto=${proto}`);
}

/** Browsers drop a cookie for Domain=localhost on the preview's host; without the attribute it belongs to that host. */
export const localizeCookie = (cookie: string) => cookie.replace(/;\s*domain=\.?localhost\s*(?=;|$)/i, "");

const LOCAL_URL = /\b(?:https?|wss?):\/\/(?:localhost|127\.0\.0\.1|\[::1\]):(\d{2,5})\b/g;
const SCAN_LIMIT_BYTES = 4 * 1024 * 1024;

/**
 * Looks through a copy of a page or script for calls to http://localhost:<port>, which work on the developer's machine
 * and fail for everyone else. Reports ports only. Other ports count only if something is listening there (a mention in
 * a comment or library isn't a backend); the app's own port counts in scripts only (pages name it in metadata).
 */
export function findLocalUrls(res: IncomingMessage, path: string, ownPort: number, report: (port: number) => void) {
  const type = String(res.headers["content-type"] ?? "");
  const script = /javascript/.test(type);
  if ((!script && !/text\/html/.test(type)) || /node_modules|\/@vite\/|\/\.vite\//.test(path)) return;
  const encoding = res.headers["content-encoding"];
  const decoder: Transform | null = encoding === "gzip" ? zlib.createGunzip() : encoding === "br" ? zlib.createBrotliDecompress() : null;
  if (encoding && !decoder) return;

  const seen = new Set<number>();
  let tail = "";
  let scanned = 0;
  const scan = (chunk: Buffer) => {
    if (scanned > SCAN_LIMIT_BYTES) return;
    scanned += chunk.length;
    const text = tail + chunk.toString("latin1");
    for (const match of text.matchAll(LOCAL_URL)) {
      // A match that touches the end may be cut off mid-port: the next chunk sees it again, whole.
      if (match.index + match[0].length === text.length) continue;
      const port = Number(match[1]);
      if (seen.has(port) || seen.size >= 20) continue;
      seen.add(port);
      if (port === ownPort) {
        if (script) report(port);
      } else void listensLocally(port).then((listening) => listening && report(port));
    }
    tail = text.slice(-40);
  };
  if (!decoder) return void res.on("data", scan);
  decoder.on("data", scan);
  decoder.on("error", () => {});
  res.on("data", (chunk: Buffer) => scanned <= SCAN_LIMIT_BYTES && decoder.write(chunk));
  res.on("close", () => decoder.end());
}

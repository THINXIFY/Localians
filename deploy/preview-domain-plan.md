# Plan: move previews off the `localians.com` registrable domain

Status: proposed. The warning in [deploy/README.md §8](README.md#8-security-previews-on-the-same-registrable-domain-beta) and the
production env checker's warning stay until this is done. Nothing here has been deployed.

## Why

Previews run developers' own, untrusted code on `*.preview.localians.com`, which is **same-site** with
`https://localians.com`. §8 lists what is mitigated (host-only `__Host-` auth cookies, Origin checks, no CORS,
`X-Frame-Options`) and the residual risks: domain reputation, same-site privileges, parent-domain cookie flooding and
phishing credibility. All four go away only when previews live on a different registrable domain.

It also matters for the Next.js guidance: `allowedDevOrigins: ["*.<preview domain>"]` lets *any* preview page a
developer opens reach their running dev server's development resources. On a dedicated domain that is still true
between previews, which is why the docs and the CLI recommend the exact preview host.

## Option A (recommended): a dedicated domain, e.g. `localians-preview.com` (or `.app`, `.dev`)

1. **Register the domain** with the same registrar. Keep WHOIS and contact details consistent with `localians.com`,
   so Safe Browsing reviews can link the two.
2. **DNS:** `*.localians-preview.com` → the VPS (A/AAAA), plus a CAA record for Let's Encrypt.
3. **Wildcard certificate** (DNS-01; HTTP-01 can't issue wildcards): certbot with the registrar's DNS plugin into a new
   directory, e.g. `/etc/letsencrypt/live/localians-preview.com/`. Renewal hook reloads Nginx only (`nginx -s reload`),
   leaving other sites alone.
4. **Nginx:** render the template with `PREVIEW_DOMAIN=localians-preview.com` and `PREVIEW_CERT_DIR` set to the new
   certificate. Only the `*.${PREVIEW_DOMAIN}` server blocks change; the app, tunnel host and other sites on the server
   don't. `nginx -t` before reloading.
5. **Both domains for a transition (about 2 weeks):** the gateway currently serves one `TUNNEL_PREVIEW_DOMAIN`. Add
   optional `TUNNEL_PREVIEW_DOMAIN_ALIASES` (gateway: also route `<label>.<alias>`; control plane: still issue links on
   the primary). Old links on `*.preview.localians.com` keep working until they expire; new links use the new domain.
   That change needs a gateway release with tests (routing, cookies per host, access-cookie names unchanged).
6. **Switch:** set `TUNNEL_PREVIEW_DOMAIN=localians-preview.com` in `web.env` and `gateway.env`, restart
   `localians-web` and `localians-gateway` only. CLIs and the VS Code extension need no update: they print the URL the
   server returns.
7. **Afterwards:** remove the alias; return `410`/a notice page for `*.preview.localians.com` for a while; update the
   docs, the `allowedDevOrigins` examples (`*.localians-preview.com`) and `scripts/check-production-env.mjs` (drop the
   same-site warning once the preview domain's registrable domain differs from the app's).
8. **Verify:** `tests/integration/cookies.test.ts` against the new layout; a real preview with a password; the
   dashboard's sign-in cookies never sent to previews; the fidelity suite (`playwright.fidelity.config.ts`) with
   `PREVIEW_DOMAIN` set to the new domain.

Cost: one domain (~$10–20/year) and one wildcard certificate (free). Risk: low, and reversible until step 7.

## Option B: Public Suffix List entry for `preview.localians.com`

Browsers would then treat each `<label>.preview.localians.com` as its own site. Submissions take weeks to months, need
a public rationale and DNS proof, and browsers pick the list up on their own release schedules (older browsers never).
It fixes cookie and same-site isolation but not domain reputation, since URLs still say `localians.com`. Worth doing
**in addition** to Option A for the new domain (each preview its own site, so previews can't set cookies for each
other), not instead of it.

## Decision needed

- Which domain name to register.
- Whether to build the alias transition (step 5) or switch at once (old links stop working at the switch).

# Changelog

All notable changes to the `localians` CLI. Versions follow [semantic versioning](https://semver.org/) (0.x: minor
versions add features, patch versions fix bugs).

## 0.2.1

Previews show your whole app, not just its first HTML.

### Fixed

- Redirects your app sends to its own `http://localhost:<port>` address (common when apps build absolute URLs from the
  `Host` header) are passed on as relative redirects, so visitors stay on the preview link instead of being sent to
  their own computer. Redirects anywhere else are unchanged.
- Next.js dev servers work without `allowedDevOrigins`, and forms and logins pass the same-origin checks of Django,
  SvelteKit, Astro and others: requests from the preview's own pages reach your app with its `http://localhost:<port>`
  origin. Other sites' origins are passed on unchanged, so your app's cross-site protection keeps working. Turn it off
  with `--host-header preserve`.
- Cookies your app sets for `Domain=localhost` are kept by visitors' browsers.
- Apps served over HTTPS locally (`vite --https`, `next dev --experimental-https`) can be shared.
- Large pages load many times faster on distant connections, and one stalled download no longer holds up the others.
- Requests wait a few seconds for a dev server that is restarting instead of failing at once.
- Live streams (server-sent events) are closed when the visitor leaves; they used to pile up until the preview froze.
- Responses with large headers (up to 64 KB) pass through.
- When a dev server refuses a preview WebSocket without an HTTP answer, visitors get its real refusal (403) instead of
  "The app isn't running" (502).

### Added

- `localians share` explains requests your dev server refused or failed, once per problem, with the exact setting to
  change, and says when your pages call `http://localhost:<port>` from the browser, which can't work for visitors. Only
  the method, path and port are shown, never query strings, headers or contents.

Compatible with every Localians server that supports 0.2.0; 0.2.0 keeps working too.

## 0.2.0

Sign in once, share several apps at the same time, and always know which account and project you're using.

### Added

- `localians whoami` shows which account this computer is signed in to (username, email, workspace), checked with
  the server.
- `localians share <port> --new [--name <name>]` creates a new project for the app you're sharing.
- Share several apps at once: run one `localians share <port>` per app, each in its own terminal. Every share has its
  own project, link, timer and public or password setting, and stopping one leaves the others running. `status`
  lists them all.
- The CLI remembers which project each app folder and port uses, separately for each account, so the next
  `localians share` picks the same project without asking.

### Changed

- `localians login` shows the one-time code and the link to approve it, and says when you're already signed in (and
  how to switch accounts) instead of starting over. Success reads "Signed in as @username. You're ready to share."
- Logins renew themselves while you use them; unused ones still expire after 90 days, and revoked ones stay revoked.
- Project selection never guesses silently: the remembered project, else the only project using the port (you confirm
  it the first time), else you choose when several match.
- A port that's already being shared from another terminal on this computer isn't shared twice: the CLI shows the
  existing link instead. If that terminal crashed, sharing the port again takes over from it.
- Clearer errors that say what to do next, for example "Nothing is running on localhost:3000. Start your app and try
  again.", "You're not signed in. Run: npx localians login", and "This project's preview period has ended. Upgrade or
  renew your Preview Pass."
- A dashboard command (`--setup`) made by a different account says so and offers to switch accounts.
- Hints show `npx localians …` when the CLI runs through npx, and `localians …` when it's installed.

### Compatibility

- Works with existing logins from 0.1.0: no need to sign in again after upgrading.
- 0.1.0 keeps working against the current Localians server.

## 0.1.0

First public release: `localians share <port>` with browser login, `status`, `logout`, `--project`, `--setup`,
`--duration` and password-protected previews.

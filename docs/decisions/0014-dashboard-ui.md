# 0014 Dashboard UI (T-052)
Date: 2026-12-26. Status: ACCEPTED. Approver: product owner, 2026-12-26 ("approve", for options A to D as recommended).
## Context
D-12 puts a compliance and admin dashboard in scope. The admin API (T-050) and sign-in (T-051) exist; the UI must show a live ticket and audit trail for a synthetic call, and the demo video needs a way to sign in without a real identity provider.
## Decision
- **A. Plain TypeScript and HTML.** Views in `src/admin/web/render.ts` build a small node tree with an allowlist of tags and attributes and in-app links only; `src/admin/web/browser/main.ts` turns it into DOM with `createElement`, `setAttribute` and `createTextNode`, never `innerHTML`. Compiled by `tsc` with a separate browser config into `dist/web` and served by the admin server at `/admin/` and `/admin/assets/...` from a startup allowlist. Pages get `default-src 'self'` with no inline script or style. No framework, bundler or new runtime dependency.
- **B. Live updates:** the tickets, audit and notices pages fetch again every 5 seconds.
- **C. Demo sign-in:** `npm run dev:idp` runs a fake OIDC issuer on 127.0.0.1 only, with three synthetic users. It redirects only to `SENTINEL_ADMIN_PUBLIC_URL` and expects the client secret `SENTINEL_SECRET_DEMO_SSO`. With `SENTINEL_DEMO_SSO_ISSUER` set, `npm run seed:demo` gives the demo tenant an `sso` block pointing at it. The real sign-in code runs end to end; the identity provider is labeled SIMULATED in any demo or video.
- **D. Testing:** unit tests for the views (text only, allowlists, role navigation, settings form) and a PostgreSQL test that serves the pages and runs the dashboard's own API client and views against the admin server for a synthetic call. No browser automation; a manual browser check is done before the video.
## Alternatives considered
- React with Vite: a dependency tree and a second build for a small admin UI.
- Server push (SSE or WebSocket): a second channel to secure; polling every 5 seconds is enough for a dashboard.
- A development login route: rejected in decision 0012.
- Playwright browser tests: a large dev dependency with downloaded browsers.
## Consequences
- Rendering in real browsers is checked by hand, not by CI.
- Exports show as "not available yet" until T-056.
- The page hides what a role cannot use; the server still checks every request (T-050).

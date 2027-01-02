// Sign-in page of the local fake identity provider (scripts/dev/fake-idp.ts). SIMULATED, local only. Kept apart
// from the server so it can be tested. The page has no script; its styles come from the provider's own origin
// (/idp.css), so the security policy allows only that stylesheet and form posts to itself and the admin origin.

/** The synthetic users. The role is the one the demo grants in Users and roles; the provider itself sends none. */
export const fakeIdpUsers = [
  { sub: "dev-compliance-officer", role: "Compliance Officer", description: "Reviews tickets and the audit trail, and exports them." },
  { sub: "dev-on-call-responder", role: "On-Call Responder", description: "Follows tickets and responder notices for escalations." },
  { sub: "dev-tenant-admin", role: "Tenant Admin", description: "Manages tenant settings, users and roles, and reads the audit trail." },
] as const;

export function escapeHtml(text: string): string {
  return text.replace(/[&<>"']/g, (character) => `&#${String(character.charCodeAt(0))};`);
}

/** form-action also governs the 302 that follows the POST, so the admin origin must be listed (R-11 browser check). */
export function fakeIdpPolicy(adminOrigin: string): string {
  return `default-src 'none'; style-src 'self'; form-action 'self' ${adminOrigin}; base-uri 'none'; frame-ancestors 'none'`;
}

export function fakeIdpPage(hidden: Readonly<Record<string, string>>): string {
  const fields = Object.entries(hidden)
    .map(([name, value]) => `<input type="hidden" name="${escapeHtml(name)}" value="${escapeHtml(value)}">`)
    .join("");
  const cards = fakeIdpUsers
    .map(
      (user) =>
        `<button class="role" name="sub" value="${escapeHtml(user.sub)}"><span class="role-name">${escapeHtml(user.role)}</span>` +
        `<span class="role-text">${escapeHtml(user.description)}</span><code>${escapeHtml(user.sub)}</code></button>`,
    )
    .join("");
  return (
    `<!doctype html><html lang="en"><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">` +
    `<title>Fake identity provider (SIMULATED)</title><link rel="stylesheet" href="/idp.css">` +
    `<main><p class="flag">SIMULATED, local only</p><h1>Fake identity provider</h1>` +
    `<p>Choose a synthetic user. This stands in for your organization's identity provider during local demos; it asks for no password and must never be used for a real tenant.</p>` +
    `<form method="post" action="/authorize">${fields}<div class="roles">${cards}</div></form>` +
    `<p class="note">Roles are not sent by this provider. A Tenant Admin grants them in the dashboard under Users and roles.</p></main></html>`
  );
}

export const fakeIdpStyles = `
:root { font-family: system-ui, -apple-system, "Segoe UI", Roboto, sans-serif; color: #18202a; background: #f4f6f8; line-height: 1.45; }
body { margin: 0; }
main { max-width: 44rem; margin: 8vh auto; padding: 0 1.25rem; }
h1 { font-size: 1.5rem; margin: 0.25rem 0 0.5rem; }
p { color: #5d6874; }
.flag { display: inline-block; margin: 0; padding: 0.15rem 0.6rem; border-radius: 999px; background: #fff3de; color: #8a5300; border: 1px solid #f2d7a6; font-weight: 700; font-size: 0.78rem; letter-spacing: 0.04em; }
.roles { display: grid; grid-template-columns: repeat(auto-fit, minmax(12rem, 1fr)); gap: 1rem; margin: 1.5rem 0; }
.role { display: grid; gap: 0.4rem; align-content: start; text-align: left; padding: 1.1rem; border: 1px solid #c6cdd5; border-radius: 12px; background: #fff; font: inherit; color: inherit; cursor: pointer; box-shadow: 0 1px 2px rgba(16, 24, 40, 0.06); }
.role:hover { border-color: #0b5cad; box-shadow: 0 0 0 3px #e8f1fb; }
.role:focus-visible { outline: 3px solid #6aa6e6; outline-offset: 2px; }
.role-name { font-weight: 700; font-size: 1.05rem; color: #0b5cad; }
.role-text { color: #5d6874; font-size: 0.9rem; }
code { font-family: ui-monospace, "Cascadia Mono", Consolas, monospace; font-size: 0.78rem; color: #5d6874; }
.note { font-size: 0.86rem; }
`;

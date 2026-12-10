# Security work

Open security work, ordered by impact; every entry was re-checked against the code on 2026-10-30 and is still open. [docs/security.md](../security.md) records the current controls and trust boundaries. Remove completed entries rather than leaving checked boxes.

## Immediate: close bypasses

- **[SECURITY] Bridge key separation:** The bridge token (`src/server/bridge-token.ts`) is signed with `PIDRA_BRIDGE_SECRET`, one shared value in pronix's `.env` that both the dashboard and the bridge read, so anyone who can read that file or either process environment can still mint a token for any account, and a token captured on loopback can be replayed for the same method and path within its 30 s (no single-use nonce store). Separate the two roles: an asymmetric key (the dashboard signs, the bridge only verifies) or per-unit credentials via `LoadCredential`; add a nonce store only if replay inside the TTL matters.
- **[SECURITY] `create_file` risk level:** Decide whether `create_file` (medium, executes immediately) should be `high` risk or stay off the unattended `questions` surface only; it is now reachable from every interactive assistant page.
- **[BUG] Outbound mail:** The `send_email` skill (on every assistant surface except `questions`) ships disabled, queues each call for confirmation and uses an empty-by-default recipient allowlist for system-account sends. Configured-account sends still accept any recipient. Give that path an explicit recipient allowlist with an empty default, require TLS for outbound SMTP, and add a per-day outbound cap enforced at execution time.

## Authorization and prompt injection

- **[SECURITY] Action approval:** Add an effect classification for every skill and reject write and outbound effects from a system actor. Require a fresh, single-use WebAuthn assertion bound to the exact parameters of each consequential interactive action. Display those parameters before approval, persist a pending execution, and consume the proof once. Cover quick actions and the high-risk queue so neither can bypass the same rule.
- **[SECURITY] Administrative actions:** Define a stronger access rule for skill enable/disable, manual pipeline runs and Context Builder start or stop. Enforce it in the dashboard and at the bridge boundary. Decide whether the rule is VPN-only, fresh passkey authorization, or both; a normal 30-day session currently reaches these operations.
- **[SECURITY] Ingested instructions:** Mark newsletter, mail and web-derived text as untrusted in extraction and synthesis prompts. Keep the structural skill restrictions above as the enforcement boundary, and test malicious content that asks the assistant to send mail or change state.
- **[SECURITY] Front gate review:** Decide whether the public dashboard may continue to use SvelteKit's app-level auth hook as its only HTTP authentication gate. If that exposure is unacceptable, put independent authentication in nginx before the dashboard, while keeping the app's own session validation.
- **[SECURITY] Request boundaries:** Audit every state-changing dashboard endpoint and form for Origin or CSRF enforcement, including `/api/auth/` and JSON APIs. Rate-limit costly authenticated routes at nginx or the application boundary. Remove the bridge's `/api/*` CORS middleware if no browser caller needs it; CORS does not authenticate the loopback bridge.
- **[SECURITY] Auth lifecycle:** Review `userVerification: "preferred"` alongside the separate PIN; require verification when supported and tested. Require fresh proof for credential enrollment, removal and PIN changes; define an offline recovery procedure. Consider the `__Host-` cookie prefix and an idle timeout, then test login, logout, revocation and session expiry.
- **[SECURITY] Push subscriptions:** Bind subscriptions to sessions or devices and remove or invalidate them on revocation. Keep briefing push text short enough for a lock screen, without report summary content.

## Multi-user groundwork (staged, see `docs/plans/MULTI_USER_PLAN.md`)

- **[SECURITY] Tenant logout:** There is no tenant logout or session revoke yet; the execute-only lookup can only resolve a session. Add revoke-one and revoke-all before any tenant route goes live.
- **[SECURITY] Setup token comparison:** `AUTH_SETUP_TOKEN` is compared with `!==` in `dashboard/src/routes/setup/+page.server.ts`, not in constant time. Compare SHA-256 digests with `timingSafeEqual`, as the SMS webhook does.
- **[SECURITY] Recovery codes:** using one recovery code leaves the account's other unused codes valid. Decide whether a recovery login should invalidate or regenerate the rest.
- **[INFRA] Statement timeout:** The tenant statement timeout is 10 s (`src/db/tenant.ts`, `dashboard/src/lib/server/tenantQuery.ts`); check it against the largest tenant writes before going live.

## Host, secrets and recovery

- **[INFRA] Service isolation:** Confirm deployed bind addresses and firewall rules, and keep the bridge loopback-only. The units already run as the sandboxed `pidra` user with `DATA_DIR` as the only writable place (`docs/security.md`); verify on pronix that the sandbox holds (what `create_file` can actually reach, which options Bun tolerates) rather than only reading the unit.
- **[INFRA] Secrets:** Move the pronix environment out of the checkout into a protected systemd credential or the existing agenix setup. Determine whether the Keep master token can be present only for the monthly job.
- **[INFRA] Database and backups:** Verify the PIDRA Postgres role cannot access other databases or create databases, check `pg_hba` and listening addresses, and confirm disk encryption. `bun run backup` now takes a verified, off-host backup (restore-checked in a throwaway cluster, `docs/operations.md` "Backups"); still open: encrypting the copy at rest (the script does not; age/gpg or an encrypted disk, plus an off-site copy), scheduling it (nothing runs it; pronix's units live outside this repo), a first real run against production, and the unchecked role and `pg_hba` items above.
- **[INFRA] Detection:** Add append-only authentication events for login attempts, credential changes, session revocation and denied step-up. Alert on new credentials, repeated failures, sensitive admin actions and outbound mail. Provide a dashboard security view for sessions, credentials and recent events.
- **[INFRA] Dependency and config checks:** Add a dependency audit to `bun run check`, make the resource CSP enforcing after browser validation, and repair or remove the root `dev` script, which points at the nonexistent `src/index.ts`. Verify production nginx and systemd settings against the NixOS flake after rebuilds.

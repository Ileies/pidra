// Shared shape for staged worker rehearsals. Only generated, disposable test logins/databases.
export function isDisposableTenantTarget(raw: string): boolean {
  try {
    const url = new URL(raw);
    return ["postgres:", "postgresql:"].includes(url.protocol)
      && url.hostname === "127.0.0.1" && url.port !== ""
      && /^tenant_fixture_[a-f0-9]{32}$/.test(url.username)
      && /^\/t_[a-f0-9]{16}$/.test(url.pathname) && !url.password && !url.search && !url.hash;
  } catch { return false; }
}

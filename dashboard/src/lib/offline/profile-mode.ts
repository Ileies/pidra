import { dev } from "$app/env";

// Vite injects only this public mode bit. Identity and permission never come from it. The
// server separately verifies fixture flag, exact loopback origin, and disposable Postgres DSN.
export const localProfileMode = dev && import.meta.env.VITE_PIDRA_LOCAL_PROFILE === "1";

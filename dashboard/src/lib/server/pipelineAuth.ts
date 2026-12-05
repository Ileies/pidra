// Lazy doors to the account-scoped Drizzle modules in `src/auth/`. `src/db` reads DATABASE_URL when
// it is first imported, which the production build's route analysis does not have, so a static
// import from a route fails the build. Import these on first use, inside a handler.
export const accessGrants = () => import("$pipeline/auth/tenant-beta-access");
export const accountDirectory = () => import("$pipeline/auth/accounts");

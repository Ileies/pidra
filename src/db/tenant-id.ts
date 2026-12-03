// Canonical account key after a server-side authentication or job lookup.
declare const tenantIdBrand: unique symbol;

export type TenantId = string & { readonly [tenantIdBrand]: true };

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const NIL_UUID = "00000000-0000-0000-0000-000000000000";

/** Validates format, not assignment or authentication. Never pass a request's claimed account ID. */
export function requireTenantId(value: unknown): TenantId {
  if (typeof value !== "string" || !UUID.test(value) || value === NIL_UUID) {
    throw new TypeError("A valid account identity is required");
  }
  return value.toLowerCase() as TenantId;
}

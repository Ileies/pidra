/**
 * The `/login` URL for a reader bounced from `pathname`. Shared by the auth gate and the service
 * worker. The root carries no `?redirect=`, since `/` is where login lands anyway; only the worker
 * asks for it, because the gate sends a signed-out `/` to the public homepage instead.
 */
export function loginUrl(pathname: string): string {
  return pathname === "/" ? "/login" : `/login?redirect=${encodeURIComponent(pathname)}`;
}

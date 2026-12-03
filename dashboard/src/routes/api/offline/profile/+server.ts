import type { RequestHandler } from "./$types";

/** Boot this device lease only from the account resolved by the narrow local hook. */
export const GET: RequestHandler = ({ locals }) => {
  if (!locals.fixtureTenantSession) return new Response(null, { status: 404 });
  return Response.json(locals.fixtureTenantSession);
};

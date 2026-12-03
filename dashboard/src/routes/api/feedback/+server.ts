import type { RequestHandler } from "./$types";
import { readJson } from "#lib/server/form.js";
import { rateTenantExtraction } from "#lib/server/tenantExtractions.js";
import { rateExtraction, UUID_RE } from "#lib/server/extractions.js";

/**
 * JSON twin of the `?/rate` form actions on `/[date]` and `/[date]/detail/[ids]`, and the offline
 * outbox's `rate` intent. Both call `rateExtraction()`, so a rating given
 * offline and one given from the report itself cannot land differently. Naturally idempotent:
 * `rateExtraction` deletes then inserts, so replaying the same rating twice is a no-op.
 */
export const POST: RequestHandler = async ({ request, locals }) => {
  const body = await readJson<{ extraction_id: string; signal: string }>(request);
  const extractionId = typeof body.extraction_id === "string" ? body.extraction_id.trim() : "";
  const signal = body.signal;

  if (!extractionId || !UUID_RE.test(extractionId)) return Response.json({ error: "Invalid extraction id" }, { status: 400 });
  if (signal !== "1" && signal !== "-1") return Response.json({ error: "Invalid signal" }, { status: 400 });

  const user = locals?.fixtureTenantSession?.user;
  const eventType = user ? await rateTenantExtraction(user, extractionId, signal) : await rateExtraction(extractionId, signal);
  // A 4xx parks the queued rating in the outbox's failed list; a 5xx would be retried first in line for good.
  if (!eventType) return Response.json({ error: "Extraction not found" }, { status: 404 });
  return Response.json({ rated: extractionId, eventType });
};

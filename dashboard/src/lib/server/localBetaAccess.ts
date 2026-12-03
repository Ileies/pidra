// Separate loopback-only signup/recovery rehearsal; never an email sender or password-reset fallback.
import type { RequestEvent } from "@sveltejs/kit";
import { generateRegistrationOptions, verifyRegistrationResponse, type RegistrationResponseJSON } from "@simplewebauthn/server";
import { createHash, timingSafeEqual } from "node:crypto";
import type { AccessKind } from "$pipeline/auth/tenant-beta-access";
import { requireTenantId, type TenantId } from "$pipeline/db/tenant-id";
import { clearIpFailures, ipLocked, recordIpFailure, rpConfig } from "./auth.js";
import { randomToken, couldBeSessionToken } from "./session-token.js";
import { readCappedNoteBody } from "./offline/tenantNoteRequest.js";

type Call = Pick<RequestEvent,"request"|"getClientAddress"|"locals">;
type Pending = {challenge:string; kind:AccessKind; user:TenantId; digest:Buffer; deadline:number};
const pending = new Map<string,Pending>();
const privateHeaders = {"cache-control":"private, no-store"};

export function localBetaAccounts(): ReadonlySet<TenantId> | null {
  const raw = process.env.PIDRA_TENANT_ACCESS_ACCOUNTS;
  if (process.env.PIDRA_TENANT_ACCESS_FIXTURE !== "1" || !raw || raw.length > 200) return null;
  try {
    const ids: unknown = JSON.parse(raw);
    if (!Array.isArray(ids) || ids.length !== 2) return null;
    const users = new Set(ids.map(requireTenantId));
    return users.size === 2 ? users : null;
  } catch { return null; }
}

const reply = (data:object,status=200) => Response.json(data,{headers:privateHeaders,status});
const denied = () => reply({error:"Access request could not be completed."},400);
const key = (code:string) => createHash("sha256").update(code).digest();
async function input(request:Request):Promise<Record<string,unknown>> {
  if (request.headers.get("content-type")?.split(";",1)[0].trim().toLowerCase() !== "application/json") return {};
  try {
    const text = await readCappedNoteBody(request);
    if (text === null) return {};
    const parsed: unknown = JSON.parse(text);
    return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed as Record<string,unknown> : {};
  } catch { return {}; }
}

export async function beginBetaAccess({locals,request,getClientAddress}:Call) {
  const allowed = locals.fixtureBetaAccounts;
  if (!allowed) return reply({},404);
  const ip = getClientAddress();
  if (ipLocked(ip)) return reply({error:"Too many attempts. Try again later."},429);
  const {code,kind} = await input(request);
  if (typeof code !== "string" || (kind !== "invite" && kind !== "recovery")) return denied();
  try {
    const {probeLocalBetaAccess} = await import("$pipeline/auth/tenant-beta-access");
    const user = await probeLocalBetaAccess(code,kind,allowed);
    if (!user) { recordIpFailure(ip); return denied(); }
    const now = Date.now();
    for (const [nonce,value] of pending) if (value.deadline <= now) pending.delete(nonce);
    if (pending.size >= 256) return reply({error:"Local access unavailable."},503);
    const {rpID,rpName} = rpConfig();
    if (rpID !== "localhost") return denied();
    const options = await generateRegistrationOptions({
      rpID,rpName,userName:"Fixture reader "+user,userID:new Uint8Array(Buffer.from(user.replaceAll("-",""),"hex")),
      attestationType:"none",authenticatorSelection:{residentKey:"required",userVerification:"required"},
    });
    const nonce = randomToken();
    pending.set(nonce,{challenge:options.challenge,kind,user,digest:key(code),deadline:now+60_000});
    return reply({options,nonce});
  } catch { return reply({error:"Local access unavailable."},503); }
}

export async function finishBetaAccess({locals,request,getClientAddress}:Call) {
  const allowed = locals.fixtureBetaAccounts;
  if (!allowed) return reply({},404);
  const ip = getClientAddress();
  if (ipLocked(ip)) return reply({error:"Too many attempts. Try again later."},429);
  const {code,nonce,response} = await input(request);
  if (typeof code !== "string" || code.length !== 80 || !couldBeSessionToken(nonce)) return denied();
  const attempt = pending.get(nonce);
  pending.delete(nonce);
  if (!attempt || attempt.deadline <= Date.now() || !allowed.has(attempt.user)
    || !timingSafeEqual(attempt.digest,key(code)) || !response) return denied();
  const {rpID,origin} = rpConfig();
  if (rpID !== "localhost") return denied();
  const verified = await verifyRegistrationResponse({
    response:response as RegistrationResponseJSON,expectedOrigin:origin,expectedRPID:rpID,
    expectedChallenge:attempt.challenge,requireUserVerification:true,
  }).catch(()=>null);
  if (!verified?.verified) { recordIpFailure(ip); return denied(); }
  const {credential} = verified.registrationInfo;
  try {
    const {completeLocalBetaAccess} = await import("$pipeline/auth/tenant-beta-access");
    if (!await completeLocalBetaAccess(code,attempt.kind,attempt.user,{
      credentialId:credential.id,rpId:rpID,publicKey:Buffer.from(credential.publicKey).toString("base64url"),
      counter:credential.counter,transports:credential.transports,
    })) return denied();
    clearIpFailures(ip);
    return reply({ok:true});
  } catch {
    // Includes duplicate credentials and a failed atomic commit, never any token or account detail.
    return denied();
  }
}

// Browser-only fixture keys. Private keys stay in the temporary CDP authenticator and test memory.
import type { Browser, CDPSession, Page } from "../../dashboard/node_modules/playwright-core";
import type { RegistrationResponseJSON } from "../../dashboard/node_modules/@simplewebauthn/server";

const dashboard = new URL("../../dashboard/", import.meta.url).pathname;

type CdpCredential = {
  credentialId:string; isResidentCredential:boolean; rpId?:string;
  privateKey:string; userHandle?:string; signCount:number;
};
export type FixturePasskey = { id:string; publicKey:string; install(page: Page):Promise<void> };

export async function enableAuthenticator(page: Page): Promise<{ cdp:CDPSession; id:string }> {
  const cdp = await page.context().newCDPSession(page);
  await cdp.send("WebAuthn.enable");
  const { authenticatorId } = await cdp.send("WebAuthn.addVirtualAuthenticator", {
    options: {
      protocol:"ctap2",transport:"internal",hasResidentKey:true,hasUserVerification:true,
      isUserVerified:true,automaticPresenceSimulation:true,
    },
  });
  return { cdp,id:authenticatorId };
}

/** The scratch origin serves an empty localhost page, never the application's private setup flow. */
export async function createFixturePasskeys(browser: Browser, readers: readonly {id:string;email:string}[]): Promise<FixturePasskey[]> {
  const library = await import(Bun.resolveSync("@simplewebauthn/server", dashboard)) as typeof import("../../dashboard/node_modules/@simplewebauthn/server");
  const { generateRegistrationOptions, verifyRegistrationResponse } = library;
  const scratch = Bun.serve({ hostname:"127.0.0.1",port:0,fetch:() => new Response("<!doctype html><title>Passkey fixture</title>", {
    headers:{"content-type":"text/html; charset=utf-8"},
  }) });
  const origin = `http://localhost:${scratch.port}`;
  const context = await browser.newContext();
  try {
    const passkeys: FixturePasskey[] = [];
    for (const user of readers) {
      const page = await context.newPage();
      try {
        const { cdp,id } = await enableAuthenticator(page);
        await page.goto(origin);
        const options = await generateRegistrationOptions({
          rpID:"localhost",rpName:"PiDRA disposable sign-in fixture",userName:user.email,
          userID:new TextEncoder().encode(user.id),attestationType:"none",supportedAlgorithmIDs:[-7],
          authenticatorSelection:{authenticatorAttachment:"platform",residentKey:"required",userVerification:"required"},
        });
        const response = await page.evaluate(async (json) => {
          const publicKey = PublicKeyCredential.parseCreationOptionsFromJSON(json as PublicKeyCredentialCreationOptionsJSON);
          const credential = await navigator.credentials.create({ publicKey }) as PublicKeyCredential | null;
          return credential?.toJSON() as RegistrationResponseJSON | undefined;
        }, options);
        if (!response) throw new Error("Native Chromium registration did not produce a synthetic key");
        const result = await verifyRegistrationResponse({ response,expectedChallenge:options.challenge,
          expectedOrigin:origin,expectedRPID:"localhost",requireUserVerification:true });
        const verified = result.registrationInfo?.credential;
        const { credentials } = await cdp.send("WebAuthn.getCredentials", {authenticatorId:id}) as {credentials:CdpCredential[]};
        const key = credentials.find((candidate) => Buffer.from(candidate.credentialId,"base64").toString("base64url") === verified?.id);
        if (!verified || !key?.isResidentCredential || key.rpId !== "localhost") throw new Error("Synthetic localhost credential did not verify");
        passkeys.push({
          id:verified.id, publicKey:Buffer.from(verified.publicKey).toString("base64url"),
          async install(destination) {
            const target = await enableAuthenticator(destination);
            const {credentialId,isResidentCredential,rpId,privateKey,userHandle,signCount} = key;
            await target.cdp.send("WebAuthn.addCredential", {authenticatorId:target.id,
              credential:{credentialId,isResidentCredential,rpId,privateKey,userHandle,signCount}});
          },
        });
      } finally { await page.close(); }
    }
    return passkeys;
  } finally {
    await context.close();
    await scratch.stop(true);
  }
}

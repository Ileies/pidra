// Run the actual Phase-2 transform and scoped repository using only fictional inputs and a model mock.
import { afterAll, expect, mock, test } from "bun:test";
import { createLegacyDatabase } from "../scripts/migrations/legacy-fixture";
import { readMigrations, runMigrations } from "../scripts/migrations/runner";
import { makeFixtureSessionRoles } from "../scripts/migrations/session-roles";
import { createTenantAppRole } from "./fixtures/tenant-app-role";
import { requireTenantId, type TenantId } from "../src/db/tenant-id";
import type { ExtractionModel } from "../src/pipeline/phase2-core";

const database = await createLegacyDatabase(process.env.PIDRA_TEST_DATABASE_URL ?? "");
afterAll(database.close);
const { sql } = database;
const a = requireTenantId(crypto.randomUUID()), b = requireTenantId(crypto.randomUUID());
const owner = { id:a,email:"phase2-alpha@example.test" };
const date = "2095-09-12", retryDate = "2095-09-13", replacedDate = "2095-09-14";
const sender = "same-sender@example.test", login = "same-account@example.test";
const neutralPrompts = {
  extraction:"reviewed neutral fictional newsletter extraction",
  personalClassification:"reviewed neutral fictional mail classification",
};
const files = await readMigrations();
await runMigrations(sql,files,{through:1});
await sql`INSERT INTO users(id,email,email_verified_at,role) VALUES (${a},${owner.email},now(),'admin')`;
await runMigrations(sql,files,{through:18,owner,enforce:true,sessionRoles:await makeFixtureSessionRoles(sql)});
await sql`INSERT INTO users(id,email,email_verified_at) VALUES (${b},'phase2-beta@example.test',now())`;
const role = await createTenantAppRole(database,{
  pipeline_runs:["SELECT","INSERT","UPDATE"],pipeline_run_steps:["SELECT","INSERT","UPDATE"],
  daily_reports:["SELECT","INSERT","UPDATE"],raw_items:["SELECT"], extractions:["SELECT","INSERT","DELETE"],
  notes:["SELECT"],note_loads:["INSERT"],contacts:["SELECT"],source_quality:["SELECT"],prompt_versions:["SELECT"],
  newsletter_sender_rules:["SELECT"],rss_feeds:["SELECT"],
});
await sql.unsafe(`GRANT UPDATE (source_type,source_name,received_at) ON TABLE public.raw_items TO ${role.role}`);
await sql.unsafe(`GRANT SELECT (user_id,account_user,kind,custom_instructions,created_at) ON TABLE public.email_accounts TO ${role.role}`);
process.env.DATABASE_URL = role.url;
process.env.PIDRA_TENANT_EXTRACTION_FIXTURE = "1";
// A static or runtime import of the real provider is a failure for this rehearsal.
mock.module("../src/ai/openai",() => { throw new Error("The provider module must not load during a private extraction rehearsal"); });
const { rehearsePrivateExtraction } = await import("../src/pipeline/local-tenant-extraction");
const { loadTenantExtractionInputs, tenantExtractionPersistence } = await import("../src/pipeline/tenant-extraction-store");
const { isDisposableTenantTarget } = await import("../src/db/local-fixture-target");

async function raw(user: TenantId, day: string, sourceType: string, sourceName: string, ref: string, data: string) {
  const [row] = await sql`INSERT INTO raw_items(user_id,run_date,source_type,source_name,account_id,message_id,raw_content)
    VALUES (${user},${day},${sourceType},${sourceName},${login},${ref},${data}) RETURNING id`;
  return row.id as string;
}
async function setupAccount(user: TenantId, marker: "AZURE" | "COPPER") {
  await sql`INSERT INTO email_accounts(user_id,label,host,account_user,password,custom_instructions)
    VALUES (${user},'same-fixture','not-a-real-host.invalid',${login},${marker+" INACCESSIBLE CIPHERTEXT"},${marker+" account note"})`;
  await sql`INSERT INTO contacts(user_id,identifier,name,context_notes) VALUES
    (${user},${sender},${marker+" contact"},${marker+" contact context"})`;
  await sql`INSERT INTO contacts(user_id,identifier,name,removed_at) VALUES
    (${user},'removed@example.test',${marker+" removed contact"},now())`;
  const [note] = await sql`INSERT INTO notes(user_id,scope,content,applies_to) VALUES
    (${user},'personal',${marker+" targeted standing note"},'{"keywords":["test-keyword"]}'::jsonb) RETURNING id`;
  await sql`INSERT INTO notes(user_id,scope,content,deleted_at) VALUES (${user},'personal',${marker+" deleted note"},now())`;
  return {
    note:note.id as string,
    mail:await raw(user,date,"personal_email",sender,"same-mail-reference",marker+" test-keyword personal mail"),
    letter:await raw(user,date,"newsletter","same-private-letter","same-letter-reference",marker+" private newsletter"),
    outside:await raw(user,date,"personal_email","skip@example.test","same-filter-reference",marker+" source-filter test"),
    desktop:await raw(user,date,"web_news","not-opened","same-desk-reference",marker+" public desk input must not be opened"),
  };
}
const [alpha,beta] = await Promise.all([setupAccount(a,"AZURE"),setupAccount(b,"COPPER")]);
await sql`INSERT INTO source_quality(user_id,source_name,is_active) VALUES
  (${a},'skip@example.test',false),(${b},'skip@example.test',true)`;
await sql`INSERT INTO prompt_versions(user_id,version,section,prompt_text,active)
  VALUES (${a},9,'personal_classification','AZURE owner-only classifier override',true)`;
const retryRaw = await raw(a,retryDate,"personal_email",sender,"retry-reference","AZURE retry test-keyword");
const replacedRaw = await raw(a,replacedDate,"personal_email",sender,"replaced-reference","AZURE original fixture input");
const draft = (account: TenantId) => ({
  markdown:account === a ? "Fictional Azure briefing" : "Fictional Copper briefing",
  summary:"Extraction rehearsal only",itemCount:0,included:0,
  tokensIn:0,tokensOut:0,aiCalls:0,webSearches:0,questionGateFired:false,
});

const classification = (label: string) => ({
  type:"mail",email_category:"personal_important",urgency:"high",deadline:null,
  action_required:`${label} parsed action`,unknown_context:true,question_for_user:`${label} question`,
  sender_known:true,context_conflict:false,context_conflict_detail:null,calendar_event_suggested:false,todo_suggested:false,
});
const newsletter = (label: string) => ({source:"fixture",date,skip_reason:null,items:[1,2].map((i) => ({
  headline:`${label} story ${i}`,topic_tags:[],key_claim:`${label} parsed claim ${i}`,substance:"fact",entities:[],relevance_score:i+2,
}))});

function opts(model: ExtractionModel) {
  return { neutralPrompts,model,fixtureDraft:async (account:TenantId) => draft(account) };
}

test("missing explicit flag or non-disposable DSN is refused before work", async () => {
  expect(isDisposableTenantTarget(role.url)).toBe(true);
  for (const invalid of [
    role.url.replace("127.0.0.1","localhost"),
    role.url.replace("127.0.0.1","host.invalid"),
    role.url.replace(/\/t_[a-f0-9]+$/,"/pidra"),
    role.url + "?sslmode=require",
    role.url.replace("@",":unexpected@"),
  ]) expect(isDisposableTenantTarget(invalid)).toBe(false);
  const previous = process.env.PIDRA_TENANT_EXTRACTION_FIXTURE;
  delete process.env.PIDRA_TENANT_EXTRACTION_FIXTURE;
  try {
    await expect(rehearsePrivateExtraction(a,date,opts(async () => {
      throw new Error("wrongly entered the model");
    }))).rejects.toThrow("disposable local test database and explicit fixture flag");
    expect(await sql`SELECT count(*)::int AS n FROM pipeline_runs`).toEqual([{n:0}]);
  } finally { process.env.PIDRA_TENANT_EXTRACTION_FIXTURE = previous; }
});

test("two concurrent accounts use independent prompts, notes, inputs and results for the same day and references", async () => {
  const blocked = Promise.withResolvers<void>();
  const resume = Promise.withResolvers<void>();
  let aCount = 0, bCount = 0;
  const ownModel = (label: "AZURE" | "COPPER"): ExtractionModel => async <T>(prompt: string, content: string) => {
    const other = label === "AZURE" ? "COPPER" : "AZURE";
    expect(content).toContain(label);
    expect(content).not.toContain(other);
    expect(prompt).not.toContain(other);
    expect(prompt).not.toContain("CIPHERTEXT");
    expect(prompt).not.toContain("deleted note");
    expect(prompt).not.toContain("removed contact");
    expect(content).not.toContain("desk input");
    if (label === "AZURE") {
      expect(content).not.toContain("source-filter test");
      if (++aCount === 2) blocked.resolve();
      await resume.promise;
    } else bCount++;
    if (content.includes("newsletter")) {
      expect(prompt).toBe(neutralPrompts.extraction);
      return newsletter(label) as T;
    }
    expect(prompt).toContain(label+" account note");
    expect(prompt).toContain(label+" contact context");
    expect(prompt).toContain(label === "AZURE" ? "AZURE owner-only classifier override" : neutralPrompts.personalClassification);
    if (content.includes("test-keyword")) expect(prompt).toContain(label+" targeted standing note");
    else expect(prompt).not.toContain("targeted standing note");
    return classification(label) as T;
  };

  const first = rehearsePrivateExtraction(a,date,opts(ownModel("AZURE")));
  try {
    expect(await Promise.race([blocked.promise.then(()=>true),Bun.sleep(4000).then(()=>false)])).toBe(true);
    expect(await sql`SELECT count(*)::int AS n FROM pg_stat_activity
      WHERE usename=${role.role} AND state='idle in transaction'`).toEqual([{n:0}]);
    await expect(rehearsePrivateExtraction(a,date,opts(async () => {
      throw new Error("same-account overlapping run was not rejected");
    }))).resolves.toBe("already_running");
    await expect(rehearsePrivateExtraction(b,date,opts(ownModel("COPPER")))).resolves.toBe("completed");
    expect(await sql`SELECT count(*)::int AS n FROM extractions WHERE user_id=${a}`).toEqual([{n:0}]);
    resume.resolve();
    await expect(first).resolves.toBe("completed");
    expect([aCount,bCount]).toEqual([2,3]);
    const aRows = await sql`SELECT id,raw_item_id,relevance_score,ai_failed,extracted_json
      FROM extractions WHERE user_id=${a} AND run_date=${date} ORDER BY id`;
    const bRows = await sql`SELECT id,raw_item_id,relevance_score,ai_failed,extracted_json
      FROM extractions WHERE user_id=${b} AND run_date=${date} ORDER BY id`;
    expect(aRows).toHaveLength(3);
    expect(bRows).toHaveLength(4);
    expect([...aRows,...bRows].every((row)=>row.ai_failed === false)).toBe(true);
    expect(new Set(aRows.map((row) => row.raw_item_id))).toEqual(new Set([alpha.mail,alpha.letter]));
    expect(new Set(bRows.map((row) => row.raw_item_id))).toEqual(new Set([beta.mail,beta.letter,beta.outside]));
    expect(aRows.find((row) => row.raw_item_id === alpha.mail)).toMatchObject({
      relevance_score:4,ai_failed:false,extracted_json:{action_required:"AZURE parsed action"},
    });
    expect(JSON.stringify(aRows)).not.toContain("COPPER");
    expect(JSON.stringify(bRows)).not.toContain("AZURE");
    const used = await sql`SELECT user_id,note_id FROM note_loads WHERE run_date=${date}`;
    expect(used).toHaveLength(2);
    expect(used).toEqual(expect.arrayContaining([
      { user_id:a,note_id:alpha.note },{ user_id:b,note_id:beta.note },
    ]));

    const noCall = opts(async () => { throw new Error("a successful rerun used the model"); });
    await expect(rehearsePrivateExtraction(a,date,noCall)).resolves.toBe("completed");
    await expect(rehearsePrivateExtraction(b,date,noCall)).resolves.toBe("completed");
    expect((await sql`SELECT id FROM extractions WHERE user_id=${a} AND run_date=${date} ORDER BY id`).map((row) => row.id))
      .toEqual(aRows.map((row) => row.id));
    expect((await sql`SELECT id FROM extractions WHERE user_id=${b} AND run_date=${date} ORDER BY id`).map((row) => row.id))
      .toEqual(bRows.map((row) => row.id));
  } finally { resume.resolve(); await Promise.allSettled([first]); }
},15_000);

test("failed placeholder is atomically replaced on retry; a foreign raw UUID cannot attach to an extraction", async () => {
  await expect(rehearsePrivateExtraction(a,retryDate,opts(async () => {
    throw new Error("fictional model error body must not be stored");
  }))).rejects.toThrow("Briefing generation failed");
  const [failed] = await sql`SELECT id,ai_failed,extracted_json FROM extractions WHERE raw_item_id=${retryRaw}`;
  expect(failed).toMatchObject({ ai_failed:true,extracted_json:null });
  await expect(rehearsePrivateExtraction(a,retryDate,opts(async <T>() => classification("AZURE") as T))).resolves.toBe("completed");
  const [after] = await sql`SELECT id,ai_failed,extracted_json FROM extractions WHERE raw_item_id=${retryRaw}`;
  expect(after.id).not.toBe(failed.id);
  expect(after).toMatchObject({ ai_failed:false,extracted_json:{action_required:"AZURE parsed action"} });
  const foreign = (await loadTenantExtractionInputs(b,date,neutralPrompts)).items.find((item) => item.id === beta.mail)!;
  expect(foreign).toBeDefined();
  const wrongStore = tenantExtractionPersistence(a,date);
  expect(() => wrongStore.hasSuccessful(foreign)).toThrow("not in this run");
  const forgedOwnership = {...foreign,userId:a};
  await expect(wrongStore.hasSuccessful(forgedOwnership)).rejects.toThrow("no longer available");
  await expect(wrongStore.save(forgedOwnership,[{
    rawItemId:foreign.id,runDate:date,aiFailed:false,extractedJson:classification("AZURE"),
    relevanceScore:4,effectiveRelevance:4,novelty:"new",includedInReport:false,
  }],true)).rejects.toThrow("no longer available");
  expect(await sql`SELECT count(*)::int AS n FROM extractions WHERE user_id=${a} AND raw_item_id=${foreign.id}`)
    .toEqual([{n:0}]);
});

test("an input replaced during inference cannot publish a stale extraction", async () => {
  const entered = Promise.withResolvers<void>();
  const resume = Promise.withResolvers<void>();
  const first = rehearsePrivateExtraction(a,replacedDate,opts(async <T>(_system:string,content:string) => {
    expect(content).toBe("AZURE original fixture input");
    entered.resolve();
    await resume.promise;
    return classification("stale") as T;
  }));
  try {
    expect(await Promise.race([entered.promise.then(()=>true),Bun.sleep(4000).then(()=>false)])).toBe(true);
    await sql`UPDATE raw_items SET raw_content='AZURE revised fixture input' WHERE id=${replacedRaw}`;
    resume.resolve();
    await expect(first).rejects.toThrow("Briefing generation failed");
    expect(await sql`SELECT id FROM extractions WHERE raw_item_id=${replacedRaw}`).toEqual([]);
    expect(await sql`SELECT id FROM daily_reports WHERE user_id=${a} AND report_date=${replacedDate}`).toEqual([]);
    await expect(rehearsePrivateExtraction(a,replacedDate,opts(async <T>(_system:string,content:string) => {
      expect(content).toBe("AZURE revised fixture input");
      return classification("revised") as T;
    }))).resolves.toBe("completed");
    expect(await sql`SELECT extracted_json ->> 'action_required' AS action FROM extractions WHERE raw_item_id=${replacedRaw}`)
      .toEqual([{action:"revised parsed action"}]);
  } finally { resume.resolve(); await Promise.allSettled([first]); }
},12_000);

test("a mail read as news becomes that source's delivery together with its claims, and a rerun leaves it alone", async () => {
  const day = "2095-09-15";
  const id = await raw(a,day,"personal_email","hello@letter.example.test","letter-in-inbox",'Subject: Issue 4\nFrom: "A Letter" <hello@letter.example.test>\n\nAZURE essay');
  const kept = await raw(a,day,"personal_email",sender,"mail-in-inbox",`Subject: Hi\nFrom: <${sender}>\n\nAZURE plain mail`);
  await expect(rehearsePrivateExtraction(a,day,opts(async <T>(system:string,content:string) => {
    if (system === neutralPrompts.extraction) return newsletter("AZURE") as T;
    return {...classification("AZURE"),...(content.includes("essay")
      ? {type:"automated",email_category:"general_news",is_publication:true,urgency:"low",action_required:null} : {})} as T;
  }))).resolves.toBe("completed");
  const state = () => sql`SELECT r.id,r.source_type,r.source_name,r.account_id,count(e.id)::int AS claims,bool_or(e.extracted_json ? 'mailbox') AS mail
    FROM raw_items r JOIN extractions e ON e.raw_item_id=r.id WHERE r.user_id=${a} AND r.run_date=${day} GROUP BY r.id ORDER BY claims`;
  const after = await state();
  expect(after).toEqual([
    {id:kept,source_type:"personal_email",source_name:sender,account_id:login,claims:1,mail:true},
    {id,source_type:"newsletter",source_name:"A Letter",account_id:login,claims:2,mail:false},
  ]);
  await expect(rehearsePrivateExtraction(a,day,opts(async () => { throw new Error("a successful rerun used the model"); }))).resolves.toBe("completed");
  expect(await state()).toEqual(after);
});

test("important senders are the ones whose mail passed the gate on an earlier day, for this account only", async () => {
  const mail = async (user: TenantId, day: string, from: string, passed: boolean | null, type = "personal_email") => {
    const id = await raw(user,day,type,from,crypto.randomUUID(),"AZURE history");
    await sql`INSERT INTO extractions(user_id,run_date,raw_item_id,extracted_json,gate_passed) VALUES (${user},${day},${id},'{"type":"mail"}',${passed})`;
  };
  await mail(a,"2094-01-01","passed@example.test",true);
  await mail(a,"2094-01-02","passed@example.test",false);
  await mail(a,"2094-01-01","dropped@example.test",false);
  await mail(a,"2094-01-01","ungated@example.test",null);
  await mail(a,"2094-01-01","Some Letter",true,"newsletter");
  await mail(a,"2094-02-01","today@example.test",true);
  await mail(b,"2094-01-01","other-account@example.test",true);
  expect((await loadTenantExtractionInputs(a,"2094-02-01",neutralPrompts)).importantSenders).toEqual(new Set(["passed@example.test"]));
});

test("database role cannot read even its own encrypted mail credential in this fixture", async () => {
  const { withPipelineUser } = await import("../src/db/tenant");
  const { sql: query } = await import("drizzle-orm");
  await expect(withPipelineUser(a,(tx) => tx.execute(query`
    SELECT password FROM public.email_accounts WHERE user_id=${a}
  `))).rejects.toThrow();
});

// Real Chromium note composer and replay against the existing local profile fixture.
import { expect } from "bun:test";
import type { SQL } from "bun";
import type { BrowserContext, Page } from "../../dashboard/node_modules/playwright-core";

const sameId = "1b017994-5952-4c44-964d-95a1a9708312";
const legacyId = "c1fc8523-4f4d-45a6-9468-55f9450e80d2";
const unowned = "Unowned older browser note must stay untouched";
const legacy = {
  id:legacyId,seq:1,kind:"note.create",createdAt:"2031-02-02T07:00:00.000Z",attempts:0,lastError:null,
  payload:{id:sameId,content:unowned,scope:"global",expiresAt:null},
};
const notes = {
  first:{created:"Azure new offline note",edited:"Azure edited after offline creation"},
  second:{created:"Copper new offline note",edited:"Copper edited after offline creation"},
};
type Side = keyof typeof notes;
const newCard = (tab:Page, side:Side) => tab.getByRole("button",{name:notes[side].edited,exact:true});

/** Use today's old database schema and a plausible unassigned write with the very same note UUID. */
async function legacyOutbox(page:Page, seed:boolean) {
  return page.evaluate(async ({seed,legacy,id}) => new Promise<unknown>((resolve,reject) => {
    const request = indexedDB.open("pidra-offline",6);
    request.onerror=()=>reject(request.error);
    request.onupgradeneeded=()=>{
      if (!seed) { request.transaction?.abort(); return; }
      for (const name of ["reports","extractions","notes","corrections","contextDoc","contacts","topics","meta","outbox","failed"]) {
        request.result.createObjectStore(name,{keyPath:"id"});
      }
    };
    request.onsuccess=()=>{
      const db=request.result, tx=db.transaction("outbox",seed?"readwrite":"readonly"), store=tx.objectStore("outbox");
      if (seed) store.add(legacy);
      const row=store.get(id);
      tx.oncomplete=()=>{db.close();resolve(row.result);};
      tx.onabort=()=>{db.close();reject(tx.error);};
    };
  }),{seed,legacy,id:legacyId});
}

export async function seedUntouchedLegacyOutbox(tab:Page) {
  expect(await tab.evaluate(async ()=>(await indexedDB.databases()).map((entry)=>entry.name))).toEqual(["pidra-account-mirror"]);
  expect(await legacyOutbox(tab,true)).toEqual(legacy);
}

export async function addAndEditOffline(tab:Page, side:Side) {
  await tab.waitForFunction(()=>!navigator.onLine);
  await tab.getByRole("button",{name:"New note",exact:true}).click();
  await tab.getByRole("textbox",{name:"New note content"}).fill(notes[side].created);
  // Only the next UUID, for this note, is fixed. Intent/epoch identifiers remain genuine.
  await tab.evaluate((uuid)=>{
    const own=Object.getOwnPropertyDescriptor(crypto,"randomUUID");
    Object.defineProperty(crypto,"randomUUID",{configurable:true,value:()=>{
      if (own) Object.defineProperty(crypto,"randomUUID",own);
      else Reflect.deleteProperty(crypto,"randomUUID");
      return uuid;
    }});
  },sameId);
  await tab.getByRole("button",{name:"Add",exact:true}).click();
  await tab.getByRole("button",{name:notes[side].created,exact:true}).click();
  await tab.getByRole("textbox",{name:"Note content",exact:true}).fill(notes[side].edited);
  await tab.getByRole("button",{name:"Save",exact:true}).click();
  await newCard(tab,side).waitFor();
  await tab.locator("article").filter({has:newCard(tab,side)}).getByText("Queued",{exact:true}).waitFor();
}

const persisted = (sql:SQL) => sql`SELECT user_id,content FROM public.notes WHERE id=${sameId} ORDER BY content`;

export function watchOfflineNoteUpload(tab:Page, user:string, side:Side) {
  return tab.waitForResponse((response)=>new URL(response.url()).pathname==="/api/notes"
    && response.request().method()==="POST" && response.status()===201).then((response)=>{
    const request=response.request(), body=request.postData();
    expect(request.headers()["x-pidra-offline-profile"]).toBe(user);
    expect(response.headers()["x-pidra-offline-profile"]).toBe(user);
    expect(body && JSON.parse(body)).toMatchObject({id:sameId,content:notes[side].created});
    if (!body) throw new Error("Missing synthetic note create body");
    return body;
  });
}

export async function syncSecondOfflineNote(context:BrowserContext, tab:Page, sql:SQL, user:string) {
  await tab.bringToFront();
  expect(await newCard(tab,"first").count()).toBe(0);
  await context.setOffline(true);
  try {
    await addAndEditOffline(tab,"second");
    expect(await persisted(sql)).toEqual([]);
  } catch (error) {
    await context.setOffline(false);
    throw error;
  }
  const uploaded=watchOfflineNoteUpload(tab,user,"second");
  await context.setOffline(false);
  await uploaded;
  await tab.getByText("Queued",{exact:true}).waitFor({state:"hidden"});
  await newCard(tab,"second").waitFor();
  expect(await persisted(sql)).toEqual([{user_id:user,content:notes.second.edited}]);

  expect(await newCard(tab,"first").count()).toBe(0);
  expect(await tab.getByText(unowned,{exact:true}).count()).toBe(0);
}

export async function assertBothOfflineNotesReplayed(tab:Page, sql:SQL, first:string, second:string, uploaded:Promise<string>) {
  const body=await uploaded;
  await newCard(tab,"first").waitFor();
  await tab.locator("article").filter({has:newCard(tab,"first")}).getByText("Queued",{exact:true}).waitFor({state:"hidden"});
  await newCard(tab,"first").waitFor();
  expect(await newCard(tab,"second").count()).toBe(0);
  expect(await tab.getByText(unowned,{exact:true}).count()).toBe(0);
  // Replay the exact original payload after both rows with this UUID exist and both edits landed.
  const retried=await tab.evaluate(async ({body,user})=>{
    const response=await fetch("/api/notes",{method:"POST",body,headers:{
      "content-type":"application/json","x-pidra-offline-profile":user,
    }});
    return {status:response.status,owner:response.headers.get("x-pidra-offline-profile"),body:await response.text()};
  },{body,user:first});
  expect(retried).toMatchObject({status:201,owner:first});
  expect(JSON.parse(retried.body)).toMatchObject({id:sameId,content:notes.first.edited});
  expect(retried.body).not.toContain(notes.second.edited);
  expect(retried.body).not.toContain(unowned);
  expect(await persisted(sql)).toEqual([
    {user_id:first,content:notes.first.edited},{user_id:second,content:notes.second.edited},
  ]);
  expect(await sql`SELECT user_id,previous_content,operation FROM public.note_revisions WHERE note_id=${sameId} ORDER BY previous_content`)
    .toEqual([
      {user_id:first,previous_content:notes.first.created,operation:"update"},
      {user_id:second,previous_content:notes.second.created,operation:"update"},
    ]);
  expect(await legacyOutbox(tab,false)).toEqual(legacy);
}

// Only explicitly staged endpoints can use the staging selector, never a production build.
import { expect, test } from "bun:test";
import { isFixtureShell, localFixtureLoginMode, localTenantRouteMode } from "../src/lib/server/offline/localTenantRoute";

function get(path = "/api/offline/snapshot", method = "GET", host = "127.0.0.1", peer = "127.0.0.1") {
  const request = new Request("http://" + host + path,{method,headers:{"x-pidra-offline-profile":"not authority"}});
  return {request, url:new URL(request.url), route:{id:path}, getClientAddress:() => peer};
}
const value = {
  dev:true,building:false,enable:true,
  databaseUrl:"postgres://tenant_fixture_" + "a".repeat(32) + "@127.0.0.1:49100/t_" + "b".repeat(16),
};

test("fixture route requires dev build, explicit flag and exact local synthetic database", () => {
  expect(localTenantRouteMode(get(), value)).toBe("fixture");
  for (const change of [{dev:false},{building:true},{enable:false}]) {
    expect(localTenantRouteMode(get(),{...value,...change})).toBe("legacy");
  }
  for (const databaseUrl of ["postgres://localhost/pidra",value.databaseUrl+"?target=live",
    value.databaseUrl.replace("127.0.0.1","prenix.example.test"),value.databaseUrl.replace("@",":password@")]) {
    expect(localTenantRouteMode(get(),{...value,databaseUrl})).toBe("blocked");
  }
});

test("not a bypass for other methods, routes or externally reachable requests", () => {
  expect(localTenantRouteMode(get("/api/notes"),value)).toBe("blocked");
  expect(localTenantRouteMode(get("/api/offline/profile"),value)).toBe("blocked");
  for (const event of [get("/api/offline/snapshot","POST"),get("/api/offline/snapshot","GET","attacker.example.test"),
    get("/api/offline/snapshot","GET","127.0.0.1","192.0.2.2")]) {
    expect(localTenantRouteMode(event,value)).toBe("blocked");
  }
  const stale = get();
  expect(localTenantRouteMode({...stale,route:{id:null}},value)).toBe("blocked");
});

test("settings and report-read take only the fixture methods listed for their exact routes", () => {
  expect(localTenantRouteMode(get("/api/settings","PATCH"),value)).toBe("fixture");
  expect(localTenantRouteMode(get("/api/settings","DELETE"),value)).toBe("blocked");
  const endpoint = "/api/notifications/report-read/2031-02-03";
  const pattern = { id:"/api/notifications/report-read/[date]" };
  expect(localTenantRouteMode({...get(endpoint,"POST"),route:pattern},value)).toBe("fixture");
  expect(localTenantRouteMode({...get(endpoint,"GET"),route:pattern},value)).toBe("blocked");
  expect(localTenantRouteMode({...get(endpoint+"/extra","POST"),route:pattern},value)).toBe("blocked");
  expect(localTenantRouteMode(get(endpoint+"/extra","POST"),value)).toBe("legacy");
});

test("archive APIs stage only the exact read and feedback operations", () => {
  for (const path of ["/api/search", "/api/extractions"]) {
    expect(localTenantRouteMode(get(path),value)).toBe("fixture");
    expect(localTenantRouteMode(get(path,"POST"),value)).toBe("blocked");
  }
  const raw = { id:"/api/extractions/[id]/raw" };
  expect(localTenantRouteMode({...get("/api/extractions/fixture/raw"),route:raw},value)).toBe("fixture");
  expect(localTenantRouteMode({...get("/api/extractions/fixture/raw","POST"),route:raw},value)).toBe("blocked");
  expect(localTenantRouteMode({...get("/api/extractions/fixture/raw/"),route:raw},value)).toBe("blocked");
  expect(localTenantRouteMode({...get("/api/extractions/fixture/%72aw"),route:raw},value)).toBe("blocked");
  expect(localTenantRouteMode(get("/api/feedback","POST"),value)).toBe("fixture");
  expect(localTenantRouteMode(get("/api/feedback"),value)).toBe("blocked");
  expect(localTenantRouteMode(get("/api/search"),{...value, databaseUrl:"not-a-local-fixture"})).toBe("blocked");
});

test("profile bootstrap, canonical notes writes, and generic app shells require the separate fixture opt-in", () => {
  const opts = {...value, profile:true};
  expect(localTenantRouteMode(get("/api/offline/profile"),opts)).toBe("fixture");
  expect(localTenantRouteMode(get("/api/offline/profile","POST"),opts)).toBe("blocked");
  const notes = { id:"/api/notes/[...path]" };
  const path = "/api/notes/1a13e018-73eb-4f71-a509-ce452bc1453d";
  expect(localTenantRouteMode({...get(path,"PATCH"),route:notes},opts)).toBe("fixture");
  expect(localTenantRouteMode({...get(path,"DELETE"),route:notes},opts)).toBe("fixture");
  expect(localTenantRouteMode({...get(path+"/restore","POST"),route:notes},opts)).toBe("fixture");
  expect(localTenantRouteMode({...get(path+"/history"),route:notes},opts)).toBe("blocked");
  expect(localTenantRouteMode({...get(path+"/restore","DELETE"),route:notes},opts)).toBe("blocked");
  expect(isFixtureShell(get("/notes"))).toBe(true);
  expect(isFixtureShell(get("/notes","POST"))).toBe(false);
  expect(isFixtureShell(get("/chat"))).toBe(false);
  expect(isFixtureShell({...get("/2031-01-02"),route:{id:"/[date]"}})).toBe(true);
});

test("the staged login requires exact localhost origin, an opt-in profile and same-origin auth POSTs", () => {
  const loginOrigin = "http://localhost:40100";
  const opts = {...value,profile:true,login:true,loginOrigin,loginRpId:"localhost"};
  const page = get("/login","GET","localhost:40100");
  expect(localFixtureLoginMode(page,opts)).toBe("fixture");
  expect(isFixtureShell(page)).toBe(false);
  for (const change of [{dev:false},{building:true},{login:false}]) {
    expect(localFixtureLoginMode(page,{...opts,...change})).toBe("legacy");
  }
  for (const change of [{enable:false},{profile:false},{loginRpId:"prod.example.test"},
    {loginOrigin:"http://localhost:40101"},{databaseUrl:"postgres://127.0.0.1/pidra"}]) {
    expect(localFixtureLoginMode(page,{...opts,...change})).toBe("blocked");
  }
  expect(localFixtureLoginMode(get("/login","GET","127.0.0.1:40100"),opts)).toBe("blocked");
  expect(localFixtureLoginMode(get("/login","GET","localhost:40100","192.0.2.40"),opts)).toBe("blocked");
  expect(localFixtureLoginMode({...page,route:{id:null}},opts)).toBe("blocked");

  for (const path of ["/api/auth/webauthn/challenge","/api/auth/webauthn/verify","/api/auth/pin/verify"]) {
    const event = get(path,"POST","localhost:40100");
    expect(localFixtureLoginMode(event,opts)).toBe("blocked");
    // Model an incoming server Request: a browser test shim is not required to accept a
    // synthetic client-set Origin header, which a real browser supplies automatically.
    const withOrigin = (origin:string) => ({...event,request:{
      method:"POST",headers:{get:(key:string)=>key === "origin" ? origin : null},
    } as Request});
    const authorized = withOrigin(loginOrigin);
    expect(localFixtureLoginMode(authorized,opts)).toBe("fixture");
    expect(localFixtureLoginMode(withOrigin("http://localhost:49999"),opts)).toBe("blocked");
    expect(localFixtureLoginMode({...authorized,url:new URL(path+"/",loginOrigin)},opts)).toBe("blocked");
    expect(localTenantRouteMode(authorized,opts)).toBe("legacy"); // never the post-auth router
  }
  for (const path of ["/setup","/api/auth/register/verify","/api/auth/pin/set","/api/auth/logout"]) {
    expect(localFixtureLoginMode(get(path,"POST","localhost:40100"),opts)).toBe("legacy"); // not selected
  }
  const profile = get("/api/offline/profile","GET","localhost:40100");
  expect(localTenantRouteMode(profile,opts)).toBe("fixture");
  expect(localTenantRouteMode(profile,{...opts,login:false})).toBe("blocked");
});

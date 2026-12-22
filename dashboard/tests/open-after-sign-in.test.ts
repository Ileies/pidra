// After a sign-in the login page opens its `?redirect=` target: a page route through the client
// router, anything else (an endpoint, a path that does not exist) through a full page load.
import { beforeEach, describe, expect, test } from "bun:test";
import { openAfterSignIn } from "../src/lib/openAfterSignIn.js";
import { unroutable, visited } from "./mocks/app-navigation.js";

const CALLBACK = "/settings/email-accounts/oauth/microsoft/callback";

beforeEach(() => {
  visited.length = 0;
  unroutable.clear();
});

describe("openAfterSignIn", () => {
  test("a page route goes through the client router", async () => {
    const assigned: string[] = [];
    await openAfterSignIn("/notes", (url) => assigned.push(url));
    expect(visited).toEqual(["/notes"]);
    expect(assigned).toEqual([]);
  });

  test("a URL the router cannot resolve is loaded as a full page instead of failing", async () => {
    unroutable.add(CALLBACK);
    const assigned: string[] = [];
    await openAfterSignIn(CALLBACK, (url) => assigned.push(url));
    expect(visited).toEqual([]);
    expect(assigned).toEqual([CALLBACK]);
  });

  test("a path that does not exist ends on the server's answer, not a thrown error", async () => {
    unroutable.add("/no/such/page");
    const assigned: string[] = [];
    await expect(openAfterSignIn("/no/such/page", (url) => assigned.push(url))).resolves.toBeUndefined();
    expect(assigned).toEqual(["/no/such/page"]);
  });
});

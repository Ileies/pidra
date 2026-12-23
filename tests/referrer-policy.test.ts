// Guards the dashboard's referrer policy: `no-referrer` makes browsers send `Origin: null` on native form posts, which the
// CSRF checks refuse (it broke the mail OAuth start), and anything looser than `same-origin` tells linked news sites our origin.
import { expect, test } from "bun:test";

const read = (path: string) => Bun.file(new URL(`../dashboard/src/${path}`, import.meta.url)).text();

test("the header and the document both use the same-origin referrer policy", async () => {
  const header = (await read("hooks.server.ts")).match(/headers\.set\("Referrer-Policy", "([^"]+)"\)/)?.[1];
  const meta = (await read("app.html")).match(/<meta name="referrer" content="([^"]+)"/)?.[1];
  expect(header).toBe("same-origin");
  expect(meta).toBe("same-origin");
});

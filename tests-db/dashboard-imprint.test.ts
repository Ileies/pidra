// The public imprint: the operator's details come from the server's environment and nowhere else.
import { describe, expect, test } from "bun:test";
import { makeEvent, setPrivateEnv } from "./fixtures/dashboard";

setPrivateEnv();
const { load } = await import("../dashboard/src/routes/imprint/+page.server");
const show = () => load(makeEvent({ method: "GET", path: "/imprint" }) as any);

describe("/imprint", () => {
  test("without settings every detail is empty, so the page says they are missing", () => {
    expect(show()).toEqual({ name: "", address: [], email: "", details: [] });
  });

  test("an address that is not set is simply absent", () => {
    setPrivateEnv({ OPERATOR_NAME: "Example Name", OPERATOR_EMAIL: "user@example.com" });
    expect(show()).toEqual({ name: "Example Name", address: [], email: "user@example.com", details: [] });
  });

  test("the address is split at commas and further details at semicolons, blanks dropped", () => {
    setPrivateEnv({
      OPERATOR_NAME: " Example Name ",
      OPERATOR_ADDRESS: "Example Street 1, 12345 Example City,, Germany",
      OPERATOR_EMAIL: "user@example.com",
      OPERATOR_DETAILS: "Represented by Example Name; Register court: Example City, HRB 1; ",
    });
    expect(show()).toEqual({
      name: "Example Name",
      address: ["Example Street 1", "12345 Example City", "Germany"],
      email: "user@example.com",
      details: ["Represented by Example Name", "Register court: Example City, HRB 1"],
    });
  });
});

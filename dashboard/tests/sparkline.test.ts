/** The range beside a sparkline: readable for values far below the default's one decimal. */
import { afterEach, expect, test } from "bun:test";
import { cleanup, render } from "@testing-library/svelte";
import Sparkline from "../src/lib/components/Sparkline.svelte";
import { fmtCost } from "../src/lib/format.js";

afterEach(cleanup);

const points = [0.0124, 0.0387, 0.032].map((value, i) => ({ at: `2026-12-0${i + 1}`, value }));

test("a cost of a few cents is not rounded to zero, in the range or the title", () => {
  const view = render(Sparkline, { props: { points, max: 0.0387, label: "Cost", format: fmtCost } });
  expect(view.container.textContent).toContain("$0.012–$0.039");
  expect(view.getByRole("img").getAttribute("aria-label")).toBe("Cost: $0.012-$0.039 over 3 days, latest $0.032");
});

test("scores keep one decimal by default", () => {
  const view = render(Sparkline, { props: { points: [{ at: "2026-12-01", value: 6.25 }, { at: "2026-12-02", value: 8 }] } });
  expect(view.container.textContent).toContain("6.3–8.0");
});

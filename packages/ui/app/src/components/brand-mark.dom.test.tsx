import { renderToStaticMarkup } from "react-dom/server";
import { expect, test } from "vitest";
import { BrandMark } from "./brand-mark.tsx";

test("the decorative Work lamp uses currentColor or the tungsten lamp pair", () => {
  const host = document.createElement("div");
  host.innerHTML = renderToStaticMarkup(
    <>
      <BrandMark />
      <BrandMark tiled />
    </>,
  );
  const [mono, tile] = host.querySelectorAll("svg");
  expect(mono?.getAttribute("aria-hidden")).toBe("true");
  expect(tile?.getAttribute("aria-hidden")).toBe("true");
  expect(mono?.getAttribute("fill")).toBe("currentColor");
  expect(mono?.querySelector("path")?.getAttribute("d")).toMatch(/^M36 13C36 18\.59/);
  expect(tile?.querySelector("path")?.getAttribute("d")).toBe(
    mono?.querySelector("path")?.getAttribute("d"),
  );
  expect(tile?.querySelector("rect")?.getAttribute("fill")).toBe("var(--brand-tungsten)");
  expect(tile?.getAttribute("fill")).toBe("var(--brand-tungsten-ink)");
});

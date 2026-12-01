import { readFileSync } from "node:fs";
import { URL as FileURL } from "node:url";
import { renderToStaticMarkup } from "react-dom/server";
import { expect, test } from "vitest";
import { BrandMark, BrandWordmark } from "./brand-mark.tsx";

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

test("the wordmark renders the approved README outlines in currentColor", () => {
  const asset = readFileSync(
    new FileURL("../../../../../assets/brand/wordmark.svg", import.meta.url),
    "utf8",
  );
  const host = document.createElement("div");
  host.innerHTML = renderToStaticMarkup(<BrandWordmark />);
  const svg = host.querySelector("svg");
  expect(svg?.getAttribute("fill")).toBe("currentColor");
  expect(host.querySelector(".tracking-tight")).toBeNull();
  expect(Array.from(host.querySelectorAll("path"), (path) => path.getAttribute("d"))).toEqual(
    Array.from(asset.matchAll(/<path d="([^"]+)"/g), (match) => match[1]),
  );
});

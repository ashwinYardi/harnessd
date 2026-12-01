// lowlight without its bundled grammar sets (MET-377). rehype-highlight falls back to
// lowlight's `common` set (37 grammars) when no languages are passed, so that set would
// ship in the main chunk even though lib/markdown.tsx always passes its own curated list.
// vite.config.ts points the bare `lowlight` import here; createLowlight is the real one.
import type { LanguageFn } from "highlight.js";

export { createLowlight } from "../../../node_modules/lowlight/lib/index.js";

/** Empty on purpose: the renderer registers its own grammars. */
export const common: Record<string, LanguageFn> = {};
/** Empty on purpose, as `common`. */
export const all: Record<string, LanguageFn> = {};

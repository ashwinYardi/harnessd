// Vitest runs the DOM tests (MET-301) on top of the app's own Vite config, so the runner
// reuses its transform and its Tailwind plugin (D-025). The include glob is relative to the
// merged root, `app`. The node --test suites keep their own runner and globs, so no file
// runs in both.
import { mergeConfig } from "vite";
import { defineConfig } from "vitest/config";
import viteConfig from "./vite.config.ts";

export default mergeConfig(
  viteConfig,
  defineConfig({
    test: {
      environment: "happy-dom",
      include: ["src/**/*.dom.test.tsx"],
    },
  }),
);

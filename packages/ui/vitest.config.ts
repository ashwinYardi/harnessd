// Vitest runs the DOM tests (MET-301): the shell renders into happy-dom, reusing the Vite
// transform the app already builds with (D-025). The node --test suites keep their own
// runner and globs, so no file runs in both.
import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    environment: "happy-dom",
    include: ["app/src/**/*.dom.test.tsx"],
  },
});

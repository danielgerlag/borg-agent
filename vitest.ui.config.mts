import solid from "vite-plugin-solid";
import { defineConfig } from "vitest/config";

export default defineConfig({
  plugins: [solid()],
  test: {
    environment: "jsdom",
    include: ["{apps,packages,plugins,distributions}/**/test/**/*.test.tsx"],
    coverage: {
      include: ["{apps,packages,plugins,distributions}/**/src/**/*.tsx"],
      reportsDirectory: "coverage/ui",
      thresholds: { statements: 2, branches: 1.5, functions: 3, lines: 2 },
      reporter: ["text", "html"],
    },
  },
});

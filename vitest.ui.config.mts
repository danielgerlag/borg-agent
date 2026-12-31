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
      thresholds: { statements: 9, branches: 6, functions: 10, lines: 9 },
      reporter: ["text", "html"],
    },
  },
});

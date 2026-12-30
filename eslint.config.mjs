// The TypeScript 7 compiler lacks the JavaScript API used by typescript-eslint.
// @borg/eslint-config keeps the compatible TypeScript 6 parser dependency isolated.
import { defineConfig } from "eslint/config";
import { globals, js, tseslint } from "@borg/eslint-config";

export default defineConfig(
  {
    // Generated or build output; hand-written source is never ignored here.
    ignores: [
      "**/dist/**",
      "**/.package/**",
      "**/.cache/**",
      "**/node_modules/**",
      "**/bundled-plugins.ts",
      "**/bundled-ui-plugins.ts",
      "**/coverage/**",
      "**/.vite/**",
      "playwright-report/**",
      "test-results/**",
      ".research/**",
    ],
  },
  js.configs.recommended,
  tseslint.configs.recommended,
  {
    files: ["**/*.{js,mjs,cjs}", "**/*.config.{mts,cts}"],
    languageOptions: {
      globals: globals.node,
    },
  },
  {
    // page.evaluate() callbacks run in the renderer.
    files: ["scripts/verify-graph-designer.mjs"],
    languageOptions: {
      globals: { ...globals.node, ...globals.browser },
    },
  },
  {
    rules: {
      // All 20 baseline no-empty hits are deliberate empty `catch {}` blocks.
      "no-empty": ["error", { allowEmptyCatch: true }],
      // All 12 baseline hits are intentionally `_`-prefixed discards.
      "@typescript-eslint/no-unused-vars": [
        "error",
        {
          argsIgnorePattern: "^_",
          caughtErrorsIgnorePattern: "^_",
          varsIgnorePattern: "^_",
        },
      ],
    },
  },
);

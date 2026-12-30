import tsLint, { defineConfig } from "ts-lint/config"

export default defineConfig({
  extends: [tsLint],
  rules: {
    "ts-lint/no-unknown": "error",
    "ts-lint/no-try-promise": "off",
  },
  overrides: [
    {
      // effect-lib/portless/url loads no Effect, which costs ~90 ms, for entry points that must start fast.
      files: ["src/portless/url.ts"],
      rules: {
        "effecttsgo/node-builtin-import": "off",
        "effecttsgo/prefer-effect-string": "off",
        "effecttsgo/process-env": "off",
        "ts-lint/no-null": "off",
      },
    },
    {
      // Path helpers stay synchronous so callers (including effect-lib/portless/url) don't need a Paths service.
      files: ["src/**/paths.ts"],
      rules: {
        "effecttsgo/node-builtin-import": "off",
        "effecttsgo/process-env": "off",
      },
    },
    {
      // typed-sql models SQLite's NULL directly in SqlValue, row types, and bind parameters.
      files: ["src/typed-sql/**", "test/typed-sql.test.ts"],
      rules: {
        "ts-lint/no-null": "off",
      },
    },
  ],
})

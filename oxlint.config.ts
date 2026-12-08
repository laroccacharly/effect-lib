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
      },
    },
  ],
})

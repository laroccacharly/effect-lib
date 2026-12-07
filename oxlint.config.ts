import tsLint, { defineConfig } from "ts-lint/config"

export default defineConfig({
  extends: [tsLint],
  rules: {
    "ts-lint/no-unknown": "error",
    "ts-lint/no-try-promise": "off",
  },
})

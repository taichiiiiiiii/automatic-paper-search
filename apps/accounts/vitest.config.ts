import { defineConfig } from "vitest/config";

const onD1 = process.env.ACCOUNTS_TEST_DB === "d1";

export default defineConfig({
  test: {
    include: ["test/**/*.test.ts"],
    // One workerd per file at a time is enough for a CI runner.
    ...(onD1 ? { fileParallelism: false, testTimeout: 30_000 } : {}),
  },
});

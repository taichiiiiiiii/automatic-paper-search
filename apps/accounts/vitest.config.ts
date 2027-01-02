import { defineConfig } from "vitest/config";

const onD1 = process.env.ACCOUNTS_TEST_DB === "d1";
// The real practice database (#1205): one for all tests, and a network away.
const onPractice = process.env.ACCOUNTS_TEST_DB === "practice";

export default defineConfig({
  test: {
    include: ["test/**/*.test.ts", ...(onPractice ? ["test/practice/*.practice.ts"] : [])],
    // One workerd per file at a time is enough for a CI runner.
    ...(onD1 ? { fileParallelism: false, testTimeout: 30_000 } : {}),
    ...(onPractice
      ? {
          globalSetup: ["test/support/login.ts"],
          fileParallelism: false,
          testTimeout: 180_000,
          hookTimeout: 120_000,
          disableConsoleIntercept: true,
        }
      : {}),
  },
});

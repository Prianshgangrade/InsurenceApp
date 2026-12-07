import { defineConfig } from "vitest/config";

// With CLAIMS_TEST_MONGO_URL set, every API test also runs against a live MongoDB (claims_db). Those tests wipe the
// shared `claims` collection, so test files must not run concurrently in that mode.
const live = Boolean(process.env.CLAIMS_TEST_MONGO_URL);

export default defineConfig({
  test: {
    include: ["tests/**/*.test.ts"],
    environment: "node",
    fileParallelism: !live,
    testTimeout: live ? 20_000 : 5_000,
    hookTimeout: live ? 20_000 : 10_000,
  },
});

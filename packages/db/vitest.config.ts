import { defineConfig } from "vitest/config";

// The integration tests share one database, so test files run one at a time.
export default defineConfig({ test: { fileParallelism: false } });

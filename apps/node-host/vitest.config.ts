import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    environment: "node",
    include: ["src/**/*.test.ts"],
    // One file at a time: tests count the search directories hosts make in the system's temporary
    // directory, which a host in another file, running alongside, would add to.
    fileParallelism: false,
  },
});

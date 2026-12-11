import { philtz } from "@startingpoint/config";
import { defineConfig } from "vite-plus";

export default defineConfig(
  philtz({
    fmt: {
      ignorePatterns: ["packages/conventions/skill/cli.mjs", "packages/conventions/fixtures/**"],
    },
    lint: {
      ignorePatterns: ["packages/conventions/skill/cli.mjs"],
    },
    run: {
      tasks: {
        build: {
          command: "pnpm -r --if-present run build",
          cache: false,
        },
        "check:skill-sync": {
          command: "git diff --exit-code -- packages/conventions/skill",
          cache: false,
          dependsOn: ["build"],
        },
        test: {
          command: "pnpm -r --if-present run test",
          cache: false,
          dependsOn: ["build"],
        },
        verify: {
          command: [],
          dependsOn: ["check", "fallow", "build", "test", "check:skill-sync"],
        },
      },
    },
  }),
);

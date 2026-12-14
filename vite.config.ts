import { defineConfig } from "@startingpoint/config";
import { defineConfig as vitePlus } from "vite-plus";

export default vitePlus(
  defineConfig({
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
        verify: {
          command: [],
          dependsOn: ["check", "fallow", "build", "check:skill-sync"],
        },
      },
    },
  }),
);

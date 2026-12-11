import { build } from "esbuild";

await build({
  entryPoints: ["src/cli.ts"],
  outfile: "skill/cli.mjs",
  bundle: true,
  platform: "node",
  format: "esm",
  target: "node22",
  legalComments: "none",

  banner: {
    js: [
      "// philtzjp/organizer-bot の packages/conventions を pnpm run build でまとめたもの。直接編集しない",
      'import { createRequire } from "node:module"',
      "const require = createRequire(import.meta.url)",
    ].join("\n"),
  },
});

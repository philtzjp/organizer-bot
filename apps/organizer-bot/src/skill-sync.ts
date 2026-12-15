import { config, splitRepository } from "./config.ts";
import { expectOk } from "./github.ts";
import type { GitHubRequest } from "./github.ts";
import { publishFiles } from "./stats-publish.ts";
import type { PublishResult } from "./stats-publish.ts";

export const conventionsSkillFiles = (): Record<string, { repository: string; path: string }> => ({
  "SKILL.md": {
    repository: config.checker_repository,
    path: "packages/conventions/skill/SKILL.md",
  },
  "cli.mjs": { repository: config.checker_repository, path: "packages/conventions/skill/cli.mjs" },
  "conventions.yml": { repository: config.conventions_repository, path: "conventions.yml" },
});

export const conventions_skill_message =
  "chore(.agents): conventions スキルを組織の規約と検査器に合わせる";

export const syncConventionsSkill = async (request: GitHubRequest): Promise<PublishResult> => {
  if (config.skills_repository === undefined) {
    throw new Error("SKILLS_REPOSITORY がないので、conventions スキルを写せない");
  }
  const skills_repository = config.skills_repository;
  const files: Record<string, string> = {};
  for (const [name, source] of Object.entries(conventionsSkillFiles())) {
    const response = await request(
      "GET",
      `/repos/${source.repository}/contents/${source.path}?ref=main`,
      undefined,
      "application/vnd.github.raw+json",
    );
    const content = expectOk(response, `${source.repository} の ${source.path} を読む`);
    if (typeof content !== "string") {
      throw new Error(`${source.repository} の ${source.path} を文字列として読めなかった`);
    }
    files[name] = content;
  }
  return publishFiles(
    request,
    {
      ...splitRepository(skills_repository),
      branch: "main",
      directory: ".agents/skills/conventions",
      message: conventions_skill_message,
    },
    files,
  );
};

export const isConventionsSource = (owner: string, repository: string): boolean =>
  [config.checker_repository, config.conventions_repository].includes(`${owner}/${repository}`);

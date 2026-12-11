export type ConfigEnv = {
  ORGANIZATION: string;

  BOT_LOGIN: string;

  BOT_USER_ID: string;

  CONVENTIONS_REPOSITORY: string;

  CHECKER_REPOSITORY: string;

  SKILLS_REPOSITORY?: string;

  PROFILE_REPOSITORY?: string;

  STATS_EXCLUDED_REPOSITORIES?: string;
};

export type Config = {
  organization: string;
  bot_login: string;
  bot_user_id: string;
  conventions_repository: string;
  checker_repository: string;
  skills_repository: string | undefined;
  profile_repository: string | undefined;
  stats_excluded_repositories: Set<string>;
};

export const config: Config = {
  organization: "example-org",
  bot_login: "example-bot",
  bot_user_id: "100000001",
  conventions_repository: "example-org/.github",
  checker_repository: "example-org/organizer-bot",
  skills_repository: "example-org/skills",
  profile_repository: "example-org/.github",
  stats_excluded_repositories: new Set(["excluded-repository"]),
};

const optionalValue = (value: string | undefined): string | undefined =>
  (value ?? "") === "" ? undefined : value;

export const configure = (env: ConfigEnv): void => {
  const required = [
    "ORGANIZATION",
    "BOT_LOGIN",
    "BOT_USER_ID",
    "CONVENTIONS_REPOSITORY",
    "CHECKER_REPOSITORY",
  ] as const;
  const missing = required.filter((name) => (env[name] ?? "") === "");
  if (missing.length > 0) {
    throw new Error(`Worker の環境変数がない: ${missing.join(", ")}`);
  }
  Object.assign(config, {
    organization: env.ORGANIZATION,
    bot_login: env.BOT_LOGIN,
    bot_user_id: env.BOT_USER_ID,
    conventions_repository: env.CONVENTIONS_REPOSITORY,
    checker_repository: env.CHECKER_REPOSITORY,
    skills_repository: optionalValue(env.SKILLS_REPOSITORY),
    profile_repository: optionalValue(env.PROFILE_REPOSITORY),
    stats_excluded_repositories: new Set(
      (env.STATS_EXCLUDED_REPOSITORIES ?? "")
        .split(",")
        .map((name) => name.trim())
        .filter((name) => name !== ""),
    ),
  });
};

export const splitRepository = (full_name: string): { owner: string; repository: string } => {
  const [owner, repository] = full_name.split("/");
  if (owner === undefined || repository === undefined || owner === "" || repository === "") {
    throw new Error(`${full_name} は <owner>/<repo> の形でない`);
  }
  return { owner, repository };
};

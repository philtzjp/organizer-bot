import { afterEach, describe, expect, it } from "vite-plus/test";

import { config, configure } from "./config.ts";

const original = { ...config };

const required = {
  ORGANIZATION: "another-org",
  BOT_LOGIN: "another-bot",
  BOT_USER_ID: "100000002",
  CONVENTIONS_REPOSITORY: "example-org/.github",
  CHECKER_REPOSITORY: "example-org/organizer-bot",
};

describe("configure", () => {
  afterEach(() => {
    Object.assign(config, original);
  });

  it("ORGANIZATION だけ渡せば残りを自動で補う", () => {
    configure({ ORGANIZATION: "osaxyz" });
    expect(config.organization).toBe("osaxyz");
    expect(config.bot_login).toBe("");
    expect(config.bot_user_id).toBe("");
    expect(config.conventions_repository).toBe("osaxyz/.github");
    expect(config.checker_repository).toBeUndefined();
    expect(config.skills_repository).toBeUndefined();
    expect(config.profile_repository).toBeUndefined();
  });

  it("スキルとプロフィールのリポジトリは、空なら値がないものとして扱う", () => {
    configure({ ...required, SKILLS_REPOSITORY: "", PROFILE_REPOSITORY: "" });
    expect(config.skills_repository).toBeUndefined();
    expect(config.profile_repository).toBeUndefined();
  });

  it("スキルとプロフィールのリポジトリは、渡さなくても止めない", () => {
    configure(required);
    expect(config.organization).toBe("another-org");
    expect(config.skills_repository).toBeUndefined();
  });

  it("必須の値がなければ止める", () => {
    expect(() => configure({ ORGANIZATION: "" })).toThrow(/ORGANIZATION/);
  });
});
